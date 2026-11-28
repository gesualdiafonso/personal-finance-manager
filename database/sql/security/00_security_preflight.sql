-- =============================================================================
-- AUREON · security/00 — Verificações prévias do Step 15 (SÓ LEITURA)
-- =============================================================================
-- O que faz:  confirma que o projeto está pronto para os scripts de segurança 01–08.
--             Não cria, altera nem apaga nada. Pode repetir.
-- Onde:       Supabase Dashboard → SQL Editor → New query → colar → Run.
-- Resultado:  uma tabela. Só continue com todas as linhas 'OK' (ou 'INFO'/'AVISO' lidas).
-- =============================================================================

with expected_tables(name) as (
  values ('profiles'), ('user_preferences'), ('user_devices'), ('exchange_rate_sets'), ('exchange_rate_quotes'),
         ('accounts'), ('categories'), ('cards'), ('recurrences'), ('bills'), ('transactions'),
         ('budgets'), ('goals'), ('goal_contributions'),
         ('sync_operations'), ('audit_logs'), ('backup_metadata')
),
known_policies(name) as (
  -- As únicas políticas aceites: as do Step 15 (aureon_<tabela>_<operação>_own), que incluem as
  -- duas do 09 do Step 14 (aureon_profiles_select_own e aureon_profiles_update_own).
  select 'aureon\_%\_own'
),
checks(ordem, verificacao, estado, detalhe) as (
  select 1, 'Utilizador que executa (esperado: postgres)',
         case when current_user = 'postgres' then 'OK' else 'AVISO' end, current_user::text
  union all
  select 2, 'auth.uid() disponível (Supabase Auth)',
         case when to_regprocedure('auth.uid()') is not null then 'OK' else 'ERRO' end,
         'As políticas usam auth.uid() como identidade'
  union all
  select 3, 'Papéis anon, authenticated, service_role',
         case when (select count(*) from pg_roles where rolname in ('anon', 'authenticated', 'service_role')) = 3 then 'OK' else 'ERRO' end,
         (select string_agg(rolname, ', ' order by rolname) from pg_roles where rolname in ('anon', 'authenticated', 'service_role'))
  union all
  select 4, 'As 17 tabelas do Step 13 existem',
         case when count(*) filter (where to_regclass('public.' || name) is null) = 0 then 'OK' else 'ERRO' end,
         coalesce('em falta: ' || string_agg(name, ', ') filter (where to_regclass('public.' || name) is null), 'todas presentes')
  from expected_tables
  union all
  select 5, 'RLS ativa nas 17 tabelas',
         case when count(*) filter (where not c.relrowsecurity) = 0 and count(*) = 17 then 'OK' else 'ERRO' end,
         coalesce('sem RLS: ' || string_agg(c.relname, ', ') filter (where not c.relrowsecurity), 'todas com RLS')
  from expected_tables e join pg_class c on c.relname = e.name and c.relnamespace = 'public'::regnamespace
  union all
  select 6, 'Verificação do Step 13 (08) — funções de trigger e auditoria presentes',
         case when to_regprocedure('public.audit_row_change()') is not null and to_regprocedure('public.protect_financial_row()') is not null then 'OK' else 'ERRO' end,
         'Execute 01–08 do Step 13 e confirme 0 falhas no 08 antes do Step 15'
  union all
  select 7, 'Políticas desconhecidas nas tabelas do AUREON (esperado: nenhuma)',
         case when count(*) = 0 then 'OK' else 'ERRO' end,
         coalesce(string_agg(p.tablename || '.' || p.policyname, ', '), 'nenhuma')
  from pg_policies p
  where p.schemaname = 'public' and p.tablename in (select name from expected_tables)
    and p.policyname not like (select name from known_policies)
  union all
  select 8, 'Políticas do AUREON já presentes (0 = primeira execução; 2 = só o 09; 58 = Step 15 completo)',
         'INFO',
         count(*)::text
  from pg_policies p
  where p.schemaname = 'public' and p.tablename in (select name from expected_tables)
    and p.policyname like (select name from known_policies)
  union all
  select 9, 'Views em public (o Step 15 exige security_invoker em todas)',
         case when count(*) = 0 then 'OK' else 'AVISO' end,
         coalesce(string_agg(c.relname, ', '), 'nenhuma')
  from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')
  union all
  select 10, 'Outras tabelas em public SEM RLS (ficariam expostas pela chave publicável se tiverem GRANT)',
         case when count(*) = 0 then 'OK' else 'AVISO' end,
         coalesce(string_agg(c.relname, ', '), 'nenhuma')
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity
  union all
  select 11, 'Utilizadores registados no Supabase Auth', 'INFO', (select count(*)::text from auth.users)
)
select ordem, verificacao, estado, detalhe from checks order by ordem;
