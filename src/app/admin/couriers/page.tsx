"use client";
import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { QRCodeSVG } from "qrcode.react";
import { supabase, supabaseAdmin } from "@/lib/supabase";
import { getAdminRole, clearAdminRole, type AdminRole } from "@/lib/admin-auth";
import AdminNav from "@/components/AdminNav";
import { getBatteryLabels, getBatteryWeeklyPrice, getWeeklyPrice, getDepositAmount, resolveDeposit, calculateDebtSince, calculateDebtLedger, type DebtLedger, type RecalcPaymentInput, BATTERY_OPTIONS, DEBT_PENALTY_PER_DAY, batteryAmountForLedger, computePaymentPeriods, computePaidThrough, isPenaltyPayment, getScooterWeeklyPrice, getCityScooterWeeklyPrice, type TariffChange, type TariffInput, applyLedgerReset } from "@/lib/pricing";
import { storagePublicUrl } from "@/lib/env";

type Courier = {
  id: string;
  full_name: string;
  phone: string;
  email: string | null;
  city: string | null;
  status: string | null;
  contract_signed_at: string | null;
  contract_pdf_url: string | null;
  tax_id: string | null;
  passport_series: string | null;
  address: string | null;
  weekly_price: number | null;
  rental_type: string | null;
  deposit_amount: number | null;
  scooter_model: string | null;
  created_at: string;
  subscription_start_date: string | null;
  return_pdf_url: string | null;
  return_signed_at: string | null;
  debt_since: string | null;
  debt_amount: number | null;
  debt_auto: boolean | null;
  // Коли востаннє анульовано борг (здача скутера) — леджер рахує лише після цього.
  ledger_reset_at?: string | null;
  no_penalty: boolean | null;
  registration_step: number | null;
  registration_attempts: number | null;
  battery_types: string[] | null;
  telegram_chat_id: number | null;
  telegram_connected_at: string | null;
  deleted_at: string | null;
  admin_comment: string | null;
  paused_from: string | null;
  paused_until: string | null;
};

const STATUS_LABELS: Record<string, { label: string; color: string }> = {
  active:   { label: "Активний",  color: "bg-green-100 text-green-700" },
  pending:  { label: "Очікує",    color: "bg-yellow-100 text-yellow-700" },
  inactive: { label: "Неактивний",color: "bg-slate-100 text-slate-500" },
  debtor:   { label: "Боржник",   color: "bg-red-100 text-red-700" },
};

const REGISTRATION_STEP_LABELS: Record<number, string> = {
  1: "контактні дані",
  2: "документи",
  3: "очікує оплату",
};

type SubInfo = { id: string; expires_at: string; paid_at: string | null; amount: number };
type ScooterOption = { id: string; name: string; city: string | null; courier_id: string | null };
type PaymentRecord = { id: string; amount: number; deposit: number | null; battery_amount: number | null; wayforpay_id: string | null; status: string | null; created_at: string; type?: string | null };

function weeksWord(n: number): string {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "тиждень";
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return "тижні";
  return "тижнів";
}

function daysWord(n: number): string {
  const mod10 = n % 10, mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "день";
  if (mod10 >= 2 && mod10 <= 4 && !(mod100 >= 12 && mod100 <= 14)) return "дні";
  return "днів";
}

// Ті самі підписи статусу, що й у Telegram-боті (STATUS_LABELS у
// src/lib/courier-bot.ts) — щоб прев'ю бота в адмінці виглядало так само,
// як бачить курʼєр.
const STATUS_LABELS_UA: Record<string, string> = {
  active: "✅ Активний",
  pending: "⏳ Очікує першої оплати",
  inactive: "💤 Неактивний (скутер здано)",
  debtor: "⚠️ Боржник",
};

type RentalPeriod = {
  id: string;
  city: string | null;
  scooter_model: string | null;
  battery_types: string[] | null;
  weekly_price: number | null;
  contract_signed_at: string | null;
  started_at: string;
  ended_at: string | null;
  debt_written_off?: number | null;
};

// Жива (не застаріла) сума боргу: якщо борг рахується автоматично
// (debt_auto !== false) — рахуємо наживо, пропорційно дням прострочення,
// а не читаємо збережене couriers.debt_amount (воно оновлюється лише раз
// на день щоденним cron-ом або вручну, тож може відставати). Якщо адмін
// вручну зафіксував суму (debt_auto === false) — довіряємо збереженому
// значенню.
function isPaused(c: Courier): boolean {
  return !!c.paused_from;
}

type TariffChangeRow = TariffChange & { id?: string };

// Тариф курʼєра разом з історією змін (tariff_changes): минулі дні
// рахуються за тарифом, що діяв тоді, а не за поточним.
function tariffInput(c: Courier, changes?: TariffChangeRow[]): TariffInput {
  return changes && changes.length > 0 ? { current: getWeeklyPrice(c), changes } : getWeeklyPrice(c);
}

function liveDebtAmount(c: Courier, payments: RecalcPaymentInput[], changes?: TariffChangeRow[]): number | null {
  // На паузі борг не рахується наживо (і cron не чіпає debt_since/debt_amount) —
  // показуємо лише те, що вже було зафіксовано до паузи.
  if (isPaused(c)) return c.debt_amount ?? null;
  if (c.status !== "debtor" || !c.debt_since) return c.debt_amount ?? null;
  if (c.debt_auto === false) return c.debt_amount ?? null;
  // Єдина формула боргу в усій системі: Нараховано (дні оренди × денна
  // ставка, від дати старту підписки) − Оплачено (історія платежів) + Пеня.
  const r = applyLedgerReset(payments, c.subscription_start_date, c.ledger_reset_at);
  return calculateDebtLedger(tariffInput(c, changes), r.start, null, r.payments, !!c.no_penalty, resolveDeposit(c, true)).totalOwed;
}

// Скільки повних тижнів наперед оплачено, рахуючи від зараз до expires_at
// (1 = оплачено лише поточний тиждень, 2+ = є оплата наперед).
function weeksAheadPaid(expiresAt: string): number {
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (diffMs <= 0) return 0;
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24 * 7));
}

// Розбиває суму оренди на тижні+дні+залишок за денним тарифом
// (weeklyPrice/7). Якщо сума не ділиться рівно — залишок (менший за
// ціну одного дня) повертається окремо, а не округлюється в зайвий день.
// Використовується і для відображення історії платежів, і в панелі
// готівкової оплати (щоб адмін бачив те саме до збереження).
function breakdownRentDays(amount: number, weeklyPrice: number): { weeks: number; days: number; leftover: number; dayRate: number } {
  const dayRate = weeklyPrice > 0 ? weeklyPrice / 7 : 0;
  if (dayRate <= 0 || amount <= 0) {
    return { weeks: 0, days: 0, leftover: Math.max(0, Math.round(amount)), dayRate };
  }
  const totalDays = Math.floor(amount / dayRate + 1e-9);
  const weeks = Math.floor(totalDays / 7);
  const days = totalDays % 7;
  const leftover = Math.round(amount - totalDays * dayRate);
  return { weeks, days, leftover, dayRate };
}

function formatRentDaysBreakdown(amount: number, weeklyPrice: number): string {
  const { weeks, days, leftover, dayRate } = breakdownRentDays(amount, weeklyPrice);
  const parts: string[] = [];
  if (weeks > 0) parts.push(`${weeks} ${weeksWord(weeks)}`);
  if (days > 0) parts.push(`${days} ${daysWord(days)}`);
  const base = parts.length > 0 ? `Проплачено: ${parts.join(" ")}` : "Проплачено: менше дня";
  const leftoverText = leftover > 0 ? ` · залишок ${leftover} грн` : "";
  const dayRateText = dayRate > 0 ? ` · ≈${Math.round(dayRate)} грн/день` : "";
  return `${base}${leftoverText}${dayRateText}`;
}

export default function AdminCouriersPage() {
  const router = useRouter();
  const [couriers, setCouriers] = useState<Courier[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [cityFilter, setCityFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [rentalTypeFilter, setRentalTypeFilter] = useState("all");
  const [telegramFilter, setTelegramFilter] = useState("all");
  const [showTrash, setShowTrash] = useState(false);
  const [selected, setSelected] = useState<Courier | null>(null);
  const [showReturnQR, setShowReturnQR] = useState(false);
  // Одноразовий токен для QR здачі з актом (діє 30 хв) — без нього посилання /return не працює.
  const [returnToken, setReturnToken] = useState<string | null>(null);
  const [showReturnOptions, setShowReturnOptions] = useState(false);
  const [returnLoading, setReturnLoading] = useState(false);
  const [deletingIncomplete, setDeletingIncomplete] = useState(false);
  const [deletingCourier, setDeletingCourier] = useState(false);
  const [restoringCourier, setRestoringCourier] = useState(false);
  const [cashPaymentLoading, setCashPaymentLoading] = useState(false);
  const [showCashDatePicker, setShowCashDatePicker] = useState(false);
  const [cashPaymentDate, setCashPaymentDate] = useState("");
  const [cashRentAmount, setCashRentAmount] = useState("");
  const [cashDepositAmount, setCashDepositAmount] = useState("");
  const [cashPenaltyAmount, setCashPenaltyAmount] = useState("");
  const [sendingInviteSms, setSendingInviteSms] = useState(false);
  const [cashTariff, setCashTariff] = useState("");
  const [cashPreviewLoading, setCashPreviewLoading] = useState(false);
  const [issueBatteryId, setIssueBatteryId] = useState("");
  const [pauseFromDate, setPauseFromDate] = useState("");
  const [pauseToDate, setPauseToDate] = useState("");
  // Чернетки для дат, які не зберігаються в БД автоматично по onChange (щоб
  // гортання нативного календаря стрілочками/коліщатком не перезаписувало
  // збережену дату) — зберігаються лише по явному кліку на "OK".
  const [pendingDates, setPendingDates] = useState<Record<string, string>>({});
  // Борг, відновлений з повної історії платежів (а не з couriers.debt_amount
  // чи subscriptions.expires_at, які могли бути неправильно обнулені
  // частковою оплатою) — показуємо лише за запитом, нічого не змінюємо, поки
  // адмін явно не натисне "Застосувати".
  const [recalcResult, setRecalcResult] = useState<DebtLedger | null>(null);
  const [botPreview, setBotPreview] = useState<{
    status: string;
    paused?: boolean;
    pausedUntil?: string | null;
    expiresAt: string | null;
    weeklyPrice: number;
    debt: { rentDays: number; rentOwed: number; penaltyDays: number; penalty: number; total: number } | null;
    quote: { scooterAmount: number; batteryAmount: number; penalty: number; penaltyDays: number; deposit: number; total: number };
  } | null>(null);
  const [botPreviewLoading, setBotPreviewLoading] = useState(false);
  const [telegramPrompt, setTelegramPrompt] = useState<{ name: string; phone: string; botUsername: string; amount: number } | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const [docFiles, setDocFiles] = useState<Record<string, string>>({});
  const [docFilesLoading, setDocFilesLoading] = useState(false);
  const [subsByCourier, setSubsByCourier] = useState<Record<string, SubInfo>>({});
  const [courierPayments, setCourierPayments] = useState<PaymentRecord[]>([]);
  const [courierPaymentsLoading, setCourierPaymentsLoading] = useState(false);
  // Платежі ВСІХ кур'єрів одним запитом (на відміну від courierPayments, яка
  // довантажує детально лише вибраного) — потрібні, щоб рахувати "Борг" у
  // таблиці списку по тій самій єдиній формулі (calculateDebtLedger), а не
  // лише на картці вибраного кур'єра.
  const [paymentsByCourier, setPaymentsByCourier] = useState<Record<string, RecalcPaymentInput[]>>({});
  const [tariffChangesByCourier, setTariffChangesByCourier] = useState<Record<string, TariffChangeRow[]>>({});
  const [newTariffDate, setNewTariffDate] = useState("");
  const [newTariffOld, setNewTariffOld] = useState("");
  const [rentalHistory, setRentalHistory] = useState<RentalPeriod[]>([]);
  const [rentalHistoryLoading, setRentalHistoryLoading] = useState(false);
  const [courierScooter, setCourierScooter] = useState<{
    id: string;
    name: string;
    model: string | null;
    gps_sim_phone: string | null;
    gps_locked: boolean | null;
    gps_locked_at: string | null;
    gps_last_ack_at: string | null;
    gps_last_ack_text: string | null;
  } | null>(null);
  const [courierScooterLoading, setCourierScooterLoading] = useState(false);
  const [gpsActionLoading, setGpsActionLoading] = useState(false);
  const [allScooters, setAllScooters] = useState<ScooterOption[]>([]);
  const [scooterAssignDraft, setScooterAssignDraft] = useState("");
  const [scooterAssignLoading, setScooterAssignLoading] = useState(false);

  const [role, setRole] = useState<AdminRole | null>(null);

  useEffect(() => {
    async function init() {
      const r = getAdminRole();
      if (!r) {
        router.push("/admin");
        return;
      }
      setRole(r);
      const list = await loadCouriers();
      const openId = new URLSearchParams(window.location.search).get("open");
      if (openId) {
        const target = list.find((c) => c.id === openId);
        if (target) selectCourier(target);
      }
    }
    init();
  }, []);

  // Перераховує борг з повної історії платежів щоразу, як відкрили картку
  // кур'єра (і коли його платежі довантажились) — так блок завжди актуальний,
  // без окремої кнопки.
  useEffect(() => {
    function recomputeDebt() {
      // Рахуємо і показуємо борг лише для боржників (і для вже повернутих
      // курʼєрів — підбити фінальний розрахунок), щоб картка не показувала
      // суму, якої немає в телеграм-боті (бот теж показує борг лише
      // боржникам: status === "debtor").
      const relevant = selected && (selected.status === "debtor" || selected.status === "inactive");
      if (!relevant || !selected || courierPaymentsLoading) {
        setRecalcResult(null);
        return;
      }
      const r = applyLedgerReset(courierPayments, selected.subscription_start_date, selected.ledger_reset_at);
      setRecalcResult(calculateDebtLedger(
        tariffInput(selected, tariffChangesByCourier[selected.id]),
        r.start,
        selected.status === "inactive" ? selected.return_signed_at : null,
        r.payments,
        !!selected.no_penalty,
        resolveDeposit(selected, true)
      ));
    }
    recomputeDebt();
  }, [selected, courierPayments, courierPaymentsLoading, tariffChangesByCourier]);

  async function loadCouriers() {
    setLoading(true);
    const { data } = await supabase
      .from("couriers")
      .select("*")
      .order("created_at", { ascending: false });
    setCouriers(data || []);

    const { data: subs } = await supabase
      .from("subscriptions")
      .select("id, courier_id, expires_at, paid_at, amount")
      .eq("status", "active");
    const map: Record<string, SubInfo> = {};
    (subs || []).forEach((s) => {
      map[s.courier_id] = { id: s.id, expires_at: s.expires_at, paid_at: s.paid_at, amount: s.amount };
    });
    setSubsByCourier(map);

    const { data: allPayments } = await supabase
      .from("payments")
      .select("courier_id, amount, deposit, battery_amount, status, created_at, type")
      .in("status", ["success", "failed"]);
    const paymentsMap: Record<string, RecalcPaymentInput[]> = {};
    (allPayments || []).forEach((p) => {
      (paymentsMap[p.courier_id] ??= []).push(p);
    });
    setPaymentsByCourier(paymentsMap);

    // Історія змін тарифу (якщо таблиці ще немає — просто порожньо).
    const { data: tariffRows } = await supabase
      .from("tariff_changes")
      .select("id, courier_id, effective_from, old_price, new_price")
      .order("effective_from", { ascending: true });
    const tariffMap: Record<string, TariffChangeRow[]> = {};
    (tariffRows || []).forEach((r: TariffChangeRow & { courier_id: string }) => {
      (tariffMap[r.courier_id] ??= []).push({ id: r.id, effective_from: r.effective_from, old_price: Number(r.old_price), new_price: Number(r.new_price) });
    });
    setTariffChangesByCourier(tariffMap);

    // Автоматично "натискаємо Застосувати" для всіх боржників: якщо
    // збережені борг / "боржник з" розходяться з тим, що зараз рахує
    // леджер з історії платежів, — одразу записуємо свіжі значення (те
    // саме, що робить щоденний cron debtor-check, тільки без чекання до
    // ранку). Не чіпаємо: суму, зафіксовану адміном вручну (debt_auto ===
    // false), курʼєрів на паузі й у кошику, і статус (лише суму й дату).
    const debtorPatches: { id: string; patch: Partial<Courier> }[] = [];
    for (const c of (data || []) as Courier[]) {
      if (c.status !== "debtor" || c.debt_auto === false || c.deleted_at || isPaused(c)) continue;
      const r = applyLedgerReset(paymentsMap[c.id] || [], c.subscription_start_date, c.ledger_reset_at);
      const ledger = calculateDebtLedger(tariffInput(c, tariffMap[c.id]), r.start, null, r.payments, !!c.no_penalty, resolveDeposit(c, true));
      if (ledger.daysLate <= 0) continue;
      const debtSince = calculateDebtSince(ledger.paidThroughDate).toISOString();
      const sameSince = (c.debt_since || "").slice(0, 10) === debtSince.slice(0, 10);
      if (c.debt_amount === ledger.totalOwed && sameSince && c.debt_auto === true) continue;
      debtorPatches.push({ id: c.id, patch: { debt_amount: ledger.totalOwed, debt_since: debtSince, debt_auto: true } });
    }
    if (debtorPatches.length > 0) {
      const applied: Record<string, Partial<Courier>> = {};
      for (const { id, patch } of debtorPatches) {
        const { error } = await supabase.from("couriers").update(patch).eq("id", id);
        if (error) console.error("auto-apply debt failed", id, error);
        else applied[id] = patch;
      }
      setCouriers(prev => prev.map(c => applied[c.id] ? ({ ...c, ...applied[c.id] } as Courier) : c));
      setSelected(prev => prev && applied[prev.id] ? ({ ...prev, ...applied[prev.id] } as Courier) : prev);
    }

    const { data: scootersData } = await supabase
      .from("scooters")
      .select("id, name, city, courier_id")
      .order("name", { ascending: true });
    setAllScooters(scootersData || []);

    setLoading(false);
    return data || [];
  }

  // Підтягує той самий розрахунок боргу й суми до оплати, який курʼєр бачить
  // у Telegram-боті (/api/admin/bot-preview, рахує за тими самими формулами,
  // що й src/lib/courier-bot.ts) — щоб адмін бачив у картці точно те саме,
  // що бот фактично пише курʼєру, не відкриваючи сам бот.
  async function loadBotPreview(courierId: string) {
    setBotPreview(null);
    setBotPreviewLoading(true);
    try {
      const res = await fetch("/api/admin/bot-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId }),
      });
      const data = await res.json();
      if (data.success) setBotPreview(data);
    } catch (e) {
      console.error("bot-preview failed", e);
    } finally {
      setBotPreviewLoading(false);
    }
  }

  // Підтягує історію періодів оренди (скутер/акумулятор) курʼєра з
  // rental_periods — ту саму таблицю й дані, що показує команда
  // "🛵 Історія оренди" в Telegram-боті (src/lib/courier-bot.ts).
  async function loadRentalHistory(courierId: string) {
    setRentalHistory([]);
    setRentalHistoryLoading(true);
    try {
      const { data, error } = await supabase
        .from("rental_periods")
        .select("*")
        .eq("courier_id", courierId)
        .order("started_at", { ascending: false });
      if (error) {
        console.error("loadRentalHistory failed", error);
        return;
      }
      setRentalHistory(data || []);
    } finally {
      setRentalHistoryLoading(false);
    }
  }

  // Знаходить скутер, прив'язаний до цього кур'єра через scooters.courier_id —
  // це поле ніде в коді автоматично не виставляється й не очищується (лише
  // вручну в Supabase), тому якщо воно не заповнене чи застаріле, скутер тут
  // просто не знайдеться.
  async function loadCourierScooter(courierId: string) {
    setCourierScooter(null);
    setCourierScooterLoading(true);
    try {
      const { data } = await supabase
        .from("scooters")
        .select("id, name, model, gps_sim_phone, gps_locked, gps_locked_at, gps_last_ack_at, gps_last_ack_text")
        .eq("courier_id", courierId)
        .maybeSingle();
      setCourierScooter(data || null);
    } finally {
      setCourierScooterLoading(false);
    }
  }

  // Прив'язує обраний скутер (за id) до цього кур'єра через scooters.courier_id —
  // це єдине місце в адмінці, де це поле можна виставити вручну. Якщо скутер
  // уже прив'язаний до іншого кур'єра, попереджає перед перепризначенням;
  // якщо в цього кур'єра вже був інший скутер — знімає прив'язку з нього,
  // щоб не лишалось двох скутерів на одному кур'єрі.
  async function assignScooterToCourier(courierId: string, scooterId: string) {
    const target = allScooters.find(s => s.id === scooterId);
    if (!target) return;
    if (target.courier_id && target.courier_id !== courierId) {
      const owner = couriers.find(c => c.id === target.courier_id);
      if (!confirm(`Скутер "${target.name}" вже прив'язаний до ${owner?.full_name || "іншого кур'єра"}. Перепризначити на цього кур'єра?`)) return;
    }
    setScooterAssignLoading(true);
    try {
      if (courierScooter && courierScooter.id !== scooterId) {
        await supabase.from("scooters").update({ courier_id: null }).eq("id", courierScooter.id);
      }
      const { error } = await supabase.from("scooters").update({ courier_id: courierId }).eq("id", scooterId);
      if (error) {
        alert(`Не вдалося прив'язати скутер: ${error.message}`);
        return;
      }
      setAllScooters(prev => prev.map(s => {
        if (s.id === scooterId) return { ...s, courier_id: courierId };
        if (courierScooter && s.id === courierScooter.id) return { ...s, courier_id: null };
        return s;
      }));
      setScooterAssignDraft("");
      await loadCourierScooter(courierId);
    } finally {
      setScooterAssignLoading(false);
    }
  }

  async function unassignScooterFromCourier() {
    if (!courierScooter) return;
    if (!confirm(`Відв'язати "${courierScooter.name}" від цього кур'єра?`)) return;
    setScooterAssignLoading(true);
    try {
      const { error } = await supabase.from("scooters").update({ courier_id: null }).eq("id", courierScooter.id);
      if (error) {
        alert(`Не вдалося відв'язати скутер: ${error.message}`);
        return;
      }
      setAllScooters(prev => prev.map(s => s.id === courierScooter.id ? { ...s, courier_id: null } : s));
      setCourierScooter(null);
    } finally {
      setScooterAssignLoading(false);
    }
  }

  async function blockCourierScooterGps() {
    if (!courierScooter) return;
    if (!confirm(`Заблокувати "${courierScooter.name}" по GPS? Переконайся, що скутер зараз НЕ в русі. SMS надішлеться автоматично через Android-шлюз.`)) return;
    setGpsActionLoading(true);
    const res = await fetch("/api/admin/gps-block", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scooterId: courierScooter.id }),
    });
    const data = await res.json();
    setGpsActionLoading(false);
    if (!data.success) {
      alert(`Не вдалося надіслати запит: ${data.error || "невідома помилка"}`);
      return;
    }
    setCourierScooter(prev => prev ? { ...prev, gps_locked: true, gps_locked_at: data.gpsLockedAt } : prev);
  }

  async function unblockCourierScooterGps() {
    if (!courierScooter) return;
    if (!confirm(`Розблокувати "${courierScooter.name}" по GPS? SMS надішлеться автоматично через Android-шлюз.`)) return;
    setGpsActionLoading(true);
    const res = await fetch("/api/admin/gps-unblock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scooterId: courierScooter.id }),
    });
    const data = await res.json();
    setGpsActionLoading(false);
    if (!data.success) {
      alert(`Не вдалося надіслати запит: ${data.error || "невідома помилка"}`);
      return;
    }
    setCourierScooter(prev => prev ? { ...prev, gps_locked: false, gps_locked_at: null } : prev);
  }

  function selectCourier(c: Courier | null) {
    setSelected(c);
    setShowReturnQR(false);
    setShowReturnOptions(false);
    setDocFiles({});
    setCourierPayments([]);
    setRentalHistory([]);
    setCourierScooter(null);
    setScooterAssignDraft("");
    setShowCashDatePicker(false);
    setPauseFromDate("");
    setPauseToDate("");
    setPendingDates({});
    setRecalcResult(null);
    if (c) {
      loadDocFiles(c.id);
      loadCourierPayments(c.id);
      loadBotPreview(c.id);
      loadRentalHistory(c.id);
      loadCourierScooter(c.id);
    }
  }

  // Перераховує "Оплата з" / "Оплата до" підписки кур'єра за тим самим
  // ланцюжком "+7 днів" по історії платежів (computePaymentPeriods) і знімає
  // борг. Викликається лише коли відредагований платіж — найостанніший
  // успішний платіж кур'єра: виправлення дати/суми щойно внесеної готівкової
  // оплати одразу узгоджує "Підписку" й статус Активний/Боржник, а не
  // лишається розсинхронізованим зі старою датою.
  // Перераховує підписку курʼєра ("Оплачено до") з УСІЄЇ історії успішних
  // платежів від дати старту підписки — та сама формула, що й у бекенді
  // (computePaidThrough, @/lib/pricing). Статус виставляється за фактом:
  // якщо оплачений період уже скінчився — "Боржник" (борг рахується наживо
  // з леджера), інакше — "Активний". Здані (неактивні) курʼєри статус не
  // змінюють. Раніше тут завжди ставився "Активний" і обнулявся борг, навіть
  // якщо перерахована дата вже в минулому.
  async function resyncSubscriptionFromPayments(courier: Courier, payments: PaymentRecord[], startOverride?: string | null) {
    const courierId = courier.id;
    // Оплати до здачі скутера (анульований борг) у поточну оренду не йдуть.
    const reset = applyLedgerReset(payments, startOverride !== undefined ? startOverride : courier.subscription_start_date, courier.ledger_reset_at);
    const subscriptionStart = reset.start;
    const successPayments = reset.payments
      .filter(p => p.status === "success" && !isPenaltyPayment(p))
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    if (successPayments.length === 0) return;

    const paidThrough = computePaidThrough(successPayments, tariffInput(courier, tariffChangesByCourier[courier.id]), courier.rental_type, subscriptionStart);
    if (!paidThrough) return;
    const last = successPayments[successPayments.length - 1];

    const newExpiresAt = paidThrough.toISOString();
    const newPaidAt = new Date(last.created_at).toISOString();
    const existingSubId = subsByCourier[courierId]?.id;

    if (existingSubId) {
      const { error } = await supabase
        .from("subscriptions")
        .update({ expires_at: newExpiresAt, paid_at: newPaidAt, amount: last.amount })
        .eq("id", existingSubId);
      if (error) {
        console.error("resyncSubscriptionFromPayments: subscription update failed", error);
        alert(`Не вдалося оновити підписку: ${error.message}`);
        return;
      }
    } else {
      const { error } = await supabase.from("subscriptions").insert({
        courier_id: courierId,
        amount: last.amount,
        status: "active",
        expires_at: newExpiresAt,
        paid_at: newPaidAt,
        wayforpay_id: `cash_${Date.now()}`,
      });
      if (error) {
        console.error("resyncSubscriptionFromPayments: subscription insert failed", error);
        alert(`Не вдалося створити підписку: ${error.message}`);
        return;
      }
    }

    setSubsByCourier(prev => ({
      ...prev,
      [courierId]: { id: existingSubId || prev[courierId]?.id || "", expires_at: newExpiresAt, paid_at: newPaidAt, amount: last.amount },
    }));

    if (courier.status === "inactive") return;

    const overdue = paidThrough.getTime() < Date.now();
    const statusPatch = overdue
      ? { status: "debtor", debt_since: calculateDebtSince(paidThrough).toISOString(), debt_amount: null, debt_auto: true }
      : { status: "active", debt_since: null, debt_amount: null, debt_auto: false };
    const { error: courierError } = await supabase.from("couriers").update(statusPatch).eq("id", courierId);
    if (courierError) {
      console.error("resyncSubscriptionFromPayments: courier update failed", courierError);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, ...statusPatch } : c));
    setSelected(prev => prev && prev.id === courierId ? { ...prev, ...statusPatch } : prev);
  }

  // key -> поточне відредаговане (ще не збережене) значення поля дати
  function dateDraftValue(key: string, stored: string): string {
    return pendingDates[key] ?? stored;
  }
  function setDateDraft(key: string, value: string) {
    setPendingDates(prev => ({ ...prev, [key]: value }));
  }
  function clearDateDraft(key: string) {
    setPendingDates(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  async function updatePaymentDate(paymentId: string, courierId: string, date: string) {
    if (!date) return;
    const value = new Date(date).toISOString();
    const { error } = await supabase.from("payments").update({ created_at: value }).eq("id", paymentId);
    if (error) {
      console.error("updatePaymentDate failed", error);
      alert(`Не вдалося зберегти дату оплати: ${error.message}`);
      return;
    }
    const updated = courierPayments
      .map(p => p.id === paymentId ? { ...p, created_at: value } : p)
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    setCourierPayments(updated);

    const latest = updated.find(p => p.status !== "failed");
    if (latest && latest.id === paymentId) {
      const courierForResync = selected?.id === courierId ? selected : couriers.find(c => c.id === courierId);
      if (courierForResync) {
        await resyncSubscriptionFromPayments(courierForResync, updated);
      }
    }
  }

  async function updatePaymentAmount(paymentId: string, amountStr: string) {
    const amount = parseFloat(amountStr);
    if (!Number.isFinite(amount) || amount < 0) return;
    const { error } = await supabase.from("payments").update({ amount }).eq("id", paymentId);
    if (error) {
      console.error("updatePaymentAmount failed", error);
      alert(`Не вдалося зберегти суму оплати: ${error.message}`);
      return;
    }
    const updated = courierPayments.map(p => p.id === paymentId ? { ...p, amount } : p);
    setCourierPayments(updated);

    const sortedDesc = [...updated].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const latest = sortedDesc.find(p => p.status !== "failed");
    if (latest && latest.id === paymentId && selected) {
      await resyncSubscriptionFromPayments(selected, updated);
    }
  }

  // Виправлення помилки менеджера: якщо під час готівкової оплати вписали
  // завдаток, якого насправді не було (або навпаки забули його), можна
  // відредагувати суму завдатку заднім числом — "Скутер"/"Акумулятор" не
  // чіпаємо, лише переносимо різницю між старим і новим завдатком у
  // загальну суму платежу (amount), щоб усе лишалось узгодженим.
  async function updatePaymentDeposit(paymentId: string, depositStr: string) {
    const deposit = parseFloat(depositStr);
    if (!Number.isFinite(deposit) || deposit < 0) return;
    const payment = courierPayments.find(p => p.id === paymentId);
    if (!payment) return;
    const oldDeposit = payment.deposit || 0;
    if (deposit === oldDeposit) return;
    const amount = payment.amount - oldDeposit + deposit;
    const { error } = await supabase.from("payments").update({ deposit, amount }).eq("id", paymentId);
    if (error) {
      console.error("updatePaymentDeposit failed", error);
      alert(`Не вдалося зберегти завдаток: ${error.message}`);
      return;
    }
    const updated = courierPayments.map(p => p.id === paymentId ? { ...p, deposit, amount } : p);
    setCourierPayments(updated);

    const sortedDesc = [...updated].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const latest = sortedDesc.find(p => p.status !== "failed");
    if (latest && latest.id === paymentId && selected) {
      await resyncSubscriptionFromPayments(selected, updated);
    }
  }

  async function loadCourierPayments(courierId: string) {
    setCourierPaymentsLoading(true);
    const { data } = await supabase
      .from("payments")
      .select("id, amount, deposit, battery_amount, wayforpay_id, status, created_at, type")
      .eq("courier_id", courierId)
      .in("status", ["success", "failed"])
      .order("created_at", { ascending: false });
    setCourierPayments(data || []);
    setCourierPaymentsLoading(false);
  }

  async function loadDocFiles(courierId: string) {
    setDocFilesLoading(true);
    const { data } = await supabaseAdmin.storage.from("documents").list(courierId, { limit: 100 });
    const found: Record<string, string> = {};
    for (const kind of ["passport", "propiska", "rnokpp"]) {
      const match = data?.find(f => f.name.startsWith(`${kind}.`));
      if (match) found[kind] = match.name;
    }
    setDocFiles(found);
    setDocFilesLoading(false);
  }

  async function updateStatus(id: string, status: string) {
    await supabase.from("couriers").update({ status }).eq("id", id);
    setCouriers(prev => prev.map(c => c.id === id ? { ...c, status } : c));
    if (selected?.id === id) setSelected(prev => prev ? { ...prev, status } : null);
  }

  // VIP-пауза: дні паузи не рахуються в термін оренди — при знятті паузи
  // активна підписка подовжується рівно на фактичну тривалість паузи
  // (now - paused_from), так само, як cron (resumeExpiredPauses) подовжує
  // її на заплановану тривалість (paused_until - paused_from), коли admin
  // не зняв паузу вручну до настання paused_until.
  async function pauseCourier(courierId: string, from: string, to: string) {
    if (!from || !to) {
      alert("Вкажіть обидві дати: з якого і по яке число пауза");
      return;
    }
    const fromIso = new Date(from).toISOString();
    const toIso = new Date(to).toISOString();
    if (new Date(toIso).getTime() <= new Date(fromIso).getTime()) {
      alert("Дата закінчення паузи має бути пізніше дати початку");
      return;
    }
    const { error } = await supabase
      .from("couriers")
      .update({ paused_from: fromIso, paused_until: toIso })
      .eq("id", courierId);
    if (error) {
      console.error("pauseCourier failed", error);
      alert(`Не вдалося поставити на паузу: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, paused_from: fromIso, paused_until: toIso } : c));
    setSelected(prev => prev && prev.id === courierId ? { ...prev, paused_from: fromIso, paused_until: toIso } : prev);
    loadBotPreview(courierId);
  }

  async function resumeCourierNow(courierId: string) {
    const courier = selected?.id === courierId ? selected : couriers.find(c => c.id === courierId);
    if (!courier?.paused_from) return;
    if (!confirm("Зняти кур'єра з паузи зараз? Термін оренди продовжиться на час, проведений на паузі.")) return;

    const durationMs = Date.now() - new Date(courier.paused_from).getTime();

    const { data: sub } = await supabase
      .from("subscriptions")
      .select("id, expires_at")
      .eq("courier_id", courierId)
      .eq("status", "active")
      .maybeSingle();

    let newExpiresAt: string | null = null;
    if (sub && durationMs > 0) {
      newExpiresAt = new Date(new Date(sub.expires_at).getTime() + durationMs).toISOString();
      const { error: subError } = await supabase
        .from("subscriptions")
        .update({ expires_at: newExpiresAt })
        .eq("id", sub.id);
      if (subError) {
        console.error("resumeCourierNow: subscription update failed", subError);
        alert(`Не вдалося продовжити підписку: ${subError.message}`);
        return;
      }
    }

    const { error } = await supabase
      .from("couriers")
      .update({ paused_from: null, paused_until: null, debt_since: null, debt_amount: null, debt_auto: false })
      .eq("id", courierId);
    if (error) {
      console.error("resumeCourierNow failed", error);
      alert(`Не вдалося зняти з паузи: ${error.message}`);
      return;
    }

    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, paused_from: null, paused_until: null, debt_since: null, debt_amount: null, debt_auto: false } : c));
    setSelected(prev => prev && prev.id === courierId ? { ...prev, paused_from: null, paused_until: null, debt_since: null, debt_amount: null, debt_auto: false } : prev);
    loadBotPreview(courierId);
    if (sub && newExpiresAt) {
      setSubsByCourier(prev => {
        const current = prev[courierId];
        if (!current) return prev;
        return { ...prev, [courierId]: { ...current, expires_at: newExpiresAt as string } };
      });
    }
  }

  async function updateSubscriptionStart(id: string, date: string) {
    const value = date || null;
    const { error } = await supabase.from("couriers").update({ subscription_start_date: value }).eq("id", id);
    if (error) {
      console.error("updateSubscriptionStart failed", error);
      alert(`Не вдалося зберегти дату старту: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === id ? { ...c, subscription_start_date: value } : c));
    if (selected?.id === id) setSelected(prev => prev ? { ...prev, subscription_start_date: value } : null);
    // Нова дата старту змінює "Оплачено до" — одразу перераховуємо з історії
    // платежів (якщо вони вже завантажені для цього курʼєра).
    if (selected?.id === id && courierPayments.some(p => p.status === "success")) {
      await resyncSubscriptionFromPayments({ ...selected, subscription_start_date: value }, courierPayments, value);
    }
  }

  async function updateReturnSignedAt(id: string, date: string) {
    const value = date ? new Date(date).toISOString() : null;
    const { error } = await supabase.from("couriers").update({ return_signed_at: value }).eq("id", id);
    if (error) {
      console.error("updateReturnSignedAt failed", error);
      alert(`Не вдалося зберегти дату здачі скутера: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === id ? { ...c, return_signed_at: value } : c));
    if (selected?.id === id) setSelected(prev => prev ? { ...prev, return_signed_at: value } : null);
  }

  async function updateDebtSince(id: string, date: string) {
    const value = date || null;
    await supabase.from("couriers").update({ debt_since: value, debt_auto: false }).eq("id", id);
    setCouriers(prev => prev.map(c => c.id === id ? { ...c, debt_since: value, debt_auto: false } : c));
    if (selected?.id === id) setSelected(prev => prev ? { ...prev, debt_since: value, debt_auto: false } : null);
  }

  // Історія платежів для кур'єра: для щойно відкритого на картці беремо
  // свіжозавантажену (і синхронну з ручними правками в "Історії платежів")
  // courierPayments, для решти — масовий paymentsByCourier з loadCouriers().
  function paymentsForCourier(id: string): RecalcPaymentInput[] {
    if (selected?.id === id) return courierPayments;
    return paymentsByCourier[id] || [];
  }

  // Галочка "Не нараховувати пеню": якщо борг рахується автоматично — одразу
  // перераховуємо суму (без пені / з пенею), далі це робить щоденний cron.
  async function toggleNoPenalty(id: string, value: boolean) {
    const c = couriers.find(x => x.id === id) ?? (selected?.id === id ? selected : null);
    const patch: Record<string, unknown> = { no_penalty: value };
    if (c && c.status === "debtor" && c.debt_auto && c.debt_since) {
      const r = applyLedgerReset(paymentsForCourier(id), c.subscription_start_date, c.ledger_reset_at);
      patch.debt_amount = calculateDebtLedger(tariffInput(c, tariffChangesByCourier[id]), r.start, null, r.payments, value, resolveDeposit(c, true)).totalOwed;
    }
    const { error } = await supabase.from("couriers").update(patch).eq("id", id);
    if (error) {
      console.error("toggleNoPenalty failed", error);
      alert(`Не вдалося зберегти: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(x => x.id === id ? ({ ...x, ...patch } as Courier) : x));
    if (selected?.id === id) setSelected(prev => prev ? ({ ...prev, ...patch } as Courier) : null);
  }

  async function saveDebtAmount(id: string, value: string) {
    const num = value.trim() === "" ? null : Number(value);
    const { error } = await supabase.from("couriers").update({ debt_amount: num, debt_auto: false }).eq("id", id);
    if (error) {
      console.error("saveDebtAmount failed", error);
      alert(`Не вдалося зберегти суму боргу: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === id ? { ...c, debt_amount: num, debt_auto: false } : c));
    if (selected?.id === id) setSelected(prev => prev ? { ...prev, debt_amount: num, debt_auto: false } : null);
  }

  // Записує відновлений результат у couriers (тільки коли адмін явно
  // натиснув "Застосувати" після перегляду цифр) — debt_auto: true для
  // боржника, щоб далі цей борг продовжував рахуватись наживо (тим самим
  // calculateDebtLedger), з правильним debt_since, а не застиглим числом.
  async function applyRecalculatedDebt() {
    if (!selected || !recalcResult) return;
    const isDebtor = recalcResult.daysLate > 0;
    const patch: Record<string, unknown> = isDebtor
      ? {
          status: "debtor",
          debt_since: calculateDebtSince(recalcResult.paidThroughDate).toISOString(),
          debt_amount: recalcResult.totalOwed,
          debt_auto: true,
        }
      : {
          status: "active",
          debt_since: null,
          debt_amount: null,
          debt_auto: false,
        };
    const { error } = await supabase.from("couriers").update(patch).eq("id", selected.id);
    if (error) {
      alert(`Не вдалося застосувати перерахований борг: ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === selected.id ? ({ ...c, ...patch } as Courier) : c));
    setSelected(prev => prev ? ({ ...prev, ...patch } as Courier) : null);
    setRecalcResult(null);
  }

  // SMS з особистим посиланням на Telegram-бот (t.me/<bot>?start=<id>) —
  // курʼєр відкриває його і одразу підключається до своєї картки.
  async function sendTelegramInviteSms(courierId: string, phone: string) {
    if (!confirm(`Надіслати SMS із запрошенням у Telegram-бот на ${phone}?`)) return;
    setSendingInviteSms(true);
    try {
      const res = await fetch("/api/admin/telegram-invite-sms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId }),
      });
      const data = await res.json();
      alert(data.success ? `SMS із запрошенням надіслано на ${data.phone}` : (data.error || "Не вдалося надіслати SMS"));
    } catch {
      alert("Помилка мережі. Спробуйте ще раз");
    } finally {
      setSendingInviteSms(false);
    }
  }

  function handleFieldChange(field: keyof Courier, value: string) {
    setSelected(prev => prev ? ({ ...prev, [field]: value } as Courier) : null);
  }

  async function saveField(id: string, field: string, value: string) {
    const trimmed = value.trim() || null;
    const { error } = await supabase.from("couriers").update({ [field]: trimmed }).eq("id", id);
    if (error) {
      console.error(`saveField(${field}) failed`, error);
      alert(`Не вдалося зберегти поле "${field}": ${error.message}`);
      return;
    }
    setCouriers(prev => prev.map(c => c.id === id ? ({ ...c, [field]: trimmed } as Courier) : c));
    if (field === "city") loadBotPreview(id);
  }

  // Записує зміну загального тарифу (з сьогоднішнього дня) в історію, щоб
  // минулі дні лишились за старим тарифом. Викликається ПІСЛЯ успішного
  // збереження полів, що впливають на тариф (тариф скутера, акумулятор,
  // тип оренди); `couriers` у цей момент ще містить старі значення.
  async function addTariffChange(courierId: string, oldPrice: number, newPrice: number, effectiveFrom: string) {
    if (!oldPrice || !newPrice || oldPrice === newPrice) return;
    const row = { courier_id: courierId, effective_from: effectiveFrom, old_price: oldPrice, new_price: newPrice };
    const { data, error } = await supabase.from("tariff_changes").insert(row).select("id").single();
    if (error) {
      console.error("tariff_changes insert failed", error);
      alert(`Тариф збережено, але не вдалося записати історію зміни тарифу: ${error.message}`);
      return;
    }
    setTariffChangesByCourier(prev => ({
      ...prev,
      [courierId]: [...(prev[courierId] || []), { id: data?.id, effective_from: effectiveFrom, old_price: oldPrice, new_price: newPrice }]
        .sort((a, b) => new Date(a.effective_from).getTime() - new Date(b.effective_from).getTime()),
    }));
  }

  async function trackTariffChange(courierId: string, patch: Partial<Courier>) {
    const before = couriers.find(c => c.id === courierId);
    if (!before) return;
    await addTariffChange(courierId, getWeeklyPrice(before), getWeeklyPrice({ ...before, ...patch }), new Date().toISOString());
  }

  async function deleteTariffChange(courierId: string, changeId: string) {
    if (!confirm("Видалити цей запис з історії тарифу? Борг перерахується.")) return;
    const { error } = await supabase.from("tariff_changes").delete().eq("id", changeId);
    if (error) {
      alert(`Не вдалося видалити: ${error.message}`);
      return;
    }
    setTariffChangesByCourier(prev => ({ ...prev, [courierId]: (prev[courierId] || []).filter(ch => ch.id !== changeId) }));
  }

  async function saveNumberField(id: string, field: string, value: string) {
    const num = value.trim() === "" ? null : Number(value);
    const { error } = await supabase.from("couriers").update({ [field]: num }).eq("id", id);
    if (error) {
      console.error(`saveNumberField(${field}) failed`, error);
      alert(`Не вдалося зберегти поле "${field}": ${error.message}`);
      return;
    }
    if (field === "weekly_price") await trackTariffChange(id, { weekly_price: num } as Partial<Courier>);
    setCouriers(prev => prev.map(c => c.id === id ? ({ ...c, [field]: num } as Courier) : c));
    if (selected?.id === id) setSelected(prev => prev ? ({ ...prev, [field]: num } as Courier) : null);
    if (field === "weekly_price" || field === "deposit_amount") loadBotPreview(id);
  }

  // Адмін видає курʼєру акумулятор окремо від скутера (наприклад, курʼєр
  // попросив акумулятор пізніше або поміняв на інший) — записуємо його в
  // battery_types, щоб він додавався до тижневого тарифу в наступних
  // розрахунках і квитанціях (готівка/онлайн), не чіпаючи тариф скутера.
  async function issueBattery(courierId: string) {
    if (!issueBatteryId) return;
    const opt = BATTERY_OPTIONS.find(b => b.id === issueBatteryId);
    if (!opt) return;
    if (!confirm(`Видати курʼєру "${opt.label}"? Додасться +${opt.weeklyPrice} грн/тиж до тарифу в наступних розрахунках.`)) return;
    const { error } = await supabase.from("couriers").update({ battery_types: [issueBatteryId] }).eq("id", courierId);
    if (error) {
      console.error("issueBattery failed", error);
      alert(`Не вдалося зберегти: ${error.message}`);
      return;
    }
    await trackTariffChange(courierId, { battery_types: [issueBatteryId] });
    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, battery_types: [issueBatteryId] } : c));
    if (selected?.id === courierId) {
      setSelected(prev => prev ? { ...prev, battery_types: [issueBatteryId] } : null);
      loadBotPreview(courierId);
    }
    setIssueBatteryId("");
  }

  // Курʼєр здав акумулятор окремо від скутера (наприклад, перейшов на
  // менший/без акумулятора) — прибираємо його з battery_types, щоб він
  // більше не додавався до тижневого тарифу в наступних розрахунках і
  // квитанціях (готівка/онлайн), не чіпаючи сам тариф скутера.
  //
  // Для "тільки акумулятор" курʼєра це не застосовується — акумулятор і є
  // вся оренда, окремого скутера немає. "Здати" тут має означати повне
  // завершення оренди (статус "Неактивний", закриття rental_periods,
  // скасування підписки, дата повернення) — так само, як кнопка
  // "🔋 Здача акумулятора" нижче на картці. Інакше ця швидка кнопка лише
  // чистить battery_types/тариф, а запис в "Історії оренди" лишається
  // відкритим ("дотепер"/🟢), ніби курʼєр досі орендує (знайдено на
  // Древалю Артемі Ігоровичу, 27.11.2026).
  async function returnBattery(courierId: string) {
    if (selected?.id === courierId && selected.rental_type === "battery_only") {
      handleReturnScooter();
      return;
    }
    if (!confirm("Позначити акумулятор як зданий? Він більше не враховуватиметься в тарифі цього курʼєра.")) return;
    const { error } = await supabase.from("couriers").update({ battery_types: [] }).eq("id", courierId);
    if (error) {
      console.error("returnBattery failed", error);
      alert(`Не вдалося зберегти: ${error.message}`);
      return;
    }
    await trackTariffChange(courierId, { battery_types: [] });
    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, battery_types: [] } : c));
    if (selected?.id === courierId) {
      setSelected(prev => prev ? { ...prev, battery_types: [] } : null);
      loadBotPreview(courierId);
    }
  }

  // Перемикач "Скутер" / "Тільки акумулятор" на картці курʼєра: для
  // "тільки акумулятор" getWeeklyPrice (src/lib/pricing.ts) сам підставляє
  // ціну обраного акумулятора замість couriers.weekly_price — нічого іншого
  // тут перераховувати не треба, це підхоплюється всюди автоматично.
  //
  // При переході НА "тільки акумулятор" обнуляємо weekly_price: getWeeklyPrice
  // для battery_only тепер (після фічі ручного перевизначення тарифу) бере
  // weekly_price як override, якщо він заданий — а в курʼєра, який щойно
  // був скутеристом, там майже напевно лежить СТАРИЙ тариф скутера (саме
  // так Корнієнку порахувало борг 2400 замість 1000: weekly_price=2400
  // лишився з часів, коли він орендував скутер, і мовчки став "override").
  // Без очищення кожен такий перехід ризикує непомітно підмінити тариф
  // акумулятора старим тарифом скутера.
  async function setRentalType(courierId: string, type: "scooter" | "battery_only") {
    const update: Partial<Courier> = { rental_type: type };
    if (type === "battery_only") update.weekly_price = null;
    const { error } = await supabase.from("couriers").update(update).eq("id", courierId);
    if (error) {
      console.error("setRentalType failed", error);
      alert(`Не вдалося зберегти: ${error.message}`);
      return;
    }
    await trackTariffChange(courierId, update);
    setCouriers(prev => prev.map(c => c.id === courierId ? { ...c, ...update } : c));
    if (selected?.id === courierId) {
      setSelected(prev => prev ? { ...prev, ...update } : null);
      loadBotPreview(courierId);
    }
  }

  async function openCashDatePicker(courierId: string) {
    setCashPaymentDate(new Date().toISOString().slice(0, 10));
    setCashRentAmount("");
    setCashDepositAmount("");
    setCashPenaltyAmount("");
    setCashTariff(selected ? String(getWeeklyPrice(selected)) : "");
    setShowCashDatePicker(true);
    setCashPreviewLoading(true);
    try {
      const res = await fetch("/api/admin/cash-payment-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId }),
      });
      const data = await res.json();
      if (data.success) {
        setCashRentAmount(String(data.rentAmount));
        setCashDepositAmount(String(data.deposit));
        setCashPenaltyAmount(String(data.penalty ?? 0));
      }
    } catch (e) {
      console.error("cash-payment-preview failed", e);
    } finally {
      setCashPreviewLoading(false);
    }
  }

  async function handleCashPayment(courierId: string, paidAt: string) {
    setCashPaymentLoading(true);
    try {
      const res = await fetch("/api/admin/cash-payment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          courierId,
          paidAt,
          rentAmount: cashRentAmount === "" ? undefined : Number(cashRentAmount),
          deposit: cashDepositAmount === "" ? undefined : Number(cashDepositAmount),
          penalty: cashPenaltyAmount === "" ? 0 : Number(cashPenaltyAmount),
        }),
      });
      const data = await res.json();
      if (!data.success) {
        alert(data.error || "Не вдалося записати оплату");
        return;
      }
      setShowCashDatePicker(false);
      if (!data.telegramLinked) {
        setTelegramPrompt({
          name: selected?.full_name || "",
          phone: selected?.phone || "",
          botUsername: data.botUsername,
          amount: data.amount,
        });
      } else {
        alert(`Готівковий платіж записано: ${data.amount} грн`);
      }
      await loadCouriers();
      await loadCourierPayments(courierId);
      if (selected?.id === courierId) loadBotPreview(courierId);
    } catch (e) {
      console.error(e);
      alert("Помилка мережі. Спробуйте ще раз");
    } finally {
      setCashPaymentLoading(false);
    }
  }

  // Перед фактичним збереженням готівкової оплати показуємо адміну
  // розбивку (тариф → скільки днів/тижнів це покриває + залишок) і просимо
  // підтвердити — щоб він побачив, чи тариф той самий, і за потреби
  // відредагував його саме тут. Якщо тариф відрізняється від того, що
  // збережений у профілі курʼєра — оновлюємо його (weekly_price), щоб надалі
  // борг/квоти рахувались вже за новим тарифом.
  async function confirmCashPayment(courierId: string, paidAt: string) {
    const tariffNum = Number(cashTariff) || 0;
    const rentNum = Number(cashRentAmount) || 0;
    const depositNum = Number(cashDepositAmount) || 0;
    const penaltyNum = Number(cashPenaltyAmount) || 0;
    const { weeks, days, leftover, dayRate } = breakdownRentDays(rentNum, tariffNum);
    const parts: string[] = [];
    if (weeks > 0) parts.push(`${weeks} ${weeksWord(weeks)}`);
    if (days > 0) parts.push(`${days} ${daysWord(days)}`);
    const breakdownText = parts.length > 0 ? parts.join(" ") : "менше дня";
    const total = rentNum + depositNum + penaltyNum;
    const confirmText =
      `Тариф: ${tariffNum} грн/тиж (${Math.round(dayRate)} грн/день)\n` +
      `Оренда: ${rentNum} грн → ${breakdownText}${leftover > 0 ? ` + залишок ${leftover} грн` : ""}\n` +
      (depositNum > 0 ? `Завдаток: ${depositNum} грн\n` : "") +
      (penaltyNum > 0 ? `Пеня: ${penaltyNum} грн (окремим платежем, не додає днів)\n` : "") +
      `Разом: ${total} грн\n\n` +
      `Тариф правильний? Зберегти готівковий платіж?`;
    if (!confirm(confirmText)) return;

    const current = couriers.find(c => c.id === courierId) ?? (selected?.id === courierId ? selected : null);
    if (current && tariffNum > 0 && tariffNum !== getWeeklyPrice(current)) {
      // Поле "Тариф" тут — загальний тариф (скутер + акумулятор), а в
      // couriers.weekly_price для скутера зберігаємо лише тариф скутера.
      const toSave = current.rental_type === "battery_only"
        ? tariffNum
        : Math.max(0, tariffNum - getBatteryWeeklyPrice(current.battery_types));
      await saveNumberField(courierId, "weekly_price", String(toSave));
    }

    await handleCashPayment(courierId, paidAt);
  }

  function handleReturnScooter() {
    if (!selected) return;
    // Для "тільки акумулятор" нема фізичного акту передачі скутера — тож
    // не показуємо вибір способу здачі, просто одразу здаємо (з підтвердженням).
    if (selected.rental_type === "battery_only") {
      handleReturnWithoutAct();
      return;
    }
    setShowReturnOptions(true);
  }

  // Здати скутер може лише адмін/менеджер: QR містить одноразовий токен,
  // який видається тут і діє 30 хвилин. Збережене раніше посилання
  // /return/<id> без токена кур'єр сам використати не зможе.
  async function handleReturnWithAct() {
    if (!selected) return;
    const token = crypto.randomUUID().replace(/-/g, "");
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const { error } = await supabase
      .from("couriers")
      .update({ return_token: token, return_token_expires_at: expiresAt })
      .eq("id", selected.id);
    if (error) {
      alert(`Не вдалося створити посилання для здачі: ${error.message}`);
      return;
    }
    setReturnToken(token);
    setShowReturnOptions(false);
    setShowReturnQR(true);
  }

  async function handleReturnWithoutAct() {
    if (!selected) return;
    const confirmText = selected.rental_type === "battery_only"
      ? `Здати акумулятор для ${selected.full_name}? Статус кур'єра одразу стане "Неактивний", увесь борг буде анульовано.`
      : `Здати скутер без підпису Акту передачі для ${selected.full_name}? Статус кур'єра одразу стане "Неактивний", увесь борг буде анульовано.`;
    if (!confirm(confirmText)) {
      return;
    }
    setReturnLoading(true);
    try {
      const res = await fetch("/api/admin/scooter-return-no-act", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId: selected.id }),
      });
      const data = await res.json();
      if (!data.success) {
        alert(data.error || "Не вдалося здати скутер");
        return;
      }
      setShowReturnOptions(false);
      await loadCouriers();
    } catch (e) {
      console.error(e);
      alert("Помилка мережі. Спробуйте ще раз");
    } finally {
      setReturnLoading(false);
    }
  }

  async function handleDeleteIncomplete() {
    if (!selected) return;
    if (!confirm(`Видалити незавершену реєстрацію "${selected.full_name}" (${selected.phone})? Договір ще не підписано, тож дію можна виконати безпечно.`)) {
      return;
    }
    setDeletingIncomplete(true);
    try {
      const res = await fetch("/api/admin/delete-incomplete-registration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId: selected.id }),
      });
      const data = await res.json();
      if (!data.success) {
        alert(data.error || "Не вдалося видалити реєстрацію");
        return;
      }
      selectCourier(null);
      await loadCouriers();
    } catch (e) {
      console.error(e);
      alert("Помилка мережі. Спробуйте ще раз");
    } finally {
      setDeletingIncomplete(false);
    }
  }

  async function handleDeleteCourier() {
    if (!selected) return;
    if (!confirm(`Видалити курʼєра "${selected.full_name}" (${selected.phone})? Кур'єр потрапить у кошик, усі дані (платежі, підписки, документи) збережуться — це можна скасувати.`)) {
      return;
    }
    setDeletingCourier(true);
    try {
      const deletedAt = new Date().toISOString();
      const { error } = await supabase.from("couriers").update({ deleted_at: deletedAt }).eq("id", selected.id);
      if (error) {
        console.error("handleDeleteCourier failed", error);
        alert(`Не вдалося видалити кур'єра: ${error.message}`);
        return;
      }
      setCouriers(prev => prev.map(c => c.id === selected.id ? { ...c, deleted_at: deletedAt } : c));
      selectCourier(null);
    } finally {
      setDeletingCourier(false);
    }
  }

  async function handleRestoreCourier() {
    if (!selected) return;
    if (!confirm(`Відновити курʼєра "${selected.full_name}" (${selected.phone}) з кошика?`)) return;
    setRestoringCourier(true);
    try {
      const { error } = await supabase.from("couriers").update({ deleted_at: null }).eq("id", selected.id);
      if (error) {
        console.error("handleRestoreCourier failed", error);
        alert(`Не вдалося відновити кур'єра: ${error.message}`);
        return;
      }
      setCouriers(prev => prev.map(c => c.id === selected.id ? { ...c, deleted_at: null } : c));
      selectCourier(null);
    } finally {
      setRestoringCourier(false);
    }
  }

  const activeCouriers = couriers.filter(c => !c.deleted_at);
  const trashedCouriers = couriers
    .filter(c => c.deleted_at)
    .sort((a, b) => new Date(b.deleted_at as string).getTime() - new Date(a.deleted_at as string).getTime());

  const filtered = (showTrash ? trashedCouriers : activeCouriers).filter(c => {
    const matchSearch = !search ||
      c.full_name?.toLowerCase().includes(search.toLowerCase()) ||
      c.phone?.includes(search);
    const matchCity = cityFilter === "all" || c.city === cityFilter;
    const matchStatus = statusFilter === "all" || c.status === statusFilter;
    const matchRentalType =
      rentalTypeFilter === "all" ||
      (rentalTypeFilter === "battery_only" ? c.rental_type === "battery_only" : c.rental_type !== "battery_only");
    const matchTelegram =
      telegramFilter === "all" ||
      (telegramFilter === "connected" ? !!c.telegram_chat_id : !c.telegram_chat_id);
    return matchSearch && matchCity && matchStatus && matchRentalType && matchTelegram;
  });

  const cities = ["all", "Луцьк", "Рівне", "Львів"];

  const fieldInputClass = "flex-1 min-w-0 text-slate-700 font-medium bg-transparent border-b border-transparent hover:border-slate-200 focus:border-blue-500 focus:outline-none px-0 py-0.5";

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header */}
      <header className="bg-white border-b border-slate-200 px-4 sm:px-6 py-3 sm:py-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <div className="w-8 h-8 bg-blue-600 rounded-lg flex items-center justify-center shrink-0">
              <span className="text-white text-sm">⚡</span>
            </div>
            <h1 className="text-base sm:text-lg font-bold text-slate-900 truncate">PowerDrive Admin</h1>
          </div>
          <button
            onClick={() => { clearAdminRole(); router.push("/admin"); }}
            className="text-sm text-slate-400 hover:text-slate-600 shrink-0"
          >
            Вийти
          </button>
        </div>
        <AdminNav current="couriers" role={role} />
      </header>

      <div className="p-4 sm:p-6 flex flex-col lg:flex-row gap-6">
        {/* Left: list */}
        <div className={selected ? "w-full lg:w-80 lg:flex-none min-w-0" : "flex-1 min-w-0"}>
          {/* Filters */}
          <div className="flex gap-3 mb-4 flex-wrap">
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Пошук за ім'ям або телефоном..."
              className="w-full sm:flex-1 sm:min-w-48 rounded-xl border border-slate-200 px-4 py-2.5 text-sm focus:outline-none focus:border-blue-500"
            />
            <select
              value={cityFilter}
              onChange={e => setCityFilter(e.target.value)}
              className="rounded-xl border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500"
            >
              <option value="all">Всі міста</option>
              {["Луцьк","Рівне","Львів"].map(c => <option key={c}>{c}</option>)}
            </select>
            <select
              value={statusFilter}
              onChange={e => setStatusFilter(e.target.value)}
              className="rounded-xl border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500"
            >
              <option value="all">Всі статуси</option>
              <option value="active">Активні</option>
              <option value="pending">Очікують</option>
              <option value="inactive">Неактивні</option>
              <option value="debtor">Боржники</option>
            </select>
            <select
              value={rentalTypeFilter}
              onChange={e => setRentalTypeFilter(e.target.value)}
              className="rounded-xl border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500"
            >
              <option value="all">Оренда: всі</option>
              <option value="scooter">🛵 Скутер</option>
              <option value="battery_only">🔋 Тільки акумулятор</option>
            </select>
            <select
              value={telegramFilter}
              onChange={e => setTelegramFilter(e.target.value)}
              className="rounded-xl border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:border-blue-500"
            >
              <option value="all">Telegram: всі</option>
              <option value="connected">Підключені</option>
              <option value="not_connected">Не підключені</option>
            </select>
            <button onClick={loadCouriers} className="px-4 py-2.5 bg-blue-600 text-white rounded-xl text-sm font-medium hover:bg-blue-700">
              Оновити
            </button>
            <button
              onClick={() => { setShowTrash(v => !v); selectCourier(null); }}
              className={`px-4 py-2.5 rounded-xl text-sm font-medium border transition-colors ${showTrash ? "bg-red-600 text-white border-red-600 hover:bg-red-700" : "border-slate-200 text-slate-600 hover:bg-slate-50"}`}
            >
              🗑 Кошик{trashedCouriers.length > 0 ? ` (${trashedCouriers.length})` : ""}
            </button>
          </div>

          {/* Stats — рахуються з поточного списку курʼєрів (оновлюються при
              завантаженні сторінки, кнопці «Оновити» і після кожної дії). */}
          {(() => {
            const CITY_ORDER = ["Луцьк", "Рівне", "Львів"];
            const byCity = (list: Courier[]) => {
              const rows = CITY_ORDER.map(city => ({ city, n: list.filter(c => (c.city || "").trim() === city).length }));
              const other = list.filter(c => !CITY_ORDER.includes((c.city || "").trim())).length;
              if (other > 0) rows.push({ city: "Інше", n: other });
              return rows;
            };
            // Сума боргу — та сама жива цифра, що в колонці «Борг» списку
            // (liveDebtAmount: Нараховано − Оплачено + Пеня), по всіх боржниках.
            const debtors = activeCouriers.filter(c => c.status === "debtor");
            const debtOf = (c: Courier) => liveDebtAmount(c, paymentsForCourier(c.id), tariffChangesByCourier[c.id]) || 0;
            const debtTotal = debtors.reduce((sum, c) => sum + debtOf(c), 0);
            const debtByCity = (() => {
              const rows = CITY_ORDER.map(city => ({ city, n: debtors.filter(c => (c.city || "").trim() === city).reduce((s, c) => s + debtOf(c), 0) }));
              const other = debtors.filter(c => !CITY_ORDER.includes((c.city || "").trim())).reduce((s, c) => s + debtOf(c), 0);
              if (other > 0) rows.push({ city: "Інше", n: other });
              return rows;
            })();
            const todayStr = new Date().toDateString();
            const registeredToday = activeCouriers.filter(c => new Date(c.created_at).toDateString() === todayStr);
            const signedToday = registeredToday.filter(c => c.contract_signed_at).length;
            const tiles: { label: string; value: number; color: string; cities?: { city: string; n: number }[]; note?: string; money?: boolean }[] = [
              { label: "Всього зареєстровано", value: activeCouriers.length, color: "text-slate-900" },
              { label: "Активних на підписці", value: activeCouriers.filter(c => c.status === "active").length, color: "text-green-600", cities: byCity(activeCouriers.filter(c => c.status === "active")) },
              { label: "Боржників", value: debtors.length, color: "text-red-600", cities: byCity(debtors) },
              { label: "Сума боргу, грн", value: debtTotal, color: "text-red-700", cities: debtByCity, money: true },
              { label: "Підключено до Telegram", value: activeCouriers.filter(c => c.telegram_chat_id).length, color: "text-sky-600" },
              { label: "Зареєструвалися сьогодні", value: registeredToday.length, color: "text-emerald-600", cities: byCity(registeredToday), note: registeredToday.length > 0 ? `з них підписали договір: ${signedToday}` : undefined },
            ];
            return (
              <div className={`${selected ? "hidden" : "grid"} grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 mb-4`}>
                {tiles.map(s => (
                  <div key={s.label} className="bg-white rounded-xl border border-slate-200 p-4 text-center flex flex-col">
                    <div className={`text-2xl font-bold ${s.color}`}>{s.money ? s.value.toLocaleString("uk-UA") : s.value}</div>
                    <div className="text-xs text-slate-500 mt-1">{s.label}</div>
                    {s.cities && (
                      <div className="flex justify-center flex-wrap gap-x-3 gap-y-1 mt-2 pt-2 border-t border-slate-100 text-xs">
                        {s.cities.map(r => (
                          <span key={r.city} className={r.n > 0 ? "text-slate-700" : "text-slate-300"}>
                            {r.city} <b className="font-semibold">{s.money ? r.n.toLocaleString("uk-UA") : r.n}</b>
                          </span>
                        ))}
                      </div>
                    )}
                    {s.note && <div className="text-[11px] text-slate-400 mt-1">{s.note}</div>}
                  </div>
                ))}
              </div>
            );
          })()}

          {/* Table */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            {loading ? (
              <div className="p-8 text-center text-slate-400">Завантаження...</div>
            ) : filtered.length === 0 ? (
              <div className="p-8 text-center text-slate-400">{showTrash ? "У кошику нікого немає" : "Кур'єрів не знайдено"}</div>
            ) : (
              <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50">
                    <th className="text-left px-4 py-3 text-slate-500 font-medium">Кур'єр</th>
                    <th className={`${selected ? "hidden" : ""} text-left px-4 py-3 text-slate-500 font-medium`}>Місто</th>
                    <th className={`${selected ? "hidden" : ""} text-left px-4 py-3 text-slate-500 font-medium`}>Модель електроскутера / Тариф</th>
                    <th className="text-left px-4 py-3 text-slate-500 font-medium">Статус</th>
                    <th className={`${selected ? "hidden" : ""} text-left px-4 py-3 text-slate-500 font-medium`}>Борг</th>
                    <th className={`${selected ? "hidden" : ""} text-left px-4 py-3 text-slate-500 font-medium`}>Договір</th>
                    <th className={`${selected ? "hidden" : ""} text-left px-4 py-3 text-slate-500 font-medium`}>{showTrash ? "Дата видалення" : "Дата"}</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map(c => (
                    <tr
                      key={c.id}
                      onClick={() => selectCourier(c)}
                      className={`border-b border-slate-50 cursor-pointer hover:bg-blue-50 transition-colors ${selected?.id === c.id ? "bg-blue-50" : ""}`}
                    >
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-900">{c.full_name}</div>
                        <div className="text-slate-400 text-xs">{c.phone}</div>
                        {selected && <div className="text-slate-400 text-xs">{c.city || "—"} · {getWeeklyPrice(c)} грн/тиж</div>}
                      </td>
                      <td className={`${selected ? "hidden" : ""} px-4 py-3 text-slate-600`}>{c.city || "—"}</td>
                      <td className={`${selected ? "hidden" : ""} px-4 py-3`}>
                        <div className="text-slate-600">{c.rental_type === "battery_only" ? "🔋 Тільки акумулятор" : (c.scooter_model || "—")}</div>
                        <div className="text-slate-400 text-xs">{getWeeklyPrice(c) ? `${getWeeklyPrice(c)} грн/тиж` : "—"}</div>
                        {getBatteryLabels(c.battery_types).length > 0 && (
                          <div className="text-blue-500 text-[11px] mt-0.5">🔋 {getBatteryLabels(c.battery_types).join(", ")}</div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`px-2 py-1 rounded-full text-xs font-medium ${STATUS_LABELS[c.status || "pending"]?.color || "bg-yellow-100 text-yellow-700"}`}>
                          {STATUS_LABELS[c.status || "pending"]?.label || "Очікує"}
                        </span>
                        {(c.status || "pending") === "pending" && (
                          <div className="text-slate-400 text-[11px] mt-1">
                            {REGISTRATION_STEP_LABELS[c.registration_step ?? 3] || "очікує оплату"}
                            {c.registration_attempts && c.registration_attempts > 1 ? ` · спроба ${c.registration_attempts}` : ""}
                          </div>
                        )}
                        {isPaused(c) ? (
                          <div className="text-amber-600 text-[11px] mt-1 font-medium">
                            ⏸ На паузі{c.paused_until ? ` до ${new Date(c.paused_until).toLocaleDateString("uk-UA")}` : ""}
                          </div>
                        ) : c.status === "inactive" ? (
                          <div className="text-slate-400 text-[11px] mt-1">
                            {c.return_signed_at
                              ? `Скутер здано ${new Date(c.return_signed_at).toLocaleDateString("uk-UA")}`
                              : "Скутер здано (дата не вказана)"}
                          </div>
                        ) : subsByCourier[c.id] && (() => {
                          const sub = subsByCourier[c.id];
                          const weeks = weeksAheadPaid(sub.expires_at);
                          const dateStr = new Date(sub.expires_at).toLocaleDateString("uk-UA");
                          if (weeks <= 0) {
                            return <div className="text-red-500 text-[11px] mt-1">Прострочено з {dateStr}</div>;
                          }
                          return (
                            <div className="text-[11px] mt-1">
                              <span className="text-slate-400">Оплачено до {dateStr}</span>
                              {weeks >= 2 && (
                                <span className="ml-1 text-emerald-600 font-medium">· +{weeks - 1} {weeksWord(weeks - 1)} наперед</span>
                              )}
                            </div>
                          );
                        })()}
                      </td>
                      <td className={`${selected ? "hidden" : ""} px-4 py-3`}>
                        {(() => {
                          const amount = liveDebtAmount(c, paymentsForCourier(c.id), tariffChangesByCourier[c.id]);
                          return amount ? (
                            <span className="font-semibold text-red-600">{amount.toLocaleString("uk-UA")} грн</span>
                          ) : (
                            <span className="text-slate-300">—</span>
                          );
                        })()}
                      </td>
                      <td className={`${selected ? "hidden" : ""} px-4 py-3`}>
                        {c.contract_pdf_url ? (
                          <a href={c.contract_pdf_url} target="_blank" onClick={e => e.stopPropagation()} className="text-blue-600 hover:underline text-xs">
                            📄 PDF
                          </a>
                        ) : <span className="text-slate-300 text-xs">—</span>}
                      </td>
                      <td className={`${selected ? "hidden" : ""} px-4 py-3 text-slate-400 text-xs`}>
                        {c.deleted_at
                          ? new Date(c.deleted_at).toLocaleDateString("uk-UA")
                          : new Date(c.created_at).toLocaleDateString("uk-UA")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </div>
            )}
          </div>
        </div>

        {/* Right: detail panel — широка картка у 2 колонки */}
        {selected && (() => {
          // Борг і стан оренди одразу вгорі картки: що найважливіше видно без прокрутки.
          const showDebtTop = selected.status === "debtor" || selected.status === "inactive";
          const sub = subsByCourier[selected.id];
          const paused = isPaused(selected);
          const debtNow = selected.status === "debtor" ? (liveDebtAmount(selected, paymentsForCourier(selected.id), tariffChangesByCourier[selected.id]) || 0) : 0;
          const daysToExpiry = sub ? Math.ceil((new Date(sub.expires_at).getTime() - Date.now()) / 86400000) : null;
          const lastRental = rentalHistory[0];
          const rentalWhat = (r: RentalPeriod) => r.scooter_model || (getBatteryLabels(r.battery_types).join(", ") || "—");
          const debtSection = (
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">💸 Заборгованість</h3>
                <div className="space-y-2">
                  <label className="flex items-start gap-2 text-xs text-slate-600 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!!selected.no_penalty}
                      onChange={e => toggleNoPenalty(selected.id, e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>Не нараховувати пеню ({DEBT_PENALTY_PER_DAY} грн/день) цьому курʼєру</span>
                  </label>
                  <div className="flex gap-2 items-center">
                    <span className="text-slate-400 w-24 shrink-0 text-xs">Боржник з</span>
                    <input
                      type="date"
                      value={dateDraftValue(`debt-since:${selected.id}`, selected.debt_since ? selected.debt_since.slice(0, 10) : "")}
                      onChange={e => setDateDraft(`debt-since:${selected.id}`, e.target.value)}
                      className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500"
                    />
                    {pendingDates[`debt-since:${selected.id}`] !== undefined && pendingDates[`debt-since:${selected.id}`] !== (selected.debt_since ? selected.debt_since.slice(0, 10) : "") && (
                      <button onClick={() => { updateDebtSince(selected.id, pendingDates[`debt-since:${selected.id}`]); clearDateDraft(`debt-since:${selected.id}`); }} className="text-xs text-blue-600 hover:underline shrink-0">OK</button>
                    )}
                  </div>
                  <div className="pt-1">
                    {selected.status !== "debtor" && selected.status !== "inactive" ? (
                      <p className="text-xs text-slate-400">Кур&apos;єр не боржник — як і в боті, борг тут не показується.</p>
                    ) : !recalcResult ? (
                      <p className="text-xs text-slate-300">Рахуємо борг з історії платежів...</p>
                    ) : (
                      <div className="bg-blue-50 border border-blue-100 rounded-lg p-2 text-xs space-y-0.5">
                        <p className="flex justify-between text-slate-600">
                          <span>Період оренди</span><span>{recalcResult.periodDays} {daysWord(recalcResult.periodDays)}</span>
                        </p>
                        <p className="flex justify-between text-slate-600">
                          <span>Нараховано</span><span>{recalcResult.accrued} грн</span>
                        </p>
                        <p className="flex justify-between text-slate-600">
                          <span>Оплачено (всього)</span><span>{recalcResult.grossPaid} грн</span>
                        </p>
                        {recalcResult.depositDeducted > 0 && (
                          <p className="flex justify-between text-slate-400">
                            <span>− Завдаток (повертається)</span><span>−{recalcResult.depositDeducted} грн</span>
                          </p>
                        )}
                        <p className="flex justify-between text-slate-600">
                          <span>Оплачено за оренду</span><span>{recalcResult.paid} грн</span>
                        </p>
                        <p className="flex justify-between font-medium text-slate-700">
                          <span>Залишок боргу</span><span>{recalcResult.remainingDebt} грн</span>
                        </p>
                        {recalcResult.daysLate > 0 ? (
                          <>
                            <p className="flex justify-between text-slate-600">
                              <span>Прострочення</span><span>{recalcResult.daysLate} {daysWord(recalcResult.daysLate)}</span>
                            </p>
                            <p className="flex justify-between text-slate-600">
                              <span>{selected.no_penalty ? "Пеня вимкнена" : "Пеня"}</span><span>{recalcResult.penalty} грн</span>
                            </p>
                            <p className="flex justify-between font-medium text-blue-700 border-t border-blue-100 pt-0.5">
                              <span>Разом</span><span>{recalcResult.totalOwed} грн</span>
                            </p>
                          </>
                        ) : (
                          <p className="text-emerald-600 font-medium">Прострочення немає.</p>
                        )}
                        <p className="text-slate-400">
                          Оплачено по {recalcResult.paidThroughDate.toLocaleDateString("uk-UA")}; рахується від дати старту підписки по всій історії платежів (акумулятор у розрахунок не входить); поточне &quot;Борг&quot; на картці — {selected.debt_amount ?? 0} грн.
                        </p>
                        <button
                          onClick={() => {
                            if (confirm(`Застосувати перераховане: ${recalcResult.daysLate > 0 ? `борг ${recalcResult.totalOwed} грн, боржник з ${calculateDebtSince(recalcResult.paidThroughDate).toLocaleDateString("uk-UA")}` : "без боргу"}? Це перезапише поточні Статус/Боржник з/Сума боргу.`)) {
                              applyRecalculatedDebt();
                            }
                          }}
                          className="w-full mt-1 text-[11px] text-blue-600 hover:text-blue-800 underline"
                        >
                          Застосувати
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2 items-center">
                    <span className="text-slate-400 w-24 shrink-0 text-xs">Сума боргу</span>
                    <input
                      type="number"
                      value={liveDebtAmount(selected, paymentsForCourier(selected.id), tariffChangesByCourier[selected.id]) ?? selected.debt_amount ?? ""}
                      placeholder="0"
                      onChange={e => handleFieldChange("debt_amount" as keyof Courier, e.target.value)}
                      onBlur={e => saveDebtAmount(selected.id, e.target.value)}
                      className={fieldInputClass}
                    />
                    <span className="text-slate-400 text-xs shrink-0">грн</span>
                  </div>
                  {selected.debt_auto && (
                    <p className="text-[11px] text-slate-400">
                      {selected.no_penalty
                        ? "Рахується автоматично без пені (тільки борг за підписку). "
                        : `Рахується автоматично: +${DEBT_PENALTY_PER_DAY} грн/день, поки борг не погашено. `}
                      Зміните значення вручну — і автонарахування для цього кур'єра зупиниться.
                    </p>
                  )}
                </div>
                </section>
          );
          return (
          <div className="w-full lg:flex-1 min-w-0">
            <div className="bg-white rounded-xl border border-slate-200 p-5 sm:p-6 sticky top-6 max-h-[calc(100vh-3rem)] overflow-y-auto space-y-5">
              {/* Шапка: імʼя, контакти, статус і головні дії */}
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="flex-1 min-w-[16rem]">
                  <input
                    type="text"
                    value={selected.full_name}
                    onChange={e => handleFieldChange("full_name", e.target.value)}
                    onBlur={e => saveField(selected.id, "full_name", e.target.value)}
                    className="text-xl font-bold text-slate-900 bg-transparent border-b border-transparent hover:border-slate-200 focus:border-blue-500 focus:outline-none w-full px-0 py-0.5"
                  />
                  <p className="text-slate-500 text-sm mt-0.5">
                    {selected.phone}{selected.city ? ` · ${selected.city}` : ""} · {selected.telegram_chat_id ? "Telegram підключено" : "Telegram не підключено"}
                    {!selected.telegram_chat_id && (
                      <button
                        onClick={() => sendTelegramInviteSms(selected.id, selected.phone)}
                        disabled={sendingInviteSms}
                        className="ml-2 align-middle text-xs font-medium text-sky-700 bg-sky-50 border border-sky-200 rounded-lg px-2.5 py-1 hover:bg-sky-100 disabled:opacity-60"
                      >
                        {sendingInviteSms ? "Надсилаємо..." : "📲 Запросити SMS"}
                      </button>
                    )}
                  </p>
                  <div className="flex flex-wrap gap-1.5 mt-3" role="group" aria-label="Статус курʼєра">
                    {["active", "pending", "inactive", "debtor"].map(s => (
                      <button
                        key={s}
                        onClick={() => updateStatus(selected.id, s)}
                        className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${selected.status === s ? STATUS_LABELS[s].color + " ring-2 ring-offset-1 ring-blue-400" : "bg-slate-100 text-slate-500 hover:bg-slate-200"}`}
                      >
                        {STATUS_LABELS[s].label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {!showCashDatePicker && (
                    <button
                      onClick={() => openCashDatePicker(selected.id)}
                      className="bg-emerald-600 text-white rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-emerald-700"
                    >
                      💵 Оплачено готівкою
                    </button>
                  )}
                  <button
                    onClick={handleReturnScooter}
                    className="border border-orange-300 text-orange-700 rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-orange-50"
                  >
                    {selected.rental_type === "battery_only" ? "🔋 Здача акумулятора" : "🛴 Здача скутера"}
                  </button>
                  {selected.contract_pdf_url && (
                    <a href={selected.contract_pdf_url} target="_blank" className="bg-blue-50 text-blue-700 rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-blue-100">
                      📄 Договір
                    </a>
                  )}
                  {selected.return_pdf_url && (
                    <a href={selected.return_pdf_url} target="_blank" className="border border-slate-200 text-slate-600 rounded-xl px-4 py-2.5 text-sm font-medium hover:bg-slate-50">
                      📄 Акт повернення
                    </a>
                  )}
                  <button onClick={() => selectCourier(null)} aria-label="Закрити картку" className="w-10 h-10 rounded-xl border border-slate-200 text-slate-400 hover:text-slate-600 text-lg">×</button>
                </div>
              </div>

              {selected.deleted_at && (
                <div className="border border-red-200 bg-red-50 rounded-xl p-3 mb-4">
                  <p className="text-xs text-red-700 mb-2">
                    🗑 Видалено {new Date(selected.deleted_at).toLocaleString("uk-UA")}. Усі дані збережено — курʼєра можна відновити.
                  </p>
                  <button
                    onClick={handleRestoreCourier}
                    disabled={restoringCourier}
                    className="text-xs font-medium text-red-700 border border-red-300 rounded-lg px-3 py-1.5 hover:bg-red-100 disabled:opacity-60"
                  >
                    {restoringCourier ? "Відновлення..." : "♻️ Відновити з кошика"}
                  </button>
                </div>
              )}

              {(selected.status || "pending") === "pending" && (selected.registration_step ?? 3) < 3 && (
                <div className="border border-amber-200 bg-amber-50 rounded-xl p-3 mb-4">
                  <p className="text-xs text-amber-700 mb-2">
                    Реєстрацію не завершено: зупинився на кроці «{REGISTRATION_STEP_LABELS[selected.registration_step ?? 1]}»
                    {selected.registration_attempts && selected.registration_attempts > 1 ? ` (спроб: ${selected.registration_attempts})` : ""}.
                    Договір ще не підписано.
                  </p>
                  <button
                    onClick={handleDeleteIncomplete}
                    disabled={deletingIncomplete}
                    className="text-xs font-medium text-amber-700 border border-amber-300 rounded-lg px-3 py-1.5 hover:bg-amber-100 disabled:opacity-60"
                  >
                    {deletingIncomplete ? "Видалення..." : "🗑 Видалити незавершену реєстрацію"}
                  </button>
                </div>
              )}

              {showReturnQR && (
                <div className="border border-slate-200 rounded-xl p-4 mb-2 text-center bg-slate-50">
                  <p className="text-xs text-slate-500 mb-3">Кур'єр сканує QR-код і підписує акт повернення</p>
                  <div className="flex justify-center mb-3">
                    <QRCodeSVG
                      value={`${typeof window !== "undefined" ? window.location.origin : ""}/return/${selected.id}?t=${returnToken ?? ""}`}
                      size={160}
                    />
                  </div>
                  <button
                    onClick={() => setShowReturnQR(false)}
                    className="text-xs text-slate-400 hover:text-slate-600"
                  >
                    Сховати QR-код
                  </button>
                </div>
              )}

              {showCashDatePicker && (
                <div className="border border-emerald-200 rounded-xl p-3 mb-2 bg-emerald-50 space-y-2">
                  <p className="text-xs text-slate-600">Дата готівкової оплати:</p>
                  <input
                    type="date"
                    value={cashPaymentDate}
                    onChange={e => setCashPaymentDate(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                  />
                  {cashPreviewLoading ? (
                    <p className="text-xs text-slate-400">Рахуємо суму...</p>
                  ) : (
                    <>
                      <div className="flex gap-2 items-center">
                        <span className="text-slate-500 text-xs w-20 shrink-0">Тариф (заг.)</span>
                        <input
                          type="number"
                          value={cashTariff}
                          onChange={e => setCashTariff(e.target.value)}
                          className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                        />
                        <span className="text-slate-400 text-xs shrink-0">грн/тиж</span>
                      </div>
                      <div className="flex gap-2 items-center">
                        <span className="text-slate-500 text-xs w-20 shrink-0">Оренда</span>
                        <input
                          type="number"
                          value={cashRentAmount}
                          onChange={e => setCashRentAmount(e.target.value)}
                          className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                        />
                        <span className="text-slate-400 text-xs shrink-0">грн</span>
                      </div>
                      <p className="text-slate-600 text-sm font-medium -mt-1">
                        {formatRentDaysBreakdown(Number(cashRentAmount) || 0, Number(cashTariff) || 0)}
                      </p>
                      <div className="flex gap-2 items-center">
                        <span className="text-slate-500 text-xs w-20 shrink-0">Завдаток</span>
                        <input
                          type="number"
                          value={cashDepositAmount}
                          onChange={e => setCashDepositAmount(e.target.value)}
                          className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                        />
                        <span className="text-slate-400 text-xs shrink-0">грн</span>
                      </div>
                      <div className="flex gap-2 items-center">
                        <span className="text-slate-500 text-xs w-20 shrink-0">Пеня</span>
                        <input
                          type="number"
                          value={cashPenaltyAmount}
                          onChange={e => setCashPenaltyAmount(e.target.value)}
                          placeholder="0"
                          className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                        />
                        <span className="text-slate-400 text-xs shrink-0">грн</span>
                      </div>
                      {(Number(cashPenaltyAmount) || 0) > 0 && (
                        <p className="text-[11px] text-amber-600 -mt-1">Пеня запишеться окремим платежем і не додасть оплачених днів.</p>
                      )}
                      <p className="text-xs text-slate-600 font-medium">
                        Разом: {(Number(cashRentAmount) || 0) + (Number(cashDepositAmount) || 0) + (Number(cashPenaltyAmount) || 0)} грн
                      </p>
                    </>
                  )}
                  <div className="flex gap-2">
                    <button
                      onClick={() => confirmCashPayment(selected.id, cashPaymentDate)}
                      disabled={cashPaymentLoading || cashPreviewLoading || !cashPaymentDate}
                      className="flex-1 bg-emerald-600 text-white rounded-lg py-2 text-sm font-medium hover:bg-emerald-700 disabled:opacity-60"
                    >
                      {cashPaymentLoading ? "Обробка..." : "Підтвердити"}
                    </button>
                    <button
                      onClick={() => setShowCashDatePicker(false)}
                      disabled={cashPaymentLoading}
                      className="px-3 text-xs text-slate-400 hover:text-slate-600"
                    >
                      Скасувати
                    </button>
                  </div>
                </div>
              )}

              {showReturnOptions && (
                <div className="border border-slate-200 rounded-xl p-3 mb-2 bg-slate-50 space-y-2">
                  <p className="text-xs text-slate-500 mb-1">Оберіть спосіб здачі {selected.rental_type === "battery_only" ? "акумулятора" : "скутера"}:</p>
                  <button
                    onClick={handleReturnWithAct}
                    className="block w-full text-center bg-orange-500 text-white rounded-xl py-2 text-sm font-medium hover:bg-orange-600"
                  >
                    📝 Здача з підписом Акту Передачі
                  </button>
                  <button
                    onClick={handleReturnWithoutAct}
                    disabled={returnLoading}
                    className="block w-full text-center border border-orange-300 text-orange-600 rounded-xl py-2 text-sm font-medium hover:bg-orange-50 disabled:opacity-60"
                  >
                    {returnLoading ? "Обробка..." : "Здача без підпису Акту Передачі"}
                  </button>
                  <button
                    onClick={() => setShowReturnOptions(false)}
                    className="block w-full text-center text-xs text-slate-400 hover:text-slate-600 pt-1"
                  >
                    Скасувати
                  </button>
                </div>
              )}

              {/* Ключові цифри: борг, оплачено до, взяв/здав, що в боті */}
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                <div className="rounded-xl px-4 py-3 bg-slate-900 text-white">
                  <p className="text-xs text-slate-300">Тариф на тиждень</p>
                  <p className="text-xl font-bold mt-0.5">{getWeeklyPrice(selected).toLocaleString("uk-UA")} грн</p>
                  <p className="text-xs text-slate-300 mt-0.5 truncate">
                    {selected.rental_type === "battery_only"
                      ? `акумулятор · ≈${Math.round(getWeeklyPrice(selected) / 7)} грн/день`
                      : `скутер ${getScooterWeeklyPrice(selected)}${getBatteryWeeklyPrice(selected.battery_types) > 0 ? ` + акумулятор ${getBatteryWeeklyPrice(selected.battery_types)}` : ""} · ≈${Math.round(getWeeklyPrice(selected) / 7)} грн/день`}
                  </p>
                </div>
                <div className={`rounded-xl px-4 py-3 ${debtNow > 0 ? "bg-red-50 border border-red-200" : "bg-slate-50"}`}>
                  <p className="text-xs text-slate-500">Борг</p>
                  <p className={`text-xl font-bold mt-0.5 ${debtNow > 0 ? "text-red-700" : "text-emerald-700"}`}>{debtNow.toLocaleString("uk-UA")} грн</p>
                  <p className="text-xs text-slate-500 mt-0.5">{debtNow > 0 ? "разом з пенею" : "боргу немає"}</p>
                </div>
                <div className={`rounded-xl px-4 py-3 ${!paused && daysToExpiry !== null && daysToExpiry < 0 && selected.status !== "inactive" ? "bg-red-50 border border-red-200" : "bg-slate-50"}`}>
                  <p className="text-xs text-slate-500">Оплачено до</p>
                  <p className="text-xl font-bold mt-0.5">{sub ? new Date(sub.expires_at).toLocaleDateString("uk-UA") : "—"}</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {paused ? "⏸ на паузі" : !sub ? "немає активної підписки" : daysToExpiry !== null && daysToExpiry < 0 ? `прострочено ${-daysToExpiry} дн.` : `ще ${daysToExpiry} дн.`}
                  </p>
                </div>
                <div className="rounded-xl px-4 py-3 bg-slate-50">
                  <p className="text-xs text-slate-500">{lastRental?.ended_at ? "Здав" : "Взяв"} {selected.rental_type === "battery_only" ? "акумулятор" : "скутер"}</p>
                  <p className="text-xl font-bold mt-0.5">{lastRental ? new Date(lastRental.ended_at || lastRental.started_at).toLocaleDateString("uk-UA") : "—"}</p>
                  <p className="text-xs text-slate-500 mt-0.5 truncate">
                    {lastRental ? `${rentalWhat(lastRental)}${lastRental.ended_at ? ` · брав ${new Date(lastRental.started_at).toLocaleDateString("uk-UA")}` : " · зараз у курʼєра"}` : "оренди ще не було"}
                  </p>
                </div>
                <div className="rounded-xl px-4 py-3 bg-blue-50">
                  <p className="text-xs text-blue-800">У боті кнопка «Оплатити»</p>
                  <p className="text-xl font-bold mt-0.5 text-blue-900">{botPreview && !botPreview.paused ? `${botPreview.quote.total.toLocaleString("uk-UA")} грн` : "—"}</p>
                  <p className="text-xs text-blue-800 mt-0.5">{botPreview?.paused ? "на паузі" : selected.status === "debtor" ? "щоб погасити борг" : "за 7 днів"}</p>
                </div>
              </div>

              {showDebtTop && debtSection}

              <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch">
                {/* Ліва колонка */}
                <div className="flex flex-col gap-5 min-w-0">
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">🛵 Оренда і тариф</h3>
                  <div className="space-y-2 text-sm">
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Тип оренди</span>
                  <div className="flex gap-1.5 flex-1">
                    <button
                      onClick={() => setRentalType(selected.id, "scooter")}
                      className={`flex-1 text-xs font-medium rounded-lg px-2 py-1.5 border ${
                        (selected.rental_type || "scooter") === "scooter"
                          ? "bg-blue-50 border-blue-300 text-blue-700"
                          : "border-slate-200 text-slate-500 hover:bg-slate-50"
                      }`}
                    >
                      🛵 Скутер
                    </button>
                    <button
                      onClick={() => setRentalType(selected.id, "battery_only")}
                      className={`flex-1 text-xs font-medium rounded-lg px-2 py-1.5 border ${
                        selected.rental_type === "battery_only"
                          ? "bg-emerald-50 border-emerald-300 text-emerald-700"
                          : "border-slate-200 text-slate-500 hover:bg-slate-50"
                      }`}
                    >
                      🔋 Тільки акумулятор
                    </button>
                  </div>
                </div>
                {selected.rental_type === "battery_only" ? (
                  <>
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-28 shrink-0 text-xs leading-tight">Тариф оренди акумулятора</span>
                      <input
                        type="number"
                        value={selected.weekly_price ?? ""}
                        placeholder={`${getBatteryWeeklyPrice(selected.battery_types)}`}
                        onChange={e => handleFieldChange("weekly_price", e.target.value)}
                        onBlur={e => saveNumberField(selected.id, "weekly_price", e.target.value)}
                        className={fieldInputClass}
                      />
                      <span className="text-slate-400 text-xs shrink-0">
                        {selected.weekly_price ? "грн/тиж" : `грн/тиж (= тариф акумулятора)`}
                      </span>
                    </div>
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-28 shrink-0 text-xs leading-tight">Акумулятор</span>
                      {getBatteryLabels(selected.battery_types).length > 0 ? (
                        <>
                          <span className="text-slate-700 text-sm flex-1">🔋 {getBatteryLabels(selected.battery_types).join(", ")}</span>
                          <button
                            onClick={() => returnBattery(selected.id)}
                            className="text-xs text-red-500 hover:text-red-700 shrink-0"
                          >
                            Здати
                          </button>
                        </>
                      ) : (
                        <>
                          <select
                            value={issueBatteryId}
                            onChange={e => setIssueBatteryId(e.target.value)}
                            className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                          >
                            <option value="">Без акумулятора</option>
                            {BATTERY_OPTIONS.map(b => (
                              <option key={b.id} value={b.id}>{b.label} ({b.weeklyPrice} грн/тиж)</option>
                            ))}
                          </select>
                          <button
                            onClick={() => issueBattery(selected.id)}
                            disabled={!issueBatteryId}
                            className="text-xs text-emerald-600 hover:text-emerald-700 shrink-0 disabled:opacity-40"
                          >
                            Видати
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    {/* Скутер: окремо тариф скутера (couriers.weekly_price або
                        стандартний для міста), окремо оренда додаткового
                        акумулятора (0, якщо не брав), і знизу загальний тариф
                        = скутер + акумулятор — саме він нараховується й
                        виставляється до оплати (getWeeklyPrice). */}
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-28 shrink-0 text-xs leading-tight">Модель електроскутера</span>
                      <input
                        type="text"
                        value={selected.scooter_model || ""}
                        placeholder="Модель електроскутера"
                        onChange={e => handleFieldChange("scooter_model", e.target.value)}
                        onBlur={e => saveField(selected.id, "scooter_model", e.target.value)}
                        className={fieldInputClass}
                      />
                    </div>
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-28 shrink-0 text-xs leading-tight">Тариф оренди скутера</span>
                      <input
                        type="number"
                        value={selected.weekly_price ?? ""}
                        placeholder={`${getCityScooterWeeklyPrice(selected.city)}`}
                        onChange={e => handleFieldChange("weekly_price", e.target.value)}
                        onBlur={e => saveNumberField(selected.id, "weekly_price", e.target.value)}
                        className={fieldInputClass}
                      />
                      <span className="text-slate-400 text-xs shrink-0">
                        {selected.weekly_price ? "грн/тиж" : "грн/тиж (стандарт міста)"}
                      </span>
                    </div>
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-28 shrink-0 text-xs leading-tight">Оренда акумулятора</span>
                      {getBatteryLabels(selected.battery_types).length > 0 ? (
                        <>
                          <span className="text-slate-700 text-sm flex-1">
                            🔋 {getBatteryLabels(selected.battery_types).join(", ")} · <b>{getBatteryWeeklyPrice(selected.battery_types)}</b> грн/тиж
                          </span>
                          <button
                            onClick={() => returnBattery(selected.id)}
                            className="text-xs text-red-500 hover:text-red-700 shrink-0"
                          >
                            Здати
                          </button>
                        </>
                      ) : (
                        <>
                          <span className="text-slate-700 text-sm shrink-0"><b>0</b> грн/тиж</span>
                          <select
                            value={issueBatteryId}
                            onChange={e => setIssueBatteryId(e.target.value)}
                            className="flex-1 min-w-0 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-emerald-500"
                          >
                            <option value="">Без акумулятора</option>
                            {BATTERY_OPTIONS.map(b => (
                              <option key={b.id} value={b.id}>{b.label} ({b.weeklyPrice} грн/тиж)</option>
                            ))}
                          </select>
                          <button
                            onClick={() => issueBattery(selected.id)}
                            disabled={!issueBatteryId}
                            className="text-xs text-emerald-600 hover:text-emerald-700 shrink-0 disabled:opacity-40"
                          >
                            Видати
                          </button>
                        </>
                      )}
                    </div>
                    <div className="flex gap-2 items-center border-t border-slate-100 pt-2">
                      <span className="text-slate-600 w-28 shrink-0 text-xs leading-tight font-medium">Загальний тариф</span>
                      <span className="text-slate-900 text-sm font-semibold flex-1">
                        {getWeeklyPrice(selected)} грн/тиж
                      </span>
                      <span className="text-slate-400 text-xs shrink-0">
                        {getScooterWeeklyPrice(selected)} + {getBatteryWeeklyPrice(selected.battery_types)}
                      </span>
                    </div>
                    {/* Завдаток: за замовчуванням стандартний по місту
                        курʼєра (getDepositAmount), але адмін може задати
                        персональну суму для конкретного курʼєра
                        (couriers.deposit_amount) — саме вона (або, якщо
                        порожньо, стандартна) враховується скрізь: у квитанції
                        на першу оплату (resolveDeposit) і при відніманні
                        завдатку з "Оплачено" в розрахунку боргу
                        (calculateRentalLedger). Порожнє поле = стандартна
                        сума, нічого персонального не зафіксовано. */}
                    <div className="flex gap-2 items-center">
                      <span className="text-slate-400 w-20 shrink-0 text-xs">Завдаток</span>
                      <input
                        type="number"
                        value={selected.deposit_amount ?? ""}
                        placeholder={`${getDepositAmount(selected.city)}`}
                        onChange={e => handleFieldChange("deposit_amount", e.target.value)}
                        onBlur={e => saveNumberField(selected.id, "deposit_amount", e.target.value)}
                        className={fieldInputClass + " w-20 flex-none"}
                      />
                      <span className="text-slate-400 text-xs shrink-0">
                        {selected.deposit_amount == null
                          ? `грн (стандартний для ${selected.city || "цього"} міста)`
                          : "грн (персональний, не стандартний)"}
                      </span>
                    </div>
                  </>
                )}
                  </div>
                  <div className="mt-4">
                  <p className="text-xs text-slate-400 mb-2">Дата старту підписки</p>
                <div className="flex gap-2 items-center">
                  <input
                    type="date"
                    value={dateDraftValue(`sub-start:${selected.id}`, selected.subscription_start_date ? selected.subscription_start_date.slice(0, 10) : "")}
                    onChange={e => setDateDraft(`sub-start:${selected.id}`, e.target.value)}
                    className="flex-1 rounded-xl border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:border-blue-500"
                  />
                  {pendingDates[`sub-start:${selected.id}`] !== undefined && pendingDates[`sub-start:${selected.id}`] !== (selected.subscription_start_date ? selected.subscription_start_date.slice(0, 10) : "") && (
                    <button onClick={() => { updateSubscriptionStart(selected.id, pendingDates[`sub-start:${selected.id}`]); clearDateDraft(`sub-start:${selected.id}`); }} className="text-xs text-blue-600 hover:underline shrink-0">OK</button>
                  )}
                </div>
                {courierPayments.some(p => p.status === "success") && (
                  <button
                    onClick={() => {
                      if (confirm("Перерахувати «Оплачено до» з дати старту підписки та всіх оплат в історії?")) {
                        resyncSubscriptionFromPayments(selected, courierPayments);
                      }
                    }}
                    className="mt-2 text-xs text-blue-600 hover:underline"
                  >
                    🔄 Перерахувати «Оплачено до» з історії оплат
                  </button>
                )}
                  </div>
                  <div className="mt-4 border-t border-slate-100 pt-3">
                    <p className="text-xs text-slate-400 mb-2">Історія тарифу (минулі дні рахуються за тарифом, що діяв тоді)</p>
                    {(tariffChangesByCourier[selected.id] || []).length === 0 ? (
                      <p className="text-xs text-slate-400">Змін не було — увесь період за поточним тарифом {getWeeklyPrice(selected)} грн/тиж.</p>
                    ) : (
                      <div className="space-y-1">
                        {(tariffChangesByCourier[selected.id] || []).map((ch, i) => (
                          <div key={ch.id || i} className="flex items-center justify-between gap-2 text-sm">
                            <span>з <b>{new Date(ch.effective_from).toLocaleDateString("uk-UA")}</b>: {ch.old_price} → {ch.new_price} грн/тиж</span>
                            {ch.id && (
                              <button onClick={() => deleteTariffChange(selected.id, ch.id as string)} aria-label="Видалити запис" className="text-xs text-red-500 hover:text-red-700">✕</button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-end gap-2 mt-3">
                      <label className="text-xs text-slate-500">
                        Тариф змінено з дати
                        <input type="date" value={newTariffDate} onChange={e => setNewTariffDate(e.target.value)} className="block mt-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500" />
                      </label>
                      <label className="text-xs text-slate-500">
                        До цієї дати тариф був, грн/тиж
                        <input type="number" value={newTariffOld} onChange={e => setNewTariffOld(e.target.value)} placeholder="2400" className="block mt-1 w-28 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500" />
                      </label>
                      <button
                        onClick={async () => {
                          const oldP = Number(newTariffOld);
                          if (!newTariffDate || !oldP) { alert("Вкажіть дату зміни і тариф, що був до неї"); return; }
                          // Новий тариф цього запису — той, що діяв після дати: наступний запис історії або поточний.
                          const later = (tariffChangesByCourier[selected.id] || []).find(ch => new Date(ch.effective_from) > new Date(newTariffDate));
                          const newP = later ? later.old_price : getWeeklyPrice(selected);
                          await addTariffChange(selected.id, oldP, newP, new Date(newTariffDate).toISOString());
                          setNewTariffDate(""); setNewTariffOld("");
                        }}
                        className="text-xs font-medium text-blue-700 bg-blue-50 rounded-lg px-3 py-2 hover:bg-blue-100"
                      >
                        + Додати зміну заднім числом
                      </button>
                    </div>
                  </div>
                </section>
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">📅 Історія оренди — взяв / здав</h3>
                {rentalHistoryLoading && rentalHistory.length === 0 ? (
                  <p className="text-xs text-slate-400">Завантаження...</p>
                ) : rentalHistory.length === 0 ? (
                  <p className="text-xs text-slate-400">Періодів оренди ще немає</p>
                ) : (
                  <div className="space-y-2">
                    {rentalHistory.map((r) => {
                      const batteryLabels = getBatteryLabels(r.battery_types);
                      return (
                        <div key={r.id} className="bg-slate-50 border border-slate-100 rounded-lg p-2 text-xs space-y-0.5">
                          <p className="flex justify-between font-medium text-slate-800">
                            <span>
                              {new Date(r.started_at).toLocaleDateString("uk-UA")}
                              {" — "}
                              {r.ended_at ? new Date(r.ended_at).toLocaleDateString("uk-UA") : "дотепер"}
                            </span>
                            {!r.ended_at && <span className="text-green-600">🟢 активний</span>}
                          </p>
                          <p className="flex justify-between text-slate-600">
                            <span>Місто</span><span>{r.city || "—"}</span>
                          </p>
                          <p className="flex justify-between text-slate-600">
                            <span>{batteryLabels.length > 0 && !r.scooter_model ? "Акумулятор" : "Модель скутера"}</span>
                            <span>{r.scooter_model || (batteryLabels.length > 0 ? batteryLabels.join(", ") : "—")}</span>
                          </p>
                          {batteryLabels.length > 0 && r.scooter_model && (
                            <p className="flex justify-between text-slate-600">
                              <span>Акумулятор</span><span>{batteryLabels.join(", ")}</span>
                            </p>
                          )}
                          <p className="flex justify-between text-slate-600">
                            <span>Тариф</span><span>{r.weekly_price ? `${r.weekly_price} грн/тиж` : "—"}</span>
                          </p>
                          <p className="flex justify-between text-slate-600">
                            <span>Договір підписано</span>
                            <span>{r.contract_signed_at ? new Date(r.contract_signed_at).toLocaleDateString("uk-UA") : "—"}</span>
                          </p>
                          {r.ended_at && r.debt_written_off != null && (
                            <p className="mt-1 rounded bg-emerald-50 border border-emerald-100 px-1.5 py-1 text-emerald-800">
                              ✓ Скутер здано, борг анульовано{Number(r.debt_written_off) > 0 ? ` (${Number(r.debt_written_off)} грн)` : ""}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
                </section>
                <section className="rounded-xl border border-slate-200 p-4 flex-1">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">👤 Особисті дані і документи</h3>
                  <div className="space-y-2 text-sm">
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Email</span>
                  <input
                    type="email"
                    value={selected.email || ""}
                    placeholder="email@example.com"
                    onChange={e => handleFieldChange("email", e.target.value)}
                    onBlur={e => saveField(selected.id, "email", e.target.value)}
                    className={fieldInputClass}
                  />
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Місто</span>
                  <select
                    value={selected.city || ""}
                    onChange={e => { handleFieldChange("city", e.target.value); saveField(selected.id, "city", e.target.value); }}
                    className={fieldInputClass}
                  >
                    <option value="">—</option>
                    {["Луцьк", "Рівне", "Львів"].map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Адреса</span>
                  <input
                    type="text"
                    value={selected.address || ""}
                    placeholder="Адреса"
                    onChange={e => handleFieldChange("address", e.target.value)}
                    onBlur={e => saveField(selected.id, "address", e.target.value)}
                    className={fieldInputClass}
                  />
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">РНОКПП</span>
                  <input
                    type="text"
                    value={selected.tax_id || ""}
                    placeholder="1234567890"
                    onChange={e => handleFieldChange("tax_id", e.target.value.replace(/\D/g, "").slice(0, 10))}
                    onBlur={e => saveField(selected.id, "tax_id", e.target.value)}
                    className={fieldInputClass}
                  />
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Паспорт</span>
                  <input
                    type="text"
                    value={selected.passport_series || ""}
                    placeholder="АА 123456"
                    onChange={e => handleFieldChange("passport_series", e.target.value)}
                    onBlur={e => saveField(selected.id, "passport_series", e.target.value)}
                    className={fieldInputClass}
                  />
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Договір</span>
                  <input
                    type="text"
                    value={selected.contract_pdf_url || ""}
                    placeholder="Посилання на PDF договору"
                    onChange={e => handleFieldChange("contract_pdf_url", e.target.value)}
                    onBlur={e => saveField(selected.id, "contract_pdf_url", e.target.value)}
                    className={fieldInputClass + " truncate"}
                  />
                </div>
                <div className="flex gap-2 items-center">
                  <span className="text-slate-400 w-20 shrink-0">Telegram</span>
                  {selected.telegram_chat_id ? (
                    <span className="text-xs font-medium px-2 py-1 rounded-full bg-emerald-100 text-emerald-700">✅ Підключено</span>
                  ) : (
                    <span className="text-xs font-medium px-2 py-1 rounded-full bg-slate-100 text-slate-500">— Не підключено</span>
                  )}
                </div>
                  </div>
                  <div className="mt-4">
              <div className="grid grid-cols-3 gap-2">
                {([
                  ["passport", "📎 Паспорт"],
                  ["propiska", "📎 Прописка"],
                  ["rnokpp", "📎 РНОКПП"],
                ] as const).map(([kind, label]) => {
                  const fileName = docFiles[kind];
                  if (fileName) {
                    return (
                      <a
                        key={kind}
                        href={storagePublicUrl("documents", `${selected.id}/${fileName}`)}
                        target="_blank"
                        className="block text-center border border-slate-200 text-slate-600 rounded-xl py-2 text-xs font-medium hover:bg-slate-50"
                      >
                        {label}
                      </a>
                    );
                  }
                  return (
                    <span
                      key={kind}
                      title={docFilesLoading ? "Завантаження..." : "Документ не знайдено"}
                      className="block text-center border border-slate-100 text-slate-300 rounded-xl py-2 text-xs font-medium cursor-not-allowed"
                    >
                      {label}
                    </span>
                  );
                })}
              </div>
                  </div>
              <p className="text-xs text-slate-400 text-center mt-3">
                Зареєстрований: {new Date(selected.created_at).toLocaleDateString("uk-UA")}
                {selected.contract_signed_at && (
                  <><br/>Договір: {new Date(selected.contract_signed_at).toLocaleDateString("uk-UA")}</>
                )}
                {selected.return_signed_at && (
                  <><br/>Повернення: {new Date(selected.return_signed_at).toLocaleDateString("uk-UA")}</>
                )}
              </p>
                </section>
                  {!showDebtTop && debtSection}
                </div>

                {/* Права колонка */}
                <div className="flex flex-col gap-5 min-w-0">
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">📱 Що бачить курʼєр у Telegram-боті</h3>
                {botPreviewLoading && !botPreview ? (
                  <p className="text-xs text-slate-400">Завантаження...</p>
                ) : !botPreview ? (
                  <p className="text-xs text-slate-400">Не вдалося завантажити</p>
                ) : botPreview.paused ? (
                  <div className="bg-amber-50 border border-amber-100 rounded-lg p-2 text-xs text-amber-800">
                    ⏸ На паузі{botPreview.pausedUntil ? ` до ${new Date(botPreview.pausedUntil).toLocaleDateString("uk-UA")}` : ""} — бот не пропонує оплату, поки триває пауза.
                  </div>
                ) : (
                  <div className="bg-sky-50 border border-sky-100 rounded-lg p-2 text-xs space-y-0.5">
                    <p className="flex justify-between text-slate-600">
                      <span>Статус</span><span>{STATUS_LABELS_UA[botPreview.status] || botPreview.status}</span>
                    </p>
                    {botPreview.debt && (
                      <>
                        <p className="flex justify-between text-slate-600">
                          <span>{botPreview.debt.rentDays > 0 ? `Борг за підписку (${botPreview.debt.rentDays} ${daysWord(botPreview.debt.rentDays)} прострочення)` : "Борг за підписку"}</span><span>{botPreview.debt.rentOwed} грн</span>
                        </p>
                        {botPreview.debt.penalty > 0 && (
                          <p className="flex justify-between text-slate-600">
                            <span>Пеня ({botPreview.debt.penaltyDays} {daysWord(botPreview.debt.penaltyDays)} × {DEBT_PENALTY_PER_DAY} грн)</span><span>{botPreview.debt.penalty} грн</span>
                          </p>
                        )}
                        <p className="flex justify-between font-medium text-slate-800 border-t border-sky-100 pt-0.5">
                          <span>Разом до сплати (борг)</span><span>{botPreview.debt.total} грн</span>
                        </p>
                      </>
                    )}
                    {botPreview.quote.scooterAmount > 0 && (
                      <p className="flex justify-between text-slate-600 pt-0.5">
                        <span>Оренда скутера</span><span>{botPreview.quote.scooterAmount} грн</span>
                      </p>
                    )}
                    {botPreview.quote.batteryAmount > 0 && (
                      <p className="flex justify-between text-slate-600">
                        <span>Акумулятор</span><span>{botPreview.quote.batteryAmount} грн</span>
                      </p>
                    )}
                    {botPreview.quote.penalty > 0 && (
                      <p className="flex justify-between text-slate-600">
                        <span>Пеня ({botPreview.quote.penaltyDays} {daysWord(botPreview.quote.penaltyDays)} × {DEBT_PENALTY_PER_DAY} грн)</span><span>{botPreview.quote.penalty} грн</span>
                      </p>
                    )}
                    {botPreview.quote.deposit > 0 && (
                      <p className="flex justify-between text-slate-600">
                        <span>Завдаток</span><span>{botPreview.quote.deposit} грн</span>
                      </p>
                    )}
                    <p className="flex justify-between font-medium text-sky-700 border-t border-sky-100 pt-0.5">
                      <span>Разом у кнопці «Оплатити»</span><span>{botPreview.quote.total} грн за ще 7 днів</span>
                    </p>
                  </div>
                )}
                </section>
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">💳 Історія платежів</h3>
                {courierPaymentsLoading ? (
                  <p className="text-slate-300 text-sm">Завантаження...</p>
                ) : courierPayments.length === 0 ? (
                  <p className="text-slate-300 text-sm">Платежів ще немає</p>
                ) : (
                  <div className="space-y-2 max-h-64 overflow-y-auto">
                    {(() => { const resetView = applyLedgerReset(courierPayments, selected.subscription_start_date, selected.ledger_reset_at); const paymentPeriods = computePaymentPeriods(resetView.payments, tariffInput(selected, tariffChangesByCourier[selected.id]), selected.rental_type, resetView.start);
                    // Здачі скутера (кожен закритий період оренди) — окремими рядками
                    // серед платежів, у хронологічному порядку (новіші зверху).
                    type HistoryItem = { kind: "pay"; at: number; p: PaymentRecord } | { kind: "ret"; at: number; r: RentalPeriod };
                    const historyItems: HistoryItem[] = [
                      ...courierPayments.map(p => ({ kind: "pay" as const, at: new Date(p.created_at).getTime(), p })),
                      ...rentalHistory.filter(r => r.ended_at).map(r => ({ kind: "ret" as const, at: new Date(r.ended_at as string).getTime(), r })),
                    ].sort((a, b) => b.at - a.at);
                    return historyItems.map((item) => {
                      if (item.kind === "ret") {
                        const r = item.r;
                        const writtenOff = r.debt_written_off != null ? Number(r.debt_written_off) : null;
                        return (
                          <div key={`ret-${r.id}`} className="text-sm border-b border-slate-50 last:border-0 pb-2 last:pb-0">
                            <p className="font-medium text-slate-900">{new Date(r.ended_at as string).toLocaleDateString("uk-UA")}</p>
                            <p className="text-orange-700 text-xs font-medium">
                              🛵 {r.scooter_model ? "Скутер здано" : "Акумулятор здано"}
                              {writtenOff != null && <span className="text-emerald-700"> · борг анульовано{writtenOff > 0 ? ` (${writtenOff} грн)` : ""}</span>}
                            </p>
                            <p className="text-slate-400 text-xs">оренда з {new Date(r.started_at).toLocaleDateString("uk-UA")}</p>
                          </div>
                        );
                      }
                      const p = item.p;
                      const isFailed = p.status === "failed";
                      // Пеня — окремий платіж: без розбивки на скутер/дні.
                      const isPenalty = isPenaltyPayment(p);
                      const deposit = isPenalty ? 0 : (p.deposit || 0);
                      const isBatteryOnly = selected.rental_type === "battery_only";
                      // Курʼєр "лише акумулятор" не має окремого "скутера" —
                      // уся сума (за винятком завдатку) належить акумулятору,
                      // незалежно від того, яке значення battery_amount
                      // випадково збереглось у цьому конкретному платежі
                      // (до бекфілу старих рядків це могло бути ненульовим).
                      const batteryAmount = isBatteryOnly
                        ? p.amount - deposit
                        : batteryAmountForLedger(selected.rental_type, p.battery_amount || 0);
                      const scooterAmount = isBatteryOnly ? 0 : p.amount - deposit - batteryAmount;
                      // Для розбивки "оплачено на N днів" беремо саме ту
                      // частину платежу, що рахується проти тарифу цього
                      // курʼєра (скутер — для звичайних, акумулятор — для
                      // "лише акумулятор"), щоб getWeeklyPrice(selected) і
                      // ця сума були на одній базі.
                      // Акумулятор входить у загальний тариф — на дні йде все, крім завдатку.
                      const rentPortion = isPenalty ? 0 : Math.max(0, p.amount - deposit);
                      const hasBreakdown = !isPenalty && (deposit > 0 || batteryAmount > 0);
                      const period = paymentPeriods[p.id];
                      return (
                        <div key={p.id} className={`flex items-center justify-between text-sm border-b border-slate-50 last:border-0 pb-2 last:pb-0 ${isFailed ? "opacity-70" : ""}`}>
                          <div>
                            {p.wayforpay_id?.startsWith("cash_") ? (
                              <span className="inline-flex items-center gap-1">
                                <input
                                  type="date"
                                  value={dateDraftValue(`payment:${p.id}`, p.created_at.slice(0, 10))}
                                  onChange={e => setDateDraft(`payment:${p.id}`, e.target.value)}
                                  className="font-medium text-slate-900 text-sm bg-transparent border-b border-transparent hover:border-slate-200 focus:border-emerald-500 focus:outline-none -ml-0.5"
                                />
                                {pendingDates[`payment:${p.id}`] !== undefined && pendingDates[`payment:${p.id}`] !== p.created_at.slice(0, 10) && (
                                  <button onClick={() => { updatePaymentDate(p.id, selected.id, pendingDates[`payment:${p.id}`]); clearDateDraft(`payment:${p.id}`); }} className="text-xs text-blue-600 hover:underline shrink-0">OK</button>
                                )}
                              </span>
                            ) : (
                              <p className="font-medium text-slate-900">{new Date(p.created_at).toLocaleDateString("uk-UA")}</p>
                            )}
                            <p className="text-slate-400 text-xs">
                              {p.wayforpay_id?.startsWith("cash_") ? "💵 Готівка" : p.wayforpay_id ? "💳 Онлайн" : "—"}
                              {isFailed && <span className="ml-1 text-red-500 font-medium">❌ Відхилено</span>}
                            </p>
                            {isPenalty && (
                              <p className="text-amber-600 text-xs font-medium mt-0.5">⚠️ Пеня — окремо від оренди, не додає оплачених днів</p>
                            )}
                            {!isFailed && period && rentPortion > 0 && (
                              <>
                                <p className="text-slate-500 text-xs mt-0.5">
                                  Оплата з {period.start.toLocaleDateString("uk-UA")} по {period.end.toLocaleDateString("uk-UA")}
                                </p>
                                <p className="text-slate-600 text-sm font-medium">
                                  {formatRentDaysBreakdown(rentPortion, getWeeklyPrice(selected))}
                                </p>
                              </>
                            )}
                            {!isFailed && !isPenalty && p.wayforpay_id?.startsWith("cash_") ? (
                              <div className="text-slate-400 text-xs mt-0.5 space-y-0.5">
                                {scooterAmount > 0 && (
                                  <p className="flex justify-between gap-3">
                                    <span>Скутер</span><span>{scooterAmount} грн</span>
                                  </p>
                                )}
                                {batteryAmount > 0 && (
                                  <p className="flex justify-between gap-3">
                                    <span>Акумулятор</span><span>{batteryAmount} грн</span>
                                  </p>
                                )}
                                <p className="flex justify-between items-center gap-3">
                                  <span>Завдаток</span>
                                  <span className="flex items-baseline gap-1">
                                    <input
                                      key={`${p.id}-dep-${deposit}`}
                                      type="number"
                                      defaultValue={deposit}
                                      onBlur={e => updatePaymentDeposit(p.id, e.target.value)}
                                      title="Виправити, якщо завдаток вписали помилково — поставте 0, щоб прибрати"
                                      className="w-14 text-right bg-transparent border-b border-transparent hover:border-slate-200 focus:border-emerald-500 focus:outline-none text-slate-600"
                                    />
                                    <span>грн</span>
                                  </span>
                                </p>
                              </div>
                            ) : (
                              !isFailed && hasBreakdown && (
                                <div className="text-slate-400 text-xs mt-0.5 space-y-0.5">
                                  {scooterAmount > 0 && (
                                    <p className="flex justify-between gap-3">
                                      <span>Скутер</span><span>{scooterAmount} грн</span>
                                    </p>
                                  )}
                                  {batteryAmount > 0 && (
                                    <p className="flex justify-between gap-3">
                                      <span>Акумулятор</span><span>{batteryAmount} грн</span>
                                    </p>
                                  )}
                                  {deposit > 0 && (
                                    <p className="flex justify-between gap-3">
                                      <span>Завдаток</span><span>{deposit} грн</span>
                                    </p>
                                  )}
                                </div>
                              )
                            )}
                          </div>
                          {p.wayforpay_id?.startsWith("cash_") && !isFailed ? (
                            <div className="flex items-baseline gap-1">
                              <input
                                key={`${p.id}-amt-${p.amount}`}
                                type="number"
                                defaultValue={p.amount}
                                onBlur={e => updatePaymentAmount(p.id, e.target.value)}
                                className="font-semibold text-slate-900 text-right w-20 bg-transparent border-b border-transparent hover:border-slate-200 focus:border-emerald-500 focus:outline-none"
                              />
                              <span className="text-slate-500 text-xs">грн</span>
                            </div>
                          ) : (
                            <p className={`font-semibold ${isFailed ? "text-red-500 line-through" : "text-slate-900"}`}>{p.amount} грн</p>
                          )}
                        </div>
                      );
                    }); })()}
                  </div>
                )}
                </section>
                <section className="rounded-xl border border-slate-200 p-4">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">Підписка</h3>
                {selected.status === "inactive" ? (
                  <div className="flex gap-2 items-center">
                    <span className="text-slate-400 w-24 shrink-0 text-xs">Скутер здано</span>
                    <input
                      type="date"
                      value={dateDraftValue(`return:${selected.id}`, selected.return_signed_at ? selected.return_signed_at.slice(0, 10) : "")}
                      onChange={e => setDateDraft(`return:${selected.id}`, e.target.value)}
                      className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500"
                    />
                    {pendingDates[`return:${selected.id}`] !== undefined && pendingDates[`return:${selected.id}`] !== (selected.return_signed_at ? selected.return_signed_at.slice(0, 10) : "") && (
                      <button onClick={() => { updateReturnSignedAt(selected.id, pendingDates[`return:${selected.id}`]); clearDateDraft(`return:${selected.id}`); }} className="text-xs text-blue-600 hover:underline shrink-0">OK</button>
                    )}
                  </div>
                ) : subsByCourier[selected.id] ? (() => {
                  const sub = subsByCourier[selected.id];
                  const weeks = weeksAheadPaid(sub.expires_at);
                  return (
                    <div className="text-sm space-y-2">
                      {!isPaused(selected) && weeks >= 2 && (
                        <p className="text-emerald-600 font-medium text-xs">Це і {weeks - 1} {weeksWord(weeks - 1)} наперед</p>
                      )}
                      <p className="text-slate-400 text-xs">Сума останньої оплати: {sub.amount} грн</p>
                    </div>
                  );
                })() : (
                  <p className="text-slate-300 text-sm">Немає активної підписки</p>
                )}
                </section>
                <details key={`gps-${selected.id}`} className="rounded-xl border border-slate-200 p-4">
                  <summary className="text-sm font-semibold text-slate-800 cursor-pointer select-none">📡 Скутер та GPS-блокування</summary>
                  <div className="mt-3">
                <div className="flex gap-2 items-center mb-2">
                  <select
                    value={scooterAssignDraft || courierScooter?.id || ""}
                    onChange={e => setScooterAssignDraft(e.target.value)}
                    className="flex-1 text-sm rounded-lg border border-slate-200 px-2 py-1.5 focus:outline-none focus:border-blue-500"
                  >
                    <option value="">— не прив&apos;язано —</option>
                    {allScooters.map(s => (
                      <option key={s.id} value={s.id}>
                        {s.name}{s.city ? ` · ${s.city}` : ""}{s.courier_id && s.courier_id !== selected.id ? " (зайнятий)" : ""}
                      </option>
                    ))}
                  </select>
                  {(() => {
                    const draft = scooterAssignDraft || courierScooter?.id || "";
                    const current = courierScooter?.id || "";
                    if (draft === current) return null;
                    return draft === "" ? (
                      <button
                        onClick={unassignScooterFromCourier}
                        disabled={scooterAssignLoading}
                        className="text-xs bg-slate-200 text-slate-700 rounded-lg px-3 py-1.5 font-medium hover:bg-slate-300 disabled:opacity-50 shrink-0"
                      >
                        Відв&apos;язати
                      </button>
                    ) : (
                      <button
                        onClick={() => assignScooterToCourier(selected.id, draft)}
                        disabled={scooterAssignLoading}
                        className="text-xs bg-blue-600 text-white rounded-lg px-3 py-1.5 font-medium hover:bg-blue-700 disabled:opacity-50 shrink-0"
                      >
                        Призначити
                      </button>
                    );
                  })()}
                </div>
                {courierScooterLoading ? (
                  <p className="text-xs text-slate-400">Завантаження...</p>
                ) : !courierScooter ? (
                  <p className="text-xs text-slate-400">
                    Скутер ще не прив&apos;язаний до цього кур&apos;єра — обери зі списку вище. Дані трекера (SIM, ID) редагуються на вкладці{" "}
                    <a href="/admin/scooters" className="text-blue-600 hover:underline">Парк скутерів</a> або{" "}
                    <a href="/admin/gps" className="text-blue-600 hover:underline">GPS</a>.
                  </p>
                ) : (
                  <div className="bg-slate-50 border border-slate-100 rounded-lg p-3 text-xs space-y-2">
                    <p className="flex justify-between font-medium text-slate-800">
                      <span>{courierScooter.name}{courierScooter.model ? ` (${courierScooter.model})` : ""}</span>
                      {courierScooter.gps_locked ? (
                        <span className="text-red-600">🔒 Заблоковано</span>
                      ) : (
                        <span className="text-green-600">🟢 Активний</span>
                      )}
                    </p>
                    {!courierScooter.gps_sim_phone ? (
                      <p className="text-slate-400">SIM трекера не вказана (додай у Скутери → GPS)</p>
                    ) : (
                      <div className="flex gap-2 pt-1">
                        {courierScooter.gps_locked ? (
                          <button
                            onClick={unblockCourierScooterGps}
                            disabled={gpsActionLoading}
                            className="px-3 py-1.5 rounded-lg bg-green-600 text-white text-xs font-medium hover:bg-green-700 disabled:opacity-50"
                          >
                            Розблокувати по GPS
                          </button>
                        ) : (
                          <button
                            onClick={blockCourierScooterGps}
                            disabled={gpsActionLoading}
                            className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-medium hover:bg-red-700 disabled:opacity-50"
                          >
                            Заблокувати по GPS
                          </button>
                        )}
                      </div>
                    )}
                    <p className="text-slate-400 mt-1">
                      {courierScooter.gps_last_ack_at ? (
                        <>Трекер відповів: «{courierScooter.gps_last_ack_text}» о {new Date(courierScooter.gps_last_ack_at).toLocaleString("uk-UA")}</>
                      ) : (
                        "Підтвердження від трекера ще не надходило"
                      )}
                    </p>
                  </div>
                )}
                  </div>
                </details>
                <details key={`pause-${selected.id}`} open={!!selected.paused_from} className="rounded-xl border border-slate-200 p-4">
                  <summary className="text-sm font-semibold text-slate-800 cursor-pointer select-none">⏸ Пауза (VIP-виняток)</summary>
                  <div className="mt-3">
                {selected.paused_from ? (
                  <div className="bg-amber-50 border border-amber-100 rounded-lg p-2.5 text-xs space-y-2">
                    <p className="text-amber-800">
                      На паузі з <b>{new Date(selected.paused_from).toLocaleDateString("uk-UA")}</b>
                      {selected.paused_until ? <> по <b>{new Date(selected.paused_until).toLocaleDateString("uk-UA")}</b></> : null}
                      . Оплата не нараховується.
                    </p>
                    <button
                      onClick={() => resumeCourierNow(selected.id)}
                      className="w-full py-1.5 rounded-lg text-xs font-medium bg-amber-600 text-white hover:bg-amber-700"
                    >
                      ▶️ Зняти з паузи зараз
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="date"
                        value={pauseFromDate}
                        onChange={e => setPauseFromDate(e.target.value)}
                        className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500"
                      />
                      <input
                        type="date"
                        value={pauseToDate}
                        onChange={e => setPauseToDate(e.target.value)}
                        className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:border-blue-500"
                      />
                    </div>
                    <button
                      onClick={() => pauseCourier(selected.id, pauseFromDate, pauseToDate)}
                      className="w-full py-1.5 rounded-lg text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200"
                    >
                      ⏸ Поставити на паузу
                    </button>
                  </div>
                )}
                  </div>
                </details>
                <section className="rounded-xl border border-slate-200 p-4 flex-1">
                  <h3 className="text-sm font-semibold text-slate-800 mb-3">📝 Коментар (видно лише в адмінці)</h3>
                <textarea
                  value={selected.admin_comment || ""}
                  onChange={e => handleFieldChange("admin_comment", e.target.value)}
                  onBlur={e => saveField(selected.id, "admin_comment", e.target.value)}
                  placeholder="Нотатка про кур'єра..."
                  rows={3}
                  className="w-full text-sm text-slate-700 bg-transparent border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:border-blue-500 resize-none"
                />
                </section>
              {!selected.deleted_at && (
                <div className="border-t border-slate-100 pt-4 mt-4">
                  <button
                    onClick={handleDeleteCourier}
                    disabled={deletingCourier}
                    className="block w-full text-center text-red-600 border border-red-200 rounded-xl py-2 text-xs font-medium hover:bg-red-50 disabled:opacity-60"
                  >
                    {deletingCourier ? "Видалення..." : "🗑 Видалити курʼєра"}
                  </button>
                </div>
              )}
                </div>
              </div>
            </div>
          </div>
          );
        })()}
      </div>

      {telegramPrompt && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl p-6 max-w-sm w-full shadow-xl">
            <div className="text-3xl mb-2">💵📵</div>
            <h3 className="text-lg font-bold text-slate-900 mb-1">
              Платіж записано: {telegramPrompt.amount} грн
            </h3>
            <p className="text-sm text-slate-500 mb-4">
              {telegramPrompt.name || "Кур'єр"} ще не підключений до Telegram-бота.
              Надішліть йому посилання, щоб він отримував підтвердження й нагадування.
            </p>

            <div className="bg-slate-50 rounded-xl px-3 py-2 text-sm text-slate-700 mb-3 break-all">
              https://t.me/{telegramPrompt.botUsername}
            </div>

            <div className="flex flex-col gap-2">
              <button
                onClick={() => {
                  navigator.clipboard.writeText(`https://t.me/${telegramPrompt.botUsername}`);
                  setLinkCopied(true);
                  setTimeout(() => setLinkCopied(false), 2000);
                }}
                className="w-full bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl py-2.5 text-sm font-medium"
              >
                {linkCopied ? "✅ Скопійовано" : "📋 Скопіювати посилання"}
              </button>

              {telegramPrompt.phone && (
                <a
                  href={`sms:${telegramPrompt.phone}?body=${encodeURIComponent(
                    `Оплату отримано! Приєднайтесь до нашого Telegram-бота, щоб отримувати підтвердження та нагадування: https://t.me/${telegramPrompt.botUsername}`
                  )}`}
                  className="w-full text-center bg-blue-600 hover:bg-blue-700 text-white rounded-xl py-2.5 text-sm font-medium"
                >
                  💬 Надіслати SMS
                </a>
              )}

              <button
                onClick={() => setTelegramPrompt(null)}
                className="w-full text-slate-400 hover:text-slate-600 text-sm py-1"
              >
                Закрити
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
