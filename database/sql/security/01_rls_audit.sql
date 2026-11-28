-- =============================================================================
-- AUREON · security/01 — Auditoria de RLS e privilégios (SÓ LEITURA)
-- =============================================================================
-- O que faz:  fotografia do estado atual, tabela a tabela: RLS, políticas, privilégios de
--             anon/authenticated, coluna do dono e chaves estrangeiras compostas.
--             Correr ANTES (para ver o ponto de partida) e DEPOIS dos scripts 02–06.
--             Não altera nada.
-- Leitura:    antes do Step 15 — RLS ativa, 0 políticas (ou 2 em profiles, do 09), nenhum
--             privilégio. Depois — RLS ativa, políticas por operação, privilégios do 06.
-- =============================================================================

with tables(name, owner_col, kind) as (
  values ('profiles', 'id', 'identidade'), ('user_preferences', 'user_id', 'identidade'), ('user_devices', 'user_id', 'identidade'),
         ('exchange_rate_sets', 'user_id', 'identidade'), ('exchange_rate_quotes', 'user_id', 'identidade'),
         ('accounts', 'user_id', 'financeira'), ('categories', 'user_id', 'financeira'), ('cards', 'user_id', 'financeira'),
         ('recurrences', 'user_id', 'financeira'), ('bills', 'user_id', 'financeira'), ('transactions', 'user_id', 'financeira'),
         ('budgets', 'user_id', 'financeira'), ('goals', 'user_id', 'financeira'), ('goal_contributions', 'user_id', 'financeira'),
         ('sync_operations', 'user_id', 'sistema'), ('audit_logs', 'user_id', 'sistema'), ('backup_metadata', 'user_id', 'sistema')
)
select t.kind as tipo,
       t.name as tabela,
       case when c.oid is null then 'EM FALTA' when c.relrowsecurity then 'ativa' else 'DESATIVADA' end as rls,
       case when exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = t.owner_col and not a.attisdropped)
            then t.owner_col else 'SEM COLUNA DE DONO' end as dono,
       coalesce((select string_agg(p.cmd || ':' || p.policyname, ', ' order by p.cmd) from pg_policies p
                 where p.schemaname = 'public' and p.tablename = t.name), 'nenhuma') as politicas,
       concat_ws(' ',
         case when has_table_privilege('authenticated', c.oid, 'select') then 'S' when has_any_column_privilege('authenticated', c.oid, 'select') then 's(col)' end,
         case when has_table_privilege('authenticated', c.oid, 'insert') then 'I' end,
         case when has_table_privilege('authenticated', c.oid, 'update') then 'U' when has_any_column_privilege('authenticated', c.oid, 'update') then 'u(col)' end,
         case when has_table_privilege('authenticated', c.oid, 'delete') then 'D' end,
         case when has_table_privilege('authenticated', c.oid, 'truncate, references, trigger') then 'OUTROS!' end) as authenticated,
       case when has_any_column_privilege('anon', c.oid, 'select, insert, update, references')
              or has_table_privilege('anon', c.oid, 'delete, truncate, trigger') then 'TEM ACESSO' else 'nenhum' end as anon,
       (select count(*) from pg_constraint co
        where co.conrelid = c.oid and co.contype = 'f' and co.confrelid <> 'auth.users'::regclass
          and array_length(co.conkey, 1) >= 2) as fks_compostas,
       (select count(*) from pg_constraint co
        where co.conrelid = c.oid and co.contype = 'f' and co.confrelid <> 'auth.users'::regclass
          and array_length(co.conkey, 1) = 1) as fks_simples_entre_tabelas
from tables t
left join pg_class c on c.relname = t.name and c.relnamespace = 'public'::regnamespace
order by t.kind, t.name;
