import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export interface PickItem { label: string; name: string; unit: string; rate: number; brand?: string; shop?: string; }

const LIMIT = 100; // rows drawn at once; search always covers the full list

/** Dropdown with its own search box. onPick receives the item's unique label. */
export function MaterialPicker({ items, onPick, children }: { items: PickItem[]; onPick: (label: string) => void; children: ReactNode }) {
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [active, setActive] = useState(0);
    const list = useRef<HTMLDivElement>(null);

    const matches = useMemo(() => {
        if (!open) return [];
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        return items.filter((i) => words.every((w) => i.label.toLowerCase().includes(w)));
    }, [items, query, open]);
    const shown = matches.slice(0, LIMIT);

    useEffect(() => { list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" }); }, [active]);

    const toggle = (next: boolean) => { setOpen(next); setQuery(""); setActive(0); };
    const choose = (item: PickItem) => { toggle(false); onPick(item.label); };

    const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.max(0, Math.min(a + 1, shown.length - 1))); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
        else if (e.key === "Enter") { e.preventDefault(); if (shown[active]) choose(shown[active]); }
    };

    return (
        <Popover open={open} onOpenChange={toggle}>
            <PopoverTrigger asChild>{children}</PopoverTrigger>
            <PopoverContent align="start" collisionPadding={8}
                className="flex w-[480px] max-w-[calc(100vw-16px)] flex-col overflow-hidden p-0"
                style={{ maxHeight: "min(400px, var(--radix-popover-content-available-height))" }}>
                <div className="relative shrink-0 border-b p-2">
                    <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                    <Input autoFocus className="pl-8" placeholder="Search material, brand or vendor" aria-label="Search materials"
                        value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }} onKeyDown={onKeyDown} />
                </div>
                <div ref={list} role="listbox" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                    {shown.map((item, i) => (
                        <button key={item.label + i} type="button" role="option" aria-selected={i === active} data-active={i === active}
                            title={item.label} onMouseMove={() => setActive(i)} onClick={() => choose(item)}
                            className={`flex h-14 w-full items-center gap-3 border-b px-3 text-left ${i === active ? "bg-accent text-accent-foreground" : ""}`}>
                            <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium">{item.name}</span>
                                <span className="block truncate text-xs text-muted-foreground">{[item.brand, item.shop].filter(Boolean).join(", ") || "No vendor"}</span>
                            </span>
                            <span className="w-28 shrink-0 text-right tabular-nums">
                                <span className="block truncate text-sm font-semibold">{item.rate ? `₹${item.rate.toLocaleString("en-IN")}` : "No rate"}</span>
                                <span className="block truncate text-xs text-muted-foreground">{item.unit ? `per ${item.unit}` : ""}</span>
                            </span>
                        </button>
                    ))}
                    {!shown.length && <p className="p-4 text-center text-sm text-muted-foreground">{items.length ? "No material matches. Try fewer words." : "No materials loaded."}</p>}
                </div>
                {matches.length > LIMIT && <p className="shrink-0 border-t px-3 py-1.5 text-xs text-muted-foreground">Showing {LIMIT} of {matches.length}. Search to narrow the list.</p>}
            </PopoverContent>
        </Popover>
    );
}