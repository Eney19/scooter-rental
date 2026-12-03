import type { AdminRole } from "@/lib/admin-auth";

// Єдине меню адмінки для всіх сторінок. Раніше кожна сторінка мала власну
// копію <nav> з різним порядком вкладок — тепер порядок і назви змінюються
// тут один раз. adminOnly-вкладки менеджер не бачить (ті самі сторінки його
// й так перенаправляють на /admin/couriers).
export type AdminTab = "couriers" | "payments" | "calendar" | "queue" | "scooters" | "gps" | "purchases" | "cash";

const TABS: { key: AdminTab; href: string; label: string; adminOnly?: boolean }[] = [
  { key: "couriers", href: "/admin/couriers", label: "Кур'єри" },
  { key: "payments", href: "/admin/payments", label: "Платежі", adminOnly: true },
  { key: "calendar", href: "/admin/calendar", label: "Календар", adminOnly: true },
  { key: "queue", href: "/admin/queue", label: "Черга" },
  { key: "scooters", href: "/admin/scooters", label: "Парк скутерів", adminOnly: true },
  { key: "gps", href: "/admin/gps", label: "GPS" },
  { key: "purchases", href: "/admin/purchases", label: "Закупити" },
  { key: "cash", href: "/admin/cash", label: "Каса" },
];

export default function AdminNav({ current, role }: { current: AdminTab; role: AdminRole | null }) {
  return (
    <nav className="flex gap-4 text-sm mt-3 overflow-x-auto whitespace-nowrap -mx-4 px-4 sm:mx-0 sm:px-0">
      {TABS.filter(t => !t.adminOnly || role === "admin" || t.key === current).map(t =>
        t.key === current ? (
          <span key={t.key} className="text-blue-600 font-medium border-b-2 border-blue-600 pb-1 shrink-0">{t.label}</span>
        ) : (
          <a key={t.key} href={t.href} className="text-slate-500 hover:text-slate-700 shrink-0">{t.label}</a>
        )
      )}
    </nav>
  );
}
