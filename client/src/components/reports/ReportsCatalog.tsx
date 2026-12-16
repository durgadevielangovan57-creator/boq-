import React, { useMemo, useState } from "react";
import {
  BarChart3,
  BookOpen,
  Building2,
  Calculator,
  ChevronRight,
  ClipboardList,
  Clock,
  CreditCard,
  DollarSign,
  FileCheck2,
  FileSpreadsheet,
  FileText,
  FolderKanban,
  IndianRupee,
  Landmark,
  Layers,
  Lock,
  Package,
  Percent,
  Receipt,
  Scale,
  Search,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  TrendingUp,
  Truck,
  Users,
  Wallet,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";

export type FilterKey =
  | "dateRange"
  | "financialYear"
  | "customer"
  | "vendor"
  | "project"
  | "item"
  | "status"
  | "gstType"
  | "branch"
  | "search";

export type ReportKind = "zoho_api" | "zoho_derived" | "boq_local" | "unavailable";

export interface ReportCategoryDef {
  id: string;
  code: string;
  label: string;
  description: string;
  icon: any;
}

export interface ReportItem {
  id: string;
  title: string;
  categoryId: string;
  category: string;
  description: string;
  icon: any;
  kind: ReportKind;
  supportedFilters: FilterKey[];
  statusOptions?: { id: string; label: string }[];
  defaultDateRange?: string;
}

export const REPORT_CATEGORIES: ReportCategoryDef[] = [
  {
    id: "business-overview",
    code: "A",
    label: "Business Overview",
    description: "Core financial statements, cash flow, equity & performance ratios",
    icon: BarChart3,
  },
  {
    id: "sales",
    code: "B",
    label: "Sales",
    description: "Customer sales, item sales, invoices, estimates & credit notes",
    icon: TrendingUp,
  },
  {
    id: "purchases",
    code: "C",
    label: "Purchases",
    description: "Vendor bills, purchase orders, vendor credits & payments made",
    icon: ShoppingBag,
  },
  {
    id: "receivables",
    code: "D",
    label: "Receivables",
    description: "Customer balances, AR aging, outstanding invoices & receipts",
    icon: Wallet,
  },
  {
    id: "payables",
    code: "E",
    label: "Payables",
    description: "Vendor balances, AP aging, outstanding bills & payouts",
    icon: CreditCard,
  },
  {
    id: "gst-tax",
    code: "F",
    label: "GST & Tax (India)",
    description: "Tax summary, Output vs Input ITC, Tax liability & TDS reports",
    icon: IndianRupee,
  },
  {
    id: "inventory",
    code: "G",
    label: "Inventory",
    description: "Stock summary, FIFO valuation, stock movement & cost lots",
    icon: Package,
  },
  {
    id: "accountant",
    code: "H",
    label: "Accountant Reports",
    description: "General Ledger, Trial Balance, Manual Journals & Chart of Accounts",
    icon: BookOpen,
  },
  {
    id: "activity-audit",
    code: "I",
    label: "Activity & Audit",
    description: "Zoho activity logs, unified transaction history & BOQ audit trail",
    icon: ShieldCheck,
  },
  {
    id: "boq-procurement",
    code: "J",
    label: "BOQ & Project Procurement",
    description: "Project budgets, BOQ PO commitments, rate savings & site progress",
    icon: FolderKanban,
  },
];

const INVOICE_STATUSES = [
  { id: "sent", label: "Sent" },
  { id: "paid", label: "Paid" },
  { id: "partially_paid", label: "Partially Paid" },
  { id: "overdue", label: "Overdue" },
  { id: "draft", label: "Draft" },
  { id: "void", label: "Void" },
];

const BILL_STATUSES = [
  { id: "open", label: "Open" },
  { id: "overdue", label: "Overdue" },
  { id: "partially_paid", label: "Partially Paid" },
  { id: "paid", label: "Paid" },
  { id: "draft", label: "Draft" },
  { id: "void", label: "Void" },
];

const BOQ_PO_STATUSES = [
  { id: "draft", label: "Draft" },
  { id: "pending_approval", label: "Pending Approval" },
  { id: "approved", label: "Approved" },
  { id: "ordered", label: "Ordered" },
  { id: "delivered", label: "Delivered" },
  { id: "revised", label: "Revised" },
  { id: "rejected", label: "Rejected" },
];

export const ALL_REPORTS_LIST: ReportItem[] = [
  // A. Business Overview
  {
    id: "profit-and-loss",
    title: "Profit and Loss",
    categoryId: "business-overview",
    category: "Business Overview",
    description: "Operating income, cost of goods sold, operating expenses, and net profit/loss.",
    icon: TrendingUp,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "balance-sheet",
    title: "Balance Sheet",
    categoryId: "business-overview",
    category: "Business Overview",
    description: "Assets, liabilities, and owner equity balances as of the selected period end date.",
    icon: Scale,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "cash-flow",
    title: "Cash Flow Statement",
    categoryId: "business-overview",
    category: "Business Overview",
    description: "Cash inflows and outflows from operating, investing, and financing activities.",
    icon: Landmark,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "business-performance-ratios",
    title: "Business Performance Ratios",
    categoryId: "business-overview",
    category: "Business Overview",
    description: "Gross margin, net margin, current ratio, debt-to-equity, and ROE derived from Zoho P&L & Balance Sheet.",
    icon: Calculator,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "movement-of-equity",
    title: "Movement of Equity",
    categoryId: "business-overview",
    category: "Business Overview",
    description: "Changes in equity, retained earnings, and capital accounts over the selected period.",
    icon: BarChart3,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },

  // B. Sales
  {
    id: "sales-by-customer",
    title: "Sales by Customer",
    categoryId: "sales",
    category: "Sales",
    description: "Invoice count, taxable sales, GST, and total sales grouped by customer.",
    icon: Users,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "branch", "search"],
  },
  {
    id: "sales-by-item",
    title: "Sales by Item",
    categoryId: "sales",
    category: "Sales",
    description: "Quantity sold, average price, and revenue per item.",
    icon: Package,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },
  {
    id: "sales-by-salesperson",
    title: "Sales by Salesperson",
    categoryId: "sales",
    category: "Sales",
    description: "Gross invoices, credit notes, and net sales attributed to each salesperson.",
    icon: Users,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "invoice-details",
    title: "Invoice Details",
    categoryId: "sales",
    category: "Sales",
    description: "Full register of Zoho Books customer invoices with paid and balance due amounts.",
    icon: Receipt,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "status", "branch", "search"],
    statusOptions: INVOICE_STATUSES,
  },
  {
    id: "credit-note-details",
    title: "Credit Note Details",
    categoryId: "sales",
    category: "Sales",
    description: "Customer credit notes issued and remaining open credit balances.",
    icon: FileText,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "status", "search"],
    statusOptions: [
      { id: "open", label: "Open" },
      { id: "closed", label: "Closed" },
      { id: "draft", label: "Draft" },
      { id: "void", label: "Void" },
    ],
  },
  {
    id: "estimate-details",
    title: "Estimates Details",
    categoryId: "sales",
    category: "Sales",
    description: "Customer quotes/estimates created in Zoho Books and conversion statuses.",
    icon: FileCheck2,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "status", "search"],
    statusOptions: [
      { id: "draft", label: "Draft" },
      { id: "sent", label: "Sent" },
      { id: "accepted", label: "Accepted" },
      { id: "invoiced", label: "Invoiced" },
      { id: "declined", label: "Declined" },
    ],
  },
  {
    id: "sales-order-details",
    title: "Sales Order Details",
    categoryId: "sales",
    category: "Sales",
    description: "Sales orders recorded in Zoho Books with shipment dates and order totals.",
    icon: ClipboardList,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },
  {
    id: "customer-sales-summary",
    title: "Customer Sales Summary",
    categoryId: "sales",
    category: "Sales",
    description: "Net sales per customer after credit notes, paired with current receivable balance.",
    icon: Building2,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },

  // C. Purchases
  {
    id: "purchase-by-vendor",
    title: "Purchase by Vendor",
    categoryId: "purchases",
    category: "Purchases",
    description: "Vendor-wise actual billed purchases, TDS, vendor credits, and payables (excludes POs).",
    icon: Building2,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "purchase-by-item",
    title: "Purchase by Item",
    categoryId: "purchases",
    category: "Purchases",
    description: "Quantity purchased, average purchase price, and spend per item in Zoho Books.",
    icon: Package,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },
  {
    id: "bill-details",
    title: "Bills Details",
    categoryId: "purchases",
    category: "Purchases",
    description: "Vendor bills from Zoho Books with TDS, paid amounts, and payable balances.",
    icon: FileSpreadsheet,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "status", "branch", "search"],
    statusOptions: BILL_STATUSES,
  },
  {
    id: "purchase-order-details",
    title: "Purchase Order Details",
    categoryId: "purchases",
    category: "Purchases",
    description: "Zoho Books Purchase Orders (commitments only — not counted as expenses or payables).",
    icon: ShoppingCart,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "status", "search"],
    statusOptions: [
      { id: "draft", label: "Draft" },
      { id: "open", label: "Open" },
      { id: "billed", label: "Billed" },
      { id: "closed", label: "Closed" },
      { id: "cancelled", label: "Cancelled" },
    ],
  },
  {
    id: "vendor-credit-details",
    title: "Vendor Credit Details",
    categoryId: "purchases",
    category: "Purchases",
    description: "Vendor credit notes received and unapplied supplier credit balances.",
    icon: FileText,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "status", "search"],
    statusOptions: [
      { id: "open", label: "Open" },
      { id: "closed", label: "Closed" },
      { id: "pending_approval", label: "Pending Approval" },
      { id: "void", label: "Void" },
    ],
  },
  {
    id: "payments-made",
    title: "Payments Made",
    categoryId: "purchases",
    category: "Purchases",
    description: "Payments disbursed to vendors, bills settled, payment modes, and bank accounts.",
    icon: CreditCard,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "purchase-summary",
    title: "Purchase Summary",
    categoryId: "purchases",
    category: "Purchases",
    description: "Realized purchases (Bills - Vendor Credits + Expenses) vs PO commitments memo.",
    icon: ShoppingBag,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear"],
  },
  {
    id: "expenses-by-category",
    title: "Expenses by Category",
    categoryId: "purchases",
    category: "Purchases",
    description: "Non-bill operating and direct expenses grouped by expense ledger account for IT audit.",
    icon: BarChart3,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "expense-details",
    title: "Expense Details",
    categoryId: "purchases",
    category: "Purchases",
    description: "Detailed register of direct expenses, employee reimbursements, and petty cash entries.",
    icon: Receipt,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "branch", "search"],
  },

  // D. Receivables
  {
    id: "customer-balance-summary",
    title: "Customer Balance Summary",
    categoryId: "receivables",
    category: "Receivables",
    description: "Invoiced amount, receipts, available credits, and closing receivable balance.",
    icon: Users,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },
  {
    id: "receivable-aging-summary",
    title: "Receivable Aging Summary",
    categoryId: "receivables",
    category: "Receivables",
    description: "Customer overdue aging summary across Current, 1–15, 16–30, 31–45, and >45 day buckets.",
    icon: Clock,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },
  {
    id: "receivable-aging-details",
    title: "Receivable Aging Details",
    categoryId: "receivables",
    category: "Receivables",
    description: "Invoice-level overdue aging days and open receivable balances.",
    icon: FileText,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },
  {
    id: "outstanding-invoices",
    title: "Outstanding Invoices",
    categoryId: "receivables",
    category: "Receivables",
    description: "All open, overdue, and partially paid Zoho Books customer invoices.",
    icon: Receipt,
    kind: "zoho_derived",
    supportedFilters: ["customer", "search"],
  },
  {
    id: "customer-payment-details",
    title: "Customer Payment Details",
    categoryId: "receivables",
    category: "Receivables",
    description: "Customer receipts, applied invoices, deposit accounts, and unused advances.",
    icon: Wallet,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
  },

  // E. Payables
  {
    id: "vendor-balance-summary",
    title: "Vendor Balance Summary",
    categoryId: "payables",
    category: "Payables",
    description: "Billed amount, payments made, excess payments, and closing vendor payable.",
    icon: Building2,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "payable-aging-summary",
    title: "Payable Aging Summary",
    categoryId: "payables",
    category: "Payables",
    description: "Vendor overdue aging summary across Current, 1–15, 16–30, 31–45, and >45 day buckets.",
    icon: Clock,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "payable-aging-details",
    title: "Payable Aging Details",
    categoryId: "payables",
    category: "Payables",
    description: "Bill-level overdue aging days and open vendor payable balances.",
    icon: FileSpreadsheet,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "outstanding-bills",
    title: "Outstanding Bills",
    categoryId: "payables",
    category: "Payables",
    description: "All open, overdue, and partially paid Zoho Books vendor bills.",
    icon: FileText,
    kind: "zoho_derived",
    supportedFilters: ["vendor", "search"],
  },
  {
    id: "vendor-payment-details",
    title: "Vendor Payment Details",
    categoryId: "payables",
    category: "Payables",
    description: "Vendor payment register showing bills settled and payment modes.",
    icon: CreditCard,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },

  // F. GST and Tax Reports (India)
  {
    id: "gst-summary",
    title: "GST Summary",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Output GST vs Input Tax Credit (ITC) across CGST, SGST, IGST, and CESS from Zoho General Ledger.",
    icon: IndianRupee,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "gstType"],
  },
  {
    id: "tax-summary",
    title: "Tax Summary",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Tax-slab breakdown (CGST, SGST, IGST rates) with net taxable and tax amounts.",
    icon: Percent,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "gstType", "search"],
  },
  {
    id: "itc-summary",
    title: "Input Tax Credit Summary",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Input CGST, Input SGST, Input IGST, and CESS credits availed and reversed.",
    icon: FileCheck2,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear"],
  },
  {
    id: "tax-liability",
    title: "Tax Liability",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Complete Output GST, Input ITC, TDS Payable, and Advance Tax ledger balances.",
    icon: Scale,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "tds-summary",
    title: "TDS Report (Bills)",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "TDS deducted on vendor bills (with GSTIN & derived PAN) and TDS Payable ledger balance.",
    icon: Receipt,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
  },
  {
    id: "gst-sales-register",
    title: "GST Sales Register (GSTR-1 Check)",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Invoice-wise Customer GSTIN, Place of Supply, Taxable Value, and CGST/SGST/IGST breakdown.",
    icon: FileSpreadsheet,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "customer", "search"],
    defaultDateRange: "this_month",
  },
  {
    id: "gst-purchase-register",
    title: "GST Purchase Register (GSTR-2B Check)",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Vendor Bill-wise GSTIN, State, Taxable Value, and Input CGST/SGST/IGST for ITC reconciliation.",
    icon: FileCheck2,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "vendor", "search"],
    defaultDateRange: "this_month",
  },
  {
    id: "hsn-summary",
    title: "HSN / SAC Outward Summary",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "HSN/SAC-wise outward supply quantities, taxable value, CGST, SGST, and IGST totals.",
    icon: Layers,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "search"],
    defaultDateRange: "this_month",
  },
  {
    id: "gstr-1",
    title: "GSTR-1",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Unavailable via connected Zoho Books API (use Zoho Books GST Filing portal or Tax Summary).",
    icon: Lock,
    kind: "unavailable",
    supportedFilters: [],
  },
  {
    id: "gstr-3b",
    title: "GSTR-3B",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Unavailable via connected Zoho Books API (use GST Summary & Tax Liability for ledger totals).",
    icon: Lock,
    kind: "unavailable",
    supportedFilters: [],
  },
  {
    id: "gstr-9",
    title: "GSTR-9",
    categoryId: "gst-tax",
    category: "GST & Tax (India)",
    description: "Unavailable via connected Zoho Books API (annual return requires Zoho Books web portal).",
    icon: Lock,
    kind: "unavailable",
    supportedFilters: [],
  },

  // G. Inventory
  {
    id: "inventory-summary",
    title: "Inventory Summary",
    categoryId: "inventory",
    category: "Inventory",
    description: "Purchased, sold, ordered, and available stock quantities per item.",
    icon: Package,
    kind: "zoho_api",
    supportedFilters: ["item", "search"],
  },
  {
    id: "inventory-valuation",
    title: "Inventory Valuation",
    categoryId: "inventory",
    category: "Inventory",
    description: "Stock on hand and FIFO asset valuation as of the selected end date.",
    icon: IndianRupee,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },
  {
    id: "stock-movement",
    title: "Stock Movement",
    categoryId: "inventory",
    category: "Inventory",
    description: "Item-level inward and outward inventory transactions across bills and invoices.",
    icon: Truck,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },
  {
    id: "item-stock-details",
    title: "Item-wise Stock Details",
    categoryId: "inventory",
    category: "Inventory",
    description: "Item master with HSN/SAC, purchase & selling rates, stock on hand, and valuation.",
    icon: Layers,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },
  {
    id: "fifo-cost-lot-tracking",
    title: "FIFO Cost Lot Tracking",
    categoryId: "inventory",
    category: "Inventory",
    description: "FIFO purchase lots, remaining quantities, unit cost, and inventory age.",
    icon: ClipboardList,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "item", "search"],
  },

  // H. Accountant Reports
  {
    id: "general-ledger",
    title: "General Ledger",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Debit totals, credit totals, and net balance for every account.",
    icon: BookOpen,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "trial-balance",
    title: "Trial Balance",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Net debit and credit balances grouped by account category.",
    icon: Scale,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "journals",
    title: "Journals",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Manual journal entries posted in Zoho Books.",
    icon: FileText,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "branch", "search"],
  },
  {
    id: "account-summary",
    title: "Account Summary",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Chart of Accounts combined with General Ledger debit, credit, and period balance.",
    icon: Landmark,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "budgets-vs-actuals",
    title: "Budgets vs Actuals",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Zoho Books account-level budgets vs actual spending.",
    icon: DollarSign,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "detailed-general-ledger",
    title: "Detailed General Ledger",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Unavailable via connected Zoho Books API (use General Ledger or Journals).",
    icon: Lock,
    kind: "unavailable",
    supportedFilters: [],
  },
  {
    id: "account-transactions",
    title: "Account Transactions",
    categoryId: "accountant",
    category: "Accountant Reports",
    description: "Unavailable via connected Zoho Books API (use General Ledger or Transaction History).",
    icon: Lock,
    kind: "unavailable",
    supportedFilters: [],
  },

  // I. Activity and Audit
  {
    id: "zoho-activity-logs",
    title: "Activity Logs (Zoho Books)",
    categoryId: "activity-audit",
    category: "Activity & Audit",
    description: "User and transaction activity logs recorded in Zoho Books.",
    icon: ShieldCheck,
    kind: "zoho_api",
    supportedFilters: ["dateRange", "financialYear", "search"],
  },
  {
    id: "transaction-history",
    title: "Transaction History",
    categoryId: "activity-audit",
    category: "Activity & Audit",
    description: "Unified chronological history of Zoho Invoices, Bills, Payments Received & Made.",
    icon: Clock,
    kind: "zoho_derived",
    supportedFilters: ["dateRange", "financialYear", "status", "search"],
    statusOptions: [
      { id: "paid", label: "Paid" },
      { id: "open", label: "Open" },
      { id: "sent", label: "Sent" },
      { id: "overdue", label: "Overdue" },
      { id: "received", label: "Received" },
    ],
  },
  {
    id: "audit-trail",
    title: "User Activity & BOQ Audit Trail",
    categoryId: "activity-audit",
    category: "Activity & Audit",
    description: "BOQ application user activity, logins, edits, and module navigation logs.",
    icon: ShieldCheck,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "search"],
    defaultDateRange: "7days",
  },

  // J. BOQ & Project Procurement (Preserved Existing Working Reports)
  {
    id: "executive-summary",
    title: "Executive BOQ & Spend Overview",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "BOQ committed PO trends, Zoho billed actuals, project counts, and top vendors.",
    icon: BarChart3,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "vendor"],
  },
  {
    id: "budget-vs-actual",
    title: "Budget vs Actual (BOQ Projects)",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Project allocated budget vs committed PO spend (excl. revised/draft) and actual Zoho billed spend.",
    icon: DollarSign,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "project-bills",
    title: "Project Bills & Expenditure (Zoho Synced)",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Approved PO commitments vs Zoho synced vendor Bills: billed, paid, outstanding & unbilled balance.",
    icon: FileSpreadsheet,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "po-register",
    title: "BOQ Purchase Order Register",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "BOQ Purchase Orders with line-item drill-down, approval status, and Zoho sync status.",
    icon: ShoppingCart,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "vendor", "status", "search"],
    statusOptions: BOQ_PO_STATUSES,
  },
  {
    id: "vendor-spend",
    title: "Vendor Spend & Share (BOQ POs)",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Committed PO spend distribution across registered BOQ suppliers (excl. revised/draft).",
    icon: Users,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "vendor", "search"],
  },
  {
    id: "rate-savings",
    title: "PO Rate Reduction & Savings",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Negotiated item rate reductions vs original rates and approval history.",
    icon: Percent,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "po-requests-pipeline",
    title: "PO Requests vs Release Pipeline",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Department PO requests tracked through approval and PO generation.",
    icon: ClipboardList,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "status", "search"],
    statusOptions: [
      { id: "pending", label: "Pending" },
      { id: "approved", label: "Approved" },
      { id: "rejected", label: "Rejected" },
    ],
  },
  {
    id: "projects-portfolio",
    title: "Project Portfolio Performance",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "BOQ projects overview with allocated budgets, contract revenue, estimated margins & PO commitments.",
    icon: FolderKanban,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "materials-catalog",
    title: "Material Master & Procurement Spend",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "BOQ materials price book with HSN/SAC codes, quantities ordered, and committed PO spend.",
    icon: Layers,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "client-proposals",
    title: "Client Proposals Pipeline",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Client proposals register with version numbers, statuses, and project budgets.",
    icon: FileText,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
  {
    id: "site-progress",
    title: "Site Daily Reports & Progress",
    categoryId: "boq-procurement",
    category: "BOQ & Project Procurement",
    description: "Daily site engineering logs and task completion counts.",
    icon: Building2,
    kind: "boq_local",
    supportedFilters: ["dateRange", "financialYear", "project", "search"],
  },
];

interface ReportsCatalogProps {
  onSelectReport: (reportId: string) => void;
  orgInfo?: {
    name?: string;
    currencyCode?: string;
    fiscalYearStartMonth?: string;
    isGstRegistered?: boolean;
    gstIn?: string;
    connected?: boolean;
  } | null;
}

function KindBadge({ kind }: { kind: ReportKind }) {
  switch (kind) {
    case "zoho_api":
      return (
        <Badge variant="outline" className="text-[10px] font-medium border-blue-200 bg-blue-50/70 text-blue-700">
          Zoho Books
        </Badge>
      );
    case "zoho_derived":
      return (
        <Badge variant="outline" className="text-[10px] font-medium border-emerald-200 bg-emerald-50/70 text-emerald-700">
          Zoho Calculated
        </Badge>
      );
    case "boq_local":
      return (
        <Badge variant="outline" className="text-[10px] font-medium border-slate-200 bg-slate-50 text-slate-600">
          BOQ & Synced
        </Badge>
      );
    case "unavailable":
      return (
        <Badge variant="outline" className="text-[10px] font-medium border-amber-200 bg-amber-50 text-amber-700">
          API Unavailable
        </Badge>
      );
  }
}

export function ReportsCatalog({ onSelectReport, orgInfo }: ReportsCatalogProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("all");

  const filteredReports = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return ALL_REPORTS_LIST.filter((rep) => {
      const catOk = selectedCategoryId === "all" || rep.categoryId === selectedCategoryId;
      if (!catOk) return false;
      if (!q) return true;
      return (
        rep.title.toLowerCase().includes(q) ||
        rep.description.toLowerCase().includes(q) ||
        rep.category.toLowerCase().includes(q)
      );
    });
  }, [searchQuery, selectedCategoryId]);

  const grouped = useMemo(() => {
    return REPORT_CATEGORIES.map((cat) => ({
      cat,
      reports: filteredReports.filter((r) => r.categoryId === cat.id),
    })).filter((g) => g.reports.length > 0);
  }, [filteredReports]);

  return (
    <div className="space-y-5">
      {/* Connected Org + Search Bar */}
      <div className="bg-card border border-border rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="relative w-full lg:w-96">
          <Search className="h-4 w-4 absolute left-3 top-2.5 text-muted-foreground" />
          <Input
            placeholder="Search reports (e.g. Profit and Loss, GSTR, Aging, Bills...)"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="pl-9 h-9 text-sm bg-background"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {orgInfo?.connected ? (
            <>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 font-medium">
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                {orgInfo.name}
              </span>
              <span className="px-2 py-1 rounded-md bg-muted text-foreground font-medium">
                FY: Apr–Mar ({orgInfo.currencyCode || "INR"})
              </span>
              {orgInfo.gstIn && (
                <span className="px-2 py-1 rounded-md bg-muted text-muted-foreground">
                  GSTIN: {orgInfo.gstIn}
                </span>
              )}
            </>
          ) : (
            <span className="px-2.5 py-1 rounded-md bg-muted text-muted-foreground">
              {ALL_REPORTS_LIST.filter((r) => r.kind !== "unavailable").length} Active Reports
            </span>
          )}
        </div>
      </div>

      {/* Zoho Books Style Two-Pane Layout: Left Category Sidebar + Right Structured Report List */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Category Navigation */}
        <aside className="lg:col-span-3 bg-card border border-border rounded-lg p-2 lg:sticky lg:top-20">
          <div className="px-2.5 py-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
            Report Categories
          </div>
          <nav className="flex lg:flex-col gap-1 overflow-x-auto lg:overflow-visible pb-1 lg:pb-0">
            <button
              type="button"
              onClick={() => setSelectedCategoryId("all")}
              className={`flex items-center justify-between px-3 py-2 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                selectedCategoryId === "all"
                  ? "bg-primary/10 text-primary font-semibold"
                  : "text-foreground/80 hover:bg-muted"
              }`}
            >
              <span>All Categories</span>
              <span className="text-[11px] text-muted-foreground ml-2">
                {ALL_REPORTS_LIST.length}
              </span>
            </button>

            {REPORT_CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const count = ALL_REPORTS_LIST.filter((r) => r.categoryId === cat.id).length;
              const active = selectedCategoryId === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategoryId(cat.id)}
                  className={`flex items-center justify-between px-3 py-2 rounded-md text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? "bg-primary/10 text-primary font-semibold"
                      : "text-foreground/80 hover:bg-muted"
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Icon className={`h-3.5 w-3.5 shrink-0 ${active ? "text-primary" : "text-muted-foreground"}`} />
                    <span className="truncate">{cat.code}. {cat.label}</span>
                  </span>
                  <span className="text-[11px] text-muted-foreground ml-2 shrink-0">{count}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Right Reports Directory */}
        <div className="lg:col-span-9 space-y-5">
          {grouped.map(({ cat, reports }) => {
            const CatIcon = cat.icon;
            return (
              <section key={cat.id} className="bg-card border border-border rounded-lg overflow-hidden">
                <div className="px-4 py-3 bg-muted/40 border-b border-border flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <div className="p-1.5 rounded-md bg-background border border-border text-primary">
                      <CatIcon className="h-4 w-4" />
                    </div>
                    <div>
                      <h2 className="text-sm font-bold text-foreground">
                        {cat.code}. {cat.label}
                      </h2>
                      <p className="text-[11px] text-muted-foreground">{cat.description}</p>
                    </div>
                  </div>
                  <span className="text-xs font-medium text-muted-foreground">
                    {reports.length} {reports.length === 1 ? "report" : "reports"}
                  </span>
                </div>

                <div className="divide-y divide-border">
                  {reports.map((rep) => {
                    const Icon = rep.icon;
                    const isUnavail = rep.kind === "unavailable";
                    return (
                      <button
                        key={rep.id}
                        type="button"
                        onClick={() => onSelectReport(rep.id)}
                        className={`w-full text-left px-4 py-3 flex items-center justify-between gap-3 transition-colors cursor-pointer group ${
                          isUnavail
                            ? "bg-muted/15 hover:bg-muted/30 opacity-80"
                            : "hover:bg-muted/40"
                        }`}
                      >
                        <div className="flex items-start gap-3 min-w-0">
                          <Icon
                            className={`h-4 w-4 mt-0.5 shrink-0 ${
                              isUnavail
                                ? "text-amber-600"
                                : "text-muted-foreground group-hover:text-primary"
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                                {rep.title}
                              </span>
                              <KindBadge kind={rep.kind} />
                            </div>
                            <p className="text-xs text-muted-foreground mt-0.5 line-clamp-1">
                              {rep.description}
                            </p>
                          </div>
                        </div>
                        <ChevronRight className="h-4 w-4 text-muted-foreground group-hover:text-primary group-hover:translate-x-0.5 transition-all shrink-0" />
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}

          {grouped.length === 0 && (
            <div className="bg-card border border-dashed border-border rounded-lg p-12 text-center">
              <Search className="h-7 w-7 text-muted-foreground mx-auto mb-2 opacity-50" />
              <p className="text-sm font-semibold text-foreground">No matching reports</p>
              <p className="text-xs text-muted-foreground mt-1">
                Try clearing your search query "{searchQuery}" or switching categories.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
