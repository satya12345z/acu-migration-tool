// Sell every item listed in make_qty_zero/success.csv down to zero available quantity,
// to customer AACUSTOMER, without shipments:
//   Sales Order of type IN (Invoice)  ->  Prepare Invoice  ->  Release the SO invoice.
// (A direct SO Invoice cannot be created through this instance's API: SalesInvoice PUT
//  fails with a server NullReferenceException, so the IN order type is used instead.)
//
//   node make_qty_zero/sellToZero.js                 -> sell everything, up to 100 lines per order
//   node make_qty_zero/sellToZero.js --dry-run       -> read stock and write the plan only, nothing sold
//   node make_qty_zero/sellToZero.js --limit=1       -> stop after 1 order (test run)
//   node make_qty_zero/sellToZero.js --batch=50      -> 50 lines per order
//   node make_qty_zero/sellToZero.js other.csv
//
// For each item the Inventory Summary inquiry gives the available qty per warehouse / location
// (and lot/serial when tracked). One order line is made for every row with QtyAvailable > 0,
// selling exactly that qty. The unit price is left for Acumatica to default.
//
// Output in make_qty_zero/status (appended after EVERY order, so nothing is lost if the run stops):
//   sale-lines.csv        one row per line: item, warehouse, location, qty before, qty sold, order, invoice, result
//   invoices-summary.csv  one row per order/invoice: numbers, status, line count, total qty, amount, timings
//   items-status.csv      rewritten at the end: one row per item with qty before, qty sold and qty available after
//   sale-inprogress.json  the order currently being invoiced/released; the next run finishes it first.
//
// Re-running is safe: stock is read again, so only what is still available gets sold.

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const auth = require("../acumaticaAuth");

// ---------- settings ----------

const CUSTOMER = "AACUSTOMER";
const ORDER_TYPE = "IN";
const RELEASED = ["Open", "Closed"]; // invoice statuses after release
const STATUS_DIR = path.join(__dirname, "status");
const LINES_CSV = path.join(STATUS_DIR, "sale-lines.csv");
const SUMMARY_CSV = path.join(STATUS_DIR, "invoices-summary.csv");
const ITEMS_CSV = path.join(STATUS_DIR, "items-status.csv");
const PLAN_CSV = path.join(STATUS_DIR, "plan-dry-run.csv");
const INPROGRESS_JSON = path.join(STATUS_DIR, "sale-inprogress.json");

const REQUEST_TIMEOUT_MS = Math.max(Number(process.env.ACUMATICA_TIMEOUT_MS) || 0, 300000);
const ACTION_TIMEOUT_MS = 15 * 60 * 1000;

const args = process.argv.slice(2);
const flag = (name) => {
  const a = args.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  return a.includes("=") ? a.split("=").slice(1).join("=") : true;
};
const DRY_RUN = Boolean(flag("dry-run"));
const BATCH_SIZE = Number(flag("batch")) || 100;
const LIMIT = Number(flag("limit")) || Infinity;
const inputFile = args.find((a) => !a.startsWith("--")) || path.join(__dirname, "success.csv");

const BASE_URL = String(process.env.ACUMATICA_BASE_URL || "").trim().replace(/\/+$/, "");
const ENTITY_ROOT = `${BASE_URL}/entity/${(process.env.ACUMATICA_ENDPOINT || "Default").trim()}/${(
  process.env.ACUMATICA_ENDPOINT_VERSION || "24.200.001"
).trim()}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const secs = (ms) => Math.round(ms / 100) / 10;
const num = (v) => Number(v?.value ?? v ?? 0) || 0;
const q = (s) => String(s).replace(/'/g, "''");

// ---------- CSV helpers ----------

const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
};

const readCsvObjects = (file) => {
  if (!fs.existsSync(file)) return [];
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  const headers = (rows.shift() || []).map((h) => h.trim());
  return rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] == null ? "" : r[i]])));
};

const csvCell = (value) => {
  const s = value == null ? "" : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const writeCsv = (file, headers, objects, append) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const withHeader = !append || !fs.existsSync(file) || fs.statSync(file).size === 0;
  const rows = objects.map((o) => headers.map((h) => o[h]));
  const lines = withHeader ? [headers, ...rows] : rows;
  if (!lines.length) return;
  const text = `${lines.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
  if (append) fs.appendFileSync(file, text, "utf8");
  else fs.writeFileSync(file, text, "utf8");
};
const appendCsv = (file, headers, objects) => objects.length && writeCsv(file, headers, objects, true);

const LINE_HEADERS = [
  "Timestamp", "Result", "InventoryID", "ItemDescription", "Warehouse", "Location", "LotSerialNbr",
  "QtyOnHandBefore", "QtyAvailableBefore", "QtySold", "UOM", "OrderNbr", "InvoiceNbr", "InvoiceStatus",
  "InvoiceDate", "LineNbr", "UnitPrice", "Amount", "Error",
];
const SUMMARY_HEADERS = [
  "Timestamp", "OrderType", "OrderNbr", "InvoiceNbr", "InvoiceStatus", "Result", "Customer", "InvoiceDate",
  "Description", "LineCount", "TotalQty", "Amount", "FirstInventoryID", "LastInventoryID",
  "CreateSeconds", "InvoiceReleaseSeconds", "Error",
];
const ITEM_HEADERS = [
  "InventoryID", "ItemDescription", "Status", "QtyOnHandBefore", "QtyAvailableBefore", "QtySold",
  "QtyOnHandAfter", "QtyAvailableAfter", "Orders", "Invoices", "Error",
];

// ---------- Acumatica requests ----------

// Reuse Acumatica's session cookies on every request. Without them each bearer-token request
// can open a new API session, and those pile up until the "API Login Limit" is hit.
const cookies = new Map();
const saveCookies = (res) => {
  [].concat(res.headers?.["set-cookie"] || []).forEach((c) => {
    const [pair] = String(c).split(";");
    const i = pair.indexOf("=");
    if (i > 0) cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  });
};
const cookieHeader = () =>
  cookies.size ? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") } : {};

// End the API session (with its cookies, so the same session is closed).
const logout = async () => {
  try {
    await axios.post(`${BASE_URL}/entity/auth/logout`, null, {
      headers: { ...(await auth.getAuthHeaders()), ...cookieHeader() },
      timeout: 15000,
      validateStatus: () => true,
    });
  } catch (_) {
    // ignore
  }
  cookies.clear();
  await auth.logout().catch(() => {});
};

const rawRequest = async ({ method = "GET", url, params, data }) => {
  const send = async (forceNew) => {
    if (forceNew) await auth.getAccessToken({ forceNew: true });
    return axios({
      method,
      url,
      headers: {
        ...(await auth.getAuthHeaders()),
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
        ...cookieHeader(),
      },
      params,
      data,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
    });
  };
  let res = await send(false);
  if (res.status === 401) {
    cookies.clear();
    res = await send(true);
  }
  saveCookies(res);
  // Acumatica answers some refusals (e.g. "API Login Limit") with an HTML error page and HTTP 200.
  // Never treat that as success: stop the run.
  if (typeof res.data === "string" && /<html|<!DOCTYPE/i.test(res.data)) {
    const text = res.data
      .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/Translations Copy to clipboard.*$/, "")
      .trim()
      .slice(0, 200);
    throw new FatalError(`Acumatica returned an error page instead of data (HTTP ${res.status}): ${text}`);
  }
  return res;
};

class FatalError extends Error {}
const rethrowFatal = (e) => {
  if (e instanceof FatalError) throw e;
  return e;
};

const ok = (res) => res.status >= 200 && res.status < 300;

const httpError = (res, prefix = "Acumatica") => {
  const body = res.data;
  const messages = [];
  const top = body && (body.exceptionMessage || body.message || body.error);
  if (top) messages.push(top);
  // Inner exception chain (e.g. "Operation failed" -> real cause)
  for (let inner = body && body.innerException; inner; inner = inner.innerException) {
    if (inner.exceptionMessage) messages.push(inner.exceptionMessage);
  }
  const walk = (obj, where) => {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.error === "string" && obj.error && obj.error !== top) messages.push(`${where}: ${obj.error}`);
    Object.entries(obj).forEach(([k, v]) => k !== "innerException" && walk(v, where ? `${where}.${k}` : k));
  };
  if (body && typeof body === "object") walk(body, "");
  if (!messages.length && typeof body === "string") {
    const text = body.replace(/<(style|script)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    messages.push(text.trim().slice(0, 200));
  }
  const err = new Error(`${prefix} HTTP ${res.status}${messages.length ? `: ${messages.join(" | ")}` : ""}`);
  err.status = res.status;
  err.data = body;
  return err;
};

const isTransient = (e) =>
  !e.status || e.status === 429 || e.status === 502 || e.status === 503 || e.status === 504 || e.code === "ECONNABORTED";

// Available stock per warehouse / location / lot for one item.
const getStock = async (inventoryID) => {
  for (let attempt = 1; ; attempt += 1) {
    const res = await rawRequest({
      method: "PUT",
      url: `${ENTITY_ROOT}/InventorySummaryInquiry`,
      params: { $expand: "Results" },
      data: { InventoryID: { value: inventoryID }, ExpandByLotSerialNbr: { value: true } },
    }).catch((e) => rethrowFatal(e) && { status: 0, data: e.message });
    if (ok(res) && res.data && typeof res.data === "object") {
      return (res.data.Results || []).map((r) => ({
        Warehouse: r.WarehouseID?.value || "",
        Location: r.LocationID?.value || "",
        LotSerialNbr: r.LotSerialNbr?.value || "",
        UOM: r.BaseUOM?.value || "",
        QtyOnHand: num(r.QtyOnHand),
        QtyAvailable: num(r.QtyAvailable),
      }));
    }
    const e = httpError(res, "Stock inquiry");
    if (!isTransient(e) || attempt >= 3) throw e;
    await sleep(3000 * attempt);
  }
};

// One sales invoice (with lines) by number, or null.
const getInvoice = async (referenceNbr) => {
  const res = await rawRequest({
    url: `${ENTITY_ROOT}/SalesInvoice`,
    params: { $filter: `Type eq 'Invoice' and ReferenceNbr eq '${q(referenceNbr)}'`, $expand: "Details" },
  });
  if (!ok(res)) throw httpError(res);
  return Array.isArray(res.data) && res.data.length ? res.data[0] : null;
};

const findOrderByDescription = async (description) => {
  const res = await rawRequest({
    url: `${ENTITY_ROOT}/SalesOrder`,
    params: {
      $filter: `OrderType eq '${ORDER_TYPE}' and Description eq '${q(description)}'`,
      $select: "OrderNbr,Status,Description",
    },
  });
  if (!ok(res)) throw httpError(res);
  return Array.isArray(res.data) && res.data.length ? res.data[0] : null;
};

// The invoice made from an order by Prepare Invoice, or "" if none yet.
const findInvoiceForOrder = async (orderNbr, description) => {
  const res = await rawRequest({
    url: `${ENTITY_ROOT}/SalesOrder`,
    params: {
      $filter: `OrderType eq '${ORDER_TYPE}' and OrderNbr eq '${q(orderNbr)}'`,
      $expand: "Shipments",
      $select: "OrderNbr,Status,Shipments/InvoiceNbr,Shipments/InvoiceType",
    },
  });
  if (ok(res) && Array.isArray(res.data) && res.data.length) {
    const s = (res.data[0].Shipments || []).find((x) => x.InvoiceNbr?.value);
    if (s) return s.InvoiceNbr.value;
  }
  const inv = await rawRequest({
    url: `${ENTITY_ROOT}/SalesInvoice`,
    params: { $filter: `Type eq 'Invoice' and Description eq '${q(description)}'`, $select: "ReferenceNbr,Status" },
  });
  if (ok(inv) && Array.isArray(inv.data) && inv.data.length) return inv.data[0].ReferenceNbr.value;
  return "";
};

// ---------- sale logic ----------

const today = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const RUN_ID = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
let docCounter = 0;

const buildPayload = (lines, description) => ({
  OrderType: { value: ORDER_TYPE },
  CustomerID: { value: CUSTOMER },
  Date: { value: today() },
  Description: { value: description },
  Hold: { value: false },
  Details: lines.map((l) => ({
    InventoryID: { value: l.InventoryID },
    WarehouseID: { value: l.Warehouse },
    Location: { value: l.Location },
    ...(l.LotSerialNbr ? { LotSerialNbr: { value: l.LotSerialNbr } } : {}),
    OrderQty: { value: l.QtySold },
  })),
});

const createOrder = async (lines, description) => {
  const payload = buildPayload(lines, description);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await rawRequest({
        method: "PUT",
        url: `${ENTITY_ROOT}/SalesOrder`,
        params: { $select: "OrderNbr,Status" },
        data: payload,
      });
      if (!ok(res)) throw httpError(res, "Create order");
      const orderNbr = res.data?.OrderNbr?.value;
      if (!orderNbr) throw new Error("Order created but no OrderNbr returned");
      return orderNbr;
    } catch (e) {
      rethrowFatal(e);
      if (!isTransient(e) || attempt >= 3) throw e;
      // The order may have been saved even though the call failed; don't create it twice.
      await sleep(5000 * attempt);
      const existing = await findOrderByDescription(description).catch(() => null);
      if (existing?.OrderNbr?.value) return existing.OrderNbr.value;
      console.warn(`  create failed (${e.message}); retry ${attempt + 1}/3`);
    }
  }
};

// Run an entity action and wait for the long-running operation. Returns null on success or an error message.
const runAction = async (url, entity, label) => {
  const res = await rawRequest({ method: "POST", url, data: { entity } });
  if (res.status === 204 || res.status === 200) return null;
  if (res.status !== 202) return httpError(res, label).message;
  const location = res.headers.location;
  if (!location) return null;
  const started = Date.now();
  for (;;) {
    await sleep(2000);
    const st = await rawRequest({ url: /^https?:/i.test(location) ? location : `${new URL(BASE_URL).origin}${location}` });
    if (st.status === 204 || st.status === 200) return null;
    if (st.status !== 202) return httpError(st, label).message;
    if (Date.now() - started > ACTION_TIMEOUT_MS) return `${label} still running after ${secs(ACTION_TIMEOUT_MS)}s`;
  }
};

// Prepare the invoice for an order (unless already done) and release it.
// Returns { invoiceNbr, error } where error is null on success.
const invoiceAndRelease = async (state) => {
  let invoiceNbr = state.invoiceNbr || (await findInvoiceForOrder(state.orderNbr, state.description));
  if (!invoiceNbr) {
    const err = await runAction(
      `${ENTITY_ROOT}/SalesOrder/PrepareSalesInvoice`,
      { OrderType: { value: ORDER_TYPE }, OrderNbr: { value: state.orderNbr } },
      "Prepare invoice",
    );
    if (err) return { invoiceNbr: "", error: err };
    invoiceNbr = await findInvoiceForOrder(state.orderNbr, state.description);
    if (!invoiceNbr) return { invoiceNbr: "", error: "Prepare invoice finished but no invoice was found for the order" };
  }
  state.invoiceNbr = invoiceNbr;
  fs.writeFileSync(INPROGRESS_JSON, JSON.stringify(state, null, 1));

  const inv = await getInvoice(invoiceNbr);
  if (RELEASED.includes(inv?.Status?.value)) return { invoiceNbr, error: null };
  const err = await runAction(
    `${ENTITY_ROOT}/SalesInvoice/ReleaseSalesInvoice`,
    { Type: { value: "Invoice" }, ReferenceNbr: { value: invoiceNbr } },
    "Release invoice",
  );
  return { invoiceNbr, error: err };
};

const lineKey = (l) => `${l.InventoryID}|${l.Warehouse}|${l.Location}|${l.LotSerialNbr || ""}`;

const recordSale = async ({ orderNbr, invoiceNbr, description, lines, createMs, releaseMs, error: stepError }) => {
  let inv = null;
  let readError = "";
  if (invoiceNbr) {
    try {
      inv = await getInvoice(invoiceNbr);
    } catch (e) {
      rethrowFatal(e);
      readError = `Could not read invoice back: ${e.message}`;
    }
  }
  const status = inv?.Status?.value || "";
  const released = !stepError && RELEASED.includes(status);
  const result = released ? "Released" : invoiceNbr ? "ReleaseFailed" : "InvoiceFailed";
  const error = stepError || (released ? "" : readError || `Invoice status is ${status || "unknown"}`);
  const date = String(inv?.Date?.value || "").slice(0, 10);

  // Match invoice lines to ours by item + warehouse (+ location when the invoice line has one), in order.
  const pool = [...(inv?.Details || [])];
  const take = (l) => {
    const i = pool.findIndex(
      (d) =>
        String(d.InventoryID?.value || "").trim() === l.InventoryID &&
        (d.WarehouseID?.value || "") === l.Warehouse &&
        (!d.Location?.value || d.Location.value === l.Location),
    );
    return i < 0 ? {} : pool.splice(i, 1)[0];
  };

  const ts = nowIso();
  appendCsv(
    LINES_CSV,
    LINE_HEADERS,
    lines.map((l) => {
      const d = take(l);
      return {
        ...l,
        Timestamp: ts,
        Result: result,
        OrderNbr: orderNbr,
        InvoiceNbr: invoiceNbr,
        InvoiceStatus: status,
        InvoiceDate: date,
        LineNbr: d.LineNbr?.value ?? "",
        UOM: d.UOM?.value ?? l.UOM,
        UnitPrice: d.UnitPrice?.value ?? "",
        Amount: d.Amount?.value ?? "",
        Error: error,
      };
    }),
  );
  appendCsv(SUMMARY_CSV, SUMMARY_HEADERS, [
    {
      Timestamp: ts,
      OrderType: ORDER_TYPE,
      OrderNbr: orderNbr,
      InvoiceNbr: invoiceNbr,
      InvoiceStatus: status,
      Result: result,
      Customer: CUSTOMER,
      InvoiceDate: date,
      Description: description,
      LineCount: lines.length,
      TotalQty: lines.reduce((s, l) => s + l.QtySold, 0),
      Amount: inv?.Amount?.value ?? "",
      FirstInventoryID: lines[0].InventoryID,
      LastInventoryID: lines[lines.length - 1].InventoryID,
      CreateSeconds: createMs == null ? "" : secs(createMs),
      InvoiceReleaseSeconds: releaseMs == null ? "" : secs(releaseMs),
      Error: error,
    },
  ]);
  // Keep the in-progress file when the sale did not finish, so the next run completes that order
  // instead of selling the same stock again on a new one.
  if (released && fs.existsSync(INPROGRESS_JSON)) fs.unlinkSync(INPROGRESS_JSON);
  return { released, status, error };
};

const stats = { orders: 0, releasedLines: 0, failedLines: 0, createFailedLines: 0 };

const NOT_ENOUGH_STOCK = /available-for-issue quantity would become negative|insufficient|not enough/i;

// Stock changed since it was read (another sale, a parallel run, a manual issue):
// read it again for these lines and sell only what is available now.
const refreshLines = async (lines) => {
  const stock = new Map();
  for (const id of new Set(lines.map((l) => l.InventoryID))) stock.set(id, await getStock(id));
  const fresh = [];
  const gone = [];
  lines.forEach((l) => {
    const r = stock.get(l.InventoryID).find(
      (s) => s.Warehouse === l.Warehouse && s.Location === l.Location && (s.LotSerialNbr || "") === (l.LotSerialNbr || ""),
    );
    const qty = r ? Math.min(r.QtyAvailable, r.QtyOnHand) : 0;
    if (qty > 0) fresh.push({ ...l, QtyOnHandBefore: r.QtyOnHand, QtyAvailableBefore: r.QtyAvailable, QtySold: qty });
    else gone.push(l);
  });
  return { fresh, gone };
};

// Returns false when the run must stop (an order was created but not finished).
const processBatch = async (lines, refreshed = false) => {
  const description = `Qty zero ${RUN_ID}-${String(++docCounter).padStart(4, "0")}`;
  const t0 = Date.now();
  let orderNbr;
  try {
    orderNbr = await createOrder(lines, description);
  } catch (e) {
    rethrowFatal(e);
    if (!refreshed && NOT_ENOUGH_STOCK.test(e.message)) {
      const { fresh, gone } = await refreshLines(lines);
      console.warn(
        `  stock changed since it was read (${e.message.replace(/^.*\| /, "")}); re-read ${lines.length} lines: ` +
          `${fresh.length} still have stock, ${gone.length} are already zero`,
      );
      if (gone.length) {
        appendCsv(LINES_CSV, LINE_HEADERS, gone.map((l) => ({
          ...l, Timestamp: nowIso(), Result: "AlreadyZero", QtySold: 0,
          Error: "Stock was already zero when the order was saved; nothing to sell",
        })));
      }
      return fresh.length ? processBatch(fresh, true) : true;
    }
    if (lines.length > 1 && e.status && !isTransient(e)) {
      console.warn(`  order with ${lines.length} lines failed to save (${e.message}); splitting`);
      const mid = Math.ceil(lines.length / 2);
      if (!(await processBatch(lines.slice(0, mid), refreshed))) return false;
      return processBatch(lines.slice(mid), refreshed);
    }
    stats.createFailedLines += lines.length;
    console.error(`  ${lines.length === 1 ? lineKey(lines[0]) : `${lines.length} lines`}: CreateFailed - ${e.message}`);
    appendCsv(LINES_CSV, LINE_HEADERS, lines.map((l) => ({ ...l, Timestamp: nowIso(), Result: "CreateFailed", Error: e.message })));
    return true;
  }
  const createMs = Date.now() - t0;
  const state = { orderNbr, description, lines, createMs };
  fs.writeFileSync(INPROGRESS_JSON, JSON.stringify(state, null, 1));

  const t1 = Date.now();
  const { invoiceNbr, error } = await invoiceAndRelease(state).catch((e) => rethrowFatal(e) && ({ invoiceNbr: state.invoiceNbr || "", error: e.message }));
  const releaseMs = Date.now() - t1;

  const r = await recordSale({ ...state, invoiceNbr, createMs, releaseMs, error });
  stats.orders += 1;
  if (r.released) stats.releasedLines += lines.length;
  else stats.failedLines += lines.length;
  console.log(
    `  order ${ORDER_TYPE} ${orderNbr} -> invoice ${invoiceNbr || "-"}: ${lines.length} lines, ` +
      `${r.released ? `Released (${r.status})` : `NOT released (${r.error})`} - create ${secs(createMs)}s, invoice+release ${secs(releaseMs)}s`,
  );
  return r.released;
};

// Finish an order left from a run that stopped before its invoice was released.
const recoverInProgress = async () => {
  if (!fs.existsSync(INPROGRESS_JSON)) return;
  const state = JSON.parse(fs.readFileSync(INPROGRESS_JSON, "utf8"));
  console.log(`Finishing order ${ORDER_TYPE} ${state.orderNbr} left from an earlier run...`);
  const t1 = Date.now();
  const { invoiceNbr, error } = await invoiceAndRelease(state).catch((e) => rethrowFatal(e) && ({ invoiceNbr: state.invoiceNbr || "", error: e.message }));
  const r = await recordSale({ ...state, invoiceNbr, releaseMs: Date.now() - t1, error });
  console.log(`  order ${state.orderNbr} -> invoice ${invoiceNbr || "-"}: ${r.released ? `Released (${r.status})` : `NOT released (${r.error})`}`);
  if (!r.released) {
    throw new Error(`Stopping: order ${state.orderNbr} is not finished. Fix it in Acumatica (see ${INPROGRESS_JSON}) and run again.`);
  }
};

// ---------- main ----------

const loadItems = () => {
  const rows = readCsvObjects(inputFile);
  if (!rows.length) throw new Error(`No rows in ${inputFile}`);
  if (!("InventoryID" in rows[0])) throw new Error(`No InventoryID column in ${inputFile}`);
  const seen = new Map();
  rows.forEach((r) => {
    const id = String(r.InventoryID || "").trim();
    if (id && !seen.has(id)) seen.set(id, { InventoryID: id, ItemDescription: r.AcumaticaDescription || r.Description || "" });
  });
  return [...seen.values()];
};

const readAllStock = async (items, label) => {
  const result = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    try {
      result.set(it.InventoryID, { rows: await getStock(it.InventoryID), error: "" });
    } catch (e) {
      rethrowFatal(e);
      result.set(it.InventoryID, { rows: [], error: e.message });
    }
    if ((i + 1) % 10 === 0 || i + 1 === items.length) console.log(`  ${label}: ${i + 1}/${items.length} items read`);
  }
  return result;
};

const sum = (rows, f) => rows.reduce((s, r) => s + r[f], 0);

// Only one run at a time: two runs would read the same stock and both try to sell it.
const LOCK_FILE = path.join(STATUS_DIR, "run.lock");
let haveLock = false;
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
const acquireLock = () => {
  fs.mkdirSync(STATUS_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, started: nowIso() }));
      fs.closeSync(fd);
      haveLock = true;
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let other = {};
      try {
        other = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      } catch (_) {
        // unreadable lock: treat as stale
      }
      if (other.pid && pidAlive(other.pid)) {
        throw new Error(`Another run is already selling (pid ${other.pid}, started ${other.started}). Wait for it to finish.`);
      }
      fs.unlinkSync(LOCK_FILE); // stale lock from a run that was killed
    }
  }
  throw new Error(`Could not take the lock ${LOCK_FILE}`);
};
const releaseLock = () => {
  if (haveLock && fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  haveLock = false;
};
process.on("SIGINT", () => {
  releaseLock();
  process.exit(130);
});

const main = async () => {
  if (!DRY_RUN) acquireLock();
  if (!DRY_RUN) await recoverInProgress();

  const items = loadItems();
  console.log(`${path.relative(process.cwd(), inputFile)}: ${items.length} items. Reading current stock...`);
  const before = await readAllStock(items, "stock before");
  const readErrors = items.filter((it) => before.get(it.InventoryID).error);
  if (readErrors.length) console.warn(`  could not read stock for ${readErrors.length} item(s): ${readErrors[0].InventoryID}: ${before.get(readErrors[0].InventoryID).error}`);

  const lines = [];
  items.forEach((it) => {
    before.get(it.InventoryID).rows.forEach((r) => {
      const qty = Math.min(r.QtyAvailable, r.QtyOnHand);
      if (qty > 0) {
        lines.push({
          InventoryID: it.InventoryID,
          ItemDescription: it.ItemDescription,
          Warehouse: r.Warehouse,
          Location: r.Location,
          LotSerialNbr: r.LotSerialNbr,
          UOM: r.UOM,
          QtyOnHandBefore: r.QtyOnHand,
          QtyAvailableBefore: r.QtyAvailable,
          QtySold: qty,
        });
      }
    });
  });

  const batches = [];
  for (let i = 0; i < lines.length; i += BATCH_SIZE) batches.push(lines.slice(i, i + BATCH_SIZE));
  const toRun = batches.slice(0, LIMIT);
  console.log(
    `${lines.length} warehouse/location lines with stock to sell (total qty ${sum(lines, "QtySold")}) ` +
      `-> ${batches.length} order(s) of up to ${BATCH_SIZE} lines to ${CUSTOMER}` +
      `${toRun.length < batches.length ? ` (running ${toRun.length} now, --limit)` : ""}${DRY_RUN ? " [dry run]" : ""}`,
  );

  if (DRY_RUN) {
    writeCsv(PLAN_CSV, LINE_HEADERS, lines.map((l) => ({ ...l, Timestamp: nowIso(), Result: "Planned" })), false);
    console.log(`Plan written to ${path.relative(process.cwd(), PLAN_CSV)}`);
    return;
  }

  const started = Date.now();
  for (let b = 0; b < toRun.length; b += 1) {
    console.log(`[${b + 1}/${toRun.length}] ${toRun[b].length} lines, starting ${toRun[b][0].InventoryID}`);
    if (!(await processBatch(toRun[b]))) {
      console.error(`Stopping: the order was not finished. Run again to retry it (see ${path.relative(process.cwd(), SUMMARY_CSV)}).`);
      process.exitCode = 1;
      break;
    }
  }

  // Read stock again and write the per-item status.
  console.log("Reading stock after the sale...");
  const after = await readAllStock(items, "stock after");
  const docsByItem = new Map();
  const soldByItem = new Map();
  readCsvObjects(LINES_CSV).forEach((r) => {
    if (r.Result !== "Released") return;
    const d = docsByItem.get(r.InventoryID) || { orders: new Set(), invoices: new Set() };
    if (r.OrderNbr) d.orders.add(r.OrderNbr);
    if (r.InvoiceNbr) d.invoices.add(r.InvoiceNbr);
    docsByItem.set(r.InventoryID, d);
    soldByItem.set(r.InventoryID, (soldByItem.get(r.InventoryID) || 0) + (Number(r.QtySold) || 0));
  });

  const itemRows = items.map((it) => {
    const b = before.get(it.InventoryID);
    const a = after.get(it.InventoryID);
    const availAfter = a.error ? "" : sum(a.rows, "QtyAvailable");
    let status;
    if (a.error) status = "Error";
    else if (availAfter > 0) status = "NotZero";
    else status = soldByItem.get(it.InventoryID) ? "Zero" : "AlreadyZero";
    const d = docsByItem.get(it.InventoryID);
    return {
      ...it,
      Status: status,
      QtyOnHandBefore: b.error ? "" : sum(b.rows, "QtyOnHand"),
      QtyAvailableBefore: b.error ? "" : sum(b.rows, "QtyAvailable"),
      QtySold: soldByItem.get(it.InventoryID) || 0,
      QtyOnHandAfter: a.error ? "" : sum(a.rows, "QtyOnHand"),
      QtyAvailableAfter: availAfter,
      Orders: d ? [...d.orders].join(" ") : "",
      Invoices: d ? [...d.invoices].join(" ") : "",
      Error: a.error || b.error || "",
    };
  });
  writeCsv(ITEMS_CSV, ITEM_HEADERS, itemRows, false);

  const count = (s) => itemRows.filter((r) => r.Status === s).length;
  console.log(
    `Done in ${secs(Date.now() - started)}s: ${stats.orders} order(s), ${stats.releasedLines} lines released, ` +
      `${stats.failedLines} lines on orders not finished, ${stats.createFailedLines} lines could not be added.\n` +
      `Items: ${count("Zero")} sold to zero, ${count("AlreadyZero")} were already zero, ${count("NotZero")} still have stock, ` +
      `${count("Error")} errors. See ${path.relative(process.cwd(), STATUS_DIR)}.`,
  );
  if (count("NotZero") || count("Error")) process.exitCode = 1;
};

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    releaseLock();
    await logout();
  });
