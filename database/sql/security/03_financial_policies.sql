-- =============================================================================
-- AUREON · security/03 — Políticas RLS: tabelas financeiras
-- =============================================================================
-- Depende de: Step 13 (01–08); security/02.
-- Execução:   MANUAL, no SQL Editor. Idempotente.
--
-- O que faz (uma transação): para cada uma das 9 tabelas financeiras — accounts, categories,
-- cards, recurrences, bills, transactions, budgets, goals, goal_contributions — garante RLS ativa
-- e cria 4 políticas só para authenticated:
--   SELECT  USING      (auth.uid() = user_id)  — lê só as suas linhas
--   INSERT  WITH CHECK (auth.uid() = user_id)  — o user_id enviado pelo cliente é verificado na
--                                                base: só pode ser o próprio (por omissão já é)
--   UPDATE  USING + WITH CHECK                 — altera só as suas linhas e não as passa a outro
--   DELETE  USING      (auth.uid() = user_id)  — apaga só as suas linhas
-- A ligação a registos de OUTRO utilizador (ex.: transação numa conta alheia) é recusada pelas
-- chaves estrangeiras compostas (user_id, x_id) do Step 13, verificadas no script 05 — não
-- depende só da RLS.
-- Pára sem alterar nada se faltar uma tabela ou existir uma política desconhecida.
-- =============================================================================

begin;

do $$
declare
  v_tables text[] := array[
    'accounts',
    'categories',
    'cards',
    'recurrences',
    'bills',
    'transactions',
    'budgets',
    'goals',
    'goal_contributions'];
  v_expected text[] := array[
    'accounts.aureon_accounts_select_own',
    'accounts.aureon_accounts_insert_own',
    'accounts.aureon_accounts_update_own',
    'accounts.aureon_accounts_delete_own',
    'categories.aureon_categories_select_own',
    'categories.aureon_categories_insert_own',
    'categories.aureon_categories_update_own',
    'categories.aureon_categories_delete_own',
    'cards.aureon_cards_select_own',
    'cards.aureon_cards_insert_own',
    'cards.aureon_cards_update_own',
    'cards.aureon_cards_delete_own',
    'recurrences.aureon_recurrences_select_own',
    'recurrences.aureon_recurrences_insert_own',
    'recurrences.aureon_recurrences_update_own',
    'recurrences.aureon_recurrences_delete_own',
    'bills.aureon_bills_select_own',
    'bills.aureon_bills_insert_own',
    'bills.aureon_bills_update_own',
    'bills.aureon_bills_delete_own',
    'transactions.aureon_transactions_select_own',
    'transactions.aureon_transactions_insert_own',
    'transactions.aureon_transactions_update_own',
    'transactions.aureon_transactions_delete_own',
    'budgets.aureon_budgets_select_own',
    'budgets.aureon_budgets_insert_own',
    'budgets.aureon_budgets_update_own',
    'budgets.aureon_budgets_delete_own',
    'goals.aureon_goals_select_own',
    'goals.aureon_goals_insert_own',
    'goals.aureon_goals_update_own',
    'goals.aureon_goals_delete_own',
    'goal_contributions.aureon_goal_contributions_select_own',
    'goal_contributions.aureon_goal_contributions_insert_own',
    'goal_contributions.aureon_goal_contributions_update_own',
    'goal_contributions.aureon_goal_contributions_delete_own'];
  v_missing text;
  v_foreign text;
begin
  if to_regprocedure('auth.uid()') is null then
    raise exception 'auth.uid() não existe: estes scripts são para um projeto Supabase.';
  end if;
  select string_agg(t, ', ') into v_missing from unnest(v_tables) t where to_regclass('public.' || t) is null;
  if v_missing is not null then
    raise exception 'Tabelas em falta (%). Execute primeiro os scripts 01–08 do Step 13.', v_missing;
  end if;
  -- Políticas permissivas combinam-se com OR: uma política alheia (ex.: USING (true)) anularia o
  -- isolamento. Qualquer política que não seja deste script faz parar tudo, sem alterar nada.
  select string_agg(tablename || '.' || policyname, ', ') into v_foreign
  from pg_policies
  where schemaname = 'public' and tablename = any (v_tables)
    and (tablename || '.' || policyname) <> all (v_expected);
  if v_foreign is not null then
    raise exception 'Existem políticas desconhecidas (%). Reveja-as e remova-as antes de continuar; nada foi alterado.', v_foreign;
  end if;
end $$;

alter table public.accounts enable row level security;
alter table public.categories enable row level security;
alter table public.cards enable row level security;
alter table public.recurrences enable row level security;
alter table public.bills enable row level security;
alter table public.transactions enable row level security;
alter table public.budgets enable row level security;
alter table public.goals enable row level security;
alter table public.goal_contributions enable row level security;

-- public.accounts — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_accounts_select_own on public.accounts;
create policy aureon_accounts_select_own on public.accounts
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_accounts_select_own on public.accounts is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_accounts_insert_own on public.accounts;
create policy aureon_accounts_insert_own on public.accounts
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_accounts_insert_own on public.accounts is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_accounts_update_own on public.accounts;
create policy aureon_accounts_update_own on public.accounts
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_accounts_update_own on public.accounts is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_accounts_delete_own on public.accounts;
create policy aureon_accounts_delete_own on public.accounts
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_accounts_delete_own on public.accounts is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.categories — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_categories_select_own on public.categories;
create policy aureon_categories_select_own on public.categories
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_categories_select_own on public.categories is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_categories_insert_own on public.categories;
create policy aureon_categories_insert_own on public.categories
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_categories_insert_own on public.categories is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_categories_update_own on public.categories;
create policy aureon_categories_update_own on public.categories
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_categories_update_own on public.categories is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_categories_delete_own on public.categories;
create policy aureon_categories_delete_own on public.categories
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_categories_delete_own on public.categories is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.cards — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_cards_select_own on public.cards;
create policy aureon_cards_select_own on public.cards
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_cards_select_own on public.cards is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_cards_insert_own on public.cards;
create policy aureon_cards_insert_own on public.cards
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_cards_insert_own on public.cards is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_cards_update_own on public.cards;
create policy aureon_cards_update_own on public.cards
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_cards_update_own on public.cards is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_cards_delete_own on public.cards;
create policy aureon_cards_delete_own on public.cards
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_cards_delete_own on public.cards is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.recurrences — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_recurrences_select_own on public.recurrences;
create policy aureon_recurrences_select_own on public.recurrences
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_recurrences_select_own on public.recurrences is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_recurrences_insert_own on public.recurrences;
create policy aureon_recurrences_insert_own on public.recurrences
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_recurrences_insert_own on public.recurrences is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_recurrences_update_own on public.recurrences;
create policy aureon_recurrences_update_own on public.recurrences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_recurrences_update_own on public.recurrences is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_recurrences_delete_own on public.recurrences;
create policy aureon_recurrences_delete_own on public.recurrences
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_recurrences_delete_own on public.recurrences is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.bills — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_bills_select_own on public.bills;
create policy aureon_bills_select_own on public.bills
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_bills_select_own on public.bills is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_bills_insert_own on public.bills;
create policy aureon_bills_insert_own on public.bills
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_bills_insert_own on public.bills is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_bills_update_own on public.bills;
create policy aureon_bills_update_own on public.bills
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_bills_update_own on public.bills is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_bills_delete_own on public.bills;
create policy aureon_bills_delete_own on public.bills
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_bills_delete_own on public.bills is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.transactions — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_transactions_select_own on public.transactions;
create policy aureon_transactions_select_own on public.transactions
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_transactions_select_own on public.transactions is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_transactions_insert_own on public.transactions;
create policy aureon_transactions_insert_own on public.transactions
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_transactions_insert_own on public.transactions is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_transactions_update_own on public.transactions;
create policy aureon_transactions_update_own on public.transactions
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_transactions_update_own on public.transactions is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_transactions_delete_own on public.transactions;
create policy aureon_transactions_delete_own on public.transactions
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_transactions_delete_own on public.transactions is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.budgets — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_budgets_select_own on public.budgets;
create policy aureon_budgets_select_own on public.budgets
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_budgets_select_own on public.budgets is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_budgets_insert_own on public.budgets;
create policy aureon_budgets_insert_own on public.budgets
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_budgets_insert_own on public.budgets is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_budgets_update_own on public.budgets;
create policy aureon_budgets_update_own on public.budgets
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_budgets_update_own on public.budgets is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_budgets_delete_own on public.budgets;
create policy aureon_budgets_delete_own on public.budgets
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_budgets_delete_own on public.budgets is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.goals — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_goals_select_own on public.goals;
create policy aureon_goals_select_own on public.goals
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_goals_select_own on public.goals is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_goals_insert_own on public.goals;
create policy aureon_goals_insert_own on public.goals
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_goals_insert_own on public.goals is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_goals_update_own on public.goals;
create policy aureon_goals_update_own on public.goals
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_goals_update_own on public.goals is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_goals_delete_own on public.goals;
create policy aureon_goals_delete_own on public.goals
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_goals_delete_own on public.goals is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

-- public.goal_contributions — dono: user_id; operações do cliente: SELECT, INSERT, UPDATE, DELETE
drop policy if exists aureon_goal_contributions_select_own on public.goal_contributions;
create policy aureon_goal_contributions_select_own on public.goal_contributions
  for select to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_goal_contributions_select_own on public.goal_contributions is 'Step 15: lê só as suas linhas (user_id = auth.uid()).';
drop policy if exists aureon_goal_contributions_insert_own on public.goal_contributions;
create policy aureon_goal_contributions_insert_own on public.goal_contributions
  for insert to authenticated
  with check ((select auth.uid()) = user_id);
comment on policy aureon_goal_contributions_insert_own on public.goal_contributions is 'Step 15: insere só com o seu user_id (user_id = auth.uid()).';
drop policy if exists aureon_goal_contributions_update_own on public.goal_contributions;
create policy aureon_goal_contributions_update_own on public.goal_contributions
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
comment on policy aureon_goal_contributions_update_own on public.goal_contributions is 'Step 15: altera só as suas linhas e não as pode passar a outro utilizador (user_id = auth.uid()).';
drop policy if exists aureon_goal_contributions_delete_own on public.goal_contributions;
create policy aureon_goal_contributions_delete_own on public.goal_contributions
  for delete to authenticated
  using ((select auth.uid()) = user_id);
comment on policy aureon_goal_contributions_delete_own on public.goal_contributions is 'Step 15: apaga só as suas linhas (user_id = auth.uid()).';

commit;

-- Resultado (o SQL Editor mostra este último resultado)
select c.relname as tabela,
       case when c.relrowsecurity then 'ativa' else 'DESATIVADA' end as rls,
       coalesce(string_agg(p.cmd, ', ' order by p.cmd), 'nenhuma') as politicas
from pg_class c
left join pg_policies p on p.schemaname = 'public' and p.tablename = c.relname
where c.relnamespace = 'public'::regnamespace and c.relname in ('accounts', 'categories', 'cards', 'recurrences', 'bills', 'transactions', 'budgets', 'goals', 'goal_contributions')
group by c.relname, c.relrowsecurity
order by c.relname;
