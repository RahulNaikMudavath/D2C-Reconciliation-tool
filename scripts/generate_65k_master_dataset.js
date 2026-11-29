import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const OUTPUT_PATHS = [
  path.resolve(__dirname, "../sample-test-files/reconcilex_master_reconciliation_65k.csv"),
  path.resolve(__dirname, "../client/public/reconcilex_master_reconciliation_65k.csv"),
];

const TOTAL_RECORDS = 65000;

console.log(`Generating comprehensive master dataset with ${TOTAL_RECORDS.toLocaleString()} records...`);

const CHANNELS = [
  { name: "Amazon", weight: 0.40, commissionRate: 0.12 },
  { name: "Flipkart", weight: 0.35, commissionRate: 0.11 },
  { name: "Shopify", weight: 0.15, commissionRate: 0.05 },
  { name: "D2C Website", weight: 0.10, commissionRate: 0.03 },
];

const COURIERS = [
  { name: "Blue Dart", baseRate: 85, weightSlab: 0.5 },
  { name: "Delhivery", baseRate: 70, weightSlab: 0.5 },
  { name: "Shadowfax", baseRate: 65, weightSlab: 0.5 },
  { name: "Ekart Logistics", baseRate: 68, weightSlab: 0.5 },
];

const CSV_HEADERS = [
  "Order ID",
  "Order Date",
  "Sales Channel",
  "Order Value",
  "Expected Net Settlement",
  "Order Weight (kg)",
  "Delivery Status",
  "Settlement ID",
  "Settlement Amount",
  "Gross Amount",
  "Marketplace Commission",
  "TCS Amount",
  "TDS Amount",
  "Settlement Date",
  "Courier Name",
  "Freight Charged Amount",
  "Billed Weight (kg)",
  "Freight Invoice No",
].join(",");

// Ensure destination directories exist
for (const p of OUTPUT_PATHS) {
  const dir = path.dirname(p);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const writeStreams = OUTPUT_PATHS.map((p) => fs.createWriteStream(p, { encoding: "utf8" }));

for (const stream of writeStreams) {
  stream.write(CSV_HEADERS + "\n");
}

let totalOrderValue = 0;
let totalExpectedSettlement = 0;
let totalReceivedSettlement = 0;
let totalTCS = 0;
let totalTDS = 0;
let totalFreightCharged = 0;
let shortPaidCount = 0;
let freightOverchargedCount = 0;

for (let i = 1; i <= TOTAL_RECORDS; i++) {
  const seq = String(i + 70000).padStart(6, "0");
  const orderId = `RX-ORD-${seq}`;

  // Channel selection
  const randChannel = Math.random();
  let channel = CHANNELS[0];
  let cum = 0;
  for (const ch of CHANNELS) {
    cum += ch.weight;
    if (randChannel <= cum) {
      channel = ch;
      break;
    }
  }

  // Courier selection
  const courier = COURIERS[i % COURIERS.length];

  // Order dates between 01-11-2026 and 28-11-2026
  const day = (i % 27) + 1;
  const orderDayStr = String(day).padStart(2, "0");
  const orderDate = `${orderDayStr}-11-2026`;

  // Settlement dates 3 to 5 days after order
  const settleDay = Math.min(29, day + 3 + (i % 3));
  const settleDayStr = String(settleDay).padStart(2, "0");
  const settlementDate = `${settleDayStr}-11-2026`;

  // Order value between 850 and 8500
  const orderValue = Math.round((850 + ((i * 137) % 7650)) * 100) / 100;
  const orderWeight = Math.round((0.350 + ((i * 31) % 2500) / 1000) * 1000) / 1000;

  // Expected settlement: Order Value - (Commission + Estimated Fees)
  const commission = Math.round(orderValue * channel.commissionRate * 100) / 100;
  const expectedSettlement = Math.round((orderValue - commission - 35) * 100) / 100;

  // Statutory taxes: exactly 1% TCS and 1% TDS
  const tcsAmount = Math.max(1, Math.round(orderValue * 0.01 * 100) / 100);
  const tdsAmount = Math.max(1, Math.round(orderValue * 0.01 * 100) / 100);

  // Settlement remittance: ~8% realistic short payments to trigger recovery claims
  let settlementAmount = expectedSettlement;
  const isShortPaid = i % 13 === 0; // ~7.7% of rows
  if (isShortPaid) {
    const shortDiff = Math.round((120 + ((i * 19) % 450)) * 100) / 100;
    settlementAmount = Math.max(10, Math.round((expectedSettlement - shortDiff) * 100) / 100);
    shortPaidCount++;
  }

  // Freight charges: ~6% freight overcharges to trigger courier audit recovery
  const standardFreight = Math.round((courier.baseRate + Math.max(0, orderWeight - 0.5) * 45) * 100) / 100;
  let chargedFreight = standardFreight;
  const isFreightOvercharged = i % 17 === 0; // ~5.9% of rows
  if (isFreightOvercharged) {
    const overcharge = Math.round((45 + ((i * 23) % 95)) * 100) / 100;
    chargedFreight = Math.round((standardFreight + overcharge) * 100) / 100;
    freightOverchargedCount++;
  }

  const billedWeight = isFreightOvercharged ? Math.round((orderWeight + 0.450) * 1000) / 1000 : orderWeight;

  const settlementId = `UTR-2026-N${seq}`;
  const freightInvoiceNo = `FINV-2026-${seq}`;

  totalOrderValue += orderValue;
  totalExpectedSettlement += expectedSettlement;
  totalReceivedSettlement += settlementAmount;
  totalTCS += tcsAmount;
  totalTDS += tdsAmount;
  totalFreightCharged += chargedFreight;

  const row = [
    orderId,
    orderDate,
    channel.name,
    orderValue.toFixed(2),
    expectedSettlement.toFixed(2),
    orderWeight.toFixed(3),
    "Delivered",
    settlementId,
    settlementAmount.toFixed(2),
    orderValue.toFixed(2),
    commission.toFixed(2),
    tcsAmount.toFixed(2),
    tdsAmount.toFixed(2),
    settlementDate,
    courier.name,
    chargedFreight.toFixed(2),
    billedWeight.toFixed(3),
    freightInvoiceNo,
  ].join(",");

  for (const stream of writeStreams) {
    stream.write(row + "\n");
  }
}

for (const stream of writeStreams) {
  stream.end();
}

console.log("\n========================================================");
console.log(`GENERATION COMPLETE: ${TOTAL_RECORDS.toLocaleString()} records generated!`);
console.log("========================================================");
console.log(`Total Order Value:            ₹${(totalOrderValue / 10000000).toFixed(2)} Cr (₹${totalOrderValue.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Expected Net Settlement:      ₹${(totalExpectedSettlement / 10000000).toFixed(2)} Cr (₹${totalExpectedSettlement.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Actual Amount Remitted:       ₹${(totalReceivedSettlement / 10000000).toFixed(2)} Cr (₹${totalReceivedSettlement.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Total TCS Collected:          ₹${(totalTCS / 100000).toFixed(2)} Lakhs (₹${totalTCS.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Total TDS Deducted:           ₹${(totalTDS / 100000).toFixed(2)} Lakhs (₹${totalTDS.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Total Freight Charged:        ₹${(totalFreightCharged / 100000).toFixed(2)} Lakhs (₹${totalFreightCharged.toLocaleString("en-IN", { maximumFractionDigits: 2 })})`);
console.log(`Simulated Short-Paid Claims:  ${shortPaidCount.toLocaleString()} orders`);
console.log(`Simulated Freight Overcharge: ${freightOverchargedCount.toLocaleString()} shipments`);
console.log("Files written to:");
for (const p of OUTPUT_PATHS) {
  console.log(` -> ${p}`);
}
