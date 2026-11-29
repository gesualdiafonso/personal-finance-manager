-- =============================================================================
-- AUREON · 12 — Cifragem ao nível da aplicação (Step 18)
-- =============================================================================
-- Depende de: Step 13 (01–08), 09, Step 15 (security 02–06; 08 = 0 erros), 10 e 11.
-- Execução:   MANUAL, no SQL Editor do Supabase. Idempotente (pode repetir).
--
-- Porquê: desde o Step 18 a app cifra no navegador os campos de texto sensíveis (nomes,
-- descrições, notas, instituição; nome, telefone e região do perfil) ANTES de os enviar.
-- A base guarda o envelope versionado — enc:v1:A256GCM:k<versão>:<iv>:<cifra+tag> — e
-- nunca as chaves em claro. Ver docs/security/encryption.md.
--
-- O que faz:
--   A. public.aureon_is_sealed(text): reconhece um envelope v1 (pura, como has_no_card_number).
--   B. Material de chaves (só EMBRULHADO; as chaves em claro nunca chegam aqui):
--        encryption_state         versão da chave raiz e da chave de dados ativa, estado da rotação;
--        encryption_key_envelopes chave raiz embrulhada pela frase de cifrado (PBKDF2) e pelo código
--                                 de recuperação (HKDF); uma ativa por tipo;
--        encryption_data_keys     chaves de dados (DEK) embrulhadas pela chave raiz, por versão.
--      RLS ativa, políticas aureon_<tabela>_<op>_owner (só as linhas do próprio utilizador).
--   C. Funções de gestão de chaves, SECURITY INVOKER (RLS aplica-se), atómicas:
--        aureon_keys_setup, aureon_keys_replace_envelope, aureon_keys_add_data_key,
--        aureon_keys_rotate_root, aureon_keys_purge.
--      O setup recusa-se se o utilizador já tiver chaves: nada (nem uma reposição da palavra-passe
--      de login) substitui chaves existentes em silêncio.
--   D. Colunas cifradas: as CHECK de texto passam a aceitar o envelope OU o texto antigo (dados
--      de antes do Step 18), e uma CHECK nova "…_sealed" NOT VALID exige o envelope em todas as
--      escritas novas — as linhas antigas ficam válidas até a app as migrar. Depois da migração,
--      13_encryption_validate.sql confirma que já não há texto em claro e valida as restrições.
--      Os valores, moedas, datas, tipos, estados e chaves estrangeiras continuam em claro
--      (necessários às regras e aos triggers do Step 13).
--
-- Reverter (as linhas já cifradas continuam cifradas — a app precisa das chaves para as ler):
--   ver o bloco "ROLLBACK" no fim deste ficheiro.
-- =============================================================================

begin;

do $$
begin
  if to_regprocedure('public.aureon_sync_push(text, jsonb)') is null then
    raise exception 'Execute primeiro o script 11 (public.aureon_sync_push não existe).';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and policyname like 'aureon\_%\_own') <> 58 then
    raise exception 'As políticas RLS do Step 15 não estão completas (esperadas 58).';
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- A. Reconhecer um envelope
-- -----------------------------------------------------------------------------
create or replace function public.aureon_is_sealed(p_value text)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select p_value is not null
     and pg_catalog.char_length(p_value) <= 8100
     and p_value operator(pg_catalog.~) '^enc:v1:A256GCM:k[1-9][0-9]{0,5}:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22,}$';
$$;
comment on function public.aureon_is_sealed(text) is 'Step 18: true para um envelope AUREON v1 (AES-256-GCM). Pura; usada nas CHECK.';
revoke all on function public.aureon_is_sealed(text) from public, anon;
grant execute on function public.aureon_is_sealed(text) to authenticated;

-- -----------------------------------------------------------------------------
-- B. Material de chaves (embrulhado)
-- -----------------------------------------------------------------------------
create table if not exists public.encryption_state (
  user_id            uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  root_version       integer not null constraint encryption_state_root_version_check check (root_version >= 1),
  active_key_version integer not null constraint encryption_state_active_key_check check (active_key_version >= 1),
  rotation_state     text not null default 'idle' constraint encryption_state_rotation_check check (rotation_state in ('idle', 'purge-pending')),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
comment on table public.encryption_state is 'Step 18: versão da chave raiz e da chave de dados ativa de cada utilizador. Nunca chaves.';

create table if not exists public.encryption_key_envelopes (
  user_id        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id             uuid not null,
  kind           text not null constraint encryption_key_envelopes_kind_check check (kind in ('passphrase', 'recovery')),
  root_version   integer not null constraint encryption_key_envelopes_root_check check (root_version >= 1),
  kdf            text not null constraint encryption_key_envelopes_kdf_check check (
                   (kdf = 'PBKDF2-SHA256' and kind = 'passphrase' and iterations >= 600000)
                   or (kdf = 'HKDF-SHA256' and kind = 'recovery' and iterations = 0)),
  iterations     integer not null constraint encryption_key_envelopes_iterations_check check (iterations between 0 and 10000000),
  salt           text not null constraint encryption_key_envelopes_salt_check check (salt ~ '^[A-Za-z0-9_-]{22}$'),
  iv             text not null constraint encryption_key_envelopes_iv_check check (iv ~ '^[A-Za-z0-9_-]{16}$'),
  wrapped_key    text not null constraint encryption_key_envelopes_wrapped_check check (wrapped_key ~ '^[A-Za-z0-9_-]{64}$'),
  algorithm      text not null default 'A256GCM' constraint encryption_key_envelopes_algorithm_check check (algorithm = 'A256GCM'),
  format_version smallint not null default 1 constraint encryption_key_envelopes_format_check check (format_version = 1),
  status         text not null default 'active' constraint encryption_key_envelopes_status_check check (status in ('active', 'retired')),
  created_at     timestamptz not null default now(),
  retired_at     timestamptz,
  primary key (user_id, id)
);
comment on table public.encryption_key_envelopes is
  'Step 18: chave raiz do utilizador EMBRULHADA (AES-256-GCM) pela frase de cifrado (PBKDF2-SHA-256, 600 000) ou pelo código de recuperação (HKDF-SHA-256). Sem a frase ou o código não abre.';
create unique index if not exists encryption_key_envelopes_one_active on public.encryption_key_envelopes (user_id, kind) where status = 'active';

create table if not exists public.encryption_data_keys (
  user_id        uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key_version    integer not null constraint encryption_data_keys_version_check check (key_version >= 1),
  root_version   integer not null constraint encryption_data_keys_root_check check (root_version >= 1),
  iv             text not null constraint encryption_data_keys_iv_check check (iv ~ '^[A-Za-z0-9_-]{16}$'),
  wrapped_key    text not null constraint encryption_data_keys_wrapped_check check (wrapped_key ~ '^[A-Za-z0-9_-]{64}$'),
  algorithm      text not null default 'A256GCM' constraint encryption_data_keys_algorithm_check check (algorithm = 'A256GCM'),
  format_version smallint not null default 1 constraint encryption_data_keys_format_check check (format_version = 1),
  status         text not null default 'active' constraint encryption_data_keys_status_check check (status in ('active', 'retired', 'superseded')),
  created_at     timestamptz not null default now(),
  primary key (user_id, key_version, root_version)
);
comment on table public.encryption_data_keys is
  'Step 18: chaves de dados (AES-256) por versão, EMBRULHADAS pela chave raiz (HKDF → AES-256-GCM). retired = versão antiga ainda usada para ler; superseded = embrulho de uma raiz anterior (apagado depois da verificação).';
create unique index if not exists encryption_data_keys_one_active on public.encryption_data_keys (user_id) where status = 'active';

alter table public.encryption_state enable row level security;
alter table public.encryption_key_envelopes enable row level security;
alter table public.encryption_data_keys enable row level security;

drop policy if exists aureon_encryption_state_select_owner on public.encryption_state;
create policy aureon_encryption_state_select_owner on public.encryption_state for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_state_insert_owner on public.encryption_state;
create policy aureon_encryption_state_insert_owner on public.encryption_state for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_state_update_owner on public.encryption_state;
create policy aureon_encryption_state_update_owner on public.encryption_state for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists aureon_encryption_key_envelopes_select_owner on public.encryption_key_envelopes;
create policy aureon_encryption_key_envelopes_select_owner on public.encryption_key_envelopes for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_key_envelopes_insert_owner on public.encryption_key_envelopes;
create policy aureon_encryption_key_envelopes_insert_owner on public.encryption_key_envelopes for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_key_envelopes_update_owner on public.encryption_key_envelopes;
create policy aureon_encryption_key_envelopes_update_owner on public.encryption_key_envelopes for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_key_envelopes_delete_owner on public.encryption_key_envelopes;
create policy aureon_encryption_key_envelopes_delete_owner on public.encryption_key_envelopes for delete to authenticated using ((select auth.uid()) = user_id);

drop policy if exists aureon_encryption_data_keys_select_owner on public.encryption_data_keys;
create policy aureon_encryption_data_keys_select_owner on public.encryption_data_keys for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_data_keys_insert_owner on public.encryption_data_keys;
create policy aureon_encryption_data_keys_insert_owner on public.encryption_data_keys for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_data_keys_update_owner on public.encryption_data_keys;
create policy aureon_encryption_data_keys_update_owner on public.encryption_data_keys for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists aureon_encryption_data_keys_delete_owner on public.encryption_data_keys;
create policy aureon_encryption_data_keys_delete_owner on public.encryption_data_keys for delete to authenticated using ((select auth.uid()) = user_id);

-- Privilégios mínimos: anon nada; authenticated só o necessário (colunas de estado).
revoke all on public.encryption_state, public.encryption_key_envelopes, public.encryption_data_keys from public, anon, authenticated;
grant select, insert on public.encryption_state to authenticated;
grant update (root_version, active_key_version, rotation_state, updated_at) on public.encryption_state to authenticated;
grant select, insert, delete on public.encryption_key_envelopes to authenticated;
grant update (status, retired_at) on public.encryption_key_envelopes to authenticated;
grant select, insert, delete on public.encryption_data_keys to authenticated;
grant update (status) on public.encryption_data_keys to authenticated;

-- -----------------------------------------------------------------------------
-- C. Gestão de chaves (atómica, INVOKER)
-- -----------------------------------------------------------------------------
-- Insere um envelope de chave raiz a partir do JSON da app (campos camelCase).
create or replace function public.aureon_keys_insert_envelope(p_uid uuid, p_e jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.encryption_key_envelopes (user_id, id, kind, root_version, kdf, iterations, salt, iv, wrapped_key, algorithm, format_version, status)
  values (p_uid, (p_e->>'id')::uuid, p_e->>'kind', (p_e->>'rootVersion')::integer, p_e->>'kdf', (p_e->>'iterations')::integer,
          p_e->>'salt', p_e->>'iv', p_e->>'wrappedKey', coalesce(p_e->>'algorithm', 'A256GCM'), coalesce((p_e->>'formatVersion')::smallint, 1), 'active');
end $$;

create or replace function public.aureon_keys_insert_data_key(p_uid uuid, p_k jsonb, p_status text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.encryption_data_keys (user_id, key_version, root_version, iv, wrapped_key, algorithm, format_version, status)
  values (p_uid, (p_k->>'keyVersion')::integer, (p_k->>'rootVersion')::integer, p_k->>'iv', p_k->>'wrappedKey',
          coalesce(p_k->>'algorithm', 'A256GCM'), coalesce((p_k->>'formatVersion')::smallint, 1), p_status);
end $$;

-- Primeira configuração: chave raiz v1 (dois envelopes) + chave de dados v1. Recusa se já existir.
create or replace function public.aureon_keys_setup(p_envelopes jsonb, p_data_key jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_e jsonb;
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada'; end if;
  if exists (select 1 from public.encryption_state s where s.user_id = v_uid) then
    raise exception using errcode = '23505', message = 'AUREON: as chaves de cifragem já existem (use desbloquear ou recuperar)';
  end if;
  if jsonb_typeof(p_envelopes) <> 'array' or jsonb_array_length(p_envelopes) <> 2
     or (select count(distinct e->>'kind') from jsonb_array_elements(p_envelopes) e) <> 2 then
    raise exception using errcode = '22023', message = 'AUREON: são precisos um envelope de frase e um de recuperação';
  end if;
  for v_e in select value from jsonb_array_elements(p_envelopes) loop
    if (v_e->>'rootVersion')::integer <> 1 then raise exception using errcode = '22023', message = 'AUREON: versão raiz inicial = 1'; end if;
    perform public.aureon_keys_insert_envelope(v_uid, v_e);
  end loop;
  if (p_data_key->>'keyVersion')::integer <> 1 or (p_data_key->>'rootVersion')::integer <> 1 then
    raise exception using errcode = '22023', message = 'AUREON: chave de dados inicial = v1/raiz 1';
  end if;
  perform public.aureon_keys_insert_data_key(v_uid, p_data_key, 'active');
  insert into public.encryption_state (user_id, root_version, active_key_version) values (v_uid, 1, 1);
  return jsonb_build_object('root_version', 1, 'active_key_version', 1);
end $$;

-- Troca o envelope de um tipo (nova frase de cifrado / novo código de recuperação), mesma raiz.
-- O anterior fica 'retired' até aureon_keys_purge (depois de a app verificar o novo).
create or replace function public.aureon_keys_replace_envelope(p_envelope jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_root integer;
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada'; end if;
  select s.root_version into v_root from public.encryption_state s where s.user_id = v_uid for update;
  if v_root is null then raise exception using errcode = 'P0002', message = 'AUREON: sem chaves configuradas'; end if;
  if (p_envelope->>'rootVersion')::integer <> v_root then raise exception using errcode = 'AU409', message = 'AUREON_CONFLICT'; end if;
  update public.encryption_key_envelopes e set status = 'retired', retired_at = now()
   where e.user_id = v_uid and e.kind = p_envelope->>'kind' and e.status = 'active';
  perform public.aureon_keys_insert_envelope(v_uid, p_envelope);
  update public.encryption_state s set rotation_state = 'purge-pending', updated_at = now() where s.user_id = v_uid;
  return jsonb_build_object('root_version', v_root);
end $$;

-- Nova chave de dados (rotação da DEK): a anterior fica 'retired' (continua a ler o histórico).
create or replace function public.aureon_keys_add_data_key(p_expected_active integer, p_data_key jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_state record;
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada'; end if;
  select * into v_state from public.encryption_state s where s.user_id = v_uid for update;
  if not found then raise exception using errcode = 'P0002', message = 'AUREON: sem chaves configuradas'; end if;
  if v_state.active_key_version <> p_expected_active
     or (p_data_key->>'keyVersion')::integer <> p_expected_active + 1
     or (p_data_key->>'rootVersion')::integer <> v_state.root_version then
    raise exception using errcode = 'AU409', message = 'AUREON_CONFLICT';
  end if;
  update public.encryption_data_keys k set status = 'retired'
   where k.user_id = v_uid and k.status = 'active';
  perform public.aureon_keys_insert_data_key(v_uid, p_data_key, 'active');
  update public.encryption_state s set active_key_version = p_expected_active + 1, updated_at = now() where s.user_id = v_uid;
  return jsonb_build_object('root_version', v_state.root_version, 'active_key_version', p_expected_active + 1);
end $$;

-- Nova chave raiz: novos envelopes (frase + recuperação) e TODAS as chaves de dados reembrulhadas.
-- Os embrulhos antigos ficam ('retired'/'superseded') até aureon_keys_purge.
create or replace function public.aureon_keys_rotate_root(p_expected_root integer, p_envelopes jsonb, p_data_keys jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_state record;
  v_new integer;
  v_e jsonb;
  v_k jsonb;
  v_versions integer[];
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada'; end if;
  select * into v_state from public.encryption_state s where s.user_id = v_uid for update;
  if not found then raise exception using errcode = 'P0002', message = 'AUREON: sem chaves configuradas'; end if;
  if v_state.root_version <> p_expected_root then raise exception using errcode = 'AU409', message = 'AUREON_CONFLICT'; end if;
  v_new := p_expected_root + 1;
  if jsonb_array_length(p_envelopes) <> 2 or (select count(distinct e->>'kind') from jsonb_array_elements(p_envelopes) e) <> 2 then
    raise exception using errcode = '22023', message = 'AUREON: são precisos um envelope de frase e um de recuperação';
  end if;
  select coalesce(array_agg(k.key_version order by k.key_version), '{}') into v_versions
    from public.encryption_data_keys k where k.user_id = v_uid and k.root_version = p_expected_root;
  if (select coalesce(array_agg((k->>'keyVersion')::integer order by (k->>'keyVersion')::integer), '{}') from jsonb_array_elements(p_data_keys) k) <> v_versions then
    raise exception using errcode = '22023', message = 'AUREON: todas as chaves de dados têm de ser reembrulhadas';
  end if;
  update public.encryption_key_envelopes e set status = 'retired', retired_at = now() where e.user_id = v_uid and e.status = 'active';
  update public.encryption_data_keys k set status = 'superseded' where k.user_id = v_uid and k.root_version = p_expected_root;
  for v_e in select value from jsonb_array_elements(p_envelopes) loop
    if (v_e->>'rootVersion')::integer <> v_new then raise exception using errcode = '22023', message = 'AUREON: versão raiz inesperada'; end if;
    perform public.aureon_keys_insert_envelope(v_uid, v_e);
  end loop;
  for v_k in select value from jsonb_array_elements(p_data_keys) loop
    if (v_k->>'rootVersion')::integer <> v_new then raise exception using errcode = '22023', message = 'AUREON: versão raiz inesperada'; end if;
    perform public.aureon_keys_insert_data_key(v_uid, v_k,
      case when (v_k->>'keyVersion')::integer = v_state.active_key_version then 'active' else 'retired' end);
  end loop;
  update public.encryption_state s set root_version = v_new, rotation_state = 'purge-pending', updated_at = now() where s.user_id = v_uid;
  return jsonb_build_object('root_version', v_new, 'active_key_version', v_state.active_key_version);
end $$;

-- Depois de a app verificar o material novo: apaga os envelopes retirados e os embrulhos antigos.
create or replace function public.aureon_keys_purge(p_root integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_root integer;
  v_e integer;
  v_k integer;
begin
  if v_uid is null then raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada'; end if;
  select s.root_version into v_root from public.encryption_state s where s.user_id = v_uid for update;
  if v_root is null or v_root <> p_root then raise exception using errcode = 'AU409', message = 'AUREON_CONFLICT'; end if;
  delete from public.encryption_key_envelopes e where e.user_id = v_uid and e.status = 'retired';
  get diagnostics v_e = row_count;
  delete from public.encryption_data_keys k where k.user_id = v_uid and k.status = 'superseded' and k.root_version < v_root;
  get diagnostics v_k = row_count;
  update public.encryption_state s set rotation_state = 'idle', updated_at = now() where s.user_id = v_uid;
  return jsonb_build_object('envelopes', v_e, 'data_keys', v_k);
end $$;

-- Auxiliares (INVOKER: a política WITH CHECK recusa qualquer p_uid que não seja o da sessão).
revoke all on function public.aureon_keys_insert_envelope(uuid, jsonb) from public, anon;
revoke all on function public.aureon_keys_insert_data_key(uuid, jsonb, text) from public, anon;
grant execute on function public.aureon_keys_insert_envelope(uuid, jsonb) to authenticated;
grant execute on function public.aureon_keys_insert_data_key(uuid, jsonb, text) to authenticated;
revoke all on function public.aureon_keys_setup(jsonb, jsonb) from public, anon;
revoke all on function public.aureon_keys_replace_envelope(jsonb) from public, anon;
revoke all on function public.aureon_keys_add_data_key(integer, jsonb) from public, anon;
revoke all on function public.aureon_keys_rotate_root(integer, jsonb, jsonb) from public, anon;
revoke all on function public.aureon_keys_purge(integer) from public, anon;
grant execute on function public.aureon_keys_setup(jsonb, jsonb) to authenticated;
grant execute on function public.aureon_keys_replace_envelope(jsonb) to authenticated;
grant execute on function public.aureon_keys_add_data_key(integer, jsonb) to authenticated;
grant execute on function public.aureon_keys_rotate_root(integer, jsonb, jsonb) to authenticated;
grant execute on function public.aureon_keys_purge(integer) to authenticated;

-- -----------------------------------------------------------------------------
-- D. Colunas cifradas
-- -----------------------------------------------------------------------------
-- Cada CHECK de texto passa a aceitar: o envelope, ou (só para linhas antigas) o texto com as
-- regras de sempre. A CHECK "_sealed" (NOT VALID) exige o envelope em todas as escritas novas.
do $$
declare
  r record;
begin
  for r in select * from (values
    -- tabela, coluna, CHECK antiga, expressão antiga (texto), obrigatória?
    ('accounts', 'name', 'accounts_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 80 and public.has_no_card_number(name)', true),
    ('accounts', 'institution', 'accounts_institution_check', 'char_length(institution) <= 80 and public.has_no_card_number(institution)', false),
    ('categories', 'name', 'categories_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 60 and public.has_no_card_number(name)', true),
    ('cards', 'name', 'cards_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 60 and public.has_no_card_number(name)', true),
    ('recurrences', 'description', 'recurrences_description_check', 'char_length(btrim(description)) > 0 and char_length(description) <= 120 and public.has_no_card_number(description)', true),
    ('recurrences', 'notes', 'recurrences_notes_check', 'char_length(notes) <= 500 and public.has_no_card_number(notes)', false),
    ('bills', 'name', 'bills_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 80 and public.has_no_card_number(name)', true),
    ('bills', 'description', 'bills_description_check', 'char_length(description) <= 200 and public.has_no_card_number(description)', false),
    ('bills', 'notes', 'bills_notes_check', 'char_length(notes) <= 500 and public.has_no_card_number(notes)', false),
    ('transactions', 'description', 'transactions_description_check', 'char_length(btrim(description)) > 0 and char_length(description) <= 140 and public.has_no_card_number(description)', true),
    ('transactions', 'notes', 'transactions_notes_check', 'char_length(notes) <= 500 and public.has_no_card_number(notes)', false),
    ('budgets', 'name', 'budgets_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 80 and public.has_no_card_number(name)', true),
    ('budgets', 'description', 'budgets_description_check', 'char_length(description) <= 200 and public.has_no_card_number(description)', false),
    ('goals', 'name', 'goals_name_check', 'char_length(btrim(name)) > 0 and char_length(name) <= 80 and public.has_no_card_number(name)', true),
    ('goals', 'description', 'goals_description_check', 'char_length(description) <= 200 and public.has_no_card_number(description)', false),
    ('goal_contributions', 'description', 'goal_contributions_description_check', 'char_length(description) <= 200 and public.has_no_card_number(description)', false)
  ) as t(tbl, col, old_check, legacy_expr, required) loop
    execute format('alter table public.%I drop constraint if exists %I', r.tbl, r.old_check);
    execute format('alter table public.%I add constraint %I check (%s public.aureon_is_sealed(%I) or (%s))',
      r.tbl, r.old_check, case when r.required then '' else format('%I is null or', r.col) end, r.col, r.legacy_expr);
    if not exists (select 1 from pg_constraint c where c.conrelid = ('public.' || r.tbl)::regclass and c.conname = r.tbl || '_' || r.col || '_sealed') then
      execute format('alter table public.%I add constraint %I check (%s public.aureon_is_sealed(%I)) not valid',
        r.tbl, r.tbl || '_' || r.col || '_sealed', case when r.required then '' else format('%I is null or', r.col) end, r.col);
    end if;
  end loop;
end $$;

-- Perfil: nome, telefone e região aceitam o envelope (vazio continua permitido). Sem CHECK
-- "_sealed": o registo de um utilizador novo (script 06) ainda escreve o nome em claro; a app
-- cifra-o na primeira configuração das chaves.
alter table public.profiles drop constraint if exists profiles_full_name_length;
alter table public.profiles add constraint profiles_full_name_length check (public.aureon_is_sealed(full_name) or char_length(full_name) <= 80);
alter table public.profiles drop constraint if exists profiles_phone_format;
alter table public.profiles add constraint profiles_phone_format check (phone = '' or public.aureon_is_sealed(phone) or phone ~ '^\+?[0-9 ()-]{6,24}$');
alter table public.profiles drop constraint if exists profiles_region_length;
alter table public.profiles add constraint profiles_region_length check (public.aureon_is_sealed(region) or char_length(region) <= 60);

commit;

-- Verificação
select 'aureon_is_sealed' as objeto, public.aureon_is_sealed('enc:v1:A256GCM:k1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA') and not public.aureon_is_sealed('texto') as ok
union all
select 'tabelas de chaves com RLS', (select count(*) = 3 from pg_class c where c.relnamespace = 'public'::regnamespace
        and c.relname in ('encryption_state', 'encryption_key_envelopes', 'encryption_data_keys') and c.relrowsecurity)
union all
select 'políticas _owner', (select count(*) = 11 from pg_policies where schemaname = 'public' and policyname like 'aureon\_encryption\_%\_owner')
union all
select 'funções de chaves INVOKER, só authenticated', (select bool_and(not p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute') and not has_function_privilege('anon', p.oid, 'execute'))
        from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('aureon_keys_setup', 'aureon_keys_replace_envelope', 'aureon_keys_add_data_key', 'aureon_keys_rotate_root', 'aureon_keys_purge'))
union all
select 'restrições _sealed (16)', (select count(*) = 16 from pg_constraint where conname like '%\_sealed' and connamespace = 'public'::regnamespace);

-- =============================================================================
-- ROLLBACK (manual; só se nenhuma linha estiver cifrada, senão a app deixa de as ler):
--   begin;
--   -- D: repor as CHECK do Step 13 (03/02) e remover as "_sealed":
--   --   alter table public.<t> drop constraint <t>_<col>_sealed;  (16)
--   --   alter table public.<t> drop constraint <check>; alter table public.<t> add constraint <check> check (<expressão original>);
--   drop function if exists public.aureon_keys_purge(integer), public.aureon_keys_rotate_root(integer, jsonb, jsonb),
--     public.aureon_keys_add_data_key(integer, jsonb), public.aureon_keys_replace_envelope(jsonb), public.aureon_keys_setup(jsonb, jsonb),
--     public.aureon_keys_insert_data_key(uuid, jsonb, text), public.aureon_keys_insert_envelope(uuid, jsonb);
--   drop table if exists public.encryption_data_keys, public.encryption_key_envelopes, public.encryption_state;  -- PERDE AS CHAVES
--   drop function if exists public.aureon_is_sealed(text);   (depois de repor as CHECK)
--   commit;
-- Apagar as tabelas de chaves torna os dados cifrados ILEGÍVEIS para sempre (a não ser num
-- dispositivo que ainda as tenha guardadas). Não o faça com dados reais.
-- =============================================================================
