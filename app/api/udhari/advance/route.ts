import { NextRequest, NextResponse } from "next/server";
import connectToDatabase from "@/lib/mongodb";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import Customer from "@/models/Customer";
import SaleRecord from "@/models/SaleRecord";
import CashTransaction from "@/models/CashTransaction";
import AuditLog from "@/models/AuditLog";

export const dynamic = "force-dynamic";

function formatPhone(rawPhone: string): { formattedPhone: string; last10: string } {
  const digits = (rawPhone || "").replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;
  const formattedPhone = digits.length === 10 ? `91${digits}` : digits || rawPhone.trim();
  return { formattedPhone, last10 };
}

// GET /api/udhari/advance
// Lists customers holding stored advance balance + total advance held across all customers
export async function GET(req: NextRequest) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const search = (searchParams.get("search") || "").trim().toLowerCase();

    const allWithAdvance = await Customer.find({
      isActive: true,
      advanceBalancePaise: { $gt: 0 },
    })
      .sort({ updatedAt: -1 })
      .lean();

    const totalAdvanceHeldPaise = allWithAdvance.reduce(
      (sum, c) => sum + (c.advanceBalancePaise || 0),
      0
    );

    // Fetch open Udhari sales to show pending udhari alongside advance balance
    const openSales = await SaleRecord.find({ balanceDuePaise: { $gt: 0 } }).lean();
    const udhariByPhone = new Map<string, number>();
    for (const s of openSales) {
      const digits = (s.customer?.phone || "").replace(/\D/g, "").slice(-10);
      if (digits) {
        udhariByPhone.set(digits, (udhariByPhone.get(digits) || 0) + (s.balanceDuePaise || 0));
      }
    }

    let advances = allWithAdvance.map((c: any) => {
      const last10 = (c.mobileNumber || "").replace(/\D/g, "").slice(-10);
      return {
        _id: c._id.toString(),
        customerId: c.customerId,
        fullName: c.fullName,
        mobileNumber: c.mobileNumber,
        address: c.address || "Visapur",
        advanceBalancePaise: c.advanceBalancePaise || 0,
        advanceBalanceRupees: (c.advanceBalancePaise || 0) / 100,
        outstandingUdhariRupees: (udhariByPhone.get(last10) || 0) / 100,
        updatedAt: c.updatedAt,
      };
    });

    if (search) {
      advances = advances.filter(
        (c) =>
          c.fullName.toLowerCase().includes(search) ||
          c.mobileNumber.toLowerCase().includes(search) ||
          c.address.toLowerCase().includes(search)
      );
    }

    return NextResponse.json({
      success: true,
      advances,
      count: allWithAdvance.length,
      totalAdvanceHeldRupees: totalAdvanceHeldPaise / 100,
    });
  } catch (error: any) {
    console.error("GET /api/udhari/advance error:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Failed to load customer advances" },
      { status: 500 }
    );
  }
}

// POST /api/udhari/advance
// Records a customer advance deposit ("deposit") or advance refund ("refund")
export async function POST(req: NextRequest) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const body = await req.json();
    const {
      action = "deposit", // "deposit" | "refund"
      customerName,
      customerPhone,
      customerAddress,
      amountRupees,
      paymentMode = "cash", // "cash" | "online"
      date,
      notes,
      allocationMode = "advance_only", // "advance_only" | "clear_udhari_first"
    } = body;

    if (!customerName || !customerName.trim() || !customerPhone || !customerPhone.trim()) {
      return NextResponse.json(
        { success: false, error: "Customer Name and Mobile Number are required." },
        { status: 400 }
      );
    }

    const numAmount = parseFloat(amountRupees);
    if (isNaN(numAmount) || numAmount <= 0) {
      return NextResponse.json(
        { success: false, error: "Valid amount greater than ₹0 is required." },
        { status: 400 }
      );
    }

    const amountPaise = Math.round(numAmount * 100);
    const resolvedMode: "cash" | "online" = paymentMode === "online" ? "online" : "cash";
    const txnDate = date ? new Date(date) : new Date();
    const { formattedPhone, last10 } = formatPhone(customerPhone);

    // Find existing customer by phone digits or exact match
    let customerDoc = await Customer.findOne({
      $or: [
        ...(last10 ? [{ mobileNumber: { $regex: `${last10}$` } }] : []),
        { mobileNumber: formattedPhone },
        { mobileNumber: customerPhone.trim() },
      ],
    });

    if (action === "refund") {
      if (!customerDoc) {
        return NextResponse.json(
          { success: false, error: "Customer not found." },
          { status: 404 }
        );
      }

      const currentAdvance = customerDoc.advanceBalancePaise || 0;
      if (amountPaise > currentAdvance) {
        return NextResponse.json(
          {
            success: false,
            error: `Refund amount (₹${numAmount.toLocaleString("en-IN")}) cannot exceed stored advance balance (₹${(
              currentAdvance / 100
            ).toLocaleString("en-IN")}).`,
          },
          { status: 400 }
        );
      }

      customerDoc.advanceBalancePaise = Math.max(0, currentAdvance - amountPaise);
      await customerDoc.save();

      if (resolvedMode === "cash") {
        await CashTransaction.create({
          transactionType: "debit",
          category: "cash_withdrawal",
          amountPaise,
          purpose: `Advance Refund to ${customerDoc.fullName} [${customerDoc.mobileNumber}]`,
          referenceId: customerDoc.customerId,
          performedBy: sessionUser.userId,
          date: txnDate,
          notes: notes?.trim() || "Customer Advance Deposit Refunded",
        });
      }

      await AuditLog.create({
        action: "CUSTOMER_ADVANCE_REFUND",
        module: "udhari",
        description: `Refunded ₹${numAmount.toLocaleString("en-IN")} advance to ${customerDoc.fullName}`,
        details: {
          customerId: customerDoc.customerId,
          phone: customerDoc.mobileNumber,
          last10,
          amountPaise,
          paymentMode: resolvedMode,
          notes: notes?.trim() || "Advance Refund",
          date: txnDate.toISOString(),
        },
        performedBy: sessionUser.userId,
        performedByName: sessionUser.name,
        timestamp: txnDate,
      });

      return NextResponse.json({
        success: true,
        message: `Refunded ₹${numAmount.toLocaleString("en-IN")} advance to ${customerDoc.fullName}.`,
        newAdvanceBalanceRupees: (customerDoc.advanceBalancePaise || 0) / 100,
      });
    }

    // ACTION: "deposit"
    if (!customerDoc) {
      const custCount = await Customer.countDocuments();
      customerDoc = await Customer.create({
        customerId: `CUST-${last10.slice(-6) || String(custCount + 1).padStart(4, "0")}`,
        fullName: customerName.trim(),
        mobileNumber: formattedPhone,
        address: customerAddress?.trim() || "Visapur",
        advanceBalancePaise: 0,
        modules: ["udhari"],
        isActive: true,
      });
    } else {
      if (customerName.trim()) customerDoc.fullName = customerName.trim();
      if (customerAddress?.trim()) customerDoc.address = customerAddress.trim();
      const curMods: ("finance" | "udhari")[] = Array.isArray(customerDoc.modules) ? customerDoc.modules : [];
      if (!curMods.includes("udhari")) {
        customerDoc.modules = [...curMods, "udhari"];
      }
    }

    let udhariClearedPaise = 0;
    let addedToAdvancePaise = amountPaise;

    if (allocationMode === "clear_udhari_first") {
      let remainingToAllocate = amountPaise;
      const openSales = await SaleRecord.find({
        $or: [
          ...(last10 ? [{ "customer.phone": { $regex: `${last10}$` } }] : []),
          { "customer.phone": formattedPhone },
          { "customer.phone": customerPhone.trim() },
        ],
        balanceDuePaise: { $gt: 0 },
      }).sort({ saleDate: 1 });

      for (const s of openSales) {
        if (remainingToAllocate <= 0) break;
        const payTowardsSale = Math.min(remainingToAllocate, s.balanceDuePaise);
        s.payments.push({
          amountPaise: payTowardsSale,
          paymentMode: resolvedMode,
          date: txnDate,
          notes: notes?.trim()
            ? `${notes.trim()} (Advance Auto-Applied)`
            : "Payment allocated from Advance Deposit",
        });
        s.paidAmountPaise += payTowardsSale;
        s.balanceDuePaise = Math.max(0, s.balanceDuePaise - payTowardsSale);
        s.paymentStatus = s.balanceDuePaise <= 0 ? "paid" : "partial";
        await s.save();

        udhariClearedPaise += payTowardsSale;
        remainingToAllocate -= payTowardsSale;
      }

      addedToAdvancePaise = Math.max(0, remainingToAllocate);
    }

    if (addedToAdvancePaise > 0) {
      customerDoc.advanceBalancePaise = (customerDoc.advanceBalancePaise || 0) + addedToAdvancePaise;
    }
    await customerDoc.save();

    if (resolvedMode === "cash") {
      await CashTransaction.create({
        transactionType: "credit",
        category: "customer_advance",
        amountPaise,
        purpose: `Customer Advance Deposit: ${customerDoc.fullName} [${customerDoc.mobileNumber}]`,
        referenceId: customerDoc.customerId,
        performedBy: sessionUser.userId,
        date: txnDate,
        notes:
          notes?.trim() ||
          (udhariClearedPaise > 0
            ? `Cleared ₹${(udhariClearedPaise / 100).toLocaleString("en-IN")} Udhari + ₹${(
                addedToAdvancePaise / 100
              ).toLocaleString("en-IN")} Advance`
            : "Customer Advance Deposit (अॅडव्हान्स जमा)"),
      });
    }

    await AuditLog.create({
      action: "CUSTOMER_ADVANCE_DEPOSIT",
      module: "udhari",
      description: `Recorded ₹${numAmount.toLocaleString("en-IN")} advance from ${customerDoc.fullName}`,
      details: {
        customerId: customerDoc.customerId,
        phone: customerDoc.mobileNumber,
        last10,
        amountPaise,
        udhariClearedPaise,
        addedToAdvancePaise,
        paymentMode: resolvedMode,
        notes: notes?.trim() || "Advance Deposit (अॅडव्हान्स जमा)",
        date: txnDate.toISOString(),
      },
      performedBy: sessionUser.userId,
      performedByName: sessionUser.name,
      timestamp: txnDate,
    });

    const newAdvRs = (customerDoc.advanceBalancePaise || 0) / 100;
    const modeLabel = resolvedMode === "online" ? "Online / UPI" : "Cash (Counter)";
    const waText = `Namaste ${customerDoc.fullName} ji! 🙏\n\nWe have received your *Advance Payment* of *₹${numAmount.toLocaleString(
      "en-IN"
    )}* (${modeLabel}) at *SIDHESHWAR JEWELLERS*.\n${
      udhariClearedPaise > 0
        ? `- Udhari Cleared: ₹${(udhariClearedPaise / 100).toLocaleString("en-IN")}\n`
        : ""
    }- *Total Advance Credit Stored: ₹${newAdvRs.toLocaleString(
      "en-IN"
    )}*\n\nThis advance amount is safely recorded and will be adjusted in your future purchase.\n\n📍 Siddheshwar Jewellers, Visapur\n📞 +91 8329465301`;
    const cleanWaPhone = formattedPhone.replace(/\D/g, "");
    const whatsappUrl = `https://wa.me/${cleanWaPhone}?text=${encodeURIComponent(waText)}`;

    return NextResponse.json({
      success: true,
      message:
        udhariClearedPaise > 0
          ? `Recorded ₹${numAmount.toLocaleString("en-IN")}: cleared ₹${(
              udhariClearedPaise / 100
            ).toLocaleString("en-IN")} Udhari and stored ₹${(
              addedToAdvancePaise / 100
            ).toLocaleString("en-IN")} in Advance.`
          : `Advance payment of ₹${numAmount.toLocaleString("en-IN")} stored for ${customerDoc.fullName}.`,
      customer: {
        customerId: customerDoc.customerId,
        fullName: customerDoc.fullName,
        mobileNumber: customerDoc.mobileNumber,
        advanceBalanceRupees: newAdvRs,
      },
      whatsappUrl,
    });
  } catch (error: any) {
    console.error("POST /api/udhari/advance error:", error);
    return NextResponse.json(
      { success: false, error: error.message || "Failed to record advance payment" },
      { status: 500 }
    );
  }
}

// DELETE /api/udhari/advance?logId=... OR ?customerId=...
export async function DELETE(req: NextRequest) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const logId = (searchParams.get("logId") || "").trim();
    const customerId = (searchParams.get("customerId") || "").trim();

    if (logId) {
      const logDoc = await AuditLog.findById(logId);
      if (!logDoc || !["CUSTOMER_ADVANCE_DEPOSIT", "CUSTOMER_ADVANCE_REFUND"].includes(logDoc.action)) {
        return NextResponse.json({ success: false, error: "Advance transaction record not found" }, { status: 404 });
      }
      const det: any = logDoc.details || {};
      const last10 = det.last10 || (det.phone || "").replace(/\D/g, "").slice(-10);
      const addedAmt = det.addedToAdvancePaise ?? det.amountPaise ?? 0;

      const custDoc = await Customer.findOne({
        $or: [
          ...(det.customerId ? [{ customerId: det.customerId }] : []),
          ...(last10 ? [{ mobileNumber: { $regex: `${last10}$` } }] : []),
        ],
      });

      if (custDoc && addedAmt > 0) {
        if (logDoc.action === "CUSTOMER_ADVANCE_DEPOSIT") {
          custDoc.advanceBalancePaise = Math.max(0, (custDoc.advanceBalancePaise || 0) - addedAmt);
        } else {
          custDoc.advanceBalancePaise = (custDoc.advanceBalancePaise || 0) + addedAmt;
        }
        await custDoc.save();
      }

      if (det.paymentMode === "cash" && det.customerId) {
        await CashTransaction.findOneAndDelete({
          referenceId: det.customerId,
          amountPaise: det.amountPaise || addedAmt,
          category: logDoc.action === "CUSTOMER_ADVANCE_REFUND" ? "cash_withdrawal" : "customer_advance",
        });
      }

      await AuditLog.findByIdAndDelete(logId);

      return NextResponse.json({
        success: true,
        message: "Advance entry deleted and customer advance balance adjusted.",
      });
    }

    if (customerId) {
      const custDoc = await Customer.findById(customerId);
      if (!custDoc) {
        return NextResponse.json({ success: false, error: "Customer not found" }, { status: 404 });
      }

      const prevBalance = custDoc.advanceBalancePaise || 0;
      custDoc.advanceBalancePaise = 0;
      await custDoc.save();

      await CashTransaction.deleteMany({
        referenceId: custDoc.customerId,
        category: "customer_advance",
      });
      await AuditLog.deleteMany({
        action: { $in: ["CUSTOMER_ADVANCE_DEPOSIT", "CUSTOMER_ADVANCE_REFUND"] },
        "details.customerId": custDoc.customerId,
      });

      await AuditLog.create({
        action: "CUSTOMER_ADVANCE_CLEARED",
        module: "udhari",
        description: `Deleted/cleared advance balance of ₹${(prevBalance / 100).toLocaleString("en-IN")} for ${custDoc.fullName}`,
        performedBy: sessionUser.userId,
        performedByName: sessionUser.name,
        timestamp: new Date(),
      });

      return NextResponse.json({
        success: true,
        message: `Cleared advance balance for ${custDoc.fullName}.`,
      });
    }

    return NextResponse.json({ success: false, error: "logId or customerId is required" }, { status: 400 });
  } catch (error: any) {
    console.error("DELETE /api/udhari/advance error:", error);
    return NextResponse.json({ success: false, error: error.message || "Failed to delete advance" }, { status: 500 });
  }
}
