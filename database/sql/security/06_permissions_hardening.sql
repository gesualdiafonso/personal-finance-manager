-- =============================================================================
-- AUREON · security/06 — Privilégios PostgreSQL (menor privilégio)
-- =============================================================================
-- Depende de: security/02–05 (sem as políticas, nenhuma concessão é feita: o script pára).
-- Execução:   MANUAL, no SQL Editor. Idempotente: repõe sempre exatamente o mesmo estado.
--
-- É o script que ABRE a base à app: até aqui (Step 13) authenticated não tinha privilégio
-- nenhum. Concede a authenticated SÓ o que a app precisa, tabela a tabela, e as políticas RLS
-- (02–04) limitam cada operação às linhas do próprio utilizador.
--
-- O que faz (uma transação):
--   1. Pára se alguma das 17 tabelas não tiver RLS ativa ou se faltar alguma das 58 políticas.
--   2. Retira TODOS os privilégios de PUBLIC, anon e authenticated nas 17 tabelas e na
--      sequência de audit_logs (ponto de partida limpo; service_role e postgres não mudam).
--   3. Concede a authenticated:
--        tabela                 SELECT  INSERT  UPDATE (colunas)                   DELETE
--        9 financeiras          sim     sim     todas menos id, user_id,           sim
--                                               created_at, server_updated_at
--        exchange_rate_sets     sim     sim     name, kind, base, deleted_at        sim
--        exchange_rate_quotes   sim     sim     rate, quoted_at, source            sim
--        user_devices           sim     sim     label, last_seen_at, revoked_at    sim
--        user_preferences       sim     não     preferências (não user_id, rev,     não
--                                               datas do servidor)
--        profiles               colunas não     full_name, phone, country, region   não
--        audit_logs             sim     não     não                                 não
--        sync_operations        sim     sim     não                                 não
--        backup_metadata        sim     sim     não                                 sim
--      anon: NADA. Nenhuma tabela recebe TRUNCATE, REFERENCES nem TRIGGER de clientes.
--   4. Funções: as 3 SECURITY DEFINER (audit_row_change, initialize_user, handle_new_user) e as
--      funções de trigger ficam sem EXECUTE para PUBLIC/anon/authenticated (os triggers não
--      precisam). As 5 funções puras usadas por CHECK continuam executáveis por authenticated.
--   5. Privilégios por omissão: funções que o postgres criar no futuro em public deixam de ser
--      executáveis automaticamente por anon e authenticated (o Supabase concede-o por omissão;
--      uma futura função SECURITY DEFINER ficaria exposta via RPC). Só afeta o schema public.
--
-- O que NÃO faz: não toca nos privilégios do Supabase noutros schemas (auth, storage,
-- realtime…), nem em service_role/postgres, nem no USAGE do schema public (necessário ao
-- PostgREST). Não desativa RLS. Não cria tabelas nem funções.
-- =============================================================================

begin;

do $$
declare
  v_tables text[] := array[
    'profiles', 'user_preferences', 'user_devices', 'exchange_rate_sets', 'exchange_rate_quotes',
    'accounts', 'categories', 'cards', 'recurrences', 'bills', 'transactions', 'budgets', 'goals', 'goal_contributions',
    'audit_logs', 'sync_operations', 'backup_metadata'];
  v_missing text;
  v_count integer;
begin
  select string_agg(t, ', ') into v_missing
  from unnest(v_tables) t
  where to_regclass('public.' || t) is null
     or not (select c.relrowsecurity from pg_class c where c.oid = ('public.' || t)::regclass);
  if v_missing is not null then
    raise exception 'Tabelas em falta ou sem RLS ativa (%). Execute o Step 13 e security/02–04 primeiro; nada foi alterado.', v_missing;
  end if;
  select count(*) into v_count
  from pg_policies
  where schemaname = 'public' and tablename = any (v_tables) and policyname like 'aureon\_%\_own';
  if v_count <> 58 then
    raise exception 'Esperadas 58 políticas do AUREON, encontradas %. Execute security/02, 03 e 04 antes deste script; nada foi alterado.', v_count;
  end if;
end $$;

-- 2. Ponto de partida limpo ----------------------------------------------------------------
revoke all on table
  public.profiles, public.user_preferences, public.user_devices, public.exchange_rate_sets, public.exchange_rate_quotes,
  public.accounts, public.categories, public.cards, public.recurrences, public.bills, public.transactions,
  public.budgets, public.goals, public.goal_contributions,
  public.audit_logs, public.sync_operations, public.backup_metadata
  from public, anon, authenticated;
revoke all on sequence public.audit_logs_id_seq from public, anon, authenticated;

-- 3. Concessões mínimas a authenticated ------------------------------------------------------
-- Tabelas financeiras
grant select, insert, delete on table
  public.accounts, public.categories, public.cards, public.recurrences, public.bills, public.transactions,
  public.budgets, public.goals, public.goal_contributions
  to authenticated;
grant update (name, institution, account_type, currency, initial_balance, opening_date, status,
              rev, updated_at, deleted_at, device_id)
  on public.accounts to authenticated;
grant update (name, type, parent_id, icon, color, is_default, is_active,
              rev, updated_at, deleted_at, device_id)
  on public.categories to authenticated;
grant update (account_id, name, card_type, last_four_digits, credit_limit, closing_day, due_day, currency, status,
              rev, updated_at, deleted_at, device_id)
  on public.cards to authenticated;
grant update (description, amount, currency, type, frequency, start_date, end_date, category_id, account_id,
              is_active, cancelled_at, notes,
              rev, updated_at, deleted_at, device_id)
  on public.recurrences to authenticated;
grant update (name, description, category_id, amount, currency, due_date, account_id, status, notes,
              recurrence_id, occurrence_date,
              rev, updated_at, deleted_at, device_id)
  on public.bills to authenticated;
grant update (type, description, amount, currency, category_id, account_id, destination_account_id, card_id,
              date, status, notes, bill_id, recurrence_id, legacy_ids,
              conv_from, conv_to, conv_amount, conv_converted, conv_rate, conv_mode, conv_rate_set_id,
              conv_source, conv_rate_at, conv_overridden,
              rev, updated_at, deleted_at, device_id)
  on public.transactions to authenticated;
grant update (name, category_id, amount, currency, period, start_date, end_date, description, status,
              rev, updated_at, deleted_at, device_id)
  on public.budgets to authenticated;
grant update (name, description, kind, amount, initial_amount, currency, start_date, target_date, status,
              completed_at, archived_at,
              rev, updated_at, deleted_at, device_id)
  on public.goals to authenticated;
grant update (goal_id, amount, currency, date, description, account_id, transaction_id, cancelled_at,
              rev, updated_at, deleted_at, device_id)
  on public.goal_contributions to authenticated;

-- Câmbio
grant select, insert, delete on table public.exchange_rate_sets, public.exchange_rate_quotes to authenticated;
grant update (name, kind, base, deleted_at) on public.exchange_rate_sets to authenticated;
grant update (rate, quoted_at, source) on public.exchange_rate_quotes to authenticated;

-- Dispositivos
grant select, insert, delete on table public.user_devices to authenticated;
grant update (label, last_seen_at, revoked_at) on public.user_devices to authenticated;

-- Preferências (criadas pelo trigger do registo; o cliente só lê e altera)
grant select on table public.user_preferences to authenticated;
grant update (base_currency, secondary_currency, timezone, locale, number_format, first_day_of_week, language,
              date_format, enabled_currencies, default_conversion_mode, active_rate_set_id, provider_enabled, device_id)
  on public.user_preferences to authenticated;

-- Perfil (igual ao 09 do Step 14: contact_email, rev e server_updated_at fora do alcance)
grant select (id, username, full_name, phone, country, region, created_at, updated_at) on public.profiles to authenticated;
grant update (full_name, phone, country, region) on public.profiles to authenticated;

-- Sistema
grant select on table public.audit_logs to authenticated;
grant select, insert on table public.sync_operations to authenticated;
grant select, insert, delete on table public.backup_metadata to authenticated;

-- 4. Funções -----------------------------------------------------------------------------------
revoke all on function public.audit_row_change() from public, anon, authenticated;
revoke all on function public.initialize_user(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function
  public.set_server_updated_at(), public.protect_financial_row(), public.touch_identity_row(), public.touch_exchange_row(),
  public.enforce_card_refs(), public.enforce_transaction_refs(), public.enforce_bill_refs(), public.enforce_recurrence_refs(),
  public.enforce_budget_refs(), public.enforce_goal_contribution_refs(), public.enforce_category_tree(),
  public.prevent_referenced_currency_change(), public.enforce_quote_currency(), public.enforce_valid_timezone()
  from public, anon, authenticated;
-- As 5 funções puras (sem acesso a dados) continuam como no Step 13: authenticated executa.
revoke all on function
  public.currency_minor_digits(public.currency_code), public.conversion_amount(bigint, public.currency_code, public.currency_code, text),
  public.has_no_card_number(text), public.budget_period_is_valid(text, date, date), public.array_is_distinct(anyarray)
  from public, anon;
grant execute on function
  public.currency_minor_digits(public.currency_code), public.conversion_amount(bigint, public.currency_code, public.currency_code, text),
  public.has_no_card_number(text), public.budget_period_is_valid(text, date, date), public.array_is_distinct(anyarray)
  to authenticated, service_role;

-- 5. Privilégios por omissão para funções futuras em public -----------------------------------
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;

commit;

-- Resultado: privilégios de authenticated por tabela (anon deve aparecer sempre vazio)
select c.relname as tabela,
       concat_ws(', ',
         case when has_table_privilege('authenticated', c.oid, 'select') then 'SELECT'
              when has_any_column_privilege('authenticated', c.oid, 'select') then 'SELECT (colunas)' end,
         case when has_table_privilege('authenticated', c.oid, 'insert') then 'INSERT' end,
         case when has_table_privilege('authenticated', c.oid, 'update') then 'UPDATE'
              when has_any_column_privilege('authenticated', c.oid, 'update') then 'UPDATE (colunas)' end,
         case when has_table_privilege('authenticated', c.oid, 'delete') then 'DELETE' end) as authenticated,
       case when has_any_column_privilege('anon', c.oid, 'select, insert, update, references')
              or has_table_privilege('anon', c.oid, 'delete, truncate, trigger') then 'TEM ACESSO' else '' end as anon
from pg_class c
where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
  and c.relname in ('profiles', 'user_preferences', 'user_devices', 'exchange_rate_sets', 'exchange_rate_quotes',
                    'accounts', 'categories', 'cards', 'recurrences', 'bills', 'transactions', 'budgets', 'goals',
                    'goal_contributions', 'audit_logs', 'sync_operations', 'backup_metadata')
order by c.relname;
