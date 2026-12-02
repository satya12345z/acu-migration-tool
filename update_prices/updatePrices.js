// Set the Default Price of every stock item in inputs/all-success.csv to a random
// value between 200 and 400 that is a multiple of 5 (200, 205, ... 400).
//
//   node update_prices/updatePrices.js                    -> update all items
//   node update_prices/updatePrices.js --limit=5          -> only the first 5 (test run)
//   node update_prices/updatePrices.js --parallel=4       -> 4 requests at a time (default 4)
//   node update_prices/updatePrices.js other.csv
//
// Results are appended to update_prices/status/price-updates.csv after every item.
// Re-running skips items already marked OK there, so a stopped run can just be restarted.

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });
const fs = require("fs");
const path = require("path");
const auth = require("../acumaticaAuth");

const MIN_PRICE = 200;
const MAX_PRICE = 400;
const STEP = 5;

const STATUS_DIR = path.join(__dirname, "status");
const RESULT_CSV = path.join(STATUS_DIR, "price-updates.csv");
const HEADERS = ["InventoryID", "RecordId", "NewPrice", "Result", "Error", "Time"];

const args = process.argv.slice(2);
const flag = (name) => {
  const a = args.find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  return a.includes("=") ? a.split("=").slice(1).join("=") : true;
};
const LIMIT = Number(flag("limit")) || Infinity;
const PARALLEL = Math.max(1, Number(flag("parallel")) || 4);
const inputFile =
  args.find((a) => !a.startsWith("--")) || path.join(__dirname, "..", "inputs", "all-success.csv");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CSV ----------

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
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
};

const readCsvObjects = (file) => {
  if (!fs.existsSync(file)) return [];
  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  const headers = (rows.shift() || []).map((h) => h.trim());
  return rows.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] == null ? "" : r[i]])));
};

const csvCell = (v) => {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const appendResult = (obj) => {
  fs.mkdirSync(STATUS_DIR, { recursive: true });
  const header = !fs.existsSync(RESULT_CSV) || fs.statSync(RESULT_CSV).size === 0;
  const line = HEADERS.map((h) => csvCell(obj[h])).join(",") + "\n";
  fs.appendFileSync(RESULT_CSV, (header ? HEADERS.join(",") + "\n" : "") + line);
};

// ---------- price ----------

const randomPrice = () => {
  const steps = (MAX_PRICE - MIN_PRICE) / STEP; // 40
  return MIN_PRICE + STEP * Math.floor(Math.random() * (steps + 1));
};

// ---------- API ----------

const isLoginLimit = (err) => /API Login Limit/i.test(err.message);
const shortError = (err) =>
  isLoginLimit(err) ? `HTTP ${err.status}: API Login Limit` : String(err.message).replace(/\s+/g, " ").slice(0, 300);

const isRetryable = (err) =>
  !err.status || err.status === 429 || err.status >= 500 || /timeout|ECONNRESET|socket/i.test(err.message);

const withRetry = async (fn, tries = 4) => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= tries || !isRetryable(err)) throw err;
      // Login limit: other API sessions are still open; give them time to close.
      await sleep(isLoginLimit(err) ? 30000 * attempt : 2000 * attempt);
    }
  }
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sends the record id too, so Acumatica only updates an existing item and never creates one.
const updatePrice = (recordId, inventoryId, price) =>
  withRetry(() =>
    auth.acumaticaRequest({
      method: "PUT",
      path: "StockItem",
      params: { $select: "InventoryID,DefaultPrice" },
      data: { id: recordId, InventoryID: { value: inventoryId }, DefaultPrice: { value: price } },
    }),
  );

// ---------- main ----------

const main = async () => {
  const rows = readCsvObjects(inputFile);
  // Only well-formed rows of items that exist in Acumatica (Created/Updated with a record id).
  const byId = new Map();
  let skipped = 0;
  rows.forEach((r) => {
    const id = String(r.InventoryID || "").trim();
    const recordId = String(r.AcumaticaRecordId || "").trim();
    if (!id || !["Created", "Updated"].includes(String(r.Action).trim()) || !GUID.test(recordId)) {
      skipped += 1;
      return;
    }
    if (!byId.has(id)) byId.set(id, recordId);
  });
  const ids = [...byId.keys()];
  if (skipped) console.log(`Skipped ${skipped} malformed / not-created row(s) in the input.`);

  const done = new Set(
    readCsvObjects(RESULT_CSV)
      .filter((r) => r.Result === "OK")
      .map((r) => r.InventoryID),
  );
  const todo = ids.filter((id) => !done.has(id)).slice(0, LIMIT);

  console.log(
    `Input: ${inputFile}\nUnique items: ${ids.length}  Already done: ${done.size}  To update now: ${todo.length}  Parallel: ${PARALLEL}`,
  );
  if (!todo.length) return;

  const started = Date.now();
  let cursor = 0;
  let finished = 0;
  let ok = 0;
  let failed = 0;

  const worker = async () => {
    while (cursor < todo.length) {
      const id = todo[cursor];
      cursor += 1;
      const price = randomPrice();
      const rec = { InventoryID: id, RecordId: byId.get(id), NewPrice: price, Time: new Date().toISOString() };
      try {
        const res = await updatePrice(byId.get(id), id, price);
        const saved = res?.DefaultPrice?.value;
        if (res?.InventoryID?.value?.trim() !== id) throw new Error(`Response InventoryID ${res?.InventoryID?.value} does not match`);
        if (Number(saved) !== price) throw new Error(`Saved price is ${saved}, expected ${price}`);
        rec.Result = "OK";
        ok += 1;
      } catch (err) {
        rec.Result = "FAILED";
        rec.Error = shortError(err);
        failed += 1;
      }
      appendResult(rec);
      finished += 1;
      if (finished % 50 === 0 || finished === todo.length || rec.Result !== "OK") {
        const elapsed = (Date.now() - started) / 1000;
        const rate = finished / elapsed;
        const etaMin = ((todo.length - finished) / rate / 60).toFixed(1);
        console.log(
          `${finished}/${todo.length}  ok=${ok} failed=${failed}  ${rate.toFixed(2)} items/s  ETA ${etaMin} min` +
            (rec.Result !== "OK" ? `  [${id}: ${rec.Error}]` : ""),
        );
      }
    }
  };

  // One login shared by all workers (parallel logins would hit the API login limit).
  await auth.getAccessToken();
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL, todo.length) }, worker));
  } finally {
    await auth.logout().catch(() => {});
  }
  const mins = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`\nDone in ${mins} min. OK: ${ok}  Failed: ${failed}\nResults: ${RESULT_CSV}`);
  if (failed) process.exitCode = 1;
};

main().catch((e) => {
  console.error("Fatal:", e.message);
  process.exitCode = 1;
});
