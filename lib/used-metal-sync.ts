import UsedMetalPurchase, { IUsedMetalPurchase } from "@/models/UsedMetalPurchase";
import SaleRecord from "@/models/SaleRecord";
import AuditLog from "@/models/AuditLog";

/**
 * Generates a collision-safe voucher number: UMP-G-YYYY-XXXX or UMP-S-YYYY-XXXX.
 * Uses highest numeric sequence for the year + existence check so prior deletions never collide.
 */
export async function generateUsedMetalVoucherNumber(metalType: "gold" | "silver"): Promise<string> {
  const currentYear = new Date().getFullYear();
  const prefix = metalType === "gold" ? "UMP-G" : "UMP-S";
  const pattern = new RegExp(`^${prefix}-${currentYear}-(\\d+)$`);

  const existingDocs = await UsedMetalPurchase.find(
    { transactionNumber: { $regex: `^${prefix}-${currentYear}-` } },
    { transactionNumber: 1 }
  ).lean();

  let maxSeq = 0;
  for (const doc of existingDocs) {
    const match = pattern.exec((doc as any).transactionNumber || "");
    if (match) {
      const seq = parseInt(match[1], 10);
      if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
    }
  }

  let candidateSeq = maxSeq + 1;
  while (true) {
    const candidate = `${prefix}-${currentYear}-${candidateSeq.toString().padStart(4, "0")}`;
    const exists = await UsedMetalPurchase.exists({ transactionNumber: candidate });
    if (!exists) return candidate;
    candidateSeq++;
  }
}

export interface ExchangeSyncLine {
  metalType: "gold" | "silver";
  itemDescription?: string;
  grossWeight: number;
  netWeight: number;
  purity?: string;
  rateRupeesPerGram?: number;
  deductionPaise?: number;
  exchangeValuePaise?: number;
  notes?: string;
}

/**
 * Idempotently creates full UsedMetalPurchase records for all exchange lines on a SaleRecord.
 * Never touches InventoryItem or InventoryTransaction stock.
 */
export async function createUsedMetalForSale(params: {
  sale: any;
  exchangeLines: ExchangeSyncLine[];
  performedBy?: string;
  performedByName?: string;
}): Promise<IUsedMetalPurchase[]> {
  const { sale, exchangeLines, performedBy, performedByName } = params;
  if (!sale || !Array.isArray(exchangeLines) || exchangeLines.length === 0) {
    return [];
  }

  const createdList: IUsedMetalPurchase[] = [];
  const lineIdUpdates: Array<{ index: number; purchaseId: any }> = [];

  for (let idx = 0; idx < exchangeLines.length; idx++) {
    const ex = exchangeLines[idx];
    const netW = Number((parseFloat(String(ex.netWeight || 0)) || parseFloat(String(ex.grossWeight || 0)) || 0).toFixed(3));
    const rawGrossW = parseFloat(String(ex.grossWeight || 0)) || 0;
    const grossW = Number(Math.max(rawGrossW, netW).toFixed(3));

    if (netW <= 0 && grossW <= 0) continue;

    // Idempotency: return existing record if already linked for this sale + index
    const existing = await UsedMetalPurchase.findOne({
      sourceSaleId: sale._id,
      sourceExchangeIndex: idx,
    });
    if (existing) {
      createdList.push(existing);
      lineIdUpdates.push({ index: idx, purchaseId: existing._id });
      continue;
    }

    const metalType: "gold" | "silver" = ex.metalType === "silver" ? "silver" : "gold";
    const metalLabel = metalType === "gold" ? "Gold" : "Silver";
    const deductionsWeight = Number(Math.max(0, grossW - netW).toFixed(3));
    const deductionPaise = Math.max(0, Math.round(ex.deductionPaise || 0));
    const finalAgreedCostPaise = Math.max(0, Math.round(ex.exchangeValuePaise || 0));

    const explicitRate = parseFloat(String(ex.rateRupeesPerGram || 0)) || 0;
    const effectiveRateRupees =
      explicitRate > 0
        ? explicitRate
        : netW > 0 && finalAgreedCostPaise > 0
        ? Number((((finalAgreedCostPaise + deductionPaise) / 100) / netW).toFixed(2))
        : 0;

    const ratePerGramPaise = Math.round(effectiveRateRupees * 100);
    const calculatedValuePaise = Math.round(netW * ratePerGramPaise) || finalAgreedCostPaise;

    const reasonParts: string[] = [];
    if (deductionsWeight > 0) reasonParts.push(`Weight deduction: ${deductionsWeight.toFixed(3)}g`);
    if (deductionPaise > 0) reasonParts.push(`Melt/stone deduction: ₹${(deductionPaise / 100).toLocaleString("en-IN")}`);
    if (ex.notes?.trim()) reasonParts.push(ex.notes.trim());
    if (reasonParts.length === 0) {
      reasonParts.push(`Trade-in adjusted against Invoice ${sale.saleNumber}`);
    }

    const cleanDescription =
      ex.itemDescription?.trim() ||
      `Old ${metalLabel} Exchange (${sale.saleNumber})`;

    const traceNotes = [
      `Received as Old Metal Trade-In in Sale ${sale.saleNumber}`,
      sale.itemName ? `Sold Item: ${sale.itemName}${sale.sku ? ` (${sale.sku})` : ""}` : "",
      ex.notes?.trim() ? `Remark: ${ex.notes.trim()}` : "",
    ]
      .filter(Boolean)
      .join(" • ");

    let savedPurchase: IUsedMetalPurchase | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const transactionNumber = await generateUsedMetalVoucherNumber(metalType);
      try {
        savedPurchase = await UsedMetalPurchase.create({
          transactionNumber,
          date: sale.saleDate ? new Date(sale.saleDate) : new Date(),
          metalType,
          sellerName: sale.customer?.name || "Customer",
          sellerPhone: sale.customer?.phone || "",
          sellerAddress: sale.customer?.address || "Visapur",
          itemDescription: cleanDescription,
          category: "Sale Exchange",
          purity: ex.purity?.trim() || (metalType === "gold" ? "22K Scrap" : "925 Scrap"),
          grossWeight: grossW,
          deductionsWeight,
          netWeight: netW,
          ratePerGramPaise,
          calculatedValuePaise,
          finalAgreedCostPaise,
          differenceReason: reasonParts.join(" • "),
          amountPaidPaise: finalAgreedCostPaise,
          remainingPayablePaise: 0,
          paymentStatus: "paid",
          paymentMethod: "other",
          notes: traceNotes,
          isConvertedToInventory: false,
          sourceType: "sale_exchange",
          sourceSaleId: sale._id,
          sourceSaleNumber: sale.saleNumber,
          sourceExchangeIndex: idx,
        });
        break;
      } catch (err: any) {
        if (err?.code === 11000 && err?.keyPattern?.sourceSaleId) {
          const dup = await UsedMetalPurchase.findOne({
            sourceSaleId: sale._id,
            sourceExchangeIndex: idx,
          });
          if (dup) {
            savedPurchase = dup;
            break;
          }
        }
        if (err?.code === 11000 && attempt < 2) {
          continue;
        }
        throw err;
      }
    }

    if (savedPurchase) {
      createdList.push(savedPurchase);
      lineIdUpdates.push({ index: idx, purchaseId: savedPurchase._id });

      if (performedBy) {
        await AuditLog.create({
          action: "USED_METAL_FROM_SALE",
          module: "used_metal",
          description: `Recorded used ${metalType} (${savedPurchase.transactionNumber}) from Sale ${sale.saleNumber}: ${cleanDescription} — Net: ${netW}g (Gross: ${grossW}g), Credit: ₹${(
            finalAgreedCostPaise / 100
          ).toLocaleString("en-IN")}`,
          performedBy,
          performedByName,
          timestamp: new Date(),
        });
      }
    }
  }

  // Link created purchase IDs cleanly back to SaleRecord without touching Inventory
  const updateOps: Record<string, any> = { exchangeSyncedToUsedMetal: true };
  for (const upd of lineIdUpdates) {
    updateOps[`exchangeMetals.${upd.index}.usedMetalPurchaseId`] = upd.purchaseId;
  }
  await SaleRecord.updateOne({ _id: sale._id }, { $set: updateOps });

  return createdList;
}

/**
 * Safely backfills any existing SaleRecords that have exchangeMetals not yet synced into UsedMetalPurchase.
 * Never modifies InventoryItem or InventoryTransaction collections.
 */
export async function syncPendingSaleExchangesToUsedMetal(): Promise<number> {
  const pendingSales = await SaleRecord.find({
    "exchangeMetals.0": { $exists: true },
    exchangeSyncedToUsedMetal: { $ne: true },
  }).lean();

  let syncedCount = 0;
  for (const sale of pendingSales) {
    const lines = (sale as any).exchangeMetals || [];
    if (lines.length === 0) {
      await SaleRecord.updateOne({ _id: sale._id }, { $set: { exchangeSyncedToUsedMetal: true } });
      continue;
    }
    const created = await createUsedMetalForSale({
      sale,
      exchangeLines: lines,
    });
    syncedCount += created.length;
  }
  return syncedCount;
}
