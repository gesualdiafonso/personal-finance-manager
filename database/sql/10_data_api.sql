-- =============================================================================
-- AUREON · 10 — API de escrita dos dados financeiros (Step 16)
-- =============================================================================
-- Depende de: Step 13 (01–08) e Step 15 (database/sql/security 02–06, 08 = 0 falhas).
-- Execução:   MANUAL, no SQL Editor do Supabase. Idempotente (create or replace + grant).
--
-- Porquê: a app (Step 16) passa a guardar os dados financeiros no Supabase. Uma alteração na
-- app pode tocar em vários registos ao mesmo tempo (ex.: pagar uma conta doméstica = marcar a
-- conta como paga + criar a transação). A API REST grava um registo por pedido; esta função
-- grava a lista inteira NUMA SÓ TRANSAÇÃO: ou tudo, ou nada.
--
-- Segurança — não abre nada de novo:
--   * SECURITY INVOKER: corre com o papel e a sessão de quem chama (authenticated), por isso a
--     RLS, os GRANT por coluna, as FKs compostas e os triggers do Step 13/15 aplicam-se a cada
--     linha exatamente como num pedido REST normal;
--   * o user_id de cada linha é SEMPRE o da sessão (auth.uid()); o que o cliente enviar é
--     descartado — e a política WITH CHECK confirmaria de qualquer forma;
--   * só as 9 tabelas financeiras; nomes de tabela por lista fechada; colunas por catálogo
--     (format('%I')); valores sempre como parâmetros (sem SQL injection);
--   * search_path vazio; EXECUTE só para authenticated (anon e PUBLIC nunca);
--   * no máximo 1000 alterações por chamada.
--
-- Operações (campo "kind" de cada elemento de p_changes):
--   insert            cria a linha (falha se o id já existir);
--   insert_if_absent  cria a linha se o id ainda não existir (migração idempotente: repetir não
--                     duplica; um id que exista noutra conta NÃO é tocado — fica por verificar);
--   update            altera a linha SÓ se rev no servidor = base_rev (concorrência otimista);
--                     senão erro AU409 (conflito) e nada da chamada é gravado;
--   delete            apaga a linha (só as do próprio utilizador; a app usa sobretudo marcas
--                     de eliminação via update).
-- Formato: [{"table": "accounts", "kind": "insert", "row": {...colunas...}, "base_rev": 3}, ...]
-- Resultado: {"applied": n, "skipped": n}
--
-- Reverter: drop function if exists public.aureon_apply_changes(jsonb);
-- (a app deixa de conseguir gravar; os dados já gravados não são afetados)
-- =============================================================================

begin;

do $$
begin
  if to_regclass('public.transactions') is null or to_regprocedure('auth.uid()') is null then
    raise exception 'Execute primeiro os scripts do Step 13 (01–08) num projeto Supabase.';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and policyname like 'aureon\_%\_own') <> 58 then
    raise exception 'As políticas RLS do Step 15 não estão completas (esperadas 58). Execute database/sql/security 02–06 e confirme o 08 antes deste script.';
  end if;
end $$;

create or replace function public.aureon_apply_changes(p_changes jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_change jsonb;
  v_table text;
  v_kind text;
  v_row jsonb;
  v_id uuid;
  v_cols text;
  v_n integer;
  v_applied integer := 0;
  v_skipped integer := 0;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'AUREON: é necessária uma sessão autenticada';
  end if;
  if p_changes is null or jsonb_typeof(p_changes) <> 'array' then
    raise exception using errcode = '22023', message = 'AUREON: p_changes tem de ser uma lista';
  end if;
  if jsonb_array_length(p_changes) > 1000 then
    raise exception using errcode = '22023', message = 'AUREON: no máximo 1000 alterações por chamada';
  end if;

  for v_change in select value from jsonb_array_elements(p_changes) loop
    v_table := case v_change->>'table'
      when 'accounts' then 'accounts' when 'categories' then 'categories' when 'cards' then 'cards'
      when 'recurrences' then 'recurrences' when 'bills' then 'bills' when 'transactions' then 'transactions'
      when 'budgets' then 'budgets' when 'goals' then 'goals' when 'goal_contributions' then 'goal_contributions'
      else null end;
    if v_table is null then
      raise exception using errcode = '22023', message = 'AUREON: tabela não permitida';
    end if;
    v_kind := v_change->>'kind';
    if jsonb_typeof(v_change->'row') <> 'object' or (v_change->'row'->>'id') is null then
      raise exception using errcode = '22023', message = 'AUREON: cada alteração precisa de row.id';
    end if;
    v_id := (v_change->'row'->>'id')::uuid;
    -- O dono é sempre a sessão; colunas do servidor nunca vêm do cliente.
    v_row := (v_change->'row') - 'user_id' - 'server_updated_at' || jsonb_build_object('user_id', v_uid);

    if v_kind in ('insert', 'insert_if_absent') then
      execute format(
        'insert into public.%I select * from jsonb_populate_record(null::public.%I, $1)%s',
        v_table, v_table, case when v_kind = 'insert_if_absent' then ' on conflict (id) do nothing' else '' end)
        using v_row;
      get diagnostics v_n = row_count;
      if v_n = 1 then v_applied := v_applied + 1; else v_skipped := v_skipped + 1; end if;

    elsif v_kind = 'update' then
      if (v_change->>'base_rev') is null then
        raise exception using errcode = '22023', message = 'AUREON: update precisa de base_rev';
      end if;
      -- Colunas alteráveis: todas menos identidade, dono e datas do servidor (= GRANT do 06).
      select string_agg(quote_ident(a.attname), ', ' order by a.attnum) into v_cols
      from pg_attribute a
      where a.attrelid = ('public.' || v_table)::regclass and a.attnum > 0 and not a.attisdropped
        and a.attname not in ('id', 'user_id', 'created_at', 'server_updated_at');
      execute format(
        'update public.%I t set (%s) = (select %s from jsonb_populate_record(null::public.%I, $1)) where t.id = $2 and t.rev = $3',
        v_table, v_cols, v_cols, v_table)
        using v_row, v_id, (v_change->>'base_rev')::integer;
      get diagnostics v_n = row_count;
      if v_n <> 1 then
        raise exception using errcode = 'AU409', message = 'AUREON_CONFLICT', detail = v_table || ':' || v_id::text;
      end if;
      v_applied := v_applied + 1;

    elsif v_kind = 'delete' then
      execute format('delete from public.%I where id = $1', v_table) using v_id;
      get diagnostics v_n = row_count;
      if v_n = 1 then v_applied := v_applied + 1; else v_skipped := v_skipped + 1; end if;

    else
      raise exception using errcode = '22023', message = 'AUREON: kind desconhecido';
    end if;
  end loop;

  return jsonb_build_object('applied', v_applied, 'skipped', v_skipped);
end;
$$;

comment on function public.aureon_apply_changes(jsonb) is
  'Step 16: aplica alterações às 9 tabelas financeiras numa só transação, com a sessão de quem chama (RLS, GRANT e triggers aplicam-se). user_id = auth.uid().';

revoke all on function public.aureon_apply_changes(jsonb) from public, anon;
grant execute on function public.aureon_apply_changes(jsonb) to authenticated;

commit;

-- Verificação
select 'aureon_apply_changes' as funcao,
       case when p.prosecdef then 'DEFINER (ERRADO)' else 'INVOKER' end as seguranca,
       coalesce((select cfg from unnest(p.proconfig) cfg where cfg like 'search_path=%'), 'SEM search_path') as search_path,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated_executa,
       has_function_privilege('anon', p.oid, 'execute') as anon_executa,
       (not p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')
        and not has_function_privilege('anon', p.oid, 'execute')) as ok
from pg_proc p
where p.oid = 'public.aureon_apply_changes(jsonb)'::regprocedure;
