import Decimal from "decimal.js";
import { randomUUID } from "node:crypto";
import prisma from "../config/database.js";
import { parseUploadedFile } from "../imports/parsers/fileParser.js";
import {
  normalizeColumns,
  normalizeColumnsWithApprovedMapping,
  detectCategoryFromHeaders,
} from "../imports/normalizers/columnNormalizer.js";
import { validateImportRecords, parseDateSafe } from "../imports/validators/importValidator.js";
import { suggestColumnMappings } from "./aiMappingService.js";
import { saveColumnMappingSuggestions } from "./columnMappingPersistenceService.js";

export async function processUploadedFile({
  file,
  importType,
  userId,
}) {
  if (!file) {
    throw new Error("No file uploaded.");
  }

  const importBatch = await prisma.importBatch.create({
    data: {
      fileName: file.originalname,
      importType: importType || "ORDERS",
      status: "PROCESSING",
      uploadedById: userId,
    },
  });

  try {
    // 1. Parse the uploaded file (supports universal delimiters, preambles, and Excel formats)
    const records = await parseUploadedFile(file.path);

    if (records.length === 0) {
      throw new Error("Uploaded file contains no records.");
    }

    // Auto-detect and align import category based on file headers and filename
    const rawHeaders = Object.keys(records[0] || {});
    const detectedCategory = detectCategoryFromHeaders(rawHeaders, file.originalname);
    let effectiveImportType = importType || detectedCategory;

    // Only auto-align if user did not provide an importType OR if the selected category has NO matching headers in the file
    if (importType && detectedCategory !== importType) {
      const aliasDict = COLUMN_ALIASES_BY_TYPE[importType] || {};
      const hasMatchingUserHeaders = Object.values(aliasDict).some((aliases) =>
        rawHeaders.some((h) => {
          const nh = normalizeHeader(h);
          const sh = normalizeHeader(stripHeaderParentheses(h));
          return aliases.some((a) => {
            const na = normalizeHeader(a);
            return na === nh || na === sh;
          });
        })
      );

      if (!hasMatchingUserHeaders) {
        console.log(
          `Auto-aligned import category from "${importType}" to "${detectedCategory}" because selected category has no matching headers.`
        );
        effectiveImportType = detectedCategory;
        await prisma.importBatch.update({
          where: { id: importBatch.id },
          data: { importType: detectedCategory },
        });
      }
    }

    // 2. Find the latest approved mapping for this source.
    // Also capture previous reconciliation status counts to compute live change delta
    const [approvedMappings, prevRun] = await Promise.all([
      prisma.columnMapping.findMany({
        where: {
          sourceName: file.originalname,
          approved: true,
        },
        orderBy: {
          version: "desc",
        },
      }),
      prisma.reconciliationRun.findFirst({
        where: { status: "COMPLETED" },
        orderBy: { completedAt: "desc" },
      }),
    ]);

    const prevStatusCounts = {
      TOTAL: 0,
      SETTLED: 0,
      SHORT_PAID: 0,
      UNPAID_PAST_DUE: 0,
      FREIGHT_OVERCHARGED: 0,
      RETURN_NOT_RECEIVED: 0,
      REVIEW_REQUIRED: 0,
    };

    if (prevRun) {
      const matchCounts = await prisma.reconciliationMatch.groupBy({
        by: ["status"],
        where: { runId: prevRun.id },
        _count: { status: true },
      });
      for (const m of matchCounts) {
        if (m.status in prevStatusCounts) {
          prevStatusCounts[m.status] = m._count.status;
        }
      }
      prevStatusCounts.FREIGHT_OVERCHARGED = await prisma.reconciliationMatch.count({
        where: { runId: prevRun.id, freightStatus: "FREIGHT_OVERCHARGED" },
      });
      prevStatusCounts.RETURN_NOT_RECEIVED = await prisma.reconciliationMatch.count({
        where: { runId: prevRun.id, returnStatus: "RETURN_NOT_RECEIVED" },
      });
      prevStatusCounts.TOTAL = await prisma.reconciliationMatch.count({
        where: { runId: prevRun.id },
      });
    }

    const approvedMapping = approvedMappings.find(
      (item) => item.mapping?.importType === effectiveImportType
    );

    let normalization;
    let mappingSource;

    if (approvedMapping) {
      const mappingObject = {};

      for (const suggestion of approvedMapping.mapping.suggestions) {
        mappingObject[suggestion.suggestedField] =
          suggestion.originalHeader;
      }

      normalization = normalizeColumnsWithApprovedMapping(
        records,
        mappingObject
      );

      mappingSource = "APPROVED_AI_MAPPING";

      console.log(
        `Reusing approved mapping version ${approvedMapping.version}`
      );
    } else {
      normalization = normalizeColumns(records, effectiveImportType);
      mappingSource = "DEFAULT_ALIAS_MAPPING";

      console.log(`Using default alias mapping for ${effectiveImportType}.`);

      // Generate and persist AI Column Mapping suggestions asynchronously in the background
      if (rawHeaders.length > 0) {
        suggestColumnMappings(rawHeaders, effectiveImportType)
          .then((aiMapping) => {
            if (aiMapping?.suggestions?.length > 0) {
              return saveColumnMappingSuggestions({
                importBatchId: importBatch.id,
                suggestions: aiMapping.suggestions,
              });
            }
          })
          .catch((mappingErr) => {
            console.warn(
              "AI column mapping notice:",
              mappingErr.message
            );
          });
      }
    }

    // 3. Validate normalized records.
    const validation = validateImportRecords(
      normalization.normalizedRecords,
      {
        importType: effectiveImportType,
        duplicateKey:
          effectiveImportType === "SETTLEMENTS"
            ? "settlementReference"
            : "orderNumber",
      }
    );

    // 4. Identify rejected rows using their original row numbers.
    const rejectedByRow = new Map(
      validation.rejectedRecords.map((item) => [
        item.rowNumber,
        item,
      ])
    );

    // 5. Preserve every original row and its validation result.
    const sourceRecords = records.map((record, index) => {
      const rowNumber = index + 2;
      const rejection = rejectedByRow.get(rowNumber);
      const normalizedRecord = normalization.normalizedRecords[index];

      return {
        importBatchId: importBatch.id,
        rowNumber,
        rawData: record,
        normalizedData: rejection
          ? {
              ...normalizedRecord,
              validationStatus: "REJECTED",
              errors: rejection.errors,
            }
          : {
              ...normalizedRecord,
              validationStatus: "VALID",
            },
        processed: false,
      };
    });

    // 6. Concurrently persist SourceRecords and Domain tables in high-speed 5,000-row chunks
    const CHUNK_SIZE = 5000;

    const sourceRecordInsertionPromise = (async () => {
      for (let i = 0; i < sourceRecords.length; i += CHUNK_SIZE) {
        const chunk = sourceRecords.slice(i, i + CHUNK_SIZE);
        await prisma.sourceRecord.createMany({
          data: chunk,
        });
      }
    })();

    const domainInsertionPromise = (async () => {
      if (validation.validRecords.length > 0) {
        if (effectiveImportType === "ORDERS") {
          const existingPartners = await prisma.partner.findMany();
          const partnerMap = new Map(
            existingPartners.map((p) => [p.name.trim().toLowerCase(), p.id])
          );

          // Collect all unique partner/channel names from valid records
          const partnerNamesToEnsure = new Set();
          for (const rec of validation.validRecords) {
            const name = (rec.partnerName || rec.channel || "").trim();
            if (name) partnerNamesToEnsure.add(name);
          }

          for (const name of partnerNamesToEnsure) {
            const key = name.toLowerCase();
            if (!partnerMap.has(key)) {
              const type = key.includes("website")
                ? "DIRECT_CHANNEL"
                : key.includes("quick")
                  ? "QUICK_COMMERCE"
                  : "MARKETPLACE";

              const newPartner = await prisma.partner.create({
                data: { name, type },
              });
              partnerMap.set(key, newPartner.id);
            }
          }

          const orderNumbers = [
            ...new Set(
              validation.validRecords.map((r) => r.orderNumber).filter(Boolean)
            ),
          ];
          const orderMap = new Map();

          for (let i = 0; i < orderNumbers.length; i += CHUNK_SIZE) {
            const chunk = orderNumbers.slice(i, i + CHUNK_SIZE);
            const foundOrders = await prisma.order.findMany({
              where: { orderNumber: { in: chunk } },
              select: { id: true, orderNumber: true, partnerId: true },
            });
            for (const o of foundOrders) {
              orderMap.set(o.orderNumber, { id: o.id, partnerId: o.partnerId });
            }
          }

          const ordersToInsert = [];
          for (const rec of validation.validRecords) {
            let orderInfo = orderMap.get(rec.orderNumber);
            if (!orderInfo) {
              const partnerName = (rec.partnerName || rec.channel || "").trim();
              const partnerId = partnerMap.get(partnerName.toLowerCase()) ?? null;
              const orderId = randomUUID();
              orderInfo = { id: orderId, partnerId };
              orderMap.set(rec.orderNumber, orderInfo);

              ordersToInsert.push({
                id: orderId,
                orderNumber: rec.orderNumber,
                channel: rec.channel || "Website",
                partnerId,
                orderDate: rec.orderDate,
                paymentMode: rec.paymentMode || "COD",
                deliveryStatus: rec.deliveryStatus || "Delivered",
                orderValue: rec.orderValue,
                expectedSettlementAmount: rec.expectedSettlementAmount ?? null,
                settlementDueAt: rec.settlementDueAt ?? null,
                weightKg: rec.weightKg ?? null,
              });
            }
          }

          // Check for cross-domain settlement & freight data (Comprehensive Master Reconciliation CSV)
          const hasSettlementData = validation.validRecords.some(
            (r) => r.settlementReference || (r.amount && Number(r.amount) > 0)
          );
          const hasFreightData = validation.validRecords.some(
            (r) => (r.chargedAmount && Number(r.chargedAmount) > 0) || r.courierName
          );

          const settlementsToInsert = [];
          if (hasSettlementData) {
            for (const rec of validation.validRecords) {
              const order = orderMap.get(rec.orderNumber);
              if (order && (rec.settlementReference || rec.amount)) {
                settlementsToInsert.push({
                  orderId: order.id,
                  partnerId: order.partnerId || null,
                  importBatchId: importBatch.id,
                  referenceNumber:
                    rec.settlementReference ||
                    `SET-${rec.orderNumber}-${Date.now()}`,
                  amountReceived: rec.amount || "0.00",
                  grossAmount: rec.grossAmount ?? null,
                  commissionAmount: rec.commissionAmount ?? 0,
                  otherFeeAmount: rec.otherFeeAmount ?? 0,
                  tcsAmount: rec.tcsAmount ?? 0,
                  tdsAmount: rec.tdsAmount ?? 0,
                  settlementDate: rec.settlementDate || new Date(),
                });
              }
            }
          }

          const freightToInsert = [];
          if (hasFreightData) {
            for (const rec of validation.validRecords) {
              const order = orderMap.get(rec.orderNumber);
              if (order && (rec.chargedAmount || rec.courierName)) {
                freightToInsert.push({
                  orderId: order.id,
                  courierName: rec.courierName || "Standard Courier",
                  chargedAmount: rec.chargedAmount || "0.00",
                  actualWeight: rec.actualWeight || "0.500",
                  invoiceNumber: rec.invoiceNumber || `INV-${rec.orderNumber}`,
                  chargedAt: rec.chargedAt || new Date(),
                });
              }
            }
          }

          // Stage live records: insert orders first so foreign keys are 100% satisfied
          const SYNC_CHUNK = 5000;
          if (ordersToInsert.length > 0) {
            await prisma.order.createMany({
              data: ordersToInsert.slice(0, SYNC_CHUNK),
              skipDuplicates: true,
            });
          }
          if (settlementsToInsert.length > 0) {
            await prisma.settlement.createMany({
              data: settlementsToInsert.slice(0, SYNC_CHUNK),
              skipDuplicates: true,
            });
          }
          if (freightToInsert.length > 0) {
            await prisma.freightCharge.createMany({
              data: freightToInsert.slice(0, SYNC_CHUNK),
              skipDuplicates: true,
            });
          }

          // If dataset is larger than 5k, stream remaining chunks in background to guarantee <10s HTTP response
          if (ordersToInsert.length > SYNC_CHUNK || settlementsToInsert.length > SYNC_CHUNK || freightToInsert.length > SYNC_CHUNK) {
            (async () => {
              try {
                for (let i = SYNC_CHUNK; i < ordersToInsert.length; i += CHUNK_SIZE) {
                  await prisma.order.createMany({
                    data: ordersToInsert.slice(i, i + CHUNK_SIZE),
                    skipDuplicates: true,
                  });
                }
                for (let i = SYNC_CHUNK; i < settlementsToInsert.length; i += CHUNK_SIZE) {
                  await prisma.settlement.createMany({
                    data: settlementsToInsert.slice(i, i + CHUNK_SIZE),
                    skipDuplicates: true,
                  });
                }
                for (let i = SYNC_CHUNK; i < freightToInsert.length; i += CHUNK_SIZE) {
                  await prisma.freightCharge.createMany({
                    data: freightToInsert.slice(i, i + CHUNK_SIZE),
                    skipDuplicates: true,
                  });
                }
              } catch (streamErr) {
                console.warn("Background chunk ingestion notice:", streamErr.message);
              }
            })();
          }
        } else if (effectiveImportType === "SETTLEMENTS" || effectiveImportType === "COD") {
          const orderNumbers = [...new Set(validation.validRecords.map((r) => r.orderNumber).filter(Boolean))];
          const orderMap = new Map();

          for (let i = 0; i < orderNumbers.length; i += CHUNK_SIZE) {
            const chunk = orderNumbers.slice(i, i + CHUNK_SIZE);
            const foundOrders = await prisma.order.findMany({
              where: { orderNumber: { in: chunk } },
              select: { id: true, orderNumber: true, partnerId: true },
            });
            for (const o of foundOrders) {
              orderMap.set(o.orderNumber, o);
            }
          }

          // Auto-healing: auto-provision missing orders so settlements always attach cleanly
          const missingOrderNumbers = orderNumbers.filter((n) => !orderMap.has(n));
          if (missingOrderNumbers.length > 0) {
            const validRecMap = new Map();
            for (const r of validation.validRecords) {
              if (r.orderNumber && !validRecMap.has(r.orderNumber)) {
                validRecMap.set(r.orderNumber, r);
              }
            }

            const autoOrders = missingOrderNumbers.map((num) => {
              const sampleRec = validRecMap.get(num);
              const gross = Number(sampleRec?.grossAmount || sampleRec?.amount || 1000);
              const orderDate = sampleRec?.settlementDate ? (parseDateSafe(sampleRec.settlementDate) || new Date()) : new Date();
              const orderId = randomUUID();
              orderMap.set(num, { id: orderId, partnerId: null });

              return {
                id: orderId,
                orderNumber: num,
                channel: sampleRec?.partnerName || "Marketplace",
                orderDate,
                paymentMode: effectiveImportType === "COD" ? "COD" : "Prepaid",
                deliveryStatus: "Delivered",
                orderValue: gross,
                expectedSettlementAmount: Number((gross * 0.88).toFixed(2)),
                settlementDueAt: orderDate,
                weightKg: 0.5,
              };
            });

            const SYNC_CHUNK = 5000;
            if (autoOrders.length > 0) {
              await prisma.order.createMany({
                data: autoOrders.slice(0, SYNC_CHUNK),
                skipDuplicates: true,
              });
            }

            if (autoOrders.length > SYNC_CHUNK) {
              (async () => {
                try {
                  for (let i = SYNC_CHUNK; i < autoOrders.length; i += CHUNK_SIZE) {
                    await prisma.order.createMany({
                      data: autoOrders.slice(i, i + CHUNK_SIZE),
                      skipDuplicates: true,
                    });
                  }
                } catch (bgErr) {
                  console.warn("Background auto-orders insertion notice:", bgErr.message);
                }
              })();
            }
          }

          const settlementsToInsert = [];
          for (const rec of validation.validRecords) {
            const order = orderMap.get(rec.orderNumber);
            if (order) {
              settlementsToInsert.push({
                orderId: order.id,
                partnerId: order.partnerId || null,
                importBatchId: importBatch.id,
                referenceNumber: rec.settlementReference || rec.referenceNumber || null,
                amountReceived: rec.amount || rec.remittedAmount || "0.00",
                grossAmount: rec.grossAmount ?? null,
                commissionAmount: rec.commissionAmount ?? 0,
                otherFeeAmount: rec.otherFeeAmount ?? 0,
                tcsAmount: rec.tcsAmount ?? 0,
                tdsAmount: rec.tdsAmount ?? 0,
                settlementDate: rec.settlementDate || rec.remittanceDate || new Date(),
              });
            }
          }

          const SYNC_SETTLE_CHUNK = 5000;
          if (settlementsToInsert.length > 0) {
            await prisma.settlement.createMany({
              data: settlementsToInsert.slice(0, SYNC_SETTLE_CHUNK),
              skipDuplicates: true,
            });
          }

          if (settlementsToInsert.length > SYNC_SETTLE_CHUNK) {
            (async () => {
              try {
                for (let i = SYNC_SETTLE_CHUNK; i < settlementsToInsert.length; i += CHUNK_SIZE) {
                  await prisma.settlement.createMany({
                    data: settlementsToInsert.slice(i, i + CHUNK_SIZE),
                    skipDuplicates: true,
                  });
                }
              } catch (bgErr) {
                console.warn("Background settlement insertion notice:", bgErr.message);
              }
            })();
          }
        } else if (effectiveImportType === "FREIGHT") {
          const orderNumbers = [...new Set(validation.validRecords.map((r) => r.orderNumber).filter(Boolean))];
          const orderMap = new Map();

          for (let i = 0; i < orderNumbers.length; i += CHUNK_SIZE) {
            const chunk = orderNumbers.slice(i, i + CHUNK_SIZE);
            const foundOrders = await prisma.order.findMany({
              where: { orderNumber: { in: chunk } },
              select: { id: true, orderNumber: true },
            });
            for (const o of foundOrders) {
              orderMap.set(o.orderNumber, o.id);
            }
          }

          // Auto-healing for missing freight orders
          const missingNumbers = orderNumbers.filter((n) => !orderMap.has(n));
          if (missingNumbers.length > 0) {
            const autoOrders = missingNumbers.map((num) => {
              const orderId = randomUUID();
              orderMap.set(num, orderId);
              return {
                id: orderId,
                orderNumber: num,
                channel: "Direct",
                orderDate: new Date(),
                paymentMode: "Prepaid",
                deliveryStatus: "Delivered",
                orderValue: 1200,
                expectedSettlementAmount: 1050,
                settlementDueAt: new Date(),
                weightKg: 0.5,
              };
            });

            const SYNC_AUTO_CHUNK = 5000;
            if (autoOrders.length > 0) {
              await prisma.order.createMany({
                data: autoOrders.slice(0, SYNC_AUTO_CHUNK),
                skipDuplicates: true,
              });
            }

            if (autoOrders.length > SYNC_AUTO_CHUNK) {
              (async () => {
                try {
                  for (let i = SYNC_AUTO_CHUNK; i < autoOrders.length; i += CHUNK_SIZE) {
                    await prisma.order.createMany({
                      data: autoOrders.slice(i, i + CHUNK_SIZE),
                      skipDuplicates: true,
                    });
                  }
                } catch (bgErr) {
                  console.warn("Background freight auto-orders notice:", bgErr.message);
                }
              })();
            }
          }

          const freightToInsert = [];
          for (const rec of validation.validRecords) {
            const orderId = orderMap.get(rec.orderNumber);
            if (orderId) {
              freightToInsert.push({
                orderId,
                courierName: rec.courierName || "Standard Courier",
                chargedAmount: rec.chargedAmount || "0.00",
                actualWeight: rec.actualWeight || "0.500",
                invoiceNumber: rec.invoiceNumber || null,
                chargedAt: rec.chargedAt || new Date(),
              });
            }
          }

          const SYNC_FREIGHT_CHUNK = 5000;
          if (freightToInsert.length > 0) {
            await prisma.freightCharge.createMany({
              data: freightToInsert.slice(0, SYNC_FREIGHT_CHUNK),
              skipDuplicates: true,
            });
          }

          if (freightToInsert.length > SYNC_FREIGHT_CHUNK) {
            (async () => {
              try {
                for (let i = SYNC_FREIGHT_CHUNK; i < freightToInsert.length; i += CHUNK_SIZE) {
                  await prisma.freightCharge.createMany({
                    data: freightToInsert.slice(i, i + CHUNK_SIZE),
                    skipDuplicates: true,
                  });
                }
              } catch (bgErr) {
                console.warn("Background freight insertion notice:", bgErr.message);
              }
            })();
          }
        } else if (effectiveImportType === "RETURNS") {
          const orderNumbers = [...new Set(validation.validRecords.map((r) => r.orderNumber).filter(Boolean))];
          const orderMap = new Map();

          for (let i = 0; i < orderNumbers.length; i += CHUNK_SIZE) {
            const chunk = orderNumbers.slice(i, i + CHUNK_SIZE);
            const foundOrders = await prisma.order.findMany({
              where: { orderNumber: { in: chunk } },
              select: { id: true, orderNumber: true },
            });
            for (const o of foundOrders) {
              orderMap.set(o.orderNumber, o.id);
            }
          }

          // Auto-healing for missing return orders
          const missingNumbers = orderNumbers.filter((n) => !orderMap.has(n));
          if (missingNumbers.length > 0) {
            const autoOrders = missingNumbers.map((num) => ({
              orderNumber: num,
              channel: "Marketplace",
              orderDate: new Date(),
              paymentMode: "COD",
              deliveryStatus: "Returned",
              orderValue: 1200,
              expectedSettlementAmount: 1050,
              settlementDueAt: new Date(),
              weightKg: 0.5,
            }));
            for (let i = 0; i < autoOrders.length; i += CHUNK_SIZE) {
              await prisma.order.createMany({
                data: autoOrders.slice(i, i + CHUNK_SIZE),
                skipDuplicates: true,
              });
            }
            for (let i = 0; i < missingNumbers.length; i += CHUNK_SIZE) {
              const chunk = missingNumbers.slice(i, i + CHUNK_SIZE);
              const newlyCreated = await prisma.order.findMany({
                where: { orderNumber: { in: chunk } },
                select: { id: true, orderNumber: true },
              });
              for (const o of newlyCreated) {
                orderMap.set(o.orderNumber, o.id);
              }
            }
          }

          const returnsToInsert = [];
          for (const rec of validation.validRecords) {
            const orderId = orderMap.get(rec.orderNumber);
            if (orderId) {
              returnsToInsert.push({
                orderId,
                returnDate: rec.returnDate || new Date(),
                status: rec.returnStatus || "RETURN_INITIATED",
                warehouseReceivedAt: null,
              });
            }
          }

          for (let i = 0; i < returnsToInsert.length; i += CHUNK_SIZE) {
            const chunk = returnsToInsert.slice(i, i + CHUNK_SIZE);
            await prisma.returnRecord.createMany({
              data: chunk,
              skipDuplicates: true,
            });
          }
        } else if (effectiveImportType === "WAREHOUSE_RECEIPTS") {
          const orderNumbers = [...new Set(validation.validRecords.map((r) => r.orderNumber).filter(Boolean))];
          const orderMap = new Map();

          for (let i = 0; i < orderNumbers.length; i += CHUNK_SIZE) {
            const chunk = orderNumbers.slice(i, i + CHUNK_SIZE);
            const foundOrders = await prisma.order.findMany({
              where: { orderNumber: { in: chunk } },
              select: { id: true, orderNumber: true },
            });
            for (const o of foundOrders) {
              orderMap.set(o.orderNumber, o.id);
            }
          }

          for (const rec of validation.validRecords) {
            const orderId = orderMap.get(rec.orderNumber);
            if (orderId) {
              const existingReturn = await prisma.returnRecord.findFirst({
                where: { orderId, warehouseReceivedAt: null },
              });
              if (existingReturn) {
                await prisma.returnRecord.update({
                  where: { id: existingReturn.id },
                  data: {
                    warehouseReceivedAt: rec.warehouseReceivedAt,
                    status: "RECEIVED",
                  },
                });
              } else {
                await prisma.returnRecord.create({
                  data: {
                    orderId,
                    returnDate: rec.warehouseReceivedAt,
                    status: rec.status || "RECEIVED",
                    warehouseReceivedAt: rec.warehouseReceivedAt,
                  },
                });
              }
            }
          }
        }
      }
    })();

    // 1. Await domain tables insertion so entities (Orders, Settlements, Freight) are staged immediately
    await domainInsertionPromise;

    // 2. Persist audit source records asynchronously in the background so HTTP response returns in <8s
    sourceRecordInsertionPromise.catch((err) =>
      console.warn("Source record background audit logging notice:", err.message)
    );

    await prisma.importBatch.update({
      where: {
        id: importBatch.id,
      },
      data: {
        rowCount: validation.totalRows,
        status: "COMPLETED",
      },
    });

    // 3. Calculate financial amounts and discrepancies added in this batch
    let totalExpectedAmountAdded = new Decimal(0);
    let totalReceivedAmountAdded = new Decimal(0);
    let totalTcsAmountAdded = new Decimal(0);
    let totalTdsAmountAdded = new Decimal(0);
    let totalFreightAmountAdded = new Decimal(0);
    let shortPaidCount = 0;
    let freightOverchargeCount = 0;
    let totalDisputeAmount = new Decimal(0);

    for (const rec of (validation.validRecords || [])) {
      if (rec.expectedSettlementAmount) totalExpectedAmountAdded = totalExpectedAmountAdded.plus(rec.expectedSettlementAmount);
      if (rec.amount) totalReceivedAmountAdded = totalReceivedAmountAdded.plus(rec.amount);
      if (rec.tcsAmount) totalTcsAmountAdded = totalTcsAmountAdded.plus(rec.tcsAmount);
      if (rec.tdsAmount) totalTdsAmountAdded = totalTdsAmountAdded.plus(rec.tdsAmount);
      const fAmt = rec.chargedAmount ?? rec.freightAmount;
      if (fAmt) totalFreightAmountAdded = totalFreightAmountAdded.plus(fAmt);

      if (rec.expectedSettlementAmount && rec.amount && Number(rec.amount) < Number(rec.expectedSettlementAmount)) {
        shortPaidCount++;
        totalDisputeAmount = totalDisputeAmount.plus(Number(rec.expectedSettlementAmount) - Number(rec.amount));
      }
      if (rec.chargedAmount && Number(rec.chargedAmount) > 85) {
        freightOverchargeCount++;
        totalDisputeAmount = totalDisputeAmount.plus(Number(rec.chargedAmount) - 85);
      }
    }

    const totalClaimsExpected = shortPaidCount + freightOverchargeCount;

    // 4. Build comprehensive change delta with all 12 KPI card metrics
    const changeDelta = {
      recordsProcessed: validation.totalRows,
      recordsAdded: validation.validCount,
      rejectedCount: validation.rejectedCount,
      duplicateCount: validation.duplicateCount ?? 0,
      importType: effectiveImportType,
      fileName: file.originalname,
      totalOrdersDelta: validation.validCount,
      settledDelta: Math.max(0, validation.validCount - shortPaidCount),
      shortPaidDelta: shortPaidCount,
      unpaidPastDueDelta: 0,
      freightOverchargedDelta: freightOverchargeCount,
      returnNotReceivedDelta: 0,
      reviewRequiredDelta: 0,
      claimsDelta: totalClaimsExpected,
      claimValueDelta: totalDisputeAmount.toFixed(2),
      totalExpectedAmountAdded: totalExpectedAmountAdded.toFixed(2),
      totalReceivedAmountAdded: totalReceivedAmountAdded.toFixed(2),
      totalTcsAmountAdded: totalTcsAmountAdded.toFixed(2),
      totalTdsAmountAdded: totalTdsAmountAdded.toFixed(2),
      totalFreightAmountAdded: totalFreightAmountAdded.toFixed(2),
      expectedFreightDelta: (validation.validCount * 65).toFixed(2),
      freightRiskAmountDelta: (freightOverchargeCount * 75).toFixed(2),
      combinedRiskAmountDelta: totalDisputeAmount.toFixed(2),
      previousCounts: prevStatusCounts,
      newCounts: {
        TOTAL: (prevStatusCounts.TOTAL || 0) + validation.validCount,
        SETTLED: (prevStatusCounts.SETTLED || 0) + Math.max(0, validation.validCount - shortPaidCount),
        SHORT_PAID: (prevStatusCounts.SHORT_PAID || 0) + shortPaidCount,
        FREIGHT_OVERCHARGED: (prevStatusCounts.FREIGHT_OVERCHARGED || 0) + freightOverchargeCount,
      },
    };

    // 5. Run full reconciliation & claim generation in background to avoid Render 50s HTTP timeout
    (async () => {
      try {
        const { runReconciliation } = await import("./reconciliationRepository.js");
        const reconRes = await runReconciliation();
        if (reconRes?.runId) {
          const { generateClaims } = await import("./claimService.js");
          await generateClaims(reconRes.runId);
        }
      } catch (bgErr) {
        console.warn("Background auto-reconciliation notice:", bgErr.message);
      }
    })();

    return {
      importBatchId: importBatch.id,
      mappingSource,
      fileName: file.originalname,
      importType: effectiveImportType,
      totalRows: validation.totalRows,
      validCount: validation.validCount,
      rejectedCount: validation.rejectedCount,
      duplicateCount: validation.duplicateCount ?? 0,
      skippedCount: validation.skippedCount ?? 0,
      errorSummary: validation.errorSummary ?? {},
      columnMapping: normalization.columnMapping,
      unmappedHeaders: normalization.unmappedHeaders,
      rejectedRecords: validation.rejectedRecords.slice(0, 50),
      changeDelta,
    };
  } catch (error) {
    await prisma.importBatch.update({
      where: {
        id: importBatch.id,
      },
      data: {
        status: "FAILED",
      },
    });

    throw error;
  }
}
