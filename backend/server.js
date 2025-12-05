const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const OpenAI = require("openai");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { PrismaClient } = require("@prisma/client");

dotenv.config();

const app = express();
const port = process.env.PORT || 5001;
const jwtSecret = process.env.JWT_SECRET || "change-me";
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const prisma = new PrismaClient();

app.use(cors());
app.use(express.json());

// Disable response buffering for SSE
app.use((req, res, next) => {
  res.setHeader('X-Accel-Buffering', 'no');
  next();
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

// Test endpoint to verify OpenAI streaming works
app.post("/api/test-stream", async (req, res) => {
  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "OpenAI API key not configured" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  try {
    console.log("test stream: creating OpenAI stream");
    const stream = await openai.chat.completions.create({
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      stream: true,
      messages: [{ role: "user", content: "Say hello in one sentence." }],
    });

    console.log("test stream: stream created, iterating");
    let chunkCount = 0;
    for await (const part of stream) {
      chunkCount++;
      const delta = part.choices?.[0]?.delta?.content;
      if (delta) {
        console.log("test stream chunk", delta);
        res.write(`data: ${JSON.stringify({ content: delta })}\n\n`);
      }
      if (chunkCount > 20) break; // Limit for testing
    }
    console.log("test stream: completed", { chunkCount });
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (error) {
    console.error("test stream error", error);
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
    res.end();
  }
});

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.replace("Bearer ", "");
  if (!token) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    req.user = { id: payload.userId, email: payload.email };
    next();
  } catch (error) {
    return res.status(401).json({ error: "Invalid token" });
  }
};

app.post("/api/register", async (req, res) => {
  const { email, password } = req.body || {};

  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    return res.status(409).json({ error: "Email already in use" });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const user = await prisma.user.create({
    data: { email, passwordHash },
  });

  const token = jwt.sign(
    { userId: user.id, email: user.email },
    jwtSecret,
    { expiresIn: "7d" },
  );

  res.json({ token, user: { id: user.id, email: user.email } });
});

app.post("/api/login", async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const token = jwt.sign(
    { userId: user.id, email: user.email },
    jwtSecret,
    { expiresIn: "7d" },
  );

  res.json({ token, user: { id: user.id, email: user.email } });
});

app.get("/api/me", authMiddleware, async (req, res) => {
  const user = await prisma.user.findUnique({
    where: { id: req.user.id },
    select: { id: true, email: true },
  });
  res.json({ user });
});

app.post("/api/chat", authMiddleware, async (req, res) => {
  const { messages, conversationId: incomingConversationId } = req.body || {};

  if (!Array.isArray(messages)) {
    return res.status(400).json({ error: "messages must be an array" });
  }

  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "OpenAI API key not configured" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const abortController = new AbortController();
  
  req.on("close", () => {
    // Client disconnected - don't abort stream, just stop sending
    console.log("Request closed by client");
  });

  // Check connection by trying to write - don't rely on flags
  const sendEvent = (data) => {
    // Check if response is still writable
    if (res.destroyed) {
      console.log("sendEvent: res.destroyed is true");
      return false;
    }
    if (res.writableEnded) {
      console.log("sendEvent: res.writableEnded is true");
      return false;
    }
    try {
      const chunk = `data: ${JSON.stringify(data)}\n\n`;
      const success = res.write(chunk);
      // success can be false if buffer is full, but connection is still open
      // For SSE, we'll continue anyway - the write will buffer
      if (!success) {
        console.log("sendEvent: write returned false (buffer full, but continuing)");
      }
      return true;
    } catch (err) {
      // Connection error
      console.log("sendEvent: Write error", err.message, { 
        destroyed: res.destroyed,
        writableEnded: res.writableEnded
      });
      return false;
    }
  };

      const keepAlive = setInterval(() => {
        try {
          if (!res.destroyed && !res.writableEnded) {
            res.write(": keep-alive\n\n");
          } else {
            clearInterval(keepAlive);
          }
        } catch (err) {
          clearInterval(keepAlive);
        }
      }, 20000);

  let conversationId = incomingConversationId;

  try {
    // Start OpenAI stream IMMEDIATELY to avoid client timeouts
    const openaiMessages = [
      {
        role: "system",
        content:
          "You are a concise, warm assistant with an Apple-style tone. Keep replies short and clear.",
      },
      ...messages,
    ];
    console.log("creating OpenAI stream", { 
      model: process.env.OPENAI_MODEL || "gpt-4o-mini",
      messageCount: messages.length,
      messages: JSON.stringify(openaiMessages, null, 2)
    });

    let stream;
    try {
      stream = await openai.chat.completions.create(
        {
          model: process.env.OPENAI_MODEL || "gpt-4o-mini",
          stream: true,
          messages: openaiMessages,
        },
        { signal: abortController.signal },
      );
      console.log("OpenAI stream created successfully", { 
        stream: !!stream,
        hasAsyncIterator: stream && typeof stream[Symbol.asyncIterator] === 'function',
        streamType: stream?.constructor?.name
      });
    } catch (openaiError) {
      if (openaiError.name === 'APIUserAbortError') {
        // Request was aborted (client disconnected or timeout)
        console.log("OpenAI request aborted");
        return;
      }
      console.error("OpenAI stream creation error", openaiError);
      throw openaiError;
    }

    // Send conversationId immediately if creating new conversation
    if (!conversationId) {
      const firstUser = messages.find((m) => m.role === "user");
      try {
        const conversation = await prisma.conversation.create({
          data: {
            userId: req.user.id,
            title: firstUser?.content?.slice(0, 80) || "New conversation",
          },
        });
        conversationId = conversation.id;
        sendEvent({ conversationId });
        console.log("Sent conversationId", conversationId);
      } catch (dbError) {
        console.error("Failed to create conversation", dbError);
        // Continue anyway - we'll create it later
      }
    } else {
      // Verify existing conversation
      const conversation = await prisma.conversation.findFirst({
        where: { id: conversationId, userId: req.user.id },
      });
      if (!conversation) {
        throw new Error("Conversation not found");
      }
    }

    // Save user message in background (don't block streaming)
    const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");
    if (lastUserMessage?.content && conversationId) {
      prisma.message.create({
        data: {
          role: "user",
          content: lastUserMessage.content,
          conversationId,
        },
      }).catch(err => console.error("Failed to save user message", err));
    }

    console.log("chat stream start", { user: req.user.email, conversationId });

    let assistantText = "";
    let chunkCount = 0;

    // Start iterating stream immediately - use simple for-await-of
    try {
      console.log("Starting stream iteration...");
      
      for await (const part of stream) {
        chunkCount++;
        if (chunkCount <= 3) {
          console.log("stream part received", { 
            hasChoices: !!part.choices,
            delta: part.choices?.[0]?.delta 
          });
        }
        
        const delta = part.choices?.[0]?.delta?.content;
        if (delta) {
          assistantText += delta;
          // Try to send - if client disconnected, this will fail gracefully
          if (!sendEvent({ content: delta })) {
            console.log("Client disconnected during send, stopping");
            break;
          }
          if (chunkCount <= 5) {
            console.log("sent chunk", delta.substring(0, 30));
          }
        }
        
        // Log finish reason if present
        if (part.choices?.[0]?.finish_reason) {
          console.log("finish_reason", part.choices[0].finish_reason);
          break;
        }
      }
      console.log("stream completed", { chunkCount, textLength: assistantText.length });
    } catch (streamError) {
      if (streamError.name === 'APIUserAbortError') {
        // Request was aborted (client disconnected or timeout)
        console.log("Stream iteration aborted");
        return;
      }
      console.error("stream iteration error", streamError);
      throw streamError;
    }

    // Save assistant message (in background, don't block response)
    if (assistantText && conversationId) {
      prisma.message.create({
        data: {
          role: "assistant",
          content: assistantText,
          conversationId,
        },
      }).catch(err => console.error("Failed to save assistant message", err));
    }

    console.log("chat stream done", {
      conversationId,
      preview: assistantText.slice(0, 100),
    });

    sendEvent({ done: true, conversationId });
    res.end();
  } catch (error) {
    if (abortController.signal.aborted || res.destroyed) {
      return; // client disconnected; no need to log noise
    }
    console.error("chat error", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Server error" });
    } else {
      sendEvent({ error: error.message || "Server error" });
      res.end();
    }
  } finally {
    clearInterval(keepAlive);
  }
});

app.listen(port, () => {
  console.log(`API listening on http://localhost:${port}`);
});

