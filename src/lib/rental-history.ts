import { supabaseAdmin } from "@/lib/supabase";

type PeriodSnapshot = {
  city: string | null;
  scooterModel: string | null;
  batteryTypes: string[] | null;
  weeklyPrice: number | null;
  contractSignedAt: string | null;
};

// Викликати щоразу, коли кур'єр переходить із "не активний" в "активний" —
// тобто щойно взяв скутер (вперше при реєстрації, або повторно після
// попереднього повернення). Якщо в нього вже є відкритий період (без
// ended_at) — нічого не робимо: це просто оплата наперед у межах того самого
// періоду оренди, а не нове взяття скутера.
export async function openRentalPeriod(courierId: string, snapshot: PeriodSnapshot): Promise<void> {
  try {
    const { data: open, error: lookupError } = await supabaseAdmin
      .from("rental_periods")
      .select("id")
      .eq("courier_id", courierId)
      .is("ended_at", null)
      .maybeSingle();

    if (lookupError) {
      console.error("openRentalPeriod lookup error:", lookupError);
      return;
    }
    if (open) return;

    const { error } = await supabaseAdmin.from("rental_periods").insert({
      courier_id: courierId,
      city: snapshot.city,
      scooter_model: snapshot.scooterModel,
      battery_types: snapshot.batteryTypes,
      weekly_price: snapshot.weeklyPrice,
      contract_signed_at: snapshot.contractSignedAt,
      started_at: new Date().toISOString(),
    });
    if (error) {
      console.error("openRentalPeriod insert error:", error);
    }
  } catch (e) {
    console.error("openRentalPeriod error:", e);
  }
}

// Чи є в кур'єра зараз відкритий період оренди (ще не здав скутер).
// Використовується, щоб вирішити, чи стягувати завдаток: завдаток береться
// на кожне НОВЕ взяття скутера (коли відкритого періоду ще нема), а не лише
// раз за все життя акаунта кур'єра.
export async function hasOpenRentalPeriod(courierId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin
      .from("rental_periods")
      .select("id")
      .eq("courier_id", courierId)
      .is("ended_at", null)
      .maybeSingle();
    if (error) {
      console.error("hasOpenRentalPeriod error:", error);
      return false;
    }
    return !!data;
  } catch (e) {
    console.error("hasOpenRentalPeriod error:", e);
    return false;
  }
}

// Чи стягувати завдаток за скутер з цього платежу — так, якщо немає
// відкритого періоду оренди (перша оплата кур'єра або повторне взяття
// скутера після попередньої здачі).
export async function shouldChargeDeposit(courierId: string): Promise<boolean> {
  return !(await hasOpenRentalPeriod(courierId));
}

// Викликати, коли кур'єр здає скутер (стає "неактивний") — закриваємо
// поточний відкритий період оренди датою повернення.
// debtWrittenOff — сума боргу, анульована при здачі (показується в історії
// оренди "Скутер здано, борг анульовано").
export async function closeRentalPeriod(courierId: string, endedAt: string = new Date().toISOString(), debtWrittenOff?: number): Promise<void> {
  try {
    const { data: open } = await supabaseAdmin
      .from("rental_periods")
      .select("id")
      .eq("courier_id", courierId)
      .is("ended_at", null);
    const { error } = await supabaseAdmin
      .from("rental_periods")
      .update({ ended_at: endedAt })
      .eq("courier_id", courierId)
      .is("ended_at", null);
    if (error) {
      console.error("closeRentalPeriod error:", error);
    }
    if (debtWrittenOff !== undefined && open && open.length > 0) {
      const { error: woError } = await supabaseAdmin
        .from("rental_periods")
        .update({ debt_written_off: debtWrittenOff })
        .in("id", open.map(r => r.id));
      if (woError) console.error("closeRentalPeriod debt_written_off error:", woError);
    }
  } catch (e) {
    console.error("closeRentalPeriod error:", e);
  }
}
