# Тестові середовища PowerDrive

Два середовища, обидва на ОКРЕМІЙ тестовій базі Supabase:

| | Адреса | Для чого |
|---|---|---|
| Локальне | http://localhost:3000 | автотести й перевірка перед пушем |
| Staging | адреса гілки `staging` на Vercel | перевірка з телефона, тестовий бот, показати Андрію |

У тестовому режимі (`NEXT_PUBLIC_APP_ENV=test`):
- зверху жовта смуга «ТЕСТОВЕ СЕРЕДОВИЩЕ»;
- SMS не відправляються, код підтвердження завжди **111111**;
- команди GPS-трекерам і листи вимкнені;
- оплати — тестовим токеном Monobank (без справжніх грошей);
- Telegram — окремий тестовий бот.

Захист: якщо тестовий режим увімкнений, а адреса бази — бойова, режим
не вмикається (і скрипти відмовляються працювати).

## Одноразове налаштування

1. **Тестовий проєкт Supabase** — supabase.com → New project, назва
   `powerdrive-test`, регіон як у бойового.
2. **Структура бази**: `brew install postgresql@17`, потім
   `./scripts/test-env/clone-schema.sh` (запитає два рядки підключення
   Session pooler: бойовий і тестовий).
3. **Ключі**: `cp .env.test.example .env.development.local` і заповнити
   значеннями тестового проєкту (Project Settings → API).
4. **Тестові дані**: `node scripts/test-env/seed.mjs`.
5. **Запуск**: `npm run dev` → http://localhost:3000/admin (пароль `test-admin`).

## Staging на Vercel

1. `git checkout -b staging && git push -u origin staging`, потім `git checkout main`.
2. Vercel → Settings → Environment Variables: кожну змінну з
   `.env.test.example` додати з Environment = **Preview** і Branch = **staging**
   (вони перекривають загальні Preview-змінні).
   `NEXT_PUBLIC_APP_URL` = адреса гілки, напр. `https://powerdrive-git-staging-<команда>.vercel.app`.
3. Vercel → Settings → Deployment Protection: для Preview увімкнути
   «Protection Bypass for Automation» або вимкнути захист, інакше вебхуки
   Telegram і Monobank не дійдуть.
4. Тестовий бот: у браузері відкрити
   `https://api.telegram.org/bot<ТОКЕН_ТЕСТОВОГО_БОТА>/setWebhook?url=<адреса staging>/api/telegram/webhook`
5. Оновлювати staging: `git checkout staging && git merge main && git push`.

Cron-задачі Vercel працюють лише на продакшні, тож на staging нагадування
самі не шлються.
