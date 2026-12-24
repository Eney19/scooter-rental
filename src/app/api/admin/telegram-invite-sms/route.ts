import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { normalizePhone } from "@/lib/phone";
import { IS_TEST_ENV } from "@/lib/env";

// Запрошення в Telegram-бот через SMS. Бот не може написати людині першим
// (Telegram це забороняє), тому надсилаємо курʼєру SMS з його особистим
// посиланням t.me/<bot>?start=<courierId>: відкрив посилання, натиснув
// «Старт» — і його одразу привʼязано до картки (обробник /start у
// /api/telegram/webhook), без ділення номером.
export async function POST(req: NextRequest) {
  try {
    const { courierId } = await req.json();
    if (!courierId) {
      return NextResponse.json({ success: false, error: "courierId is required" }, { status: 400 });
    }

    const { data: courier } = await supabaseAdmin
      .from("couriers")
      .select("id, phone, telegram_chat_id")
      .eq("id", courierId)
      .maybeSingle();
    if (!courier) {
      return NextResponse.json({ success: false, error: "Курʼєра не знайдено" }, { status: 404 });
    }
    if (courier.telegram_chat_id) {
      return NextResponse.json({ success: false, error: "Курʼєр уже підключений до Telegram" }, { status: 400 });
    }
    const phone = normalizePhone(courier.phone || "");
    if (!/^\+380\d{9}$/.test(phone)) {
      return NextResponse.json({ success: false, error: `Некоректний номер телефону: ${courier.phone || "—"}` }, { status: 400 });
    }

    // Тестове середовище: SMS не відправляємо, лише повертаємо посилання.
    if (IS_TEST_ENV) {
      const botUsername = process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || "powerdrive_scooter_bot";
      console.log("[test env] invite SMS skipped, link:", `https://t.me/${botUsername}?start=${courier.id}`);
      return NextResponse.json({ success: true, testMode: true });
    }

    const token = process.env.TURBOSMS_TOKEN;
    if (!token) {
      return NextResponse.json({ success: false, error: "SMS не налаштовано (немає TURBOSMS_TOKEN)" }, { status: 500 });
    }
    const sender = process.env.TURBOSMS_SENDER || "MSG-UA";
    const botUsername = process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || "powerdrive_scooter_bot";
    const link = `https://t.me/${botUsername}?start=${courier.id}`;
    const text = `PowerDrive: оплата оренди і нагадування в Telegram. Відкрийте і натисніть Старт: ${link}`;

    const response = await fetch("https://api.turbosms.ua/message/send.json", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ recipients: [phone], sms: { sender, text } }),
    });
    const result = await response.json().catch(() => null);
    console.log("telegram-invite-sms TurboSMS response:", result);

    // TurboSMS: 0 / 8xx — прийнято; інші коди — помилка (напр., брак коштів, невірний номер).
    const code = typeof result?.response_code === "number" ? result.response_code : -1;
    const itemCode = typeof result?.response_result?.[0]?.response_code === "number" ? result.response_result[0].response_code : code;
    const accepted = response.ok && (code === 0 || (code >= 800 && code < 900)) && (itemCode === 0 || (itemCode >= 800 && itemCode < 900));
    if (!accepted) {
      const reason = result?.response_result?.[0]?.response_status || result?.response_status || `HTTP ${response.status}`;
      return NextResponse.json({ success: false, error: `SMS не відправлено: ${reason}` }, { status: 502 });
    }

    return NextResponse.json({ success: true, phone });
  } catch (error) {
    console.error("telegram-invite-sms error:", error);
    return NextResponse.json({ success: false, error: "Помилка надсилання SMS" }, { status: 500 });
  }
}
