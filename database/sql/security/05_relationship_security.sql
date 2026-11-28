-- =============================================================================
-- AUREON · security/05 — Isolamento das relações entre registos (SÓ LEITURA)
-- =============================================================================
-- Depende de: Step 13 (05_constraints_and_indexes.sql e 02_identity_schema.sql).
-- Execução:   MANUAL, no SQL Editor. Não altera nada; pára com uma mensagem clara se
--             faltar alguma proteção. Pode repetir.
--
-- Porquê: as verificações de chave estrangeira do PostgreSQL IGNORAM a RLS. Uma FK simples
-- transactions.account_id → accounts.id deixaria A ligar uma transação à conta de B só por
-- conhecer o id. Por isso, no Step 13, TODAS as relações entre registos de utilizador são
-- compostas: (user_id, account_id) → accounts (user_id, id). Como a política de INSERT/UPDATE
-- obriga user_id = auth.uid(), a referência só pode ser a um registo do próprio utilizador —
-- garantido pela base, mesmo sem RLS. Não há oráculo de existência: a referência falha da
-- mesma forma quer o id de B exista quer não.
--
-- Relações protegidas (21):
--   transações → conta, conta de destino, categoria, cartão, conta doméstica, recorrência
--   cartão → conta · recorrência → conta, categoria · conta doméstica → conta, categoria, recorrência
--   orçamento → categoria · categoria → categoria pai
--   contribuição → meta, conta, transação
--   cotação → configuração de taxa · preferências → configuração de taxa ativa
--   operação de sincronização → dispositivo · metadados de backup → dispositivo
--
-- Este script verifica que todas existem, que nenhuma relação entre tabelas do AUREON é de
-- coluna única, e que o alvo de cada uma tem a chave única (user_id, …) correspondente.
-- Nada a acrescentar ao Step 13: se todas as verificações passam, o esquema já cumpre o
-- requisito "relações só dentro do mesmo utilizador".
-- (Faturas de cartão ainda não existem no esquema; quando existirem, seguem a mesma regra.)
-- =============================================================================

do $$
declare
  v_problem text;
begin
  -- 1. As 21 FKs compostas existem e começam por user_id dos dois lados
  select string_agg(e.t || '.' || e.c, ', ') into v_problem
  from (values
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
  ) e(t, c, ref)
  left join pg_constraint co on co.conname = e.c and co.contype = 'f' and co.conrelid = to_regclass('public.' || e.t)
  where co.oid is null
     or co.confrelid <> ('public.' || e.ref)::regclass
     or array_length(co.conkey, 1) < 2
     or (select a.attname from pg_attribute a where a.attrelid = co.conrelid and a.attnum = co.conkey[1]) <> 'user_id'
     or (select a.attname from pg_attribute a where a.attrelid = co.confrelid and a.attnum = co.confkey[1]) <> 'user_id';
  if v_problem is not null then
    raise exception 'Relações sem isolamento por utilizador ou em falta: %. Confirme o Step 13 (script 05 e 08).', v_problem;
  end if;

  -- 2. Nenhuma FK de coluna única entre tabelas do AUREON (só para auth.users, que é o dono)
  select string_agg(co.conrelid::regclass::text || '.' || co.conname, ', ') into v_problem
  from pg_constraint co
  where co.contype = 'f'
    and co.connamespace = 'public'::regnamespace
    and co.confrelid <> 'auth.users'::regclass
    and array_length(co.conkey, 1) = 1;
  if v_problem is not null then
    raise exception 'Chaves estrangeiras simples entre tabelas do AUREON (contornariam o isolamento): %', v_problem;
  end if;

  -- 3. O dono de cada tabela é uma FK para auth.users (apagar a conta apaga tudo, só dela)
  select string_agg(t, ', ') into v_problem
  from unnest(array['profiles', 'user_preferences', 'user_devices', 'exchange_rate_sets', 'exchange_rate_quotes',
                    'accounts', 'categories', 'cards', 'recurrences', 'bills', 'transactions', 'budgets', 'goals',
                    'goal_contributions', 'sync_operations', 'audit_logs', 'backup_metadata']) t
  where not exists (select 1 from pg_constraint co
                    where co.conrelid = to_regclass('public.' || t) and co.contype = 'f' and co.confrelid = 'auth.users'::regclass);
  if v_problem is not null then
    raise exception 'Tabelas sem FK do dono para auth.users: %', v_problem;
  end if;
end $$;

-- Resultado: as relações protegidas
select co.conrelid::regclass::text as tabela,
       co.conname as relacao,
       (select string_agg(a.attname, ', ' order by k.ord) from unnest(co.conkey) with ordinality k(attnum, ord)
          join pg_attribute a on a.attrelid = co.conrelid and a.attnum = k.attnum) as colunas,
       co.confrelid::regclass::text as referencia,
       'isolada por user_id' as estado
from pg_constraint co
where co.contype = 'f' and co.connamespace = 'public'::regnamespace and co.confrelid <> 'auth.users'::regclass
order by 1, 2;
