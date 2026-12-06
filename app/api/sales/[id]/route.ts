import { NextRequest, NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import SaleRecord from "@/models/SaleRecord";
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
