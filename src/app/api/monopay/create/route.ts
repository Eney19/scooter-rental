import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { getBatteryWeeklyPrice, getBatteryLabels, batteryAmountForLedger, PENALTY_PAYMENT_TYPE } from "@/lib/pricing";
import { computePaymentQuote } from "@/lib/quote";

const MONOBANK_TOKEN = process.env.MONOBANK_TOKEN!;
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || "https://powerdrive.in.ua";

export async function POST(req: NextRequest) {
  try {
    const { courierId } = await req.json();

    // Отримуємо дані курʼєра
    const { data: courier, error } = await supabaseAdmin
    .from("couriers")
    .select("full_name, phone, email, city, weekly_price, rental_type, battery_types, status, debt_amount, debt_auto, no_penalty, telegram_chat_id, subscription_start_date, deposit_amount")
    .eq("id", courierId)
    .single();

  if (error || !courier) {
    return NextResponse.json({ success: false, error: "Кур'єра не знайдено" }, { status: 404 });
  }

  // Оплата онлайн доступна лише після підключення Telegram-бота: уся
  // комунікація (чек, історія оплат, нагадування) відбувається в боті.
  if (!courier.telegram_chat_id) {
    const botUsername = process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || "powerdrive_scooter_bot";
    return NextResponse.json({
      success: false,
      needTelegram: true,
      botUrl: `https://t.me/${botUsername}?start=${courierId}`,
      error: "Спочатку підключіть Telegram-бота (натисніть /start) — оплата доступна через нього.",
    }, { status: 403 });
  }

  const batteryWeeklyPrice = getBatteryWeeklyPrice(courier.battery_types);
  const batteryLabels = getBatteryLabels(courier.battery_types);

  // Сума — з єдиного спільного розрахунку (@/lib/quote), тож інвойс завжди
  // збігається з тим, що курʼєр бачить у боті й у нагадуваннях. Пеня —
  // окремим платежем (type "penalty", рядок "<reference>_penalty"), щоб вона
  // не перетворювалась на "оплачені" дні оренди; сума інвойсу та сама.
  const quote = await computePaymentQuote({ ...courier, id: courierId });
  const rentAmount = quote.rentDue;
  const penaltyAmount = quote.penalty;
  const deposit = quote.deposit;

  const amountUAH = rentAmount + penaltyAmount + deposit;
  // Курʼєр "лише акумулятор" не орендує скутер узагалі — не підписуємо
  // йому в банківському інвойсі вигадану "оренду скутера".
  const rentLabel = courier.rental_type === "battery_only" ? "Оренда акумулятора" : "Оренда скутера";
    const amountKopecks = amountUAH * 100; // Monobank приймає суму в копійках

    const reference = `powerdrive_${courierId}_${Date.now()}`;

    // Зберігаємо платіж зі статусом pending
    await supabaseAdmin.from("payments").insert({
      courier_id: courierId,
      amount: rentAmount + deposit,
      deposit,
      battery_amount: batteryAmountForLedger(courier.rental_type, batteryWeeklyPrice),
      type: "weekly_rent",
      status: "pending",
      wayforpay_id: reference, // використовуємо це поле для reference
    });
    if (penaltyAmount > 0) {
      await supabaseAdmin.from("payments").insert({
        courier_id: courierId,
        amount: penaltyAmount,
        deposit: 0,
        battery_amount: 0,
        type: PENALTY_PAYMENT_TYPE,
        status: "pending",
        wayforpay_id: `${reference}_penalty`,
      });
    }

    // Створюємо інвойс через Monobank API
    const response = await fetch("https://api.monobank.ua/api/merchant/invoice/create", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Token": MONOBANK_TOKEN,
      },
      body: JSON.stringify({
        amount: amountKopecks,
        ccy: 980, // UAH
        merchantPaymInfo: {
          reference,
          destination: (
            deposit > 0
              ? `${rentLabel} ${rentAmount} грн${penaltyAmount > 0 ? ` + пеня ${penaltyAmount} грн` : ""} + завдаток ${deposit} грн — ${courier.full_name} (${courier.city || ""})`
              : `${rentLabel} — ${courier.full_name} (${courier.city || ""})`
          ).trim(),
        },
        redirectUrl: `${APP_URL}/payment/success`,
        webHookUrl: `${APP_URL}/api/monopay/webhook`,
      }),
    });

    const data = await response.json();
    console.log("Monobank create invoice response:", data);

    if (!response.ok || !data.pageUrl) {
      console.error("Monobank invoice creation failed:", data);
      // Інвойс не створено — рядки, вставлені вище як "pending", інакше
      // назавжди висіли б в адмінці як "⏳ Застаріла", ніби курʼєр почав і
      // кинув оплату.
      await supabaseAdmin
        .from("payments")
        .update({ status: "failed" })
        .in("wayforpay_id", [reference, `${reference}_penalty`])
        .eq("status", "pending");
      return NextResponse.json({ success: false, error: "Помилка створення платежу" }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      pageUrl: data.pageUrl,
      invoiceId: data.invoiceId,
      amount: amountUAH,
      rentAmount,
      deposit,
      batteryWeeklyPrice,
      batteryLabels,
    });
  } catch (error) {
    console.error("Monobank create error:", error);
    return NextResponse.json({ success: false, error: "Помилка створення платежу" }, { status: 500 });
  }
}
