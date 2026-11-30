import { supabaseAdmin } from "@/lib/supabase";
import {
  getWeeklyPrice,
  getBatteryWeeklyPrice,
  daysOverdue,
  resolveDeposit,
  rentDueNow,
  splitRentForDisplay,
  DEBT_PENALTY_PER_DAY,
} from "@/lib/pricing";
import { loadCourierDebtLedger } from "@/lib/debt";
import { shouldChargeDeposit } from "@/lib/rental-history";

// ЄДИНЕ місце, де рахується "скільки курʼєр має заплатити зараз". Його
// використовують: кнопка «Оплатити» в боті, прев'ю бота в адмінці,
// онлайн-інвойс Monobank, нагадування перед закінченням підписки (cron
// remind) і повідомлення про прострочення (cron overdue-courier). Раніше
// кожне з цих місць рахувало суму по-своєму: нагадування брало суму
// ОСТАННЬОГО платежу (subscriptions.amount — разом із завдатком, напр.
// 3500 замість 2100), повідомлення про прострочення — лише борг із
// леджера без мінімуму в тиждень, а кнопка — теж без мінімуму (300 грн
// "за ще 7 днів" для курʼєра, що прострочив на день — Павлюк Максим,
// 30.11.2026). Тепер будь-яке повідомлення з сумою бере її звідси.
export type QuoteCourier = {
  id: string;
  city: string | null;
  weekly_price: number | null;
  rental_type: string | null;
  battery_types: string[] | null;
  status: string | null;
  debt_amount: number | null;
  debt_auto: boolean | null;
  no_penalty: boolean | null;
  subscription_start_date: string | null;
  deposit_amount: number | null;
};

export const QUOTE_COURIER_COLUMNS =
  "id, city, weekly_price, rental_type, battery_types, status, debt_amount, debt_auto, no_penalty, subscription_start_date, deposit_amount";

export type PaymentQuote = {
  weeklyPrice: number;   // загальний тижневий тариф (скутер + акумулятор)
  rentDue: number;       // оренда до оплати (не менше тижневого тарифу)
  realRentDebt: number;  // фактичний борг за оренду з леджера (0, якщо не прострочено)
  scooterAmount: number; // розбивка rentDue для показу
  batteryAmount: number;
  penalty: number;
  penaltyDays: number;
  daysLate: number;
  deposit: number;
  total: number;         // rentDue + penalty + deposit — саме стільки й виставляється
};

export async function computePaymentQuote(courier: QuoteCourier): Promise<PaymentQuote> {
  const weeklyPrice = getWeeklyPrice(courier);
  const batteryWeekly = getBatteryWeeklyPrice(courier.battery_types);

  const { data: lastActive } = await supabaseAdmin
    .from("subscriptions")
    .select("expires_at")
    .eq("courier_id", courier.id)
    .eq("status", "active")
    .order("expires_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const late = lastActive ? daysOverdue(lastActive.expires_at) : 0;

  let rentDue = weeklyPrice;
  let realRentDebt = 0;
  let penalty = 0;
  let daysLate = 0;
  const manualDebt = courier.status === "debtor" && courier.debt_auto === false && typeof courier.debt_amount === "number";
  if (manualDebt) {
    // Адмін вручну зафіксував суму боргу — довіряємо їй.
    rentDue = courier.debt_amount as number;
    realRentDebt = rentDue;
  } else if (late > 0) {
    const ledger = await loadCourierDebtLedger(courier.id, weeklyPrice, courier.subscription_start_date, null, !!courier.no_penalty, resolveDeposit(courier, true));
    realRentDebt = ledger.remainingDebt;
    rentDue = rentDueNow(weeklyPrice, ledger.remainingDebt);
    penalty = ledger.penalty;
    daysLate = ledger.daysLate;
  }

  const deposit = resolveDeposit(courier, await shouldChargeDeposit(courier.id));
  const split = splitRentForDisplay(courier.rental_type, rentDue, batteryWeekly);
  return {
    weeklyPrice,
    rentDue,
    realRentDebt,
    scooterAmount: split.scooterAmount,
    batteryAmount: split.batteryAmount,
    penalty,
    penaltyDays: penalty > 0 ? Math.round(penalty / DEBT_PENALTY_PER_DAY) : 0,
    daysLate,
    deposit,
    total: rentDue + penalty + deposit,
  };
}

export async function computePaymentQuoteById(courierId: string): Promise<PaymentQuote | null> {
  const { data } = await supabaseAdmin
    .from("couriers")
    .select(QUOTE_COURIER_COLUMNS)
    .eq("id", courierId)
    .maybeSingle();
  if (!data) return null;
  return computePaymentQuote(data as unknown as QuoteCourier);
}
