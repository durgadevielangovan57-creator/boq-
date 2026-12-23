import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { SearchableSelect } from '@/components/ui/SearchableSelect';
import { useToast } from '@/hooks/use-toast';
import apiFetch from '@/lib/api';

const text = (v: any) => String(v ?? '').trim();

/** The fields to send for one material; null = leave it untouched. */
function buildChange(m: any, category: string, sub: string, onlyBlank: boolean) {
    const curCat = text(m.category);
    const curSub = text(m.subcategory || m.subCategory || m.sub_category);
    const change: Record<string, string> = {};
    if (onlyBlank) {
        // Never add a sub category under a category the material does not belong to.
        const cats = curCat.toLowerCase().split(',').map((c) => c.trim());
        if (curCat && !cats.includes(category.toLowerCase())) return null;
        if (!curCat) change.category = category;
        if (sub && !curSub) change.subcategory = sub;
    } else {
        if (curCat !== category) change.category = category;
        if (curSub !== sub) change.subcategory = sub;
    }
    return Object.keys(change).length ? change : null;
}

interface Props {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    materials: any[];
    categories: string[];
    getSubCategoriesForCategory: (cat: string) => any[];
    onDone: (failedIds: string[]) => void;
}

export function BulkAssignCategoryDialog({ open, onOpenChange, materials, categories, getSubCategoriesForCategory, onDone }: Props) {
    const { toast } = useToast();
    const [category, setCategory] = useState('');
    const [sub, setSub] = useState('');
    const [onlyBlank, setOnlyBlank] = useState(true);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        // When every selected material already has the same category, fill it in.
        const current = new Set(materials.map((m) => text(m.category).toLowerCase()));
        const own = current.size === 1 ? text(materials[0]?.category) : '';
        // Prefer the spelling in the category list; otherwise keep the material's own value.
        const shared = categories.find((c) => c.trim().toLowerCase() === own.toLowerCase()) || own;
        setCategory(shared); setSub(''); setOnlyBlank(true);
    }, [open]);

    const changes = category
        ? materials
            .map((m) => ({ id: String(m.id), body: buildChange(m, category, sub, onlyBlank) }))
            .filter((c) => c.body)
        : [];
    const skipped = category ? materials.length - changes.length : 0;
    // Overwriting needs both values, so an old sub category is never left under a new category.
    const canSave = !saving && changes.length > 0 && (onlyBlank || !!sub);

    const save = async () => {
        setSaving(true);
        const failed: string[] = [];
        // Small batches so the server is not flooded.
        for (let i = 0; i < changes.length; i += 5) {
            await Promise.all(changes.slice(i, i + 5).map(async (c) => {
                try {
                    const res = await apiFetch(`/api/materials/${c.id}`, { method: 'PUT', body: JSON.stringify(c.body) });
                    if (!res.ok) failed.push(c.id);
                } catch {
                    failed.push(c.id);
                }
            }));
        }
        setSaving(false);
        toast({
            title: failed.length ? 'Some materials were not updated' : 'Category assigned',
            description: `${changes.length - failed.length} updated, ${skipped} unchanged, ${failed.length} failed.`,
            variant: failed.length ? 'destructive' : undefined,
        });
        onOpenChange(false);
        onDone(failed);
    };

    return (
        <Dialog open={open} onOpenChange={(v) => { if (!saving) onOpenChange(v); }}>
            <DialogContent className="max-w-md">
                <DialogHeader>
                    <DialogTitle>Assign Category / Sub Category</DialogTitle>
                    <DialogDescription>{materials.length} material(s) selected. No other field is changed.</DialogDescription>
                </DialogHeader>
                <div className="space-y-4">
                    <div className="space-y-2">
                        <Label>Category</Label>
                        <SearchableSelect value={category} onValueChange={(v) => { setCategory(v); setSub(''); }}
                            options={(category && !categories.includes(category) ? [category, ...categories] : categories).map((c) => ({ value: c, label: c }))}
                            placeholder="Select category" searchPlaceholder="Search category..." emptyText="No category found." />
                    </div>
                    <div className="space-y-2">
                        <Label>Sub Category</Label>
                        <SearchableSelect value={sub} onValueChange={setSub} disabled={!category}
                            options={(category ? getSubCategoriesForCategory(category) : []).map((s: any) => ({ value: s.name, label: s.name }))}
                            placeholder="Select sub category" searchPlaceholder="Search sub category..." emptyText="No sub category found." />
                    </div>
                    <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <Checkbox checked={onlyBlank} onCheckedChange={(v) => setOnlyBlank(v === true)} />
                        Only fill empty fields (keep existing values)
                    </label>
                    {category && (
                        <p className="text-xs text-muted-foreground">
                            {changes.length} will be updated, {skipped} will stay unchanged.
                            {!onlyBlank && !sub ? ' Select a sub category to overwrite existing values.' : ''}
                        </p>
                    )}
                </div>
                <DialogFooter>
                    <Button variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button disabled={!canSave} onClick={save}>{saving ? 'Saving...' : `Update ${changes.length}`}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}