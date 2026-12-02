// Single-file sample: create one Acumatica Stock Item through the contract-based REST API.
//
//   node createStockItemSample.js             -> builds the payload and creates the item
//   node createStockItemSample.js --dry-run   -> only prints the payload, nothing is sent
//
// Needs in .env: ACUMATICA_BASE_URL, ACUMATICA_CLIENT_ID, ACUMATICA_CLIENT_SECRET,
//                ACUMATICA_USERNAME, ACUMATICA_PASSWORD
// Optional:      ACUMATICA_ENDPOINT (Default), ACUMATICA_ENDPOINT_VERSION (24.200.001)

require("dotenv").config();
const axios = require("axios");

// ---------- 1. Settings ----------

const BASE_URL = String(process.env.ACUMATICA_BASE_URL || "")
  .trim()
  .replace(/\/+$/, "");
const ENDPOINT = process.env.ACUMATICA_ENDPOINT || "Default";
const ENDPOINT_VERSION = process.env.ACUMATICA_ENDPOINT_VERSION || "24.200.001";
const ENTITY_URL = `${BASE_URL}/entity/${ENDPOINT}/${ENDPOINT_VERSION}/StockItem`;

// CSV column -> Acumatica field. Several columns map to Description and are joined in this order.
const FIELD_MAPPING = {
  prm_frm: "Description",
  grd_grd: "Description",
  prm_size: "Description",
  prm_fnsh: "Description",
  frm_desc25: "Description",
  grd_desc25: "Description",
  prm_size_desc: "Description",
};
const FIELD_MAPPING_DELIMITER = ""; // "" -> parts joined with no separator

// Values applied to every item.
const FIXED_VALUES = {
  ItemStatus: "Active",
  ItemClass: "ALLOTHER",
  ItemType: "Finished Good",
  LotSerialClass: "NOTTRACKED",
  PostingClass: "CON",
  BaseUOM: "EA",
  SalesUOM: "EA",
  PurchaseUOM: "EA",
  TaxCategory: "TAXABLE",
};

// InventoryID = <prm_frm><running number>, e.g. 10D222 + 1000 -> 10D2221000
const INVENTORY_ID_PREFIX_FIELD = "prm_frm";
const INVENTORY_ID_START_NUMBER = 1000;
const INVENTORY_ID_MAX_LENGTH = 10;

// ---------- 2. Sample input row (same as CSV line 2 of inputs/test.csv) ----------

const sampleRecord = {
  prm_frm: "10D222 ",
  frm_desc15: "10D 45         ",
  frm_desc25: "10D 45                   ",
  grd_grd: "316     ",
  grd_desc15: "SA312-TP316/L S",
  grd_desc25: "SA312-TP316/L SMLS       ",
  prm_size: "1540           ",
  prm_fnsh: "COM     ",
  prm_size_desc: '1-1/2" S/40              ',
  prm_shrt_size_desc: '1-1/2" S/40     ',
};

// ---------- 3. Auth (OAuth2 password grant) ----------

let accessToken = null;

const getAccessToken = async () => {
  if (accessToken) return accessToken;
  const params = new URLSearchParams({
    grant_type: "password",
    client_id: process.env.ACUMATICA_CLIENT_ID || "",
    client_secret: process.env.ACUMATICA_CLIENT_SECRET || "",
    username: process.env.ACUMATICA_USERNAME || "",
    password: process.env.ACUMATICA_PASSWORD || "",
    scope: "api offline_access",
  });
  const res = await axios.post(
    `${BASE_URL}/identity/connect/token`,
    params.toString(),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 15000,
      validateStatus: () => true,
    },
  );
  if (res.status !== 200 || !res.data?.access_token) {
    throw new Error(
      `Token request failed (HTTP ${res.status}): ${res.data?.error_description || res.data?.error || ""}`,
    );
  }
  accessToken = res.data.access_token;
  return accessToken;
};

const acumaticaRequest = async ({ method = "GET", params, data }) => {
  const res = await axios({
    method,
    url: ENTITY_URL,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${await getAccessToken()}`,
    },
    params,
    data,
    timeout: 60000,
    validateStatus: () => true,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = new Error(
      `Acumatica returned HTTP ${res.status}: ${res.data?.exceptionMessage || res.data?.message || ""}`,
    );
    err.status = res.status;
    err.data = res.data; // HTTP 422 -> field-level errors, e.g. data.ItemClass.error
    throw err;
  }
  return res.data;
};

const logout = async () => {
  if (!accessToken) return;
  await axios.post(`${BASE_URL}/entity/auth/logout`, null, {
    headers: { Authorization: `Bearer ${accessToken}` },
    validateStatus: () => true,
  });
  accessToken = null;
};

// ---------- 4. Description + payload building ----------

// Trim each mapped column (ends only), skip empty ones, join in mapping order.
const buildFieldValues = (record) => {
  const grouped = {};
  Object.entries(FIELD_MAPPING).forEach(([csvCol, acuField]) => {
    const value = String(record[csvCol] ?? "").trim();
    if (!grouped[acuField]) grouped[acuField] = [];
    if (value) grouped[acuField].push(value);
  });
  const values = { ...FIXED_VALUES };
  Object.entries(grouped).forEach(([acuField, parts]) => {
    if (parts.length) values[acuField] = parts.join(FIELD_MAPPING_DELIMITER);
  });
  return values;
};

// Contract-based REST format: every field is { "value": ... }
const toPayload = (values) => {
  const body = {};
  Object.entries(values).forEach(([field, value]) => {
    if (value !== undefined && value !== null && value !== "")
      body[field] = { value };
  });
  return body;
};

// ---------- 5. Duplicate check + next InventoryID ----------

// Reads all existing items (InventoryID + Description), 1000 per page.
const fetchExistingItems = async () => {
  const all = [];
  for (let skip = 0; ; skip += 1000) {
    const page = await acumaticaRequest({
      params: { $select: "InventoryID,Description", $top: 1000, $skip: skip },
    });
    all.push(...page);
    if (page.length < 1000) break;
  }
  return all.map((i) => ({
    inventoryId: String(i.InventoryID?.value || "").trim(),
    description: String(i.Description?.value || "").trim(),
  }));
};

// Highest existing <prefix><number> + 1, never below INVENTORY_ID_START_NUMBER.
const nextInventoryId = (prefix, existing) => {
  let max = INVENTORY_ID_START_NUMBER - 1;
  existing.forEach(({ inventoryId }) => {
    const id = inventoryId.toLowerCase();
    if (!id.startsWith(prefix.toLowerCase())) return;
    const rest = id.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, Number(rest));
  });
  return `${prefix}${max + 1}`;
};

// ---------- 6. Main ----------

const main = async () => {
  const dryRun = process.argv.includes("--dry-run");
  const values = buildFieldValues(sampleRecord);
  if (!values.Description)
    throw new Error("Description is empty after mapping");

  const prefix = String(sampleRecord[INVENTORY_ID_PREFIX_FIELD] || "").trim();
  if (!prefix)
    throw new Error(
      `${INVENTORY_ID_PREFIX_FIELD} is empty, cannot build InventoryID`,
    );

  if (dryRun) {
    const payload = toPayload({
      InventoryID: `${prefix}${INVENTORY_ID_START_NUMBER}`,
      ...values,
    });
    console.log(
      "Dry run (InventoryID shown with the start number; nothing sent):",
    );
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const existing = await fetchExistingItems();

  const dup = existing.find(
    (e) => e.description.toLowerCase() === values.Description.toLowerCase(),
  );
  if (dup)
    throw new Error(
      `Already exists in Acumatica as InventoryID ${dup.inventoryId}`,
    );

  const inventoryId = nextInventoryId(prefix, existing);
  if (inventoryId.length > INVENTORY_ID_MAX_LENGTH) {
    throw new Error(
      `InventoryID ${inventoryId} is longer than ${INVENTORY_ID_MAX_LENGTH} characters`,
    );
  }

  const payload = toPayload({ InventoryID: inventoryId, ...values });
  console.log("PUT", ENTITY_URL);
  console.log(JSON.stringify(payload, null, 2));

  const created = await acumaticaRequest({ method: "PUT", data: payload });
  console.log(
    `CREATED InventoryID=${created.InventoryID?.value} id=${created.id} Description="${created.Description?.value}"`,
  );
};

main()
  .catch((err) => {
    console.error("Failed:", err.message);
    if (err.data) console.error(JSON.stringify(err.data, null, 2));
    process.exitCode = 1;
  })
  .finally(logout);
