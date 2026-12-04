/**
 * Voice Assistant (Sketch a Plan) — intent recognition endpoint.
 *
 * Isolated, additive module. It does NOT touch the database and does NOT modify
 * anything: it only turns a spoken transcript (+ small conversation context sent
 * by the client) into a structured intent. Material search itself is done by the
 * client through the existing GET /api/materials/search endpoint, and rows are
 * changed through the existing Sketch a Plan selection logic.
 *
 * The AI credential (OPENAI_API_KEY) is read from the server environment only.
 * If it is missing or the AI call fails, a deterministic rule-based parser is used
 * so the assistant keeps working.
 */
import type { Express, Request, Response } from "express";
import { authMiddleware } from "./middleware";

type Intent =
  | "search"
  | "add"
  | "replace"
  | "remove"
  | "details"
  | "select"
  | "add_rows"
  | "delete_rows"
  | "clone_row"
  | "move_row"
  | "dimensions"
  | "set_unit"
  | "set_qty"
  | "set_category"
  | "note"
  | "view_image"
  | "select_rows"
  | "plan_meta"
  | "page_action"
  | "bom"
  | "confirm_yes"
  | "confirm_no"
  | "clarify"
  | "smalltalk";

interface ParsedIntent {
  intent: Intent;
  query: string | null; // search keywords, e.g. "gypsum"
  kind: "any" | "material" | "product";
  ordinal: number | null; // 1-based position in results or photos; -1 = last
  name: string | null; // product name mentioned by the user
  row: number | null; // 1-based row number; -1 = last row
  targetRow: number | null; // move_row destination 1-based position (-1 = last/bottom)
  direction: "up" | "down" | "top" | "bottom" | "swap" | null; // move_row direction
  message: string | null; // short spoken text for clarify / smalltalk
  count: number | null; // add_rows / delete_rows / move_row steps / page number
  rows: number[] | null; // delete_rows / select_rows: explicit 1-based row numbers
  rowsFrom: "first" | "last" | null; // delete_rows: "first N rows" / "last N rows"
  length: string | null; // dimensions: length
  width: string | null; // dimensions: width
  height: string | null; // dimensions: height
  unit: string | null; // dimensions / set_unit: normalized unit key
  dimAction: "set" | "clear" | "add_sub" | null; // dimensions action
  note: string | null; // note: text to write/append to a row's notes
  noteAction: "set" | "append" | "clear" | "read" | null; // note action
  imageScope: "row" | "plan" | "close" | "next" | "prev" | null; // view_image
  imageCategory: "pre" | "post" | "any" | null; // view_image
  selectAction: "select" | "unselect" | "all" | "none" | null; // select_rows
  metaField: "name" | "location" | "date" | "project" | null; // plan_meta
  pageAction:
  | "save"
  | "export"
  | "email"
  | "save_template"
  | "check_duplicates"
  | "new_version"
  | "lock"
  | "delete_version"
  | "import"
  | "compact_on"
  | "compact_off"
  | "compact_toggle"
  | "next_page"
  | "prev_page"
  | "go_page"
  | "filter_text"
  | "clear_filter"
  | "filter_category"
  | "sort"
  | "toggle_column"
  | "show_all_columns"
  | "reset_columns"
  | "assign_vendor"
  | "assign_user"
  | "assign_category"
  | "back"
  | null;
  value: string | null; // generic string payload (qty, category, meta value, filter, sort key, column key, template name)
  action: "preview" | "generate" | null; // bom
  source: "ai" | "rules";
}

const ORDINALS: Record<string, number> = {
  first: 1, "1st": 1, one: 1, second: 2, "2nd": 2, two: 2, third: 3, "3rd": 3, three: 3,
  fourth: 4, "4th": 4, four: 4, fifth: 5, "5th": 5, five: 5, sixth: 6, "6th": 6, six: 6,
  seventh: 7, "7th": 7, seven: 7, eighth: 8, "8th": 8, eight: 8, ninth: 9, "9th": 9, nine: 9,
  tenth: 10, "10th": 10, ten: 10, last: -1,
};

const STOP_WORDS = new Set([
  "search", "for", "find", "show", "me", "available", "all", "the", "any", "some", "products", "product",
  "materials", "material", "items", "item", "list", "look", "up", "get", "give", "what", "are", "is",
  "there", "do", "you", "have", "please", "a", "an", "of", "can", "i", "see", "tell", "about", "with", "in",
]);

const UNIT_ALIASES: Record<string, string> = {
  feet: "feet", foot: "feet", ft: "feet",
  mm: "mm", millimeter: "mm", millimeters: "mm", millimetre: "mm", millimetres: "mm",
  inch: "inch", inches: "inch", in: "inch",
  cm: "cm", centimeter: "cm", centimeters: "cm", centimetre: "cm", centimetres: "cm",
  meter: "meter", meters: "meter", metre: "meter", metres: "meter", m: "meter",
  sqft: "sqft", "sq ft": "sqft", "square feet": "sqft", "square foot": "sqft",
  sqmt: "sqmt", sqm: "sqmt", "sq m": "sqmt", "square meter": "sqmt", "square meters": "sqmt", "square metre": "sqmt",
  rft: "rft", "running feet": "rft",
  rmt: "rmt", "running meter": "rmt", "running meters": "rmt",
  cmt: "cmt", "cubic meter": "cmt", "cubic meters": "cmt",
  cft: "cft", "cubic feet": "cft", "cubic foot": "cft",
  nos: "nos", no: "nos", number: "nos", numbers: "nos",
  pcs: "pcs", pc: "pcs", piece: "pcs", pieces: "pcs",
  kg: "kg", kgs: "kg", kilogram: "kg", kilograms: "kg",
  litre: "litre", litres: "litre", liter: "litre", liters: "litre", ltr: "litre", ltrs: "litre",
  set: "set", sets: "set",
  ls: "ls", "lump sum": "ls", lumpsum: "ls",
};

function normalizeUnit(u: any): string | null {
  if (typeof u !== "string" || !u.trim()) return null;
  const k = u.toLowerCase().replace(/[.\s]+/g, " ").trim();
  return UNIT_ALIASES[k] || null;
}

const NUMBER_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4",
  five: "5", six: "6", seven: "7", eight: "8", ate: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15",
  sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
  thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100",
};

function normalizeSpokenNumbers(text: string): string {
  let out = text.toLowerCase().replace(/\b(\d+)\s+point\s+(\d+)\b/g, "$1.$2");
  out = out.replace(/\b([a-z]+)\b/g, (w) => NUMBER_WORDS[w] ?? w);
  out = out.replace(/\b(\d+)\s+point\s+(\d+)\b/g, "$1.$2");
  return out;
}

function extractDimensionsFromText(raw: string): { length: string | null; width: string | null; height: string | null; unit: string | null } {
  const withoutRow = raw
    .replace(/\b(?:row(?:\s+(?:number|no\.?))?\s+\w+|\w+\s+row)\b/gi, " ")
    .replace(/\b(?:dimension|dimensions|dims|size|measurement|measurements)\b/gi, " ");
  let unit: string | null = null;
  const unitRegex = /\b(square\s+feet|square\s+foot|square\s+meters?|square\s+metre|sq\s*ft|sq\s*mt|sq\s*m|running\s+feet|running\s+meters?|cubic\s+meters?|cubic\s+feet|lump\s+sum|millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|kilograms?|inches|inch|feet|foot|lit(?:re|er)s?|pieces?|lumpsum|sqft|sqmt|rft|rmt|cmt|cft|nos|pcs|ltrs?|kgs?|ft|mm|cm|ls|set)\b/i;
  const um = withoutRow.match(unitRegex);
  if (um) unit = normalizeUnit(um[1]);

  const normText = normalizeSpokenNumbers(withoutRow)
    .replace(/\b(len|lent|long|l)\b/g, "length")
    .replace(/\b(wid|with|breadth|wide|w)\b/g, "width")
    .replace(/\b(hight|high|hite|depth|thickness|h)\b/g, "height");

  let length: string | null = null;
  let width: string | null = null;
  let height: string | null = null;
  const lm = normText.match(/\blength\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
  const wm = normText.match(/\bwidth\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
  const hm = normText.match(/\bheight\s*(?:is|=|:|of)?\s*(\d+(?:\.\d+)?)/);
  if (lm) length = lm[1];
  if (wm) width = wm[1];
  if (hm) height = hm[1];

  if (!length && !width && !height) {
    const nums = normText.match(/\d+(?:\.\d+)?/g) || [];
    if (nums.length >= 1) length = nums[0] ?? null;
    if (nums.length >= 2) width = nums[1] ?? null;
    if (nums.length >= 3) height = nums[2] ?? null;
  }
  return { length, width, height, unit };
}

/** Rule-based fallback / safety net. Conservative: leaves fields null when unsure. */
function parseWithRules(transcriptRaw: string): ParsedIntent {
  const tRaw = transcriptRaw.toLowerCase().replace(/[.,!?]/g, " ").replace(/\s+/g, " ").trim();
  const t = tRaw.replace(/^(?:okay|ok|alright|hey|hi|hello|please|assistant)\s+/i, "").trim() || tRaw;
  const base: ParsedIntent = {
    intent: "clarify", query: null, kind: "any", ordinal: null, name: null, row: null, targetRow: null, direction: null,
    message: null, count: null, rows: null, rowsFrom: null, length: null, width: null, height: null, unit: null, dimAction: null,
    note: null, noteAction: null, imageScope: null, imageCategory: null, selectAction: null, metaField: null, pageAction: null, value: null,
    action: null, source: "rules",
  };

  if (/^(yes|yeah|yep|yup|sure|ok|okay|confirm|go ahead|do it|correct|proceed)(?:\s+(?:please|thanks|thank you))?$/.test(tRaw)) return { ...base, intent: "confirm_yes" };
  if (/^(no|nope|nah|cancel|stop|don'?t|never mind|leave it)(?:\s+(?:please|thanks|thank you))?$/.test(tRaw)) return { ...base, intent: "confirm_no" };

  // row number: "row 4", "fourth row", "row number four", "last row"
  let row: number | null = null;
  const rowNum = t.match(/\brow(?:\s+(?:number|no))?\s+(\d+)\b/);
  const rowWord = t.match(/\brow(?:\s+(?:number|no))?\s+(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten|last)\b/);
  const ordRow = t.match(/\b(\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last)\s+row\b/);
  if (rowNum) row = parseInt(rowNum[1], 10);
  else if (rowWord) row = ORDINALS[rowWord[1]] ?? null;
  else if (ordRow) row = ORDINALS[ordRow[1]] ?? (parseInt(ordRow[1], 10) || null);

  // product ordinal: "first product", "the second one", "number 2"
  let ordinal: number | null = null;
  const tNoRow = t.replace(/\b(\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last)\s+row\b/g, " ")
    .replace(/\brow(?:\s+(?:number|no))?\s+\w+\b/g, " ");
  const ordMatch = tNoRow.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\d+(?:st|nd|rd|th))\s+(?:one|product|material|item|option|result|photo|image)\b/)
    || tNoRow.match(/\b(?:number|option|item|product|material|photo|image)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/)
    || tNoRow.match(/\bthe\s+(first|second|third|fourth|fifth|last)\b/);
  if (ordMatch) ordinal = ORDINALS[ordMatch[1]] ?? (parseInt(ordMatch[1], 10) || null);

  const kind: ParsedIntent["kind"] = /\bproducts?\b/.test(t) && !/\bmaterials?\b/.test(t) ? "product"
    : /\bmaterials?\b/.test(t) && !/\bproducts?\b/.test(t) ? "material" : "any";

  // page actions
  const NUM: Record<string, number> = {
    a: 1, an: 1, one: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10
  };
  const numOf = (w: string): number | null => (/^\d+(?:st|nd|rd|th)?$/.test(w) ? parseInt(w, 10) : NUM[w] ?? null);
  const NW = "\\d+|a|an|one|two|too|to|three|four|five|six|seven|eight|nine|ten";

  // Top-level & toolbar page actions
  if (/\bsave\b/.test(t) && /\btemplate\b/.test(t)) {
    const mName = transcriptRaw.match(/\b(?:named|called|as)\s+(.+)$/i);
    return { ...base, intent: "page_action", pageAction: "save_template", value: mName?.[1]?.trim() || null };
  }
  if (/\bsave\b/.test(t) && (/\bplan\b/.test(t) || /^save(?:\s+(?:it|now|changes|everything))?$/.test(t))) {
    return { ...base, intent: "page_action", pageAction: "save" };
  }
  if (/\b(export|download\s+pdf)\b/.test(t) && !/\b(image|photo)\b/.test(t)) return { ...base, intent: "page_action", pageAction: "export" };
  if (/\bemail\b/.test(t) && /\bplan\b/.test(t) || /^email\s+plan$/.test(t) || /\bsend\b.*\bemail\b/.test(t)) return { ...base, intent: "page_action", pageAction: "email" };
  if (/\b(check|find)\s+duplicates?\b/.test(t)) return { ...base, intent: "page_action", pageAction: "check_duplicates" };
  if (/\bnew\s+version\b/.test(t)) return { ...base, intent: "page_action", pageAction: "new_version" };
  if (/\bdelete\b/.test(t) && /\bversion\b/.test(t)) return { ...base, intent: "page_action", pageAction: "delete_version" };
  if (/\block\b/.test(t) && /\bplan\b/.test(t)) return { ...base, intent: "page_action", pageAction: "lock" };
  if (/\bimport\b/.test(t) && /\b(excel|pdf|file|sheet)\b/.test(t)) return { ...base, intent: "page_action", pageAction: "import" };
  if (/\bcompact\b/.test(t)) {
    const off = /\b(off|disable|turn off|exit|normal)\b/.test(t);
    const on = /\b(on|enable|turn on)\b/.test(t);
    return { ...base, intent: "page_action", pageAction: off ? "compact_off" : on ? "compact_on" : "compact_toggle" };
  }
  if (/\bnormal\s+view\b/.test(t)) return { ...base, intent: "page_action", pageAction: "compact_off" };
  if (/\bnext\s+page\b/.test(t)) return { ...base, intent: "page_action", pageAction: "next_page" };
  if (/\b(?:prev|previous)\s+page\b/.test(t)) return { ...base, intent: "page_action", pageAction: "prev_page" };
  const goPg = t.match(/\bpage\s+(\d+)\b/);
  if (goPg) return { ...base, intent: "page_action", pageAction: "go_page", count: parseInt(goPg[1], 10) };
  if (/\bshow\s+all\s+columns?\b/.test(t)) return { ...base, intent: "page_action", pageAction: "show_all_columns" };
  if (/\breset\b.*\b(columns?|layout)\b/.test(t)) return { ...base, intent: "page_action", pageAction: "reset_columns" };
  if (/\bsort\b/.test(t) || /\bmanual\s+order\b/.test(t)) {
    let sortVal = "none";
    const desc = /\b(desc|descending|z\s+to\s+a|high\s+to\s+low|highest|largest)\b/.test(t);
    if (/\b(qty|quantity)\b/.test(t)) sortVal = /\b(low\s+to\s+high|asc|ascending|lowest|smallest)\b/.test(t) ? "qty-asc" : "qty-desc";
    else if (/\bcategory\b/.test(t)) sortVal = desc ? "category-desc" : "category-asc";
    else if (/\bnotes?\b/.test(t)) sortVal = desc ? "notes-desc" : "notes-asc";
    else if (/\b(name|item|alphabetical)\b/.test(t)) sortVal = desc ? "name-desc" : "name-asc";
    return { ...base, intent: "page_action", pageAction: "sort", value: sortVal };
  }
  if (/\b(go\s+back|exit\s+plan|back\s+to\s+sketch\s+plans)\b/.test(t)) return { ...base, intent: "page_action", pageAction: "back" };

  // Image viewing / closing / cycling
  if (/\b(close|hide|exit)\s+(?:the\s+)?(?:image|photo|picture|preview)\b/.test(t)) {
    return { ...base, intent: "view_image", imageScope: "close" };
  }
  if (/\bnext\s+(?:image|photo|picture)\b/.test(t)) return { ...base, intent: "view_image", imageScope: "next" };
  if (/\b(?:prev|previous)\s+(?:image|photo|picture)\b/.test(t)) return { ...base, intent: "view_image", imageScope: "prev" };
  if (/\b(view|show|open|preview|see)\b/.test(t) && /\b(images?|photos?|pictures?)\b/.test(t)) {
    const imageCategory = /\bpre\b/.test(t) ? "pre" : /\bpost\b/.test(t) ? "post" : "any";
    const isPlan = /\b(plan|site)\s+(?:images?|photos?|pictures?)\b/.test(t) && row === null;
    return { ...base, intent: "view_image", row, ordinal, imageScope: isPlan ? "plan" : "row", imageCategory };
  }

  // Move / drag row
  if (/\b(move|drag|reorder|shift|swap)\b/.test(t) && /\brow\b|\brows\b|\btop\b|\bbottom\b|\bup\b|\bdown\b/.test(t)) {
    if (/\bswap\b/.test(t)) {
      const twoNums = t.match(/\b(\d+)\b.*\b(\d+)\b/);
      if (twoNums) return { ...base, intent: "move_row", row: parseInt(twoNums[1], 10), targetRow: parseInt(twoNums[2], 10), direction: "swap" };
    }
    const toTarget = t.match(/\b(?:to|into|at)\s+(?:row(?:\s+(?:number|no))?\s+|position\s+)?(\d+|first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|sixth|6th|seventh|7th|eighth|8th|ninth|9th|tenth|10th|top|first\s+position|bottom|last)\b/);
    if (toTarget && row !== null) {
      const rawTgt = toTarget[1];
      if (rawTgt === "top" || rawTgt === "first position") return { ...base, intent: "move_row", row, targetRow: 1, direction: "top" };
      if (rawTgt === "bottom" || rawTgt === "last") return { ...base, intent: "move_row", row, targetRow: -1, direction: "bottom" };
      const tgt = ORDINALS[rawTgt] ?? parseInt(rawTgt, 10);
      if (tgt) return { ...base, intent: "move_row", row, targetRow: tgt };
    }
    if (/\btop\b/.test(t) && row !== null) return { ...base, intent: "move_row", row, targetRow: 1, direction: "top" };
    if (/\bbottom\b/.test(t) && row !== null) return { ...base, intent: "move_row", row, targetRow: -1, direction: "bottom" };
    if (/\bup\b/.test(t) && row !== null) return { ...base, intent: "move_row", row, direction: "up", count: 1 };
    if (/\bdown\b/.test(t) && row !== null) return { ...base, intent: "move_row", row, direction: "down", count: 1 };
    return { ...base, intent: "move_row", row };
  }

  // Clone / duplicate row
  if (/\b(clone|duplicate|copy)\b/.test(t) && /\brow\b/.test(t)) {
    return { ...base, intent: "clone_row", row };
  }

  // Dimensions ("add dimensions to row 4", "set row 2 dimensions to 10 by 5 by 3 feet")
  if (/\b(dimensions?|dims?|measurements?|length|width|height)\b/.test(t)) {
    if (/\b(clear|remove|delete|reset)\b/.test(t) && row !== null) {
      return { ...base, intent: "dimensions", row, dimAction: "clear" };
    }
    if (/\bsub\b/.test(t)) {
      const dims = extractDimensionsFromText(transcriptRaw);
      return { ...base, intent: "dimensions", row, ...dims, dimAction: "add_sub" };
    }
    const dims = extractDimensionsFromText(transcriptRaw);
    return { ...base, intent: "dimensions", row, ...dims, dimAction: "set" };
  }

  // Unit / Qty / Category
  if (/\bunit\b/.test(t) && row !== null) {
    const u = normalizeUnit(t.split(/\bto\b/).pop() || "");
    if (u) return { ...base, intent: "set_unit", row, unit: u };
  }
  if (/\b(qty|quantity)\b/.test(t) && row !== null) {
    const qm = t.match(/\b(?:to|as|=)\s*(\d+(?:\.\d+)?)\b/);
    if (qm) return { ...base, intent: "set_qty", row, value: qm[1] };
  }
  if (/\bcategory\b/.test(t) && row !== null) {
    const cm = transcriptRaw.match(/\b(?:to|as)\s+(.+)$/i);
    if (cm) return { ...base, intent: "set_category", row, value: cm[1].trim() };
  }

  // Select / deselect rows ("select rows 1 and 3", "select all rows", "deselect all")
  if (/\b(select|unselect|deselect|check|uncheck)\b/.test(t) && (/\brows?\b/.test(t) || /\ball\b/.test(t)) && !/\b(product|material|item|category)\b/.test(t)) {
    if (/\b(deselect|unselect|uncheck)\s+all\b|\bclear\s+selection\b/.test(t)) {
      return { ...base, intent: "select_rows", selectAction: "none" };
    }
    if (/\ball\b/.test(t)) return { ...base, intent: "select_rows", selectAction: "all" };
    const list = t.match(/\brows?\s+((?:\d+|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*(?:,|and|&)?\s*(?:\d+|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten))*)/);
    const nums = list ? list[1].split(/[\s,&]+|and/).map(w => numOf(w)).filter((n): n is number => !!n) : (row !== null ? [row] : []);
    return { ...base, intent: "select_rows", rows: nums.length ? Array.from(new Set(nums)) : null, selectAction: /\b(unselect|deselect|uncheck)\b/.test(t) ? "unselect" : "select" };
  }

  // delete rows (not "remove the material from row 2")
  if (/\b(delete|remove|drop|clear|erase)\b/.test(t) && /\brows?\b/.test(t) && !/\b(materials?|products?|items?|names?)\b/.test(t)) {
    const fl = t.match(new RegExp(`\\b(first|last|top|bottom)\\s+(?:(${NW})\\s+)?rows?\\b`));
    if (fl) {
      const c = fl[2] ? numOf(fl[2]) : 1;
      return { ...base, intent: "delete_rows", rowsFrom: fl[1] === "first" || fl[1] === "top" ? "first" : "last", count: Math.min(Math.max(c || 1, 1), 50) };
    }
    const range = t.match(/\brows?\s+(\d+)\s*(?:to|through|till|until|-)\s*(\d+)\b/);
    if (range) {
      const lo = parseInt(range[1], 10), hi = parseInt(range[2], 10);
      if (hi >= lo && hi - lo < 50) return { ...base, intent: "delete_rows", rows: Array.from({ length: hi - lo + 1 }, (_, i) => lo + i) };
    }
    const list = t.match(/\brows?\s+((?:\d+|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten)(?:\s*(?:,|and|&)?\s*(?:\d+|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|one|two|three|four|five|six|seven|eight|nine|ten))*)/);
    const ordBefore = t.match(/\b(\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+row\b/);
    const nums = list ? list[1].split(/[\s,&]+|and/).map(w => numOf(w)).filter((n): n is number => !!n) : ordBefore ? [numOf(ordBefore[1])!] : [];
    return { ...base, intent: "delete_rows", rows: nums.length ? Array.from(new Set(nums)) : null };
  }

  // add empty rows — tolerant of speech-to-text slips ("add to two new empty rows")
  const addRows = t.match(new RegExp(`\\b(?:add|insert|create|append|make|give)\\s+(?:me\\s+)?(?:(?:to|too|in|at)\\s+)?(?:(${NW})\\s+)?(?:(?:new|empty|blank|extra|more|additional|fresh)\\s+)*rows?\\b(?!\\s*(?:number|no\\.?)?\\s*\\d)`));
  if (addRows) {
    const c = addRows[1] ? numOf(addRows[1]) : 1;
    return { ...base, intent: "add_rows", count: Math.min(Math.max(c || 1, 1), 20) };
  }
  if (/\b(generate|create|make|open|show|preview|prepare)\b/.test(t) && /\b(bom|boq|bill of quantities?)\b/.test(t)) {
    return { ...base, intent: "bom", action: /\b(preview|show|view)\b/.test(t) ? "preview" : "generate" };
  }

  // row notes ("add note to row 2: ...", "write ... in the notes section", "clear notes in row 3")
  const mentionsNotes = /\b(notes?|remarks?|comments?)\b/.test(t) || /\bnote\s+(?:down|that|for|in|on|to)\b/.test(t);
  if (mentionsNotes) {
    if (/\b(clear|delete|remove|erase|empty)\b/.test(t)) {
      return { ...base, intent: "note", row, note: null, noteAction: "clear" };
    }
    if (/^(what|read|show|tell|get)\b/.test(t) && !/\b(write|add|put|set|update|append)\b/.test(t)) {
      return { ...base, intent: "note", row, note: null, noteAction: "read" };
    }
    const noteAction: "set" | "append" = /\b(append|add\s+to\s+existing)\b/.test(t) ? "append" : "set";
    let noteText: string | null = null;
    const rawClean = transcriptRaw.trim();
    const colonMatch = rawClean.match(/:\s*(.+)$/);
    if (colonMatch) {
      noteText = colonMatch[1].trim();
    } else {
      const afterNotes = rawClean.match(/\b(?:notes?(?:\s+section)?|remarks?|comments?)\b(?:\s+(?:in|of|for|on)\s+(?:row(?:\s+(?:number|no\.?))?\s+\w+|\w+\s+row))?\s*(?:to|as|that|saying|is)?\s+(.+)$/i);
      const beforeNotes = rawClean.match(/^(?:please\s+)?(?:add|write|put|set|update|append|note(?:\s+down)?)\s+(?:a\s+note\s+|the\s+note\s+|content\s+)?(.+?)\s+(?:in|to|into|on|under)\s+(?:the\s+)?(?:row\s+\w+\s+)?(?:notes?(?:\s+section)?|remarks?|comments?)(?:\s+(?:of|for|in|on)\s+(?:row(?:\s+(?:number|no\.?))?\s+\w+|\w+\s+row))?$/i);
      const candidate = (afterNotes?.[1] || beforeNotes?.[1] || "").trim();
      if (candidate && !/^(?:in|to|into|on|for|of)?\s*(?:the\s+)?(?:notes?(?:\s+section)?|row(?:\s+(?:number|no\.?))?\s+\w+|\w+\s+row|content|text|something)$/i.test(candidate)) {
        noteText = candidate;
      }
    }
    return { ...base, intent: "note", row, note: noteText || null, noteAction };
  }

  if (/\b(remove|delete|clear)\b/.test(t) && row !== null) return { ...base, intent: "remove", row, kind };
  if (/\b(change|replace|swap)\b/.test(t)) return { ...base, intent: "replace", row, ordinal, kind };
  if (/\b(add|put|place|use|select|insert|assign)\b/.test(t)) return { ...base, intent: "add", row, ordinal, kind };
  if (/\b(details?|specifications?|specs?|describe|information|info)\b/.test(t)) return { ...base, intent: "details", ordinal, kind };

  // bare "row 4" / "the second one" → "select": the client only acts on it if a precise question is pending
  if (!/\b(search|find|show|look up|lookup|list|available)\b/.test(t) && (row !== null || ordinal !== null)) {
    return { ...base, intent: "select", row, ordinal, kind };
  }

  const m = t.match(/\b(?:search|find|show|look up|lookup|get|list|available)\b/);
  if (m || /\bproducts?\b|\bmaterials?\b/.test(t)) {
    const words = t.split(" ").filter(w => w && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
    const query = words.join(" ").trim();
    if (query) return { ...base, intent: "search", query, kind };
  }
  return base;
}

function sanitize(p: any, fallback: ParsedIntent): ParsedIntent {
  const intents: Intent[] = [
    "search", "add", "replace", "remove", "details", "select",
    "add_rows", "delete_rows", "clone_row", "move_row",
    "dimensions", "set_unit", "set_qty", "set_category",
    "note", "view_image", "select_rows", "plan_meta", "page_action",
    "bom", "confirm_yes", "confirm_no", "clarify", "smalltalk",
  ];
  if (!p || typeof p !== "object" || !intents.includes(p.intent)) return fallback;
  const toInt = (v: any) => (Number.isInteger(v) && Math.abs(v) <= 1000 && v !== 0 ? v : null);
  const str = (v: any, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const dimVal = (v: any) => {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return String(v);
    if (typeof v === "string" && v.trim() && /^\d+(?:\.\d+)?$/.test(v.trim())) return v.trim();
    return null;
  };
  const validPageActions = new Set([
    "save", "export", "email", "save_template", "check_duplicates", "new_version", "lock",
    "delete_version", "import", "compact_on", "compact_off", "compact_toggle",
    "next_page", "prev_page", "go_page", "filter_text", "clear_filter", "filter_category",
    "sort", "toggle_column", "show_all_columns", "reset_columns",
    "assign_vendor", "assign_user", "assign_category", "back",
  ]);
  const rowScoped = new Set(["add", "replace", "remove", "details", "clone_row", "move_row", "dimensions", "set_unit", "set_qty", "set_category", "note", "view_image", "select"]);
  const aiRow = toInt(p.row);
  const aiRows = Array.isArray(p.rows) ? p.rows.filter((n: any) => Number.isInteger(n) && n >= 1 && n <= 1000).slice(0, 50) : null;
  const mergedRow = aiRow ?? (rowScoped.has(p.intent) ? fallback.row : null);
  const mergedRows = (aiRows && aiRows.length) ? aiRows : ((p.intent === "delete_rows" || p.intent === "select_rows") ? fallback.rows : null);
  const mergedUnit = normalizeUnit(p.unit) ?? ((p.intent === "set_unit" || p.intent === "dimensions") ? fallback.unit : null);
  return {
    intent: p.intent,
    query: str(p.query, 80),
    kind: p.kind === "material" || p.kind === "product" ? p.kind : "any",
    ordinal: toInt(p.ordinal),
    name: str(p.name, 120),
    row: mergedRow,
    targetRow: toInt(p.targetRow),
    direction: p.direction === "up" || p.direction === "down" || p.direction === "top" || p.direction === "bottom" || p.direction === "swap" ? p.direction : null,
    message: str(p.message, 300),
    count: Number.isInteger(p.count) && p.count >= 1 && p.count <= 50 ? p.count : null,
    rows: mergedRows,
    rowsFrom: p.rowsFrom === "first" || p.rowsFrom === "last" ? p.rowsFrom : null,
    length: dimVal(p.length),
    width: dimVal(p.width),
    height: dimVal(p.height),
    unit: mergedUnit,
    dimAction: p.dimAction === "set" || p.dimAction === "clear" || p.dimAction === "add_sub" ? p.dimAction : null,
    note: str(p.note, 1000),
    noteAction: p.noteAction === "set" || p.noteAction === "append" || p.noteAction === "clear" || p.noteAction === "read" ? p.noteAction : null,
    imageScope: p.imageScope === "row" || p.imageScope === "plan" || p.imageScope === "close" || p.imageScope === "next" || p.imageScope === "prev" ? p.imageScope : null,
    imageCategory: p.imageCategory === "pre" || p.imageCategory === "post" || p.imageCategory === "any" ? p.imageCategory : null,
    selectAction: p.selectAction === "select" || p.selectAction === "unselect" || p.selectAction === "all" || p.selectAction === "none" ? p.selectAction : null,
    metaField: p.metaField === "name" || p.metaField === "location" || p.metaField === "date" || p.metaField === "project" ? p.metaField : null,
    pageAction: typeof p.pageAction === "string" && validPageActions.has(p.pageAction) ? (p.pageAction as ParsedIntent["pageAction"]) : null,
    value: str(p.value, 300) ?? (p.pageAction === "sort" && fallback.pageAction === "sort" ? fallback.value : null),
    action: p.action === "preview" || p.action === "generate" ? p.action : null,
    source: "ai",
  };
}

const SYSTEM_PROMPT = `You convert spoken English commands for the ENTIRE "Sketch a Plan" page into JSON.
You never perform actions; you only classify the command into structured JSON.

Return ONLY a JSON object with these keys:
- intent: one of "search","add","replace","remove","details","select","add_rows","delete_rows","clone_row","move_row","dimensions","set_unit","set_qty","set_category","note","view_image","select_rows","plan_meta","page_action","bom","confirm_yes","confirm_no","clarify","smalltalk"
   search       = look up materials/products in the catalog ("search for gypsum products", "show available steel products")
   add          = put a product from the shown results into a row ("add the first product to row 4")
   replace      = change the material in a row ("change the material in row 5")
   remove       = clear the material of a row ("remove the material from row 2")
   details      = read details of a row or a search result ("tell me the details of row 2")
   select       = pick a search result without a row yet ("I want the second one")
   add_rows     = add empty rows ("add two new rows"); put count in "count"
   delete_rows  = delete whole rows ("delete row 3", "delete first two rows") using "rows" or "rowsFrom"+"count"
   clone_row    = clone/duplicate a row ("clone row 3", "duplicate row 2") using "row"
   move_row     = move/drag/reorder/swap rows ("move row 4 to row 1", "drag row 3 to top", "move row 2 down", "move row 5 to bottom", "swap row 2 and row 4"). Set "row", and either "targetRow" (1-based or -1 for bottom) or "direction" ("up"|"down"|"top"|"bottom"|"swap") and optional "count" (steps).
   dimensions   = set, clear, or add sub-dimensions (Length, Width, Height) on a row ("add dimensions to row 4", "set row 4 dimensions to 2 by 5 by 7", "length 2 width 5 height 7", "clear dimensions of row 2", "add sub dimension to row 3"). Set "row", "length", "width", "height" (numeric strings or null), optional "unit", and "dimAction": "set"|"clear"|"add_sub". Speech-to-text often says "into"/"multiply"/"x" between numbers or "with" for "width" ("length 2 with 5 height 7" => length:"2", width:"5", height:"7").
   set_unit     = change a row's unit ("set row 2 unit to sqft"); set "row" and "unit" (one of feet, mm, inch, cm, meter, sqft, sqmt, rft, rmt, cmt, cft, nos, pcs, kg, litre, set, ls).
   set_qty      = set a row's quantity ("set row 2 quantity to 15"); set "row" and "value".
   set_category = set a row's category ("set row 2 category to Flooring"); set "row" and "value".
   note         = add, write, edit, append, read, or clear text in a row's Notes section ("add note to row 2: check wall", "add content in the notes section", "clear notes in row 2", "read notes of row 1"). Set "row", "note", "noteAction": "set"|"append"|"clear"|"read".
   view_image   = view/open/close/cycle row Pre/Post images or plan-level site photos ("view the image of 3rd row", "show post photo of row 2", "view site photo 1", "next image", "previous image", "close image"). Set "imageScope": "row"|"plan"|"close"|"next"|"prev", "imageCategory": "pre"|"post"|"any", "row", and "ordinal" (1-based photo index, null if not stated).
   select_rows  = check/uncheck row checkboxes ("select row 2", "select rows 1 and 3", "select all rows", "deselect all"). Set "rows" and "selectAction": "select"|"unselect"|"all"|"none".
   plan_meta    = edit plan header fields ("rename plan to Ground Floor", "set site location to Bangalore", "set plan date to 2026-12-10", "set project to Villa", "remove associated project"). Set "metaField": "name"|"location"|"date"|"project" and "value".
   page_action  = execute page/toolbar/table actions. Set "pageAction" to one of:
     "save" ("save the plan", "okay save the plan"), "export" ("export plan", "export pdf"), "email" ("email plan"),
     "save_template" ("save as template", optional template name in "value"), "check_duplicates" ("check duplicates"),
     "new_version" ("create new version"), "lock" ("lock plan"), "delete_version" ("delete this version"),
     "import" ("import excel/pdf"), "compact_on"/"compact_off"/"compact_toggle" ("compact view", "normal view"),
     "next_page"/"prev_page"/"go_page" (put page number in "count"),
     "filter_text" (table search keyword in "value"), "clear_filter",
     "filter_category" (category name or "all" in "value"),
     "sort" ("value" = one of "none","name-asc","name-desc","category-asc","category-desc","notes-asc","notes-desc","qty-desc","qty-asc"),
     "toggle_column" (column key in "value": "sNo"|"notes"|"category"|"itemProduct"|"unit"|"dimensions"|"qty"|"assignee"|"pre"|"post"|"del"),
     "show_all_columns", "reset_columns",
     "assign_vendor", "assign_user", "assign_category", "back".
   bom          = "preview the BOM" => action "preview"; "generate the BOM / BOQ" => action "generate".
   confirm_yes / confirm_no = ONLY when the whole reply is a yes/no answer to a pending question (NEVER classify "okay save the plan" or "yes delete row 2" as confirm_yes/confirm_no — classify the actual command!).
   clarify      = ONLY when truly ambiguous and no command intent applies.
   smalltalk    = greetings or unrelated chat.

Also set unused fields to null. Rules:
- Always extract "row" (1-based integer, or -1 for "last row") whenever the user says "row 2", "3rd row", "row four", "fourth row", etc., for ANY row command (dimensions, view_image, set_unit, set_qty, set_category, note, move_row, clone_row, add, replace, remove, details).
- Always extract "rows" (array of 1-based integers) for delete_rows and select_rows ("select rows 1 and 3" => rows:[1,3]).
- For dimensions, use dimAction "set" unless the user explicitly asks to add a "sub" dimension ("add_sub") or "clear"/"remove" dimensions ("clear").
- Ignore polite/STT fillers like "hey", "okay", "why next", "please". Never guess values not spoken. When pendingQuestion asks for dimensions and the user replies with numbers (even with STT errors like "2 into 5 into 7" or "length 2 with 5 height 7"), return intent "dimensions". Output JSON only.`;

async function parseWithAI(transcript: string, ctx: any, fallback: ParsedIntent): Promise<ParsedIntent> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return fallback;

  const results = Array.isArray(ctx?.results) ? ctx.results.slice(0, 20) : [];
  const contextText = JSON.stringify({
    rowCount: Number.isInteger(ctx?.rowCount) ? ctx.rowCount : null,
    shownResults: results.map((r: any, i: number) => ({ n: i + 1, name: String(r?.name || "").slice(0, 80), type: r?.type, category: r?.category })),
    selectedProduct: ctx?.selectedName ? String(ctx.selectedName).slice(0, 80) : null,
    pendingQuestion: ctx?.pendingQuestion ? String(ctx.pendingQuestion).slice(0, 160) : null,
    pendingRow: Number.isInteger(ctx?.pendingRow) ? ctx.pendingRow : null,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: process.env.VOICE_ASSISTANT_MODEL || "gpt-4o-mini",
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `Context: ${contextText}\nCommand: ${JSON.stringify(transcript)}` },
        ],
      }),
    });
    if (!response.ok) throw new Error(`AI HTTP ${response.status}`);
    const data: any = await response.json();
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || "{}");
    return sanitize(parsed, fallback);
  } catch (err) {
    console.warn("[voice-assistant] AI intent failed, using rule-based parser:", (err as any)?.message || err);
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

export function registerVoiceAssistantRoutes(app: Express) {
  app.get("/api/voice-assistant/status", authMiddleware, (_req: Request, res: Response) => {
    res.json({ ai: !!process.env.OPENAI_API_KEY });
  });

  app.post("/api/voice-assistant/interpret", authMiddleware, async (req: Request, res: Response) => {
    try {
      const transcript = typeof req.body?.transcript === "string" ? req.body.transcript.trim().slice(0, 500) : "";
      if (!transcript) return res.status(400).json({ message: "transcript is required" });
      const fallback = parseWithRules(transcript);
      const intent = await parseWithAI(transcript, req.body?.context || {}, fallback);
      res.json({ intent });
    } catch (err) {
      console.error("[voice-assistant] interpret error", err);
      res.status(500).json({ message: "Failed to interpret command" });
    }
  });
}