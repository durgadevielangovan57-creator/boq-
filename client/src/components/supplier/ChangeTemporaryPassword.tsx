import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";

type Props = { username: string; password: string; onClose: () => void };

export function ChangeTemporaryPassword({ username, password, onClose }: Props) {
    const [next, setNext] = useState("");
    const [again, setAgain] = useState("");
    const [message, setMessage] = useState("");
    const [done, setDone] = useState(false);

    const save = async (e: React.FormEvent) => {
        e.preventDefault();
        if (next !== again) return setMessage("The passwords don’t match.");
        const res = await fetch("/api/auth/change-temporary-password", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username, currentPassword: password, newPassword: next }),
        });
        const data = await res.json().catch(() => null);
        if (res.ok) setDone(true);
        else setMessage(data?.message || "Could not change the password");
    };

    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent className="max-w-sm">
                <DialogHeader>
                    <DialogTitle>{done ? "Password changed" : "Set your own password"}</DialogTitle>
                    <DialogDescription>
                        {done ? "Log in with your new password." : "Your current password is temporary."}
                    </DialogDescription>
                </DialogHeader>
                {done ? (
                    <Button onClick={onClose}>Back to login</Button>
                ) : (
                    <form onSubmit={save} className="space-y-3">
                        <Input type="password" placeholder="New password" minLength={6} required value={next} onChange={(e) => setNext(e.target.value)} />
                        <Input type="password" placeholder="Repeat new password" required value={again} onChange={(e) => setAgain(e.target.value)} />
                        {message && <p className="text-sm text-red-600">{message}</p>}
                        <Button type="submit" className="w-full">Change password</Button>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    );
}