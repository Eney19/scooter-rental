import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { PDFDocument } from "pdf-lib";
import { closeRentalPeriod } from "@/lib/rental-history";
import { writeOffDebtOnReturn } from "@/lib/debt";
import { storagePublicUrl } from "@/lib/env";

function topY(top: number, pageHeight: number) {
  return pageHeight - top;
}

export async function POST(req: NextRequest) {
  try {
    const { courierId, signatureDataUrl, token } = await req.json();

    if (!courierId || !signatureDataUrl) {
      return NextResponse.json({ success: false, error: "Відсутні дані" }, { status: 400 });
    }

    const { data: courier, error: courierErr } = await supabaseAdmin
      .from("couriers")
      .select("id, full_name, status, return_token, return_token_expires_at")
      .eq("id", courierId)
      .single();

    if (courierErr || !courier) {
      return NextResponse.json({ success: false, error: "Кур'єра не знайдено" }, { status: 404 });
    }

    // Здати скутер можна лише за QR, який щойно показав адмін/менеджер
    // (одноразовий токен на 30 хв). Кур'єр сам, зі збереженого посилання,
    // здати не може.
    const tokenOk =
      typeof token === "string" && token.length > 0 &&
      courier.return_token === token &&
      !!courier.return_token_expires_at &&
      new Date(courier.return_token_expires_at).getTime() > Date.now();
    if (!tokenOk) {
      return NextResponse.json({ success: false, error: "Посилання для здачі недійсне або застаріло. Попросіть менеджера показати новий QR-код." }, { status: 403 });
    }
    if (courier.status === "inactive") {
      return NextResponse.json({ success: false, error: "Скутер вже здано." }, { status: 409 });
    }
    // Токен одноразовий — гасимо одразу.
    await supabaseAdmin.from("couriers").update({ return_token: null, return_token_expires_at: null }).eq("id", courierId);

    // Шукаємо найновіший підписаний договір цього кур'єра напряму в Storage
    const { data: files, error: listErr } = await supabaseAdmin.storage
      .from("documents")
      .list("contracts", { limit: 1000, sortBy: { column: "created_at", order: "desc" } });

    if (listErr || !files) {
      return NextResponse.json({ success: false, error: "Помилка доступу до сховища договорів" }, { status: 500 });
    }

    const courierFiles = files
      .filter((f) => f.name.startsWith(`contract-${courierId}-`))
      .sort((a, b) => (b.name > a.name ? 1 : -1));

    if (courierFiles.length === 0) {
      return NextResponse.json({ success: false, error: "Договір кур'єра не знайдено" }, { status: 404 });
    }

    const contractPath = `contracts/${courierFiles[0].name}`;
    const { data: contractFile, error: downloadErr } = await supabaseAdmin.storage
      .from("documents")
      .download(contractPath);

    if (downloadErr || !contractFile) {
      return NextResponse.json({ success: false, error: "Не вдалося завантажити договір" }, { status: 500 });
    }

    const contractBytes = await contractFile.arrayBuffer();
    const pdfDoc = await PDFDocument.load(contractBytes);

    const pages = pdfDoc.getPages();
    const pageAct = pages[6]; // 7-ма сторінка (акт), індекс 6
    const hA = pageAct.getHeight();

    // Підпис кур'єра (Наймач - Повернув, ліва колонка x=90)
    const courierSigBase64 = signatureDataUrl.replace(/^data:image\/png;base64,/, "");
    const courierSigBytes = Buffer.from(courierSigBase64, "base64");
    const courierSigImage = await pdfDoc.embedPng(courierSigBytes);
    pageAct.drawImage(courierSigImage, { x: 90, y: topY(740, hA), width: 85, height: 26 });

    // Підпис ФОП (Наймодавець - Прийняв, права колонка x=330)
    try {
      const fopSigRes = await fetch(storagePublicUrl("templates", "signature-fop.png"));
      if (fopSigRes.ok) {
        const fopSigBytes = await fopSigRes.arrayBuffer();
        const fopSigImage = await pdfDoc.embedPng(new Uint8Array(fopSigBytes));
        pageAct.drawImage(fopSigImage, { x: 330, y: topY(740, hA), width: 85, height: 26 });
      }
    } catch {
      console.log("FOP signature not found for return act");
    }

    const updatedPdfBytes = await pdfDoc.save();
    const updatedPdfBuffer = Buffer.from(updatedPdfBytes);
    const fileName = "contracts/return-" + courierId + "-" + Date.now() + ".pdf";

    await supabaseAdmin.storage.from("documents").upload(fileName, updatedPdfBuffer, {
      contentType: "application/pdf",
      upsert: true,
    });
    const { data: urlData } = supabaseAdmin.storage.from("documents").getPublicUrl(fileName);
    const returnPdfUrl = urlData.publicUrl;

    const now = new Date().toISOString();
    // Здав скутер — увесь борг анулюється (записується в історію оренди).
    const writtenOff = await writeOffDebtOnReturn(courierId, now);

    await supabaseAdmin
      .from("couriers")
      .update({
        status: "inactive",
        return_signed_at: now,
        return_pdf_url: returnPdfUrl,
      })
      .eq("id", courierId);

    await supabaseAdmin
      .from("subscriptions")
      .update({ status: "cancelled" })
      .eq("courier_id", courierId)
      .eq("status", "active");

    await closeRentalPeriod(courierId, now, writtenOff);

    return NextResponse.json({ success: true, pdfUrl: returnPdfUrl });
  } catch (error) {
    console.error("Scooter return error:", error);
    return NextResponse.json({ success: false, error: "Внутрішня помилка" }, { status: 500 });
  }
}
