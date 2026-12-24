import { IS_TEST_ENV } from "@/lib/env";

// Жовта смуга вгорі кожної сторінки, щоб тестове середовище ніколи не
// сплутати з бойовим.
export default function TestEnvBanner() {
  if (!IS_TEST_ENV) return null;
  return (
    <div className="w-full bg-amber-300 text-amber-950 text-center text-sm font-semibold py-1.5 px-3">
      🧪 ТЕСТОВЕ СЕРЕДОВИЩЕ — окрема база, SMS не відправляються (код 111111), оплати тестові
    </div>
  );
}
