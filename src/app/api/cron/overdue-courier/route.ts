import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { daysOverdue } from "@/lib/pricing";
import { computePaymentQuoteById } from "@/lib/quote";
import { isPaused, resumeExpiredPauses } from "@/lib/pause";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;

async function sendMessage(chatId: number | string, text: string) {
  await fetch(`${API}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: "HTML" }),
  });
}

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Спершу знімаємо паузу з усіх, у кого заплановане paused_until уже настало.
    await resumeExpiredPauses();

    const now = new Date();

    const { data: overdueSubs, error } = await supabaseAdmin
      .from("subscriptions")
      .select(`
        id, expires_at, amount, courier_id,
        courier:couriers(id, full_name, city, weekly_price, rental_type, battery_types, no_penalty, telegram_chat_id, paused_from, subscription_start_date, deposit_amount)
      `)
      .eq("status", "active")
      .lt("expires_at", now.toISOString());

    if (error) {
      console.error("Cron overdue-courier error:", error);
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (!overdueSubs || overdueSubs.length === 0) {
      return NextResponse.json({ ok: true, notified: 0, blocked: 0 });
    }

    let notified = 0;
    let blocked = 0;

    for (const sub of overdueSubs) {
      const courier = sub.courier as unknown as {
        id: string;
        full_name: string;
        city: string;
        weekly_price: number | null;
        no_penalty: boolean | null;
        telegram_chat_id: number | null;
        paused_from: string | null;
        subscription_start_date: string | null;
      } | null;

      if (!courier || !courier.telegram_chat_id) continue;
      if (isPaused(courier)) continue;

      const late = daysOverdue(sub.expires_at);
      if (late < 1) continue;

      // Сума — з того самого розрахунку, що й кнопка «Оплатити» в боті та
      // онлайн-інвойс (@/lib/quote): оренда (не менше тижневого тарифу) +
      // пеня. Раніше тут був лише борг із леджера без мінімуму — курʼєр, що
      // прострочив на день, отримував "Сума до сплати: 300 грн".
      const quote = await computePaymentQuoteById(courier.id);
      if (!quote) continue;
      const noPenalty = !!courier.no_penalty;
      const penalty = quote.penalty;
      const total = quote.total;
      const breakdown = penalty > 0 ? ` (оренда ${quote.rentDue} + пеня ${penalty})` : "";
      const ledger = { daysLate: quote.daysLate };
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://powerdrive.in.ua";
      const payUrl = `${appUrl}/payment/${sub.courier_id}`;

      if (late === 3) {
        await sendMessage(
          courier.telegram_chat_id,
          `🚫 <b>Скутер заблоковано</b>\n\n` +
          `Ваша оренда прострочена вже 3 дні. Скутер PowerDrive тимчасово заблоковано до погашення заборгованості.\n\n` +
          `💰 Сума до сплати: <b>${total} грн</b>${breakdown}\n\n` +
          `Будь ласка, оберіть один із варіантів:\n\n` +
          `1️⃣ Сплатіть заборгованість — скутер розблокується автоматично\n` +
          `<a href="${payUrl}">💳 Оплатити онлайн</a>\n\n` +
          `2️⃣ Поверніть скутер — зв'яжіться з адміністратором для здачі скутера\n` +
          `📞 (066) 383 38 78`
        );
        blocked++;
      } else {
        await sendMessage(
          courier.telegram_chat_id,
          `⚠️ <b>Прострочена оплата оренди</b>\n\n` +
          `Ваша підписка на електроскутер PowerDrive закінчилась <b>${new Date(sub.expires_at).toLocaleDateString("uk-UA")}</b>.\n\n` +
          `Минуло днів прострочення: <b>${late}</b>\n` +
          // Дні тут — ledger.daysLate (та сама дата, з якої порахована
          // penalty), а не "late" вище (той зав'язаний на subscriptions.expires_at
          // і керує лише тригером блокування на 3-й день) — інакше 50×дні
          // може не збігатися з показаною сумою пені.
          (noPenalty ? "\n" : `Пеня: 50 грн × ${ledger.daysLate} ${ledger.daysLate === 1 ? "день" : "дні"} = ${penalty} грн\n\n`) +
          `💰 Сума до сплати: <b>${total} грн</b>${breakdown}\n\n` +
          `<a href="${payUrl}">💳 Оплатити онлайн</a>\n\n` +
          `Або зверніться до адміністратора для оплати готівкою.` +
          (noPenalty ? "" : `\n\nКожен наступний день прострочення додає +50 грн пені.`)
        );
      }
      notified++;
    }

    console.log(`Cron overdue-courier: notified ${notified}, blocked ${blocked}`);
    return NextResponse.json({ ok: true, notified, blocked });
  } catch (error) {
    console.error("Cron overdue-courier error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}