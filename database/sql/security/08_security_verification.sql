-- =============================================================================
-- AUREON · security/08 — Verificação final da segurança (SÓ LEITURA)
-- =============================================================================
-- Depende de: security/02–06 aplicados. Pode repetir sempre (não altera nada).
-- Resultado:  1.ª linha RESUMO (n.º de verificações e de falhas); depois uma linha por
--             verificação com esperado, encontrado e OK/FALHA. Tudo tem de estar OK.
--
-- Verifica exatamente o estado desenhado no Step 15:
--   A. RLS ativa nas 17 tabelas privadas.
--   B. As 58 políticas, uma a uma: nome, operação, só authenticated, permissiva, e a condição
--      exata (select auth.uid()) = dono em USING / WITH CHECK. Nenhuma política a mais
--      (uma política extra, mesmo "inocente", combinaria com OR e poderia abrir dados).
--   C. Privilégios: anon e PUBLIC sem nada; authenticated com exatamente os privilégios de
--      tabela e de coluna do script 06; nenhum TRUNCATE/REFERENCES/TRIGGER de clientes.
--   D. Funções: só as 5 puras (e a API INVOKER do SQL 10) executáveis por authenticated; nenhuma por anon/PUBLIC; as
--      SECURITY DEFINER são exatamente 3, com search_path fixo e sem EXECUTE para clientes.
--   E. Privilégios por omissão em public: nada automático para anon/authenticated.
--   F. Views em public: nenhuma sem security_invoker.
--   G. As 21 chaves estrangeiras compostas (user_id, …) e o dono → auth.users em cada tabela.
-- =============================================================================

with
expected_tables(table_name) as (values ('profiles'), ('user_preferences'), ('user_devices'), ('exchange_rate_sets'), ('exchange_rate_quotes'), ('accounts'), ('categories'), ('cards'), ('recurrences'), ('bills'), ('transactions'), ('budgets'), ('goals'), ('goal_contributions'), ('audit_logs'), ('sync_operations'), ('backup_metadata')),
expected_policies(table_name, policy_name, cmd, owner_col, has_using, has_check) as (values
    ('profiles', 'aureon_profiles_select_own', 'SELECT', 'id', true, false),
    ('profiles', 'aureon_profiles_update_own', 'UPDATE', 'id', true, true),
    ('user_preferences', 'aureon_user_preferences_select_own', 'SELECT', 'user_id', true, false),
    ('user_preferences', 'aureon_user_preferences_update_own', 'UPDATE', 'user_id', true, true),
    ('user_devices', 'aureon_user_devices_select_own', 'SELECT', 'user_id', true, false),
    ('user_devices', 'aureon_user_devices_insert_own', 'INSERT', 'user_id', false, true),
    ('user_devices', 'aureon_user_devices_update_own', 'UPDATE', 'user_id', true, true),
    ('user_devices', 'aureon_user_devices_delete_own', 'DELETE', 'user_id', true, false),
    ('exchange_rate_sets', 'aureon_exchange_rate_sets_select_own', 'SELECT', 'user_id', true, false),
    ('exchange_rate_sets', 'aureon_exchange_rate_sets_insert_own', 'INSERT', 'user_id', false, true),
    ('exchange_rate_sets', 'aureon_exchange_rate_sets_update_own', 'UPDATE', 'user_id', true, true),
    ('exchange_rate_sets', 'aureon_exchange_rate_sets_delete_own', 'DELETE', 'user_id', true, false),
    ('exchange_rate_quotes', 'aureon_exchange_rate_quotes_select_own', 'SELECT', 'user_id', true, false),
    ('exchange_rate_quotes', 'aureon_exchange_rate_quotes_insert_own', 'INSERT', 'user_id', false, true),
    ('exchange_rate_quotes', 'aureon_exchange_rate_quotes_update_own', 'UPDATE', 'user_id', true, true),
    ('exchange_rate_quotes', 'aureon_exchange_rate_quotes_delete_own', 'DELETE', 'user_id', true, false),
    ('accounts', 'aureon_accounts_select_own', 'SELECT', 'user_id', true, false),
    ('accounts', 'aureon_accounts_insert_own', 'INSERT', 'user_id', false, true),
    ('accounts', 'aureon_accounts_update_own', 'UPDATE', 'user_id', true, true),
    ('accounts', 'aureon_accounts_delete_own', 'DELETE', 'user_id', true, false),
    ('categories', 'aureon_categories_select_own', 'SELECT', 'user_id', true, false),
    ('categories', 'aureon_categories_insert_own', 'INSERT', 'user_id', false, true),
    ('categories', 'aureon_categories_update_own', 'UPDATE', 'user_id', true, true),
    ('categories', 'aureon_categories_delete_own', 'DELETE', 'user_id', true, false),
    ('cards', 'aureon_cards_select_own', 'SELECT', 'user_id', true, false),
    ('cards', 'aureon_cards_insert_own', 'INSERT', 'user_id', false, true),
    ('cards', 'aureon_cards_update_own', 'UPDATE', 'user_id', true, true),
    ('cards', 'aureon_cards_delete_own', 'DELETE', 'user_id', true, false),
    ('recurrences', 'aureon_recurrences_select_own', 'SELECT', 'user_id', true, false),
    ('recurrences', 'aureon_recurrences_insert_own', 'INSERT', 'user_id', false, true),
    ('recurrences', 'aureon_recurrences_update_own', 'UPDATE', 'user_id', true, true),
    ('recurrences', 'aureon_recurrences_delete_own', 'DELETE', 'user_id', true, false),
    ('bills', 'aureon_bills_select_own', 'SELECT', 'user_id', true, false),
    ('bills', 'aureon_bills_insert_own', 'INSERT', 'user_id', false, true),
    ('bills', 'aureon_bills_update_own', 'UPDATE', 'user_id', true, true),
    ('bills', 'aureon_bills_delete_own', 'DELETE', 'user_id', true, false),
    ('transactions', 'aureon_transactions_select_own', 'SELECT', 'user_id', true, false),
    ('transactions', 'aureon_transactions_insert_own', 'INSERT', 'user_id', false, true),
    ('transactions', 'aureon_transactions_update_own', 'UPDATE', 'user_id', true, true),
    ('transactions', 'aureon_transactions_delete_own', 'DELETE', 'user_id', true, false),
    ('budgets', 'aureon_budgets_select_own', 'SELECT', 'user_id', true, false),
    ('budgets', 'aureon_budgets_insert_own', 'INSERT', 'user_id', false, true),
    ('budgets', 'aureon_budgets_update_own', 'UPDATE', 'user_id', true, true),
    ('budgets', 'aureon_budgets_delete_own', 'DELETE', 'user_id', true, false),
    ('goals', 'aureon_goals_select_own', 'SELECT', 'user_id', true, false),
    ('goals', 'aureon_goals_insert_own', 'INSERT', 'user_id', false, true),
    ('goals', 'aureon_goals_update_own', 'UPDATE', 'user_id', true, true),
    ('goals', 'aureon_goals_delete_own', 'DELETE', 'user_id', true, false),
    ('goal_contributions', 'aureon_goal_contributions_select_own', 'SELECT', 'user_id', true, false),
    ('goal_contributions', 'aureon_goal_contributions_insert_own', 'INSERT', 'user_id', false, true),
    ('goal_contributions', 'aureon_goal_contributions_update_own', 'UPDATE', 'user_id', true, true),
    ('goal_contributions', 'aureon_goal_contributions_delete_own', 'DELETE', 'user_id', true, false),
    ('audit_logs', 'aureon_audit_logs_select_own', 'SELECT', 'user_id', true, false),
    ('sync_operations', 'aureon_sync_operations_select_own', 'SELECT', 'user_id', true, false),
    ('sync_operations', 'aureon_sync_operations_insert_own', 'INSERT', 'user_id', false, true),
    ('backup_metadata', 'aureon_backup_metadata_select_own', 'SELECT', 'user_id', true, false),
    ('backup_metadata', 'aureon_backup_metadata_insert_own', 'INSERT', 'user_id', false, true),
    ('backup_metadata', 'aureon_backup_metadata_delete_own', 'DELETE', 'user_id', true, false)
),
expected_table_privs(table_name, privs) as (values
    ('accounts', 'DELETE,INSERT,SELECT'),
    ('categories', 'DELETE,INSERT,SELECT'),
    ('cards', 'DELETE,INSERT,SELECT'),
    ('recurrences', 'DELETE,INSERT,SELECT'),
    ('bills', 'DELETE,INSERT,SELECT'),
    ('transactions', 'DELETE,INSERT,SELECT'),
    ('budgets', 'DELETE,INSERT,SELECT'),
    ('goals', 'DELETE,INSERT,SELECT'),
    ('goal_contributions', 'DELETE,INSERT,SELECT'),
    ('exchange_rate_sets', 'DELETE,INSERT,SELECT'),
    ('exchange_rate_quotes', 'DELETE,INSERT,SELECT'),
    ('user_devices', 'DELETE,INSERT,SELECT'),
    ('user_preferences', 'SELECT'),
    ('profiles', ''),
    ('audit_logs', 'SELECT'),
    ('sync_operations', 'INSERT,SELECT'),
    ('backup_metadata', 'DELETE,INSERT,SELECT')
),
expected_column_privs(table_name, privilege, columns) as (values
    ('accounts', 'UPDATE', 'account_type,currency,deleted_at,device_id,initial_balance,institution,name,opening_date,rev,status,updated_at'),
    ('categories', 'UPDATE', 'color,deleted_at,device_id,icon,is_active,is_default,name,parent_id,rev,type,updated_at'),
    ('cards', 'UPDATE', 'account_id,card_type,closing_day,credit_limit,currency,deleted_at,device_id,due_day,last_four_digits,name,rev,status,updated_at'),
    ('recurrences', 'UPDATE', 'account_id,amount,cancelled_at,category_id,currency,deleted_at,description,device_id,end_date,frequency,is_active,notes,rev,start_date,type,updated_at'),
    ('bills', 'UPDATE', 'account_id,amount,category_id,currency,deleted_at,description,device_id,due_date,name,notes,occurrence_date,recurrence_id,rev,status,updated_at'),
    ('transactions', 'UPDATE', 'account_id,amount,bill_id,card_id,category_id,conv_amount,conv_converted,conv_from,conv_mode,conv_overridden,conv_rate,conv_rate_at,conv_rate_set_id,conv_source,conv_to,currency,date,deleted_at,description,destination_account_id,device_id,legacy_ids,notes,recurrence_id,rev,status,type,updated_at'),
    ('budgets', 'UPDATE', 'amount,category_id,currency,deleted_at,description,device_id,end_date,name,period,rev,start_date,status,updated_at'),
    ('goals', 'UPDATE', 'amount,archived_at,completed_at,currency,deleted_at,description,device_id,initial_amount,kind,name,rev,start_date,status,target_date,updated_at'),
    ('goal_contributions', 'UPDATE', 'account_id,amount,cancelled_at,currency,date,deleted_at,description,device_id,goal_id,rev,transaction_id,updated_at'),
    ('exchange_rate_sets', 'UPDATE', 'base,deleted_at,kind,name'),
    ('exchange_rate_quotes', 'UPDATE', 'quoted_at,rate,source'),
    ('user_devices', 'UPDATE', 'label,last_seen_at,revoked_at'),
    ('user_preferences', 'UPDATE', 'active_rate_set_id,base_currency,date_format,default_conversion_mode,device_id,enabled_currencies,first_day_of_week,language,locale,number_format,provider_enabled,secondary_currency,timezone'),
    ('profiles', 'SELECT', 'country,created_at,full_name,id,phone,region,updated_at,username'),
    ('profiles', 'UPDATE', 'country,full_name,phone,region')
),
expected_fks(table_name, constraint_name, ref_table) as (values
    ('categories', 'categories_parent_fk', 'categories'),
    ('cards', 'cards_account_fk', 'accounts'),
    ('recurrences', 'recurrences_account_fk', 'accounts'),
    ('recurrences', 'recurrences_category_fk', 'categories'),
    ('bills', 'bills_account_fk', 'accounts'),
    ('bills', 'bills_category_fk', 'categories'),
    ('bills', 'bills_recurrence_fk', 'recurrences'),
    ('transactions', 'transactions_account_fk', 'accounts'),
    ('transactions', 'transactions_destination_account_fk', 'accounts'),
    ('transactions', 'transactions_category_fk', 'categories'),
    ('transactions', 'transactions_card_fk', 'cards'),
    ('transactions', 'transactions_bill_fk', 'bills'),
    ('transactions', 'transactions_recurrence_fk', 'recurrences'),
    ('budgets', 'budgets_category_fk', 'categories'),
    ('goal_contributions', 'goal_contributions_goal_fk', 'goals'),
    ('goal_contributions', 'goal_contributions_account_fk', 'accounts'),
    ('goal_contributions', 'goal_contributions_transaction_fk', 'transactions'),
    ('sync_operations', 'sync_operations_device_fk', 'user_devices'),
    ('backup_metadata', 'backup_metadata_device_fk', 'user_devices'),
    ('user_preferences', 'user_preferences_active_rate_set_fk', 'exchange_rate_sets'),
    ('exchange_rate_quotes', 'exchange_rate_quotes_user_id_rate_set_id_fkey', 'exchange_rate_sets')
),
pure_functions(name) as (values ('currency_minor_digits'), ('conversion_amount'), ('has_no_card_number'), ('budget_period_is_valid'), ('array_is_distinct')),
definer_functions(name) as (values ('audit_row_change'), ('initialize_user'), ('handle_new_user')),
-- Privilégios de tabela por papel (aclexplode; grantee 0 = PUBLIC)
table_acl as (
  select c.relname as table_name, a.grantee, a.privilege_type
  from pg_class c, lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
),
column_acl as (
  select c.relname as table_name, at.attname, a.grantee, a.privilege_type
  from pg_class c
  join pg_attribute at on at.attrelid = c.oid and at.attnum > 0 and not at.attisdropped and at.attacl is not null
  , lateral aclexplode(at.attacl) a
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
),
norm_policies as (
  select p.tablename, p.policyname, p.cmd, p.permissive, p.roles,
         regexp_replace(coalesce(p.qual, ''), '\s+', '', 'g') as qual,
         regexp_replace(coalesce(p.with_check, ''), '\s+', '', 'g') as with_check
  from pg_policies p where p.schemaname = 'public'
),
checks(ordem, categoria, objeto, esperado, encontrado, ok) as (
  -- A. RLS
  select 10, 'RLS', e.table_name, 'ativa',
         case when c.oid is null then 'tabela em falta' when c.relrowsecurity then 'ativa' else 'DESATIVADA' end,
         coalesce(c.relrowsecurity, false)
  from expected_tables e left join pg_class c on c.relname = e.table_name and c.relnamespace = 'public'::regnamespace
  union all
  -- B. Cada política esperada, exata
  select 20, 'política', e.table_name || '.' || e.policy_name,
         e.cmd || ' para authenticated, (select auth.uid()) = ' || e.owner_col,
         case when p.policyname is null then 'em falta'
              else p.cmd || ' para ' || array_to_string(p.roles, ',') || case when p.permissive = 'PERMISSIVE' then '' else ' (restritiva)' end
                || ' using ' || coalesce(nullif(p.qual, ''), '—') || ' check ' || coalesce(nullif(p.with_check, ''), '—') end,
         p.policyname is not null
           and p.cmd = e.cmd and p.permissive = 'PERMISSIVE' and p.roles = array['authenticated']::name[]
           and (case when e.has_using then p.qual = '((SELECTauth.uid()ASuid)=' || e.owner_col || ')' else p.qual = '' end)
           and (case when e.has_check then p.with_check = '((SELECTauth.uid()ASuid)=' || e.owner_col || ')' else p.with_check = '' end)
  from expected_policies e left join norm_policies p on p.tablename = e.table_name and p.policyname = e.policy_name
  union all
  -- B. Nenhuma política a mais nas tabelas privadas
  select 21, 'política', 'políticas não previstas', 'nenhuma',
         coalesce(string_agg(p.tablename || '.' || p.policyname, ', '), 'nenhuma'),
         count(*) = 0
  from norm_policies p
  where p.tablename in (select table_name from expected_tables)
    and not exists (select 1 from expected_policies e where e.table_name = p.tablename and e.policy_name = p.policyname)
  union all
  -- C. anon e PUBLIC: nada (tabela e colunas)
  select 30, 'privilégios', e.table_name || ' — anon/PUBLIC', 'nenhum',
         coalesce((select string_agg(distinct case when a.grantee = 0 then 'PUBLIC' else 'anon' end || ':' || a.privilege_type, ', ')
                   from table_acl a where a.table_name = e.table_name and (a.grantee = 0 or a.grantee = 'anon'::regrole)), '')
           || coalesce((select ' colunas ' || string_agg(distinct a.privilege_type, ', ')
                   from column_acl a where a.table_name = e.table_name and (a.grantee = 0 or a.grantee = 'anon'::regrole)), ''),
         not exists (select 1 from table_acl a where a.table_name = e.table_name and (a.grantee = 0 or a.grantee = 'anon'::regrole))
           and not exists (select 1 from column_acl a where a.table_name = e.table_name and (a.grantee = 0 or a.grantee = 'anon'::regrole))
  from expected_tables e
  union all
  -- C. authenticated: privilégios de tabela exatos
  select 31, 'privilégios', e.table_name || ' — authenticated (tabela)', coalesce(nullif(e.privs, ''), 'nenhum'),
         coalesce((select string_agg(a.privilege_type, ',' order by a.privilege_type) from table_acl a
                   where a.table_name = e.table_name and a.grantee = 'authenticated'::regrole), 'nenhum'),
         coalesce((select string_agg(a.privilege_type, ',' order by a.privilege_type) from table_acl a
                   where a.table_name = e.table_name and a.grantee = 'authenticated'::regrole), '') = e.privs
  from expected_table_privs e
  union all
  -- C. authenticated: privilégios de coluna exatos (por tabela e privilégio)
  select 32, 'privilégios', t.table_name || ' — authenticated ' || t.privilege || ' (colunas)',
         coalesce(e.columns, 'nenhuma'),
         coalesce(t.found, 'nenhuma'),
         coalesce(t.found, '') = coalesce(e.columns, '')
  from (
    select x.table_name, x.privilege,
           (select string_agg(a.attname, ',' order by a.attname) from column_acl a
            where a.table_name = x.table_name and a.privilege_type = x.privilege and a.grantee = 'authenticated'::regrole) as found
    from (select et.table_name, pr.privilege from expected_tables et cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) pr(privilege)) x
  ) t
  left join expected_column_privs e on e.table_name = t.table_name and e.privilege = t.privilege
  where t.found is not null or e.columns is not null
  union all
  select 33, 'privilégios', 'audit_logs_id_seq — clientes', 'nenhum',
         case when has_sequence_privilege('anon', 'public.audit_logs_id_seq', 'usage, select, update')
                or has_sequence_privilege('authenticated', 'public.audit_logs_id_seq', 'usage, select, update') then 'TEM privilégios' else 'nenhum' end,
         not (has_sequence_privilege('anon', 'public.audit_logs_id_seq', 'usage, select, update')
              or has_sequence_privilege('authenticated', 'public.audit_logs_id_seq', 'usage, select, update'))
  union all
  -- D. Funções
  select 40, 'funções', 'executáveis por authenticated', 'as 5 puras (+ aureon_apply_changes, INVOKER, se o SQL 10 do Step 16 foi executado; + aureon_sync_push/pull, INVOKER, se o SQL 11 do Step 17 foi executado)',
         coalesce(string_agg(p.proname || case when p.prosecdef then ' (DEFINER!)' else '' end, ', ' order by p.proname), 'nenhuma'),
         array_remove(array_remove(array_remove(coalesce(array_agg(p.proname::text order by p.proname), '{}'), 'aureon_apply_changes'), 'aureon_sync_push'), 'aureon_sync_pull') = array['array_is_distinct', 'budget_period_is_valid', 'conversion_amount', 'currency_minor_digits', 'has_no_card_number']
           and not bool_or(p.prosecdef)
  from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege('authenticated', p.oid, 'execute')
  union all
  select 41, 'funções', 'executáveis por anon (inclui PUBLIC)', 'nenhuma',
         coalesce(string_agg(p.proname, ', ' order by p.proname), 'nenhuma'),
         count(*) = 0
  from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege('anon', p.oid, 'execute')
  union all
  select 42, 'funções', 'SECURITY DEFINER em public', 'audit_row_change, handle_new_user, initialize_user (search_path fixo)',
         coalesce(string_agg(p.proname || case when exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%') then '' else ' (SEM search_path)' end, ', ' order by p.proname), 'nenhuma'),
         coalesce(array_agg(p.proname::text order by p.proname), '{}') = array['audit_row_change', 'handle_new_user', 'initialize_user']
           and bool_and(exists (select 1 from unnest(coalesce(p.proconfig, '{}')) cfg where cfg like 'search_path=%'))
  from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
  union all
  -- E. Privilégios por omissão
  select 50, 'privilégios por omissão', 'objetos futuros do postgres em public', 'nada para anon/authenticated',
         coalesce(string_agg(d.defaclobjtype::text || ':' || a.grantee::regrole::text || ':' || a.privilege_type, ', '), 'nenhum'),
         count(*) = 0
  from pg_default_acl d, lateral aclexplode(d.defaclacl) a
  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace = 'public'::regnamespace
    and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
  union all
  -- F. Views
  select 60, 'views', 'views em public sem security_invoker', 'nenhuma',
         coalesce(string_agg(c.relname, ', '), 'nenhuma'),
         count(*) = 0
  from pg_class c
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('v', 'm')
    and not (c.relkind = 'v' and coalesce(c.reloptions, '{}') && array['security_invoker=true', 'security_invoker=on', 'security_invoker=1'])
  union all
  -- G. Chaves estrangeiras compostas
  select 70, 'relação', e.table_name || '.' || e.constraint_name, '(user_id, …) → ' || e.ref_table || ' (user_id, …)',
         case when co.oid is null then 'em falta'
              else (select string_agg(a.attname, ', ' order by k.ord) from unnest(co.conkey) with ordinality k(attnum, ord)
                    join pg_attribute a on a.attrelid = co.conrelid and a.attnum = k.attnum) || ' → ' || co.confrelid::regclass::text end,
         co.oid is not null and co.confrelid = ('public.' || e.ref_table)::regclass
           and (select a.attname from pg_attribute a where a.attrelid = co.conrelid and a.attnum = co.conkey[1]) = 'user_id'
           and (select a.attname from pg_attribute a where a.attrelid = co.confrelid and a.attnum = co.confkey[1]) = 'user_id'
  from expected_fks e
  left join pg_constraint co on co.conname = e.constraint_name and co.contype = 'f' and co.conrelid = to_regclass('public.' || e.table_name)
  union all
  select 71, 'relação', e.table_name || ' — dono → auth.users', 'chave estrangeira para auth.users (id)',
         case when exists (select 1 from pg_constraint co where co.conrelid = to_regclass('public.' || e.table_name) and co.contype = 'f' and co.confrelid = 'auth.users'::regclass)
              then 'presente' else 'em falta' end,
         exists (select 1 from pg_constraint co where co.conrelid = to_regclass('public.' || e.table_name) and co.contype = 'f' and co.confrelid = 'auth.users'::regclass)
  from expected_tables e
)
select 'RESUMO' as categoria, count(*) || ' verificações' as objeto,
       case when bool_and(ok) then 'todas OK' else count(*) filter (where not ok) || ' FALHAS' end as esperado,
       count(*) filter (where not ok) || ' com erro' as encontrado,
       case when bool_and(ok) then 'OK' else 'FALHA' end as estado, 0 as ordem
from checks
union all
select categoria, objeto, esperado, encontrado, case when ok then 'OK' else 'FALHA' end, ordem
from checks
order by ordem, objeto;
