-- =============================================================================
-- AUREON — TESTES LOCAIS do 11_sync_engine.sql (push/pull). NUNCA EXECUTAR NO SUPABASE.
-- =============================================================================
-- Base LOCAL com supabase-emulation.sql + Step 13 + Step 15 + 10 + 11.
-- Dois utilizadores e dois dispositivos fictícios. Cada verificação emite NOTICE 'PASS …' ou
-- aborta com 'FAIL …'.
-- =============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = notice;

create temporary table t11 (name text, ok boolean);
grant insert, select on t11 to anon, authenticated, service_role;
create temporary table t11_r (label text primary key, r jsonb);
grant insert, select on t11_r to authenticated;
create temporary table t11_cursor (name text primary key, at timestamptz);
grant insert, select, update on t11_cursor to authenticated;

create or replace function pg_temp.check11(p_label text, p_condition boolean) returns void language plpgsql as $$
begin
  insert into t11 values (p_label, coalesce(p_condition, false));
  if coalesce(p_condition, false) then raise notice 'PASS %', p_label; else raise exception 'FAIL %', p_label; end if;
end $$;

create or replace function pg_temp.fails11(p_label text, p_sql text, p_state text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate = p_state then
      insert into t11 values (p_label, true);
      raise notice 'PASS % (%)', p_label, sqlstate;
      return;
    end if;
    insert into t11 values (p_label, false);
    raise exception 'FAIL % — erro inesperado % %', p_label, sqlstate, sqlerrm;
  end;
  insert into t11 values (p_label, false);
  raise exception 'FAIL % — devia ter falhado', p_label;
end $$;

-- Executa um push e guarda o resultado (verificado numa instrução SEGUINTE: uma instrução só
-- vê os dados do seu próprio instantâneo).
create or replace function pg_temp.push(p_label text, p_device text, p_ops jsonb) returns void language plpgsql as $$
begin
  insert into t11_r values (p_label, public.aureon_sync_push(p_device, p_ops));
end $$;
create or replace function pg_temp.r(p_label text) returns jsonb language sql as $$ select r from t11_r where label = p_label $$;

-- Uma conta fictícia como operação da fila.
create or replace function pg_temp.acc(p_op uuid, p_kind text, p_id uuid, p_name text, p_rev integer, p_base integer, p_deleted text default null)
returns jsonb language sql as $$
  select jsonb_build_object('operation_id', p_op, 'entity', 'accounts', 'kind', p_kind, 'base_rev', p_base,
    'client_created_at', '2026-11-29T10:00:00-03:00',
    'row', jsonb_build_object('id', p_id, 'name', p_name, 'institution', null, 'account_type', 'cash', 'currency', 'ARS',
      'initial_balance', 100000, 'opening_date', null, 'status', 'active', 'rev', p_rev,
      'created_at', '2026-11-29T10:00:00-03:00', 'updated_at', '2026-11-29T10:00:00-03:00', 'deleted_at', p_deleted, 'device_id', 'dev-a1'));
$$;

insert into auth.users (id, email) values
  ('11000000-0000-4000-8000-0000000000a1', 'sync-a@example.invalid'),
  ('11000000-0000-4000-8000-0000000000b2', 'sync-b@example.invalid');

-- ---------------------------------------------------------------- Utilizador A, dispositivo 1
set role authenticated;
set request.jwt.claims = '{"sub": "11000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
insert into t11_cursor values ('start', clock_timestamp());

select pg_temp.push('create', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000001', 'insert', '12100000-0000-7000-8000-000000000001', 'EJEMPLO Caja', 1, null)));
select pg_temp.check11('11: push aplica uma criação e regista a operação',
  (pg_temp.r('create')->>'applied')::int = 1 and (pg_temp.r('create')->>'duplicates')::int = 0
  and exists (select 1 from public.sync_operations where operation_id = '12000000-0000-7000-8000-000000000001' and result = 'applied' and op = 'create'));
select pg_temp.check11('11: o dispositivo ficou registado em user_devices',
  exists (select 1 from public.user_devices where device_id = 'dev-a1'));

select pg_temp.push('resend', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000001', 'insert', '12100000-0000-7000-8000-000000000001', 'EJEMPLO Caja', 1, null)));
select pg_temp.check11('11: reenviar a MESMA operação (resposta perdida) não duplica nada',
  (pg_temp.r('resend')->>'applied')::int = 0 and (pg_temp.r('resend')->>'duplicates')::int = 1
  and (select count(*) from public.accounts) = 1);

select pg_temp.push('chain', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000002', 'update', '12100000-0000-7000-8000-000000000001', 'EJEMPLO Caja 2', 2, 1),
  pg_temp.acc('12000000-0000-7000-8000-000000000003', 'update', '12100000-0000-7000-8000-000000000001', 'EJEMPLO Caja 3', 3, 2)));
select pg_temp.check11('11: várias operações sobre o mesmo registo, por ordem, numa só chamada',
  (pg_temp.r('chain')->>'applied')::int = 2
  and (select name = 'EJEMPLO Caja 3' and rev = 3 from public.accounts where id = '12100000-0000-7000-8000-000000000001'));

select pg_temp.fails11('11: conflito (base_rev desatualizado — outro dispositivo alterou) → AU409',
  $q$select public.aureon_sync_push('dev-a2', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-000000000004', 'update', '12100000-0000-7000-8000-000000000001', 'VERSAO ANTIGA', 2, 1)))$q$, 'AU409');
select pg_temp.check11('11: … nada foi gravado: nem a alteração, nem a operação, nem o dispositivo novo',
  (select name = 'EJEMPLO Caja 3' from public.accounts where id = '12100000-0000-7000-8000-000000000001')
  and not exists (select 1 from public.sync_operations where operation_id = '12000000-0000-7000-8000-000000000004')
  and not exists (select 1 from public.user_devices where device_id = 'dev-a2'));

select pg_temp.fails11('11: lote atómico — 2.º elemento inválido desfaz o 1.º',
  $q$select public.aureon_sync_push('dev-a1', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-000000000005', 'insert', '12100000-0000-7000-8000-000000000002', 'EJEMPLO Banco', 1, null),
    pg_temp.acc('12000000-0000-7000-8000-000000000006', 'insert', '12100000-0000-7000-8000-000000000003', '', 1, null)))$q$, '23514');
select pg_temp.check11('11: … nem a conta nem a operação do 1.º elemento ficaram',
  not exists (select 1 from public.accounts where id = '12100000-0000-7000-8000-000000000002')
  and not exists (select 1 from public.sync_operations where operation_id = '12000000-0000-7000-8000-000000000005'));

-- Eliminação lógica (lápide) propaga-se como update.
select pg_temp.push('softdel', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000007', 'update', '12100000-0000-7000-8000-000000000001', 'EJEMPLO Caja 3', 4, 3, '2026-11-29T11:00:00-03:00')));
select pg_temp.check11('11: eliminação lógica (deleted_at) é um update com base_rev',
  (pg_temp.r('softdel')->>'applied')::int = 1
  and (select deleted_at is not null from public.accounts where id = '12100000-0000-7000-8000-000000000001'));
select pg_temp.fails11('11: um dispositivo offline que editou a versão 3 não ressuscita o registo eliminado (conflito)',
  $q$select public.aureon_sync_push('dev-a2', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-000000000008', 'update', '12100000-0000-7000-8000-000000000001', 'EDITADO OFFLINE', 4, 3)))$q$, 'AU409');

-- Eliminação física + lápide em sync_operations.
select pg_temp.push('harddel', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000009', 'insert', '12100000-0000-7000-8000-000000000004', 'EJEMPLO Temporal', 1, null),
  jsonb_build_object('operation_id', '12000000-0000-7000-8000-000000000010', 'entity', 'accounts', 'kind', 'delete',
    'row', jsonb_build_object('id', '12100000-0000-7000-8000-000000000004'), 'base_rev', null)));
select pg_temp.check11('11: criar e apagar fisicamente outro registo',
  (pg_temp.r('harddel')->>'applied')::int = 2
  and not exists (select 1 from public.accounts where id = '12100000-0000-7000-8000-000000000004'));
select pg_temp.push('resurrect', 'dev-a2', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000011', 'insert', '12100000-0000-7000-8000-000000000004', 'EJEMPLO Temporal', 1, null)));
select pg_temp.check11('11: reenviar a criação desse registo (outra operação, dispositivo offline) NÃO o recria',
  (pg_temp.r('resurrect')->>'tombstoned')::int = 1 and (pg_temp.r('resurrect')->>'applied')::int = 0
  and not exists (select 1 from public.accounts where id = '12100000-0000-7000-8000-000000000004'));

-- Pull incremental.
select pg_temp.check11('11: pull desde o início devolve as linhas alteradas, sem user_id, e a eliminação física',
  (select jsonb_array_length(p->'tables'->'accounts') = 1
      and not (p->'tables'->'accounts'->0 ? 'user_id')
      and p->'tables'->'accounts'->0->>'id' = '12100000-0000-7000-8000-000000000001'
      and p->'deleted' @> '[{"entity": "accounts", "id": "12100000-0000-7000-8000-000000000004"}]'::jsonb
      and (p->>'has_more')::boolean = false
      and p->'preferences' is not null and not (p->'preferences' ? 'user_id')
      and p->'profile'->>'id' = '11000000-0000-4000-8000-0000000000a1'
   from (select public.aureon_sync_pull((select at from t11_cursor where name = 'start'))) x(p)));
insert into t11_cursor select 'after', (public.aureon_sync_pull((select at from t11_cursor where name = 'start'))->>'cursor')::timestamptz;
select pg_temp.check11('11: pull a partir do cursor devolvido não traz nada de novo',
  (select jsonb_array_length(p->'tables'->'accounts') = 0 and jsonb_array_length(p->'deleted') = 0
   from (select public.aureon_sync_pull((select at from t11_cursor where name = 'after'))) x(p)));
select pg_temp.push('page', 'dev-a1', jsonb_build_array(
  pg_temp.acc('12000000-0000-7000-8000-000000000012', 'insert', '12100000-0000-7000-8000-000000000005', 'EJEMPLO P1', 1, null),
  pg_temp.acc('12000000-0000-7000-8000-000000000013', 'insert', '12100000-0000-7000-8000-000000000006', 'EJEMPLO P2', 1, null)));
select pg_temp.check11('11: paginação — com limite 1 e 2 linhas alteradas: has_more e só 1 linha',
  (select (p->>'has_more')::boolean and jsonb_array_length(p->'tables'->'accounts') = 1
   from (select public.aureon_sync_pull((select at from t11_cursor where name = 'after'), 1)) x(p)));
select pg_temp.check11('11: … sem has_more quando cabe no limite (as duas linhas novas)',
  (select not (p->>'has_more')::boolean and p->'tables'->'accounts' @> '[{"id": "12100000-0000-7000-8000-000000000005"}, {"id": "12100000-0000-7000-8000-000000000006"}]'::jsonb
   from (select public.aureon_sync_pull((select at from t11_cursor where name = 'after'))) x(p)));
select pg_temp.fails11('11: pull sem cursor é recusado (o primeiro carregamento é completo)',
  $q$select public.aureon_sync_pull(null)$q$, '22023');
reset role; reset request.jwt.claims;

-- ---------------------------------------------------------------- Utilizador B
set role authenticated;
set request.jwt.claims = '{"sub": "11000000-0000-4000-8000-0000000000b2", "role": "authenticated"}';
select pg_temp.check11('11: B não vê nada de A no pull (RLS)',
  (select jsonb_array_length(p->'tables'->'accounts') = 0 and jsonb_array_length(p->'deleted') = 0
          and p->'profile'->>'id' = '11000000-0000-4000-8000-0000000000b2'
   from (select public.aureon_sync_pull('2000-01-01')) x(p)));
select pg_temp.fails11('11: B não pode reutilizar um operation_id de A (PRIMARY KEY global; não é "duplicado" para B)',
  $q$select public.aureon_sync_push('dev-b1', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-000000000001', 'insert', '12100000-0000-7000-8000-0000000000b1', 'EJEMPLO B', 1, null)))$q$, '23505');
select pg_temp.fails11('11: B não altera a conta de A (para B ela não existe → conflito)',
  $q$select public.aureon_sync_push('dev-b1', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-0000000000b2', 'update', '12100000-0000-7000-8000-000000000005', 'SEQUESTRO', 2, 1)))$q$, 'AU409');
select pg_temp.push('bdel', 'dev-b1', jsonb_build_array(
  jsonb_build_object('operation_id', '12000000-0000-7000-8000-0000000000b3', 'entity', 'accounts', 'kind', 'delete',
    'row', jsonb_build_object('id', '12100000-0000-7000-8000-000000000005'), 'base_rev', null)));
select pg_temp.check11('11: B não apaga a conta de A (0 aplicadas)', (pg_temp.r('bdel')->>'applied')::int = 0);
select pg_temp.fails11('11: entidade fora da lista fechada → recusada',
  $q$select public.aureon_sync_push('dev-b1', '[{"operation_id": "12000000-0000-7000-8000-0000000000b4", "entity": "audit_logs", "kind": "insert", "row": {"id": "x"}}]'::jsonb)$q$, '22023');
reset role; reset request.jwt.claims;

select pg_temp.check11('11: os dados de A continuam intactos depois de B',
  (select count(*) from public.accounts where user_id = '11000000-0000-4000-8000-0000000000a1') = 3
  and (select name = 'EJEMPLO P1' from public.accounts where id = '12100000-0000-7000-8000-000000000005'));

-- Dispositivo bloqueado.
update public.user_devices set revoked_at = now() where device_id = 'dev-a1';
set role authenticated;
set request.jwt.claims = '{"sub": "11000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';
select pg_temp.fails11('11: um dispositivo bloqueado (revoked_at) não escreve',
  $q$select public.aureon_sync_push('dev-a1', jsonb_build_array(
    pg_temp.acc('12000000-0000-7000-8000-000000000014', 'insert', '12100000-0000-7000-8000-000000000007', 'EJEMPLO X', 1, null)))$q$, '42501');
reset role; reset request.jwt.claims;

-- ---------------------------------------------------------------- Sem sessão
set role anon;
select pg_temp.fails11('11: anon não executa push', $q$select public.aureon_sync_push('d', '[]'::jsonb)$q$, '42501');
select pg_temp.fails11('11: anon não executa pull', $q$select public.aureon_sync_pull(now())$q$, '42501');
reset role;
set role authenticated;
set request.jwt.claims = '{"role": "authenticated"}';
select pg_temp.fails11('11: token sem sub → recusado', $q$select public.aureon_sync_push('d', '[]'::jsonb)$q$, '42501');
reset role; reset request.jwt.claims;

delete from auth.users where id in ('11000000-0000-4000-8000-0000000000a1', '11000000-0000-4000-8000-0000000000b2');
select count(*) filter (where ok) as passed, count(*) filter (where not ok) as failed from t11;
