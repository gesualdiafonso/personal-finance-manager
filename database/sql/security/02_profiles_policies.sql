-- =============================================================================
-- AUREON · security/02 — Políticas RLS: perfil e identidade
-- =============================================================================
-- Depende de: Step 13 (01–08) aplicado; security/00 e 01 lidos. Compatível com o
--             09_profile_access.sql do Step 14 (mesmos nomes de políticas em profiles).
-- Execução:   MANUAL, no SQL Editor. Idempotente: pode repetir (recria as mesmas políticas).
--
-- O que faz (uma transação, tudo ou nada):
--   1. Pára se faltar uma tabela ou se existir alguma política desconhecida nestas tabelas
--      (uma política permissiva alheia anularia o isolamento, porque se combinam com OR).
--   2. Garante RLS ativa em: profiles, user_preferences, user_devices, exchange_rate_sets,
--      exchange_rate_quotes.
--   3. Cria as políticas, todas só para o papel authenticated e sempre com auth.uid():
--        profiles             SELECT, UPDATE   (id = auth.uid()); sem INSERT/DELETE: o perfil é
--                                              criado pelo trigger do registo e apagado em
--                                              cascata com a conta
--        user_preferences     SELECT, UPDATE   (criadas pelo mesmo trigger; nunca apagadas à mão)
--        user_devices         SELECT, INSERT, UPDATE, DELETE
--        exchange_rate_sets   SELECT, INSERT, UPDATE, DELETE
--        exchange_rate_quotes SELECT, INSERT, UPDATE, DELETE
--
-- Sozinho não abre nada: sem GRANT (script 06) o papel authenticated continua sem acesso.
-- Que colunas se podem alterar (nunca id, user_id, chaves, datas do servidor) é definido por
-- GRANT por coluna no 06 e protegido também pelos triggers do Step 13 (06_functions…).
-- Não cria funções, tabelas nem colunas. Nenhum USING (true) / WITH CHECK (true).
-- =============================================================================

begin;

do $$
declare
  v_tables text[] := array[
    'profiles',
    'user_preferences',
    'user_devices',
    'exchange_rate_sets',
    'exchange_rate_quotes'];
  v_expected text[] := array[
    'profiles.aureon_profiles_select_own',
    'profiles.aureon_profiles_update_own',
    'user_preferences.aureon_user_preferences_select_own',
    'user_preferences.aureon_user_preferences_update_own',
    'user_devices.aureon_user_devices_select_own',
    'user_devices.aureon_user_devices_insert_own',
    'user_devices.aureon_user_devices_update_own',
    'user_devices.aureon_user_devices_delete_own',
    'exchange_rate_sets.aureon_exchange_rate_sets_select_own',
    'exchange_rate_sets.aureon_exchange_rate_sets_insert_own',
    'exchange_rate_sets.aureon_exchange_rate_sets_update_own',
    'exchange_rate_sets.aureon_exchange_rate_sets_delete_own',
    'exchange_rate_quotes.aureon_exchange_rate_quotes_select_own',
    'exchange_rate_quotes.aureon_exchange_rate_quotes_insert_own',
    'exchange_rate_quotes.aureon_exchange_rate_quotes_update_own',
    'exchange_rate_quotes.aureon_exchange_rate_quotes_delete_own'];
  v_missing text;
  v_foreign text;
begin
  if to_regprocedure('auth.uid()') is null then
    raise exception 'auth.uid() não existe: estes scripts são para um projeto Supabase.';
  end if;
  select string_agg(t, ', ') into v_missing from unnest(v_tables) t where to_regclass('public.' || t) is null;
  if v_missing is not null then
    raise exception 'Tabelas em falta (%). Execute primeiro os scripts 01–08 do Step 13.', v_missing;
  end if;
  -- Políticas permissivas combinam-se com OR: uma política alheia (ex.: USING (true)) anularia o
  -- isolamento. Qualquer política que não seja deste script faz parar tudo, sem alterar nada.
  select string_agg(tablename || '.' || policyname, ', ') into v_foreign
  from pg_policies
  where schemaname = 'public' and tablename = any (v_tables)
    and (tablename || '.' || policyname) <> all (v_expected);
  if v_foreign is not null then
    raise exception 'Existem políticas desconhecidas (%). Reveja-as e remova-as antes de continuar; nada foi alterado.', v_foreign;
  end if;
end $$;

alter table public.profiles enable row level security;
alter table public.user_preferences enable row level security;
alter table public.user_devices enable row level security;
alter table public.exchange_rate_sets enable row level security;
alter table public.exchange_rate_quotes enable row level security;

-- public.profiles — dono: id; operações do cliente: SELECT, UPDATE
drop policy if exists aureon_profiles_select_own on public.profiles;
create policy aureon_profiles_select_own on public.profiles
  for select to authenticated
  using ((select auth.uid()) = id);
comment on policy aureon_profiles_select_own on public.profiles is 'Step 15: lê só as suas linhas (id = auth.uid()).';
drop policy if exists aureon_profiles_update_own on public.profiles;
create policy aureon_profiles_update_own on public.profiles
  for update to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);
comment on policy aureon_profiles_update_own on public.profiles is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (id = auth.uid()).';

-- public.user_preferences — dono: user_id; operações do cliente: SELECT, UPDATE
drop policy if exists aureon_user_preferences_select_own on public.user_preferences;
create policy aureon_user_preferences_select_own on public.user_preferences
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_user_preferences_select_own on public.user_preferences is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_user_preferences_update_own on public.user_preferences;
create policy aureon_user_preferences_update_own on public.user_preferences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_user_preferences_update_own on public.user_preferences is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';

-- public.user_devices — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_user_devices_select_own on public.user_devices;
create policy aureon_user_devices_select_own on public.user_devices
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_user_devices_select_own on public.user_devices is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_user_devices_insert_own on public.user_devices;
create policy aureon_user_devices_insert_own on public.user_devices
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_user_devices_insert_own on public.user_devices is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_user_devices_update_own on public.user_devices;
create policy aureon_user_devices_update_own on public.user_devices
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_user_devices_update_own on public.user_devices is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_user_devices_delete_own on public.user_devices;
create policy aureon_user_devices_delete_own on public.user_devices
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_user_devices_delete_own on public.user_devices is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.exchange_rate_sets — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_exchange_rate_sets_select_own on public.exchange_rate_sets;
create policy aureon_exchange_rate_sets_select_own on public.exchange_rate_sets
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_sets_select_own on public.exchange_rate_sets is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_sets_insert_own on public.exchange_rate_sets;
create policy aureon_exchange_rate_sets_insert_own on public.exchange_rate_sets
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_sets_insert_own on public.exchange_rate_sets is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_sets_update_own on public.exchange_rate_sets;
create policy aureon_exchange_rate_sets_update_own on public.exchange_rate_sets
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_sets_update_own on public.exchange_rate_sets is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_sets_delete_own on public.exchange_rate_sets;
create policy aureon_exchange_rate_sets_delete_own on public.exchange_rate_sets
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_sets_delete_own on public.exchange_rate_sets is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.exchange_rate_quotes — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_exchange_rate_quotes_select_own on public.exchange_rate_quotes;
create policy aureon_exchange_rate_quotes_select_own on public.exchange_rate_quotes
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_quotes_select_own on public.exchange_rate_quotes is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_quotes_insert_own on public.exchange_rate_quotes;
create policy aureon_exchange_rate_quotes_insert_own on public.exchange_rate_quotes
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_quotes_insert_own on public.exchange_rate_quotes is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_quotes_update_own on public.exchange_rate_quotes;
create policy aureon_exchange_rate_quotes_update_own on public.exchange_rate_quotes
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_quotes_update_own on public.exchange_rate_quotes is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_exchange_rate_quotes_delete_own on public.exchange_rate_quotes;
create policy aureon_exchange_rate_quotes_delete_own on public.exchange_rate_quotes
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_exchange_rate_quotes_delete_own on public.exchange_rate_quotes is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

commit;

-- Resultado (o SQL Editor mostra este último resultado)
select c.relname as tabela,
       case when c.relrowsecurity then 'ativa' else 'DESATIVADA' end as rls,
       coalesce(string_agg(p.cmd, ', ' order by p.cmd), 'nenhuma') as politicas
from pg_class c
left join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
where c.relnamespace = 'public'::regnamespace and c.relname in ('profiles', 'user_preferences', 'user_devices', 'exchange_rate_sets', 'exchange_rate_quotes')
group by c.relname, c.relrowsecurity
order by c.relname;
