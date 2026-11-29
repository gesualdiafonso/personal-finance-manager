-- =============================================================================
-- AUREON · 11 — Motor de sincronização (Step 17)
-- =============================================================================
-- Depende de: Step 13 (01–08), 09, Step 15 (security 02–06; 08 = 0 erros) e 10 (Step 16).
-- Execução:   MANUAL, no SQL Editor do Supabase. Idempotente (create or replace + grant).
--
-- Porquê: desde o Step 17 a app guarda numa fila local (cifrada) as alterações que não chegaram
-- ao servidor (sem rede, servidor indisponível, sessão expirada) e envia-as mais tarde. Reenviar
-- tem de ser SEGURO: a mesma operação nunca pode ser aplicada duas vezes, uma eliminação não
-- pode ser desfeita por um dispositivo que estava offline, e cada dispositivo só deve descarregar
-- o que mudou desde a última vez.
--
-- NÃO cria tabelas, colunas, índices nem políticas: usa o que o Step 13 já preparou para isto:
--   * public.sync_operations — uma linha por operação recebida (operation_id = PRIMARY KEY):
--     é a idempotência suportada pela base. Só metadados, nunca o conteúdo do registo.
--     Índice (user_id, entity, record_key) do script 05 = consulta de "lápides" (eliminações).
--   * server_updated_at + índices (user_id, server_updated_at, id) do script 05 = cursor do
--     pull incremental.
--   * deleted_at = eliminação lógica (lápide) das linhas financeiras; propaga-se como update.
--   * public.user_devices — o dispositivo que escreveu (revoked_at = dispositivo bloqueado).
--   Políticas do Step 15 já em vigor: sync_operations SELECT/INSERT próprio; user_devices
--   SELECT/INSERT/UPDATE próprio; tabelas financeiras as 4 operações próprias.
--
-- Cria duas funções, ambas SECURITY INVOKER (correm com a sessão de quem chama: RLS, GRANT por
-- coluna, FKs compostas e triggers aplicam-se), search_path vazio, EXECUTE só para
-- authenticated:
--
--   aureon_sync_push(p_device_id text, p_operations jsonb) → jsonb
--     Aplica uma lista de operações NUMA SÓ TRANSAÇÃO (ou tudo, ou nada):
--       [{"operation_id": uuid, "entity": "transactions", "kind": "insert|update|delete",
--         "row": {...}, "base_rev": n|null, "client_created_at": timestamptz}, ...]
--     * operation_id já registado para este utilizador → ignorada ("duplicate"): reenviar
--       depois de uma resposta perdida não aplica nada duas vezes;
--     * insert de um id que este utilizador já eliminou (delete registado) → ignorado
--       ("tombstoned"): um dispositivo offline não ressuscita registos apagados;
--     * cada alteração passa por public.aureon_apply_changes (SQL 10): user_id = auth.uid(),
--       concorrência otimista (update com base_rev; conflito = erro AU409, nada é gravado);
--     * cada operação aplicada fica em sync_operations (result = 'applied');
--     * um dispositivo com revoked_at não pode escrever (42501).
--     Resultado: {"applied", "skipped", "duplicates", "tombstoned", "server_time"}.
--
--   aureon_sync_pull(p_since timestamptz, p_limit integer default 1000) → jsonb
--     Devolve só o que mudou desde p_since (server_updated_at >= p_since), por tabela, até
--     p_limit linhas por tabela, e as eliminações físicas registadas desde então. Se alguma
--     tabela tiver mais de p_limit linhas alteradas, has_more = true: a app faz então um
--     carregamento completo (paginado, como no Step 16) em vez de juntar páginas incompletas.
--     cursor = instante do servidor no início da consulta (a app volta a pedir com uma margem).
--     Também devolve as preferências, conjuntos/cotações de câmbio e o perfil (poucas linhas).
--     Resultado: {"cursor", "has_more", "tables": {...}, "deleted": [...], "preferences",
--                 "rate_sets", "rate_quotes", "profile"}. Nunca devolve user_id.
--
-- Reverter (a app volta a não conseguir sincronizar; dados e fila não são afetados):
--   drop function if exists public.aureon_sync_pull(timestamptz, integer);
--   drop function if exists public.aureon_sync_push(text, jsonb);
-- =============================================================================

begin;

do $$
begin
  if to_regprocedure('public.aureon_apply_changes(jsonb)') is null then
    raise exception 'Execute primeiro o script 10 (public.aureon_apply_changes não existe).';
  end if;
  if to_regclass('public.sync_operations') is null or to_regclass('public.user_devices') is null then
    raise exception 'Execute primeiro os scripts do Step 13 (01–08).';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and policyname like 'aureon\_%\_own') <> 58 then
    raise exception 'As políticas RLS do Step 15 não estão completas (esperadas 58). Execute database/sql/security 02–06 e confirme o 08 antes deste script.';
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- Push
-- -----------------------------------------------------------------------------
create or replace function public.aureon_sync_push(p_device_id text, p_operations jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_op jsonb;
  v_op_id uuid;
  v_entity text;
  v_table text;
  v_kind text;
  v_record_key text;
  v_revoked timestamptz;
  v_result jsonb;
  v_applied integer := 0;
  v_skipped integer := 0;
  v_duplicates integer := 0;
  v_tombstoned integer := 0;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada';
  end if;
  if p_device_id is null or char_length(p_device_id) not between 1 and 64 then
    raise exception using errcode = '22023', message = 'AUREON: device_id inválido';
  end if;
  if p_operations is null or jsonb_typeof(p_operations) <> 'array' then
    raise exception using errcode = '22023', message = 'AUREON: p_operations tem de ser uma lista';
  end if;
  if jsonb_array_length(p_operations) > 1000 then
    raise exception using errcode = '22023', message = 'AUREON: no máximo 1000 operações por chamada';
  end if;

  -- O dispositivo fica registado (ou atualizado); um dispositivo bloqueado não escreve.
  insert into public.user_devices as d (user_id, device_id) values (v_uid, p_device_id)
  on conflict (user_id, device_id) do update set last_seen_at = now()
  returning d.revoked_at into v_revoked;
  if v_revoked is not null then
    raise exception using errcode = '42501', message = 'AUREON: dispositivo bloqueado';
  end if;

  for v_op in select value from jsonb_array_elements(p_operations) loop
    if (v_op->>'operation_id') is null then
      raise exception using errcode = '22023', message = 'AUREON: cada operação precisa de operation_id';
    end if;
    v_op_id := (v_op->>'operation_id')::uuid;
    v_entity := v_op->>'entity';
    v_table := case v_entity
      when 'accounts' then 'accounts' when 'categories' then 'categories' when 'cards' then 'cards'
      when 'recurrences' then 'recurrences' when 'bills' then 'bills' when 'transactions' then 'transactions'
      when 'budgets' then 'budgets' when 'goals' then 'goals' when 'goalContributions' then 'goal_contributions'
      else null end;
    if v_table is null then
      raise exception using errcode = '22023', message = 'AUREON: entidade não permitida';
    end if;
    v_kind := v_op->>'kind';
    if v_kind not in ('insert', 'update', 'delete') then
      raise exception using errcode = '22023', message = 'AUREON: kind desconhecido';
    end if;
    v_record_key := v_op->'row'->>'id';
    if v_record_key is null then
      raise exception using errcode = '22023', message = 'AUREON: cada operação precisa de row.id';
    end if;

    -- 1. Idempotência: esta operação já foi aplicada (resposta perdida, reenvio, outro separador).
    if exists (select 1 from public.sync_operations s where s.operation_id = v_op_id and s.user_id = v_uid) then
      v_duplicates := v_duplicates + 1;
      continue;
    end if;

    -- 2. Lápide: não recriar um registo que este utilizador eliminou.
    if v_kind = 'insert' and exists (
      select 1 from public.sync_operations s
      where s.user_id = v_uid and s.entity = v_entity and s.record_key = v_record_key and s.op = 'delete' and s.result = 'applied'
    ) then
      v_tombstoned := v_tombstoned + 1;
      insert into public.sync_operations (operation_id, user_id, device_id, entity, record_key, op, base_rev, result, error_code, client_created_at)
      values (v_op_id, v_uid, p_device_id, v_entity, v_record_key, 'create', null, 'rejected', 'TOMBSTONED',
              coalesce((v_op->>'client_created_at')::timestamptz, now()));
      continue;
    end if;

    -- 3. Aplicar com as regras do SQL 10 (dono = sessão; AU409 em conflito aborta tudo).
    v_result := public.aureon_apply_changes(jsonb_build_array(jsonb_build_object(
      'table', v_table, 'kind', v_kind, 'row', v_op->'row', 'base_rev', v_op->'base_rev')));
    v_applied := v_applied + (v_result->>'applied')::integer;
    v_skipped := v_skipped + (v_result->>'skipped')::integer;

    insert into public.sync_operations (operation_id, user_id, device_id, entity, record_key, op, base_rev, result, client_created_at)
    values (v_op_id, v_uid, p_device_id, v_entity, v_record_key,
            case v_kind when 'insert' then 'create' else v_kind end,
            nullif(v_op->>'base_rev', '')::integer, 'applied',
            coalesce((v_op->>'client_created_at')::timestamptz, now()));
  end loop;

  return jsonb_build_object('applied', v_applied, 'skipped', v_skipped, 'duplicates', v_duplicates,
                            'tombstoned', v_tombstoned, 'server_time', clock_timestamp());
end;
$$;

comment on function public.aureon_sync_push(text, jsonb) is
  'Step 17: aplica operações da fila de sincronização numa só transação; idempotente por operation_id (sync_operations); não recria registos eliminados; INVOKER (RLS aplica-se).';

-- -----------------------------------------------------------------------------
-- Pull incremental
-- -----------------------------------------------------------------------------
create or replace function public.aureon_sync_pull(p_since timestamptz, p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_started timestamptz := clock_timestamp();
  v_limit integer := least(greatest(coalesce(p_limit, 1000), 1), 1000);
  v_table text;
  v_rows jsonb;
  v_count integer;
  v_tables jsonb := '{}'::jsonb;
  v_has_more boolean := false;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada';
  end if;
  if p_since is null then
    raise exception using errcode = '22023', message = 'AUREON: p_since é obrigatório (use o carregamento completo primeiro)';
  end if;

  foreach v_table in array array['accounts', 'categories', 'cards', 'recurrences', 'bills', 'transactions', 'budgets', 'goals', 'goal_contributions'] loop
    execute format(
      'select coalesce(jsonb_agg((to_jsonb(t) - ''user_id'') order by t.server_updated_at, t.id), ''[]''::jsonb), count(*)
         from (select * from public.%I r where r.user_id = $1 and r.server_updated_at >= $2
               order by r.server_updated_at, r.id limit $3) t', v_table)
      into v_rows, v_count
      using v_uid, p_since, v_limit;
    v_tables := v_tables || jsonb_build_object(v_table, v_rows);
    if v_count = v_limit then
      -- Mudou mais do que p_limit linhas desta tabela: a resposta está incompleta e a app faz
      -- um carregamento completo (paginado) em vez de continuar incrementalmente.
      v_has_more := true;
    end if;
  end loop;

  return jsonb_build_object(
    'cursor', v_started,
    'has_more', v_has_more,
    'tables', v_tables,
    'deleted', (select coalesce(jsonb_agg(jsonb_build_object('entity', s.entity, 'id', s.record_key)), '[]'::jsonb)
                  from public.sync_operations s
                 where s.user_id = v_uid and s.op = 'delete' and s.result = 'applied' and s.received_at >= p_since),
    'preferences', (select to_jsonb(p) - 'user_id' from public.user_preferences p where p.user_id = v_uid),
    'rate_sets', (select coalesce(jsonb_agg(to_jsonb(r) - 'user_id'), '[]'::jsonb) from public.exchange_rate_sets r where r.user_id = v_uid),
    'rate_quotes', (select coalesce(jsonb_agg(to_jsonb(q) - 'user_id'), '[]'::jsonb) from public.exchange_rate_quotes q where q.user_id = v_uid),
    'profile', (select jsonb_build_object('id', p.id, 'username', p.username, 'full_name', p.full_name, 'phone', p.phone,
                                          'country', p.country, 'region', p.region, 'created_at', p.created_at, 'updated_at', p.updated_at)
                  from public.profiles p where p.id = v_uid)
  );
end;
$$;

comment on function public.aureon_sync_pull(timestamptz, integer) is
  'Step 17: devolve as linhas do próprio utilizador alteradas desde p_since (cursor server_updated_at), paginadas, mais eliminações e preferências; INVOKER (RLS aplica-se).';

revoke all on function public.aureon_sync_push(text, jsonb) from public, anon;
revoke all on function public.aureon_sync_pull(timestamptz, integer) from public, anon;
grant execute on function public.aureon_sync_push(text, jsonb) to authenticated;
grant execute on function public.aureon_sync_pull(timestamptz, integer) to authenticated;

commit;

-- Verificação
select p.proname as funcao,
       case when p.prosecdef then 'DEFINER (ERRADO)' else 'INVOKER' end as seguranca,
       coalesce((select cfg from unnest(p.proconfig) cfg where cfg like 'search_path=%'), 'SEM search_path') as search_path,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated_executa,
       has_function_privilege('anon', p.oid, 'execute') as anon_executa,
       (not p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')
        and not has_function_privilege('anon', p.oid, 'execute')) as ok
from pg_proc p
where p.oid in ('public.aureon_sync_push(text, jsonb)'::regprocedure, 'public.aureon_sync_pull(timestamptz, integer)'::regprocedure)
order by 1;
