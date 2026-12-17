import { supabaseAdmin } from "@/lib/supabase";
import { applyLedgerReset, calculateDebtLedger, getWeeklyPrice, resolveDeposit, type DebtLedger, type RecalcPaymentInput, type TariffChange, type TariffInput } from "@/lib/pricing";

// Єдине місце, де серверні роути дістають повну історію платежів кур'єра і
// рахують його реальний борг за методикою: Нараховано (дні оренди × денна
// ставка) − Оплачено (сума фактичних оплат за скутер) = Залишок боргу,
// плюс пеня окремо. Раніше кожен роут (готівкова/онлайн оплата, Telegram-
// бот, cron-и) рахував "скільки винен" по-своєму — від поточної
// subscriptions.expires_at, без історії платежів — і ці числа могли
// розходитися між собою й з тим, що показує адмінка. Тепер усі йдуть сюди.
export async function loadCourierDebtLedger(
  courierId: string,
  weeklyPrice: number,
  subscriptionStartDate: string | Date | null,
  returnDate: string | Date | null,
  noPenalty = false,
  depositAmount = 0
): Promise<DebtLedger> {
  const { data } = await supabaseAdmin
    .from("payments")
    .select("amount, deposit, battery_amount, status, created_at, type")
    .eq("courier_id", courierId)
    .in("status", ["success", "failed"]);
  const reset = applyLedgerReset((data || []) as RecalcPaymentInput[], subscriptionStartDate, await loadLedgerResetAt(courierId));
  const tariff = await loadTariff(courierId, weeklyPrice);
  return calculateDebtLedger(tariff, reset.start, returnDate, reset.payments, noPenalty, depositAmount);
}

// Дата останнього анулювання боргу (здача скутера). Якщо колонки ще нема —
// null, тобто рахуємо як раніше.
export async function loadLedgerResetAt(courierId: string): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from("couriers")
    .select("ledger_reset_at")
    .eq("id", courierId)
    .maybeSingle();
  if (error || !data) return null;
  return (data as { ledger_reset_at?: string | null }).ledger_reset_at ?? null;
}

// Курʼєр здає скутер: увесь борг (оренда + пеня, або сума, зафіксована
// адміном вручну) анулюється. Повертає анульовану суму — її записуємо в
// історію оренди; з цього моменту леджер рахує з нуля (ledger_reset_at),
// і при повторному взятті оренда рахується від нової видачі.
export async function writeOffDebtOnReturn(courierId: string, at: string): Promise<number> {
  let writtenOff = 0;
  const { data: c } = await supabaseAdmin
    .from("couriers")
    .select("city, weekly_price, rental_type, battery_types, subscription_start_date, no_penalty, deposit_amount, debt_amount, debt_auto")
    .eq("id", courierId)
    .maybeSingle();
  if (c) {
    try {
      if (c.debt_auto === false && c.debt_amount != null) {
        writtenOff = Number(c.debt_amount) || 0;
      } else {
        const ledger = await loadCourierDebtLedger(courierId, getWeeklyPrice(c), c.subscription_start_date, null, !!c.no_penalty, resolveDeposit(c, true));
        writtenOff = Math.max(0, Math.round(ledger.totalOwed));
      }
    } catch (e) {
      console.error("writeOffDebtOnReturn: ledger failed", e);
    }
  }
  await supabaseAdmin
    .from("couriers")
    .update({ debt_since: null, debt_amount: null, debt_auto: true })
    .eq("id", courierId);
  // Окремим запитом: якщо колонки ще нема, решта здачі все одно пройде.
  const { error } = await supabaseAdmin.from("couriers").update({ ledger_reset_at: at }).eq("id", courierId);
  if (error) console.error("writeOffDebtOnReturn: ledger_reset_at update failed", error);
  return writtenOff;
}

// Тариф курʼєра з історією змін (tariff_changes): минулі дні рахуються за
// тарифом, що діяв тоді. Якщо таблиці ще немає або змін не було — просто
// поточний тариф, як раніше.
export async function loadTariff(courierId: string, currentWeekly: number): Promise<TariffInput> {
  const { data, error } = await supabaseAdmin
    .from("tariff_changes")
    .select("effective_from, old_price, new_price")
    .eq("courier_id", courierId)
    .order("effective_from", { ascending: true });
  if (error || !data || data.length === 0) return currentWeekly;
  return { current: currentWeekly, changes: data as TariffChange[] };
}

// Записати зміну тарифу (діє з effectiveFrom, за замовчуванням — з сьогодні).
export async function recordTariffChange(courierId: string, oldPrice: number, newPrice: number, effectiveFrom: Date = new Date()): Promise<void> {
  if (!oldPrice || !newPrice || oldPrice === newPrice) return;
  const { error } = await supabaseAdmin.from("tariff_changes").insert({
    courier_id: courierId,
    effective_from: effectiveFrom.toISOString(),
    old_price: oldPrice,
    new_price: newPrice,
  });
  if (error) console.error("recordTariffChange failed", error);
}
