import { supabaseAdmin } from "@/lib/supabase";
import { computePaymentQuoteById } from "@/lib/quote";
import { getAdminChatIds } from "@/lib/telegram";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;

// Курʼєр (з бота) обрав оплату готівкою на місці — сповіщаємо адмінів
// кнопкою "Підтвердити готівкову оплату" (callback_data "cash_<courierId>"
// обробляється в /api/telegram/webhook). Раніше це був окремий роут
// /api/cash-payment-request, який викликався з особистого кабінету.
export async function requestCashPayment(courierId: string): Promise<{ ok: boolean; error?: string }> {
  const { data: courier, error } = await supabaseAdmin
    .from("couriers")
    .select("full_name, phone, city, weekly_price, rental_type, battery_types")
    .eq("id", courierId)
    .single();

  if (error || !courier) return { ok: false, error: "Кур'єра не знайдено" };

  // Скільки готівки очікувати — та сама сума, що й у кнопці «Оплатити» в
  // боті (@/lib/quote): оренда (не менше тижня, або весь борг) + пеня +
  // завдаток при новому взятті. Раніше тут завжди був рівно тижневий тариф,
  // навіть коли курʼєр мав борг.
  const quote = await computePaymentQuoteById(courierId);
  if (!quote) return { ok: false, error: "Кур'єра не знайдено" };
  const split = { scooterAmount: quote.scooterAmount, batteryAmount: quote.batteryAmount };
  const deposit = quote.deposit;
  const penalty = quote.penalty;
  const amount = quote.total;

  const adminChatIds = getAdminChatIds();
  if (!BOT_TOKEN || adminChatIds.length === 0) return { ok: false, error: "Бот не налаштований" };

  let delivered = 0;
  for (const chatId of adminChatIds) {
    const res = await fetch(`${API}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        parse_mode: "HTML",
        text:
          "💵 <b>Кур'єр обрав оплату готівкою на місці</b>\n\n" +
          `${courier.full_name}\n${courier.phone}\n${courier.city || ""}\n` +
          (split.batteryAmount > 0 || deposit > 0 || penalty > 0
            ? [
                ...(split.scooterAmount > 0 ? [`оренда скутера ${split.scooterAmount} грн`] : []),
                ...(split.batteryAmount > 0 ? [`оренда акумулятора ${split.batteryAmount} грн`] : []),
                ...(penalty > 0 ? [`пеня ${penalty} грн`] : []),
                ...(deposit > 0 ? [`завдаток за скутер ${deposit} грн`] : []),
              ].join(" + ") + ` = <b>${amount} грн</b>\n\n`
            : `${amount} грн/тиж\n\n`) +
          "Підтвердіть кнопкою нижче, коли отримаєте готівку — підписка активується автоматично.",
        reply_markup: {
          inline_keyboard: [[{ text: "💵 Підтвердити готівкову оплату", callback_data: `cash_${courierId}` }]],
        },
      }),
    });
    if (res.ok) delivered++;
  }

  if (delivered === 0) return { ok: false, error: "Не вдалося сповістити адміністратора" };
  return { ok: true };
}
