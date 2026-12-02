// Create and release Inventory Receipts for every InventoryID in a CSV file,
// putting up to 100 items (lines) on each receipt.
//
//   node createReceipts.js                       -> inputs/all-success.csv, 100 items per receipt
//   node createReceipts.js inputs/other.csv
//   node createReceipts.js --limit=1             -> stop after 1 receipt (test run)
//   node createReceipts.js --batch=50            -> 50 items per receipt
//   node createReceipts.js --dry-run             -> show what would be sent, nothing sent or written
//
// Each line: Qty = random multiple of 5 between 100 and 200, warehouse RETAIL, location STORAGE.
// The branch is the API user's default branch (the InventoryReceipt entity has no Branch field).
// The unit cost is left for Acumatica to default from the item.
//
// Output (appended after EVERY receipt, so nothing is lost if the run stops):
//   outputs/receipt-lines.csv     one row per item: item details + receipt number, line, qty, cost, result
//   outputs/receipts-summary.csv  one row per receipt: number, status, line count, totals, timings
//   outputs/receipt-inprogress.json  the receipt currently being released; if the run stops,
//                                    the next run finishes that receipt first.
//
// Re-running is safe: items that already have a receipt (Released or ReleaseFailed in
// receipt-lines.csv, or Released in the older outputs/receipts.csv) are skipped.
// Items whose receipt could not be created (CreateFailed) are tried again.
//
// If one item makes a receipt fail to save, the batch is split in half and retried until
// only the bad item is left, which is recorded as CreateFailed.

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const auth = require("./acumaticaAuth");

// ---------- settings ----------

const WAREHOUSE = "RETAIL";
const LOCATION = "STORAGE";
const QTY_MIN = 100;
const QTY_MAX = 200;
const QTY_STEP = 5;

const OUT_DIR = "outputs";
const LINES_CSV = path.join(OUT_DIR, "receipt-lines.csv");
const SUMMARY_CSV = path.join(OUT_DIR, "receipts-summary.csv");
const INPROGRESS_JSON = path.join(OUT_DIR, "receipt-inprogress.json");
const LEGACY_CSV = path.join(OUT_DIR, "receipts.csv"); // single-item run from before

const REQUEST_TIMEOUT_MS = Math.max(Number(process.env.ACUMATICA_TIMEOUT_MS) || 0, 300000);
const RELEASE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_CONSECUTIVE_RELEASE_FAILURES = 3;

const args = process.argv.slice(2);
const flag = (name) => {
  const a = args.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  return a.includes("=") ? a.split("=").slice(1).join("=") : true;
};
const DRY_RUN = Boolean(flag("dry-run"));
const BATCH_SIZE = Number(flag("batch")) || 100;
const LIMIT = Number(flag("limit")) || Infinity;
const inputFile = args.find((a) => !a.startsWith("--")) || "inputs/all-success.csv";

const BASE_URL = String(process.env.ACUMATICA_BASE_URL || "").trim().replace(/\/+$/, "");
const ENTITY_ROOT = `${BASE_URL}/entity/${(process.env.ACUMATICA_ENDPOINT || "Default").trim()}/${(
  process.env.ACUMATICA_ENDPOINT_VERSION || "24.200.001"
).trim()}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const secs = (ms) => Math.round(ms / 100) / 10;

// ---------- CSV helpers ----------

// RFC 4180 parser: quoted fields, "" escapes, commas/newlines inside quotes, CRLF.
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

// Read a CSV into objects keyed by header.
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

// Append rows (objects) to a CSV; write the header first if the file is missing or empty.
// Synchronous, so the data is on disk before the next receipt starts.
const appendCsv = (file, headers, objects) => {
  if (!objects.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const isEmpty = !fs.existsSync(file) || fs.statSync(file).size === 0;
  const rows = objects.map((o) => headers.map((h) => o[h]));
  const lines = isEmpty ? [headers, ...rows] : rows;
  fs.appendFileSync(file, `${lines.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`, "utf8");
};

const LINE_HEADERS = [
  "Timestamp", "Result", "InventoryID", "ItemDescription", "AcumaticaRecordId", "SourceFolder",
  "ReceiptNbr", "ReceiptStatus", "ReceiptDate", "LineNbr", "Warehouse", "Location",
  "Qty", "UOM", "UnitCost", "ExtCost", "Error",
];
const SUMMARY_HEADERS = [
  "Timestamp", "ReceiptNbr", "ReceiptStatus", "Result", "ReceiptDate", "Description",
  "LineCount", "TotalQty", "TotalCost", "FirstInventoryID", "LastInventoryID",
  "CreateSeconds", "ReleaseSeconds", "Error",
];

// ---------- Acumatica requests ----------

// Raw request so we can read response headers (Location for the release status)
// and use a longer timeout than the default for 100-line documents.
const rawRequest = async ({ method = "GET", url, params, data }) => {
  const send = async (forceNew) => {
    if (forceNew) await auth.getAccessToken({ forceNew: true });
    return axios({
      method,
      url,
      headers: {
        ...(await auth.getAuthHeaders()),
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      params,
      data,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
    });
  };
  let res = await send(false);
  if (res.status === 401) res = await send(true);
  return res;
};

const httpError = (res, prefix = "Acumatica") => {
  const body = res.data;
  const messages = [];
  const top = body && (body.exceptionMessage || body.message || body.error);
  if (top) messages.push(top);
  // Field-level errors from HTTP 422 responses, e.g. Details[3].InventoryID.error
  const walk = (obj, where) => {
    if (!obj || typeof obj !== "object") return;
    if (typeof obj.error === "string" && obj.error && obj.error !== top) messages.push(`${where}: ${obj.error}`);
    Object.entries(obj).forEach(([k, v]) => walk(v, where ? `${where}.${k}` : k));
  };
  if (body && typeof body === "object") walk(body, "");
  if (!messages.length && typeof body === "string") messages.push(body.slice(0, 300));
  const err = new Error(`${prefix} HTTP ${res.status}${messages.length ? `: ${messages.join(" | ")}` : ""}`);
  err.status = res.status;
  err.data = body;
  return err;
};

const isTransient = (e) =>
  !e.status || e.status === 429 || e.status === 502 || e.status === 503 || e.status === 504 || e.code === "ECONNABORTED";

const getReceipt = async (referenceNbr) => {
  const res = await rawRequest({
    url: `${ENTITY_ROOT}/InventoryReceipt/${encodeURIComponent(referenceNbr)}`,
    params: { $expand: "Details" },
  });
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300) throw httpError(res);
  return res.data;
};

// Find a receipt by its unique Description (used when a create call timed out).
const findReceiptByDescription = async (description) => {
  const res = await rawRequest({
    url: `${ENTITY_ROOT}/InventoryReceipt`,
    params: {
      $filter: `Description eq '${description.replace(/'/g, "''")}'`,
      $select: "ReferenceNbr,Status,Description",
    },
  });
  if (res.status < 200 || res.status >= 300) throw httpError(res);
  return Array.isArray(res.data) && res.data.length ? res.data[0] : null;
};

// ---------- receipt logic ----------

const randomQty = () => QTY_MIN + QTY_STEP * Math.floor(Math.random() * ((QTY_MAX - QTY_MIN) / QTY_STEP + 1));

const today = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const RUN_ID = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14); // yyyymmddhhmmss
let docCounter = 0;

const buildPayload = (items, description) => ({
  Hold: { value: false },
  Date: { value: today() },
  Description: { value: description },
  Details: items.map((it) => ({
    InventoryID: { value: it.InventoryID },
    WarehouseID: { value: WAREHOUSE },
    Location: { value: LOCATION },
    Qty: { value: it.Qty },
  })),
});

// Create one receipt. Returns { referenceNbr } or throws.
const createReceipt = async (items, description) => {
  const payload = buildPayload(items, description);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await rawRequest({
        method: "PUT",
        url: `${ENTITY_ROOT}/InventoryReceipt`,
        params: { $select: "ReferenceNbr,Status" },
        data: payload,
      });
      if (res.status < 200 || res.status >= 300) throw httpError(res, "Create receipt");
      const referenceNbr = res.data?.ReferenceNbr?.value;
      if (!referenceNbr) throw new Error("Receipt created but no ReferenceNbr returned");
      return { referenceNbr };
    } catch (e) {
      if (!isTransient(e) || attempt >= 3) throw e;
      // The receipt may have been saved even though the call failed; don't create it twice.
      await sleep(5000 * attempt);
      const existing = await findReceiptByDescription(description).catch(() => null);
      if (existing?.ReferenceNbr?.value) return { referenceNbr: existing.ReferenceNbr.value };
      console.warn(`  create failed (${e.message}); retry ${attempt + 1}/3`);
    }
  }
};

// Release and wait for the long-running operation to finish. Returns null on success or an error message.
const releaseReceipt = async (referenceNbr) => {
  const res = await rawRequest({
    method: "POST",
    url: `${ENTITY_ROOT}/InventoryReceipt/ReleaseInventoryReceipt`,
    data: { entity: { ReferenceNbr: { value: referenceNbr } } },
  });
  if (res.status === 204 || res.status === 200) return null;
  if (res.status !== 202) return httpError(res, "Release").message;

  const location = res.headers.location;
  const started = Date.now();
  for (;;) {
    await sleep(2000);
    if (location) {
      const url = /^https?:/i.test(location) ? location : `${new URL(BASE_URL).origin}${location}`;
      const st = await rawRequest({ url });
      if (st.status === 204 || st.status === 200) return null;
      if (st.status !== 202) return httpError(st, "Release").message;
    } else {
      // No status URL: fall back to reading the receipt status.
      const rec = await getReceipt(referenceNbr);
      if (rec?.Status?.value === "Released") return null;
    }
    if (Date.now() - started > RELEASE_TIMEOUT_MS) return `Release still running after ${secs(RELEASE_TIMEOUT_MS)}s`;
  }
};

// Read the receipt back and write one line row per item plus one summary row.
const recordReceipt = async ({ referenceNbr, description, items, createMs, releaseMs, releaseError }) => {
  let rec = null;
  let readError = "";
  try {
    rec = await getReceipt(referenceNbr);
  } catch (e) {
    readError = `Could not read receipt back: ${e.message}`;
  }
  const status = rec?.Status?.value || "";
  const released = !releaseError && status === "Released";
  const result = released ? "Released" : "ReleaseFailed";
  const error = releaseError || (released ? "" : readError || `Receipt status is ${status || "unknown"}`);
  const date = String(rec?.Date?.value || "").slice(0, 10);

  const detailsById = new Map();
  (rec?.Details || []).forEach((d) => detailsById.set(String(d.InventoryID?.value || "").trim(), d));

  const ts = nowIso();
  const lines = items.map((it) => {
    const d = detailsById.get(it.InventoryID) || {};
    return {
      Timestamp: ts,
      Result: result,
      InventoryID: it.InventoryID,
      ItemDescription: it.ItemDescription,
      AcumaticaRecordId: it.AcumaticaRecordId,
      SourceFolder: it.SourceFolder,
      ReceiptNbr: referenceNbr,
      ReceiptStatus: status,
      ReceiptDate: date,
      LineNbr: d.LineNumber?.value ?? "",
      Warehouse: d.WarehouseID?.value ?? WAREHOUSE,
      Location: d.Location?.value ?? LOCATION,
      Qty: d.Qty?.value ?? it.Qty,
      UOM: d.UOM?.value ?? "",
      UnitCost: d.UnitCost?.value ?? "",
      ExtCost: d.ExtCost?.value ?? "",
      Error: error,
    };
  });
  appendCsv(LINES_CSV, LINE_HEADERS, lines);
  appendCsv(SUMMARY_CSV, SUMMARY_HEADERS, [
    {
      Timestamp: ts,
      ReceiptNbr: referenceNbr,
      ReceiptStatus: status,
      Result: result,
      ReceiptDate: date,
      Description: description,
      LineCount: items.length,
      TotalQty: rec?.ControlQty?.value ?? items.reduce((s, it) => s + it.Qty, 0),
      TotalCost: rec?.ControlCost?.value ?? rec?.TotalCost?.value ?? "",
      FirstInventoryID: items[0].InventoryID,
      LastInventoryID: items[items.length - 1].InventoryID,
      CreateSeconds: createMs == null ? "" : secs(createMs),
      ReleaseSeconds: releaseMs == null ? "" : secs(releaseMs),
      Error: error,
    },
  ]);
  if (fs.existsSync(INPROGRESS_JSON)) fs.unlinkSync(INPROGRESS_JSON);
  return { released, status, error };
};

const recordCreateFailed = (items, error) => {
  const ts = nowIso();
  appendCsv(
    LINES_CSV,
    LINE_HEADERS,
    items.map((it) => ({
      Timestamp: ts,
      Result: "CreateFailed",
      InventoryID: it.InventoryID,
      ItemDescription: it.ItemDescription,
      AcumaticaRecordId: it.AcumaticaRecordId,
      SourceFolder: it.SourceFolder,
      Warehouse: WAREHOUSE,
      Location: LOCATION,
      Qty: it.Qty,
      Error: error,
    })),
  );
};

const stats = { receipts: 0, released: 0, releaseFailed: 0, createFailed: 0, consecutiveReleaseFailures: 0 };

// Create + release one batch. On a save error, split the batch and try the halves.
const processBatch = async (items) => {
  const description = `Qty load ${RUN_ID}-${String(++docCounter).padStart(4, "0")}`;
  const t0 = Date.now();
  let referenceNbr;
  try {
    ({ referenceNbr } = await createReceipt(items, description));
  } catch (e) {
    if (items.length > 1 && e.status && !isTransient(e)) {
      console.warn(`  receipt with ${items.length} items failed to save (${e.message}); splitting`);
      const mid = Math.ceil(items.length / 2);
      await processBatch(items.slice(0, mid));
      await processBatch(items.slice(mid));
      return;
    }
    stats.createFailed += items.length;
    console.error(`  ${items.length === 1 ? items[0].InventoryID : `${items.length} items`}: CreateFailed - ${e.message}`);
    recordCreateFailed(items, e.message);
    return;
  }
  const createMs = Date.now() - t0;

  // Saved in Acumatica: remember it before releasing, in case the run stops here.
  fs.writeFileSync(INPROGRESS_JSON, JSON.stringify({ referenceNbr, description, items, createMs }, null, 1));

  const t1 = Date.now();
  let releaseError = null;
  try {
    releaseError = await releaseReceipt(referenceNbr);
  } catch (e) {
    releaseError = e.message;
  }
  const releaseMs = Date.now() - t1;

  const r = await recordReceipt({ referenceNbr, description, items, createMs, releaseMs, releaseError });
  stats.receipts += 1;
  if (r.released) {
    stats.released += items.length;
    stats.consecutiveReleaseFailures = 0;
  } else {
    stats.releaseFailed += items.length;
    stats.consecutiveReleaseFailures += 1;
  }
  console.log(
    `  receipt ${referenceNbr}: ${items.length} lines, ${r.released ? "Released" : `NOT released (${r.error})`} ` +
      `- create ${secs(createMs)}s, release ${secs(releaseMs)}s`,
  );
};

// Finish a receipt left over from a run that stopped between create and release.
const recoverInProgress = async () => {
  if (!fs.existsSync(INPROGRESS_JSON)) return;
  const saved = JSON.parse(fs.readFileSync(INPROGRESS_JSON, "utf8"));
  console.log(`Finishing receipt ${saved.referenceNbr} left from the previous run...`);
  const rec = await getReceipt(saved.referenceNbr);
  if (!rec) {
    console.log(`  receipt ${saved.referenceNbr} not found; its items will be processed again`);
    fs.unlinkSync(INPROGRESS_JSON);
    return;
  }
  let releaseError = null;
  const t1 = Date.now();
  if (rec.Status?.value !== "Released") releaseError = await releaseReceipt(saved.referenceNbr).catch((e) => e.message);
  const r = await recordReceipt({ ...saved, releaseMs: Date.now() - t1, releaseError });
  console.log(`  receipt ${saved.referenceNbr}: ${r.released ? "Released" : `NOT released (${r.error})`}`);
};

// ---------- main ----------

const loadItems = () => {
  const rows = readCsvObjects(inputFile);
  if (!rows.length) throw new Error(`No rows in ${inputFile}`);
  if (!("InventoryID" in rows[0])) throw new Error(`No InventoryID column in ${inputFile}`);

  const done = new Set();
  readCsvObjects(LINES_CSV).forEach((r) => {
    if (r.Result === "Released" || r.Result === "ReleaseFailed") done.add(r.InventoryID.trim());
  });
  readCsvObjects(LEGACY_CSV).forEach((r) => {
    if (r.Result === "Released") done.add(r.InventoryID.trim());
  });
  if (fs.existsSync(INPROGRESS_JSON)) {
    JSON.parse(fs.readFileSync(INPROGRESS_JSON, "utf8")).items.forEach((it) => done.add(it.InventoryID));
  }

  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const r of rows) {
    const id = String(r.InventoryID || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (done.has(id)) {
      skipped += 1;
      continue;
    }
    items.push({
      InventoryID: id,
      ItemDescription: r.AcumaticaDescription || r.Description || "",
      AcumaticaRecordId: r.AcumaticaRecordId || "",
      SourceFolder: r.SourceFolder || "",
      Qty: randomQty(),
    });
  }
  return { items, total: seen.size, skipped };
};

const fmtDuration = (ms) => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};

const main = async () => {
  if (!DRY_RUN) await recoverInProgress();

  const { items, total, skipped } = loadItems();
  const batches = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) batches.push(items.slice(i, i + BATCH_SIZE));
  const toRun = batches.slice(0, LIMIT);

  console.log(
    `${inputFile}: ${total} items, ${skipped} already have a receipt, ${items.length} to do ` +
      `-> ${batches.length} receipts of up to ${BATCH_SIZE}` +
      `${toRun.length < batches.length ? ` (running ${toRun.length} now, --limit)` : ""}${DRY_RUN ? " [dry run]" : ""}`,
  );
  if (DRY_RUN) {
    if (toRun.length) {
      const sample = buildPayload(toRun[0].slice(0, 3), `Qty load ${RUN_ID}-0001`);
      console.log(`First receipt (first 3 of ${toRun[0].length} lines):\n${JSON.stringify(sample, null, 1)}`);
    }
    return;
  }

  const started = Date.now();
  for (let b = 0; b < toRun.length; b += 1) {
    console.log(`[${b + 1}/${toRun.length}] ${toRun[b].length} items, starting ${toRun[b][0].InventoryID}`);
    await processBatch(toRun[b]);
    const elapsed = Date.now() - started;
    const left = toRun.length - (b + 1);
    if (left) console.log(`  elapsed ${fmtDuration(elapsed)}, about ${fmtDuration((elapsed / (b + 1)) * left)} left`);
    if (stats.consecutiveReleaseFailures >= MAX_CONSECUTIVE_RELEASE_FAILURES) {
      console.error(
        `Stopping: ${stats.consecutiveReleaseFailures} receipts in a row failed to release. ` +
          `Fix the cause (see ${SUMMARY_CSV}) and run again; finished items are skipped.`,
      );
      process.exitCode = 1;
      break;
    }
  }
  console.log(
    `Done in ${fmtDuration(Date.now() - started)}: ${stats.receipts} receipts, ${stats.released} items released, ` +
      `${stats.releaseFailed} on receipts that did not release, ${stats.createFailed} items could not be added. ` +
      `See ${LINES_CSV} and ${SUMMARY_CSV}.`,
  );
};

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => auth.logout());
