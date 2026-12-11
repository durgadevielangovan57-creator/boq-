import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { orgApi } from "@/lib/orgApi";
import type { OrgMe } from "./OrgApp";

type ZohoStatus = {
    planAllows: boolean;
    serverConfigured: boolean;
    connected: boolean;
    pendingOrganizationChoice: boolean;
    dataCenter: string | null;
    zohoOrgId: string | null;
    zohoOrgName: string | null;
    connectedAt: string | null;
    isAdmin: boolean;
    dataCenters: { id: string; label: string }[];
};

const RESULT_MESSAGES: Record<string, { title: string; destructive?: boolean }> = {
    connected: { title: "Zoho Books connected" },
    choose_organization: { title: "Zoho connected. Choose which Zoho Books organization to use." },
    denied: { title: "Zoho connection was cancelled", destructive: true },
    invalid_state: { title: "The connection link expired. Please try again.", destructive: true },
    exchange_failed: { title: "Zoho did not accept the connection. Please try again.", destructive: true },
    no_organization: { title: "No Zoho Books organization was found on that login.", destructive: true },
    error: { title: "Something went wrong while connecting Zoho.", destructive: true },
};

export default function OrgZoho({ me }: { me: OrgMe; onChange: () => void }) {
    const { toast } = useToast();
    const [status, setStatus] = useState<ZohoStatus | null>(null);
    const [dc, setDc] = useState("in");
    const [orgs, setOrgs] = useState<{ zohoOrgId: string; name: string }[] | null>(null);
    const [pick, setPick] = useState("");
    const [busy, setBusy] = useState(false);

    const fail = (err: Error) => toast({ title: "Error", description: err.message, variant: "destructive" });

    const load = async () => {
        try {
            const s = await orgApi<ZohoStatus>("zoho/status");
            setStatus(s);
            if (s.dataCenter) setDc(s.dataCenter);
            if (s.pendingOrganizationChoice && s.isAdmin) {
                const list = await orgApi<{ organizations: { zohoOrgId: string; name: string }[] }>("zoho/organizations");
                setOrgs(list.organizations);
            } else {
                setOrgs(null);
            }
        } catch (err: any) {
            fail(err);
        }
    };

    useEffect(() => {
        // Zoho redirects back here with ?zoho=<result>
        const params = new URLSearchParams(window.location.search);
        const result = params.get("zoho");
        if (result && RESULT_MESSAGES[result]) {
            const m = RESULT_MESSAGES[result];
            toast({ title: m.title, variant: m.destructive ? "destructive" : "default" });
            window.history.replaceState({}, "", window.location.pathname);
        }
        void load();
    }, []);

    const connect = async () => {
        setBusy(true);
        try {
            const { url } = await orgApi<{ url: string }>("zoho/connect", { dataCenter: dc });
            window.location.href = url;
        } catch (err: any) {
            fail(err);
            setBusy(false);
        }
    };

    const chooseOrg = async () => {
        setBusy(true);
        try {
            await orgApi("zoho/organization", { zohoOrgId: pick });
            toast({ title: "Zoho Books organization saved" });
            await load();
        } catch (err: any) {
            fail(err);
        } finally {
            setBusy(false);
        }
    };

    const disconnect = async () => {
        if (!window.confirm("Disconnect your Zoho Books? Purchase orders already synced stay in Zoho; new syncs will stop until you reconnect.")) return;
        setBusy(true);
        try {
            await orgApi("zoho/disconnect", {});
            toast({ title: "Zoho Books disconnected" });
            await load();
        } catch (err: any) {
            fail(err);
        } finally {
            setBusy(false);
        }
    };

    if (!status) return <p className="p-8 text-center">Loading...</p>;

    return (
        <div className="space-y-6">
            <div>
                <h1 className="text-3xl font-bold">Zoho Books</h1>
                <p className="text-sm text-muted-foreground">
                    Connect {me.companyName}'s own Zoho Books login so purchase orders sync to your books, not anyone else's.
                </p>
            </div>

            <Card>
                <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                        Connection
                        {status.connected ? <Badge>Connected</Badge> : status.pendingOrganizationChoice ? <Badge variant="secondary">Choose organization</Badge> : <Badge variant="outline">Not connected</Badge>}
                    </CardTitle>
                    {status.connected && (
                        <CardDescription>
                            {status.zohoOrgName || status.zohoOrgId} · data center: {status.dataCenter}
                        </CardDescription>
                    )}
                </CardHeader>
                <CardContent className="space-y-4">
                    {!status.planAllows && (
                        <p className="text-sm text-muted-foreground">Zoho Books sync is not included in your current plan.</p>
                    )}
                    {status.planAllows && !status.serverConfigured && (
                        <p className="text-sm text-muted-foreground">Zoho connection is not set up on the server yet. Please contact support.</p>
                    )}
                    {!status.isAdmin && <p className="text-sm text-muted-foreground">Only a company admin can change the Zoho connection.</p>}

                    {status.isAdmin && status.planAllows && status.serverConfigured && (
                        <>
                            {status.pendingOrganizationChoice && orgs && (
                                <div className="flex flex-wrap items-center gap-3">
                                    <Select value={pick} onValueChange={setPick}>
                                        <SelectTrigger className="w-72">
                                            <SelectValue placeholder="Select Zoho Books organization" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {orgs.map((o) => (
                                                <SelectItem key={o.zohoOrgId} value={o.zohoOrgId}>
                                                    {o.name}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                    <Button disabled={!pick || busy} onClick={chooseOrg}>
                                        Use this organization
                                    </Button>
                                </div>
                            )}

                            <div className="flex flex-wrap items-center gap-3">
                                <Select value={dc} onValueChange={setDc}>
                                    <SelectTrigger className="w-60">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {status.dataCenters.map((d) => (
                                            <SelectItem key={d.id} value={d.id}>
                                                {d.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <Button disabled={busy} onClick={connect}>
                                    {status.connected || status.pendingOrganizationChoice ? "Reconnect Zoho Books" : "Connect Zoho Books"}
                                </Button>
                                {(status.connected || status.pendingOrganizationChoice) && (
                                    <Button variant="outline" disabled={busy} onClick={disconnect}>
                                        Disconnect
                                    </Button>
                                )}
                            </div>
                            <p className="text-xs text-muted-foreground">
                                Choose the region you see in your Zoho Books web address (for example books.zoho.in = India). You will log in to Zoho and approve access.
                            </p>
                        </>
                    )}
                </CardContent>
            </Card>
        </div>
    );
}