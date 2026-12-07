import { NextRequest, NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import CashTransaction from "@/models/CashTransaction";
import AuditLog from "@/models/AuditLog";

export const dynamic = "force-dynamic";

export async function DELETE(
  req: NextRequest,
  { params }: { params: { id: string } }
) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { id } = params;

    const tx = await CashTransaction.findByIdAndDelete(id);
    if (!tx) {
      return NextResponse.json({ success: false, error: "Cash transaction not found" }, { status: 404 });
    }

    await AuditLog.create({
      action: "CASH_TX_DELETED",
      module: "finance",
      description: `Deleted Cash Book entry: ${tx.transactionType.toUpperCase()} ₹${(
        (tx.amountPaise || 0) / 100
      ).toLocaleString("en-IN")} (${tx.purpose})`,
      performedBy: sessionUser.userId,
      performedByName: sessionUser.name,
      timestamp: new Date(),
    });

    return NextResponse.json({
      success: true,
      message: "Cash transaction deleted from Rojmel.",
    });
  } catch (error: any) {
    console.error("DELETE /api/cash-book/[id] error:", error);
    return NextResponse.json({ success: false, error: error.message || "Failed to delete entry" }, { status: 500 });
  }
}
