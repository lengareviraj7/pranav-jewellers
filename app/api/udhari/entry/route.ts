import { NextRequest, NextResponse } from "next/server";
import { authenticateRequest, unauthorizedResponse } from "@/lib/api-auth";
import connectToDatabase from "@/lib/mongodb";
import SaleRecord from "@/models/SaleRecord";
import Customer from "@/models/Customer";
import CashTransaction from "@/models/CashTransaction";
import FinanceLoan from "@/models/FinanceLoan";
import FinancePayment from "@/models/FinancePayment";
import UdhariReminder from "@/models/UdhariReminder";
import AuditLog from "@/models/AuditLog";
import { calculateLoanLedger } from "@/lib/mortgage-engine";

export const dynamic = "force-dynamic";

// GET /api/udhari/entry?phone=...
// Returns complete chronological ledger entries for a customer (You Gave vs You Got)
export async function GET(req: NextRequest) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const { searchParams } = new URL(req.url);
    const phone = (searchParams.get("phone") || "").trim();
    const name = (searchParams.get("name") || "").trim();
    const saleId = (searchParams.get("saleId") || "").trim();

    // ─────────────────────────────────────────────────────────────
    // CASE 0: Specific Finance Loan ID requested (Single Object Khata)
    // ─────────────────────────────────────────────────────────────
    if (saleId) {
      try {
        const specificLoan = await FinanceLoan.findById(saleId).populate("customerId").lean();
        if (specificLoan) {
          const lNum = specificLoan.loanNumber || "LOAN";
          const lDate = new Date(specificLoan.mortgageDate || (specificLoan as any).createdAt);
          const itemDesc = specificLoan.pledgedItems?.[0]?.description
            ? `Girvi Loan (${lNum}) • ${specificLoan.pledgedItems[0].description}`
            : `Girvi Loan (${lNum})`;
          const principalPaise = specificLoan.originalPrincipalPaise || 0;

          const rawEvents: Array<{
            id: string;
            type: "gave" | "got";
            amountPaise: number;
            date: Date;
            description: string;
            saleNumber: string;
            saleId: string;
            paymentMode?: string;
          }> = [];

          // 1. Principal given for this specific object
          rawEvents.push({
            id: `loan_${specificLoan._id.toString()}`,
            type: "gave",
            amountPaise: principalPaise,
            date: lDate,
            description: itemDesc,
            saleNumber: lNum,
            saleId: specificLoan._id.toString(),
          });

          // 2. Payments for this specific object
          const payments = await FinancePayment.find({ loanId: specificLoan._id }).sort({ paymentDate: 1, createdAt: 1 }).lean();
          const todayIST = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
          const ledger = calculateLoanLedger({
            mortgageDate: specificLoan.mortgageDate,
            originalPrincipalRupees: principalPaise / 100,
            asOfDate: todayIST,
            monthlyRate: specificLoan.monthlyRate || 2,
            interestMode: specificLoan.interestMode || "yearly_compound",
            payments: payments as any[],
          });

          if (ledger.totalAccruedInterestPaise > 0) {
            rawEvents.push({
              id: `loan_int_${specificLoan._id.toString()}`,
              type: "gave",
              amountPaise: ledger.totalAccruedInterestPaise,
              date: new Date(),
              description: `Accrued Interest (${lNum}) • ${ledger.elapsedDescription} @ ${specificLoan.monthlyRate || 2}%/mo`,
              saleNumber: lNum,
              saleId: specificLoan._id.toString(),
            });
          }

          for (const pay of payments) {
            const pDate = new Date(pay.paymentDate || (pay as any).createdAt);
            const pNum = pay.receiptNumber || "RCP";
            const desc = pay.notes
              ? `Girvi Pay (${pNum}): ${pay.notes}`
              : `Girvi Pay (${pNum}) • ${pay.paymentMethod || "Cash"}`;

            rawEvents.push({
              id: `fpay_${pay._id.toString()}`,
              type: "got",
              amountPaise: pay.totalAmountPaise || 0,
              date: pDate,
              description: desc,
              saleNumber: pNum,
              saleId: pay.loanId?.toString() || pay._id.toString(),
              paymentMode: pay.paymentMethod || "cash",
            });
          }

          rawEvents.sort((a, b) => a.date.getTime() - b.date.getTime());

          let runningBalance = 0;
          const ledgerEntries = rawEvents.map((ev) => {
            if (ev.type === "gave") {
              runningBalance += ev.amountPaise;
            } else {
              runningBalance = Math.max(0, runningBalance - ev.amountPaise);
            }
            return {
              id: ev.id,
              type: ev.type,
              amountPaise: ev.amountPaise,
              amountRupees: ev.amountPaise / 100,
              date: ev.date.toISOString(),
              description: ev.description,
              saleNumber: ev.saleNumber,
              saleId: ev.saleId,
              paymentMode: ev.paymentMode,
              runningBalancePaise: runningBalance,
              runningBalanceRupees: runningBalance / 100,
            };
          });

          const totalGavePaise = ledgerEntries.filter((e) => e.type === "gave").reduce((s, e) => s + e.amountPaise, 0);
          const totalGotPaise = ledgerEntries.filter((e) => e.type === "got").reduce((s, e) => s + e.amountPaise, 0);
          const balanceDuePaise = Math.max(0, totalGavePaise - totalGotPaise);

          const custData: any = specificLoan.customerId;
          return NextResponse.json({
            success: true,
            customer: {
              name: custData?.fullName || name || "Customer",
              phone: custData?.mobileNumber || phone || "",
              address: custData?.address || "Visapur",
            },
            entries: [...ledgerEntries].reverse(),
            totalGaveRupees: totalGavePaise / 100,
            totalGotRupees: totalGotPaise / 100,
            balanceDueRupees: balanceDuePaise / 100,
            objectInfo: {
              loanNumber: lNum,
              itemDescription: specificLoan.pledgedItems?.[0]?.description,
              grossWeight: specificLoan.pledgedItems?.[0]?.grossWeight,
              monthlyRate: specificLoan.monthlyRate,
            },
          });
        }
      } catch (e) {
        console.warn("Specific loan lookup failed, falling back to full ledger:", e);
      }
    }

    if (!phone && !name) {
      return NextResponse.json({ error: "Customer phone or name is required" }, { status: 400 });
    }

    const cleanPhoneDigits = phone.replace(/\D/g, "");
    const phoneFilter = cleanPhoneDigits
      ? {
          $or: [
            { "customer.phone": { $regex: cleanPhoneDigits.slice(-10) } },
            { "customer.phone": phone },
          ],
        }
      : { "customer.name": { $regex: name, $options: "i" } };

    const sales = await SaleRecord.find(phoneFilter).sort({ saleDate: 1, createdAt: 1 }).lean();

    // Compile flat chronological ledger
    interface LedgerEntry {
      id: string;
      type: "gave" | "got";
      amountPaise: number;
      amountRupees: number;
      date: string;
      description: string;
      saleNumber: string;
      saleId: string;
      paymentMode?: string;
      runningBalancePaise: number;
      runningBalanceRupees: number;
    }

    const rawEvents: Array<{
      id: string;
      type: "gave" | "got";
      amountPaise: number;
      date: Date;
      description: string;
      saleNumber: string;
      saleId: string;
      paymentMode?: string;
    }> = [];

    let primaryCust = {
      name: name || "Customer",
      phone: phone || "",
      address: "Visapur",
    };

    for (const s of sales) {
      if (s.customer?.name) primaryCust.name = s.customer.name;
      if (s.customer?.phone) primaryCust.phone = s.customer.phone;
      if (s.customer?.address) primaryCust.address = s.customer.address;

      const saleId = s._id.toString();
      const sNumber = s.saleNumber || "SJ-SALE";
      const sDate = new Date(s.saleDate || s.createdAt);

      // 1. Debit Entry: The bill / udhari given (You Gave)
      rawEvents.push({
        id: `sale_${saleId}`,
        type: "gave",
        amountPaise: s.sellingPricePaise || 0,
        date: sDate,
        description: s.itemName ? `${s.itemName} (${sNumber})` : `Bill ${sNumber}`,
        saleNumber: sNumber,
        saleId,
      });

      // 2. Initial Down Payment (if any) paid at time of sale
      if (s.payments && s.payments.length > 0) {
        s.payments.forEach((p: any, idx: number) => {
          rawEvents.push({
            id: `pay_${saleId}_${idx}`,
            type: "got",
            amountPaise: p.amountPaise || 0,
            date: new Date(p.date || sDate),
            description: p.notes || `Installment • ${p.paymentMode || "Cash"}`,
            saleNumber: sNumber,
            saleId,
            paymentMode: p.paymentMode || "cash",
          });
        });
      } else if (s.paidAmountPaise > 0) {
        // Fallback for sales without explicit payments array
        rawEvents.push({
          id: `pay_${saleId}_initial`,
          type: "got",
          amountPaise: s.paidAmountPaise,
          date: sDate,
          description: `Initial Down Payment • ${s.paymentMode || "Cash"}`,
          saleNumber: sNumber,
          saleId,
          paymentMode: s.paymentMode || "cash",
        });
      }
    }

    // Also look up any Customer profile and associated Girvi/Finance Loans & Payments
    try {
      const custFilter = cleanPhoneDigits
        ? {
            $or: [
              { mobileNumber: { $regex: cleanPhoneDigits.slice(-10) } },
              { mobileNumber: phone },
            ],
          }
        : { fullName: { $regex: name, $options: "i" } };

      const matchingCustomers = await Customer.find(custFilter).lean();
      if (matchingCustomers.length > 0) {
        const firstCust = matchingCustomers[0];
        if (!primaryCust.name || primaryCust.name === "Customer") primaryCust.name = firstCust.fullName;
        if (!primaryCust.phone) primaryCust.phone = firstCust.mobileNumber;
        if (firstCust.address) primaryCust.address = firstCust.address;

        // Also include standalone Advance Deposits / Refunds logged for this customer
        const last10 = cleanPhoneDigits.slice(-10);
        const advLogs = await AuditLog.find({
          action: { $in: ["CUSTOMER_ADVANCE_DEPOSIT", "CUSTOMER_ADVANCE_REFUND"] },
          ...(last10
            ? { "details.last10": last10 }
            : { "details.customerId": firstCust.customerId }),
        }).lean();

        for (const log of advLogs) {
          const det: any = log.details || {};
          const amt = det.addedToAdvancePaise ?? det.amountPaise ?? 0;
          if (amt <= 0) continue;
          rawEvents.push({
            id: `adv_${log._id.toString()}`,
            type: log.action === "CUSTOMER_ADVANCE_REFUND" ? "gave" : "got",
            amountPaise: amt,
            date: new Date(det.date || log.timestamp),
            description:
              log.action === "CUSTOMER_ADVANCE_REFUND"
                ? `Advance Refunded (${det.notes || "Refund"})`
                : `Advance Deposit (${det.notes || "अॅडव्हान्स जमा"})`,
            saleNumber: "ADVANCE",
            saleId: log._id.toString(),
            paymentMode: det.paymentMode || "cash",
          });
        }

        const custIds = matchingCustomers.map((c: any) => c._id);
        const loans = await FinanceLoan.find({ customerId: { $in: custIds } }).lean();
        const loanIds = loans.map((l: any) => l._id);
        const payments = await FinancePayment.find({ loanId: { $in: loanIds } })
          .sort({ paymentDate: 1, createdAt: 1 })
          .lean();

        const todayIST = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const paymentsByLoanMap = new Map<string, any[]>();
        for (const p of payments) {
          const k = (p as any).loanId.toString();
          if (!paymentsByLoanMap.has(k)) paymentsByLoanMap.set(k, []);
          paymentsByLoanMap.get(k)!.push(p);
        }

        // 1. Loans issued + accrued interest (YOU GAVE)
        for (const loan of loans) {
          const lDate = new Date(loan.mortgageDate || (loan as any).createdAt);
          const lNum = loan.loanNumber || "LOAN";
          const desc = loan.pledgedItems?.[0]?.description
            ? `Girvi Loan (${lNum}) • ${loan.pledgedItems[0].description}`
            : `Girvi Loan (${lNum})`;

          rawEvents.push({
            id: `loan_${loan._id.toString()}`,
            type: "gave",
            amountPaise: loan.originalPrincipalPaise || 0,
            date: lDate,
            description: desc,
            saleNumber: lNum,
            saleId: loan._id.toString(),
          });

          const loanPays = paymentsByLoanMap.get(loan._id.toString()) || [];
          const ledger = calculateLoanLedger({
            mortgageDate: loan.mortgageDate,
            originalPrincipalRupees: (loan.originalPrincipalPaise || 0) / 100,
            asOfDate: todayIST,
            monthlyRate: loan.monthlyRate || 2,
            interestMode: loan.interestMode || "yearly_compound",
            payments: loanPays,
          });
          if (ledger.totalAccruedInterestPaise > 0) {
            rawEvents.push({
              id: `loan_int_${loan._id.toString()}`,
              type: "gave",
              amountPaise: ledger.totalAccruedInterestPaise,
              date: new Date(),
              description: `Accrued Interest (${lNum}) • ${ledger.elapsedDescription} @ ${loan.monthlyRate || 2}%/mo`,
              saleNumber: lNum,
              saleId: loan._id.toString(),
            });
          }
        }

        // 2. Payments received on loans (YOU GOT)
        for (const pay of payments) {
          const pDate = new Date(pay.paymentDate || (pay as any).createdAt);
          const pNum = pay.receiptNumber || "RCP";
          const desc = pay.notes
            ? `Girvi Pay (${pNum}): ${pay.notes}`
            : `Girvi Pay (${pNum}) • ${pay.paymentMethod || "Cash"}`;

          rawEvents.push({
            id: `fpay_${pay._id.toString()}`,
            type: "got",
            amountPaise: pay.totalAmountPaise || 0,
            date: pDate,
            description: desc,
            saleNumber: pNum,
            saleId: pay.loanId?.toString() || pay._id.toString(),
            paymentMode: pay.paymentMethod || "cash",
          });
        }
      }
    } catch (financeErr) {
      console.warn("Could not query finance loans for khata:", financeErr);
    }

    // Sort all events chronologically (oldest first)
    rawEvents.sort((a, b) => a.date.getTime() - b.date.getTime());

    // Calculate running balance at each transaction
    let runningBalance = 0;
    const ledgerEntries: LedgerEntry[] = rawEvents.map((ev) => {
      if (ev.type === "gave") {
        runningBalance += ev.amountPaise;
      } else {
        runningBalance = Math.max(0, runningBalance - ev.amountPaise);
      }

      return {
        id: ev.id,
        type: ev.type,
        amountPaise: ev.amountPaise,
        amountRupees: ev.amountPaise / 100,
        date: ev.date.toISOString(),
        description: ev.description,
        saleNumber: ev.saleNumber,
        saleId: ev.saleId,
        paymentMode: ev.paymentMode,
        runningBalancePaise: runningBalance,
        runningBalanceRupees: runningBalance / 100,
      };
    });

    // Reversed for display (newest first, as in Khatabook)
    const displayEntries = [...ledgerEntries].reverse();

    const totalGavePaise = ledgerEntries
      .filter((e) => e.type === "gave")
      .reduce((sum, e) => sum + e.amountPaise, 0);
    const totalGotPaise = ledgerEntries
      .filter((e) => e.type === "got")
      .reduce((sum, e) => sum + e.amountPaise, 0);

    return NextResponse.json({
      success: true,
      customer: primaryCust,
      totalGaveRupees: totalGavePaise / 100,
      totalGotRupees: totalGotPaise / 100,
      balanceDueRupees: runningBalance / 100,
      entries: displayEntries,
      salesCount: sales.length,
    });
  } catch (error: any) {
    console.error("GET /api/udhari/entry error:", error);
    return NextResponse.json({ error: error.message || "Failed to fetch ledger" }, { status: 500 });
  }
}

// POST /api/udhari/entry
// Handles recording either:
// - action === "give" (YOU GAVE: create new credit / udhari record)
// - action === "got"  (YOU GOT: record payment received towards dues)
export async function POST(req: NextRequest) {
  try {
    const sessionUser = await authenticateRequest(req);
    if (!sessionUser) return unauthorizedResponse();

    await connectToDatabase();
    const body = await req.json();
    const {
      action, // "give" | "got"
      customerName,
      customerPhone,
      customerAddress,
      amountRupees,
      paidAmountRupees = 0,
      profitRupees = 0,
      description,
      metalType = "gold",
      purity,
      quantitySold = 1,
      grossWeightSold = 0,
      netWeightSold = 0,
      paymentMode = "cash",
      date,
      dueDate,
      notes,
      saleId,
    } = body;

    const numAmount = parseFloat(amountRupees);
    if (isNaN(numAmount) || numAmount <= 0) {
      return NextResponse.json({ error: "Please enter a valid amount greater than ₹0." }, { status: 400 });
    }

    if (!customerPhone) {
      return NextResponse.json({ error: "Customer phone number is required." }, { status: 400 });
    }

    const cleanDigits = customerPhone.replace(/\D/g, "");
    const last10 = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : cleanDigits;
    const formattedPhone = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits || customerPhone.trim();
    const finalCustName = (customerName || "").trim() || "Customer";
    const finalCustAddress = (customerAddress || "").trim() || "Visapur";
    const amountPaise = Math.round(numAmount * 100);
    const txnDate = date ? new Date(date) : new Date();

    // Ensure customer profile exists in Customer collection (duplicate-safe on last 10 digits)
    let customerDoc = await Customer.findOne({
      $or: [
        ...(last10 ? [{ mobileNumber: { $regex: `${last10}$` } }] : []),
        { mobileNumber: formattedPhone },
        { mobileNumber: customerPhone.trim() },
      ],
    });
    if (!customerDoc) {
      const custCount = await Customer.countDocuments();
      customerDoc = await Customer.create({
        customerId: `CUST-${(last10 || formattedPhone).slice(-6) || String(custCount + 1).padStart(4, "0")}`,
        fullName: finalCustName,
        mobileNumber: formattedPhone,
        address: finalCustAddress,
        isActive: true,
      });
    } else {
      if (finalCustName && finalCustName !== "Customer") customerDoc.fullName = finalCustName;
      if (customerAddress && customerAddress.trim()) customerDoc.address = customerAddress.trim();
      await customerDoc.save();
    }

    // ─────────────────────────────────────────────────────────────
    // CASE A: YOU GAVE ₹ (Debit / Udhari / Credit Given)
    // ─────────────────────────────────────────────────────────────
    if (action === "give") {
      const resolvedMetal: "gold" | "silver" = metalType === "silver" ? "silver" : "gold";
      const resolvedPurity = (purity && String(purity).trim()) || (resolvedMetal === "silver" ? "999" : "22K");
      const qty = Math.max(1, parseInt(String(quantitySold), 10) || 1);
      const netWt = Math.max(0, parseFloat(String(netWeightSold)) || 0);
      const grossWt = Math.max(netWt, parseFloat(String(grossWeightSold)) || netWt);

      const paidRs = Math.max(0, parseFloat(String(paidAmountRupees)) || 0);
      if (paidRs > numAmount) {
        return NextResponse.json(
          { error: "Paid amount cannot exceed total Udhari amount." },
          { status: 400 }
        );
      }

      const paidPaise = Math.round(paidRs * 100);
      const balanceDuePaise = Math.max(0, amountPaise - paidPaise);
      const paymentStatus: "paid" | "partial" | "unpaid" =
        balanceDuePaise <= 0 ? "paid" : paidPaise > 0 ? "partial" : "unpaid";

      const profitNum = parseFloat(String(profitRupees)) || 0;
      const profitPaise = Math.round(profitNum * 100);
      const costPricePaise = Math.max(0, amountPaise - profitPaise);
      const resolvedPayMode: "cash" | "online" = paymentMode === "online" ? "online" : "cash";

      const randomSuffix = Math.floor(1000 + Math.random() * 9000);
      const todayCode = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const saleNumber = `SJ-UDHARI-${todayCode}-${randomSuffix}`;
      const sku = `UD-${randomSuffix}`;

      const initialPayments =
        paidPaise > 0
          ? [
              {
                amountPaise: paidPaise,
                paymentMode: resolvedPayMode,
                date: txnDate,
                notes: "Initial down payment at Udhari entry",
              },
            ]
          : [];

      const createdSale = await SaleRecord.create({
        saleNumber,
        metalType: resolvedMetal,
        itemName: description && description.trim() ? description.trim() : "Udhari Credit (आम्ही दिले)",
        sku,
        purity: resolvedPurity,
        quantitySold: qty,
        grossWeightSold: Number(grossWt.toFixed(3)),
        netWeightSold: Number(netWt.toFixed(3)),
        costPricePaise,
        sellingPricePaise: amountPaise,
        profitPaise,
        manualProfitRupees: profitNum !== 0 ? profitNum : undefined,
        customer: {
          name: finalCustName,
          phone: formattedPhone,
          address: finalCustAddress,
        },
        paymentMode: resolvedPayMode,
        paidAmountPaise: paidPaise,
        balanceDuePaise,
        paymentStatus,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        notes: notes ? notes.trim() : undefined,
        saleDate: txnDate,
        payments: initialPayments,
      });

      // Record down payment in Counter Cash Book if paid in cash
      if (paidPaise > 0 && resolvedPayMode === "cash") {
        await CashTransaction.create({
          transactionType: "credit",
          category: "sale_cash",
          amountPaise: paidPaise,
          purpose: `Udhari Down Payment: ${createdSale.itemName} (${finalCustName})`,
          referenceId: saleNumber,
          date: txnDate,
          notes: notes ? notes.trim() : `Initial cash received on ${saleNumber}`,
        });
      }

      // Schedule 3-stage WhatsApp reminders if due date is provided and balance > 0
      if (balanceDuePaise > 0 && createdSale.dueDate) {
        const dDate = new Date(createdSale.dueDate);
        const stage1Date = new Date(dDate.getTime() - 3 * 24 * 60 * 60 * 1000);
        const stage2Date = dDate;
        const stage3Date = new Date(dDate.getTime() + 1 * 24 * 60 * 60 * 1000);

        const balFormatted = `₹${(balanceDuePaise / 100).toLocaleString("en-IN")}`;
        const dueFormatted = dDate.toLocaleDateString("en-IN", {
          day: "numeric",
          month: "short",
          year: "numeric",
        });

        const remindersToCreate = [
          {
            reminderType: "3_days",
            scheduledDate: stage1Date,
            messageBody: `Namaste ${finalCustName} ji! 🙏\n\nAapko *SIDHESHWAR JEWELLERS* ki taraf se ek vinamra yaad dilayi ja rahi hai.\n\nAapke bill *${saleNumber}* ki *${balFormatted}* ki shesh rakam ki bhugtan tithi *${dueFormatted}* hai.\n\n📞 *Contact Us: 8329465301*\n*Sidheshwar Jewellers & Finance*`,
          },
          {
            reminderType: "due_date",
            scheduledDate: stage2Date,
            messageBody: `Namaste ${finalCustName} ji! 🙏\n\n*SIDHESHWAR JEWELLERS* ki taraf se sandesh: aaj *${dueFormatted}* aapke bill *${saleNumber}* ki *${balFormatted}* bhugtan tithi hai.\n\n📞 *Contact Us: 8329465301*\n*Sidheshwar Jewellers & Finance*`,
          },
          {
            reminderType: "overdue",
            scheduledDate: stage3Date,
            messageBody: `Namaste ${finalCustName} ji! 🙏\n\nHamare record ke anusaar aapke bill *${saleNumber}* ki *${balFormatted}* ki rakam abhi baki hai (due: *${dueFormatted}*). Kripya jald bhugtan karein.\n\n📞 *Contact Us: 8329465301*\n*Sidheshwar Jewellers & Finance*`,
          },
        ];

        for (const r of remindersToCreate) {
          const dedupKey = `${createdSale._id}_${r.reminderType}_${dDate.toISOString().slice(0, 10)}`;
          await UdhariReminder.findOneAndUpdate(
            { dedupKey },
            {
              saleId: createdSale._id,
              saleNumber,
              customerId: customerDoc._id,
              customerName: finalCustName,
              customerPhone: formattedPhone,
              outstandingPaise: balanceDuePaise,
              dueDate: dDate,
              reminderType: r.reminderType,
              scheduledDate: r.scheduledDate,
              messageBody: r.messageBody,
              whatsappUrl: `https://wa.me/${formattedPhone.replace(/\D/g, "")}?text=${encodeURIComponent(r.messageBody)}`,
              status: "pending",
              dedupKey,
            },
            { upsert: true, new: true }
          );
        }
      }

      await AuditLog.create({
        action: "UDHARI_ENTRY_CREATED",
        module: "udhari",
        description: `Added Udhari ${saleNumber} for ${finalCustName}: Total ₹${numAmount.toLocaleString(
          "en-IN"
        )}, Due ₹${(balanceDuePaise / 100).toLocaleString("en-IN")}`,
        details: {
          saleNumber,
          customerName: finalCustName,
          phone: formattedPhone,
          amountPaise,
          paidPaise,
          balanceDuePaise,
        },
        performedBy: (sessionUser as any).userId || (sessionUser as any).id,
        performedByName: (sessionUser as any).name,
        timestamp: txnDate,
      });

      const dueStr = createdSale.dueDate
        ? new Date(createdSale.dueDate).toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
          })
        : "As discussed";
      const waText = `Namaste ${finalCustName} ji! 🙏\n\nGreetings from *SIDHESHWAR JEWELLERS*.\n\nUdhari Khata Entry recorded (*${saleNumber}*):\n- Item/Details: ${createdSale.itemName}\n- Total Amount: ₹${numAmount.toLocaleString(
        "en-IN"
      )}\n${paidRs > 0 ? `- Paid Now: ₹${paidRs.toLocaleString("en-IN")}\n` : ""}- *Pending Udhari: ₹${(
        balanceDuePaise / 100
      ).toLocaleString("en-IN")}*\n- *Promised Due Date: ${dueStr}*\n\n📍 Siddheshwar Jewellers, Visapur\n📞 +91 8329465301`;
      const whatsappUrl = `https://wa.me/${formattedPhone.replace(/\D/g, "")}?text=${encodeURIComponent(waText)}`;

      return NextResponse.json({
        success: true,
        message: `Udhari entry of ₹${(balanceDuePaise / 100).toLocaleString("en-IN")} recorded for ${finalCustName}.`,
        sale: createdSale,
        whatsappUrl,
      });
    }

    // ─────────────────────────────────────────────────────────────
    // CASE B: YOU GOT ₹ (Credit / Payment Received)
    // ─────────────────────────────────────────────────────────────
    if (action === "got") {
      const resolvedMode: "cash" | "online" = paymentMode === "online" ? "online" : "cash";

      let targetLoan: any = null;
      let targetSale: any = null;

      // 1. If specific saleId is provided, check if it's a FinanceLoan first, then SaleRecord
      if (saleId) {
        try {
          targetLoan = await FinanceLoan.findOne({
            _id: saleId,
            status: { $ne: "closed" },
          });
        } catch {
          targetLoan = null;
        }

        if (!targetLoan) {
          try {
            targetSale = await SaleRecord.findById(saleId);
          } catch {
            targetSale = null;
          }
        }
      }

      // 2. If no targetLoan and no targetSale, find open SaleRecord or open FinanceLoan for this customer
      if (!targetLoan && (!targetSale || targetSale.balanceDuePaise <= 0)) {
        targetSale = await SaleRecord.findOne({
          $or: [{ "customer.phone": formattedPhone }, { "customer.phone": customerPhone }],
          balanceDuePaise: { $gt: 0 },
        }).sort({ saleDate: 1 }); // FIFO - oldest pending sale
      }

      if (!targetLoan && (!targetSale || targetSale.balanceDuePaise <= 0)) {
        const custDocs = await Customer.find({
          $or: [{ mobileNumber: formattedPhone }, { mobileNumber: customerPhone }],
        }).lean();
        const custIds = custDocs.map((c: any) => c._id);
        if (custIds.length > 0) {
          targetLoan = await FinanceLoan.findOne({
            customerId: { $in: custIds },
            status: { $ne: "closed" },
          }).sort({ mortgageDate: 1 });
        }
      }

      // If customer has an open Finance Loan targeted
      if (targetLoan) {
        // Record payment against Finance Loan (STRICT Interest First, then Principal!)
        const todayIST = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        const payDateStr = date ? new Date(date).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : todayIST;
        const existingPays = await FinancePayment.find({ loanId: targetLoan._id })
          .sort({ paymentDate: 1, createdAt: 1 })
          .lean();

        const ledgerBefore = calculateLoanLedger({
          mortgageDate: targetLoan.mortgageDate,
          originalPrincipalRupees: (targetLoan.originalPrincipalPaise || 0) / 100,
          asOfDate: payDateStr,
          monthlyRate: targetLoan.monthlyRate || 2,
          interestMode: targetLoan.interestMode || "yearly_compound",
          payments: existingPays as any[],
        });

        if (amountPaise > ledgerBefore.totalDuePaise + 1) {
          return NextResponse.json(
            {
              success: false,
              error: `Amount received (₹${numAmount.toLocaleString("en-IN")}) exceeds loan due of ₹${ledgerBefore.totalDueRupees.toLocaleString("en-IN")}.`,
            },
            { status: 400 }
          );
        }

        const intPaise = Math.min(amountPaise, ledgerBefore.unpaidInterestPaise);
        const prinPaise = Math.min(amountPaise - intPaise, ledgerBefore.outstandingPrincipalPaise);
        const prevPrincipalPaise = ledgerBefore.outstandingPrincipalPaise;
        const remainingPrincipalPaise = Math.max(0, prevPrincipalPaise - prinPaise);

        const custId = targetLoan.customerId?._id || targetLoan.customerId || (customerDoc ? customerDoc._id : null);

        // Generate unique FinancePayment receipt number
        const payCount = await FinancePayment.countDocuments();
        let pSeq = payCount + 1;
        let receiptNumber = `SJ-RCP-${new Date().getFullYear()}-${String(pSeq).padStart(4, "0")}`;
        while (await FinancePayment.exists({ receiptNumber })) {
          pSeq++;
          receiptNumber = `SJ-RCP-${new Date().getFullYear()}-${String(pSeq).padStart(4, "0")}`;
        }

        const newPayment = await FinancePayment.create({
          loanId: targetLoan._id,
          customerId: custId,
          receiptNumber,
          paymentDate: payDateStr,
          totalAmountPaise: amountPaise,
          interestAppliedPaise: intPaise,
          principalAppliedPaise: prinPaise,
          paymentMethod: resolvedMode,
          previousOutstandingPrincipalPaise: prevPrincipalPaise,
          newOutstandingPrincipalPaise: remainingPrincipalPaise,
          notes: notes || "Payment received via Customer Khatabook",
        });

        const evalDate = payDateStr > todayIST ? payDateStr : todayIST;
        const ledgerAfter = calculateLoanLedger({
          mortgageDate: targetLoan.mortgageDate,
          originalPrincipalRupees: (targetLoan.originalPrincipalPaise || 0) / 100,
          asOfDate: evalDate,
          monthlyRate: targetLoan.monthlyRate || 2,
          interestMode: targetLoan.interestMode || "yearly_compound",
          payments: [...(existingPays as any[]), newPayment.toObject()],
        });

        targetLoan.totalInterestPaidPaise = ledgerAfter.totalInterestPaidPaise;
        targetLoan.totalPrincipalPaidPaise = ledgerAfter.totalPrincipalPaidPaise;
        targetLoan.currentOutstandingPrincipalPaise = ledgerAfter.outstandingPrincipalPaise;
        targetLoan.accruedInterestPaise = ledgerAfter.unpaidInterestPaise;
        targetLoan.totalOutstandingDuePaise = ledgerAfter.totalDuePaise;
        targetLoan.asOfDateLastCalculated = evalDate;
        targetLoan.status = ledgerAfter.outstandingPrincipalPaise <= 0 && ledgerAfter.unpaidInterestPaise <= 0 ? "closed" : "partially_paid";
        if (targetLoan.status === "closed") targetLoan.closedDate = new Date();
        await targetLoan.save();

        // Record itemized entries in CashTransaction using valid schema enum categories
        if (resolvedMode === "cash") {
          if (intPaise > 0) {
            await CashTransaction.create({
              transactionType: "credit",
              category: "loan_interest",
              amountPaise: intPaise,
              purpose: `Gold Loan Interest (Khata): ${finalCustName} [${targetLoan.loanNumber} • ${receiptNumber}]`,
              referenceId: receiptNumber,
              performedBy: (sessionUser as any).userId || (sessionUser as any).id,
              date: txnDate,
              notes: notes || "Interest collected via Customer Khata Ledger",
            });
          }
          if (prinPaise > 0) {
            await CashTransaction.create({
              transactionType: "credit",
              category: "loan_principal",
              amountPaise: prinPaise,
              purpose: `Gold Loan Principal (Khata): ${finalCustName} [${targetLoan.loanNumber} • ${receiptNumber}]`,
              referenceId: receiptNumber,
              performedBy: (sessionUser as any).userId || (sessionUser as any).id,
              date: txnDate,
              notes: notes || "Principal collected via Customer Khata Ledger",
            });
          }
        }

        return NextResponse.json({
          success: true,
          message: `Payment of ₹${numAmount.toLocaleString("en-IN")} recorded (Interest ₹${(intPaise / 100).toLocaleString("en-IN")} + Principal ₹${(prinPaise / 100).toLocaleString("en-IN")}) on loan ${targetLoan.loanNumber}.`,
        });
      }

      // If customer has an open sale, allocate to it
      if (targetSale) {
        const remainingDuePaise = targetSale.balanceDuePaise;
        const clearedDuePaise = Math.min(amountPaise, remainingDuePaise);
        const excessPaise = amountPaise > remainingDuePaise ? amountPaise - remainingDuePaise : 0;

        targetSale.payments.push({
          amountPaise,
          paymentMode: resolvedMode,
          date: txnDate,
          notes: notes
            ? notes.trim()
            : excessPaise > 0
            ? `Paid ₹${(clearedDuePaise / 100).toLocaleString("en-IN")} + ₹${(excessPaise / 100).toLocaleString("en-IN")} Advance Deposit`
            : "Udhari installment payment (YOU GOT)",
        });

        targetSale.paidAmountPaise += clearedDuePaise;
        targetSale.balanceDuePaise = Math.max(0, targetSale.balanceDuePaise - clearedDuePaise);
        targetSale.paymentStatus = targetSale.balanceDuePaise <= 0 ? "paid" : "partial";
        if (dueDate && targetSale.balanceDuePaise > 0) {
          targetSale.dueDate = new Date(dueDate);
        }
        await targetSale.save();

        // If excess was paid, credit to Customer advance balance
        if (excessPaise > 0 && customerDoc) {
          customerDoc.advanceBalancePaise = (customerDoc.advanceBalancePaise || 0) + excessPaise;
          await customerDoc.save();
        }
      } else {
        // No open sale or finance loan with balance due: record as advance deposit on customer
        if (customerDoc) {
          customerDoc.advanceBalancePaise = (customerDoc.advanceBalancePaise || 0) + amountPaise;
          await customerDoc.save();
        }

        // Also record a zero-balance sale record to preserve this payment in chronological history
        const randomSuffix = Math.floor(1000 + Math.random() * 9000);
        const todayCode = new Date().toISOString().slice(0, 10).replace(/-/g, "");
        await SaleRecord.create({
          saleNumber: `SJ-RCV-${todayCode}-${randomSuffix}`,
          metalType: "gold",
          itemName: notes ? notes.trim() : "Payment Received (आम्हाला मिळाले)",
          sku: `RCV-${randomSuffix}`,
          purity: "22K",
          quantitySold: 1,
          grossWeightSold: 0,
          netWeightSold: 0,
          costPricePaise: 0,
          sellingPricePaise: amountPaise,
          paidAmountPaise: amountPaise,
          balanceDuePaise: 0,
          profitPaise: 0,
          customer: {
            name: finalCustName,
            phone: formattedPhone,
            address: finalCustAddress,
          },
          paymentMode: resolvedMode,
          paymentStatus: "paid",
          saleDate: txnDate,
          notes: notes ? notes.trim() : "Direct payment received",
          payments: [
            {
              amountPaise,
              paymentMode: resolvedMode,
              date: txnDate,
              notes: notes || "Payment Received (YOU GOT)",
            },
          ],
        });
      }

      // Record in Counter Cash Book (Rojmel Jama) if cash
      if (resolvedMode === "cash") {
        await CashTransaction.create({
          transactionType: "credit",
          category: "udhari_recovery",
          amountPaise,
          purpose: `Udhari Collection (YOU GOT): ${finalCustName} [${customerPhone}]`,
          referenceId: targetSale?.saleNumber || `CUST-${customerPhone}`,
          date: txnDate,
          notes: notes || "Payment collected via Customer Khata Ledger",
        });
      }

      return NextResponse.json({
        success: true,
        message: `Payment of ₹${numAmount.toLocaleString("en-IN")} recorded successfully (YOU GOT).`,
      });
    }

    return NextResponse.json({ error: "Invalid action. Expected 'give' or 'got'." }, { status: 400 });
  } catch (error: any) {
    console.error("POST /api/udhari/entry error:", error);
    return NextResponse.json({ error: error.message || "Failed to record ledger entry" }, { status: 500 });
  }
}
