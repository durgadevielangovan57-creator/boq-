import { useCallback, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { PoAddition } from "@/lib/syncedPoAdditions";

export type AddOrSeparateChoice = "append" | "separate";

/**
 * Shown when the user saves an edit of a PO that is already in Zoho Books and the edit ADDS
 * something (a new item, or more quantity of an item already on the PO).
 *
 *   const { askChoice, choiceDialog } = useAddOrSeparateChoice();
 *   const choice = await askChoice(poNumber, additions);  // null = cancelled (nothing saved)
 *   ...render {choiceDialog} somewhere in the page
 */
export function useAddOrSeparateChoice() {
    const [state, setState] = useState<{ poNumber: string; additions: PoAddition[] } | null>(null);
    const resolver = useRef<((v: AddOrSeparateChoice | null) => void) | null>(null);

    const askChoice = useCallback((poNumber: string, additions: PoAddition[]) => {
        setState({ poNumber, additions });
        return new Promise<AddOrSeparateChoice | null>((resolve) => {
            resolver.current = resolve;
        });
    }, []);

    const close = (v: AddOrSeparateChoice | null) => {
        setState(null);
        resolver.current?.(v);
        resolver.current = null;
    };

    const choiceDialog = (
        <Dialog open={state !== null} onOpenChange={(o) => { if (!o) close(null); }}>
            <DialogContent className="max-w-lg">
                <DialogHeader>
                    <DialogTitle>You are adding more to {state?.poNumber}</DialogTitle>
                    <DialogDescription>
                        This PO is already in Zoho Books. How should the additional items be ordered? The items already on this PO are not changed either way.
                    </DialogDescription>
                </DialogHeader>
                <div className="rounded border bg-slate-50 p-3 text-sm space-y-1">
                    {state?.additions.map((a, i) => (
                        <p key={i}>
                            <span className="font-medium">{a.item}</span> &ndash; Qty {Number(a.qty.toFixed(3))}
                            {a.unit ? ` ${a.unit}` : ""}
                            {a.extraOfExisting ? " (extra quantity)" : " (new item)"}
                        </p>
                    ))}
                </div>
                <div className="grid gap-2">
                    <Button className="h-auto justify-start whitespace-normal py-3 text-left bg-blue-600 hover:bg-blue-700 text-white" onClick={() => close("append")}>
                        <span>
                            <span className="block font-semibold">Add to this PO</span>
                            <span className="block text-xs font-normal opacity-90">New lines on the same PO and the same Zoho Books PO.</span>
                        </span>
                    </Button>
                    <Button variant="outline" className="h-auto justify-start whitespace-normal py-3 text-left" onClick={() => close("separate")}>
                        <span>
                            <span className="block font-semibold">Create a separate PO</span>
                            <span className="block text-xs font-normal text-muted-foreground">
                                Opens a new PO with these items. Nothing from this edit is saved on this PO.
                            </span>
                        </span>
                    </Button>
                </div>
                <DialogFooter>
                    <Button variant="ghost" onClick={() => close(null)}>Cancel &ndash; save nothing</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );

    return { askChoice, choiceDialog };
}