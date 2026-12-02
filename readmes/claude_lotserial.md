## What "tagging" means here

It means an item is tracked by lot or serial number, so stock isn't just a quantity but quantity per lot or per serial.

|                    | Acumatica                                                                                                                    | Business Central                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Where it's set     | **Lot/Serial Class** (IN207000), linked to the stock item's `LotSerialClass` field                                           | **Item Tracking Code** (page 6502), linked to the item's `Item Tracking Code` field         |
| Options            | Tracking: None / Lot / Serial; assignment _When Received_ or _When Used_; auto or manual numbering; optional expiration date | Lot specific / SN specific; inbound/outbound tracking; optional expiration date             |
| Effect on receipts | Each receipt line needs a lot or serial number                                                                               | Each receipt line needs item tracking lines (lot or serial numbers) before it can be posted |

Right now every item you imported is untracked: `field_mapping_setup.js` sets `LotSerialClass: "NOTTRACKED"` for all of them. The BC items have no Item Tracking Code either.

In your industry the lot number is usually the **heat number**. Your Picking List layout already has a **Heat#** column, which currently prints "Not Received".

## Case 7 test scenarios to cover

Decide which of these you need before building anything:

| #   | Scenario                                                                   | What the document shows                                |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------ |
| 7a  | Item lot-tracked in both systems, same lot numbers                         | Item, qty, lot / heat number                           |
| 7b  | Tracked in Acumatica only, untracked in BC (or the reverse)                | Item, qty, lot number (one system can't match on it)   |
| 7c  | Lot on the document exists in one system but not the other                 | Item, qty, lot number                                  |
| 7d  | Document qty larger than the qty in that lot, though total stock is enough | Item, qty, lot number                                  |
| 7e  | Serial-tracked items                                                       | Item, qty (small, e.g. 1–5), serial numbers            |
| 7f  | No lot on the document for a lot-tracked item                              | Item, qty only (the reader must pick a lot or flag it) |

## Steps

### 1. Check what's already set up (read only)

- **Acumatica:** list the Lot/Serial Classes in Lot/Serial Classes (IN207000), and see whether the `LotSerialClass` entity is exposed on your endpoint.
- **BC:** list the Item Tracking Codes (page 6502). The standard API v2.0 `items` entity does **not** expose the tracking code, so expect to need your own API, as you already did with `bc-extension`.

### 2. Use new, dedicated items

I recommend creating new test items rather than converting existing ones.

- Every item you've imported now has stock and transactions.
- **Acumatica** generally won't let you change the lot/serial class of an item that has stock or transactions.
- **BC** won't let you change the Item Tracking Code once an item has ledger entries.

So create, for example, 20–50 new items in both systems with the same Invex key. Your importer can do it with a separate input CSV and `LotSerialClass` set to the tracked class. Picking untouched items is the other option, but almost none are left.

### 3. Acumatica setup

1. Create the classes, e.g. `LOTRCV` (Lot, assigned When Received, manual numbers) and `SERRCV` (Serial, When Received).
2. Create or import the test items with `LotSerialClass` set to one of these.
3. Receive stock with lot numbers. On an `InventoryReceipt`, each detail line carries `LotSerialNbr` (and `ExpirationDate` if tracked). For several lots on one line, use the line's allocations. In `scenario_stock.js` this is a small change: add `LotSerialNbr` to each detail line.
4. To read stock per lot, the standard endpoint has no simple per-lot query. You'll likely need a Generic Inquiry over lot/serial status, exposed on the endpoint.

### 4. Business Central setup

1. Create the Item Tracking Codes, e.g. `LOTALL` (lot specific, inbound and outbound) and `SNALL` (SN specific).
2. Set `Item Tracking Code` on the test items. The standard API can't do this, so either use the Item Card page as a web service or add a field to `bc-extension`.
3. Extend `bc-extension` so receipts can carry tracking:
   - Add `lotNo` / `serialNo` to `InventoryReceiptLineAPI.Page.al`.
   - Before posting, create the item tracking (reservation entry) records for each line. Without them, posting fails with "Lot No. required".
4. To read stock per lot, expose item ledger entries with `Lot No.` / `Serial No.` and remaining quantity through a custom API page. Check whether the standard `itemLedgerEntries` gives you these fields in your version.

### 5. Test data per scenario

- **7a:** the same lot numbers (e.g. `HT-24A117`) received in both systems.
- **7b:** the item tracked in Acumatica, and a twin item left untracked in BC (or the reverse).
- **7c:** receive lot `HT-…` in one system only.
- **7d:** split stock over 2–3 lots; the document asks for more than one lot holds.
- **7e:** serial numbers with small quantities, since each serial is one unit.

### 6. Generator and answer keys

1. Add a `tracking` option per document. The generator prints lot / heat numbers (Picking List Heat#, or a "Heat/Lot:" line under each item in the other layouts) and serials for 7e.
2. In each answer key, per line, record:
   - the Acumatica lot/serial class and the BC tracking code
   - the lots or serials on the document
   - qty per lot in each system
   - the expected result (match, or a problem such as "lot not in BC" or "lot qty short")
3. Keep the existing rules: no repeated items, two-space Descriptions if you want condition 1, and no `frm_desc15` / `grd_desc15` / `prm_shrt_size_desc`.

### 7. Verify and report

1. Extend `scenario_stock.js verify` to read the class or tracking code and per-lot stock in both systems.
2. Add a "Lot/Serial Match" mode to the match report. It would show the lot on the document, then each system's tracking setting, lot qty and receipt for that lot, with tags such as _Lot in both_, _Lot missing in BC_ or _Lot short_.

## Things to decide first

- **Which scenarios:** 7a–7f, or a subset.
- **New items:** whether you're happy to create new items in both systems, which I recommend.
- **BC Production:** BC changes go to your Production environment. Tracking codes and an extended `bc-extension` would live there too, so a sandbox may be safer.
- **Serial vs lot:** serials only make sense with small quantities, so keep lots for the usual 100–300 orders.
- **Acumatica release:** check whether your release lets you change an item's lot/serial class. If it does, converting a few untransacted items is an option. Otherwise new items are the only way.
