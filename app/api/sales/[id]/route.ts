import { NextRequest, NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import SaleRecord from "@/models/SaleRecord";
import InventoryItem from "@/models/InventoryItem";
import InventoryTransaction from "@/models/InventoryTransaction";
import CashTransaction from "@/models/CashTransaction";
import UdhariReminder from "@/models/UdhariReminder";
import Customer from "@/models/Customer";
import UsedMetalPurchase from "@/models/UsedMetalPurchase";
import AuditLog from "@/models/AuditLog";

export const dynamic = "force-dynamic";

export async function PATCH(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { id } = params;
    const body = await req.json();

    const { profitRupees, profitType, amountRupees, notes } = body;

    let signedProfitRupees: number;
    if (profitType === "profit" || profitType === "loss") {
      const amt = parseFloat(amountRupees);
      if (isNaN(amt) || amt < 0) {
        return NextResponse.json(
          { success: false, error: "Please enter a valid non-negative amount." },
          { status: 400 }
        );
      }
      signedProfitRupees = profitType === "loss" ? -Math.abs(amt) : Math.abs(amt);
    } else if (profitRupees !== undefined && profitRupees !== "") {
      const parsed = parseFloat(profitRupees);
      if (isNaN(parsed)) {
        return NextResponse.json(
          { success: false, error: "Please enter a valid Profit / Loss amount." },
          { status: 400 }
        );
      }
      signedProfitRupees = parsed;
    } else {
      return NextResponse.json(
        { success: false, error: "Profit / Loss amount is required." },
        { status: 400 }
      );
    }

    const sale = await SaleRecord.findById(id);
    if (!sale) {
      return NextResponse.json(
        { success: false, error: "Sale record not found." },
        { status: 404 }
      );
    }

    const oldProfitPaise = sale.profitPaise || 0;
    const newProfitPaise = Math.round(signedProfitRupees * 100);

    sale.profitPaise = newProfitPaise;
    sale.manualProfitRupees = signedProfitRupees;
    // Keep costPricePaise consistent with updated profit where possible
    sale.costPricePaise = Math.max(0, (sale.sellingPricePaise || 0) - newProfitPaise);
    if (typeof notes === "string" && notes.trim()) {
      sale.notes = notes.trim();
    }

    await sale.save();

    await AuditLog.create({
      action: "SALE_PROFIT_UPDATED",
      module: "sales",
      description: `Updated Profit/Loss for ${sale.saleNumber} (${sale.itemName}) from ₹${(
        oldProfitPaise / 100
      ).toLocaleString("en-IN")} to ₹${signedProfitRupees.toLocaleString("en-IN")}`,
      performedBy: sessionUser.userId,
      performedByName: sessionUser.name,
      timestamp: new Date(),
    });

    return NextResponse.json({
      success: true,
      message: `Profit/Loss updated for ${sale.saleNumber}.`,
      sale,
    });
  } catch (error: any) {
    console.error("PATCH /api/sales/[id] error:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { id } = params;

    const sale = await SaleRecord.findById(id);
    if (!sale) {
      return NextResponse.json({ success: false, error: "Sale record not found." }, { status: 404 });
    }

    // 1. Restore any deducted inventory items cleanly
    const stockLines: Array<{ itemId: any; quantitySold: number; grossWeightSold: number; netWeightSold: number }> = [];
    if (sale.items && sale.items.length > 0) {
      for (const l of sale.items) {
        if (l.itemId) {
          stockLines.push({
            itemId: l.itemId,
            quantitySold: l.quantitySold || 1,
            grossWeightSold: l.grossWeightSold || 0,
            netWeightSold: l.netWeightSold || 0,
          });
        }
      }
    } else if (sale.itemId) {
      stockLines.push({
        itemId: sale.itemId,
        quantitySold: sale.quantitySold || 1,
        grossWeightSold: sale.grossWeightSold || 0,
        netWeightSold: sale.netWeightSold || 0,
      });
    }

    for (const line of stockLines) {
      const invItem = await InventoryItem.findById(line.itemId);
      if (invItem) {
        const prevQty = invItem.quantity || 0;
        const prevGross = invItem.grossWeight || 0;
        const prevNet = invItem.netWeight || 0;
        const newQty = prevQty + line.quantitySold;
        const newGross = Number((prevGross + line.grossWeightSold).toFixed(3));
        const newNet = Number((prevNet + line.netWeightSold).toFixed(3));

        invItem.quantity = newQty;
        invItem.grossWeight = newGross;
        invItem.netWeight = newNet;
        invItem.isActive = true;
        invItem.status = "in_stock";
        await invItem.save();

        await InventoryTransaction.create({
          itemId: invItem._id,
          metalType: invItem.metalType,
          categoryId: invItem.categoryId,
          transactionType: "stock_in",
          previousQuantity: prevQty,
          newQuantity: newQty,
          quantityChange: line.quantitySold,
          previousGrossWeight: prevGross,
          newGrossWeight: newGross,
          previousNetWeight: prevNet,
          newNetWeight: newNet,
          netWeightChange: line.netWeightSold,
          reason: `Deleted sale ${sale.saleNumber} — stock restored`,
          performedBy: sessionUser.userId,
          timestamp: new Date(),
        });
      }
    }

    // 2. Restore applied Advance credit if any was deducted during this sale
    const advUsed = sale.splitPayments?.advancePaise || 0;
    if (advUsed > 0 && sale.customer?.phone) {
      const last10 = sale.customer.phone.replace(/\D/g, "").slice(-10);
      if (last10) {
        await Customer.findOneAndUpdate(
          { mobileNumber: { $regex: `${last10}$` } },
          { $inc: { advanceBalancePaise: advUsed } }
        );
      }
    }

    // 3. Remove linked Cash Book entries, Udhari Reminders, and unconverted Sale Exchange Used Metal vouchers
    if (sale.saleNumber) {
      await CashTransaction.deleteMany({ referenceId: sale.saleNumber });
    }
    await UdhariReminder.deleteMany({ saleId: sale._id });
    await UsedMetalPurchase.deleteMany({
      sourceSaleId: sale._id,
      isConvertedToInventory: { $ne: true },
    });

    // 4. Delete the SaleRecord itself
    await SaleRecord.findByIdAndDelete(id);

    await AuditLog.create({
      action: "SALE_DELETED",
      module: "sales",
      description: `Deleted entry ${sale.saleNumber} (${sale.itemName}, ₹${(
        (sale.sellingPricePaise || 0) / 100
      ).toLocaleString("en-IN")}) for ${sale.customer?.name || "Customer"}`,
      performedBy: sessionUser.userId,
      performedByName: sessionUser.name,
      timestamp: new Date(),
    });

    return NextResponse.json({
      success: true,
      message: `Entry ${sale.saleNumber} deleted and linked stock/cash synced.`,
    });
  } catch (error: any) {
    console.error("DELETE /api/sales/[id] error:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Failed to delete entry" },
      { status: 500 }
    );
  }
}
