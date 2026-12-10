import { supabaseAdmin } from "@/lib/supabase";
import { calculateDebtLedger, type DebtLedger, type RecalcPaymentInput, type TariffChange, type TariffInput } from "@/lib/pricing";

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
  const payments = (data || []) as RecalcPaymentInput[];
  const tariff = await loadTariff(courierId, weeklyPrice);
  return calculateDebtLedger(tariff, subscriptionStartDate, returnDate, payments, noPenalty, depositAmount);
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
