import { Switch, Route } from "wouter";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient";
import { AuthProvider } from "./lib/auth-context";
import { DataProvider } from "./lib/store";
import { Toaster } from "@/components/ui/toaster";
import { toast } from "@/hooks/use-toast";
import { TooltipProvider } from "@/components/ui/tooltip";

import NotFound from "@/pages/not-found";
import { lazy, Suspense } from "react";
import Login from "@/pages/Login";
import Signup from "@/pages/Signup";
import ForgotPassword from "@/pages/ForgotPassword";
import ResetPassword from "@/pages/ResetPassword";
import PendingApproval from "@/pages/PendingApproval";
import Landing from "./pages/Landing";
import VendorRegistration from "@/pages/VendorRegistration";
import ClientRegistration from "@/pages/ClientRegistration";
import PublicQuoteFill from "@/pages/PublicQuoteFill";
import PublicQuoteFillOpen from "@/pages/PublicQuoteFillOpen";
import PublicBomQuote from "@/pages/PublicBomQuote";
import PublicTenderFill from "@/pages/PublicTenderFill";
import PublicVendorRateUpdate from "@/pages/PublicVendorRateUpdate";
import PrintSummarySheet from "@/pages/PrintSummarySheet";

import Dashboard from "@/pages/Dashboard";
import SoftwareDashboard from "@/pages/SoftwareDashboard";
import PurchaseDashboard from "@/pages/PurchaseDashboard";
import SupplierDashboard from "@/pages/SupplierDashboard";

import AdminDashboard from "@/pages/admin/AdminDashboard";
import ManageMaterialsPage from "@/pages/admin/ManageMaterialsPage";
import SupplierApproval from "@/pages/SupplierApproval";
import MaterialSubmissionApproval from "@/pages/admin/MaterialSubmissionApproval";
import ManageProduct from "@/pages/admin/ManageProduct";
import VendorCategories from "@/pages/admin/VendorCategories";
import ManageCategories from "@/pages/admin/ManageCategories";
import BulkMaterialUpload from "@/pages/admin/BulkMaterialUpload";
import ProductApprovals from "@/pages/admin/ProductApprovals";
import BomApprovals from "@/pages/admin/BomApprovals";
import PurchaseTeamBomApprovals from "@/pages/admin/PurchaseTeamBomApprovals";
import ProposalApprovals from "@/pages/admin/ProposalApprovals";
import AdminAccessControl from "@/pages/admin/AdminAccessControl";
import RolesPermissions from "@/pages/admin/RolesPermissions";
import Archive from "@/pages/admin/Archive";
import Trash from "@/pages/admin/Trash";
import SpyDashboard from "@/pages/admin/SpyDashboard";
import BoqApprovals from "@/pages/admin/BoqApprovals";
import RateReductionHistory from "@/pages/admin/RateReductionHistory";
import GeneratePO from "@/pages/GeneratePO";
import AdminTenders from "@/pages/admin/Tenders";
import VendorTenders from "@/pages/supplier/Tenders";
import ClientTenders from "@/pages/client/Tenders";
import AdminFormBuilder from "@/pages/admin/FormBuilder";
import SupplierQuoteFill from "@/pages/supplier/QuoteFill";
import VendorQuoteApprovals from "@/pages/admin/VendorQuoteApprovals";




import Subscription from "@/pages/Subscription";
import BoqReview from "@/pages/BoqReview";
import CreateBoq from "@/pages/CreateBoq";
import Proposal from "@/pages/Proposal";
import FinalizeBoq from "@/pages/FinalizeBoq";
import CreateProject from "@/pages/CreateProject";
import ProjectDashboard from "@/pages/ProjectDashboard";

import SketchPlans from "@/pages/SketchPlans";
import CreateSketchPlan from "@/pages/CreateSketchPlan";
import SketchTemplates from "@/pages/SketchTemplates";
import FurnitureEstimator from "@/features/furniture/FurnitureEstimator";

import SupplierMaterials from "@/pages/supplier/SupplierMaterials";
import SupplierMyMaterials from "@/pages/supplier/SupplierMyMaterials";
import SupplierShops from "@/pages/supplier/SupplierShops";
import { SupplierSupport } from "@/pages/supplier/SupplierSupport";

import PurchaseOrders from "@/pages/PurchaseOrders";
import CreatePurchaseOrder from "@/pages/CreatePurchaseOrder";
import PurchaseOrderDetail from "@/pages/PurchaseOrderDetail";
import POApprovals from "@/pages/POApprovals";
import DeliveryTracker from "@/pages/DeliveryTracker";
import Invoices from "@/pages/Invoices";

import RaisePORequest from "@/pages/RaisePORequest";
import MyPORequests from "@/pages/MyPORequests";
import PORequestApprovals from "@/pages/admin/PORequestApprovals";
import ApprovedPORequests from "@/pages/admin/ApprovedPORequests";
import PORequestDetail from "@/pages/PORequestDetail";
import UserManual from "@/pages/UserManual";
import SiteReports from "@/pages/SiteReports";
import CreateSiteReport from "@/pages/CreateSiteReport";
import SiteReportDetail from "@/pages/SiteReportDetail";
import Reports from "@/pages/Reports";
import ZohoBillsGst from "@/pages/ZohoBillsGst";
import CompanyRegister from "@/pages/CompanyRegister";
import CompanyHome from "@/pages/CompanyHome";
import CompanyRequests from "@/pages/admin/CompanyRequests";
import OrgPlanRequests from "@/pages/admin/OrgPlanRequests";
import OrgDataAssign from "@/pages/admin/OrgDataAssign";

// Company pages are downloaded only when one of their addresses is opened
const OrgApp = lazy(() => import("@/pages/org/OrgApp"));
const orgPage = () => (
  <Suspense fallback={null}>
    <OrgApp />
  </Suspense>
);

function Router() {
  return (
    <Switch>
      {/* ================= PUBLIC ================= */}
      <Route path="/" component={Landing} />
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      <Route path="/register-company" component={orgPage} />
      <Route path="/org/login" component={orgPage} />
      <Route path="/org" component={orgPage} />
      <Route path="/org/projects" component={orgPage} />
      <Route path="/org/team" component={orgPage} />
      <Route path="/org/plan" component={orgPage} />
      <Route path="/org/zoho" component={orgPage} />
      <Route path="/org/module/:slug" component={orgPage} />
      <Route path="/company/register" component={CompanyRegister} />
      <Route path="/company" component={CompanyHome} />
      <Route path="/admin/company-requests" component={CompanyRequests} />
      <Route path="/admin/org-requests" component={OrgPlanRequests} />
      <Route path="/admin/org-data" component={OrgDataAssign} />
      <Route path="/forgot-password" component={ForgotPassword} />
      <Route path="/reset-password" component={ResetPassword} />
      <Route path="/register/vendor/:token" component={VendorRegistration} />
      <Route path="/register/client/:token" component={ClientRegistration} />
      <Route path="/q/open/:token" component={PublicQuoteFillOpen} />
      <Route path="/quote/bom/:token" component={PublicBomQuote} />
      <Route path="/q/:token" component={PublicQuoteFill} />
      <Route path="/t/open/:token" component={PublicTenderFill} />
      <Route path="/vendor-rates/:token" component={PublicVendorRateUpdate} />
      <Route path="/admin/summary-print/:linkId" component={PrintSummarySheet} />
      <Route path="/supplier/summary-print/:linkId" component={PrintSummarySheet} />

      {/* ✅ Pending approval page (MAIN) */}
      <Route path="/pending-approval" component={PendingApproval} />

      {/* ✅ Pending approval page (ALIAS) – fixes /supplier-pending 404 */}
      <Route path="/supplier-pending" component={PendingApproval} />

      {/* ================= DASHBOARDS ================= */}
      <Route path="/dashboard" component={Dashboard} />
      <Route path="/software/dashboard" component={SoftwareDashboard} />
      <Route path="/purchase/dashboard" component={PurchaseDashboard} />
      <Route path="/supplier/dashboard" component={SupplierDashboard} />

      {/* ================= MISC ================= */}
      <Route path="/subscription" component={Subscription} />
      <Route path="/create-project" component={CreateProject} />
      <Route path="/create-bom" component={CreateBoq} />
      <Route path="/finalize-bom" component={FinalizeBoq} />
      <Route path="/project-dashboard" component={ProjectDashboard} />
      <Route path="/bom-review" component={BoqReview} />
      <Route path="/proposal/:projectId?" component={Proposal} />
      <Route path="/user-manual" component={UserManual} />

      {/* ================= SKETCH A PLAN ================= */}
      <Route path="/sketch-plans" component={SketchPlans} />
      <Route path="/create-sketch-plan" component={CreateSketchPlan} />
      <Route path="/edit-sketch-plan/:id" component={CreateSketchPlan} />
      <Route path="/sketch-templates" component={SketchTemplates} />
      <Route path="/furniture-estimator" component={FurnitureEstimator} />

      {/* ================= PROCUREMENT ================= */}
      <Route path="/purchase-orders" component={PurchaseOrders} />
      <Route path="/purchase-orders/create" component={CreatePurchaseOrder} />
      <Route path="/purchase-orders/edit/:id" component={CreatePurchaseOrder} />
      <Route path="/purchase-orders/:id" component={PurchaseOrderDetail} />
      <Route path="/po-approvals" component={POApprovals} />
      <Route path="/po-requests/:id" component={PORequestDetail} />
      <Route path="/delivery-tracker" component={DeliveryTracker} />
      <Route path="/invoices" component={Invoices} />

      {/* ================= PO REQUESTS ================= */}
      <Route path="/raise-po-request" component={RaisePORequest} />
      <Route path="/my-po-requests" component={MyPORequests} />
      <Route path="/admin/po-request-approvals" component={PORequestApprovals} />
      <Route path="/admin/approved-po-requests" component={ApprovedPORequests} />


      <Route path="/admin/dashboard" component={AdminDashboard} />
      <Route path="/admin/manage-materials" component={ManageMaterialsPage} />
      <Route path="/admin/manage-categories" component={ManageCategories} />
      <Route path="/admin/bulk-material-upload" component={BulkMaterialUpload} />
      <Route path="/admin/manage-product" component={ManageProduct} />
      <Route path="/admin/vendor-categories" component={VendorCategories} />
      <Route path="/admin/product-approvals" component={ProductApprovals} />
      <Route path="/admin/bom-approvals" component={BomApprovals} />
      <Route path="/admin/boq-approvals" component={BoqApprovals} />
      <Route path="/admin/purchase-team-bom-approvals" component={PurchaseTeamBomApprovals} />
      <Route path="/admin/proposal-approvals" component={ProposalApprovals} />
      <Route path="/admin/access-control" component={AdminAccessControl} />
      <Route path="/admin/roles-permissions" component={RolesPermissions} />
      <Route path="/admin/archive" component={Archive} />
      <Route path="/admin/trash" component={Trash} />
      <Route path="/admin/spy" component={SpyDashboard} />
      <Route path="/admin/rate-reduction-history" component={RateReductionHistory} />
      <Route path="/admin/tenders" component={AdminTenders} />
      <Route path="/admin/form-builder" component={AdminFormBuilder} />
      <Route path="/supplier/tenders" component={VendorTenders} />
      <Route path="/supplier/quotes" component={SupplierQuoteFill} />
      <Route path="/admin/quote-approvals" component={VendorQuoteApprovals} />
      <Route path="/client/tenders" component={ClientTenders} />
      <Route path="/generate-po" component={GeneratePO} />

      {/* ✅ Supplier Approval (MAIN) */}
      <Route path="/admin/supplier-approval" component={SupplierApproval} />

      {/* ✅ Supplier Approval (ALIAS) – fixes /admin/suppliers */}
      <Route path="/admin/suppliers" component={SupplierApproval} />

      <Route
        path="/admin/material-submissions"
        component={MaterialSubmissionApproval}
      />

      {/* ================= SUPPLIER ================= */}
      <Route path="/supplier/shops" component={SupplierShops} />
      <Route path="/supplier/materials" component={SupplierMaterials} />
      <Route path="/supplier/my-materials" component={SupplierMyMaterials} />
      <Route path="/supplier/support" component={() => <SupplierSupport />} />
      <Route path="/supplier/dashboard" component={SupplierDashboard} />

      {/* ================= SITE MANAGEMENT ================= */}
      <Route path="/site-reports" component={SiteReports} />
      <Route path="/site-reports/new" component={CreateSiteReport} />
      <Route path="/site-reports/:id" component={SiteReportDetail} />

      {/* ================= REPORTS (ZOHO BOOKS STYLE) ================= */}
      <Route path="/reports" component={Reports} />
      <Route path="/reports/:reportId" component={Reports} />

      {/* ================= ZOHO BOOKS VENDOR BILLS & GST ================= */}
      <Route path="/zoho-integration" component={ZohoBillsGst} />
      <Route path="/zoho-integration/:tab" component={ZohoBillsGst} />

      {/* ================= FALLBACK ================= */}
      <Route component={NotFound} />
    </Switch>
  );
}

import { useLocation } from "wouter";
import { useAuth } from "./lib/auth-context";
import { useEffect } from "react";
import apiFetch from "./lib/api";

function NavigationLogger() {
  const [location] = useLocation();
  const { user } = useAuth();

  useEffect(() => {
    if (user && location !== "/login" && location !== "/signup" && location !== "/") {
      // Small delay to ensure we don't log rapid transitions too aggressively
      const timer = setTimeout(() => {
        apiFetch("/api/audit/navigate", {
          method: "POST",
          body: JSON.stringify({
            page: location,
            module: location.split("/")[1]?.toUpperCase() || "HOME",
            details: `User navigated to ${location}`
          })
        }).catch(() => { });
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [location, !!user]);

  return null;
}

// Shows a friendly message when the server refuses an action because the user's
// custom role does not allow it (see lib/api.ts -> "access-denied" event).
function AccessDeniedNotice() {
  useEffect(() => {
    let last = 0;
    const h = () => {
      if (Date.now() - last < 3000) return;
      last = Date.now();
      toast({ title: "Not allowed", description: "Your role does not have permission for this action.", variant: "destructive" });
    };
    window.addEventListener("access-denied", h);
    return () => window.removeEventListener("access-denied", h);
  }, []);
  return null;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <DataProvider>
          <TooltipProvider>
            <Toaster />
            <AccessDeniedNotice />
            <NavigationLogger />
            <Router />
          </TooltipProvider>
        </DataProvider>
      </AuthProvider>
    </QueryClientProvider>
  );
}

export default App;