-- =============================================================================
-- AUREON — TESTES LOCAIS do 12_encryption.sql e 13. NUNCA EXECUTAR NO SUPABASE.
-- =============================================================================
-- Base LOCAL com supabase-emulation.sql + Step 13 + Step 15 + 10 + 11 + 12.
-- Dois utilizadores fictícios. Envelopes e material de chaves sintéticos (formato correto,
-- conteúdo aleatório: a base não sabe nem precisa de saber decifrar).
-- =============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = notice;

create temporary table t12 (name text, ok boolean);
grant insert, select on t12 to anon, authenticated, service_role;
create temporary table t12_r (label text primary key, r jsonb);
grant insert, select on t12_r to authenticated;

create or replace function pg_temp.check12(p_label text, p_condition boolean) returns void language plpgsql as $$
begin
  insert into t12 values (p_label, coalesce(p_condition, false));
  if coalesce(p_condition, false) then raise notice 'PASS %', p_label; else raise exception 'FAIL %', p_label; end if;
end $$;

create or replace function pg_temp.fails12(p_label text, p_sql text, p_state text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate = p_state then
      insert into t12 values (p_label, true);
      raise notice 'PASS % (%)', p_label, sqlstate;
      return;
    end if;
    insert into t12 values (p_label, false);
    raise exception 'FAIL % — erro inesperado % %', p_label, sqlstate, sqlerrm;
  end;
  insert into t12 values (p_label, false);
  raise exception 'FAIL % — devia ter falhado', p_label;
end $$;

-- Envelope sintético válido (k<versão>) e material de chaves com o formato esperado.
create or replace function pg_temp.env(p_k integer default 1) returns text language sql as $$
  select 'enc:v1:A256GCM:k' || p_k || ':AAAAAAAAAAAAAAAA:' || repeat('B', 40);
$$;
create or replace function pg_temp.b64(p_len integer) returns text language sql as $$ select repeat('A', p_len) $$;
create or replace function pg_temp.root_env(p_kind text, p_root integer) returns jsonb language sql as $$
  select jsonb_build_object('id', gen_random_uuid(), 'kind', p_kind, 'rootVersion', p_root,
    'kdf', case when p_kind = 'passphrase' then 'PBKDF2-SHA256' else 'HKDF-SHA256' end,
    'iterations', case when p_kind = 'passphrase' then 600000 else 0 end,
    'salt', pg_temp.b64(22), 'iv', pg_temp.b64(16), 'wrappedKey', pg_temp.b64(64), 'algorithm', 'A256GCM', 'formatVersion', 1, 'status', 'active');
$$;
create or replace function pg_temp.dek(p_version integer, p_root integer) returns jsonb language sql as $$
  select jsonb_build_object('keyVersion', p_version, 'rootVersion', p_root, 'iv', pg_temp.b64(16), 'wrappedKey', pg_temp.b64(64),
    'algorithm', 'A256GCM', 'formatVersion', 1, 'status', 'active');
$$;
create or replace function pg_temp.keep(p_label text, p_r jsonb) returns void language plpgsql as $$
begin insert into t12_r values (p_label, p_r); end $$;

-- Os utilizadores e a conta "EJEMPLO Legado" (em claro) foram criados pelo run-security-local.sh
-- ANTES do script 12, como dados de um projeto anterior ao Step 18.

select pg_temp.check12('12: aureon_is_sealed reconhece só envelopes v1',
  public.aureon_is_sealed(pg_temp.env()) and not public.aureon_is_sealed('EJEMPLO Caja') and not public.aureon_is_sealed(null)
  and not public.aureon_is_sealed('enc:v2:A256GCM:k1:AAAAAAAAAAAAAAAA:' || repeat('B', 40))
  and not public.aureon_is_sealed('enc:v1:A256GCM:k0:AAAAAAAAAAAAAAAA:' || repeat('B', 40)));

select pg_temp.check12('12: a linha antiga em claro continua válida depois do 12 (restrição NOT VALID)',
  (select name = 'EJEMPLO Legado' from public.accounts where id = '12100000-0000-7000-8000-0000000000a0'));

-- ---------------------------------------------------------------- Utilizador A
set role authenticated;
set request.jwt.claims = '{"sub": "12000000-0000-4000-8000-0000000000a1", "role": "authenticated"}';

select pg_temp.fails12('12: escrita nova com nome em claro é recusada (…_sealed)',
  $q$select public.aureon_apply_changes(jsonb_build_array(jsonb_build_object('table', 'accounts', 'kind', 'insert', 'row', jsonb_build_object(
    'id', '12100000-0000-7000-8000-000000000001', 'name', 'EJEMPLO Caja', 'institution', null, 'account_type', 'cash', 'currency', 'ARS',
    'initial_balance', 100, 'opening_date', null, 'status', 'active', 'rev', 1, 'created_at', now(), 'updated_at', now(), 'deleted_at', null, 'device_id', 'dev-a'))))$q$, '23514');
select pg_temp.check12('12: escrita com envelopes (nome e instituição) é aceite, valores em claro intactos',
  (select (public.aureon_apply_changes(jsonb_build_array(jsonb_build_object('table', 'accounts', 'kind', 'insert', 'row', jsonb_build_object(
    'id', '12100000-0000-7000-8000-000000000001', 'name', pg_temp.env(), 'institution', pg_temp.env(), 'account_type', 'cash', 'currency', 'ARS',
    'initial_balance', 12345, 'opening_date', null, 'status', 'active', 'rev', 1, 'created_at', now(), 'updated_at', now(), 'deleted_at', null, 'device_id', 'dev-a'))))->>'applied')::int = 1));
select pg_temp.check12('12: … guardado tal como enviado (a base nunca vê o texto)',
  (select name = pg_temp.env() and initial_balance = 12345 from public.accounts where id = '12100000-0000-7000-8000-000000000001'));
select pg_temp.fails12('12: envelope com formato errado é recusado',
  $q$select public.aureon_apply_changes(jsonb_build_array(jsonb_build_object('table', 'accounts', 'kind', 'insert', 'row', jsonb_build_object(
    'id', '12100000-0000-7000-8000-000000000002', 'name', 'enc:v1:A256GCM:k1:curto:x', 'account_type', 'cash', 'currency', 'ARS',
    'initial_balance', 0, 'status', 'active', 'rev', 1, 'created_at', now(), 'updated_at', now(), 'device_id', 'dev-a'))))$q$, '23514');
select pg_temp.check12('12: a linha antiga em claro pode ser migrada para envelope (update)',
  (select (public.aureon_apply_changes(jsonb_build_array(jsonb_build_object('table', 'accounts', 'kind', 'update', 'base_rev', 1, 'row', jsonb_build_object(
    'id', '12100000-0000-7000-8000-0000000000a0', 'name', pg_temp.env(), 'institution', null, 'account_type', 'cash', 'currency', 'ARS',
    'initial_balance', 0, 'opening_date', null, 'status', 'active', 'rev', 2, 'created_at', now(), 'updated_at', now(), 'deleted_at', null, 'device_id', 'dev-a'))))->>'applied')::int = 1));
update public.profiles set full_name = pg_temp.env(), phone = pg_temp.env(), region = pg_temp.env() where id = '12000000-0000-4000-8000-0000000000a1';
select pg_temp.check12('12: perfil aceita nome/telefone/região cifrados',
  (select full_name = pg_temp.env() and phone = pg_temp.env() from public.profiles where id = '12000000-0000-4000-8000-0000000000a1'));

-- Chaves
select pg_temp.fails12('12: setup exige um envelope de frase e um de recuperação',
  $q$select public.aureon_keys_setup(jsonb_build_array(pg_temp.root_env('passphrase', 1)), pg_temp.dek(1, 1))$q$, '22023');
select pg_temp.keep('setup', public.aureon_keys_setup(jsonb_build_array(pg_temp.root_env('passphrase', 1), pg_temp.root_env('recovery', 1)), pg_temp.dek(1, 1)));
select pg_temp.check12('12: setup grava estado v1/v1, dois envelopes ativos e a DEK v1',
  (select root_version = 1 and active_key_version = 1 from public.encryption_state)
  and (select count(*) = 2 from public.encryption_key_envelopes where status = 'active')
  and (select count(*) = 1 from public.encryption_data_keys where status = 'active'));
select pg_temp.fails12('12: um segundo setup é recusado (nada substitui chaves existentes em silêncio)',
  $q$select public.aureon_keys_setup(jsonb_build_array(pg_temp.root_env('passphrase', 1), pg_temp.root_env('recovery', 1)), pg_temp.dek(1, 1))$q$, '23505');
select pg_temp.fails12('12: envelope de frase com menos de 600 000 iterações é recusado',
  $q$select public.aureon_keys_replace_envelope(pg_temp.root_env('passphrase', 1) || '{"iterations": 1000}')$q$, '23514');
select pg_temp.keep('replace', public.aureon_keys_replace_envelope(pg_temp.root_env('passphrase', 1)));
select pg_temp.check12('12: nova frase: novo envelope ativo, o anterior "retired" até à purga',
  (select count(*) = 1 from public.encryption_key_envelopes where kind = 'passphrase' and status = 'active')
  and (select count(*) = 1 from public.encryption_key_envelopes where kind = 'passphrase' and status = 'retired')
  and (select rotation_state = 'purge-pending' from public.encryption_state));
select pg_temp.fails12('12: rotação de DEK com versão esperada errada → conflito',
  $q$select public.aureon_keys_add_data_key(5, pg_temp.dek(6, 1))$q$, 'AU409');
select pg_temp.keep('dek2', public.aureon_keys_add_data_key(1, pg_temp.dek(2, 1)));
select pg_temp.check12('12: DEK v2 ativa, v1 "retired" (continua a ler o histórico)',
  (select active_key_version = 2 from public.encryption_state)
  and (select status = 'retired' from public.encryption_data_keys where key_version = 1)
  and (select status = 'active' from public.encryption_data_keys where key_version = 2));
select pg_temp.fails12('12: rotação da raiz sem reembrulhar todas as DEK é recusada',
  $q$select public.aureon_keys_rotate_root(1, jsonb_build_array(pg_temp.root_env('passphrase', 2), pg_temp.root_env('recovery', 2)), jsonb_build_array(pg_temp.dek(2, 2)))$q$, '22023');
select pg_temp.keep('root2', public.aureon_keys_rotate_root(1, jsonb_build_array(pg_temp.root_env('passphrase', 2), pg_temp.root_env('recovery', 2)), jsonb_build_array(pg_temp.dek(1, 2), pg_temp.dek(2, 2))));
select pg_temp.check12('12: raiz v2: embrulhos novos (v1 retired, v2 active), os antigos "superseded" até à purga',
  (select root_version = 2 and rotation_state = 'purge-pending' from public.encryption_state)
  and (select count(*) = 2 from public.encryption_data_keys where root_version = 1 and status = 'superseded')
  and (select status from public.encryption_data_keys where key_version = 1 and root_version = 2) = 'retired'
  and (select status from public.encryption_data_keys where key_version = 2 and root_version = 2) = 'active');
select pg_temp.fails12('12: purga com versão raiz antiga → conflito (nada apagado)',
  $q$select public.aureon_keys_purge(1)$q$, 'AU409');
select pg_temp.keep('purge', public.aureon_keys_purge(2));
select pg_temp.check12('12: purga só depois da verificação: envelopes retirados e embrulhos antigos apagados',
  (select count(*) = 0 from public.encryption_key_envelopes where status = 'retired')
  and (select count(*) = 0 from public.encryption_data_keys where root_version = 1)
  and (select count(*) = 2 from public.encryption_data_keys where root_version = 2)
  and (select rotation_state = 'idle' from public.encryption_state));
select pg_temp.fails12('12: um cliente não altera o material embrulhado diretamente (sem GRANT de coluna)',
  $q$update public.encryption_data_keys set wrapped_key = repeat('C', 64)$q$, '42501');
reset role; reset request.jwt.claims;

-- ---------------------------------------------------------------- Utilizador B
set role authenticated;
set request.jwt.claims = '{"sub": "12000000-0000-4000-8000-0000000000b2", "role": "authenticated"}';
select pg_temp.check12('12: B não vê o material de chaves de A (RLS)',
  (select count(*) = 0 from public.encryption_state) and (select count(*) = 0 from public.encryption_key_envelopes)
  and (select count(*) = 0 from public.encryption_data_keys));
select pg_temp.fails12('12: B não insere material em nome de A',
  $q$insert into public.encryption_data_keys (user_id, key_version, root_version, iv, wrapped_key) values ('12000000-0000-4000-8000-0000000000a1', 9, 9, repeat('A', 16), repeat('A', 64))$q$, '42501');
select pg_temp.fails12('12: B não usa as funções auxiliares para escrever na conta de A',
  $q$select public.aureon_keys_insert_envelope('12000000-0000-4000-8000-0000000000a1', pg_temp.root_env('passphrase', 1))$q$, '42501');
select pg_temp.fails12('12: B sem chaves não roda nada',
  $q$select public.aureon_keys_add_data_key(1, pg_temp.dek(2, 1))$q$, 'P0002');
select pg_temp.keep('setupB', public.aureon_keys_setup(jsonb_build_array(pg_temp.root_env('passphrase', 1), pg_temp.root_env('recovery', 1)), pg_temp.dek(1, 1)));
select pg_temp.check12('12: B tem as suas próprias chaves, independentes',
  (select count(*) = 1 from public.encryption_state) and (select root_version = 1 from public.encryption_state));
reset role; reset request.jwt.claims;

select pg_temp.check12('12: as chaves de A continuam intactas depois de B',
  (select root_version = 2 and active_key_version = 2 from public.encryption_state where user_id = '12000000-0000-4000-8000-0000000000a1'));

-- ---------------------------------------------------------------- Sem sessão
set role anon;
select pg_temp.fails12('12: anon não lê material de chaves', $q$select count(*) from public.encryption_key_envelopes$q$, '42501');
select pg_temp.fails12('12: anon não executa o setup', $q$select public.aureon_keys_setup('[]'::jsonb, '{}'::jsonb)$q$, '42501');
reset role;

delete from auth.users where id in ('12000000-0000-4000-8000-0000000000a1', '12000000-0000-4000-8000-0000000000b2');
select count(*) filter (where ok) as passed, count(*) filter (where not ok) as failed from t12;
