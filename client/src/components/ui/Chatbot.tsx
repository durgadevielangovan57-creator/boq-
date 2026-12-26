import { useEffect, useRef, useState, type ReactElement } from "react";
import { MessageCircle, History, Plus, Trash2, X, Send, Bot, Mic, Square, Download, Loader2 } from "lucide-react";
import XLSX from "xlsx-js-style";
import apiFetch from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import type { BomRow } from "../../../../server/rag/chat";

type Message = { role: "user" | "bot"; text: string; rows?: BomRow[] };
type Chat = { id: string; title: string; updated: number; messages: Message[] };
const GREETING: Message[] = [{ role: "bot", text: "Hi! Ask me anything, or give me dimensions to prepare a BOM." }];

// Same columns as the BOQ Excel export
function downloadExcel(rows: BomRow[]) {
  const headers = ["Sl", "Area/Category", "Item", "Shop", "Description", "Unit", "Qty/Unit", "Required Qty", "Round off", "Rate/Unit", "Amount"];
  const first = 4; // first item row in Excel
  const data: any[][] = [["BILL OF QUANTITIES (BOQ)"], [], headers];
  rows.forEach((r, i) => {
    const n = first + i;
    data.push([i + 1, "-", r.item, r.shop, r.source === "Estimate" ? `${r.description} (estimated rate)` : r.description,
    r.unit, "", r.qty, r.roundOff, r.rate, { t: "n", f: `I${n}*J${n}`, v: r.amount }]);
  });
  const total = rows.reduce((s, r) => s + r.amount, 0);
  data.push(["", "GRAND TOTAL", "", "", "", "", "", "", "", "", { t: "n", f: `SUM(K${first}:K${first + rows.length - 1})`, v: total }]);

  const ws = XLSX.utils.aoa_to_sheet(data);
  ws["!cols"] = [5, 20, 30, 15, 50, 10, 12, 15, 12, 15, 18].map((wch) => ({ wch }));
  for (let R = first - 1; R < data.length; R++) {
    for (const C of [9, 10]) {
      const c = ws[XLSX.utils.encode_cell({ r: R, c: C })];
      if (c && c.t === "n") c.z = '"₹"#,##0.00';
    }
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "BOQ");
  XLSX.writeFile(wb, "AI_BOM.xlsx");
}

// Shows markdown tables as real tables, everything else as text
function MessageText({ text }: { text: string }) {
  const lines = text.split("\n");
  const out: ReactElement[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith("|")) {
      out.push(<div key={i} className="whitespace-pre-wrap min-h-[0.5rem]">{lines[i]}</div>);
      continue;
    }
    const start = i;
    const table: string[][] = [];
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      if (!/^[\s|:-]+$/.test(lines[i])) table.push(lines[i].trim().slice(1, -1).split("|").map((c) => c.trim()));
      i++;
    }
    i--;
    out.push(
      <div key={start} className="overflow-x-auto">
        <table className="text-xs border-collapse w-full">
          <tbody>
            {table.map((row, r) => (
              <tr key={r} className={r === 0 ? "font-semibold" : ""}>
                {row.map((c, k) => <td key={k} className="border border-border px-2 py-1 align-top">{c}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>,
    );
  }
  return <>{out}</>;
}

// Project and category questions are answered directly from the database
const DB_QUERY = /how many projects|(list|show|active) projects|(list|show|what|all) categories/i;
const SUGGESTIONS = ["how many projects", "list categories", "price of MDF"];

export function Chatbot() {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>(GREETING);
  // Chat history is kept in this browser, separately for each logged-in user
  const { user } = useAuth();
  const storeKey = user ? `boq-ai-chats:${user.id}` : "";
  const [chats, setChats] = useState<Chat[]>([]);
  const [chatId, setChatId] = useState(() => String(Date.now()));
  const [loadedKey, setLoadedKey] = useState("");
  const [showHistory, setShowHistory] = useState(false);

  useEffect(() => {
    if (!storeKey) return;
    let saved: Chat[] = [];
    try { saved = JSON.parse(localStorage.getItem(storeKey) || "[]"); } catch { /* unreadable history */ }
    setChats(saved);
    setMessages(saved[0]?.messages || GREETING);
    setChatId(saved[0]?.id || String(Date.now()));
    setLoadedKey(storeKey);
  }, [storeKey]);

  useEffect(() => {
    const first = messages.find((m) => m.role === "user");
    if (!storeKey || loadedKey !== storeKey || !first) return;
    setChats((prev) => {
      const old = prev.find((c) => c.id === chatId);
      // Opening an old chat does not change its date or position
      if (old && old.messages === messages) return prev;
      const next = [{ id: chatId, title: first.text.slice(0, 60), updated: Date.now(), messages }, ...prev.filter((c) => c.id !== chatId)].slice(0, 30);
      try { localStorage.setItem(storeKey, JSON.stringify(next)); } catch { /* storage full */ }
      return next;
    });
  }, [messages]);

  const newChat = () => {
    setChatId(String(Date.now()));
    setMessages(GREETING);
    setShowHistory(false);
  };

  const openChat = (c: Chat) => {
    setChatId(c.id);
    setMessages(c.messages);
    setShowHistory(false);
  };

  const deleteChat = (id: string) => {
    const next = chats.filter((c) => c.id !== id);
    setChats(next);
    try { localStorage.setItem(storeKey, JSON.stringify(next)); } catch { /* storage full */ }
    if (id === chatId) { setChatId(String(Date.now())); setMessages(GREETING); }
  };
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, loading, isOpen]);
  // Release the mic if the chat is closed while recording
  useEffect(() => { if (!isOpen && recorderRef.current?.state === "recording") recorderRef.current.stop(); }, [isOpen]);

  const botSay = (text: string, rows?: BomRow[]) => setMessages((p) => [...p, { role: "bot", text, rows }]);

  const send = async (text = input) => {
    const message = text.trim();
    if (!message || loading) return;
    const history = messages.slice(-10).map(({ role, text }) => ({ role, text }));
    setShowHistory(false);
    setInput("");
    setMessages((p) => [...p, { role: "user", text: message }]);
    setLoading(true);
    try {
      const isDb = DB_QUERY.test(message);
      const res = isDb
        ? await apiFetch("/api/bot-query", { method: "POST", body: JSON.stringify({ query: message }) })
        : await apiFetch("/api/boq-ai/chat", { method: "POST", body: JSON.stringify({ message, history }) });
      const data = await res.json().catch(() => null);
      if (!data) {
        botSay(`The server at ${res.url} did not return an answer (HTTP ${res.status}). Check VITE_API_BASE_URL in .env and restart the app.`);
        setLoading(false);
        return;
      }
      botSay(data.answer?.replace(/\*\*/g, "") || data.reply || data.message || "Something went wrong.", data.rows);
    } catch {
      botSay("Cannot reach the server. Check that it is running, then try again.");
    }
    setLoading(false);
  };

  const toggleRecording = async () => {
    if (recording) return recorderRef.current?.stop();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        setTranscribing(true);
        try {
          const type = recorder.mimeType || "audio/webm";
          const res = await apiFetch("/api/boq-ai/voice", { method: "POST", headers: { "Content-Type": type }, body: new Blob(chunks, { type }) });
          const data = await res.json();
          if (!data.text) throw new Error("empty");
          setInput((prev) => (prev ? `${prev} ${data.text}` : data.text));
        } catch {
          botSay("I could not understand the audio. Please try again.");
        }
        setTranscribing(false);
      };
      recorder.start();
      recorderRef.current = recorder;
      setRecording(true);
    } catch {
      botSay("Microphone is not available. Please allow mic access in the browser.");
    }
  };

  if (!isOpen) {
    return (
      <button onClick={() => setIsOpen(true)} title="Assistant"
        className="fixed bottom-6 right-6 h-14 w-14 rounded-full shadow-lg bg-primary text-primary-foreground flex items-center justify-center z-50">
        <MessageCircle size={28} />
      </button>
    );
  }

  return (
    <div className="fixed bottom-6 right-6 z-[60] w-[520px] max-w-[calc(100vw-3rem)] h-[75vh] flex flex-col rounded-2xl border border-border bg-background shadow-2xl overflow-hidden">
      <div className="flex items-center gap-3 px-4 py-3 border-b border-border bg-muted/50">
        <Bot className="w-5 h-5 text-primary" />
        <p className="flex-1 text-sm font-semibold">BOQ AI Assistant</p>
        <button onClick={newChat} disabled={loading || transcribing || recording} title="New chat" className="disabled:opacity-40"><Plus className="w-4 h-4" /></button>
        <button onClick={() => setShowHistory((v) => !v)} disabled={loading || transcribing || recording} title="Chat history" className="disabled:opacity-40"><History className="w-4 h-4" /></button>
        <button onClick={() => setIsOpen(false)} title="Close"><X className="w-4 h-4" /></button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 flex flex-col gap-3">
        {showHistory && (
          <div className="flex flex-col gap-1">
            {!chats.length && <p className="text-sm text-muted-foreground">No saved chats yet.</p>}
            {chats.map((c) => (
              <div key={c.id} className={`flex items-center gap-2 rounded-lg border border-border px-3 py-2 ${c.id === chatId ? "bg-muted" : ""}`}>
                <button onClick={() => openChat(c)} className="flex-1 min-w-0 text-left">
                  <p className="text-sm truncate">{c.title}</p>
                  <p className="text-xs text-muted-foreground">{new Date(c.updated).toLocaleString()}</p>
                </button>
                <button onClick={() => deleteChat(c.id)} title="Delete chat"><Trash2 className="w-4 h-4 text-muted-foreground" /></button>
              </div>
            ))}
          </div>
        )}
        {!showHistory && messages.map((m, i) => (
          <div key={i} className={`rounded-xl px-3 py-2 text-sm ${m.role === "user" ? "self-end max-w-[85%] bg-primary text-primary-foreground" : "self-start max-w-full bg-muted"}`}>
            <MessageText text={m.text} />
            {m.rows && (
              <button onClick={() => downloadExcel(m.rows!)} className="mt-2 flex items-center gap-1 text-xs font-medium text-primary">
                <Download className="w-3.5 h-3.5" /> Download Excel
              </button>
            )}
          </div>
        ))}
        {loading && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />}
        <div ref={endRef} />
      </div>

      <div className="flex flex-wrap gap-2 px-3 pt-2 border-t border-border">
        {SUGGESTIONS.map((q) => (
          <button key={q} onClick={() => send(q)} disabled={loading} className="text-xs rounded-full border border-border px-3 py-1 hover:bg-muted">{q}</button>
        ))}
      </div>

      <div className="flex gap-2 p-3">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && send()}
          placeholder={recording ? "Listening... tap stop when done" : transcribing ? "Converting to English..." : "Type or speak..."}
          className="flex-1 min-w-0 text-sm bg-muted rounded-xl px-3 py-2 outline-none"
        />
        <button onClick={toggleRecording} disabled={transcribing} title={recording ? "Stop recording" : "Speak"}
          className={`w-9 h-9 rounded-xl flex items-center justify-center disabled:opacity-50 ${recording ? "bg-red-600 text-white animate-pulse" : "bg-muted"}`}>
          {recording ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
        </button>
        <button onClick={() => send()} disabled={loading || !input.trim()} title="Send"
          className="w-9 h-9 rounded-xl flex items-center justify-center bg-primary text-primary-foreground disabled:opacity-50">
          <Send className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
