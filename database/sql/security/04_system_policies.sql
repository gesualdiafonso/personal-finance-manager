-- =============================================================================
-- AUREON · security/04 — Políticas RLS: tabelas de sistema
-- =============================================================================
-- Depende de: Step 13 (01–08); security/02–03.
-- Execução:   MANUAL, no SQL Editor. Idempotente.
--
-- O que faz (uma transação), só para authenticated e sempre com auth.uid() = user_id:
--   audit_logs       SELECT                  — cada utilizador vê a sua auditoria (só metadados,
--                                              nunca valores). Escrita SÓ pelo trigger
--                                              public.audit_row_change() (SECURITY DEFINER do
--                                              Step 13); o cliente não insere, altera nem apaga
--   sync_operations  SELECT, INSERT          — registo de idempotência, só de acréscimo: sem
--                                              UPDATE nem DELETE pelo cliente
--   backup_metadata  SELECT, INSERT, DELETE  — metadados imutáveis depois de criados (sem UPDATE)
-- A falta de política para uma operação = operação recusada (é intencional e documentado).
-- =============================================================================

begin;

do $$
declare
  v_tables text[] := array[
    'audit_logs',
    'sync_operations',
    'backup_metadata'];
  v_expected text[] := array[
    'audit_logs.aureon_audit_logs_select_own',
    'sync_operations.aureon_sync_operations_select_own',
    'sync_operations.aureon_sync_operations_insert_own',
    'backup_metadata.aureon_backup_metadata_select_own',
    'backup_metadata.aureon_backup_metadata_insert_own',
    'backup_metadata.aureon_backup_metadata_delete_own'];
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

alter table public.audit_logs enable row level security;
alter table public.sync_operations enable row level security;
alter table public.backup_metadata enable row level security;

-- public.audit_logs — dono: user_id; operações do cliente: SELECT
drop policy if exists aureon_audit_logs_select_own on public.audit_logs;
create policy aureon_audit_logs_select_own on public.audit_logs
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_audit_logs_select_own on public.audit_logs is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';

-- public.sync_operations — dono: user_id; operações do cliente: SELECT, INSERT
drop policy if exists aureon_sync_operations_select_own on public.sync_operations;
create policy aureon_sync_operations_select_own on public.sync_operations
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_sync_operations_select_own on public.sync_operations is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_sync_operations_insert_own on public.sync_operations;
create policy aureon_sync_operations_insert_own on public.sync_operations
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_sync_operations_insert_own on public.sync_operations is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';

-- public.backup_metadata — dono: user_id; operações do cliente: SELECT, INSERT, DELETE
drop policy if exists aureon_backup_metadata_select_own on public.backup_metadata;
create policy aureon_backup_metadata_select_own on public.backup_metadata
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_backup_metadata_select_own on public.backup_metadata is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_backup_metadata_insert_own on public.backup_metadata;
create policy aureon_backup_metadata_insert_own on public.backup_metadata
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_backup_metadata_insert_own on public.backup_metadata is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_backup_metadata_delete_own on public.backup_metadata;
create policy aureon_backup_metadata_delete_own on public.backup_metadata
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_backup_metadata_delete_own on public.backup_metadata is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

commit;

-- Resultado (o SQL Editor mostra este último resultado)
select c.relname as tabela,
       case when c.relrowsecurity then 'ativa' else 'DESATIVADA' end as rls,
       coalesce(string_agg(p.cmd, ', ' order by p.cmd), 'nenhuma') as politicas
from pg_class c
left join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
where c.relnamespace = 'public'::regnamespace and c.relname in ('audit_logs', 'sync_operations', 'backup_metadata')
group by c.relname, c.relrowsecurity
order by c.relname;
