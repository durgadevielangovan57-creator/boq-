// BOQ AI assistant: general answers, BOM with vendor rates, Tamil/English voice.
// Read-only on the database. Uses OPENAI_API_KEY from the server environment.
import express, { Router } from "express";
import { authMiddleware } from "../middleware";
import { query } from "../db/client";

const router = Router();
const OPENAI = "https://api.openai.com/v1";
const RATE_ROLES = new Set(["admin", "software_team", "purchase_team", "product_manager", "pre_sales", "finance_team"]);

type Msg = { role: "user" | "assistant"; content: string };
export type BomRow = {
    item: string; shop: string; description: string; unit: string;
    qty: number; roundOff: number; rate: number; amount: number; source: "Vendor" | "Estimate";
};

function apiKey(): string {
    const key = process.env.OPENAI_API_KEY;
    if (!key) throw new Error("OPENAI_API_KEY is not set in .env");
    return key;
}

async function callOpenAI(path: string, body: any, ms: number): Promise<any> {
    const isForm = body instanceof FormData;
    const res = await fetch(`${OPENAI}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey()}`, ...(isForm ? {} : { "Content-Type": "application/json" }) },
        body: isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
}

const outputText = (data: any): string =>
    (data.output || [])
        .flatMap((o: any) => o.content || [])
        .filter((c: any) => c.type === "output_text")
        .map((c: any) => c.text)
        .join("")
        .trim();

function parseJson(text: string): any {
    try {
        return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    } catch {
        return null;
    }
}

// Vendor rates from the materials table (approved and active only)
async function findVendorRates(terms: string[]): Promise<any[]> {
    const found = new Map<string, any>();
    for (const term of terms.slice(0, 8)) {
        // "18 mm plywood" -> ["18mm", "plywood"]
        const words = term.toLowerCase().replace(/(\d)\s+mm\b/g, "$1mm").split(/\s+/).filter(Boolean).slice(0, 5);
        if (!words.length) continue;
        const haystack = `regexp_replace(lower(concat_ws(' ', m.name, m.brandname, m.category, m.technicalspecification)), '([0-9])\\s+mm', '\\1mm', 'g')`;
        const where = words.map((_, i) => `${haystack} LIKE $${i + 1}`).join(" AND ");
        const result = await query(
            `SELECT m.id::text AS id, m.name, m.brandname, m.unit, m.rate, s.name AS shop
         FROM materials m LEFT JOIN shops s ON s.id = m.shop_id
        WHERE m.approved IS TRUE AND COALESCE(m.disabled, false) = false AND m.rate > 0 AND ${where}
        ORDER BY m.rate ASC LIMIT 15`,
            words.map((w) => `%${w}%`),
        );
        result.rows.forEach((r: any) => found.set(r.id, r));
    }
    return Array.from(found.values());
}

const ROUTER_PROMPT = `You route messages for a BOQ assistant used for interior fit-out work in Chennai.
Return only JSON: {"action":"answer"|"clarify"|"bom","reply":"","materials":[]}
- "answer": greeting, general question, explanation or rate enquiry.
- "clarify": a BOM/BOQ is requested but dimensions or system details are missing. Put short questions in "reply", in simple English.
- "bom": a BOM/BOQ is requested (or a change to the last one) and the details are enough.
"materials": short English search terms for materials involved, e.g. ["18mm plywood","laminate","hinge"]. Empty if none.`;

const ANSWER_PROMPT = `You are an accurate, helpful assistant inside a BOQ application (interior fit-out, Chennai).
Answer any question directly, like ChatGPT would. Use web search for current facts.
For material rates, use the VENDOR RATES list first and name the vendor. Say clearly when a figure comes from the web and not from our vendors.
Never invent rates or specifications. Always reply in simple English. Plain text, no markdown headings or bold.`;

const BOM_PROMPT = `You are a Senior Quantity Surveyor preparing an interior fit-out BOM in Chennai.
Return only JSON: {"rows":[{"item":"","description":"","unit":"","qty":0,"materialId":"","estimatedRate":0}],"notes":""}
Rules:
- Derive every quantity from the given dimensions. Never assume missing geometry.
- Include hardware and consumables as measurable quantities, never lump sum. No wastage unless asked.
- If an item matches the VENDOR RATES list (same material and thickness), set materialId to its id and give qty in that item's unit. Choose the lowest rate unless the user names a brand or vendor.
- Otherwise leave materialId empty and give estimatedRate in INR per unit, using web search.
- "notes": short sheet-size and calculation basis, so a person can check it.
- Include the complete BOM again when the user asks for a change.`;

const cell = (v: unknown) => String(v ?? "").replace(/\|/g, "/").replace(/\n/g, " ");

router.post("/chat", authMiddleware, async (req, res) => {
    try {
        const message = String(req.body?.message || "").trim().slice(0, 4000);
        if (!message) return res.status(400).json({ message: "message is required" });
        const history: Msg[] = (Array.isArray(req.body?.history) ? req.body.history : [])
            .slice(-10)
            .map((m: any): Msg => ({ role: m.role === "bot" ? "assistant" : "user", content: String(m.text || "") }));
        const input: Msg[] = [...history, { role: "user", content: message }];

        const route = parseJson(outputText(await callOpenAI("/responses",
            { model: "gpt-6-luna", instructions: ROUTER_PROMPT, input }, 30000))) || { action: "answer", materials: [message] };
        if (route.action === "clarify" && route.reply) return res.json({ reply: route.reply });

        // Vendor rates are only shown to internal roles
        const canSeeRates = RATE_ROLES.has(req.user!.role);
        const vendor = canSeeRates ? await findVendorRates((route.materials || []).map(String)) : [];
        const vendorText = !canSeeRates
            ? "Not available to this user. Do not quote any vendor rates."
            : vendor.length
                ? vendor.map((v) => `id=${v.id} | ${v.name} | ${v.brandname || "-"} | ${v.unit} | INR ${v.rate} | ${v.shop || "-"}`).join("\n")
                : "No matching item found.";

        const isBom = route.action === "bom";
        const text = outputText(await callOpenAI("/responses", {
            model: "gpt-6.2-sol",
            instructions: `${isBom ? BOM_PROMPT : ANSWER_PROMPT}\n\nVENDOR RATES:\n${vendorText}`,
            tools: [{ type: "web_search" }],
            input,
        }, 120000));

        const bom = isBom ? parseJson(text) : null;
        if (!bom?.rows?.length) return res.json({ reply: text || "Sorry, I could not prepare an answer." });

        // Rates, vendor names and amounts are set here, not by the AI
        const byId = new Map(vendor.map((v) => [v.id, v]));
        const rows: BomRow[] = bom.rows.map((r: any) => {
            const match = byId.get(String(r.materialId || ""));
            const qty = Number(r.qty) || 0;
            const roundOff = Math.ceil(Number(qty.toFixed(2)));
            const rate = Number(match ? match.rate : r.estimatedRate) || 0;
            return {
                item: String(match ? match.name : r.item || ""),
                shop: match ? match.shop || "-" : "-",
                description: String(r.description || ""),
                unit: String(match ? match.unit : r.unit || ""),
                qty, roundOff, rate,
                amount: Number((roundOff * rate).toFixed(2)),
                source: match ? "Vendor" : "Estimate",
            };
        });
        const total = rows.reduce((sum, r) => sum + r.amount, 0);
        const reply = [
            "| Item | Vendor | Unit | Qty | Rate (₹) | Amount (₹) |",
            "| --- | --- | --- | --- | --- | --- |",
            ...rows.map((r) => `| ${cell(r.item)} | ${r.source === "Vendor" ? cell(r.shop) : "Estimate"} | ${cell(r.unit)} | ${r.roundOff} | ${r.rate} | ${r.amount} |`),
            "",
            `Total: ₹${total.toLocaleString("en-IN")}`,
            bom.notes ? `Notes: ${bom.notes}` : "",
        ].join("\n");
        res.json({ reply, rows });
    } catch (err: any) {
        console.error("[boq-ai] chat error:", err.message);
        const reason = err.message.includes("OPENAI_API_KEY") ? "OPENAI_API_KEY is not set in the server .env file."
            : err.message.startsWith("OpenAI ") ? `The AI service returned an error (${err.message.split(":")[0]}). See the server terminal.`
                : err.name === "TimeoutError" ? "The AI took too long. Please try again."
                    : "The assistant could not answer. See the server terminal.";
        res.status(500).json({ message: reason });
    }
});

// Voice: Tamil / English / mixed speech -> clear English text
router.post("/voice", authMiddleware, express.raw({ type: "audio/*", limit: "10mb" }), async (req, res) => {
    try {
        if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ message: "No audio" });
        const type = req.headers["content-type"] || "audio/webm";
        const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm";
        const form = new FormData();
        form.append("model", "gpt-transcribe");
        form.append("file", new Blob([new Uint8Array(req.body)], { type }), `voice.${ext}`);
        const transcript = await callOpenAI("/audio/transcriptions", form, 30000);
        if (!transcript.text?.trim()) return res.json({ text: "" });

        const english = await callOpenAI("/responses", {
            model: "gpt-6-luna",
            instructions: "Rewrite this speech transcript in clear, simple English. It may be Tamil, English or mixed, about interior fit-out work. Keep every number, unit, brand and material exactly. Do not answer it or add anything.",
            input: transcript.text,
        }, 20000);
        res.json({ text: outputText(english) });
    } catch (err: any) {
        console.error("[boq-ai] voice error:", err.message);
        res.status(500).json({ message: "Voice could not be processed" });
    }
});

export default router;
