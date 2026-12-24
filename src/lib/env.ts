// Тестове середовище (локально або staging на Vercel) — окрема база Supabase,
// без справжніх SMS, команд GPS-трекерам і листів.
//
// Вмикається змінною NEXT_PUBLIC_APP_ENV=test. Захист: якщо при цьому
// NEXT_PUBLIC_SUPABASE_URL вказує на БОЙОВУ базу, тестовий режим НЕ
// вмикається — інакше фіксований SMS-код дав би будь-кому зареєструватись
// на проді без SMS.
export const PROD_SUPABASE_REF = "jaenpkdnhlcpyyzwlqui";

export const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "";

export const IS_TEST_ENV =
  process.env.NEXT_PUBLIC_APP_ENV === "test" && !!SUPABASE_URL && !SUPABASE_URL.includes(PROD_SUPABASE_REF);

// У тестовому середовищі SMS не відправляються, код підтвердження завжди цей.
export const TEST_SMS_CODE = "111111";

// Публічне посилання на файл у Supabase Storage поточної бази (бойової чи тестової).
export function storagePublicUrl(bucket: string, path: string): string {
  return `${SUPABASE_URL}/storage/v1/object/public/${bucket}/${path}`;
}
