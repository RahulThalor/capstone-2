import { useEffect, useRef, useState } from "react";
import "./App.css";

const API_BASE = import.meta.env.VITE_API_URL || "http://localhost:5001";

function App() {
  const [token, setToken] = useState(() =>
    localStorage.getItem("chat_token") || "",
  );
  const [conversationId, setConversationId] = useState(null);
  const [auth, setAuth] = useState({
    email: "",
    password: "",
    mode: "login",
    error: "",
  });
  const [messages, setMessages] = useState([
    {
      role: "assistant",
      content: "Hi there. I’m here to help—ask me anything.",
    },
  ]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const chatRef = useRef(null);

  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [messages]);

  const handleAuth = async (event) => {
    event.preventDefault();
    setAuth((prev) => ({ ...prev, error: "" }));

    if (!auth.email.trim() || !auth.password.trim()) {
      setAuth((prev) => ({ ...prev, error: "Enter email and password" }));
      return;
    }

    const endpoint =
      auth.mode === "signup" ? "/api/register" : "/api/login";

    try {
      const res = await fetch(`${API_BASE}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: auth.email.trim(),
          password: auth.password.trim(),
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Authentication failed");
      }

      const data = await res.json();
      localStorage.setItem("chat_token", data.token);
      setToken(data.token);
    } catch (error) {
      console.error(error);
      setAuth((prev) => ({ ...prev, error: error.message }));
    }
  };

  const streamChat = async (history) => {
    console.log("streamChat start", { historyLength: history.length, conversationId });
    const response = await fetch(`${API_BASE}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ messages: history, conversationId }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("fetch error", response.status, errorText);
      throw new Error(`Server error: ${response.status}`);
    }

    if (!response.body) {
      throw new Error("No response body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let assistantText = "";
    let buffer = "";
    let eventCount = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        console.log("stream done", { eventCount, finalLength: assistantText.length });
        break;
      }

      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop() || "";

      for (const event of events) {
        const trimmed = event.trim();
        if (!trimmed || !trimmed.startsWith("data:")) continue;
        const json = trimmed.replace(/^data:\s*/, "");

        try {
          const payload = JSON.parse(json);
          eventCount++;

          if (payload.error) {
            console.error("stream error payload", payload.error);
            throw new Error(payload.error);
          }

          if (payload.conversationId && !conversationId) {
            console.log("received conversationId", payload.conversationId);
            setConversationId(payload.conversationId);
          }

          if (payload.content) {
            assistantText += payload.content;
            if (eventCount <= 3) {
              console.log("content chunk", payload.content.substring(0, 30));
            }
            setMessages((prev) => {
              const next = [...prev];
              const last = next[next.length - 1];
              if (last?.role === "assistant") {
                next[next.length - 1] = { ...last, content: assistantText };
              }
              return next;
            });
          }

          if (payload.done) {
            console.log("stream done signal received");
            return;
          }
        } catch (err) {
          console.error("stream parse error", err, "json:", json.substring(0, 100));
        }
      }
    }
  };

  const handleSend = async (event) => {
    event.preventDefault();
    if (!input.trim() || loading) return;

    const userMessage = { role: "user", content: input.trim() };
    const nextMessages = [...messages, userMessage];
    setMessages([...nextMessages, { role: "assistant", content: "" }]);
    setInput("");
    setLoading(true);

    try {
      await streamChat(nextMessages);
    } catch (error) {
      console.error(error);
      setMessages([
        ...nextMessages,
        { role: "assistant", content: "Sorry, something went wrong." },
      ]);
    } finally {
      setLoading(false);
    }
  };

  if (!token) {
    return (
      <div className="page landing">
        <div className="login-shell">
          <div className="login-card">
            <div className="login-hero">
              <div className="eyebrow">Sign in</div>
              <h1>Stay in the flow.</h1>
              <p>
                Apple-like calmness. One screen, no scroll. Sign in to keep your
                conversations synced.
              </p>
            </div>

            <form className="login-form" onSubmit={handleAuth}>
              <label>
                Email
                <input
                  type="email"
                  value={auth.email}
                  onChange={(e) =>
                    setAuth((prev) => ({ ...prev, email: e.target.value }))
                  }
                  placeholder="you@example.com"
                />
              </label>
              <label>
                Password
                <input
                  type="password"
                  value={auth.password}
                  onChange={(e) =>
                    setAuth((prev) => ({ ...prev, password: e.target.value }))
                  }
                  placeholder="••••••••"
                />
              </label>
              {auth.error && <div className="error">{auth.error}</div>}
              <div className="login-actions">
                <button type="submit">
                  {auth.mode === "signup" ? "Create account" : "Sign in"}
                </button>
                <button
                  type="button"
                  className="ghost"
                  onClick={() =>
                    setAuth((prev) => ({
                      ...prev,
                      mode: prev.mode === "signup" ? "login" : "signup",
                      error: "",
                    }))
                  }
                >
                  {auth.mode === "signup"
                    ? "Have an account?"
                    : "Create account"}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="chrome-bar">
        <div className="dots">
          <span className="dot red" />
          <span className="dot amber" />
          <span className="dot green" />
        </div>
      </div>

      <main className="shell">
        <header className="hero">
          <div className="eyebrow">Assistant</div>
          <h1>Light, friendly, and ready to help.</h1>
          <p>
            A calm, Apple-inspired space for quick questions. Responses stream
            in real time and stay with your account.
          </p>
        </header>

        <section className="chat-card">
          <div className="chat-body" ref={chatRef}>
            {messages.map((message, idx) => (
              <div
                key={idx}
                className={`bubble ${
                  message.role === "user" ? "user" : "assistant"
                }`}
              >
                {message.content}
              </div>
            ))}
            {loading && (
              <div className="typing">
                <span />
                <span />
                <span />
              </div>
            )}
          </div>

          <form className="composer" onSubmit={handleSend}>
            <input
              type="text"
              placeholder="Message"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={loading}
            />
            <button type="submit" disabled={loading || !input.trim()}>
              {loading ? "Sending…" : "Send"}
            </button>
          </form>
        </section>
      </main>
    </div>
  );
}

export default App;
