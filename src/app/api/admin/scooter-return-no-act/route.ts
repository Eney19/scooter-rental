import { NextRequest, NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";
import { closeRentalPeriod } from "@/lib/rental-history";
import { writeOffDebtOnReturn } from "@/lib/debt";

export async function POST(req: NextRequest) {
  try {
    const { courierId } = await req.json();

    if (!courierId) {
      return NextResponse.json({ success: false, error: "courierId is required" }, { status: 400 });
    }

    const { data: courier, error: courierErr } = await supabaseAdmin
      .from("couriers")
      .select("id, full_name")
      .eq("id", courierId)
      .single();

    if (courierErr || !courier) {
      return NextResponse.json({ success: false, error: "Кур'єра не знайдено" }, { status: 404 });
    }

    const now = new Date().toISOString();
    // Здав скутер — увесь борг анулюється (записується в історію оренди).
    const writtenOff = await writeOffDebtOnReturn(courierId, now);

    await supabaseAdmin
      .from("couriers")
      .update({
        status: "inactive",
        return_signed_at: now,
      })
      .eq("id", courierId);

    await supabaseAdmin
      .from("subscriptions")
      .update({ status: "cancelled" })
      .eq("courier_id", courierId)
      .eq("status", "active");

    await closeRentalPeriod(courierId, now, writtenOff);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("admin scooter-return-no-act error", error);
    return NextResponse.json({ success: false, error: "Внутрішня помилка" }, { status: 500 });
  }
}
