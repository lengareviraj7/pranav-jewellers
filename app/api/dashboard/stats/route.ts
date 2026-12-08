import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import connectToDatabase from "@/lib/mongodb";
import InventoryItem from "@/models/InventoryItem";
import Category from "@/models/Category";
import UsedMetalPurchase from "@/models/UsedMetalPurchase";
import InventoryTransaction from "@/models/InventoryTransaction";
import SaleRecord from "@/models/SaleRecord";
import CashTransaction from "@/models/CashTransaction";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const sessionUser = await authenticateRequest(req);
  if (!sessionUser) return unauthorizedResponse();

  await connectToDatabase();

  try {
    // 1. Gold Stock Aggregates
    const goldItems = await InventoryItem.find({ metalType: "gold", isActive: true }).lean();
    const goldPieces = goldItems.reduce((acc, it) => acc + (it.quantity || 0), 0);
    const goldGrossWeight = goldItems.reduce((acc, it) => acc + (it.grossWeight || 0), 0);
    const goldNetWeight = goldItems.reduce((acc, it) => acc + (it.netWeight || 0), 0);
    const goldCategoryCount = await Category.countDocuments({ metalType: "gold", isActive: true });

    // 2. Silver Stock Aggregates
    const silverItems = await InventoryItem.find({ metalType: "silver", isActive: true }).lean();
    const silverPieces = silverItems.reduce((acc, it) => acc + (it.quantity || 0), 0);
    const silverGrossWeight = silverItems.reduce((acc, it) => acc + (it.grossWeight || 0), 0);
    const silverNetWeight = silverItems.reduce((acc, it) => acc + (it.netWeight || 0), 0);
    const silverCategoryCount = await Category.countDocuments({ metalType: "silver", isActive: true });

    // 3. Used Metal Purchases Aggregates
    const usedPurchases = await UsedMetalPurchase.find().lean();
    let usedGoldWeight = 0;
    let usedSilverWeight = 0;
    let usedTotalCostPaise = 0;

    for (const p of usedPurchases) {
      if (p.metalType === "gold") usedGoldWeight += p.netWeight || 0;
      if (p.metalType === "silver") usedSilverWeight += p.netWeight || 0;
      usedTotalCostPaise += p.finalAgreedCostPaise || 0;
    }

    // 4. Cash Counter & Sales / Profit Aggregates
    const allCashTx = await CashTransaction.find().lean();
    let totalCashCreditsPaise = 0;
    let totalCashDebitsPaise = 0;
    for (const tx of allCashTx) {
      if (tx.transactionType === "credit") totalCashCreditsPaise += tx.amountPaise || 0;
      else totalCashDebitsPaise += tx.amountPaise || 0;
    }
    const counterCashRupees = (totalCashCreditsPaise - totalCashDebitsPaise) / 100;

    const allSales = await SaleRecord.find().lean();
    let totalProfitPaise = 0;
    let totalOutstandingUdhariPaise = 0;
    let dueAlertCount = 0;
    const now = new Date();
    const threeDaysLater = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);

    for (const s of allSales) {
      totalProfitPaise += s.profitPaise || 0;
      totalOutstandingUdhariPaise += s.balanceDuePaise || 0;
      if (s.balanceDuePaise > 0 && s.dueDate && new Date(s.dueDate) <= threeDaysLater) {
        dueAlertCount++;
      }
    }

    // 5. Recent Activity Feed (Combine sales, stock transactions, and used purchases)
    const recentSales = await SaleRecord.find().sort({ saleDate: -1 }).limit(5).lean();
    const recentStockTxns = await InventoryTransaction.find()
      .sort({ timestamp: -1 })
      .limit(5)
      .populate("itemId", "name sku")
      .lean();

    const recentUsedPurchases = await UsedMetalPurchase.find()
      .sort({ date: -1 })
      .limit(5)
      .lean();

    const recentActivities = [
      ...recentSales.map((s: any) => ({
        id: s._id.toString(),
        type: "sale",
        metalType: s.metalType,
        title: `Counter Sale: ${s.itemName} (${s.saleNumber})`,
        subtitle: `Buyer: ${s.customer.name} | Price: ₹${(s.sellingPricePaise / 100).toLocaleString("en-IN")} | Profit: +₹${(s.profitPaise / 100).toLocaleString("en-IN")}`,
        date: s.saleDate || s.createdAt,
      })),
      ...recentStockTxns.map((tx: any) => ({
        id: tx._id.toString(),
        type: "inventory",
        metalType: tx.metalType,
        title: `Stock ${tx.transactionType.replace("_", " ").toUpperCase()}: ${tx.itemId?.name || "Item"}`,
        subtitle: `${tx.quantityChange > 0 ? "+" : ""}${tx.quantityChange} pcs | Net: ${tx.netWeightChange.toFixed(3)}g | ${tx.reason}`,
        date: tx.timestamp,
      })),
      ...recentUsedPurchases.map((up: any) => ({
        id: up._id.toString(),
        type: "used_purchase",
        metalType: up.metalType,
        title: `Old ${up.metalType.toUpperCase()} Purchased (${up.transactionNumber})`,
        subtitle: `Seller: ${up.sellerName} | Net: ${up.netWeight.toFixed(3)}g | ₹${(up.finalAgreedCostPaise / 100).toLocaleString("en-IN")}`,
        date: up.date || up.createdAt,
      })),
    ]
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 8);

    return NextResponse.json({
      success: true,
      stats: {
        gold: {
          pieces: goldPieces,
          grossWeight: Number(goldGrossWeight.toFixed(3)),
          netWeight: Number(goldNetWeight.toFixed(3)),
          categoryCount: goldCategoryCount,
        },
        silver: {
          pieces: silverPieces,
          grossWeight: Number(silverGrossWeight.toFixed(3)),
          netWeight: Number(silverNetWeight.toFixed(3)),
          categoryCount: silverCategoryCount,
        },
        usedMetal: {
          totalCount: usedPurchases.length,
          goldNetWeight: Number(usedGoldWeight.toFixed(3)),
          silverNetWeight: Number(usedSilverWeight.toFixed(3)),
          totalCostRupees: usedTotalCostPaise / 100,
        },
        counter: {
          cashInHandRupees: counterCashRupees,
          totalProfitRupees: totalProfitPaise / 100,
          outstandingUdhariRupees: totalOutstandingUdhariPaise / 100,
          dueAlertCount,
          totalSalesCount: allSales.length,
        },
        recentActivities,
      },
    });
  } catch (error: any) {
    console.error("Dashboard stats error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
