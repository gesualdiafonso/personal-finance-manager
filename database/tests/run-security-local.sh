#!/usr/bin/env bash
# AUREON — Step 15: validate database/sql/security against a LOCAL, throwaway PostgreSQL.
# Never points at Supabase. Usage: PGHOST=/tmp/pgsupa PGPORT=55433 database/tests/run-security-local.sh
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${AUREON_SECURITY_TEST_DB:-aureon_security_test}"
P=(psql -U "${PGUSER:-postgres}" -v ON_ERROR_STOP=1 -q -X)
case "${PGHOST:-}" in *supabase*) echo "Refusing: PGHOST looks like Supabase. This runner is for a LOCAL database only." >&2; exit 2;; esac
fail() { echo "FAIL $*" >&2; [ -s "${ISO_LOG:-}" ] && sed 's/^/  step: /' "$ISO_LOG" >&2; exit 1; }
# Whole output is captured first (no `| head`/`| grep -q` on psql: with pipefail an early-closed
# pipe would turn a real result into a false pass/fail).
first() { local o; o=$("$@"); printf '%s\n' "$o" | sed -n 1p; }
sec08() { first "${P[@]}" -d "$DB" -A -t -f sql/security/08_security_verification.sql; }
# security/99: the summary line; the failing steps (if any) are kept so that a failure names them.
ISO_LOG="$(mktemp)"
trap 'rm -f "$ISO_LOG"' EXIT
iso() { local o; o=$("${P[@]}" -d "$DB" -A -t -f sql/security/99_isolation_tests_rollback.sql 2>/dev/null); printf '%s\n' "$o" | grep '|FALHA$' > "$ISO_LOG" || true; printf '%s\n' "$o" | sed -n 1p; }
s13_08() { first "${P[@]}" -d "$DB" -A -t -f sql/08_verification.sql; }
has() { local o; o=$("${P[@]}" -d "$DB" -A -t -f "$1" 2>/dev/null); printf '%s\n' "$o" | grep -q -- "$2"; }

"${P[@]}" -d postgres -c "drop database if exists ${DB};" -c "create database ${DB};"
"${P[@]}" -d "$DB" -f tests/supabase-emulation.sql
for f in 01 02 03 04 05 06 07; do "${P[@]}" -d "$DB" -f sql/${f}_*.sql > /dev/null; done
echo "applied Step 13 (01–07)"
# Step 14's 09 first (default): Step 15 must accept and keep its two profile policies.
# AUREON_SKIP_09=1 checks the other path: Step 15 straight after Step 13.
if [ "${AUREON_SKIP_09:-0}" != 1 ]; then
  has sql/09_profile_access.sql "|f$" && fail "09"
  echo "applied Step 14 (09)"
else
  echo "skipped Step 14 (09)"
fi

out=$("${P[@]}" -d "$DB" -A -t -f sql/security/00_security_preflight.sql)
echo "$out" | grep -q "|ERRO|" && fail "security/00: $out"
echo "PASS security/00 preflight (no ERRO)"
"${P[@]}" -d "$DB" -f sql/security/01_rls_audit.sql > /dev/null && echo "PASS security/01 audit runs (read-only)"
for f in 02 03 04 05 06; do "${P[@]}" -d "$DB" -f sql/security/${f}_*.sql > /dev/null; echo "applied security/${f}"; done
has sql/security/07_views_functions_audit.sql "|ALERTA|" && fail "security/07 reports ALERTA"
echo "PASS security/07 audit: no ALERTA"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/08: $r";; *) fail "security/08: $r";; esac
r=$(s13_08); case "$r" in *"|0 com erro|OK") echo "PASS Step 13 08 after Step 15: $r";; *) fail "Step 13 08: $r";; esac
r=$(iso); case "$r" in *"|todos PASS|"*"|PASS") echo "PASS security/99 isolation: $r";; *) fail "security/99: $r";; esac
[ "$("${P[@]}" -d "$DB" -A -t -c "select count(*) from auth.users")" = "0" ] && echo "PASS security/99 left nothing behind (0 users)"

# Idempotency: re-running 02–06 (and Step 14's 09) changes nothing.
for f in 02 03 04 05 06; do "${P[@]}" -d "$DB" -f sql/security/${f}_*.sql > /dev/null; done
has sql/09_profile_access.sql "|f$" && fail "09 after Step 15"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS rerun 02–06 + 09 idempotent: $r";; *) fail "rerun: $r";; esac

# Fault injection: a permissive policy added by hand must be caught everywhere.
"${P[@]}" -d "$DB" -c "create policy dev_open on public.transactions for select to authenticated using (true);"
r=$(sec08); case "$r" in *FALHA*) echo "PASS security/08 detects an extra permissive policy";; *) fail "08 missed extra policy";; esac
r=$(iso); case "$r" in *FALHA*) echo "PASS security/99 detects the cross-user read it opens";; *) fail "99 missed it";; esac
: > "$ISO_LOG" # those failures were expected
if out=$("${P[@]}" -d "$DB" -f sql/security/03_financial_policies.sql 2>&1); then fail "03 ran with an unknown policy"; fi
echo "$out" | grep -q "políticas desconhecidas" && echo "PASS security/03 refuses to run with an unknown policy (nothing changed)"
"${P[@]}" -d "$DB" -c "drop policy dev_open on public.transactions;"
# Fault injection: privileges granted by hand are caught and 06 restores the design.
"${P[@]}" -d "$DB" -c "grant select on public.accounts to anon; grant update on public.transactions to authenticated;"
r=$(sec08); case "$r" in *FALHA*) echo "PASS security/08 detects extra grants";; *) fail "08 missed extra grants";; esac
"${P[@]}" -d "$DB" -f sql/security/06_permissions_hardening.sql > /dev/null
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/06 restores least privilege: $r";; *) fail "06 repair: $r";; esac
# Fault injection: a view without security_invoker is flagged.
"${P[@]}" -d "$DB" -c "create view public.v_probe as select id from public.accounts;"
has sql/security/07_views_functions_audit.sql "|ALERTA|" && echo "PASS security/07 flags a view without security_invoker" || fail "07 missed view"
r=$(sec08); case "$r" in *FALHA*) echo "PASS security/08 fails on that view";; *) fail "08 missed view";; esac
"${P[@]}" -d "$DB" -c "drop view public.v_probe;"
# Step 16 — 10_data_api.sql: the write API (SECURITY INVOKER) keeps every Step 15 guarantee.
out=$("${P[@]}" -d "$DB" -A -t -f sql/10_data_api.sql)
case "$out" in *"|t") echo "PASS 10 applied: $out";; *) fail "10: $out";; esac
"${P[@]}" -d "$DB" -A -t -f sql/10_data_api.sql > /dev/null && echo "PASS rerun 10 is idempotent"
has sql/security/07_views_functions_audit.sql "|ALERTA|" && fail "security/07 after 10"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/08 after 10: $r";; *) fail "08 after 10: $r";; esac
r=$(iso); case "$r" in *"|todos PASS|"*"|PASS") echo "PASS security/99 after 10";; *) fail "99 after 10: $r";; esac
out=$("${P[@]}" -d "$DB" -f tests/behaviour-10.sql 2>&1) || fail "behaviour-10: $(printf '%s' "$out" | grep -E 'FAIL|ERROR' | head -3)"
printf '%s\n' "$out" | grep -qE "^ +[0-9]+ \| +0$" && echo "PASS behaviour-10 ($(printf '%s\n' "$out" | grep -cE 'PASS 10:') checks)"
# Step 17 — 11_sync_engine.sql: push/pull (SECURITY INVOKER) keep every guarantee.
out=$("${P[@]}" -d "$DB" -A -t -f sql/11_sync_engine.sql)
[ "$(printf '%s\n' "$out" | grep -c '|t$')" = 2 ] && echo "PASS 11 applied: $(printf '%s' "$out" | tr '\n' ' ')" || fail "11: $out"
"${P[@]}" -d "$DB" -A -t -f sql/11_sync_engine.sql > /dev/null && echo "PASS rerun 11 is idempotent"
has sql/security/07_views_functions_audit.sql "|ALERTA|" && fail "security/07 after 11"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/08 after 11: $r";; *) fail "08 after 11: $r";; esac
r=$(iso); case "$r" in *"|todos PASS|"*"|PASS") echo "PASS security/99 after 11";; *) fail "99 after 11: $r";; esac
out=$("${P[@]}" -d "$DB" -f tests/behaviour-11.sql 2>&1) || fail "behaviour-11: $(printf '%s' "$out" | grep -E 'FAIL|ERROR' | head -3)"
printf '%s\n' "$out" | grep -qE "^ +[0-9]+ \| +0$" && echo "PASS behaviour-11 ($(printf '%s\n' "$out" | grep -cE 'PASS 11:') checks)"
# Step 18 — 12_encryption.sql: legacy plaintext rows (from before Step 18) exist when it runs.
"${P[@]}" -d "$DB" -c "insert into auth.users (id, email) values ('12000000-0000-4000-8000-0000000000a1', 'enc-a@example.invalid'), ('12000000-0000-4000-8000-0000000000b2', 'enc-b@example.invalid');
  insert into public.accounts (id, user_id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id)
  values ('12100000-0000-7000-8000-0000000000a0', '12000000-0000-4000-8000-0000000000a1', 'EJEMPLO Legado', 'cash', 'ARS', 0, 'active', 1, now(), now(), 'dev-a');" > /dev/null
out=$("${P[@]}" -d "$DB" -A -t -f sql/12_encryption.sql)
[ "$(printf '%s\n' "$out" | grep -c '|t$')" = 5 ] && echo "PASS 12 applied ($(printf '%s' "$out" | tr '\n' ' '))" || fail "12: $out"
"${P[@]}" -d "$DB" -A -t -f sql/12_encryption.sql > /dev/null && echo "PASS rerun 12 is idempotent"
has sql/security/07_views_functions_audit.sql "|ALERTA|" && fail "security/07 after 12"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/08 after 12: $r";; *) fail "08 after 12: $r";; esac
r=$(iso); case "$r" in *"|todos PASS|"*"|PASS") echo "PASS security/99 after 12";; *) fail "99 after 12: $r";; esac
out=$("${P[@]}" -d "$DB" -f sql/13_encryption_validate.sql 2>&1)
printf '%s' "$out" | grep -q "PENDENTE accounts.name" && printf '%s' "$out" | grep -qE "accounts_name_sealed +\| f" && echo "PASS 13 reports legacy plaintext and leaves that constraint NOT VALID" || fail "13 before migration: $out"
out=$("${P[@]}" -d "$DB" -f tests/behaviour-12.sql 2>&1) || fail "behaviour-12: $(printf '%s' "$out" | grep -E 'FAIL|ERROR' | head -3)"
printf '%s\n' "$out" | grep -qE "^ +[0-9]+ \| +0$" && echo "PASS behaviour-12 ($(printf '%s\n' "$out" | grep -cE 'PASS 12:') checks)"
out=$("${P[@]}" -d "$DB" -f sql/13_encryption_validate.sql 2>&1)
[ "$(printf '%s\n' "$out" | grep -cE '_sealed +\| t$')" = 16 ] && echo "PASS 13 validates all 16 constraints once nothing is in clear" || fail "13 after migration: $out"
r=$(sec08); case "$r" in RESUMO*"|todas OK|"*) echo "PASS security/08 after 13: $r";; *) fail "08 after 13: $r";; esac
echo "ALL SECURITY CHECKS PASSED"
