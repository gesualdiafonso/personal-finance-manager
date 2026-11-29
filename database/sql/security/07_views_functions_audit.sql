-- =============================================================================
-- AUREON · security/07 — Auditoria de views, funções e triggers (SÓ LEITURA)
-- =============================================================================
-- Depende de: security/06. Não altera nada. Pode repetir.
--
-- Procura caminhos que possam contornar a RLS:
--   * views — executam com os privilégios do DONO (postgres, que ignora a RLS) a menos que
--     tenham security_invoker = true (PostgreSQL ≥ 15). O AUREON não tem views; qualquer view
--     nova em public tem de ter security_invoker = true ou é sinalizada como ALERTA;
--   * funções SECURITY DEFINER — correm como o dono; têm de ter search_path fixo e não podem
--     ser executáveis por clientes (senão ficam expostas via RPC do PostgREST);
--   * funções executáveis por anon/authenticated — o PostgREST expõe-nas em /rest/v1/rpc;
--   * triggers — quais correm com privilégios do dono (DEFINER) e o que fazem;
--   * tabelas em public sem RLS (de qualquer origem).
-- Resultado: uma tabela com estado OK / INFO / ALERTA por objeto. ALERTA = rever.
-- =============================================================================

with
findings(ordem, categoria, objeto, estado, detalhe) as (
  -- Views e materialized views
  select 10, 'view', c.relname,
         case when c.relkind = 'm' then 'ALERTA'
              when coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'] then 'OK'
              else 'ALERTA' end,
         case when c.relkind = 'm' then 'materialized view: não suporta RLS nem security_invoker; não expor a clientes'
              when coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'] then 'security_invoker = true (respeita a RLS de quem consulta)'
              else 'sem security_invoker: corre como o dono e ignora a RLS — aplicar ALTER VIEW … SET (security_invoker = true)' end
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')
  union all
  select 11, 'view', 'views em public', 'INFO', count(*)::text || ' (o AUREON não define nenhuma)'
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')
  union all
  -- Funções SECURITY DEFINER
  select 20, 'função DEFINER', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         case when exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%')
                   and not has_function_privilege('anon', p.oid, 'execute')
                   and not has_function_privilege('authenticated', p.oid, 'execute') then 'OK' else 'ALERTA' end,
         'dono ' || pg_get_userbyid(p.proowner)
           || '; ' || coalesce((select cfg from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%'), 'SEM search_path')
           || '; anon ' || case when has_function_privilege('anon', p.oid, 'execute') then 'EXECUTA' else 'não' end
           || '; authenticated ' || case when has_function_privilege('authenticated', p.oid, 'execute') then 'EXECUTA' else 'não' end
           || case p.proname
                when 'audit_row_change' then '; trigger: escreve só metadados em audit_logs (o cliente não pode escrever lá)'
                when 'initialize_user' then '; chamada só pelo trigger de registo: cria perfil, preferências e taxas vazias do novo utilizador'
                when 'handle_new_user' then '; trigger em auth.users: chama initialize_user(new.id, metadados)'
                else '; NÃO prevista pelo AUREON — rever' end
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
  union all
  -- Funções executáveis por clientes (expostas via RPC)
  select 30, 'função exposta', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         case when has_function_privilege('anon', p.oid, 'execute') then 'ALERTA'
              when p.proname in ('currency_minor_digits', 'conversion_amount', 'has_no_card_number', 'budget_period_is_valid', 'array_is_distinct') then 'OK'
              when p.proname like 'aureon\_%' and not p.prosecdef then 'OK'
              else 'ALERTA' end,
         case when has_function_privilege('anon', p.oid, 'execute') then 'executável por anon (sem sessão) via /rest/v1/rpc'
              else 'executável por authenticated: ' ||
                   case when p.proname in ('currency_minor_digits', 'conversion_amount', 'has_no_card_number', 'budget_period_is_valid', 'array_is_distinct')
                        then 'pura (sem acesso a dados), necessária às CHECK'
                        when p.proname = 'aureon_apply_changes' and not p.prosecdef
                        then 'API de escrita do Step 16 (SQL 10): INVOKER — RLS, GRANT e triggers aplicam-se a cada linha'
                        when p.proname in ('aureon_sync_push', 'aureon_sync_pull') and not p.prosecdef
                        then 'sincronização do Step 17 (SQL 11): INVOKER — RLS, GRANT e triggers aplicam-se a cada linha'
                        when p.proname like 'aureon\_%' and not p.prosecdef
                        then 'API AUREON (Step 18, SQL 12: cifragem/chaves): INVOKER — RLS aplica-se'
                        else 'NÃO prevista — rever' end end
  from pg_proc p
  where p.pronamespace = 'public'::regnamespace
    and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
  union all
  -- Triggers nas tabelas do AUREON e em auth.users
  select 40, 'trigger', c.relname || '.' || t.tgname,
         case when p.prosecdef and p.proname not in ('audit_row_change', 'handle_new_user') then 'ALERTA' else 'OK' end,
         p.proname || case when p.prosecdef then ' (DEFINER)' else ' (INVOKER: corre com o utilizador e vê só as suas linhas)' end
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_proc p on p.oid = t.tgfoid
  where not t.tgisinternal
    and (c.relnamespace = 'public'::regnamespace or (c.relnamespace = 'auth'::regnamespace and t.tgname = 'on_auth_user_created_aureon'))
  union all
  -- Tabelas em public sem RLS
  select 50, 'tabela sem RLS', c.relname,
         case when has_any_column_privilege('anon', c.oid, 'select') or has_any_column_privilege('authenticated', c.oid, 'select') then 'ALERTA' else 'INFO' end,
         case when has_any_column_privilege('anon', c.oid, 'select') or has_any_column_privilege('authenticated', c.oid, 'select')
              then 'legível pela chave publicável sem qualquer filtro por utilizador'
              else 'sem RLS mas sem privilégios para clientes' end
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity
  union all
  select 51, 'tabela sem RLS', 'tabelas em public sem RLS', 'INFO', count(*)::text
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity
  union all
  -- FORCE ROW LEVEL SECURITY (não usado; explicação)
  select 60, 'configuração', 'FORCE ROW LEVEL SECURITY', 'INFO',
         count(*) filter (where c.relforcerowsecurity)::text || ' tabelas com FORCE. Não é usado: o dono (postgres) tem de continuar a escrever pela auditoria e pelo registo de utilizadores (SECURITY DEFINER), e nenhum cliente é dono.'
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
)
select ordem, categoria, objeto, estado, detalhe from findings order by ordem, objeto;
