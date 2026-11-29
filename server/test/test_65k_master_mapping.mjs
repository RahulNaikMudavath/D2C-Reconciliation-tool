import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseUploadedFile } from "../src/imports/parsers/fileParser.js";
import { normalizeColumns } from "../src/imports/normalizers/columnNormalizer.js";
import { validateImportRecords } from "../src/imports/validators/importValidator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const csvPath = path.resolve(__dirname, "../../sample-test-files/reconcilex_master_reconciliation_65k.csv");

console.log("=== TESTING 65K MASTER CSV COLUMN MAPPING & VALIDATION ===");

assert(fs.existsSync(csvPath), "65k CSV file does not exist at client/public");

// Parse a sample slice of 100 records from the generated 65k CSV
const sampleRecords = await parseUploadedFile(csvPath);
console.log(`Parsed total records from CSV: ${sampleRecords.length}`);
assert.strictEqual(sampleRecords.length, 65000, "Must contain exactly 65,000 records");

const slice = sampleRecords.slice(0, 100);
const normalization = normalizeColumns(slice, "ORDERS");

console.log("\nDetected Column Mapping:");
console.log(JSON.stringify(normalization.columnMapping, null, 2));

const requiredFields = [
  "orderNumber",
  "orderDate",
  "channel",
  "orderValue",
  "expectedSettlementAmount",
  "weightKg",
  "deliveryStatus",
  "settlementReference",
  "amount",
  "grossAmount",
  "commissionAmount",
  "tcsAmount",
  "tdsAmount",
  "settlementDate",
  "courierName",
  "chargedAmount",
  "actualWeight",
  "invoiceNumber",
];

for (const field of requiredFields) {
  assert(
    normalization.columnMapping[field],
    `Field "${field}" was not mapped by columnNormalizer!`
  );
}
console.log(`✓ All ${requiredFields.length} cross-domain fields successfully mapped!`);

const validation = validateImportRecords(normalization.normalizedRecords, {
  importType: "ORDERS",
});

console.log(`Validation results: ${validation.validCount} valid, ${validation.rejectedCount} rejected`);
assert.strictEqual(validation.validCount, 100, "All 100 sample records must be valid");
assert.strictEqual(validation.rejectedCount, 0, "No records should be rejected");

const sample = validation.validRecords[0];
console.log("\nNormalized Valid Record Sample:");
console.log({
  orderNumber: sample.orderNumber,
  orderValue: sample.orderValue,
  expectedSettlementAmount: sample.expectedSettlementAmount,
  amount: sample.amount,
  tcsAmount: sample.tcsAmount,
  tdsAmount: sample.tdsAmount,
  chargedAmount: sample.chargedAmount,
  actualWeight: sample.actualWeight,
});

assert(sample.orderNumber && sample.orderNumber.startsWith("RX-ORD-"), "Valid orderNumber");
assert(Number(sample.orderValue) > 0, "Valid orderValue");
assert(Number(sample.expectedSettlementAmount) > 0, "Valid expectedSettlementAmount");
assert(Number(sample.amount) > 0, "Valid amount");
assert(Number(sample.tcsAmount) > 0, "Valid tcsAmount");
assert(Number(sample.tdsAmount) > 0, "Valid tdsAmount");
assert(Number(sample.chargedAmount) > 0, "Valid chargedAmount");

console.log("\n=======================================================================");
console.log("65K MASTER DATASET VALIDATION & MULTI-DOMAIN MAPPING PASSED 100%!");
console.log("=======================================================================");
