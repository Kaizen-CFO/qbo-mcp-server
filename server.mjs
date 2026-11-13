#!/usr/bin/env node
/**
 * Kaizen QBO MCP Server
 *
 * Thin MCP wrapper over the Kaizen REST API. Exposes QuickBooks Online
 * data as tools for Claude Code, Cursor, and any MCP-compatible client.
 *
 * Tools:
 *   qbo_query              — Run a SOQL query (SELECT ... FROM ...)
 *   qbo_report             — Pull a QBO report (P&L, Balance Sheet, etc.)
 *   qbo_get_entity         — Read a single entity by type + ID
 *   qbo_get_attachments    — Get attachments for an entity
 *   qbo_scan_unapplied_payments      — Customer payments with unapplied balances
 *   qbo_scan_undeposited_funds       — Payments/SalesReceipts stuck in Undeposited Funds
 *   qbo_scan_unapplied_receipts      — Credit memos with open (unapplied) balances
 *   qbo_scan_unapplied_bill_payments — Bill payments with amounts not applied to bills
 *   qbo_create_invoice     — Create an invoice
 *   qbo_create_journal_entry — Create a journal entry
 *   qbo_create_payment     — Create a payment
 *   qbo_create_bill        — Create a bill
 *   qbo_create_purchase    — Create a purchase
 *   qbo_create_transfer    — Create a bank-to-bank transfer
 *   qbo_create_vendor      — Create a vendor (bill payee)
 *   qbo_create_customer    — Create a customer (invoiceable entity)
 *   qbo_create_account     — Create a chart-of-accounts entry
 *   qbo_create_class       — Create a class (fund/grant/location tracking)
 *   qbo_create_department  — Create a department (Location/Division tracking)
 *   qbo_create_bill_payment — Pay one or more open bills
 *   qbo_create_deposit     — Record a bank deposit (multi-line)
 *   qbo_create_credit_memo — Create a customer credit memo
 *   qbo_create_refund_receipt — Issue a customer refund
 *   qbo_create_sales_receipt  — Record a sales receipt (paid on the spot)
 *   qbo_attach_file        — Attach a file (base64) to any entity
 *   qbo_report_export      — Export a report as PDF or XLSX
 *   qbo_reclassify         — Batch-reclassify transaction lines to new accounts
 *   qbo_batch_create       — Batch-create many entities in one call (backlog posting)
 *   qbo_batch_update       — Batch sparse-update many entities (division/class/category/any field)
 *   qbo_update_entity      — Update an entity (sparse update)
 *   qbo_delete_entity      — Delete an entity (with closed-period guardrail + tombstone)
 *   qbo_void_invoice       — Void an invoice
 *   qbo_analyze_data_quality — Run the 26-check data quality screen on the tenant's books
 *   qbo_build_cleanup_plan — Turn DQ findings into an ordered, autonomy-tagged cleanup plan
 *
 * Config:
 *   Set KAIZEN_API_KEY env var, or create config.json next to this file:
 *   { "apiKey": "kaizen_live_sk_...", "baseUrl": "https://api.kaizencfo.com" }
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Config ──────────────────────────────────────────────────────────────────

function loadConfig() {
  // Env vars take priority
  const apiKey = process.env.KAIZEN_API_KEY;
  const baseUrl = process.env.KAIZEN_API_URL || "https://api.kaizencfo.com";

  if (apiKey) return { apiKey, baseUrl };

  // Fall back to config.json
  try {
    const cfg = JSON.parse(readFileSync(resolve(__dirname, "config.json"), "utf-8"));
    return {
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl || baseUrl,
    };
  } catch {
    console.error("No KAIZEN_API_KEY env var and no config.json found.");
    console.error("Set KAIZEN_API_KEY or create config.json with { \"apiKey\": \"kaizen_live_sk_...\" }");
    process.exit(1);
  }
}

const config = loadConfig();

// ── API helper ──────────────────────────────────────────────────────────────

async function api(path, { method = "GET", body } = {}) {
  const url = `${config.baseUrl}${path}`;
  const opts = {
    method,
    headers: {
      "Authorization": `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const data = await res.json();

  if (!data.ok) {
    throw new Error(formatApiError(data.error, res.status));
  }
  return data.data;
}

// Surface field-level validation detail alongside the top-line message —
// a bare "X validation failed (VALIDATION_ERROR)" is undiagnosable.
function formatApiError(error, status) {
  if (!error) return `API error: ${status}`;
  let msg = error.message || `API error: ${status}`;
  if (error.code) msg += ` (${error.code})`;
  if (error.detail) {
    const detail = Array.isArray(error.detail) ? error.detail.join('; ') : JSON.stringify(error.detail);
    msg += `\nDetail: ${detail}`;
  }
  return msg;
}

// Like api() but returns the full response envelope. Batch endpoints (e.g.
// /v1/reclassify) deliberately put results/summary at the top level rather
// than nesting them under `data`, so callers need the whole object.
async function apiRaw(path, { method = "GET", body } = {}) {
  const url = `${config.baseUrl}${path}`;
  const opts = {
    method,
    headers: {
      "Authorization": `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const data = await res.json();

  if (data.ok === false) {
    throw new Error(formatApiError(data.error, res.status));
  }
  return data;
}

function resultText(data) {
  return JSON.stringify(data, null, 2);
}

// ── MCP Server ──────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "kaizen-qbo",
  version: "0.1.0",
});

// ── Read Tools ──────────────────────────────────────────────────────────────

server.tool(
  "qbo_query",
  "Run a SOQL query against QuickBooks Online. ONLY SELECT queries are permitted — INSERT/UPDATE/DELETE are rejected with QUERY_REJECTED. Example: SELECT * FROM Invoice WHERE TxnDate >= '2026-01-01' MAXRESULTS 10",
  {
    query: z.string().describe("SOQL query string"),
  },
  async ({ query }) => {
    const data = await api("/v1/query", { method: "POST", body: { query } });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// PascalCase (what QBO uses, what users expect) → kebab-case (REST server's
// REPORT_MAP key in src/routes/v1.mjs). Keep this in sync with that file.
const REPORT_NAME_MAP = {
  ProfitAndLoss:         "profit-and-loss",
  ProfitAndLossDetail:   "profit-and-loss-detail",
  BalanceSheet:          "balance-sheet",
  CashFlow:              "cash-flow",
  TrialBalance:          "trial-balance",
  GeneralLedger:         "general-ledger",
  AgedReceivableDetail:  "aged-receivables",
  AgedPayableDetail:     "aged-payables",
  TransactionList:       "transaction-list",
  CustomerBalanceDetail: "customer-balance",
  VendorBalanceDetail:   "vendor-balance",
  CustomerIncome:        "customer-income",
  VendorExpenses:        "vendor-expenses",
};

server.tool(
  "qbo_report",
  "Pull a QBO report. Reports: ProfitAndLoss, ProfitAndLossDetail, BalanceSheet, CashFlow, TrialBalance, GeneralLedger, AgedReceivableDetail, AgedPayableDetail, TransactionList, CustomerBalanceDetail, VendorBalanceDetail, CustomerIncome, VendorExpenses. Common params: start_date, end_date, accounting_method (Accrual|Cash).",
  {
    report: z.string().describe("Report name, PascalCase (e.g. ProfitAndLoss). See tool description for full list."),
    params: z.string().optional().describe("Query params (e.g. start_date=2026-01-01&end_date=2026-03-31&accounting_method=Accrual)"),
  },
  async ({ report, params }) => {
    const slug = REPORT_NAME_MAP[report];
    if (!slug) {
      throw new Error(`Unknown report: ${report}. Supported: ${Object.keys(REPORT_NAME_MAP).join(", ")}`);
    }
    const qs = params ? `?${params}` : "";
    const data = await api(`/v1/reports/${slug}${qs}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_get_entity",
  "Read a single QBO entity by type and ID. Types: Invoice, Customer, Vendor, Bill, Payment, JournalEntry, Account, Item, Purchase, Estimate, CreditMemo, etc.",
  {
    type: z.string().describe("Entity type (e.g. Invoice, Customer)"),
    id: z.string().describe("Entity ID"),
  },
  async ({ type, id }) => {
    const data = await api(`/v1/entities/${type}/${id}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_get_attachments",
  "Get file attachments (check images, receipts, etc.) for a QBO entity",
  {
    type: z.string().describe("Entity type (e.g. Invoice, Bill, Purchase)"),
    id: z.string().describe("Entity ID"),
  },
  async ({ type, id }) => {
    const data = await api(`/v1/entities/${type}/${id}/attachments`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// ── Scan Tools (read-only clearing-account deep scans) ─────────────────────

function scanQs({ start, end, minAmount, staleDays } = {}) {
  const qs = new URLSearchParams();
  if (start) qs.set("start", start);
  if (end) qs.set("end", end);
  if (minAmount !== undefined) qs.set("minAmount", String(minAmount));
  if (staleDays !== undefined) qs.set("staleDays", String(staleDays));
  const s = qs.toString();
  return s ? `?${s}` : "";
}

server.tool(
  "qbo_scan_unapplied_payments",
  "Scan for customer Payments with money not applied to any invoice (header UnappliedAmt > 0 — correctly catches fully-unapplied payments, which QBO returns with an empty Line array). Pulls ALL Payments page-by-page because UnappliedAmt is not SOQL-filterable, so it can take a while on large realms; the result carries truncated:true if the page cap was hit. Returns payment-level items with QBO deep links, a per-customer rollup, totalAmount, and severity (critical when total > $25,000). Read-only. Optional start/end bound TxnDate — omit to scan all time (recommended: unapplied is a point-in-time condition and old payments matter).",
  {
    start: z.string().optional().describe("Earliest TxnDate, YYYY-MM-DD. Omit to scan all time."),
    end: z.string().optional().describe("Latest TxnDate, YYYY-MM-DD."),
    minAmount: z.number().optional().describe("Ignore unapplied amounts at or below this (default 0.01)."),
  },
  async (args) => {
    const data = await api(`/v1/scan/unapplied-payments${scanQs(args)}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_scan_undeposited_funds",
  "Scan the Undeposited Funds clearing account for Payments AND SalesReceipts routed to UF but never grouped into a Bank Deposit. Undeposited = DepositToAccountRef points at the UF account (resolved by AccountSubType=UndepositedFunds, so renames like \"Payments to deposit\" still resolve) AND no linking Deposit is found — checks the Payment header LinkedTxn and also matches from the Deposit side, the only reliable signal for SalesReceipts. Returns the full backlog plus a stale subset (default staleDays=30) with per-item aging, the UF account balance, a reconciliationDelta (backlog total minus account balance — non-zero suggests items outside the window, JEs hitting UF, or truncation), and a qbo_create_deposit skeleton for the stale items. Default window: last 365 days through today. Severity: critical when stale total > $5,000. Read-only.",
  {
    start: z.string().optional().describe("Window start, YYYY-MM-DD (default: end − 365 days)."),
    end: z.string().optional().describe("Window end, YYYY-MM-DD (default: today)."),
    staleDays: z.number().optional().describe("Days undeposited before an item counts as stale (default 30)."),
  },
  async (args) => {
    const data = await api(`/v1/scan/undeposited-funds${scanQs(args)}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_scan_unapplied_receipts",
  "Scan for unapplied customer credits: CreditMemos with an open Balance (remaining credit) not applied to any invoice. Open credits net against AR and distort per-customer aging. Returns item-level detail with QBO deep links, a per-customer rollup, and totalAmount (critical when total > $25,000). Optional start/end bound TxnDate — omit to scan all time. Read-only. (SalesReceipts sitting in Undeposited Funds are covered by qbo_scan_undeposited_funds.)",
  {
    start: z.string().optional().describe("Earliest TxnDate, YYYY-MM-DD. Omit to scan all time."),
    end: z.string().optional().describe("Latest TxnDate, YYYY-MM-DD."),
    minAmount: z.number().optional().describe("Ignore open balances at or below this (default 0.01)."),
  },
  async (args) => {
    const data = await api(`/v1/scan/unapplied-receipts${scanQs(args)}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_scan_unapplied_bill_payments",
  "Vendor-side scan: BillPayments whose TotalAmt exceeds the sum of their Bill-linked line amounts — the excess is sitting unapplied on AP. Lines linked to Purchase/JournalEntry (the intentional $0-BillPayment pattern tying a debit-AP transaction to its Bill) deliberately do NOT count as applied. Caution: when QBO's \"automatically apply credits\" preference is on, unapplied amounts may silently auto-distribute to the vendor's other open bills oldest-first. Returns item-level detail with QBO deep links, a per-vendor rollup, and totalAmount (warning when total > $100). Optional start/end bound TxnDate — omit to scan all time. Read-only.",
  {
    start: z.string().optional().describe("Earliest TxnDate, YYYY-MM-DD. Omit to scan all time."),
    end: z.string().optional().describe("Latest TxnDate, YYYY-MM-DD."),
    minAmount: z.number().optional().describe("Ignore unapplied amounts at or below this (default 0.01)."),
  },
  async (args) => {
    const data = await api(`/v1/scan/unapplied-bill-payments${scanQs(args)}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// ── Write Tools ─────────────────────────────────────────────────────────────

// Appended to every write tool's description. Keep this string short — it's
// duplicated across 6 write tools in the MCP tool list sent to every client.
const WRITE_AUDIT_NOTE =
  " Side effect: server appends ` [kaizen:<apiKeyId>:<iso>]` to PrivateNote for audit traceability. If a PrivateNote is not supplied, one is created with just the tag. Any caller-supplied `[kaizen:...]` patterns in PrivateNote are stripped before the real tag is appended (anti-spoofing). Strip the ` [kaizen:...]` suffix if you match on PrivateNote downstream.";

server.tool(
  "qbo_create_invoice",
  "Create a QBO invoice. Requires CustomerRef and at least one Line item. Guardrail: total amount must be <= tenant maxInvoiceAmount (default $100,000; returns GUARDRAIL_AMOUNT if exceeded)." + WRITE_AUDIT_NOTE,
  {
    invoice: z.string().describe("Invoice JSON object (must include CustomerRef and Line array)"),
  },
  async ({ invoice }) => {
    const data = await api("/v1/invoices", { method: "POST", body: JSON.parse(invoice) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_journal_entry",
  "Create a QBO journal entry. Requires Line array with JournalEntryLineDetail (PostingType, AccountRef). Guardrails: sum(Debits) must equal sum(Credits) within $0.01 (GUARDRAIL_BALANCE); max 100 lines (GUARDRAIL_LINES)." + WRITE_AUDIT_NOTE,
  {
    entry: z.string().describe("JournalEntry JSON object (must include Line array)"),
  },
  async ({ entry }) => {
    const data = await api("/v1/journal-entries", { method: "POST", body: JSON.parse(entry) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_payment",
  "Create a QBO payment. Requires CustomerRef and TotalAmt." + WRITE_AUDIT_NOTE,
  {
    payment: z.string().describe("Payment JSON object"),
  },
  async ({ payment }) => {
    const data = await api("/v1/payments", { method: "POST", body: JSON.parse(payment) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_bill",
  "Create a QBO bill. Requires VendorRef and Line array." + WRITE_AUDIT_NOTE,
  {
    bill: z.string().describe("Bill JSON object"),
  },
  async ({ bill }) => {
    const data = await api("/v1/bills", { method: "POST", body: JSON.parse(bill) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_purchase",
  "Create a QBO purchase (expense/check). Requires AccountRef (bank/CC account), PaymentType (one of: \"Cash\", \"Check\", \"CreditCard\"), and Line array." + WRITE_AUDIT_NOTE,
  {
    purchase: z.string().describe("Purchase JSON object"),
  },
  async ({ purchase }) => {
    const data = await api("/v1/purchases", { method: "POST", body: JSON.parse(purchase) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_vendor",
  "Create a QBO Vendor. DisplayName is required. Other common fields: CompanyName, PrimaryEmailAddr.Address, PrimaryPhone.FreeFormNumber, BillAddr (address object), TaxIdentifier (EIN/SSN for 1099s). Returns the full Vendor object including the new Id you'll need for bill creation.",
  {
    vendor: z.string().describe("Vendor JSON object. Example: {\"DisplayName\":\"Acme Corp\",\"CompanyName\":\"Acme Corporation\",\"PrimaryEmailAddr\":{\"Address\":\"ap@acme.com\"}}"),
  },
  async ({ vendor }) => {
    const data = await api("/v1/vendors", { method: "POST", body: JSON.parse(vendor) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_customer",
  "Create a QBO Customer. DisplayName is required. Other common fields: CompanyName, PrimaryEmailAddr.Address, BillAddr, Notes. Returns the full Customer object. Audit tag is applied to Notes (anti-spoof: caller-supplied [kaizen:...] fragments are stripped)." + "",
  {
    customer: z.string().describe("Customer JSON object. Example: {\"DisplayName\":\"Jane Doe Consulting\",\"PrimaryEmailAddr\":{\"Address\":\"jane@example.com\"}}"),
  },
  async ({ customer }) => {
    const data = await api("/v1/customers", { method: "POST", body: JSON.parse(customer) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_account",
  "Create a QBO chart-of-accounts entry. Required: Name, AccountType (e.g., \"Expense\", \"Income\", \"Bank\", \"Accounts Receivable\"). AccountSubType strongly recommended — QBO picks one for you if omitted and the default is often wrong. Audit tag is applied to Description.",
  {
    account: z.string().describe("Account JSON object. Example: {\"Name\":\"Owner's Draw\",\"AccountType\":\"Equity\",\"AccountSubType\":\"OwnersEquity\"}"),
  },
  async ({ account }) => {
    const data = await api("/v1/accounts", { method: "POST", body: JSON.parse(account) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_class",
  "Create a QBO Class (fund / grant / location / department tracking). Required: Name. For a subclass set SubClass=true and ParentRef.value = the parent Class Id. Returns the full Class including the new Id.",
  {
    klass: z.string().describe("Class JSON object. Example: {\"Name\":\"Florida Clubhouse Coalition\",\"SubClass\":true,\"ParentRef\":{\"value\":\"1835060\"}}"),
  },
  async ({ klass }) => {
    const data = await api("/v1/classes", { method: "POST", body: JSON.parse(klass) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_department",
  "Create a QBO Department (a.k.a. \"Location\" tracking; QBO labels the axis per the DepartmentTerminology preference, e.g. \"Division\"). Required: Name. For a sub-department set SubDepartment=true and ParentRef.value = the parent Department Id. Returns the full Department including the new Id.",
  {
    department: z.string().describe("Department JSON object. Example: {\"Name\":\"High Reach\"} or sub: {\"Name\":\"North Crew\",\"SubDepartment\":true,\"ParentRef\":{\"value\":\"3\"}}"),
  },
  async ({ department }) => {
    const data = await api("/v1/departments", { method: "POST", body: JSON.parse(department) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_bill_payment",
  "Pay one or more open Bills. Required: VendorRef, TotalAmt, PayType (\"Check\" | \"CreditCard\"), and Line[] with each line carrying LinkedTxn referencing an open Bill (TxnId=BillId, TxnType=\"Bill\" which the server fills in if you omit it). "
  + "If PayType=\"Check\", include CheckPayment.BankAccountRef.value (the bank account used). If PayType=\"CreditCard\", include CreditCardPayment.CCAccountRef.value. "
  + "ZERO-DOLLAR LINKING MODE: to link an open Bill to an offsetting JournalEntry/VendorCredit (the AP-cleanup pattern), set TotalAmt=0, give each leg its own Line with a POSITIVE Amount (TotalAmt does NOT equal the line sum), set TxnType explicitly on non-Bill legs, and include CheckPayment.BankAccountRef (QBO requires an account even at $0; no cash moves). Legs need not pair 1:1. CAUTION: QBO's API silently DROPS link legs it does not support on create (verified live for \"Purchase\" and \"Deposit\" legs — those linkages are UI-only via Pay Bills). The server verifies QBO's echo and automatically rolls back + errors (QBO_LINK_DROPPED) if any leg was dropped, so a failed link never leaves a phantom payment." + WRITE_AUDIT_NOTE,
  {
    billPayment: z.string().describe("BillPayment JSON. Example: {\"VendorRef\":{\"value\":\"56\"},\"PayType\":\"Check\",\"CheckPayment\":{\"BankAccountRef\":{\"value\":\"35\"}},\"TotalAmt\":500,\"Line\":[{\"Amount\":500,\"LinkedTxn\":[{\"TxnId\":\"1234\"}]}]}. $0 linking example (JE offsetting a Bill): {\"VendorRef\":{\"value\":\"35\"},\"PayType\":\"Check\",\"CheckPayment\":{\"BankAccountRef\":{\"value\":\"154\"},\"PrintStatus\":\"NotSet\"},\"TotalAmt\":0,\"Line\":[{\"Amount\":3551.65,\"LinkedTxn\":[{\"TxnId\":\"1873\",\"TxnType\":\"Bill\"}]},{\"Amount\":3551.65,\"LinkedTxn\":[{\"TxnId\":\"3282\",\"TxnType\":\"JournalEntry\"}]}]}"),
  },
  async ({ billPayment }) => {
    const data = await api("/v1/bill-payments", { method: "POST", body: JSON.parse(billPayment) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_deposit",
  "Create a QBO Deposit record. Required: DepositToAccountRef (bank account) and Line[]. Each line is either a direct deposit (AccountRef on DepositLineDetail) or an applied payment (LinkedTxn pointing to a Payment on Undeposited Funds — the usual use case)." + WRITE_AUDIT_NOTE,
  {
    deposit: z.string().describe("Deposit JSON object"),
  },
  async ({ deposit }) => {
    const data = await api("/v1/deposits", { method: "POST", body: JSON.parse(deposit) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_credit_memo",
  "Create a QBO CreditMemo. Required: CustomerRef and Line[] (typically SalesItemLineDetail lines, same structure as Invoice)." + WRITE_AUDIT_NOTE,
  {
    creditMemo: z.string().describe("CreditMemo JSON object"),
  },
  async ({ creditMemo }) => {
    const data = await api("/v1/credit-memos", { method: "POST", body: JSON.parse(creditMemo) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_refund_receipt",
  "Create a QBO RefundReceipt (customer refund). Required: CustomerRef, DepositToAccountRef (the account the refund is drawn from — bank, credit card, or UF), and Line[]." + WRITE_AUDIT_NOTE,
  {
    refundReceipt: z.string().describe("RefundReceipt JSON object"),
  },
  async ({ refundReceipt }) => {
    const data = await api("/v1/refund-receipts", { method: "POST", body: JSON.parse(refundReceipt) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_create_sales_receipt",
  "Create a QBO SalesReceipt (sale paid on the spot). Required: CustomerRef and Line[]. DepositToAccountRef optional (defaults to Undeposited Funds)." + WRITE_AUDIT_NOTE,
  {
    salesReceipt: z.string().describe("SalesReceipt JSON object"),
  },
  async ({ salesReceipt }) => {
    const data = await api("/v1/sales-receipts", { method: "POST", body: JSON.parse(salesReceipt) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_attach_file",
  "Attach a file to an existing QBO entity. File contents are passed as base64 (up to ~20 MB). Typical use: attach a receipt PDF/image to a Purchase or Bill during cleanup. Returns the QBO Attachable record with TempDownloadUri.",
  {
    entityType: z.string().describe("Entity type (e.g. Invoice, Bill, Purchase)"),
    entityId: z.string().describe("Entity ID"),
    fileName: z.string().describe("File name including extension (e.g. \"receipt-2026-04-19.pdf\")"),
    contentType: z.string().describe("MIME type (e.g. \"application/pdf\", \"image/png\")"),
    contentBase64: z.string().describe("File contents, base64-encoded"),
    note: z.string().optional().describe("Optional note stored alongside the attachment"),
  },
  async ({ entityType, entityId, fileName, contentType, contentBase64, note }) => {
    const body = { fileName, contentType, contentBase64, ...(note ? { note } : {}) };
    const data = await api(`/v1/entities/${entityType}/${entityId}/attachments`, { method: "POST", body });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_report_export",
  "Export a QBO report as PDF or XLSX. Returns { filename, contentType, sizeBytes, base64 } — the binary is base64-encoded in the MCP response so you can decode and save it locally or forward to email. Same report names as qbo_report (PascalCase).",
  {
    report: z.string().describe("Report name, PascalCase (e.g. ProfitAndLoss, BalanceSheet)"),
    format: z.enum(["pdf", "xlsx"]).describe("Output format"),
    params: z.string().optional().describe("Query params (e.g. start_date=2026-01-01&end_date=2026-03-31&accounting_method=Accrual)"),
  },
  async ({ report, format, params }) => {
    const slug = REPORT_NAME_MAP[report];
    if (!slug) throw new Error(`Unknown report: ${report}. Supported: ${Object.keys(REPORT_NAME_MAP).join(", ")}`);
    const qs = new URLSearchParams({ format, encoding: "base64", ...(params ? parseQs(params) : {}) }).toString();
    const data = await api(`/v1/reports/${slug}/export?${qs}`);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

function parseQs(s) {
  const out = {};
  for (const part of String(s).split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq < 0) { out[part] = ""; continue; }
    out[decodeURIComponent(part.slice(0, eq))] = decodeURIComponent(part.slice(eq + 1));
  }
  return out;
}

server.tool(
  "qbo_create_transfer",
  "Create a QBO Transfer (moves funds from one bank/credit card account to another). Required: FromAccountRef, ToAccountRef, Amount. TxnDate optional. From and To must differ. Use this instead of a 2-line JE when the intent is a cross-account transfer — it's the semantically correct object in QBO and keeps the JE report clean." + WRITE_AUDIT_NOTE,
  {
    transfer: z.string().describe("Transfer JSON object. Example: {\"FromAccountRef\":{\"value\":\"35\"},\"ToAccountRef\":{\"value\":\"36\"},\"Amount\":500.00,\"TxnDate\":\"2026-04-19\"}"),
  },
  async ({ transfer }) => {
    const data = await api("/v1/transfers", { method: "POST", body: JSON.parse(transfer) });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_reclassify",
  "Batch-reclassify transaction lines to new posting accounts. Each item rewrites ONE line's AccountRef on an existing transaction; items sharing the same (txnType, txnId) are merged into a single QBO update. Capped at 100 items/call. Requires the qbo:bulk scope (Premium tier). Supports: Invoice, Bill, JournalEntry, Purchase, CreditMemo, SalesReceipt, RefundReceipt, Deposit, VendorCredit. "
  + "Returns per-item {ok, id|error, idempotent?} so partial failures don't block the whole batch — retry only failed items, reusing the same idempotencyKeys to avoid double-writes. Replayed entries (from a matching idempotencyKey) carry idempotent: true so callers can tell a cached replay from a fresh write. "
  + "Error mapping (0.4.0+): on QBO 'Object Not Found / inactive' errors, the server runs a pre-flight existence check and maps to specific codes — TXN_NOT_FOUND (no such transaction), TXN_INACTIVE (exists but archived), REFERENCED_ENTITY_INACTIVE (transaction exists and is active but references an inactive account/customer/vendor/item). The original QBO message is preserved only when the probe itself fails. "
  + "Each item: {txnId, txnType, lineIdx, newAccountRef:{value}, idempotencyKey?}." + WRITE_AUDIT_NOTE,
  {
    items: z.string().describe("JSON array of reclassify items. Example: '[{\"txnId\":\"1234\",\"txnType\":\"Purchase\",\"lineIdx\":0,\"newAccountRef\":{\"value\":\"42\"},\"idempotencyKey\":\"recl-2026-04-19-001\"}]'"),
  },
  async ({ items }) => {
    const parsed = JSON.parse(items);
    const data = await apiRaw("/v1/reclassify", { method: "POST", body: { items: parsed } });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_batch_create",
  "Batch-create many QBO entities in ONE call — the fast path for posting a backlog (dozens/hundreds of expenses, bills, deposits, JEs) without a separate round-trip per transaction. Capped at 100 items/call. Requires the qbo:bulk scope (Premium tier). "
  + "Supported types: Purchase, Bill, Invoice, JournalEntry, Payment, VendorCredit, Transfer, Deposit, CreditMemo, RefundReceipt, SalesReceipt, BillPayment, Vendor, Customer, Account, Class, Department, Item. Each item is created with the SAME validation, audit tag, and guardrails as the single qbo_create_* tools. Set division via DepartmentRef and class via ClassRef on the entity body like any other field. "
  + "Returns per-item {ok, id|error, idempotent?} so partial failures don't block the batch — retry only failed items reusing the same idempotencyKeys (replays carry idempotent: true). Items lacking the per-type create scope fail with SCOPE_DENIED while the rest proceed. "
  + "Each item: {type, body, idempotencyKey?}." + WRITE_AUDIT_NOTE,
  {
    items: z.string().describe("JSON array of create items. Example: '[{\"type\":\"Purchase\",\"body\":{\"AccountRef\":{\"value\":\"35\"},\"PaymentType\":\"CreditCard\",\"TxnDate\":\"2026-10-03\",\"Line\":[{\"Amount\":42.00,\"DetailType\":\"AccountBasedExpenseLineDetail\",\"AccountBasedExpenseLineDetail\":{\"AccountRef\":{\"value\":\"60\"}}}]},\"idempotencyKey\":\"bc-2026-10-03-001\"}]'"),
  },
  async ({ items }) => {
    const parsed = JSON.parse(items);
    const data = await apiRaw("/v1/batch/create", { method: "POST", body: { items: parsed } });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_batch_update",
  "Batch sparse-update many existing QBO transactions in ONE call — set division (DepartmentRef), class (ClassRef), category (line AccountRef), CustomerRef, PrivateNote, or any field across dozens/hundreds of records at once. Capped at 100 items/call. Requires the qbo:bulk scope (Premium tier). Each item runs the SAME sparse-update path as qbo_update_entity, including the linked-ref / overpay / LINKAGE_DROPPED guardrails. "
  + "ERGONOMICS: auto_synctoken defaults ON — omit SyncToken and the server reads each entity once to lift its SyncToken and fill the required primary ref (VendorRef/CustomerRef/AccountRef), so you can tag DepartmentRef across many txns with just {type, id, update:{DepartmentRef:{value}}}. Set auto_synctoken:false on an item to require an explicit SyncToken. Per-item auto_merge and force_break_linkage are also supported. "
  + "Returns per-item {ok, id|error, idempotent?} — retry only failed items reusing the same idempotencyKeys (replays carry idempotent: true). "
  + "Each item: {type, id, update, idempotencyKey?, auto_synctoken?, auto_merge?, force_break_linkage?}." + WRITE_AUDIT_NOTE,
  {
    items: z.string().describe("JSON array of update items. Example (division tagging): '[{\"type\":\"Purchase\",\"id\":\"42\",\"update\":{\"DepartmentRef\":{\"value\":\"3\"}},\"idempotencyKey\":\"bu-2026-10-03-001\"}]'"),
  },
  async ({ items }) => {
    const parsed = JSON.parse(items);
    const data = await apiRaw("/v1/batch/update", { method: "POST", body: { items: parsed } });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// ── Update/Delete Tools ─────────────────────────────────────────────────────

server.tool(
  "qbo_update_entity",
  "Update a QBO entity via sparse update. Must include SyncToken from a prior read. "
  + "Plain sparse updates require the primary ref (VendorRef for Bill/VendorCredit, CustomerRef for Invoice/CreditMemo/SalesReceipt/Payment, AccountRef for Purchase, full Line[] for JournalEntry) — QBO preserves all other fields you don't touch. "
  + "BillPayment: primary ref is VendorRef + TotalAmt; Line[] is NOT sparse-mergeable, supply the full array or omit the key entirely. "
  + "Tip: call qbo_get_entity first, copy the required ref into your update, then update. "
  + "Opt-in server-side read-merge (Bill/Invoice/VendorCredit/CreditMemo/SalesReceipt only): "
  + "hit the REST endpoint directly with ?auto_merge=true (also refreshes the [kaizen:…] audit tag on every write; plain sparse only refreshes it when PrivateNote is explicitly supplied). "
  + "GUARDRAILS (0.4.0+): linked-ref changes — changing VendorRef on a Bill/VendorCredit or CustomerRef on an Invoice/CreditMemo whose LinkedTxn is non-empty is rejected with GUARDRAIL_LINKED_REF_CHANGE; "
  + "BillPayment Line updates targeting already-paid Bills are rejected with GUARDRAIL_OVERPAY; "
  + "if QBO accepts a BillPayment update but silently strips Line[] to [], the server returns LINKAGE_DROPPED (502). "
  + "Pass force_break_linkage: true in the update object to override these guardrails." + WRITE_AUDIT_NOTE,
  {
    type: z.string().describe("Entity type (e.g. Invoice, Customer)"),
    id: z.string().describe("Entity ID"),
    update: z.string().describe("JSON object with fields to update. MUST include SyncToken AND the entity's primary ref (see tool description). Optional: force_break_linkage: true to bypass linked-ref / overpay guardrails."),
  },
  async ({ type, id, update }) => {
    const data = await api(`/v1/entities/${type}/${id}`, {
      method: "PATCH",
      body: JSON.parse(update),
    });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_delete_entity",
  "Delete a QBO entity by type and ID. Transactions (Invoice, Bill, JournalEntry, Payment, Purchase, Transfer, etc.) with a TxnDate on or before the company's closed period are rejected with GUARDRAIL_CLOSED_PERIOD; pass force=true to override. "
  + "The server writes a Firestore tombstone (entityType, entityId, docNumber, totalAmt, txnDate, entityRef, keyPrefix, requestId, status) BEFORE the QBO call — failures, network drops, and forced deletes are all audit-traceable even though the QBO record itself is gone. "
  + "Response (0.4.0+) echoes the pre-image identifiers (docNumber, totalAmt, txnDate, entityRef.name) so callers can log/audit without a separate read, includes tombstoneId at the top level, and carries forced:true when force=true was honored. "
  + "Tip: if the entity has been modified since your last read, pass the latest SyncToken; otherwise the server fetches it from the entity before delete.",
  {
    type: z.string().describe("Entity type (e.g. Invoice, Bill, JournalEntry)"),
    id: z.string().describe("Entity ID to delete"),
    force: z.boolean().optional().describe("Bypass the closed-period guardrail. Tombstone is still written and tagged forced:true."),
    syncToken: z.string().optional().describe("Optional SyncToken. If omitted, the server uses the one from its pre-delete read."),
  },
  async ({ type, id, force, syncToken }) => {
    const qs = force ? "?force=true" : "";
    const body = syncToken ? { SyncToken: syncToken } : undefined;
    const opts = { method: "DELETE" };
    if (body) opts.body = body;
    const data = await api(`/v1/entities/${type}/${id}${qs}`, opts);
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_void_invoice",
  "Void a QBO invoice by ID. Memo is prefixed with \"Voided -\". SyncToken defaults to '0'; pass the latest SyncToken via the REST endpoint body if the invoice has been modified since creation, otherwise QBO will reject the void.",
  {
    id: z.string().describe("Invoice ID to void"),
  },
  async ({ id }) => {
    const data = await api(`/v1/invoices/${id}/void`, { method: "POST" });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// ── Analyze Tools ───────────────────────────────────────────────────────────

server.tool(
  "qbo_analyze_data_quality",
  "Run a 26-check data quality scan over the tenant's QBO company. Returns a score (0-100), a sorted findings array (critical → warning → info), and suggested remediation actions. Checks include: uncategorized account balances, past-due AR/AP, Opening Balance Equity, round-dollar anomalies, future-dated transactions, duplicate vendor/customer names (incl. cross-list for 1099 safety), JE debit≠credit imbalances, CoA hygiene, negative inventory on-hand, unapplied customer payments, stale Undeposited Funds (Payments + SalesReceipts), unapplied credit memos, unapplied bill payments, AR/AP on the same entity, owner-account transactions without memos, revenue double-counting (deposit-to-revenue + matching JE), clearing/in-transit accounts not clearing, duplicate journal entries, duplicate bill payments, vendor-master near-duplicates, revenue missing class/location, and stale unpaid bills. "
  + "Each finding has {id, label, severity, count, items, recommendedAction?}. Read-only — safe to run repeatedly. Empty period defaults to YTD through today. For deeper item-level detail on the clearing-account checks, use the dedicated qbo_scan_* tools; to turn findings into an ordered remediation plan, use qbo_build_cleanup_plan.",
  {
    period: z.string().optional().describe("JSON object: {start: 'YYYY-MM-DD', end: 'YYYY-MM-DD'}. Omit for YTD."),
    checks: z.string().optional().describe("JSON array of check IDs to run (omit for all). Valid: uncategorized_accounts, past_due_ar, past_due_ap, opening_balance_equity, round_dollar_anomalies, future_dated_transactions, duplicate_names, je_imbalances, coa_hygiene, negative_inventory, unapplied_payments, stale_undeposited_funds, unapplied_credit_memos, unapplied_bill_payments, ar_ap_same_entity, owner_txn_missing_memo, bills_paid_by_je, sales_tax_liability_drift, clearing_not_clearing, revenue_double_count, duplicate_journal_entries, duplicate_bill_payments, vendor_master_near_dupes, missing_class_or_location, stale_unpaid_bills, payroll_tips_vs_processor"),
    thresholds: z.string().optional().describe("JSON object: {roundDollarMin?, staleUfDays?, clearingBalanceMin?, clearingAgeDays?, staleBillDays?, tipDeltaMin?}."),
  },
  async ({ period, checks, thresholds }) => {
    const body = {};
    if (period) body.period = JSON.parse(period);
    if (checks) body.checks = JSON.parse(checks);
    if (thresholds) body.thresholds = JSON.parse(thresholds);
    const data = await api("/v1/analyze/data-quality", { method: "POST", body });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

server.tool(
  "qbo_build_cleanup_plan",
  "Turn data-quality findings into an ordered cleanup plan. Each action is tagged with an autonomy level (auto-fix / review-required / client-input), an effort estimate, dependencies, and the suggested qbo_* tool calls to execute it; the response also carries a rollup with total actions and estimated effort 'with Kaizen vs manual'. Pass findings (the findings array from qbo_analyze_data_quality) to map an existing scan, or omit findings and set runScreen so it runs the screen first. auto-fix actions are only emitted for tenants with the qbo:bulk scope (else downgraded to review-required). Read-only — it SUGGESTS calls, never executes them.",
  {
    findings: z.string().optional().describe("JSON array: the findings[] from a prior qbo_analyze_data_quality run. Omit to run the screen fresh (set runScreen)."),
    runScreen: z.boolean().optional().describe("Run the data-quality screen first, then plan (ignored if findings is provided)."),
    period: z.string().optional().describe("JSON object {start, end} for the screen run. Omit for YTD."),
    checks: z.string().optional().describe("JSON array of check IDs for the screen run (omit for all)."),
    thresholds: z.string().optional().describe("JSON object of screen thresholds."),
  },
  async ({ findings, runScreen, period, checks, thresholds }) => {
    const body = {};
    if (findings) body.findings = JSON.parse(findings);
    if (period) body.period = JSON.parse(period);
    if (checks) body.checks = JSON.parse(checks);
    if (thresholds) body.thresholds = JSON.parse(thresholds);
    const data = await api("/v1/analyze/cleanup-plan", { method: "POST", body });
    return { content: [{ type: "text", text: resultText(data) }] };
  }
);

// ── Start ───────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
