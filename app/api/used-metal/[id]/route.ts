import { NextRequest, NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import UsedMetalPurchase from "@/models/UsedMetalPurchase";
import CashTransaction from "@/models/CashTransaction";
import InventoryItem from "@/models/InventoryItem";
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

    const purchase = await UsedMetalPurchase.findById(id);
    if (!purchase) {
      return NextResponse.json({ success: false, error: "Used metal purchase not found" }, { status: 404 });
    }

    if (purchase.transactionNumber) {
      await CashTransaction.deleteMany({ referenceId: purchase.transactionNumber });
    }

    // If this scrap entry was converted to an unsold showroom inventory item, deactivate that item
    if (purchase.isConvertedToInventory && purchase.convertedInventoryItemId) {
      const invItem = await InventoryItem.findById(purchase.convertedInventoryItemId);
      if (invItem && invItem.status !== "sold") {
        invItem.isActive = false;
        await invItem.save();
      }
    }

    await UsedMetalPurchase.findByIdAndDelete(id);

    await AuditLog.create({
      action: "USED_METAL_DELETED",
      module: "used_metal",
      description: `Deleted used ${purchase.metalType} voucher ${purchase.transactionNumber} (${purchase.sellerName}, ${purchase.netWeight}g, ₹${(
        (purchase.finalAgreedCostPaise || 0) / 100
      ).toLocaleString("en-IN")})`,
      performedBy: sessionUser.userId,
      performedByName: sessionUser.name,
      timestamp: new Date(),
    });

    return NextResponse.json({
      success: true,
      message: `Scrap voucher ${purchase.transactionNumber} deleted successfully.`,
    });
  } catch (error: any) {
    console.error("DELETE /api/used-metal/[id] error:", error);
    return NextResponse.json({ success: false, error: error.message || "Failed to delete voucher" }, { status: 500 });
  }
}
