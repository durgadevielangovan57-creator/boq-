/**
 * AI Voice Assistant for "Sketch a Plan" — isolated, optional, additive.
 *
 * - Speech-to-text: browser Web Speech API (no keys, no new dependency).
 * - Intent recognition: POST /api/voice-assistant/interpret (AI key stays on the server).
 * - Material search: the EXISTING GET /api/materials/search endpoint (real DB data only).
 * - Row changes: the page's EXISTING selectMaterial / clear-material logic, passed in as props,
 *   so a voice-added material behaves exactly like a manually added one.
 * - Text-to-speech: browser speechSynthesis.
 *
 * Nothing in the page changes unless the user switches the assistant ON and speaks a command.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Mic, MicOff, Volume2, VolumeX, X, Send, Loader2, Bot, User as UserIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import apiFetch from "@/lib/api";
import { cn } from "@/lib/utils";

interface RowLike {
    id?: string;
    item_name?: string;
    material_id?: string;
    category?: string;
    description?: string;
    length?: string;
    width?: string;
    height?: string;
    qty?: string;
    dimension_unit?: string;
    preImages?: { url: string; name: string }[];
    postImages?: { url: string; name: string }[];
}

export interface VoiceAssistantProps {
    /** Rows exactly as displayed (after the page's filters/sort) – spoken row numbers refer to these. */
    displayedRows: RowLike[];
    /** The full, unfiltered items array (used to translate a displayed row to its real index). */
    allItems: RowLike[];
    /** The page's existing material selection handler (idx = index in allItems). */
    selectMaterial: (idx: number, material: any) => void;
    /** Clears the material of a row exactly like the manual "clear" action. */
    clearMaterial: (idx: number) => void;
    /** Page-level actions (reuse the existing buttons' logic). */
    pageActions?: {
        addRows: (n: number) => void;
        removeRows: (idxs: number[]) => void;
        cloneRow?: (idx: number) => void;
        moveRow?: (fromIdx: number, toIdx: number) => void;
        previewBom: () => void;
        generateBom: () => void;
        updateNote?: (idx: number, note: string) => void;
        setDimensions?: (idx: number, opts: { length?: string | null; width?: string | null; height?: string | null; unit?: string | null; mode?: "set" | "clear" | "add_sub" }) => void;
        setUnit?: (idx: number, unit: string) => void;
        setQty?: (idx: number, qty: string) => void;
        setCategory?: (idx: number, cat: string) => void;
        getCategories?: () => string[];
        openImagePreview?: (img: { url: string; name: string } | null) => void;
        getPlanImages?: () => { url: string; name: string }[];
        selectRows?: (ids: string[], mode: "select" | "unselect" | "all" | "none") => void;
        getSelectedCount?: () => number;
        openAssignDialog?: (kind: "vendor" | "user" | "category") => void;
        savePlan?: () => Promise<{ ok: boolean; reason?: string }>;
        getPlanMeta?: () => { name: string; location: string; date: string; projectId: string; projects: any[]; isEditing: boolean; currentId: string | null; currentPage: number; totalPages: number; isCompact: boolean; selectedCount: number };
        setPlanMeta?: (field: "name" | "location" | "date" | "project", val: string) => void;
        openExport?: () => void;
        openEmail?: () => void;
        saveAsTemplate?: (name: string) => Promise<boolean>;
        checkDuplicates?: () => void;
        openNewVersion?: () => void;
        lockPlan?: () => Promise<boolean>;
        deleteVersion?: () => Promise<boolean>;
        openImport?: () => void;
        setCompact?: (val: boolean | "toggle") => void;
        setPage?: (p: number) => void;
        setSearchFilter?: (q: string) => void;
        setCategoryFilter?: (cat: string) => void;
        setSort?: (criteria: string) => void;
        toggleColumn?: (col: string) => void;
        goBack?: () => void;
    };
    /** True when the plan is locked / read-only: the assistant is hidden and stops. */
    disabled?: boolean;
}

interface VoiceResult {
    key: string;
    id: string;
    name: string;
    type: string;
    category: string;
    unit: string;
    rate: number | null;
    code: string;
    description: string;
    raw: any;
}

interface ChatMsg { role: "user" | "assistant"; text: string; tone?: "ok" | "warn" | "error" }

interface Intent {
    intent: string;
    query: string | null;
    kind: "any" | "material" | "product";
    ordinal: number | null;
    name: string | null;
    row: number | null;
    targetRow?: number | null;
    direction?: "up" | "down" | "top" | "bottom" | "swap" | null;
    message: string | null;
    count?: number | null;
    rows?: number[] | null;
    rowsFrom?: "first" | "last" | null;
    length?: string | null;
    width?: string | null;
    height?: string | null;
    unit?: string | null;
    dimAction?: "set" | "clear" | "add_sub" | null;
    note?: string | null;
    noteAction?: "set" | "append" | "clear" | "read" | null;
    imageScope?: "row" | "plan" | "close" | "next" | "prev" | null;
    imageCategory?: "pre" | "post" | "any" | null;
    selectAction?: "select" | "unselect" | "all" | "none" | null;
    metaField?: "name" | "location" | "date" | "project" | null;
    pageAction?: string | null;
    value?: string | null;
    action?: "preview" | "generate" | null;
}

type Pending =
    | { kind: "replace-confirm"; idx: number; row: number; product: VoiceResult }
    | { kind: "add-confirm"; idx: number; row: number; product: VoiceResult }
    | { kind: "delete-confirm"; idxs: number[]; rowNums: number[] }
    | { kind: "note-replace-confirm"; idx: number; row: number; text: string }
    | { kind: "lock-confirm" }
    | { kind: "delete-version-confirm" }
    | { kind: "back-confirm" }
    | null;

const ROW_WORDS: Record<string, number> = {
    first: 1, "1st": 1, one: 1, second: 2, "2nd": 2, two: 2, third: 3, "3rd": 3, three: 3,
    fourth: 4, "4th": 4, four: 4, fifth: 5, "5th": 5, five: 5, sixth: 6, "6th": 6, six: 6,
    seventh: 7, "7th": 7, seven: 7, eighth: 8, "8th": 8, eight: 8, ninth: 9, "9th": 9, nine: 9,
    tenth: 10, "10th": 10, ten: 10, last: -1,
};

function parseDirectRowToken(text: string): number | null {
    const nt = text.toLowerCase().replace(/[.,!?]/g, " ").replace(/\s+/g, " ").trim();
    const m = nt.match(/^(?:row(?:\s+(?:number|no))?\s+)?(\d+|first|1st|one|second|2nd|two|third|3rd|three|fourth|4th|four|fifth|5th|five|sixth|6th|six|seventh|7th|seven|eighth|8th|eight|ninth|9th|nine|tenth|10th|ten|last)(?:\s+(?:row|one))?$/);
    if (!m) return null;
    return ROW_WORDS[m[1]] ?? (parseInt(m[1], 10) || null);
}

const DIM_NUM_WORDS: Record<string, string> = {
    zero: "0", one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4",
    five: "5", six: "6", seven: "7", eight: "8", ate: "8", nine: "9", ten: "10",
    eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15",
    sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
    thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100",
};

function parseDimensionsReply(raw: string): { length: string | null; width: string | null; height: string | null; unit: string | null } {
    const unitAliases: Record<string, string> = {
        feet: "feet", foot: "feet", ft: "feet", mm: "mm", inch: "inch", inches: "inch", in: "inch",
        cm: "cm", meter: "meter", meters: "meter", metre: "meter", m: "meter",
        sqft: "sqft", "sq ft": "sqft", sqmt: "sqmt", sqm: "sqmt", rft: "rft", rmt: "rmt", cmt: "cmt", cft: "cft",
        nos: "nos", pcs: "pcs", kg: "kg", litre: "litre", ltr: "litre", set: "set", ls: "ls",
    };
    const um = raw.match(/\b(sq\s*ft|sq\s*mt|feet|foot|ft|mm|inches|inch|cm|meters?|metres?|sqft|sqmt|rft|rmt|cmt|cft|nos|pcs|kg|litres?|ltr|set|ls)\b/i);
    const unit = um ? (unitAliases[um[1].toLowerCase().replace(/\s+/g, " ")] || null) : null;

    let s = raw.toLowerCase().replace(/\b(\d+)\s+point\s+(\d+)\b/g, "$1.$2");
    s = s.replace(/\b([a-z]+)\b/g, w => DIM_NUM_WORDS[w] ?? w);
    s = s.replace(/\b(\d+)\s+point\s+(\d+)\b/g, "$1.$2")
        .replace(/\b(len|lent|long|l)\b/g, "length")
        .replace(/\b(wid|with|breadth|wide|w)\b/g, "width")
        .replace(/\b(hight|high|hite|depth|thickness|h)\b/g, "height");

    let length: string | null = null;
    let width: string | null = null;
    let height: string | null = null;
    const lm = s.match(/\blength\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
    const wm = s.match(/\bwidth\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
    const hm = s.match(/\bheight\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
    if (lm) length = lm[1];
    if (wm) width = wm[1];
    if (hm) height = hm[1];

    if (!length && !width && !height) {
        const nums = s.match(/\d+(?:\.\d+)?/g) || [];
        if (nums.length >= 1) length = nums[0] ?? null;
        if (nums.length >= 2) width = nums[1] ?? null;
        if (nums.length >= 3) height = nums[2] ?? null;
    }
    return { length, width, height, unit };
}

const ORD_WORDS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];

const stripHtml = (s: string) => String(s || "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const norm = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const rowHasMaterial = (r?: RowLike) => !!r && (!!r.material_id || !!String(r.item_name || "").trim());

function toResult(m: any): VoiceResult {
    return {
        key: `${m.type}-${m.id}`,
        id: String(m.id),
        name: String(m.name || "Unnamed"),
        type: String(m.type || "Material"),
        category: String(m.category || ""),
        unit: String(m.unit || m.required_unit_type || ""),
        rate: m.rate !== null && m.rate !== undefined && !isNaN(parseFloat(m.rate)) ? parseFloat(m.rate) : null,
        code: String(m.code || ""),
        description: stripHtml(m.description || ""),
        raw: m,
    };
}

export default function VoiceAssistant({ displayedRows, allItems, selectMaterial, clearMaterial, pageActions, disabled }: VoiceAssistantProps) {
    const { toast } = useToast();

    const [active, setActive] = useState(false);
    const [micState, setMicState] = useState<"off" | "listening" | "processing" | "speaking" | "denied" | "unavailable" | "error">("off");
    const [interim, setInterim] = useState("");
    const [history, setHistory] = useState<ChatMsg[]>([]);
    const [results, setResults] = useState<VoiceResult[]>([]);
    const [totalFound, setTotalFound] = useState(0);
    const [selected, setSelected] = useState<VoiceResult | null>(null);
    const [pendingRow, setPendingRow] = useState<number | null>(null); // row chosen via "change the material in row N"
    const [muted, setMuted] = useState(false);
    const [typed, setTyped] = useState("");
    const [busy, setBusy] = useState(false);

    const sttSupported = typeof window !== "undefined" && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
    const ttsSupported = typeof window !== "undefined" && "speechSynthesis" in window;

    // Everything the async handlers need is read from refs so they never use stale state.
    const live = useRef({ displayedRows, allItems, selectMaterial, clearMaterial, pageActions });
    live.current = { displayedRows, allItems, selectMaterial, clearMaterial, pageActions };
    const st = useRef({ active, results, selected, pendingRow, muted, busy, micWanted: true });
    st.current = { ...st.current, active, results, selected, pendingRow, muted, busy };
    const pendingRef = useRef<Pending>(null);
    const awaitingRef = useRef<
        | "row"
        | "product"
        | "note_row"
        | "note_text"
        | "dims_row"
        | "dims"
        | "move_row"
        | "move_target"
        | "image_row"
        | "template_name"
        | "plan_name_for_save"
        | null
    >(null);
    const pendingNoteRef = useRef<{ text: string | null; action: "set" | "append" | "clear" | "read" } | null>(null);
    const pendingDimsRef = useRef<{ length: string | null; width: string | null; height: string | null; unit: string | null; mode: "set" | "clear" | "add_sub" } | null>(null);
    const pendingMoveRef = useRef<{ targetRow: number | null; direction: "up" | "down" | "top" | "bottom" | "swap" | null; count: number | null } | null>(null);
    const pendingImageRef = useRef<{ category: "pre" | "post" | "any"; ordinal: number | null } | null>(null);
    const imageGalleryRef = useRef<{ items: { url: string; name: string; label: string }[]; index: number } | null>(null);
    const recRef = useRef<any>(null);
    const speakingRef = useRef(false);
    const stopAutoRef = useRef(false); // set when the mic hit a hard error: don't auto-restart
    const scrollRef = useRef<HTMLDivElement>(null);

    const say = useCallback((role: ChatMsg["role"], text: string, tone?: ChatMsg["tone"]) => {
        setHistory(h => [...h.slice(-59), { role, text, tone }]);
    }, []);

    useEffect(() => {
        scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    }, [history, results, interim]);

    // ---------- Text to speech ----------
    const speak = useCallback((text: string): Promise<void> => {
        return new Promise(resolve => {
            if (!ttsSupported || st.current.muted || !text) return resolve();
            try {
                window.speechSynthesis.cancel();
                const u = new SpeechSynthesisUtterance(text);
                u.lang = "en-IN";
                u.rate = 1;
                speakingRef.current = true;
                setMicState("speaking");
                const done = () => { speakingRef.current = false; resolve(); };
                u.onend = done;
                u.onerror = done;
                window.speechSynthesis.speak(u);
            } catch {
                speakingRef.current = false;
                resolve();
            }
        });
    }, [ttsSupported]);

    /** Show a reply in the panel and speak it. */
    const reply = useCallback(async (text: string, tone?: ChatMsg["tone"]) => {
        say("assistant", text, tone);
        await speak(text);
    }, [say, speak]);

    // ---------- Speech to text ----------
    const stopRecognition = useCallback(() => {
        const r = recRef.current;
        recRef.current = null;
        if (r) {
            r.onend = null; r.onresult = null; r.onerror = null;
            try { r.abort(); } catch { /* ignore */ }
        }
        setInterim("");
    }, []);

    const handleTranscriptRef = useRef<(t: string) => Promise<void>>(async () => { });

    const startRecognition = useCallback(() => {
        if (!sttSupported) { setMicState("unavailable"); return; }
        if (recRef.current || speakingRef.current || st.current.busy || !st.current.active || !st.current.micWanted) return;
        const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
        const rec = new SR();
        rec.lang = "en-IN";
        rec.continuous = false;
        rec.interimResults = true;
        rec.onstart = () => setMicState("listening");
        rec.onresult = (e: any) => {
            let finalText = "";
            let interimText = "";
            for (let i = e.resultIndex; i < e.results.length; i++) {
                const r = e.results[i];
                if (r.isFinal) finalText += r[0].transcript; else interimText += r[0].transcript;
            }
            setInterim(interimText);
            if (finalText.trim()) {
                setInterim("");
                recRef.current = null;
                try { rec.onend = null; rec.abort(); } catch { /* ignore */ }
                void handleTranscriptRef.current(finalText.trim());
            }
        };
        rec.onerror = (e: any) => {
            const code = e?.error;
            if (code === "no-speech" || code === "aborted") return; // normal; onend restarts
            stopAutoRef.current = true;
            recRef.current = null;
            if (code === "not-allowed" || code === "service-not-allowed") {
                setMicState("denied");
                say("assistant", "Microphone access is blocked. Allow the microphone in your browser's site settings, or type your command below.", "error");
            } else if (code === "audio-capture") {
                setMicState("error");
                say("assistant", "I can't find a microphone. Connect one, or type your command below.", "error");
            } else if (code === "network") {
                setMicState("error");
                say("assistant", "The browser's speech service is unreachable (network problem). You can type commands below, or tap the mic to retry.", "error");
            } else {
                setMicState("error");
                say("assistant", "Speech recognition stopped unexpectedly. Tap the mic to try again, or type your command.", "error");
            }
        };
        rec.onend = () => {
            recRef.current = null;
            setInterim("");
            if (st.current.active && !stopAutoRef.current && !speakingRef.current && !st.current.busy && st.current.micWanted) {
                setTimeout(() => startRecognition(), 250);
            }
        };
        recRef.current = rec;
        try { rec.start(); } catch { recRef.current = null; }
    }, [sttSupported, say]);

    const resumeListening = useCallback(() => {
        if (!st.current.active) return;
        setMicState(st.current.micWanted && !stopAutoRef.current ? "listening" : "off");
        startRecognition();
    }, [startRecognition]);

    // ---------- Helpers: rows & products ----------
    const resolveRow = (n: number | null): { idx: number; row: number } | { error: string } => {
        const { displayedRows: rows, allItems: all } = live.current;
        if (n === null || n === undefined) return { error: "Which row do you mean? Please tell me a row number." };
        const row = n === -1 ? rows.length : n;
        if (row < 1 || row > rows.length) return { error: `There is no row ${row}. The plan has ${rows.length} row${rows.length === 1 ? "" : "s"}.` };
        const idx = all.indexOf(rows[row - 1]);
        if (idx < 0) return { error: "I couldn't locate that row. Please try again." };
        return { idx, row };
    };

    const resolveProduct = (it: Intent, allowSingleImplicit = true): { product: VoiceResult } | { ask: string } => {
        const res = st.current.results;
        const sel = st.current.selected;
        if (it.ordinal !== null) {
            if (!res.length) return { ask: "I don't have any search results yet. Tell me what to search for, for example: search for gypsum products." };
            const n = it.ordinal === -1 ? res.length : it.ordinal;
            if (n < 1 || n > res.length) return { ask: `I only have ${res.length} result${res.length === 1 ? "" : "s"} on screen. Which one do you want?` };
            return { product: res[n - 1] };
        }
        if (it.name) {
            const words = norm(it.name).split(" ").filter(Boolean);
            const pool = res.length ? res : [];
            const hits = pool.filter(r => words.every(w => norm(r.name).includes(w)));
            if (hits.length === 1) return { product: hits[0] };
            if (hits.length > 1) {
                const exact = hits.filter(r => norm(r.name) === norm(it.name!));
                if (exact.length === 1) return { product: exact[0] };
                return { ask: `More than one result matches "${it.name}". Please say first, second, or third.` };
            }
            return { ask: `I can't find "${it.name}" in the current results. Try saying the position, like the first one.` };
        }
        if (sel) return { product: sel };
        if (allowSingleImplicit && res.length === 1) return { product: res[0] };
        if (res.length > 1) return { ask: `Which product do you mean? There are ${res.length} results. Say first, second, and so on.` };
        return { ask: "Tell me what to search for first, for example: search for cement products." };
    };

    const describeDifferences = (list: VoiceResult[]): string => {
        if (list.length < 2) return "";
        const parts: string[] = [];
        const uniq = (f: (r: VoiceResult) => string) => Array.from(new Set(list.map(f).filter(Boolean)));
        const types = uniq(r => r.type);
        const cats = uniq(r => r.category);
        const units = uniq(r => r.unit);
        if (types.length > 1) parts.push(`some are materials and some are products`);
        if (cats.length > 1) parts.push(`they sit in different categories: ${cats.slice(0, 3).join(", ")}`);
        if (units.length > 1) parts.push(`units differ: ${units.slice(0, 3).join(", ")}`);
        if (!parts.length) parts.push("they differ mainly by name and specification");
        return `Differences: ${parts.join("; ")}.`;
    };

    const describeProduct = (p: VoiceResult): string => {
        const bits = [`${p.name}`, `${p.type.toLowerCase()}`];
        if (p.category) bits.push(`category ${p.category}`);
        if (p.unit) bits.push(`unit ${p.unit}`);
        if (p.rate !== null && p.rate > 0) bits.push(`rate ${p.rate}`);
        if (p.code) bits.push(`code ${p.code}`);
        let out = bits.join(", ") + ".";
        if (p.description) out += ` Specification: ${p.description.length > 220 ? p.description.slice(0, 220) + "…" : p.description}`;
        return out;
    };

    // ---------- Actions ----------
    const doSearch = async (it: Intent) => {
        const q = (it.query || "").trim();
        if (!q) return reply("What would you like me to search for? For example: search for gypsum products.");
        const fetchFor = async (term: string): Promise<VoiceResult[]> => {
            const res = await apiFetch(`/api/materials/search?q=${encodeURIComponent(term)}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const seen = new Set<string>();
            return (data.materials || [])
                .filter((m: any) => m.type !== "Template") // same as the manual picker: templates are not selectable items
                // "products" in speech is generic (gypsum boards may be Materials), so both types are always searched
                .map(toResult)
                .filter((r: VoiceResult) => (seen.has(r.key) ? false : (seen.add(r.key), true)));
        };
        let list: VoiceResult[];
        try {
            list = await fetchFor(q);
            if (!list.length && q.split(" ").length > 1) {
                const longest = q.split(" ").sort((a, b) => b.length - a.length)[0];
                if (longest.length > 2) list = await fetchFor(longest);
            }
        } catch (err) {
            console.error("[VoiceAssistant] search failed", err);
            return reply("I couldn't reach the material database just now. Please check your connection and try again.", "error");
        }
        setSelected(null);
        st.current.selected = null;
        if (!list.length) {
            setResults([]); st.current.results = [];
            return reply(`I couldn't find any materials or products matching "${q}" in the database. Try another name.`, "warn");
        }
        const shown = list.slice(0, 20);
        setResults(shown); st.current.results = shown; setTotalFound(list.length);
        let spoken: string;
        let visible: string;
        if (shown.length === 1) {
            const r = shown[0];
            spoken = `I found one match for ${q}: ${r.name}${r.category ? `, ${r.category}` : ""}. Say add it to row, followed by a row number, or ask for its details.`;
            visible = spoken;
        } else {
            const names = shown.slice(0, 3).map((r, i) => `${ORD_WORDS[i + 1]}: ${r.name}`).join(". ");
            const diff = shown.length <= 5 ? ` ${describeDifferences(shown)}` : "";
            spoken = `I found ${list.length} matches for ${q}. ${names}.${shown.length > 3 ? " The rest are on screen." : ""}${diff} Which one would you like?`;
            visible = `I found ${list.length} matches for ${q}.${list.length > shown.length ? ` Showing the first ${shown.length}.` : ""} Pick one from the list above, or say first, second, and so on.`;
        }
        say("assistant", visible, "ok");
        await speak(spoken);
    };

    const applyToRow = async (idx: number, row: number, product: VoiceResult) => {
        const before = live.current.allItems[idx]?.category;
        live.current.selectMaterial(idx, product.raw); // existing page logic (unchanged)
        setSelected(product); st.current.selected = product;
        setPendingRow(null); st.current.pendingRow = null;
        awaitingRef.current = null;
        const mismatch = !!(before && product.category && before !== product.category);
        toast({ title: "Voice Assistant", description: `${product.name} → row ${row}` });
        if (mismatch) {
            await reply(`${product.name} selected for row ${row}. This item is in a different category, so please confirm the category prompt on screen.`, "warn");
        } else {
            await reply(`${product.name} added to row ${row}.`, "ok");
        }
    };

    const requestAdd = async (it: Intent, mode: "add" | "replace") => {
        // 1) row
        const rowNum = it.row ?? st.current.pendingRow;
        if (rowNum === null || rowNum === undefined) {
            const r = resolveProduct(it);
            if ("product" in r) { setSelected(r.product); st.current.selected = r.product; awaitingRef.current = "row"; return reply(`Which row should I add ${r.product.name} to?`); }
            return reply(r.ask);
        }
        const rr = resolveRow(rowNum);
        if ("error" in rr) return reply(rr.error, "warn");

        // 2) product — "change the material in row N" never reuses an earlier selection silently
        if (mode === "replace" && it.ordinal === null && !it.name) {
            setPendingRow(rr.row); st.current.pendingRow = rr.row; awaitingRef.current = "product";
            const cur = live.current.displayedRows[rr.row - 1];
            return reply(`Row ${rr.row} ${rowHasMaterial(cur) ? `currently has ${cur.item_name || "a material"}` : "is empty"}. ${st.current.results.length ? "Which result should go there? Say first, second, and so on, or search for something else." : "What material should go there? Say, for example, search for cement products."}`);
        }
        const pr = resolveProduct(it);
        if ("ask" in pr) {
            if (mode === "replace" || it.row !== null) {
                setPendingRow(rr.row); st.current.pendingRow = rr.row; awaitingRef.current = "product";
                const row = live.current.displayedRows[rr.row - 1];
                const hasMat = rowHasMaterial(row);
                if (mode === "replace" && !st.current.results.length) {
                    return reply(`Row ${rr.row} ${hasMat ? `currently has ${row.item_name || "a material"}` : "is empty"}. What material should go there? Say, for example, search for cement products.`);
                }
            }
            return reply(pr.ask);
        }

        // 3) occupied row → explicit confirmation (never overwrite on an ambiguous command)
        const row = live.current.displayedRows[rr.row - 1];
        if (mode === "add" && rowHasMaterial(row)) {
            pendingRef.current = { kind: "replace-confirm", idx: rr.idx, row: rr.row, product: pr.product };
            return reply(`Row ${rr.row} already has ${row.item_name || "a material"}. Replace it with ${pr.product.name}? Say yes or no.`, "warn");
        }
        return applyToRow(rr.idx, rr.row, pr.product);
    };

    const doRemove = async (it: Intent) => {
        const rr = resolveRow(it.row);
        if ("error" in rr) return reply(rr.error, "warn");
        const row = live.current.displayedRows[rr.row - 1];
        if (!rowHasMaterial(row)) return reply(`Row ${rr.row} has no material to remove.`, "warn");
        const name = row.item_name || "the material";
        live.current.clearMaterial(rr.idx);
        toast({ title: "Voice Assistant", description: `Material removed from row ${rr.row}` });
        return reply(`Removed ${name} from row ${rr.row}.`, "ok");
    };

    const doDetails = async (it: Intent) => {
        if (it.row !== null && it.ordinal === null && !it.name) {
            const rr = resolveRow(it.row);
            if ("error" in rr) return reply(rr.error, "warn");
            const row: any = live.current.displayedRows[rr.row - 1];
            if (!rowHasMaterial(row) && !String(row.description || "").trim()) return reply(`Row ${rr.row} has no material or notes yet.`, "warn");
            const parts = [row.item_name || "No material selected"];
            if (row.category) parts.push(`category ${row.category}`);
            if (row.unit) parts.push(`unit ${row.unit}`);
            if (row.rate) parts.push(`rate ${row.rate}`);
            if (String(row.description || "").trim()) parts.push(`notes: ${String(row.description).trim()}`);
            return reply(`Row ${rr.row}: ${parts.join(", ")}.`);
        }
        const pr = resolveProduct(it);
        if ("ask" in pr) return reply(pr.ask);
        setSelected(pr.product); st.current.selected = pr.product;
        return reply(describeProduct(pr.product));
    };

    const applyNoteToRow = async (idx: number, row: number, text: string, mode: "set" | "append" | "clear") => {
        const updateNote = live.current.pageActions?.updateNote;
        if (!updateNote) return reply("I can't update notes here.", "warn");
        if (mode === "clear") {
            updateNote(idx, "");
            toast({ title: "Voice Assistant", description: `Cleared notes in row ${row}` });
            return reply(`Cleared notes in row ${row}.`, "ok");
        }
        const cur = String(live.current.allItems[idx]?.description || "").trim();
        const next = mode === "append" && cur ? `${cur}\n${text}` : text;
        updateNote(idx, next);
        toast({ title: "Voice Assistant", description: `Notes updated for row ${row}` });
        return reply(mode === "append" && cur ? `Added to row ${row} notes.` : `Updated notes for row ${row}.`, "ok");
    };

    const handleNoteIntent = async (it: Intent) => {
        if (!live.current.pageActions?.updateNote) return reply("I can't update notes here.", "warn");
        const action = it.noteAction || pendingNoteRef.current?.action || "set";
        const rowNum = it.row ?? (awaitingRef.current === "note_text" ? st.current.pendingRow : null);
        if (rowNum === null || rowNum === undefined) {
            pendingNoteRef.current = { text: it.note?.trim() || pendingNoteRef.current?.text || null, action };
            awaitingRef.current = "note_row";
            return reply(action === "clear" ? "Which row's notes should I clear?" : action === "read" ? "Which row's notes should I read?" : "Which row's notes should I update?");
        }
        const rr = resolveRow(rowNum);
        if ("error" in rr) return reply(rr.error, "warn");

        if (action === "read") {
            awaitingRef.current = null; pendingNoteRef.current = null; setPendingRow(null); st.current.pendingRow = null;
            const cur = String(live.current.displayedRows[rr.row - 1]?.description || "").trim();
            return reply(cur ? `Row ${rr.row} notes: ${cur}` : `Row ${rr.row} has no notes yet.`);
        }
        if (action === "clear") {
            awaitingRef.current = null; pendingNoteRef.current = null; setPendingRow(null); st.current.pendingRow = null;
            const cur = String(live.current.displayedRows[rr.row - 1]?.description || "").trim();
            if (!cur) return reply(`Row ${rr.row} has no notes to clear.`, "warn");
            return applyNoteToRow(rr.idx, rr.row, "", "clear");
        }

        const noteText = (it.note ?? pendingNoteRef.current?.text ?? "").trim();
        if (!noteText) {
            pendingNoteRef.current = { text: null, action };
            setPendingRow(rr.row); st.current.pendingRow = rr.row;
            awaitingRef.current = "note_text";
            return reply(`What should I write in row ${rr.row}'s notes?`);
        }

        awaitingRef.current = null; pendingNoteRef.current = null; setPendingRow(null); st.current.pendingRow = null;
        const existing = String(live.current.displayedRows[rr.row - 1]?.description || "").trim();
        if (action === "set" && existing) {
            const preview = existing.length > 80 ? `${existing.slice(0, 80)}…` : existing;
            pendingRef.current = { kind: "note-replace-confirm", idx: rr.idx, row: rr.row, text: noteText };
            return reply(`Row ${rr.row} already has notes ("${preview}"). Replace them with "${noteText}"? Say yes, append, or no.`, "warn");
        }
        return applyNoteToRow(rr.idx, rr.row, noteText, action);
    };

    const clearPendingFlows = () => {
        awaitingRef.current = null;
        pendingNoteRef.current = null;
        pendingDimsRef.current = null;
        pendingMoveRef.current = null;
        pendingImageRef.current = null;
        setPendingRow(null);
        st.current.pendingRow = null;
    };

    const handleDimensionsIntent = async (it: Intent) => {
        const setDimensions = live.current.pageActions?.setDimensions;
        if (!setDimensions) return reply("I can't edit dimensions here.", "warn");
        const mode = it.dimAction || pendingDimsRef.current?.mode || "set";
        const rowNum = it.row ?? (awaitingRef.current === "dims" ? st.current.pendingRow : null);
        if (rowNum === null || rowNum === undefined) {
            pendingDimsRef.current = { length: it.length ?? null, width: it.width ?? null, height: it.height ?? null, unit: it.unit ?? null, mode };
            awaitingRef.current = "dims_row";
            return reply(mode === "clear" ? "Which row's dimensions should I clear?" : "Which row's dimensions should I update?");
        }
        const rr = resolveRow(rowNum);
        if ("error" in rr) return reply(rr.error, "warn");

        if (mode === "clear") {
            clearPendingFlows();
            setDimensions(rr.idx, { mode: "clear" });
            toast({ title: "Voice Assistant", description: `Cleared dimensions for row ${rr.row}` });
            return reply(`Cleared dimensions for row ${rr.row}.`, "ok");
        }

        const length = it.length ?? pendingDimsRef.current?.length ?? null;
        const width = it.width ?? pendingDimsRef.current?.width ?? null;
        const height = it.height ?? pendingDimsRef.current?.height ?? null;
        const unit = it.unit ?? pendingDimsRef.current?.unit ?? null;
        if (!length && !width && !height && !unit) {
            pendingDimsRef.current = { length: null, width: null, height: null, unit: null, mode };
            setPendingRow(rr.row); st.current.pendingRow = rr.row;
            awaitingRef.current = "dims";
            return reply(`What dimensions for row ${rr.row}? Say e.g. 2 by 5 by 7, or length 2 width 5 height 7.`);
        }

        clearPendingFlows();
        setDimensions(rr.idx, { length, width, height, unit, mode });
        const parts = [length && `length ${length}`, width && `width ${width}`, height && `height ${height}`].filter(Boolean).join(", ");
        const unitNote = unit ? ` (${unit})` : "";
        toast({ title: "Voice Assistant", description: `Row ${rr.row} dimensions updated` });
        return reply(`${mode === "add_sub" ? "Added sub-dimensions" : "Updated dimensions"} for row ${rr.row}: ${parts || `unit ${unit}`}${unitNote}.`, "ok");
    };

    const handleMoveRowIntent = async (it: Intent) => {
        const moveRow = live.current.pageActions?.moveRow;
        if (!moveRow) return reply("I can't reorder rows here.", "warn");
        const total = live.current.displayedRows.length;
        if (total <= 1) return reply("There is only one row, so nothing can be moved.", "warn");

        const rowNum = it.row ?? (awaitingRef.current === "move_target" ? st.current.pendingRow : null);
        if (rowNum === null || rowNum === undefined) {
            pendingMoveRef.current = { targetRow: it.targetRow ?? null, direction: it.direction ?? null, count: it.count ?? null };
            awaitingRef.current = "move_row";
            return reply("Which row should I move?");
        }
        const rr = resolveRow(rowNum);
        if ("error" in rr) return reply(rr.error, "warn");
        const fromDisplayIdx = rr.row - 1;

        const targetRow = it.targetRow ?? pendingMoveRef.current?.targetRow ?? null;
        const direction = it.direction ?? pendingMoveRef.current?.direction ?? null;
        const steps = Math.max(it.count ?? pendingMoveRef.current?.count ?? 1, 1);

        if (direction === "swap" && targetRow !== null) {
            const tr = resolveRow(targetRow);
            if ("error" in tr) return reply(tr.error, "warn");
            if (tr.idx === rr.idx) return reply(`Row ${rr.row} and row ${tr.row} are the same row.`, "warn");
            const lo = Math.min(rr.idx, tr.idx);
            const hi = Math.max(rr.idx, tr.idx);
            moveRow(hi, lo);
            if (hi - lo > 1) moveRow(lo + 1, hi);
            clearPendingFlows();
            toast({ title: "Voice Assistant", description: `Swapped row ${rr.row} and row ${tr.row}` });
            return reply(`Swapped row ${rr.row} and row ${tr.row}.`, "ok");
        }

        let toDisplayIdx: number | null = null;
        if (direction === "top") toDisplayIdx = 0;
        else if (direction === "bottom") toDisplayIdx = total - 1;
        else if (direction === "up") toDisplayIdx = Math.max(0, fromDisplayIdx - steps);
        else if (direction === "down") toDisplayIdx = Math.min(total - 1, fromDisplayIdx + steps);
        else if (targetRow !== null) {
            const tr = resolveRow(targetRow);
            if ("error" in tr) return reply(tr.error, "warn");
            toDisplayIdx = tr.row - 1;
        }

        if (toDisplayIdx === null) {
            pendingMoveRef.current = null;
            setPendingRow(rr.row); st.current.pendingRow = rr.row;
            awaitingRef.current = "move_target";
            return reply(`Where should I move row ${rr.row}? Say e.g. to row 1, top, bottom, up, or down.`);
        }

        const toAllIdx = live.current.allItems.indexOf(live.current.displayedRows[toDisplayIdx]);
        if (toAllIdx < 0) return reply("Couldn't find that target position.", "warn");
        clearPendingFlows();
        if (rr.idx === toAllIdx) return reply(`Row ${rr.row} is already at position ${toDisplayIdx + 1}.`);
        moveRow(rr.idx, toAllIdx);
        toast({ title: "Voice Assistant", description: `Moved row ${rr.row} to position ${toDisplayIdx + 1}` });
        return reply(`Moved row ${rr.row} to position ${toDisplayIdx + 1}.`, "ok");
    };

    const handleViewImageIntent = async (it: Intent) => {
        const openPreview = live.current.pageActions?.openImagePreview;
        if (!openPreview) return reply("Image preview is not available here.", "warn");
        const scope = it.imageScope || "row";

        if (scope === "close") {
            openPreview(null);
            imageGalleryRef.current = null;
            return reply("Closed the image preview.", "ok");
        }
        if (scope === "next" || scope === "prev") {
            const gal = imageGalleryRef.current;
            if (!gal || !gal.items.length) return reply("No image list is open right now. Say e.g. view image of row 3.", "warn");
            const delta = scope === "next" ? 1 : -1;
            const nextIdx = (gal.index + delta + gal.items.length) % gal.items.length;
            gal.index = nextIdx;
            const item = gal.items[nextIdx];
            openPreview({ url: item.url, name: item.name });
            return reply(`Showing ${item.label} (${nextIdx + 1} of ${gal.items.length}): ${item.name}.`, "ok");
        }
        if (scope === "plan") {
            const imgs = (live.current.pageActions?.getPlanImages?.() || []).map((img, i) => ({
                url: img.url, name: img.name || `Site Photo ${i + 1}`, label: "site photo",
            }));
            if (!imgs.length) return reply("There are no plan-level site photos yet.", "warn");
            const idx = it.ordinal ? (it.ordinal === -1 ? imgs.length - 1 : it.ordinal - 1) : 0;
            if (idx < 0 || idx >= imgs.length) return reply(`There are only ${imgs.length} site photo${imgs.length === 1 ? "" : "s"}.`, "warn");
            imageGalleryRef.current = { items: imgs, index: idx };
            openPreview({ url: imgs[idx].url, name: imgs[idx].name });
            return reply(`Showing site photo ${idx + 1} of ${imgs.length}: ${imgs[idx].name}.`, "ok");
        }

        const cat = it.imageCategory || pendingImageRef.current?.category || "any";
        const ord = it.ordinal ?? pendingImageRef.current?.ordinal ?? null;
        if (it.row === null || it.row === undefined) {
            pendingImageRef.current = { category: cat, ordinal: ord };
            awaitingRef.current = "image_row";
            return reply("Which row's image should I show?");
        }
        const rr = resolveRow(it.row);
        if ("error" in rr) return reply(rr.error, "warn");
        clearPendingFlows();

        const row = live.current.displayedRows[rr.row - 1];
        const pre = (row?.preImages || []).map(img => ({ url: img.url, name: img.name || "Pre-work photo", label: "pre-work photo" }));
        const post = (row?.postImages || []).map(img => ({ url: img.url, name: img.name || "Post-work photo", label: "post-work photo" }));
        const list = cat === "pre" ? pre : cat === "post" ? post : [...pre, ...post];
        if (!list.length) {
            return reply(`Row ${rr.row} has no ${cat === "any" ? "" : `${cat}-work `}photos yet.`, "warn");
        }
        const idx = ord ? (ord === -1 ? list.length - 1 : ord - 1) : 0;
        if (idx < 0 || idx >= list.length) return reply(`Row ${rr.row} only has ${list.length} photo${list.length === 1 ? "" : "s"}.`, "warn");
        imageGalleryRef.current = { items: list, index: idx };
        openPreview({ url: list[idx].url, name: list[idx].name });
        return reply(`Showing ${list[idx].label} ${idx + 1} of ${list.length} for row ${rr.row}.${list.length > 1 ? " Say next image or close image." : ""}`, "ok");
    };

    const handleSelectRowsIntent = async (it: Intent) => {
        const selectRows = live.current.pageActions?.selectRows;
        if (!selectRows) return reply("Row selection is not available here.", "warn");
        const mode = it.selectAction || "select";
        if (mode === "all") {
            selectRows([], "all");
            return reply(`Selected all ${live.current.allItems.length} rows.`, "ok");
        }
        if (mode === "none") {
            selectRows([], "none");
            return reply("Cleared all row selections.", "ok");
        }
        const rowNums = it.rows?.length ? it.rows : (it.row !== null ? [it.row] : []);
        if (!rowNums.length) return reply("Which rows should I select? Say e.g. select row 2, or select all rows.", "warn");
        const ids: string[] = [];
        const resolved: number[] = [];
        for (const n of rowNums) {
            const rr = resolveRow(n);
            if ("error" in rr) return reply(rr.error, "warn");
            const id = live.current.allItems[rr.idx]?.id;
            if (id) { ids.push(id); resolved.push(rr.row); }
        }
        selectRows(ids, mode);
        return reply(`${mode === "unselect" ? "Deselected" : "Selected"} row${resolved.length === 1 ? "" : "s"} ${resolved.join(", ")}.`, "ok");
    };

    const handlePlanMetaIntent = async (it: Intent) => {
        const setMeta = live.current.pageActions?.setPlanMeta;
        const getMeta = live.current.pageActions?.getPlanMeta;
        if (!setMeta || !getMeta) return reply("I can't edit plan details here.", "warn");
        const field = it.metaField;
        const val = (it.value || "").trim();
        if (!field || !val) return reply("Tell me what to update, e.g. rename plan to Ground Floor, or set location to Bangalore.", "warn");

        if (field === "project") {
            const meta = getMeta();
            if (/^(none|no project|clear|remove)$/i.test(val)) {
                setMeta("project", "none");
                return reply("Cleared the associated project.", "ok");
            }
            const q = norm(val);
            const matches = (meta.projects || []).filter((p: any) => norm(p.name).includes(q));
            if (!matches.length) return reply(`I couldn't find a project matching "${val}".`, "warn");
            if (matches.length > 1) {
                const exact = matches.find((p: any) => norm(p.name) === q);
                if (!exact) return reply(`Multiple projects match "${val}": ${matches.slice(0, 4).map((p: any) => p.name).join(", ")}. Which one?`, "warn");
                setMeta("project", exact.id);
                return reply(`Associated project set to ${exact.name}.`, "ok");
            }
            setMeta("project", matches[0].id);
            return reply(`Associated project set to ${matches[0].name}.`, "ok");
        }
        if (field === "date") {
            const iso = /^(today)$/i.test(val) ? new Date().toISOString().split("T")[0] : val;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
                return reply(`Please give the date as YYYY-MM-DD (for example 2026-12-05), or say today.`, "warn");
            }
            setMeta("date", iso);
            return reply(`Plan date set to ${iso}.`, "ok");
        }
        setMeta(field, val);
        return reply(`${field === "name" ? "Plan name" : "Site location"} set to "${val}".`, "ok");
    };

    const handlePageActionIntent = async (it: Intent) => {
        const pa = live.current.pageActions;
        if (!pa) return reply("That action is not available here.", "warn");
        const act = it.pageAction;
        const meta = pa.getPlanMeta?.();
        switch (act) {
            case "save": {
                if (!meta?.name?.trim()) {
                    awaitingRef.current = "plan_name_for_save";
                    return reply("The plan needs a name before saving. What should I name this plan?");
                }
                const res = await pa.savePlan?.();
                return reply(res?.ok ? "Plan saved." : "Could not save the plan. Please check required fields.", res?.ok ? "ok" : "error");
            }
            case "export": pa.openExport?.(); return reply("Opened Export dialog.", "ok");
            case "email": pa.openEmail?.(); return reply("Opened Email Plan dialog.", "ok");
            case "save_template": {
                const tplName = (it.value || "").trim() || meta?.name?.trim() || "";
                if (!tplName) {
                    awaitingRef.current = "template_name";
                    return reply("What name should I save this template as?");
                }
                const ok = await pa.saveAsTemplate?.(tplName);
                return reply(ok ? `Saved template "${tplName}".` : "Failed to save template.", ok ? "ok" : "error");
            }
            case "check_duplicates": pa.checkDuplicates?.(); return reply("Checked the plan for duplicate rows.", "ok");
            case "new_version":
                if (!meta?.isEditing) return reply("Save the plan first before creating a new version.", "warn");
                pa.openNewVersion?.();
                return reply("Opened New Version dialog.", "ok");
            case "lock":
                if (!meta?.isEditing) return reply("Save the plan first before locking it.", "warn");
                pendingRef.current = { kind: "lock-confirm" };
                return reply("Lock this plan? Further editing will be disabled until unlocked by an admin. Say yes or no.", "warn");
            case "delete_version":
                if (!meta?.isEditing) return reply("There is no saved version to delete yet.", "warn");
                pendingRef.current = { kind: "delete-version-confirm" };
                return reply("Permanently delete this version? Say yes or no.", "warn");
            case "import": pa.openImport?.(); return reply("Opened Import Excel/PDF dialog.", "ok");
            case "compact_on": pa.setCompact?.(true); return reply("Compact view turned on.", "ok");
            case "compact_off": pa.setCompact?.(false); return reply("Compact view turned off.", "ok");
            case "compact_toggle": pa.setCompact?.("toggle"); return reply("Toggled compact view.", "ok");
            case "next_page": {
                const cur = meta?.currentPage || 1, tot = meta?.totalPages || 1;
                if (cur >= tot) return reply(`Already on the last page (${tot}).`);
                pa.setPage?.(cur + 1);
                return reply(`Moved to page ${cur + 1} of ${tot}.`, "ok");
            }
            case "prev_page": {
                const cur = meta?.currentPage || 1;
                if (cur <= 1) return reply("Already on page 1.");
                pa.setPage?.(cur - 1);
                return reply(`Moved to page ${cur - 1}.`, "ok");
            }
            case "go_page": {
                const tot = meta?.totalPages || 1, p = it.count || 1;
                if (p < 1 || p > tot) return reply(`There are ${tot} page${tot === 1 ? "" : "s"}.`, "warn");
                pa.setPage?.(p);
                return reply(`Switched to page ${p} of ${tot}.`, "ok");
            }
            case "filter_text":
                pa.setSearchFilter?.(it.value || "");
                return reply(it.value ? `Filtered table by "${it.value}".` : "Cleared table search filter.", "ok");
            case "clear_filter":
                pa.setSearchFilter?.("");
                pa.setCategoryFilter?.("all");
                return reply("Cleared table filters and showed all categories.", "ok");
            case "filter_category": {
                const v = (it.value || "").trim();
                if (!v || /^all$/i.test(v)) { pa.setCategoryFilter?.("all"); return reply("Showing all categories.", "ok"); }
                const cats = pa.getCategories?.() || [];
                const hit = cats.find(c => norm(c) === norm(v)) || cats.find(c => norm(c).includes(norm(v))) || v;
                pa.setCategoryFilter?.(hit);
                return reply(`Filtered to category ${hit}.`, "ok");
            }
            case "sort": {
                const valid = new Set(["none", "name-asc", "name-desc", "category-asc", "category-desc", "notes-asc", "notes-desc", "qty-desc", "qty-asc"]);
                const s = it.value && valid.has(it.value) ? it.value : "none";
                pa.setSort?.(s);
                return reply(s === "none" ? "Reset to manual order." : `Sorted items by ${s.replace("-", " ")}.`, "ok");
            }
            case "toggle_column":
                if (!it.value) return reply("Which column should I show or hide?", "warn");
                pa.toggleColumn?.(it.value);
                return reply(`Toggled the ${it.value} column.`, "ok");
            case "show_all_columns": pa.toggleColumn?.("all"); return reply("All columns are now visible.", "ok");
            case "reset_columns": pa.toggleColumn?.("reset"); return reply("Reset column layout to default.", "ok");
            case "assign_vendor":
            case "assign_user":
            case "assign_category": {
                if ((pa.getSelectedCount?.() || 0) === 0) {
                    return reply("Select one or more rows first (for example: select row 1 and 2), then ask me to assign.", "warn");
                }
                const kind = act === "assign_vendor" ? "vendor" : act === "assign_user" ? "user" : "category";
                pa.openAssignDialog?.(kind);
                return reply(`Opened Assign ${kind} dialog.`, "ok");
            }
            case "back":
                pendingRef.current = { kind: "back-confirm" };
                return reply("Go back to the Sketch Plans list? Unsaved changes will be lost. Say yes or no.", "warn");
            default:
                return reply("I didn't recognize that page action.", "warn");
        }
    };

    const handleTranscript = useCallback(async (raw: string) => {
        const text = raw.trim();
        if (!text || st.current.busy) return;
        if (disabled) return;
        setBusy(true); st.current.busy = true;
        setMicState("processing");
        say("user", text);
        try {
            // Pending yes/no confirmation first (kept local so a stray "yes" can never trigger anything else)
            const pend = pendingRef.current;
            if (pend) {
                const t = norm(text);
                if (/^(yes|yeah|yep|yup|sure|ok|okay|confirm|go ahead|do it|correct|proceed|replace it)\b/.test(t)) {
                    pendingRef.current = null;
                    if (pend.kind === "delete-confirm") {
                        live.current.pageActions?.removeRows(pend.idxs);
                        toast({ title: "Voice Assistant", description: `Deleted row${pend.rowNums.length === 1 ? "" : "s"} ${pend.rowNums.join(", ")}` });
                        await reply(`Deleted row${pend.rowNums.length === 1 ? "" : "s"} ${pend.rowNums.join(", ")}.`, "ok");
                    } else if (pend.kind === "note-replace-confirm") {
                        await applyNoteToRow(pend.idx, pend.row, pend.text, "set");
                    } else if (pend.kind === "lock-confirm") {
                        const ok = await live.current.pageActions?.lockPlan?.();
                        await reply(ok ? "Plan locked." : "Failed to lock plan.", ok ? "ok" : "error");
                    } else if (pend.kind === "delete-version-confirm") {
                        const ok = await live.current.pageActions?.deleteVersion?.();
                        if (!ok) await reply("Failed to delete version.", "error");
                    } else if (pend.kind === "back-confirm") {
                        live.current.pageActions?.goBack?.();
                    } else {
                        await applyToRow(pend.idx, pend.row, pend.product);
                    }
                    return;
                }
                if (pend.kind === "note-replace-confirm" && /^(append|add to it|add it|keep both)\b/.test(t)) {
                    pendingRef.current = null;
                    await applyNoteToRow(pend.idx, pend.row, pend.text, "append");
                    return;
                }
                if (/^(no|nope|nah|cancel|stop|dont|don t|never mind|leave it)\b/.test(t)) {
                    pendingRef.current = null;
                    await reply(pend.kind === "note-replace-confirm" ? "Okay, I left the notes unchanged." : "Okay, cancelled.");
                    return;
                }
                pendingRef.current = null; // anything else cancels the question and is treated as a new command
            }

            // Free-form text captures when answering a direct prompt
            if (awaitingRef.current === "note_text" && st.current.pendingRow !== null) {
                if (/^(cancel|stop|never mind|leave it|abort|no|nope)\b/.test(norm(text))) {
                    clearPendingFlows();
                    await reply("Okay, I left the notes unchanged.");
                    return;
                }
                const action = pendingNoteRef.current?.action === "append" ? "append" : "set";
                await handleNoteIntent({
                    intent: "note", query: null, kind: "any", ordinal: null, name: null,
                    row: st.current.pendingRow, message: null, note: text, noteAction: action,
                });
                return;
            }
            if (awaitingRef.current === "template_name") {
                if (/^(cancel|stop|never mind|leave it|abort|no|nope)\b/.test(norm(text))) {
                    clearPendingFlows();
                    await reply("Okay, cancelled saving template.");
                    return;
                }
                clearPendingFlows();
                const ok = await live.current.pageActions?.saveAsTemplate?.(text);
                await reply(ok ? `Saved template "${text}".` : "Failed to save template.", ok ? "ok" : "error");
                return;
            }
            if (awaitingRef.current === "plan_name_for_save") {
                if (/^(cancel|stop|never mind|leave it|abort|no|nope)\b/.test(norm(text))) {
                    clearPendingFlows();
                    await reply("Okay, cancelled saving.");
                    return;
                }
                clearPendingFlows();
                live.current.pageActions?.setPlanMeta?.("name", text);
                // Perform save on next tick? Wait: React setName is async, so notify user name is set & trigger save after microtask or inform user:
                setTimeout(() => { void live.current.pageActions?.savePlan?.(); }, 50);
                await reply(`Plan named "${text}" and saving now.`, "ok");
                return;
            }
            if (awaitingRef.current === "dims" && st.current.pendingRow !== null) {
                if (/^(cancel|stop|never mind|leave it|abort|no|nope)\b/.test(norm(text))) {
                    clearPendingFlows();
                    await reply("Okay, I left the dimensions unchanged.");
                    return;
                }
                const parsed = parseDimensionsReply(text);
                if (parsed.length || parsed.width || parsed.height || parsed.unit) {
                    await handleDimensionsIntent({
                        intent: "dimensions", query: null, kind: "any", ordinal: null, name: null,
                        row: st.current.pendingRow, message: null,
                        length: parsed.length, width: parsed.width, height: parsed.height, unit: parsed.unit,
                        dimAction: pendingDimsRef.current?.mode || "set",
                    });
                    return;
                }
            }

            // Direct row replies for row-awaiting prompts
            if (awaitingRef.current === "note_row" || awaitingRef.current === "dims_row" || awaitingRef.current === "move_row" || awaitingRef.current === "image_row") {
                const nt = norm(text);
                if (/^(cancel|stop|never mind|leave it|abort|no|nope)\b/.test(nt)) {
                    clearPendingFlows();
                    await reply("Okay, cancelled.");
                    return;
                }
                const parsedRow = parseDirectRowToken(text);
                if (parsedRow) {
                    const mode = awaitingRef.current;
                    if (mode === "note_row") {
                        await handleNoteIntent({
                            intent: "note", query: null, kind: "any", ordinal: null, name: null,
                            row: parsedRow, message: null,
                            note: pendingNoteRef.current?.text ?? null,
                            noteAction: pendingNoteRef.current?.action ?? "set",
                        });
                    } else if (mode === "dims_row") {
                        await handleDimensionsIntent({
                            intent: "dimensions", query: null, kind: "any", ordinal: null, name: null,
                            row: parsedRow, message: null,
                            length: pendingDimsRef.current?.length ?? null,
                            width: pendingDimsRef.current?.width ?? null,
                            height: pendingDimsRef.current?.height ?? null,
                            unit: pendingDimsRef.current?.unit ?? null,
                            dimAction: pendingDimsRef.current?.mode ?? "set",
                        });
                    } else if (mode === "move_row") {
                        await handleMoveRowIntent({
                            intent: "move_row", query: null, kind: "any", ordinal: null, name: null,
                            row: parsedRow, message: null,
                            targetRow: pendingMoveRef.current?.targetRow ?? null,
                            direction: pendingMoveRef.current?.direction ?? null,
                            count: pendingMoveRef.current?.count ?? null,
                        });
                    } else if (mode === "image_row") {
                        await handleViewImageIntent({
                            intent: "view_image", query: null, kind: "any", ordinal: pendingImageRef.current?.ordinal ?? null,
                            name: null, row: parsedRow, message: null,
                            imageScope: "row", imageCategory: pendingImageRef.current?.category ?? "any",
                        });
                    }
                    return;
                }
            }

            let it: Intent;
            try {
                const pq = awaitingRef.current === "row"
                    ? "Which row should it be added to?"
                    : awaitingRef.current === "product"
                        ? "Which material should go in the row?"
                        : awaitingRef.current === "note_row"
                            ? "Which row's notes should I update?"
                            : awaitingRef.current === "dims_row"
                                ? "Which row's dimensions should I update?"
                                : awaitingRef.current === "dims"
                                    ? "What dimensions (length, width, height) should I set?"
                                    : awaitingRef.current === "move_row"
                                        ? "Which row should I move?"
                                        : awaitingRef.current === "move_target"
                                            ? "Where should I move the row?"
                                            : awaitingRef.current === "image_row"
                                                ? "Which row's image should I show?"
                                                : null;
                const res = await apiFetch("/api/voice-assistant/interpret", {
                    method: "POST",
                    body: JSON.stringify({
                        transcript: text,
                        context: {
                            rowCount: live.current.displayedRows.length,
                            results: st.current.results.slice(0, 20).map(r => ({ name: r.name, type: r.type, category: r.category })),
                            selectedName: st.current.selected?.name || null,
                            pendingRow: st.current.pendingRow,
                            pendingQuestion: pq,
                        },
                    }),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                it = (await res.json()).intent;
            } catch (err) {
                console.error("[VoiceAssistant] interpret failed", err);
                await reply("I couldn't understand that because the assistant service is unreachable. Please check your connection and try again.", "error");
                return;
            }

            // Route follow-up answers if an awaiting prompt was active
            if (awaitingRef.current === "note_row") {
                if (it.intent === "note" || (it.intent === "select" && (it.row !== null || it.ordinal !== null))) {
                    await handleNoteIntent({ ...it, intent: "note", row: it.row ?? it.ordinal, note: it.note ?? pendingNoteRef.current?.text ?? null, noteAction: it.noteAction ?? pendingNoteRef.current?.action ?? "set" });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            } else if (awaitingRef.current === "dims_row") {
                if (it.intent === "dimensions" || (it.intent === "select" && (it.row !== null || it.ordinal !== null))) {
                    await handleDimensionsIntent({ ...it, intent: "dimensions", row: it.row ?? it.ordinal });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            } else if (awaitingRef.current === "dims") {
                if (it.intent === "dimensions" && (it.length || it.width || it.height || it.unit)) {
                    await handleDimensionsIntent({ ...it, row: it.row ?? st.current.pendingRow });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            } else if (awaitingRef.current === "move_row") {
                if (it.intent === "move_row" || (it.intent === "select" && (it.row !== null || it.ordinal !== null))) {
                    await handleMoveRowIntent({ ...it, intent: "move_row", row: it.row ?? it.ordinal });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            } else if (awaitingRef.current === "move_target") {
                if (it.intent === "move_row" || (it.intent === "select" && (it.row !== null || it.ordinal !== null))) {
                    await handleMoveRowIntent({ ...it, intent: "move_row", row: st.current.pendingRow, targetRow: it.targetRow ?? it.row ?? it.ordinal });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            } else if (awaitingRef.current === "image_row") {
                if (it.intent === "view_image" || (it.intent === "select" && (it.row !== null || it.ordinal !== null))) {
                    await handleViewImageIntent({ ...it, intent: "view_image", row: it.row ?? it.ordinal, imageScope: "row" });
                    return;
                }
                if (it.intent !== "clarify") clearPendingFlows();
            }

            switch (it.intent) {
                case "search": await doSearch(it); break;
                case "add": await requestAdd(it, "add"); break;
                case "replace": await requestAdd(it, "replace"); break;
                case "remove": await doRemove(it); break;
                case "note": await handleNoteIntent(it); break;
                case "dimensions": await handleDimensionsIntent(it); break;
                case "move_row": await handleMoveRowIntent(it); break;
                case "clone_row": {
                    if (!live.current.pageActions?.cloneRow) { await reply("I can't clone rows here.", "warn"); break; }
                    const rr = resolveRow(it.row);
                    if ("error" in rr) { await reply(rr.error, "warn"); break; }
                    live.current.pageActions.cloneRow(rr.idx);
                    await reply(`Cloned row ${rr.row}.`, "ok");
                    break;
                }
                case "set_unit": {
                    if (!live.current.pageActions?.setUnit) { await reply("I can't change units here.", "warn"); break; }
                    const rr = resolveRow(it.row);
                    if ("error" in rr) { await reply(rr.error, "warn"); break; }
                    if (!it.unit) { await reply("Which unit should I set? For example: feet, mm, sqft, nos.", "warn"); break; }
                    live.current.pageActions.setUnit(rr.idx, it.unit);
                    await reply(`Set row ${rr.row} unit to ${it.unit}.`, "ok");
                    break;
                }
                case "set_qty": {
                    if (!live.current.pageActions?.setQty) { await reply("I can't change quantities here.", "warn"); break; }
                    const rr = resolveRow(it.row);
                    if ("error" in rr) { await reply(rr.error, "warn"); break; }
                    if (!it.value) { await reply(`What quantity should I set for row ${rr.row}?`, "warn"); break; }
                    live.current.pageActions.setQty(rr.idx, it.value);
                    await reply(`Set row ${rr.row} quantity to ${it.value}.`, "ok");
                    break;
                }
                case "set_category": {
                    if (!live.current.pageActions?.setCategory) { await reply("I can't change categories here.", "warn"); break; }
                    const rr = resolveRow(it.row);
                    if ("error" in rr) { await reply(rr.error, "warn"); break; }
                    const rawCat = (it.value || "").trim();
                    if (!rawCat) { await reply(`Which category should I set for row ${rr.row}?`, "warn"); break; }
                    const cats = live.current.pageActions.getCategories?.() || [];
                    const matched = cats.find(c => norm(c) === norm(rawCat)) || cats.find(c => norm(c).includes(norm(rawCat))) || rawCat;
                    live.current.pageActions.setCategory(rr.idx, matched);
                    await reply(`Set row ${rr.row} category to ${matched}.`, "ok");
                    break;
                }
                case "view_image": await handleViewImageIntent(it); break;
                case "select_rows": await handleSelectRowsIntent(it); break;
                case "plan_meta": await handlePlanMetaIntent(it); break;
                case "page_action": await handlePageActionIntent(it); break;
                case "add_rows": {
                    const n = Math.min(Math.max(it.count || 1, 1), 20);
                    if (!live.current.pageActions) { await reply("I can't add rows here.", "warn"); break; }
                    live.current.pageActions.addRows(n);
                    toast({ title: "Voice Assistant", description: `${n} new row${n === 1 ? "" : "s"} added` });
                    await reply(`Added ${n} empty row${n === 1 ? "" : "s"} at the end of the plan.`, "ok");
                    break;
                }
                case "delete_rows": {
                    const total = live.current.displayedRows.length;
                    let nums: number[] = [];
                    if (it.rowsFrom) {
                        const c = Math.max(it.count || 1, 1);
                        nums = it.rowsFrom === "first" ? Array.from({ length: c }, (_, i) => i + 1) : Array.from({ length: c }, (_, i) => total - i).reverse();
                    } else if (it.rows && it.rows.length) nums = it.rows;
                    if (!nums.length) { await reply("Which rows should I delete? For example: delete row 3, or delete the first two rows.", "warn"); break; }
                    const bad = nums.filter(n => n < 1 || n > total);
                    if (bad.length) { await reply(`There ${total === 1 ? "is" : "are"} only ${total} row${total === 1 ? "" : "s"}, so I can't delete row ${bad[0]}.`, "warn"); break; }
                    if (nums.length >= total) { await reply("That would delete every row. At least one row must stay, so I did nothing.", "warn"); break; }
                    if (!live.current.pageActions) { await reply("I can't delete rows here.", "warn"); break; }
                    const idxs = nums.map(n => live.current.allItems.indexOf(live.current.displayedRows[n - 1])).filter(i => i >= 0);
                    const sorted = [...nums].sort((a, b) => a - b);
                    pendingRef.current = { kind: "delete-confirm", idxs, rowNums: sorted };
                    await reply(`Delete row${sorted.length === 1 ? "" : "s"} ${sorted.join(", ")}? This removes the whole row${sorted.length === 1 ? "" : "s"}. Say yes or no.`, "warn");
                    break;
                }
                case "bom": {
                    if (!live.current.pageActions) { await reply("I can't open the BOM here.", "warn"); break; }
                    if (it.action === "preview") {
                        live.current.pageActions.previewBom();
                        await reply("I opened the BOM preview.", "ok");
                    } else {
                        live.current.pageActions.generateBom();
                        await reply("I opened Generate BOM Now. Please review the project and version, and confirm it yourself.", "ok");
                    }
                    break;
                }
                case "details": await doDetails(it); break;
                case "select": {
                    // A bare "second one" / "row 4" – only act when the earlier turn left a precise question open.
                    if (awaitingRef.current === "row" && it.row !== null && it.ordinal === null && !it.name) { await requestAdd(it, "add"); break; }
                    if (awaitingRef.current === "product" && st.current.pendingRow !== null && (it.ordinal !== null || it.name)) { await requestAdd({ ...it, row: st.current.pendingRow }, "replace"); break; }
                    if (it.ordinal !== null || it.name) {
                        const pr = resolveProduct(it);
                        if ("ask" in pr) { await reply(pr.ask); break; }
                        setSelected(pr.product); st.current.selected = pr.product;
                        awaitingRef.current = "row";
                        await reply(`Selected ${pr.product.name}. Which row should I add it to?`);
                        break;
                    }
                    await reply("I didn't catch what to do. You can say, for example, add the first product to row 3.");
                    break;
                }
                case "confirm_yes":
                case "confirm_no":
                    await reply("There's nothing waiting for confirmation right now.");
                    break;
                case "smalltalk":
                    await reply(it.message || "Hello! Ask me to search for materials, or add one to a row.");
                    break;
                default:
                    await reply(it.message || "Sorry, I didn't understand. I can search materials, add or remove materials, update row notes, add or delete rows, and open the BOM.", "warn");
            }
        } catch (err) {
            console.error("[VoiceAssistant] error", err);
            await reply("Something went wrong with that command. Nothing was changed.", "error");
        } finally {
            setBusy(false); st.current.busy = false;
            if (st.current.active) resumeListening();
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [disabled, say, reply, resumeListening]);
    handleTranscriptRef.current = handleTranscript;

    // ---------- Turn ON / OFF ----------
    const turnOn = useCallback(() => {
        stopAutoRef.current = false;
        st.current.micWanted = true;
        st.current.active = true;
        setActive(true);
        setHistory([{
            role: "assistant", text: sttSupported
                ? "Voice assistant is on. Try: \"Search for gypsum products\", then \"Add the first product to row 4\"."
                : "Voice assistant is on, but this browser doesn't support speech recognition (use Chrome or Edge). You can type commands below."
        }]);
        if (sttSupported) { setMicState("listening"); setTimeout(() => startRecognition(), 50); } else setMicState("unavailable");
        apiFetch("/api/voice-assistant/status").then(r => r.json()).then(d => {
            if (d && d.ai === false) say("assistant", "Note: the AI key (OPENAI_API_KEY) is not set on the server, so I'm using basic command matching. Short, clear commands work best.", "warn");
        }).catch(() => { /* ignore */ });
    }, [sttSupported, startRecognition]);

    const turnOff = useCallback(() => {
        st.current.active = false;
        setActive(false);
        stopRecognition();
        if (ttsSupported) { try { window.speechSynthesis.cancel(); } catch { /* ignore */ } }
        speakingRef.current = false;
        pendingRef.current = null;
        clearPendingFlows();
        imageGalleryRef.current = null;
        setMicState("off");
        setResults([]); setTotalFound(0); setSelected(null); setPendingRow(null); setHistory([]); setInterim("");
        st.current.results = []; st.current.selected = null; st.current.pendingRow = null;
    }, [stopRecognition, ttsSupported]);

    const toggleMic = () => {
        if (!sttSupported) return;
        if (micState === "listening" || recRef.current) {
            st.current.micWanted = false;
            stopRecognition();
            setMicState("off");
        } else {
            st.current.micWanted = true;
            stopAutoRef.current = false;
            setMicState("listening");
            startRecognition();
        }
    };

    // Stop when the plan becomes locked/read-only, and on unmount.
    useEffect(() => { if (disabled && st.current.active) turnOff(); }, [disabled, turnOff]);
    useEffect(() => () => {
        st.current.active = false;
        const r = recRef.current; recRef.current = null;
        if (r) { r.onend = null; try { r.abort(); } catch { /* ignore */ } }
        try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
    }, []);

    // After speech ends, go back to listening.
    useEffect(() => {
        if (!active || busy) return;
        if (micState === "speaking") {
            const t = setInterval(() => { if (!speakingRef.current) { clearInterval(t); resumeListening(); } }, 200);
            return () => clearInterval(t);
        }
    }, [micState, active, busy, resumeListening]);

    const stopSpeaking = () => { try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } };

    const submitTyped = () => {
        const t = typed.trim();
        if (!t) return;
        setTyped("");
        void handleTranscript(t);
    };

    const statusLabel = useMemo(() => ({
        off: "Mic paused", listening: "Listening…", processing: "Thinking…", speaking: "Speaking…",
        denied: "Microphone blocked", unavailable: "Speech input unsupported", error: "Mic unavailable",
    } as const)[micState], [micState]);

    if (disabled) return null;

    return (
        <>
            <Button
                type="button"
                size="sm"
                variant={active ? "default" : "outline"}
                onClick={() => (active ? turnOff() : turnOn())}
                aria-pressed={active}
                title={active ? "Turn voice assistant off" : "Turn voice assistant on"}
                className={cn("h-7 gap-1.5 text-xs", active && "bg-indigo-600 hover:bg-indigo-700 text-white")}
                data-testid="voice-assistant-toggle"
            >
                <Mic className="h-3.5 w-3.5" />
                Voice Assistant
                <span className={cn("ml-0.5 text-[10px] font-semibold uppercase", active ? "text-indigo-100" : "text-slate-400")}>{active ? "On" : "Off"}</span>
            </Button>

            {active && (
                <div
                    className="fixed bottom-4 right-24 z-40 w-[400px] max-w-[calc(100vw-1.5rem)] h-[min(80vh,640px)] flex flex-col rounded-2xl border border-slate-200 bg-white shadow-2xl"
                    role="dialog"
                    aria-label="Voice assistant"
                    data-testid="voice-assistant-panel"
                >
                    <div className="flex items-center gap-2 px-3 py-2 border-b bg-indigo-50/60 rounded-t-2xl">
                        <Bot className="h-4 w-4 text-indigo-600" />
                        <div className="flex-1 min-w-0">
                            <div className="text-sm font-semibold text-slate-800 leading-tight">Voice Assistant</div>
                            <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
                                <span className={cn("inline-block h-2 w-2 rounded-full",
                                    micState === "listening" ? "bg-emerald-500 animate-pulse" :
                                        micState === "processing" ? "bg-amber-500 animate-pulse" :
                                            micState === "speaking" ? "bg-indigo-500 animate-pulse" :
                                                micState === "off" ? "bg-slate-300" : "bg-red-500")} />
                                {statusLabel}
                            </div>
                        </div>
                        {micState === "speaking" && (
                            <Button type="button" size="sm" variant="destructive" className="h-7 px-2 text-[11px]" onClick={stopSpeaking} title="Stop speaking">Stop</Button>
                        )}
                        <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={() => { setMuted(m => { if (!m) try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } return !m; }); }} title={muted ? "Unmute spoken replies" : "Mute spoken replies"} disabled={!ttsSupported}>
                            {muted || !ttsSupported ? <VolumeX className="h-4 w-4 text-slate-400" /> : <Volume2 className="h-4 w-4 text-indigo-600" />}
                        </Button>
                        <Button type="button" variant={micState === "listening" ? "default" : "outline"} size="icon" className={cn("h-7 w-7", micState === "listening" && "bg-emerald-600 hover:bg-emerald-700")} onClick={toggleMic} title={micState === "listening" ? "Pause microphone" : "Start listening"} disabled={!sttSupported || busy}>
                            {micState === "listening" ? <Mic className="h-4 w-4" /> : <MicOff className="h-4 w-4" />}
                        </Button>
                        <Button type="button" variant="ghost" size="icon" className="h-7 w-7" onClick={turnOff} title="Turn off">
                            <X className="h-4 w-4" />
                        </Button>
                    </div>

                    {results.length > 0 && (
                        <div className="shrink-0 max-h-[38%] overflow-y-auto border-b bg-slate-50/60 px-3 py-2">
                            <div className="space-y-1.5" data-testid="voice-results">
                                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                                    Results ({results.length}{totalFound > results.length ? ` of ${totalFound}` : ""}){pendingRow !== null && ` · for row ${pendingRow}`}
                                </div>
                                {results.map((r, i) => (
                                    <button
                                        type="button"
                                        key={r.key}
                                        onClick={() => { setSelected(r); st.current.selected = r; awaitingRef.current = "row"; say("assistant", `Selected ${r.name}. Say which row to add it to.`); }}
                                        className={cn("w-full text-left rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                                            selected?.key === r.key ? "border-indigo-500 bg-indigo-50" : "border-slate-200 hover:bg-slate-50")}
                                    >
                                        <div className="flex items-start gap-2">
                                            <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-slate-200 text-[10px] font-bold text-slate-700">{i + 1}</span>
                                            <div className="min-w-0 flex-1">
                                                <div className="font-medium text-slate-800 break-words">{r.name}</div>
                                                <div className="text-[11px] text-slate-500">
                                                    {[r.type, r.category, r.unit && `Unit: ${r.unit}`, r.rate ? `Rate: ${r.rate}` : "", r.code && `Code: ${r.code}`].filter(Boolean).join(" · ")}
                                                </div>
                                                {r.description && <div className="mt-0.5 text-[11px] text-slate-400 line-clamp-2">{r.description}</div>}
                                            </div>
                                        </div>
                                    </button>
                                ))}
                            </div>
                        </div>
                    )}
                    <div ref={scrollRef} className="flex-1 min-h-[90px] overflow-y-auto px-3 py-2 space-y-2">
                        {history.map((m, i) => (
                            <div key={i} className={cn("flex gap-2 text-xs", m.role === "user" && "justify-end")}>
                                {m.role === "assistant" && <Bot className="h-4 w-4 mt-0.5 shrink-0 text-indigo-500" />}
                                <div className={cn("rounded-lg px-2.5 py-1.5 max-w-[85%] whitespace-pre-line leading-snug",
                                    m.role === "user" ? "bg-indigo-600 text-white" :
                                        m.tone === "ok" ? "bg-emerald-50 text-emerald-900 border border-emerald-200" :
                                            m.tone === "warn" ? "bg-amber-50 text-amber-900 border border-amber-200" :
                                                m.tone === "error" ? "bg-red-50 text-red-800 border border-red-200" : "bg-slate-100 text-slate-800")}>
                                    {m.text}
                                </div>
                                {m.role === "user" && <UserIcon className="h-4 w-4 mt-0.5 shrink-0 text-slate-400" />}
                            </div>
                        ))}
                        {interim && <div className="text-xs italic text-slate-400 text-right">{interim}…</div>}
                        {busy && <div className="flex items-center gap-1.5 text-xs text-slate-400"><Loader2 className="h-3 w-3 animate-spin" /> Working…</div>}

                    </div>

                    <div className="flex items-center gap-2 border-t px-3 py-2">
                        <Input
                            value={typed}
                            onChange={e => setTyped(e.target.value)}
                            onKeyDown={e => { if (e.key === "Enter") submitTyped(); }}
                            placeholder="Or type a command…"
                            className="h-8 text-xs"
                            disabled={busy}
                        />
                        <Button type="button" size="icon" className="h-8 w-8" onClick={submitTyped} disabled={busy || !typed.trim()} title="Send">
                            <Send className="h-3.5 w-3.5" />
                        </Button>
                    </div>
                </div>
            )}
        </>
    );
}