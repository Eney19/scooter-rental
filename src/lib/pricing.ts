// Централізована логіка цін: пріоритет — індивідуальна ціна кур'єра, потім дефолт по місту

const WEEKLY_PRICE_BY_CITY: Record<string, number> = {
    "Луцьк": 2400,
    "Рівне": 2400,
    "Львів": 2100,
  };
  const DEFAULT_WEEKLY_PRICE = 2400;
  const PENALTY_PER_DAY = 50;
  
  // Курʼєр, який орендує ЛИШЕ акумулятор (без скутера, rental_type ===
  // "battery_only") — тариф повністю визначається вибраним акумулятором
  // (getBatteryWeeklyPrice), а не couriers.weekly_price/містом: ці курʼєри
  // не платять за скутер взагалі. Це єдине місце, де вирішується "скутер
  // чи лише акумулятор" — всі місця, що рахують оренду/борг/оплату,
  // використовують саме getWeeklyPrice і автоматично підхоплюють це.
  //
  // Для курʼєра зі скутером ЗАГАЛЬНИЙ тариф = тариф оренди скутера
  // (couriers.weekly_price або стандартний для міста, getScooterWeeklyPrice)
  // + оренда додаткового акумулятора (getBatteryWeeklyPrice, 0 якщо не брав).
  // Саме загальний тариф нараховується, виставляється до оплати і йде в
  // розрахунок боргу. couriers.weekly_price тепер — ЛИШЕ тариф скутера
  // (раніше туди вручну вписували суму скутер + акумулятор).
  export function getWeeklyPrice(courier: { city?: string | null; weekly_price?: number | null; rental_type?: string | null; battery_types?: string[] | null }): number {
    if (courier.rental_type === "battery_only") {
      // weekly_price тут — ручне перевизначення тарифу адміном (напр., коли
      // акумулятор видано без вибору в battery_types, або тариф
      // домовлений індивідуально). Якщо не задане — тариф як завжди
      // рахується від обраних акумуляторів.
      if (courier.weekly_price && Number(courier.weekly_price) > 0) return Number(courier.weekly_price);
      return getBatteryWeeklyPrice(courier.battery_types);
    }
    return getScooterWeeklyPrice(courier) + getBatteryWeeklyPrice(courier.battery_types);
  }

  // Тариф оренди самого скутера (без акумулятора): ручний couriers.weekly_price
  // або стандартний для міста. Для "лише акумулятор" — 0.
  export function getScooterWeeklyPrice(courier: { city?: string | null; weekly_price?: number | null; rental_type?: string | null }): number {
    if (courier.rental_type === "battery_only") return 0;
    if (courier.weekly_price && Number(courier.weekly_price) > 0) return Number(courier.weekly_price);
    return getCityScooterWeeklyPrice(courier.city);
  }

  // Скільки оренди просити до оплати, коли підписка вже спливла: весь
  // реальний борг за оренду з леджера, але НЕ менше одного повного тижневого
  // тарифу. Без цього курʼєр, що прострочив лише день-два (статус ще
  // "Активний" через пільговий день), бачив у боті "Оплата наперед — 300 грн
  // за ще 7 днів" і отримував інвойс на 300 грн замість тарифу (Павлюк
  // Максим, 30.11.2026). Пеня рахується окремо й сюди не входить.
  export function rentDueNow(weeklyPrice: number, ledgerRemainingDebt: number): number {
    return Math.max(weeklyPrice, ledgerRemainingDebt);
  }

  export function getCityScooterWeeklyPrice(city: string | null | undefined): number {
    if (!city) return DEFAULT_WEEKLY_PRICE;
    return WEEKLY_PRICE_BY_CITY[city.trim()] ?? DEFAULT_WEEKLY_PRICE;
  }
  
  // Кількість повних днів прострочення від дати закінчення підписки до зараз.
  // 0 — ще не прострочено, 1 — перший день прострочення, і т.д.
  export function daysOverdue(expiresAt: string | Date): number {
    const expires = new Date(expiresAt);
    const now = new Date();
    const diffMs = now.getTime() - expires.getTime();
    if (diffMs <= 0) return 0;
    return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
  }
  
  // noPenalty — адмін вимкнув нарахування пені для цього курʼєра (couriers.no_penalty).
  export function calculatePenalty(daysLate: number, noPenalty = false): number {
    if (noPenalty) return 0;
    return Math.max(0, daysLate) * PENALTY_PER_DAY;
  }

  // Скільки орендної плати (без пені) кур'єр фактично винен. Якщо прострочення
  // немає (daysLate<=0) — звичайна оплата: рівно один тижневий тариф, як і
  // раніше. Якщо прострочено — тариф пропорційно дням прострочення (тижневий
  // тариф / 7 × кількість днів), а НЕ завжди фіксовано один тиждень: інакше
  // боржник за 3 тижні платив би стільки ж, скільки за кілька днів.
  // Мінімум — повний тижневий тариф (як і для прострочення немає): навіть
  // курʼєр, який прострочив лише 1-2 дні, платить за повний тиждень (а не
  // пропорційно 1-2 дням) — nextExpiryFrom (subscription.ts) продовжує
  // підписку на ті самі щонайменше 7 днів ВІД СТАРОЇ ДАТИ закінчення (не від
  // сьогодні), тож графік не зсувається і прострочені дні не даруються
  // безкоштовно. Пропорційний розрахунок лише ДОДАЄ зверху для тих, хто
  // прострочив довше за тиждень, а не зменшує суму для щойно прострочених.
  export function calculateOwedRent(weeklyPrice: number, daysLate: number): number {
    if (daysLate <= 0) return weeklyPrice;
    return Math.max(weeklyPrice, Math.round((weeklyPrice / 7) * daysLate));
  }

  export function totalWithPenalty(weeklyPrice: number, daysLate: number, noPenalty = false): number {
    return calculateOwedRent(weeklyPrice, daysLate) + calculatePenalty(daysLate, noPenalty);
  }

  // Завдаток за скутер — стягується лише один раз, при першій оплаті кур'єра.
  const DEPOSIT_BY_CITY: Record<string, number> = {
    "Луцьк": 1400,
    "Рівне": 1400,
    "Львів": 1200,
  };
  const DEFAULT_DEPOSIT = 1400;

  export function getDepositAmount(city?: string | null): number {
    if (!city) return DEFAULT_DEPOSIT;
    return DEPOSIT_BY_CITY[city.trim()] ?? DEFAULT_DEPOSIT;
  }

  // Єдине місце, де вирішується, чи стягувати завдаток із цього платежу і
  // яка саме сума: курʼєри, які орендують ЛИШЕ акумулятор
  // (rental_type === "battery_only"), завдаток не платять ніколи (нема
  // скутера, який він мав би забезпечувати) — незалежно від того, чи це в
  // них перше взяття. Для решти курʼєрів адмін може задати курʼєру
  // персональний завдаток (couriers.deposit_amount) замість стандартного
  // по місту — наприклад, якщо йому фактично внесли іншу суму; якщо поле
  // не задане (null), використовується стандартний getDepositAmount(city).
  // Усі місця, що рахують суму до оплати чи борг, мають викликати саме цю
  // функцію, а не `chargeDeposit ? getDepositAmount(city) : 0` напряму,
  // інакше при появі нового типу оренди чи персонального завдатку щось
  // знову почне рахуватись по-старому десь по закутках.
  export function resolveDeposit(
    courier: { city?: string | null; rental_type?: string | null; deposit_amount?: number | null },
    chargeDeposit: boolean
  ): number {
    if (courier.rental_type === "battery_only") return 0;
    if (!chargeDeposit) return 0;
    return typeof courier.deposit_amount === "number" ? courier.deposit_amount : getDepositAmount(courier.city);
  }

  // Оренда акумулятора — опційна, обирається під час реєстрації паралельно зі
  // скутером (можна вибрати кілька) і додається до тижневої оренди скутера.
  export const BATTERY_OPTIONS = [
    { id: "60A", label: "Акумулятор 60 А", weeklyPrice: 800 },
    { id: "70A", label: "Акумулятор 70 А", weeklyPrice: 1000 },
  ] as const;

  export function getBatteryWeeklyPrice(batteryIds: string[] | null | undefined): number {
    if (!batteryIds || batteryIds.length === 0) return 0;
    return batteryIds.reduce((sum, id) => {
      const opt = BATTERY_OPTIONS.find(b => b.id === id);
      return sum + (opt?.weeklyPrice || 0);
    }, 0);
  }

  export function getBatteryLabels(batteryIds: string[] | null | undefined): string[] {
    if (!batteryIds || batteryIds.length === 0) return [];
    return batteryIds
      .map(id => BATTERY_OPTIONS.find(b => b.id === id)?.label as string | undefined)
      .filter(Boolean) as string[];
  }

  // Розбиває суму оренди на "скутер" і "акумулятор" для показу в
  // квитанціях, повідомленнях адміну та Telegram-боті. Курʼєр, що орендує
  // ЛИШЕ акумулятор (rental_type === "battery_only"), не має окремого
  // "скутера" взагалі — уся сума належить акумулятору. Без цієї перевірки
  // код скрізь напряму рахував `rentAmount - batteryWeeklyPrice` як
  // "скутер", що для такого курʼєра означало вигадану ненульову суму
  // оренди скутера, якого в нього немає (знайдено на Древалю Артему
  // Ігоровичу, 27.11.2026: прострочений борг показував "Оренда скутера
  // 1236 грн", хоча весь його тариф — акумулятор).
  export function splitRentForDisplay(
    rentalType: string | null | undefined,
    rentAmount: number,
    batteryWeeklyPrice: number
  ): { scooterAmount: number; batteryAmount: number } {
    if (rentalType === "battery_only") {
      return { scooterAmount: 0, batteryAmount: rentAmount };
    }
    return { scooterAmount: rentAmount - batteryWeeklyPrice, batteryAmount: batteryWeeklyPrice };
  }

  // ---------------------------------------------------------------------------
// "Оплачено до" з історії платежів — єдина формула для адмінки (відображення
// "Оплата з ... по ...", перерахунок підписки) і бекенду (/api/admin/cash-payment).
//
// Відлік іде від дати старту підписки (couriers.subscription_start_date), а
// кожен успішний платіж додає рівно стільки днів, скільки покриває його
// орендна частина за денним тарифом (weeklyPrice/7). Дні рахуються з
// НАКОПИЧЕНОЇ суми (а не округлюються по кожному платежу окремо), тож
// залишки менші за день не губляться, а складаються.
//
// Раніше кожен платіж вважався рівно одним тижнем незалежно від суми, а
// відлік ішов від дати першого платежу, а не від дати старту підписки —
// тож при ручному відтворенні історії (виставили дату старту, завели кілька
// готівкових оплат заднім числом) "Оплачено до" і "+N тижнів наперед"
// рахувались неправильно (Галас Володимир Сергійович, 28.11.2026).
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Історія тарифу. Коли курʼєру змінюють тариф, у tariff_changes пишемо
// "до дати X тариф був old_price, з неї — new_price". Борг і "оплачено до"
// рахуються ПО ДНЯХ за тим тарифом, що діяв саме того дня: минуле лишається
// за старим тарифом, новий діє лише з дати зміни. Раніше весь період оренди
// перераховувався за поточним тарифом, і підвищення тарифу заднім числом
// робило курʼєра боржником (Сташків Михайло, 2400 → 2800).
// Можна передати просто число (тариф без історії) — тоді як і раніше.
// ---------------------------------------------------------------------------
export type TariffChange = { effective_from: string; old_price: number; new_price: number };
export type TariffInput = number | { current: number; changes: TariffChange[] };

export function currentWeeklyOf(t: TariffInput): number {
  // Під час набору в полі тарифу weekly_price тимчасово — рядок ("2", "200"):
  // приводимо до числа, інакше рядок трактувався як обʼєкт з історією і
  // сторінка курʼєра падала ("This page couldn't load").
  if (t && typeof t === "object") return Number(t.current) || 0;
  return Number(t) || 0;
}

// Тижневий тариф, що діяв у конкретний день.
export function tariffRateFn(t: TariffInput): (day: Date) => number {
  if (!t || typeof t !== "object") {
    const n = Number(t) || 0;
    return () => n;
  }
  const sorted = (t.changes || [])
    .map(ch => ({ at: dayStart(new Date(ch.effective_from)).getTime(), old: Number(ch.old_price) || 0 }))
    .sort((a, b) => a.at - b.at);
  const current = Number(t.current) || 0;
  return (day: Date) => {
    const x = dayStart(day).getTime();
    for (const ch of sorted) if (x < ch.at) return ch.old;
    return current;
  };
}

// Анулювання боргу при здачі скутера (couriers.ledger_reset_at): усе, що
// було до здачі — і нараховане, і оплачене — більше не рахується. Повторна
// оренда починається з нуля: від нової дати старту (або від першої оплати
// після здачі) за поточним тарифом. Дата старту, що була ДО здачі, — це
// стара оренда, тож її ігноруємо.
export function applyLedgerReset<T extends { created_at: string }, S extends string | Date>(
  payments: T[],
  start: S | null | undefined,
  resetAt: string | null | undefined
): { payments: T[]; start: S | null } {
  const r = resetAt ? new Date(resetAt).getTime() : NaN;
  if (!Number.isFinite(r)) return { payments, start: start ?? null };
  const kept = payments.filter(p => new Date(p.created_at).getTime() >= r);
  const s = start ? new Date(start) : null;
  const startIsNew = !!s && Number.isFinite(s.getTime()) && dayStart(s).getTime() >= dayStart(new Date(r)).getTime();
  return { payments: kept, start: startIsNew ? (start as S) : null };
}

function dayStart(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

// Від дати `from` "витрачаємо" суму `amount` день за днем за тарифом того
// дня; повертає дату, по яку вистачило (неповний день не рахується).
export function advanceByAmount(from: Date, amount: number, t: TariffInput): Date {
  const rate = tariffRateFn(t);
  const d = new Date(from);
  let left = amount;
  for (let i = 0; i < 3700; i++) {
    const cost = rate(d) / 7;
    if (cost <= 0 || left + 1e-6 < cost) break;
    left -= cost;
    d.setDate(d.getDate() + 1);
  }
  return d;
}

// Сума нарахованої оренди за дні [start; end] включно, кожен день за своїм тарифом.
export function accruedBetween(start: Date, end: Date, t: TariffInput): { days: number; amount: number } {
  const rate = tariffRateFn(t);
  const d = dayStart(start);
  const last = dayStart(end).getTime();
  let days = 0;
  let amount = 0;
  while (d.getTime() <= last && days < 3700) {
    amount += rate(d) / 7;
    days++;
    d.setDate(d.getDate() + 1);
  }
  return { days, amount };
}

export type PeriodPayment = {
  id: string;
  amount: number;
  deposit: number | null;
  battery_amount: number | null;
  created_at: string;
  status?: string | null;
  type?: string | null;
};

// Яка частина платежу йде на тариф (усе, крім завдатку).
export function rentPortionOfPayment(p: PeriodPayment, rentalType: string | null | undefined): number {
  // Акумулятор входить у загальний тариф, тож на тариф іде все, крім завдатку.
  void rentalType;
  return Math.max(0, p.amount - (p.deposit || 0));
}

export function computePaymentPeriods(
  payments: PeriodPayment[],
  weeklyPrice: TariffInput,
  rentalType: string | null | undefined,
  subscriptionStart?: string | null
): Record<string, { start: Date; end: Date }> {
  const ordered = payments
    .filter(p => p.status === "success" && !isPenaltyPayment(p))
    .slice()
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

  const startDate = subscriptionStart ? new Date(subscriptionStart) : null;
  const startDay = startDate ? new Date(startDate) : null;
  if (startDay) startDay.setHours(0, 0, 0, 0);

  const periods: Record<string, { start: Date; end: Date }> = {};
  let anchor: Date | null = null;
  let anchoredToStart = false;
  let cumulative = 0;
  let prevEnd: Date | null = null;

  for (const p of ordered) {
    const paidAt = new Date(p.created_at);
    // Перший платіж поточної підписки (від дати старту і пізніше) —
    // відлік починається з дати старту підписки. Платежі з попередніх
    // оренд (до дати старту) рахуються окремим ланцюжком від своєї дати.
    if (startDate && startDay && !anchoredToStart && paidAt.getTime() >= startDay.getTime()) {
      anchor = startDate;
      anchoredToStart = true;
      cumulative = 0;
      prevEnd = startDate;
    } else if (!anchor) {
      anchor = paidAt;
      cumulative = 0;
      prevEnd = paidAt;
    }
    cumulative += rentPortionOfPayment(p, rentalType);
    const end = advanceByAmount(anchor as Date, cumulative, weeklyPrice);
    periods[p.id] = { start: prevEnd as Date, end };
    prevEnd = end;
  }
  return periods;
}

// Кінцева дата "Оплачено до" для поточної підписки (null — платежів нема).
export function computePaidThrough(
  payments: PeriodPayment[],
  weeklyPrice: TariffInput,
  rentalType: string | null | undefined,
  subscriptionStart?: string | null
): Date | null {
  const periods = computePaymentPeriods(payments, weeklyPrice, rentalType, subscriptionStart);
  const ordered = payments
    .filter(p => p.status === "success" && !isPenaltyPayment(p))
    .slice()
    .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const last = ordered[ordered.length - 1];
  return last ? periods[last.id]?.end ?? null : null;
}

// Сума, яку зберігаємо в payments.battery_amount — лише для розбивки платежу
// на "скутер / акумулятор" на екрані (у розрахунок боргу вона окремо не
// йде: акумулятор входить у загальний тариф). Для "лише акумулятор" — 0,
// бо окремого скутера немає і вся сума — оренда акумулятора.
export function batteryAmountForLedger(rentalType: string | null | undefined, batteryWeeklyPrice: number): number {
    return rentalType === "battery_only" ? 0 : batteryWeeklyPrice;
  }
  // Заборгованість ("Боржник"): якщо кур'єр не оплатив підписку і не здав скутер,
  // він автоматично стає боржником з наступного дня після закінчення підписки
  // (DEBT_GRACE_DAYS = 1 — пільговий день, щоб не позначати боржником одразу
  // ж у сам день, коли сплив термін оплати). З дня, коли курʼєр став боржником,
  // щодня нараховується пеня DEBT_PENALTY_PER_DAY.
  export const DEBT_GRACE_DAYS = 1;
  export const DEBT_PENALTY_PER_DAY = 50;

  // Дата, з якої кур'єр офіційно вважається боржником — наступний день після
  // закінчення підписки (expires_at + DEBT_GRACE_DAYS), опівночі.
  export function calculateDebtSince(expiresAt: string | Date): Date {
    const d = new Date(expiresAt);
    d.setDate(d.getDate() + DEBT_GRACE_DAYS);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  // Скільки повних днів минуло з дати, коли кур'єр став боржником (0 — у сам цей день).
  export function daysSinceDebt(debtSince: string | Date): number {
    const start = new Date(debtSince);
    start.setHours(0, 0, 0, 0);
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const diffMs = now.getTime() - start.getTime();
    return Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
  }

  // Автоматична сума боргу: орендна плата за весь прострочений період
  // (пропорційно дням з моменту закінчення підписки, calculateOwedRent) +
  // пеня DEBT_PENALTY_PER_DAY грн за кожен день з моменту, коли кур'єр
  // офіційно став боржником (debtSince, з пільговим днем — може трохи
  // відставати від daysLate, рахованого від самого expiresAt).
  export function calculateAutoDebt(weeklyPrice: number, expiresAt: string | Date, debtSince: string | Date, noPenalty = false): number {
    const rent = calculateOwedRent(weeklyPrice, daysOverdue(expiresAt));
    if (noPenalty) return rent;
    return rent + daysSinceDebt(debtSince) * DEBT_PENALTY_PER_DAY;
  }

  // Відновлює РЕАЛЬНУ заборгованість кур'єра виключно з історії платежів —
  // ігноруючи couriers.debt_amount/subscriptions.expires_at (які могли бути
  // неправильно обнулені частковою оплатою, яку минулий баг у
  // /api/admin/cash-payment сприймав як повну — див. випадок Бойка Тимофія
  // Анатолійовича, 24.11.2026). Логіка: починаючи з дати старту підписки,
  // проходимо всі успішні платежі в хронологічному порядку і для кожного
  // рахуємо, на скільки ДНІВ оренди скутера він реально вистачив (сума,
  // поділена на денну ставку тарифу) — підсумкова дата й буде справжнім
  // "оплачено по", а не тим, що показує ланцюжок +7 днів чи (раніше)
  // безумовне "оплата закрила все".
  // ПРИМІТКА: акумулятор входить у загальний тариф (getWeeklyPrice = скутер
  // + акумулятор), тож платіж зараховується повністю; тариф береться
  // поточний (getWeeklyPrice), а не історичний на момент кожного платежу.
  // Завдаток (depositAmount — стандартна сума для міста, getDepositAmount/
  // resolveDeposit, а НЕ довільне поле p.deposit окремого платежу, яке
  // часто просто не заповнене) віднімається ОДИН РАЗ, з найперших платежів
  // курʼєра (а не з кожного) — бо стягується він одноразово на старті
  // оренди і потім повертається, тож у рахунок орендної плати не йде.
  export type RecalcPaymentInput = {
    amount: number;
    deposit: number | null;
    battery_amount: number | null;
    status: string | null;
    created_at: string;
    type?: string | null;
  };

  // Пеня, сплачена курʼєром, записується ОКРЕМИМ платежем (payments.type =
  // "penalty") і НЕ йде в рахунок орендної плати: не додає оплачених днів і
  // не зменшує "Залишок боргу" за оренду. Раніше пеня йшла в одному платежі
  // з орендою і перетворювалась на зайві "оплачені" дні.
  export const PENALTY_PAYMENT_TYPE = "penalty";
  export function isPenaltyPayment(p: { type?: string | null }): boolean {
    return p.type === PENALTY_PAYMENT_TYPE;
  }

  export type RecalculatedDebt = {
    paidThroughDate: Date;
    daysLate: number;
    rentOwed: number;
    penalty: number;
    totalDebt: number;
  };

  export function recalculateDebtFromHistory(
    weeklyPrice: TariffInput,
    subscriptionStartDate: string | Date | null,
    payments: RecalcPaymentInput[],
    noPenalty = false,
    depositAmount = 0
  ): RecalculatedDebt {
    const successPayments = payments
      .filter(p => p.status !== "failed" && !isPenaltyPayment(p))
      .slice()
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

    let paidThrough = subscriptionStartDate
      ? new Date(subscriptionStartDate)
      : (successPayments[0] ? new Date(successPayments[0].created_at) : new Date());

    let depositLeft = depositAmount;
    for (const p of successPayments) {
      // Акумулятор входить у загальний тариф (getWeeklyPrice), тож платіж
      // зараховується повністю (battery_amount лише для розбивки на екрані).
      let scooterAmount = p.amount;
      if (depositLeft > 0) {
        const deduct = Math.min(depositLeft, Math.max(0, scooterAmount));
        scooterAmount -= deduct;
        depositLeft -= deduct;
      }
      if (scooterAmount <= 0) continue;
      // Скільки днів покриває платіж — за тарифом, що діяв у ті дні.
      paidThrough = advanceByAmount(paidThrough, scooterAmount, weeklyPrice);
    }

    const daysLate = daysOverdue(paidThrough);
    if (daysLate <= 0) {
      return { paidThroughDate: paidThrough, daysLate: 0, rentOwed: 0, penalty: 0, totalDebt: 0 };
    }
    const rentOwed = calculateOwedRent(currentWeeklyOf(weeklyPrice), daysLate);
    const debtSince = calculateDebtSince(paidThrough);
    const penalty = calculatePenalty(daysSinceDebt(debtSince), noPenalty);
    return { paidThroughDate: paidThrough, daysLate, rentOwed, penalty, totalDebt: rentOwed + penalty };
  }

  // Повна "бухгалтерська" картина оренди за методикою: нараховуємо оренду
  // за КОЖЕН день періоду оренди (від дати старту підписки до дати
  // повернення скутера, або до сьогодні, якщо він ще в оренді — обидві
  // дати включно) за денною ставкою, віднімаємо суму всіх фактично
  // внесених оплат за оренду (без завдатку — ті самі
  // виключення, що й у recalculateDebtFromHistory) і отримуємо загальний
  // залишок боргу за весь час оренди. Прострочення й пеню беремо з
  // recalculateDebtFromHistory — вони вже рахуються саме так, як описано
  // (дата, по яку реально оплачено, і дні прострочення від неї), тож
  // дублювати цю логіку тут не потрібно: "загальний борг за оренду" і
  // "прострочений борг" — свідомо різні числа (частина нарахованого може
  // ще не бути простроченою).
  export type RentalLedger = {
    periodDays: number;
    accrued: number;
    grossPaid: number;
    depositDeducted: number;
    paid: number;
    remainingDebt: number;
    daysLate: number;
    penalty: number;
  };

  function startOfDay(d: Date): Date {
    const copy = new Date(d);
    copy.setHours(0, 0, 0, 0);
    return copy;
  }

  export function calculateRentalLedger(
    weeklyPrice: TariffInput,
    subscriptionStartDate: string | Date | null,
    returnDate: string | Date | null,
    payments: RecalcPaymentInput[],
    noPenalty = false,
    depositAmount = 0
  ): RentalLedger {
    // Немає дати старту підписки (старі записи до появи цього поля) —
    // нараховуємо від першої оплати оренди, так само як
    // recalculateDebtFromHistory рахує "оплачено по". Без цього в такого
    // курʼєра "Період оренди" був 0 днів і "Нараховано" 0 грн, тож борг за
    // оренду не рахувався зовсім і лишалась тільки пеня (Гаврильчик Ярослав,
    // 07.12.2026: 96 днів прострочення, але "Залишок боргу 0").
    const firstRentPayment = payments
      .filter(p => p.status !== "failed" && !isPenaltyPayment(p))
      .map(p => new Date(p.created_at))
      .sort((a, b) => a.getTime() - b.getTime())[0];
    const startSource = subscriptionStartDate ? new Date(subscriptionStartDate) : firstRentPayment ?? null;
    const start = startSource ? startOfDay(startSource) : null;
    const end = startOfDay(returnDate ? new Date(returnDate) : new Date());

    // Кожен день — за тарифом, що діяв саме того дня (історія тарифу).
    const { days: periodDays, amount: accruedRaw } = start && end.getTime() >= start.getTime()
      ? accruedBetween(start, end, weeklyPrice)
      : { days: 0, amount: 0 };
    const accrued = Math.round(accruedRaw);

    // grossPaid — усе, що курʼєр фактично вніс за оренду (скутер + акумулятор);
    // depositDeducted — стандартний завдаток для міста (getDepositAmount/
    // resolveDeposit), який ми повертаємо курʼєру при здачі скутера, тож він
    // НЕ йде в рахунок орендної плати — показуємо обидва числа окремо, щоб
    // було видно, що саме й чому віднято.
    const grossPaid = payments
      .filter(p => p.status !== "failed" && !isPenaltyPayment(p))
      .reduce((sum, p) => sum + Math.max(0, p.amount), 0);

    const depositDeducted = Math.min(depositAmount, grossPaid);
    const paid = grossPaid - depositDeducted;

    const remainingDebt = Math.max(0, accrued - paid);

    const { daysLate, penalty } = recalculateDebtFromHistory(weeklyPrice, subscriptionStartDate, payments, noPenalty, depositAmount);

    return { periodDays, accrued, grossPaid, depositDeducted, paid, remainingDebt, daysLate, penalty };
  }

  // Єдине "офіційне" число боргу, яке тепер використовується скрізь у
  // системі (картка кур'єра, готівкова/онлайн оплата, Telegram-бот, cron) —
  // замінює старі totalWithPenalty/calculateAutoDebt-розрахунки, що
  // спирались лише на поточну subscriptions.expires_at і могли
  // розсинхронізуватись із фактичною історією платежів. remainingDebt тут —
  // це borg за орендну плату (Нараховано − Оплачено), а totalOwed додає
  // зверху пеню — саме ця сума має показуватись як "Борг" і саме її мають
  // просити сплатити.
  export type DebtLedger = RentalLedger & {
    paidThroughDate: Date;
    totalOwed: number;
  };

  export function calculateDebtLedger(
    weeklyPrice: TariffInput,
    subscriptionStartDate: string | Date | null,
    returnDate: string | Date | null,
    payments: RecalcPaymentInput[],
    noPenalty = false,
    depositAmount = 0
  ): DebtLedger {
    const ledger = calculateRentalLedger(weeklyPrice, subscriptionStartDate, returnDate, payments, noPenalty, depositAmount);
    const { paidThroughDate } = recalculateDebtFromHistory(weeklyPrice, subscriptionStartDate, payments, noPenalty, depositAmount);
    return { ...ledger, paidThroughDate, totalOwed: ledger.remainingDebt + ledger.penalty };
  }
