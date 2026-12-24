// Наповнює ТЕСТОВУ базу: сховища (buckets), шаблони договорів і кілька
// вигаданих курʼєрів у різних станах. Можна запускати повторно — старі
// тестові курʼєри (телефони +38099000000x) спершу видаляються.
//
// Запуск: node scripts/test-env/seed.mjs
// Бере ключі з .env.development.local (тестовий проєкт).
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";

const PROD_REF = "jaenpkdnhlcpyyzwlqui";
const PROD_TEMPLATES = `https://${PROD_REF}.supabase.co/storage/v1/object/public/templates/`;
const TEMPLATE_FILES = [
  "contract-template.pdf",
  "contract-template-lutsk.pdf",
  "contract-template-rivne.pdf",
  "contract-template-lviv.pdf",
  "Ubuntu-Regular.ttf",
  "signature-fop.png",
];

const env = Object.fromEntries(
  readFileSync(".env.development.local", "utf8")
    .split("\n")
    .map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/))
    .filter(Boolean)
    .map(m => [m[1], m[2].replace(/^["']|["']$/g, "")])
);
const url = env.NEXT_PUBLIC_SUPABASE_URL || "";
const key = env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY || "";
if (!url || !key) throw new Error("У .env.development.local немає NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY");
if (url.includes(PROD_REF)) throw new Error("❌ .env.development.local вказує на БОЙОВУ базу. Зупиняюсь.");
if (env.NEXT_PUBLIC_APP_ENV !== "test") throw new Error("❌ У .env.development.local має бути NEXT_PUBLIC_APP_ENV=test");

const db = createClient(url, key, { auth: { persistSession: false } });
const day = 24 * 60 * 60 * 1000;
const ago = n => new Date(Date.now() - n * day).toISOString();
const ahead = n => new Date(Date.now() + n * day).toISOString();

async function buckets() {
  for (const id of ["templates", "documents"]) {
    const { error } = await db.storage.createBucket(id, { public: true });
    if (error && !/already exists/i.test(error.message)) console.error(`bucket ${id}:`, error.message);
  }
  for (const f of TEMPLATE_FILES) {
    const res = await fetch(PROD_TEMPLATES + f);
    if (!res.ok) { console.warn(`  шаблон ${f}: немає в бойовому сховищі (${res.status}), пропускаю`); continue; }
    const body = new Uint8Array(await res.arrayBuffer());
    const { error } = await db.storage.from("templates").upload(f, body, {
      upsert: true,
      contentType: res.headers.get("content-type") || undefined,
    });
    console.log(error ? `  шаблон ${f}: ${error.message}` : `  шаблон ${f}: ✓`);
  }
}

const COURIERS = [
  { key: "active", full_name: "Тестовий Активний Кур'єр", city: "Луцьк", status: "active", startDays: 20, paidWeeks: 3, expiresIn: 1 },
  { key: "debtor", full_name: "Тестовий Боржник Кур'єр", city: "Луцьк", status: "debtor", startDays: 30, paidWeeks: 3, expiresIn: -9 },
  { key: "returned", full_name: "Тестовий Зданий Кур'єр", city: "Рівне", status: "inactive", startDays: 40, paidWeeks: 4, expiresIn: -12, returnedDaysAgo: 12 },
  { key: "battery", full_name: "Тестовий Лише Акумулятор", city: "Львів", status: "active", rental_type: "battery_only", battery_types: ["60A"], startDays: 10, paidWeeks: 2, weekly: 800, expiresIn: 4 },
  { key: "pending", full_name: "Тестовий Новий Кур'єр", city: "Луцьк", status: "pending" },
];

async function couriers() {
  const phones = COURIERS.map((_, i) => `+38099000000${i}`);
  const { data: old } = await db.from("couriers").select("id").in("phone", phones);
  for (const o of old || []) {
    for (const t of ["payments", "subscriptions", "rental_periods", "tariff_changes"]) await db.from(t).delete().eq("courier_id", o.id);
    await db.from("couriers").delete().eq("id", o.id);
  }

  for (const [i, c] of COURIERS.entries()) {
    const weekly = c.weekly ?? (c.city === "Львів" ? 2100 : 2400);
    const row = {
      full_name: c.full_name,
      phone: phones[i],
      city: c.city,
      status: c.status,
      rental_type: c.rental_type ?? "scooter",
      battery_types: c.battery_types ?? [],
      scooter_model: c.rental_type === "battery_only" ? null : "FADA Flit II",
      weekly_price: c.rental_type === "battery_only" ? null : weekly,
      subscription_start_date: c.startDays ? ago(c.startDays) : null,
      return_signed_at: c.returnedDaysAgo ? ago(c.returnedDaysAgo) : null,
      debt_since: c.status === "debtor" ? ago(-c.expiresIn) : null,
      debt_auto: true,
    };
    const { data: ins, error } = await db.from("couriers").insert(row).select("id").single();
    if (error) { console.error(`  ${c.full_name}: ${error.message}`); continue; }
    const id = ins.id;

    for (let w = 0; w < (c.paidWeeks || 0); w++) {
      const deposit = w === 0 && c.rental_type !== "battery_only" ? 1400 : 0;
      const { error: pe } = await db.from("payments").insert({
        courier_id: id, amount: weekly + deposit, deposit, battery_amount: 0,
        type: "weekly_rent", status: "success", wayforpay_id: `seed_${c.key}_${w}`,
        created_at: ago(c.startDays - w * 7),
      });
      if (pe) console.error(`  оплата ${c.full_name}: ${pe.message}`);
    }
    if (c.expiresIn !== undefined) {
      const { error: se } = await db.from("subscriptions").insert({
        courier_id: id, amount: weekly, wayforpay_id: `seed_${c.key}`,
        status: c.status === "active" ? "active" : c.status === "inactive" ? "cancelled" : "active",
        expires_at: c.expiresIn >= 0 ? ahead(c.expiresIn) : ago(-c.expiresIn),
        paid_at: ago(c.startDays - ((c.paidWeeks || 1) - 1) * 7),
      });
      if (se) console.error(`  підписка ${c.full_name}: ${se.message}`);
    }
    if (c.startDays) {
      const { error: re } = await db.from("rental_periods").insert({
        courier_id: id, city: c.city, scooter_model: row.scooter_model, battery_types: row.battery_types,
        weekly_price: weekly, started_at: ago(c.startDays), ended_at: c.returnedDaysAgo ? ago(c.returnedDaysAgo) : null,
      });
      if (re) console.error(`  оренда ${c.full_name}: ${re.message}`);
    }
    console.log(`  ✓ ${c.full_name} (${c.status})`);
  }
}

console.log(`Тестова база: ${url}`);
console.log("→ Сховища і шаблони договорів");
await buckets();
console.log("→ Тестові курʼєри");
await couriers();
console.log("✅ Готово. Запускай: npm run dev  і відкрий http://localhost:3000/admin");
