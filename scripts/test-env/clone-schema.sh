#!/usr/bin/env bash
# Копіює СТРУКТУРУ бази (таблиці, колонки, індекси, політики) з бойової
# Supabase у тестову. Дані (курʼєри, оплати) НЕ копіюються.
#
# Потрібно: brew install postgresql@17
# Рядки підключення беруться з Supabase → Connect → "Session pooler".
# Скрипт сам запитає їх (пароль не залишиться в історії Terminal).
set -euo pipefail

PROD_REF="jaenpkdnhlcpyyzwlqui"
PG_BIN="$(brew --prefix postgresql@17 2>/dev/null)/bin"
[ -x "$PG_BIN/pg_dump" ] || PG_BIN="$(dirname "$(command -v pg_dump)")"

read -r -s -p "Рядок підключення БОЙОВОЇ бази (Session pooler, з паролем): " PROD_DB_URL; echo
read -r -s -p "Рядок підключення ТЕСТОВОЇ бази (Session pooler, з паролем): " TEST_DB_URL; echo

if [[ "$TEST_DB_URL" == *"$PROD_REF"* ]]; then
  echo "❌ Тестовий рядок вказує на БОЙОВУ базу ($PROD_REF). Зупиняюсь."; exit 1
fi
if [[ "$PROD_DB_URL" != *"$PROD_REF"* ]]; then
  echo "❌ Перший рядок не схожий на бойову базу ($PROD_REF). Перевір, що не переплутала місцями."; exit 1
fi

OUT="$(mktemp -d)/schema.sql"
echo "→ Знімаю структуру з бойової бази (лише читання)..."
"$PG_BIN/pg_dump" "$PROD_DB_URL" --schema-only --schema=public --no-owner --no-privileges -f "$OUT"
# Схема public у новому проєкті вже існує.
sed -i '' -e '/^CREATE SCHEMA public;/d' -e '/^COMMENT ON SCHEMA public/d' "$OUT"

echo "→ Застосовую до тестової бази..."
"$PG_BIN/psql" "$TEST_DB_URL" -v ON_ERROR_STOP=0 -q -f "$OUT"

echo "✅ Готово. Структура скопійована в тестову базу. Далі: node scripts/test-env/seed.mjs"
