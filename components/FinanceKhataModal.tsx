"use client";

import React, { useState, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  Phone,
  MessageCircle,
  FileText,
  MessageSquare,
  X,
  Plus,
  CheckCircle2,
  Printer,
  Landmark,
} from "lucide-react";
import { usePrivacy } from "./PrivacyContext";

export interface FinanceKhataCustomer {
  id: string;
  name: string;
  phone: string;
  address?: string;
}

interface FinanceKhataModalProps {
  customer: FinanceKhataCustomer | null;
  isOpen: boolean;
  onClose: () => void;
  onSelectLoanToPay?: (loan: any) => void;
  onDataChanged?: () => void;
}

/**
 * Pure Gold & Silver Finance Customer Khata Modal.
 * Strictly isolated from Showroom Sales / Udhari / Advance records:
 * queries ONLY /api/finance/customers/[id] and collects payments via /api/finance/payments.
 */
export default function FinanceKhataModal({
  customer,
  isOpen,
  onClose,
  onSelectLoanToPay,
}: FinanceKhataModalProps) {
  const { maskINR } = usePrivacy();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);

  const [summary, setSummary] = useState<{
    activeLoansCount: number;
    closedLoansCount: number;
    totalOriginalPrincipalRupees: number;
    totalOutstandingPrincipalRupees: number;
    totalAccruedInterestRupees: number;
    totalOutstandingDueRupees: number;
    totalPaidRupees: number;
  } | null>(null);
  const [activeLoans, setActiveLoans] = useState<any[]>([]);
  const [closedLoans, setClosedLoans] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [isReportOpen, setIsReportOpen] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  const showToast = (msg: string) => {
    setSuccessMsg(msg);
    setTimeout(() => setSuccessMsg(null), 3500);
  };

  const fetchFinanceKhata = useCallback(async () => {
    if (!customer?.id) return;
    try {
      setLoading(true);
      setError(null);
      const res = await fetch(`/api/finance/customers/${encodeURIComponent(customer.id)}`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load Gold Finance statement");
      }
      setSummary(data.summary || null);
      setActiveLoans(data.activeLoans || []);
      setClosedLoans(data.closedLoans || []);
      setPayments(data.payments || []);
    } catch (err: any) {
      setError(err.message || "Failed to load Gold Finance statement");
    } finally {
      setLoading(false);
    }
  }, [customer]);

  useEffect(() => {
    if (isOpen && customer?.id) {
      fetchFinanceKhata();
    }
  }, [isOpen, customer, fetchFinanceKhata]);

  if (!isOpen || !customer || !mounted) return null;

  const initials = customer.name
    ? customer.name
        .trim()
        .split(" ")
        .map((n) => n[0])
        .slice(0, 2)
        .join("")
        .toUpperCase()
    : "GF";

  const cleanPhone = (customer.phone || "").replace(/\D/g, "");
  const allLoans = [...activeLoans, ...closedLoans];

  // Build pure Gold Finance chronological ledger entries (Loans Issued + Accrued Interest vs Receipts Paid)
  const rawEvents: Array<{
    id: string;
    type: "gave" | "got";
    amountRupees: number;
    date: string;
    title: string;
    subtitle: string;
  }> = [];

  for (const loan of allLoans) {
    const itemName = loan.pledgedItems?.[0]?.description || "Gold/Silver Ornament";
    const wt = loan.totalPledgedGrossWeight ? `${loan.totalPledgedGrossWeight}g` : "";
    rawEvents.push({
      id: `fl_${loan.id || loan._id}`,
      type: "gave",
      amountRupees: loan.originalPrincipalRupees || 0,
      date: loan.mortgageDate || loan.createdAt,
      title: `Girvi Loan ${loan.loanNumber} • ${itemName}${wt ? ` (${wt})` : ""}`,
      subtitle: `Principal @ ${loan.monthlyRate || 2}%/mo${loan.totalAccruedInterestRupees ? ` • Accrued Interest: ₹${Math.round(loan.totalAccruedInterestRupees).toLocaleString("en-IN")}` : ""}`,
    });
  }

  for (const pay of payments) {
    const loanNum = pay.loanId?.loanNumber || "Loan";
    rawEvents.push({
      id: `fp_${pay.id || pay._id}`,
      type: "got",
      amountRupees: pay.totalAmountRupees || 0,
      date: pay.paymentDate || pay.createdAt,
      title: `Receipt ${pay.receiptNumber} (${loanNum})`,
      subtitle: `व्याज: ₹${Math.round(pay.interestAppliedRupees || 0).toLocaleString("en-IN")} + मुद्दल: ₹${Math.round(pay.principalAppliedRupees || 0).toLocaleString("en-IN")} • ${(pay.paymentMethod || "cash").toUpperCase()}`,
    });
  }

  rawEvents.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const totalDue = Math.round(summary?.totalOutstandingDueRupees || 0);
  const totalRemPrin = Math.round(summary?.totalOutstandingPrincipalRupees || 0);
  const totalUnpaidInt = Math.round(summary?.totalAccruedInterestRupees || 0);
  const totalPaid = Math.round(summary?.totalPaidRupees || 0);

  const waReminderLink = `https://wa.me/${cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone}?text=${encodeURIComponent(
    `Namaste ${customer.name} ji! 🙏\n\nGreetings from *Siddheshwar Jewellers & Finance*.\nYour current *Gold/Silver Girvi Balance*:\n- Remaining Principal (मुद्दल): ₹${totalRemPrin.toLocaleString("en-IN")}\n- Unpaid Interest (व्याज): ₹${totalUnpaidInt.toLocaleString("en-IN")}\n- *Total Due (एकूण बाकी): ₹${totalDue.toLocaleString("en-IN")}*\n\n📍 Siddheshwar Jewellers, Visapur\n📞 +91 8329465301`
  )}`;

  const handleSms = () => {
    const text = `Namaste ${customer.name} ji! Your Gold Finance pending due at Siddheshwar Jewellers is Rs. ${totalDue.toLocaleString("en-IN")} (Principal Rs.${totalRemPrin.toLocaleString("en-IN")} + Interest Rs.${totalUnpaidInt.toLocaleString("en-IN")}).`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text);
      showToast("Finance SMS text copied!");
    }
    window.open(`sms:${cleanPhone}?body=${encodeURIComponent(text)}`, "_blank");
  };

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 backdrop-blur-md overflow-hidden p-0 sm:p-4"
    >
      <div className="relative flex flex-col w-full h-[100dvh] sm:h-[90dvh] sm:max-w-2xl sm:rounded-2xl border border-luxury-gold/30 bg-[#0f0f12] text-white shadow-2xl overflow-hidden">
        {/* Top Header */}
        <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#141419] px-3 sm:px-4 py-3 shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="flex items-center gap-1.5 h-9 px-2.5 sm:px-3 rounded-xl border border-luxury-gold/40 bg-luxury-gold/15 text-luxury-gold-bright hover:bg-luxury-gold hover:text-black active:scale-95 transition font-bold text-xs shrink-0"
              title="Back to Gold Finance"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Back</span>
            </button>

            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-500/20 border border-amber-400/50 text-amber-300 font-bold text-sm shrink-0">
              {initials}
            </div>

            <div className="min-w-0">
              <h3 className="font-bold text-sm sm:text-base text-white truncate flex items-center gap-1.5 flex-wrap">
                <span>{customer.name}</span>
                <span className="rounded bg-amber-500/20 border border-amber-500/40 px-2 py-0.5 text-[10px] font-bold text-amber-300 inline-flex items-center gap-1">
                  <Landmark className="h-3 w-3" /> Gold Finance Only
                </span>
              </h3>
              <p className="text-[11px] text-neutral-400 font-mono truncate">
                📞 {customer.phone} • {customer.address || "Visapur"}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {cleanPhone && (
              <a
                href={`tel:${cleanPhone}`}
                className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-white hover:bg-white/[0.12] hover:text-emerald-400 transition"
                title="Call customer"
              >
                <Phone className="h-4 w-4" />
              </a>
            )}
            <button
              onClick={onClose}
              className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/[0.06] text-neutral-400 hover:text-white hover:bg-white/[0.12] transition"
              title="Close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {successMsg && (
          <div className="bg-emerald-600/90 text-white text-xs font-bold py-2 px-4 text-center flex items-center justify-center gap-2">
            <CheckCircle2 className="h-4 w-4" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Quick Actions Bar */}
        <div className="grid grid-cols-3 border-b border-white/[0.08] bg-[#17171e] text-center text-xs shrink-0">
          <button
            onClick={() => setIsReportOpen(true)}
            className="flex flex-col items-center justify-center gap-1 py-2.5 px-2 hover:bg-white/[0.04] transition border-r border-white/[0.06]"
          >
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-white/[0.08] text-white">
              <FileText className="h-4 w-4 text-amber-400" />
            </div>
            <span className="text-[11px] font-semibold text-neutral-200">Girvi Statement</span>
          </button>

          <a
            href={waReminderLink}
            target="_blank"
            rel="noopener noreferrer"
            className="flex flex-col items-center justify-center gap-1 py-2.5 px-2 hover:bg-white/[0.04] transition border-r border-white/[0.06]"
          >
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#25D366]/20 text-[#25D366]">
              <MessageCircle className="h-4 w-4" />
            </div>
            <span className="text-[11px] font-semibold text-[#25D366]">WhatsApp Due</span>
          </a>

          <button
            onClick={handleSms}
            className="flex flex-col items-center justify-center gap-1 py-2.5 px-2 hover:bg-white/[0.04] transition"
          >
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-white/[0.08] text-cyan-400">
              <MessageSquare className="h-4 w-4" />
            </div>
            <span className="text-[11px] font-semibold text-neutral-200">SMS</span>
          </button>
        </div>

        {/* Pure Finance Balance Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 px-4 py-2.5 bg-black/40 border-b border-white/[0.06] text-xs font-mono shrink-0">
          <div>
            <span className="text-[10px] uppercase font-bold text-neutral-400 block">शिल्लक मुद्दल</span>
            <span className="font-bold text-amber-300">{maskINR(totalRemPrin)}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-neutral-400 block">शिल्लक व्याज</span>
            <span className="font-bold text-rose-300">{maskINR(totalUnpaidInt)}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase font-bold text-neutral-400 block">एकूण जमा</span>
            <span className="font-bold text-emerald-400">{maskINR(totalPaid)}</span>
          </div>
          <div className="text-right">
            <span className="text-[10px] uppercase font-bold text-neutral-400 block">एकूण बाकी</span>
            <span className={`font-bold text-sm ${totalDue > 0 ? "text-rose-400" : "text-emerald-400"}`}>
              {maskINR(totalDue)}
            </span>
          </div>
        </div>

        {/* Active Girvi Loans Quick Collection Strip */}
        {activeLoans.length > 0 && (
          <div className="px-4 py-2.5 bg-[#131318] border-b border-white/[0.06] space-y-1.5 shrink-0">
            <span className="text-[10px] font-bold uppercase tracking-wider text-luxury-gold block">
              Active Girvi Accounts ({activeLoans.length}) — Select to Collect Interest/Principal
            </span>
            <div className="flex flex-wrap gap-2">
              {activeLoans.map((l) => (
                <button
                  key={l.id || l._id}
                  type="button"
                  onClick={() => {
                    onClose();
                    if (onSelectLoanToPay) onSelectLoanToPay(l);
                  }}
                  className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 px-3 py-1.5 text-left transition"
                >
                  <div className="text-[11px] font-mono">
                    <span className="font-bold text-white block">
                      {l.loanNumber} • {l.pledgedItems?.[0]?.description || "Ornaments"}
                    </span>
                    <span className="text-[10px] text-neutral-300">
                      Due: <strong className="text-emerald-300">{maskINR(Math.round(l.totalDueRupees || 0))}</strong>{" "}
                      ({l.monthlyRate}%/mo)
                    </span>
                  </div>
                  <span className="rounded-lg bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white">
                    जमा करा
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Ledger Column Headers */}
        <div className="grid grid-cols-12 gap-2 px-4 py-2 border-b border-white/[0.08] bg-[#141419] text-[11px] font-bold uppercase tracking-wider text-neutral-400 shrink-0">
          <div className="col-span-6 text-left">Girvi Entry / Receipt</div>
          <div className="col-span-3 text-right text-rose-400">Loan Given</div>
          <div className="col-span-3 text-right text-emerald-400">Paid Received</div>
        </div>

        {/* Pure Finance Ledger Body */}
        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.06] bg-[#0c0c0e]">
          {loading ? (
            <div className="py-16 text-center text-neutral-500">
              <div className="inline-block h-6 w-6 rounded-full border-2 border-luxury-gold border-t-transparent animate-spin mb-2" />
              <p className="text-xs">Loading Gold Finance statement...</p>
            </div>
          ) : error ? (
            <div className="py-12 px-4 text-center text-rose-400 text-xs">{error}</div>
          ) : rawEvents.length === 0 ? (
            <div className="py-16 text-center text-neutral-500 text-xs">
              No Gold or Silver Finance loans recorded yet for this customer.
            </div>
          ) : (
            rawEvents.map((ev) => (
              <div
                key={ev.id}
                className="grid grid-cols-12 gap-2 items-center px-4 py-3 hover:bg-white/[0.02] transition-colors"
              >
                <div className="col-span-6 min-w-0 pr-1">
                  <p className="text-xs font-semibold text-neutral-200 truncate">{ev.title}</p>
                  <p className="text-[10px] text-neutral-400 truncate mt-0.5">{ev.subtitle}</p>
                  <p className="text-[10px] font-mono text-neutral-500 mt-0.5">
                    {new Date(ev.date).toLocaleDateString("en-IN", {
                      day: "2-digit",
                      month: "short",
                      year: "numeric",
                    })}
                  </p>
                </div>
                <div className="col-span-3 text-right font-mono text-sm font-bold text-rose-400">
                  {ev.type === "gave" ? maskINR(ev.amountRupees) : "—"}
                </div>
                <div className="col-span-3 text-right font-mono text-sm font-bold text-emerald-400">
                  {ev.type === "got" ? maskINR(ev.amountRupees) : "—"}
                </div>
              </div>
            ))
          )}
        </div>

        {/* Bottom Action Bar */}
        <div className="flex items-center justify-between gap-3 p-3 sm:p-4 bg-[#141419] border-t border-white/[0.08] shrink-0">
          {activeLoans.length > 0 && onSelectLoanToPay ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onSelectLoanToPay(activeLoans[0]);
              }}
              className="flex-1 flex items-center justify-center gap-2 rounded-xl bg-[#00a86b] hover:bg-[#00915c] active:scale-[0.98] py-3 px-4 text-white font-bold text-xs sm:text-sm tracking-wider uppercase shadow-lg shadow-emerald-950/40 transition"
            >
              <Plus className="h-4 w-4 stroke-[3]" />
              <span>Collect Payment (व्याज प्रथम जमा करा)</span>
            </button>
          ) : (
            <div className="flex-1 text-center text-xs text-emerald-400 font-semibold">
              All Finance Loans Cleared ✅
            </div>
          )}
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 px-4 py-3 text-xs font-bold text-neutral-200 transition"
          >
            Close
          </button>
        </div>
      </div>

      {/* Printable Finance Statement Sub-Modal */}
      {isReportOpen && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center p-3 bg-black/85 backdrop-blur-md">
          <div className="relative w-full max-w-xl max-h-[92dvh] flex flex-col rounded-2xl border border-white/10 bg-white text-black shadow-2xl p-6 overflow-hidden">
            <div className="flex items-center justify-between border-b pb-3 mb-4">
              <div>
                <h3 className="font-serif font-bold text-base text-neutral-900">
                  SIDDHESHWAR JEWELLERS &amp; FINANCE
                </h3>
                <p className="text-xs text-neutral-600">Gold Finance Statement (गहाण खातेवही)</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => window.print()}
                  className="flex items-center gap-1.5 rounded-lg bg-neutral-900 text-white px-3 py-1.5 text-xs font-bold hover:bg-neutral-800 transition"
                >
                  <Printer className="h-3.5 w-3.5" />
                  <span>Print / PDF</span>
                </button>
                <button onClick={() => setIsReportOpen(false)} className="text-neutral-500 hover:text-black p-1">
                  <X className="h-5 w-5" />
                </button>
              </div>
            </div>

            <div className="rounded-xl bg-neutral-100 p-3 mb-3 text-xs flex justify-between">
              <div>
                <p className="font-bold text-neutral-900">{customer.name}</p>
                <p className="text-neutral-600 font-mono">📞 {customer.phone}</p>
                <p className="text-neutral-600">📍 {customer.address || "Visapur"}</p>
              </div>
              <div className="text-right">
                <p className="text-neutral-500 text-[11px]">Finance Balance Due</p>
                <p className="font-mono text-lg font-bold text-rose-600">{maskINR(totalDue)}</p>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto border rounded-lg text-xs">
              <table className="w-full text-left">
                <thead className="bg-neutral-100 border-b font-bold text-neutral-700">
                  <tr>
                    <th className="p-2">Date</th>
                    <th className="p-2">Loan / Receipt</th>
                    <th className="p-2 text-right text-rose-600">Loan Given</th>
                    <th className="p-2 text-right text-emerald-600">Paid</th>
                  </tr>
                </thead>
                <tbody className="divide-y text-[11px]">
                  {rawEvents.map((e) => (
                    <tr key={e.id}>
                      <td className="p-2 font-mono whitespace-nowrap">
                        {new Date(e.date).toLocaleDateString("en-IN", {
                          day: "2-digit",
                          month: "short",
                          year: "2-digit",
                        })}
                      </td>
                      <td className="p-2">{e.title}</td>
                      <td className="p-2 text-right font-mono font-bold text-rose-600">
                        {e.type === "gave" ? maskINR(e.amountRupees) : "—"}
                      </td>
                      <td className="p-2 text-right font-mono font-bold text-emerald-600">
                        {e.type === "got" ? maskINR(e.amountRupees) : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
}
