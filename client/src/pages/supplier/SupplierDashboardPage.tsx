import { useState, useEffect } from "react";
import { Card } from "@/components/ui/card";
import { CheckCircle2, Package, TrendingUp, MessagesSquare, Clock, Ban, ChevronRight, MapPin } from "lucide-react";
import { SupplierLayout } from "@/components/layout/SupplierLayout";

interface ActivityStats {
  submitted: number;
  approved: number;
  rejected: number;
  pending: number;
}

interface SupplierDashboardPageProps {
  shopName?: string;
  shopLocation?: string;
}

export function SupplierDashboardPage({
  shopName = "Shop",
  shopLocation = "",
}: SupplierDashboardPageProps) {
  const [stats, setStats] = useState<ActivityStats>({
    submitted: 0,
    approved: 0,
    rejected: 0,
    pending: 0,
  });
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadActivityStats();
  }, []);

  const loadActivityStats = async () => {
    try {
      const token = localStorage.getItem("authToken");

      const response = await fetch("/api/supplier/my-submissions", {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });

      if (!response.ok) {
        setLoading(false);
        return;
      }

      const data = await response.json();
      const submissions = data.submissions || [];

      const submitted = submissions.length;
      const approved = submissions.filter((s: any) => s.status === "approved").length;
      const rejected = submissions.filter((s: any) => s.status === "rejected").length;
      const pending = submissions.filter((s: any) => s.status === "pending").length;

      setStats({ submitted, approved, rejected, pending });
    } catch (error) {
      console.error("Error loading stats:", error);
    } finally {
      setLoading(false);
    }
  };

  const velocity = stats.submitted > 0 ? Math.round((stats.approved / stats.submitted) * 100) : 0;

  const statCards = [
    { title: "Catalog Size", value: stats.submitted, subtitle: "Total items submitted", icon: Package, tone: "bg-violet-50 text-violet-700" },
    { title: "Verified", value: stats.approved, subtitle: "Published to shop", icon: CheckCircle2, tone: "bg-emerald-50 text-emerald-700" },
    { title: "Awaiting", value: stats.pending, subtitle: "Pending admin review", icon: Clock, tone: "bg-amber-50 text-amber-700" },
    { title: "Adjustments", value: stats.rejected, subtitle: "Requires revision", icon: Ban, tone: "bg-rose-50 text-rose-700" },
  ];

  return (
    <SupplierLayout shopName={shopName} shopLocation={shopLocation} shopApproved={true}>
      <div className="min-h-full bg-[#F8F7FC]">
        <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-4">

          {/* Header */}
          <Card className={`${PANEL} p-5 flex flex-col md:flex-row md:items-center justify-between gap-4`}>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-bold tracking-tight text-slate-900">Vendor Dashboard</h1>
                <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 text-xs font-semibold text-emerald-700">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  Live Monitoring
                </span>
              </div>
              <p className="mt-1 text-sm text-slate-600">
                Monitor your operations, manage material catalogue, and track submissions in real-time.
              </p>
            </div>

            <div className="flex items-center gap-3 border-t border-slate-200 pt-4 md:border-t-0 md:border-l md:pt-0 md:pl-5 md:max-w-[320px] md:flex-row-reverse md:text-right">
              <div className={`${ICON_BOX} bg-violet-50 text-violet-700`}>
                <MapPin size={20} />
              </div>
              <div className="min-w-0">
                <p className="text-xs font-medium text-slate-500">Active Outlet</p>
                <p className="text-sm font-semibold text-slate-900 break-words">{shopName}</p>
                {shopLocation && <p className="text-xs text-slate-600 break-words">{shopLocation}</p>}
              </div>
            </div>
          </Card>

          {/* Statistics */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            {statCards.map(({ title, value, subtitle, icon: Icon, tone }) => (
              <Card key={title} className={`${PANEL} p-5 flex items-start justify-between gap-3`}>
                <div className="min-w-0">
                  <p className="text-[13px] font-semibold text-slate-600">{title}</p>
                  <p className="mt-2 text-3xl font-bold leading-none tracking-tight text-slate-900 tabular-nums">{value}</p>
                  <p className="mt-2 text-xs text-slate-500">{subtitle}</p>
                </div>
                <div className={`${ICON_BOX} ${tone}`}>
                  <Icon size={20} />
                </div>
              </Card>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Operational Summary */}
            <Card className={`${PANEL} lg:col-span-2 flex flex-col`}>
              <div className={CARD_HEAD}>
                <div className={`${ICON_BOX} bg-violet-50 text-violet-700`}>
                  <TrendingUp size={20} />
                </div>
                <div>
                  <h2 className={CARD_TITLE}>Operational Summary</h2>
                  <p className="text-xs text-slate-500">Real-time performance analytics</p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col gap-4">
                <div className="flex-1 flex flex-col justify-center rounded-lg border border-slate-200 bg-[#FAF9FE] p-5">
                  <div className="flex items-end justify-between gap-4">
                    <div>
                      <p className="text-sm font-semibold text-slate-900">Review Velocity</p>
                      <p className="text-xs text-slate-500">Approval to Submission ratio</p>
                    </div>
                    <p className="text-5xl font-extrabold leading-none tracking-tight text-violet-800 tabular-nums">{velocity}%</p>
                  </div>
                  <div className="mt-4 h-2 rounded-full bg-violet-100 overflow-hidden">
                    <div className="h-full rounded-full bg-violet-700" style={{ width: `${velocity}%` }} />
                  </div>
                  <p className="mt-2 text-xs text-slate-500">{stats.approved} of {stats.submitted} submitted items approved</p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {[
                    { label: "Live Items", value: stats.approved, icon: CheckCircle2, tone: "bg-emerald-50 text-emerald-700" },
                    { label: "In Pipeline", value: stats.pending, icon: Clock, tone: "bg-amber-50 text-amber-700" },
                  ].map(({ label, value, icon: Icon, tone }) => (
                    <div key={label} className="flex items-center gap-3 rounded-lg border border-slate-200 p-4">
                      <div className={`${ICON_BOX} ${tone}`}>
                        <Icon size={20} />
                      </div>
                      <p className="flex-1 text-[13px] font-semibold text-slate-600">{label}</p>
                      <p className="text-2xl font-bold text-slate-900 tabular-nums">{value}</p>
                    </div>
                  ))}
                </div>
              </div>
            </Card>

            {/* Assistance */}
            <Card className={`${PANEL} flex flex-col`}>
              <div className={CARD_HEAD}>
                <div className={`${ICON_BOX} bg-violet-50 text-violet-700`}>
                  <MessagesSquare size={20} />
                </div>
                <div>
                  <h2 className={CARD_TITLE}>Need Assistance?</h2>
                  <p className="text-xs text-slate-500">Our support protocols are live</p>
                </div>
              </div>

              <div className="p-5 flex-1 flex flex-col gap-4">
                <p className="text-sm leading-relaxed text-slate-600">
                  Connect with our procurement experts for catalogue optimization or commercial inquiries.
                </p>

                <div className="space-y-2">
                  {[
                    { label: "Material Catalogue Guidance", icon: Package },
                    { label: "Technical Account Support", icon: MessagesSquare },
                    { label: "Commercial Terms Help", icon: TrendingUp },
                  ].map(({ label, icon: Icon }) => (
                    <div key={label} className="flex min-h-11 items-center gap-3 rounded-lg border border-slate-200 px-3 py-2 hover:border-violet-300 hover:bg-violet-50/50 transition-colors cursor-pointer">
                      <Icon size={18} className="flex-shrink-0 text-violet-700" />
                      <span className="flex-1 text-[13px] font-semibold text-slate-700">{label}</span>
                      <ChevronRight size={16} className="flex-shrink-0 text-slate-400" />
                    </div>
                  ))}
                </div>

                <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs">
                  <span className="text-slate-500">Response SLA</span>
                  <span className="font-semibold text-slate-700">Standard Window: 2-4 hours</span>
                </div>
              </div>
            </Card>
          </div>
        </div>
      </div>
    </SupplierLayout>
  );
}

// Same card, title and icon styles as the My Materials page.
const PANEL = "rounded-xl border border-slate-200 bg-white shadow-sm";
const CARD_HEAD = "flex items-center gap-3 border-b border-slate-200 px-5 py-4";
const CARD_TITLE = "text-base font-bold text-slate-900";
const ICON_BOX = "h-10 w-10 flex-shrink-0 rounded-lg flex items-center justify-center";