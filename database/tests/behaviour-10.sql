-- =============================================================================
-- AUREON — TESTES LOCAIS do 10_data_api.sql (aureon_apply_changes). NUNCA EXECUTAR NO SUPABASE.
-- =============================================================================
-- Base LOCAL com supabase-emulation.sql + Step 13 (01–07) + Step 15 (security 02–06) + 10.
-- Dois utilizadores fictícios. Cada verificação emite NOTICE 'PASS …' ou aborta com 'FAIL …'.
-- =============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = notice;

create temporary table t10 (name text, ok boolean);
grant insert, select on t10 to anon, authenticated, service_role;

create or replace function pg_temp.check10(p_label text, p_condition boolean) returns void language plpgsql as $$
begin
  insert into t10 values (p_label, coalesce(p_condition, false));
  if coalesce(p_condition, false) then raise notice 'PASS %', p_label; else raise exception 'FAIL %', p_label; end if;
end $$;

create or replace function pg_temp.fails10(p_label text, p_sql text, p_state text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate = p_state then
      insert into t10 values (p_label, true);
      raise notice 'PASS % (%)', p_label, sqlstate;
      return;
    end if;
    insert into t10 values (p_label, false);
    raise exception 'FAIL % — erro inesperado % %', p_label, sqlstate, sqlerrm;
  end;
  insert into t10 values (p_label, false);
  raise exception 'FAIL % — devia ter falhado', p_label;
end $$;

insert into auth.users (id, email) values
  ('10000000-0000-4000-8000-0000000000a1', 'api-a@example.invalid'),
  ('10000000-0000-4000-8000-0000000000b2', 'api-b@example.invalid');

-- ---------------------------------------------------------------- Utilizador A
set role authenticated;
set request.jwt.claims = '{"sub": "10000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';

select pg_temp.check10('10: A cria conta + categoria + transação convertida numa só chamada',
  (select public.aureon_apply_changes($j$[
    {"table": "accounts", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-000000000001", "name": "EJEMPLO Caja USD", "institution": null,
      "account_type": "cash", "currency": "USD", "initial_balance": 12345, "opening_date": "2026-01-01", "status": "active",
      "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "deleted_at": null, "device_id": "dev-a",
      "user_id": "10000000-0000-4000-8000-0000000000b2"}},
    {"table": "categories", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-000000000002", "name": "EJEMPLO Viajes", "type": "expense",
      "parent_id": null, "icon": null, "color": null, "is_default": false, "is_active": true,
      "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "deleted_at": null, "device_id": "dev-a"}},
    {"table": "transactions", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-000000000003", "type": "expense", "description": "EJEMPLO hotel",
      "amount": 10050, "currency": "USD", "category_id": "11000000-0000-7000-8000-000000000002", "account_id": "11000000-0000-7000-8000-000000000001",
      "destination_account_id": null, "card_id": null, "date": "2026-11-20", "status": "completed", "notes": null, "bill_id": null, "recurrence_id": null,
      "legacy_ids": ["11000000-0000-7000-8000-0000000000ff"],
      "conv_from": "USD", "conv_to": "ARS", "conv_amount": 10050, "conv_converted": 14572500, "conv_rate": "1450", "conv_mode": "manual",
      "conv_rate_set_id": "oficial", "conv_source": "manual", "conv_rate_at": "2026-11-20T09:00:00-03:00", "conv_overridden": false,
      "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "deleted_at": null, "device_id": "dev-a"}}
  ]$j$::jsonb)) = '{"applied": 3, "skipped": 0}'::jsonb);

select pg_temp.check10('10: o dono é a sessão (user_id enviado com o id de B foi ignorado)',
  (select user_id from public.accounts where id = '11000000-0000-7000-8000-000000000001') = '10000000-0000-4000-8000-0000000000a1');
select pg_temp.check10('10: valores exatos — mínimos, datas, taxa em texto, uuid[] e conversão',
  (select amount = 10050 and conv_converted = 14572500 and conv_rate = '1450' and legacy_ids = array['11000000-0000-7000-8000-0000000000ff']::uuid[]
          and date = '2026-11-20' and conv_rate_at = '2026-11-20T12:00:00Z'::timestamptz
   from public.transactions where id = '11000000-0000-7000-8000-000000000003'));

select pg_temp.fails10('10: tudo ou nada — categoria com tipo inválido no fim da lista',
  $q$select public.aureon_apply_changes('[
    {"table": "accounts", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-000000000004", "name": "EJEMPLO Banco", "account_type": "checking",
      "currency": "ARS", "initial_balance": 0, "status": "active", "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "device_id": "dev-a"}},
    {"table": "categories", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-000000000005", "name": "x", "type": "otro", "is_default": false, "is_active": true,
      "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "device_id": "dev-a"}}
  ]'::jsonb)$q$, '23514');
select pg_temp.check10('10: … e a conta do 1.º elemento NÃO ficou gravada',
  not exists (select 1 from public.accounts where id = '11000000-0000-7000-8000-000000000004'));

select pg_temp.check10('10: update com base_rev certo',
  (select public.aureon_apply_changes($j$[{"table": "accounts", "kind": "update", "base_rev": 1, "row": {"id": "11000000-0000-7000-8000-000000000001",
    "name": "EJEMPLO Caja USD (renombrada)", "institution": null, "account_type": "cash", "currency": "USD", "initial_balance": 12345, "opening_date": "2026-01-01",
    "status": "active", "rev": 2, "created_at": "2020-01-01T00:00:00Z", "updated_at": "2026-11-21T10:00:00-03:00", "deleted_at": null, "device_id": "dev-a"}}]$j$::jsonb))
    = '{"applied": 1, "skipped": 0}'::jsonb);
select pg_temp.check10('10: update não mexe em created_at (coluna do servidor/identidade)',
  (select created_at = '2026-11-20T13:00:00Z'::timestamptz and rev = 2 and name like '%renombrada%' from public.accounts where id = '11000000-0000-7000-8000-000000000001'));
select pg_temp.fails10('10: update com base_rev desatualizado → conflito AU409, nada gravado',
  $q$select public.aureon_apply_changes('[{"table": "accounts", "kind": "update", "base_rev": 1, "row": {"id": "11000000-0000-7000-8000-000000000001",
    "name": "PERDIDA", "account_type": "cash", "currency": "USD", "initial_balance": 1, "status": "active", "rev": 2,
    "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-21T10:00:00-03:00", "device_id": "dev-a"}}]'::jsonb)$q$, 'AU409');
select pg_temp.check10('10: … o nome continua o anterior', (select name not like 'PERDIDA' from public.accounts where id = '11000000-0000-7000-8000-000000000001'));

select pg_temp.check10('10: insert_if_absent é idempotente (2.ª vez: skipped)',
  (select public.aureon_apply_changes($j$[{"table": "categories", "kind": "insert_if_absent", "row": {"id": "11000000-0000-7000-8000-000000000002", "name": "EJEMPLO Viajes",
    "type": "expense", "is_default": false, "is_active": true, "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "device_id": "dev-a"}}]$j$::jsonb))
    = '{"applied": 0, "skipped": 1}'::jsonb);
select pg_temp.fails10('10: tabela fora da lista (profiles) → recusada', $q$select public.aureon_apply_changes('[{"table": "profiles", "kind": "update", "base_rev": 1, "row": {"id": "10000000-0000-4000-8000-0000000000a1"}}]'::jsonb)$q$, '22023');
select pg_temp.fails10('10: nome de tabela com injeção → recusado', $q$select public.aureon_apply_changes('[{"table": "accounts; drop table public.accounts; --", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-0000000000aa"}}]'::jsonb)$q$, '22023');
select pg_temp.fails10('10: kind desconhecido → recusado', $q$select public.aureon_apply_changes('[{"table": "accounts", "kind": "truncate", "row": {"id": "11000000-0000-7000-8000-0000000000aa"}}]'::jsonb)$q$, '22023');
select pg_temp.fails10('10: mais de 1000 alterações → recusado', $q$select public.aureon_apply_changes((select jsonb_agg(jsonb_build_object('table', 'accounts', 'kind', 'delete', 'row', jsonb_build_object('id', gen_random_uuid()))) from generate_series(1, 1001)))$q$, '22023');
reset role; reset request.jwt.claims;

-- ---------------------------------------------------------------- Utilizador B
set role authenticated;
set request.jwt.claims = '{"sub": "10000000-0000-4000-8000-0000000000b2", "role": "authenticated"}';
select pg_temp.check10('10: B não vê nada de A', (select count(*) from public.accounts) = 0 and (select count(*) from public.transactions) = 0);
select pg_temp.fails10('10: B tenta alterar a conta de A pela função → conflito (a RLS esconde a linha)',
  $q$select public.aureon_apply_changes('[{"table": "accounts", "kind": "update", "base_rev": 2, "row": {"id": "11000000-0000-7000-8000-000000000001",
    "name": "INVADIDA", "account_type": "cash", "currency": "USD", "initial_balance": 1, "status": "active", "rev": 3,
    "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-21T10:00:00-03:00", "device_id": "dev-b"}}]'::jsonb)$q$, 'AU409');
select pg_temp.check10('10: B tenta apagar a transação de A → skipped (0 linhas)',
  (select public.aureon_apply_changes('[{"table": "transactions", "kind": "delete", "row": {"id": "11000000-0000-7000-8000-000000000003"}}]'::jsonb)) = '{"applied": 0, "skipped": 1}'::jsonb);
select pg_temp.check10('10: insert_if_absent com um id que é de A → skipped; a linha de A fica intacta e B não a passa a ver',
  (select public.aureon_apply_changes($j$[{"table": "accounts", "kind": "insert_if_absent", "row": {"id": "11000000-0000-7000-8000-000000000001", "name": "SEQUESTRO",
    "account_type": "cash", "currency": "USD", "initial_balance": 0, "status": "active", "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "device_id": "dev-b"}}]$j$::jsonb))
    = '{"applied": 0, "skipped": 1}'::jsonb
  and (select count(*) from public.accounts) = 0);
select pg_temp.fails10('10: B tenta ligar uma transação sua à conta de A → recusado pela FK composta',
  $q$select public.aureon_apply_changes('[{"table": "transactions", "kind": "insert", "row": {"id": "11000000-0000-7000-8000-0000000000b1", "type": "expense", "description": "x",
    "amount": 1, "currency": "USD", "account_id": "11000000-0000-7000-8000-000000000001", "date": "2026-11-20", "status": "completed",
    "rev": 1, "created_at": "2026-11-20T10:00:00-03:00", "updated_at": "2026-11-20T10:00:00-03:00", "device_id": "dev-b"}}]'::jsonb)$q$, '23503');
reset role; reset request.jwt.claims;

select pg_temp.check10('10: os dados de A continuam exatamente como A os deixou',
  (select name like '%renombrada%' and rev = 2 from public.accounts where id = '11000000-0000-7000-8000-000000000001')
  and exists (select 1 from public.transactions where id = '11000000-0000-7000-8000-000000000003'));

-- ---------------------------------------------------------------- Sem sessão
set role anon;
select pg_temp.fails10('10: anon não executa a função', $q$select public.aureon_apply_changes('[]'::jsonb)$q$, '42501');
reset role;
set role authenticated;
set request.jwt.claims = '{"role": "authenticated"}';
select pg_temp.fails10('10: token sem sub → recusado', $q$select public.aureon_apply_changes('[]'::jsonb)$q$, '42501');
reset role; reset request.jwt.claims;

delete from auth.users where id in ('10000000-0000-4000-8000-0000000000a1', '10000000-0000-4000-8000-0000000000b2');
select count(*) filter (where ok) as passed, count(*) filter (where not ok) as failed from t10;
