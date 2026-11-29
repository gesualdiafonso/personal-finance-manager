-- =============================================================================
-- AUREON · security/99 — Testes de isolamento entre dois utilizadores (NADA FICA GRAVADO)
-- =============================================================================
-- Depende de: security/02–06 aplicados e 08 com 0 falhas.
-- Execução:   MANUAL, no SQL Editor (ou psql). Pode repetir sempre.
--
-- O que faz:
--   * cria DOIS utilizadores fictícios em auth.users (A = aaaaaaaa-0000-4000-8000-0000000000a1,
--     B = bbbbbbbb-0000-4000-8000-0000000000b2, emails @example.invalid) e, como cada um deles,
--     cria os seus próprios registos em todas as tabelas;
--   * executa 203 passos: cada utilizador lê o que é seu; tenta ler, alterar, apagar e
--     inserir registos do outro; tenta ligar os seus registos aos do outro; acessos sem sessão
--     (anon) e com um token sem identidade; tentativas de mudar identificador e privilégios;
--   * no fim DESFAZ TUDO (exceção interna = rollback): nenhum utilizador, registo ou entrada de
--     auditoria fica na base. Só fica a tabela temporária de resultados desta sessão.
--   * Step 18: se o script 12 foi executado, o passo 2 suspende DENTRO da transação as restrições
--     "…_sealed" (que exigem texto cifrado), para estes registos de teste em claro; o rollback
--     final repõe-nas. Este teste verifica o isolamento (RLS), não a cifragem (behaviour-12).
--
-- Como simula as sessões: exatamente como o PostgREST faz em cada pedido de uma app com
-- Supabase Auth — `SET LOCAL ROLE authenticated` (ou anon) e `request.jwt.claims` com o `sub`
-- do utilizador. auth.uid(), as políticas RLS, os GRANT e as chaves estrangeiras são os REAIS
-- do seu projeto: nada é simulado do lado da base. (Para testar também por HTTP, com sessões
-- reais de login, ver scripts/security/rls-http-check.mjs e o README.)
--
-- Resultado: 1.ª linha RESUMO; depois um passo por linha, com o esperado, o obtido e PASS/FALHA.
-- Se os utilizadores de teste não puderem ser criados (permissões em auth.users), o primeiro
-- passo falha com a mensagem do PostgreSQL e os restantes não correm.
-- =============================================================================

create temporary table if not exists aureon_rls_test_steps (
  seq integer primary key, actor text not null, kind text not null, label text not null, sql text not null);
create temporary table if not exists aureon_rls_test_results (
  seq integer, actor text, label text, expected text, obtained text, ok boolean);
truncate aureon_rls_test_steps, aureon_rls_test_results;

insert into aureon_rls_test_steps (seq, actor, kind, label, sql) values
  (1, 'postgres', 'count:0', 'preparação: os ids de teste não existem', 'select count(*) from auth.users where id in (''aaaaaaaa-0000-4000-8000-0000000000a1'', ''bbbbbbbb-0000-4000-8000-0000000000b2'')'),
  (2, 'postgres', 'ok', 'preparação: criar os utilizadores fictícios A e B (revertido no fim)', 'insert into auth.users (id, email, raw_user_meta_data) values (''aaaaaaaa-0000-4000-8000-0000000000a1'', ''rls-a@example.invalid'', ''{"full_name": "EJEMPLO A"}''), (''bbbbbbbb-0000-4000-8000-0000000000b2'', ''rls-b@example.invalid'', ''{"full_name": "EJEMPLO B"}''); do $sealed$ declare c record; begin for c in select conrelid::regclass::text as t, conname from pg_constraint where connamespace = ''public''::regnamespace and conname like ''%\_sealed'' loop execute format(''alter table %s drop constraint %I'', c.t, c.conname); end loop; end $sealed$'),
  (3, 'A', 'ok', 'A insere o próprio registo em user_devices (INSERT próprio permitido)', 'insert into public.user_devices (device_id, label) values (''rls-test-a'', ''EJEMPLO-FICTICIO'')'),
  (4, 'A', 'ok', 'A insere o próprio registo em accounts (INSERT próprio permitido)', 'insert into public.accounts (id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id) values (''10000000-0000-7000-8000-00000000000a'', ''EJEMPLO-FICTICIO Caja'', ''cash'', ''ARS'', 1000, ''active'', 1, now(), now(), ''rls-test-a''), (''20000000-0000-7000-8000-00000000000a'', ''EJEMPLO-FICTICIO Ahorro'', ''savings'', ''ARS'', 0, ''active'', 1, now(), now(), ''rls-test-a'')'),
  (5, 'A', 'ok', 'A insere o próprio registo em categories (INSERT próprio permitido)', 'insert into public.categories (id, name, type, is_default, is_active, rev, created_at, updated_at, device_id) values (''30000000-0000-7000-8000-00000000000a'', ''EJEMPLO Comida'', ''expense'', false, true, 1, now(), now(), ''rls-test-a'')'),
  (6, 'A', 'ok', 'A insere o próprio registo em cards (INSERT próprio permitido)', 'insert into public.cards (id, account_id, name, card_type, currency, status, rev, created_at, updated_at, device_id) values (''40000000-0000-7000-8000-00000000000a'', ''10000000-0000-7000-8000-00000000000a'', ''EJEMPLO Débito'', ''debit'', ''ARS'', ''active'', 1, now(), now(), ''rls-test-a'')'),
  (7, 'A', 'ok', 'A insere o próprio registo em recurrences (INSERT próprio permitido)', 'insert into public.recurrences (id, description, amount, currency, type, frequency, start_date, category_id, account_id, is_active, rev, created_at, updated_at, device_id) values (''50000000-0000-7000-8000-00000000000a'', ''EJEMPLO Alquiler'', 5000, ''ARS'', ''expense'', ''monthly'', ''2026-01-01'', ''30000000-0000-7000-8000-00000000000a'', ''10000000-0000-7000-8000-00000000000a'', true, 1, now(), now(), ''rls-test-a'')'),
  (8, 'A', 'ok', 'A insere o próprio registo em bills (INSERT próprio permitido)', 'insert into public.bills (id, name, category_id, amount, currency, due_date, account_id, status, recurrence_id, occurrence_date, rev, created_at, updated_at, device_id) values (''60000000-0000-7000-8000-00000000000a'', ''EJEMPLO Luz'', ''30000000-0000-7000-8000-00000000000a'', 3000, ''ARS'', ''2026-12-10'', ''10000000-0000-7000-8000-00000000000a'', ''pending'', ''50000000-0000-7000-8000-00000000000a'', ''2026-12-01'', 1, now(), now(), ''rls-test-a'')'),
  (9, 'A', 'ok', 'A insere o próprio registo em transactions (INSERT próprio permitido)', 'insert into public.transactions (id, type, description, amount, currency, category_id, account_id, date, status, rev, created_at, updated_at, device_id) values (''70000000-0000-7000-8000-00000000000a'', ''expense'', ''EJEMPLO-FICTICIO super'', 1234, ''ARS'', ''30000000-0000-7000-8000-00000000000a'', ''10000000-0000-7000-8000-00000000000a'', ''2026-11-20'', ''completed'', 1, now(), now(), ''rls-test-a'')'),
  (10, 'A', 'ok', 'A insere o próprio registo em budgets (INSERT próprio permitido)', 'insert into public.budgets (id, name, category_id, amount, currency, period, start_date, end_date, rev, created_at, updated_at, device_id) values (''80000000-0000-7000-8000-00000000000a'', ''EJEMPLO Nov'', ''30000000-0000-7000-8000-00000000000a'', 100000, ''ARS'', ''monthly'', ''2026-11-01'', ''2026-11-30'', 1, now(), now(), ''rls-test-a'')'),
  (11, 'A', 'ok', 'A insere o próprio registo em goals (INSERT próprio permitido)', 'insert into public.goals (id, name, kind, amount, initial_amount, currency, start_date, status, rev, created_at, updated_at, device_id) values (''90000000-0000-7000-8000-00000000000a'', ''EJEMPLO Fondo'', ''emergency'', 1000000, 0, ''ARS'', ''2026-01-01'', ''active'', 1, now(), now(), ''rls-test-a'')'),
  (12, 'A', 'ok', 'A insere o próprio registo em goal_contributions (INSERT próprio permitido)', 'insert into public.goal_contributions (id, goal_id, amount, currency, date, account_id, transaction_id, rev, created_at, updated_at, device_id) values (''c0000000-0000-7000-8000-00000000000a'', ''90000000-0000-7000-8000-00000000000a'', 1234, ''ARS'', ''2026-11-20'', ''10000000-0000-7000-8000-00000000000a'', ''70000000-0000-7000-8000-00000000000a'', 1, now(), now(), ''rls-test-a'')'),
  (13, 'A', 'ok', 'A insere o próprio registo em exchange_rate_sets (INSERT próprio permitido)', 'insert into public.exchange_rate_sets (id, name, kind, base) values (''rls-a'', ''EJEMPLO Propia'', ''custom'', ''ARS'')'),
  (14, 'A', 'ok', 'A insere o próprio registo em exchange_rate_quotes (INSERT próprio permitido)', 'insert into public.exchange_rate_quotes (rate_set_id, currency, mode, rate, quoted_at, source) values (''rls-a'', ''USD'', ''manual'', ''1450'', now(), ''manual'')'),
  (15, 'A', 'ok', 'A insere o próprio registo em backup_metadata (INSERT próprio permitido)', 'insert into public.backup_metadata (id, device_id, created_at, format, schema_version, encrypted) values (''d0000000-0000-7000-8000-00000000000a'', ''rls-test-a'', now(), ''pfm-export-json'', ''2.4.0'', false)'),
  (16, 'A', 'ok', 'A insere o próprio registo em sync_operations (INSERT próprio permitido)', 'insert into public.sync_operations (operation_id, device_id, entity, record_key, op, result, client_created_at) values (''e0000000-0000-7000-8000-00000000000a'', ''rls-test-a'', ''accounts'', ''10000000-0000-7000-8000-00000000000a'', ''create'', ''applied'', now())'),
  (17, 'B', 'ok', 'B insere o próprio registo em user_devices (INSERT próprio permitido)', 'insert into public.user_devices (device_id, label) values (''rls-test-b'', ''EJEMPLO-FICTICIO'')'),
  (18, 'B', 'ok', 'B insere o próprio registo em accounts (INSERT próprio permitido)', 'insert into public.accounts (id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id) values (''10000000-0000-7000-8000-00000000000b'', ''EJEMPLO-FICTICIO Caja'', ''cash'', ''ARS'', 1000, ''active'', 1, now(), now(), ''rls-test-b''), (''20000000-0000-7000-8000-00000000000b'', ''EJEMPLO-FICTICIO Ahorro'', ''savings'', ''ARS'', 0, ''active'', 1, now(), now(), ''rls-test-b'')'),
  (19, 'B', 'ok', 'B insere o próprio registo em categories (INSERT próprio permitido)', 'insert into public.categories (id, name, type, is_default, is_active, rev, created_at, updated_at, device_id) values (''30000000-0000-7000-8000-00000000000b'', ''EJEMPLO Comida'', ''expense'', false, true, 1, now(), now(), ''rls-test-b'')'),
  (20, 'B', 'ok', 'B insere o próprio registo em cards (INSERT próprio permitido)', 'insert into public.cards (id, account_id, name, card_type, currency, status, rev, created_at, updated_at, device_id) values (''40000000-0000-7000-8000-00000000000b'', ''10000000-0000-7000-8000-00000000000b'', ''EJEMPLO Débito'', ''debit'', ''ARS'', ''active'', 1, now(), now(), ''rls-test-b'')'),
  (21, 'B', 'ok', 'B insere o próprio registo em recurrences (INSERT próprio permitido)', 'insert into public.recurrences (id, description, amount, currency, type, frequency, start_date, category_id, account_id, is_active, rev, created_at, updated_at, device_id) values (''50000000-0000-7000-8000-00000000000b'', ''EJEMPLO Alquiler'', 5000, ''ARS'', ''expense'', ''monthly'', ''2026-01-01'', ''30000000-0000-7000-8000-00000000000b'', ''10000000-0000-7000-8000-00000000000b'', true, 1, now(), now(), ''rls-test-b'')'),
  (22, 'B', 'ok', 'B insere o próprio registo em bills (INSERT próprio permitido)', 'insert into public.bills (id, name, category_id, amount, currency, due_date, account_id, status, recurrence_id, occurrence_date, rev, created_at, updated_at, device_id) values (''60000000-0000-7000-8000-00000000000b'', ''EJEMPLO Luz'', ''30000000-0000-7000-8000-00000000000b'', 3000, ''ARS'', ''2026-12-10'', ''10000000-0000-7000-8000-00000000000b'', ''pending'', ''50000000-0000-7000-8000-00000000000b'', ''2026-12-01'', 1, now(), now(), ''rls-test-b'')'),
  (23, 'B', 'ok', 'B insere o próprio registo em transactions (INSERT próprio permitido)', 'insert into public.transactions (id, type, description, amount, currency, category_id, account_id, date, status, rev, created_at, updated_at, device_id) values (''70000000-0000-7000-8000-00000000000b'', ''expense'', ''EJEMPLO-FICTICIO super'', 1234, ''ARS'', ''30000000-0000-7000-8000-00000000000b'', ''10000000-0000-7000-8000-00000000000b'', ''2026-11-20'', ''completed'', 1, now(), now(), ''rls-test-b'')'),
  (24, 'B', 'ok', 'B insere o próprio registo em budgets (INSERT próprio permitido)', 'insert into public.budgets (id, name, category_id, amount, currency, period, start_date, end_date, rev, created_at, updated_at, device_id) values (''80000000-0000-7000-8000-00000000000b'', ''EJEMPLO Nov'', ''30000000-0000-7000-8000-00000000000b'', 100000, ''ARS'', ''monthly'', ''2026-11-01'', ''2026-11-30'', 1, now(), now(), ''rls-test-b'')'),
  (25, 'B', 'ok', 'B insere o próprio registo em goals (INSERT próprio permitido)', 'insert into public.goals (id, name, kind, amount, initial_amount, currency, start_date, status, rev, created_at, updated_at, device_id) values (''90000000-0000-7000-8000-00000000000b'', ''EJEMPLO Fondo'', ''emergency'', 1000000, 0, ''ARS'', ''2026-01-01'', ''active'', 1, now(), now(), ''rls-test-b'')'),
  (26, 'B', 'ok', 'B insere o próprio registo em goal_contributions (INSERT próprio permitido)', 'insert into public.goal_contributions (id, goal_id, amount, currency, date, account_id, transaction_id, rev, created_at, updated_at, device_id) values (''c0000000-0000-7000-8000-00000000000b'', ''90000000-0000-7000-8000-00000000000b'', 1234, ''ARS'', ''2026-11-20'', ''10000000-0000-7000-8000-00000000000b'', ''70000000-0000-7000-8000-00000000000b'', 1, now(), now(), ''rls-test-b'')'),
  (27, 'B', 'ok', 'B insere o próprio registo em exchange_rate_sets (INSERT próprio permitido)', 'insert into public.exchange_rate_sets (id, name, kind, base) values (''rls-b'', ''EJEMPLO Propia'', ''custom'', ''ARS'')'),
  (28, 'B', 'ok', 'B insere o próprio registo em exchange_rate_quotes (INSERT próprio permitido)', 'insert into public.exchange_rate_quotes (rate_set_id, currency, mode, rate, quoted_at, source) values (''rls-b'', ''USD'', ''manual'', ''1450'', now(), ''manual'')'),
  (29, 'B', 'ok', 'B insere o próprio registo em backup_metadata (INSERT próprio permitido)', 'insert into public.backup_metadata (id, device_id, created_at, format, schema_version, encrypted) values (''d0000000-0000-7000-8000-00000000000b'', ''rls-test-b'', now(), ''pfm-export-json'', ''2.4.0'', false)'),
  (30, 'B', 'ok', 'B insere o próprio registo em sync_operations (INSERT próprio permitido)', 'insert into public.sync_operations (operation_id, device_id, entity, record_key, op, result, client_created_at) values (''e0000000-0000-7000-8000-00000000000b'', ''rls-test-b'', ''accounts'', ''10000000-0000-7000-8000-00000000000b'', ''create'', ''applied'', now())'),
  (31, 'A', 'positive', 'A lê os próprios registos de profiles', 'select count(*) from public.profiles where id = auth.uid()'),
  (32, 'A', 'positive', 'A lê os próprios registos de user_preferences', 'select count(*) from public.user_preferences where user_id = auth.uid()'),
  (33, 'A', 'positive', 'A lê os próprios registos de user_devices', 'select count(*) from public.user_devices where user_id = auth.uid()'),
  (34, 'A', 'positive', 'A lê os próprios registos de exchange_rate_sets', 'select count(*) from public.exchange_rate_sets where user_id = auth.uid()'),
  (35, 'A', 'positive', 'A lê os próprios registos de exchange_rate_quotes', 'select count(*) from public.exchange_rate_quotes where user_id = auth.uid()'),
  (36, 'A', 'positive', 'A lê os próprios registos de accounts', 'select count(*) from public.accounts where user_id = auth.uid()'),
  (37, 'A', 'positive', 'A lê os próprios registos de categories', 'select count(*) from public.categories where user_id = auth.uid()'),
  (38, 'A', 'positive', 'A lê os próprios registos de cards', 'select count(*) from public.cards where user_id = auth.uid()'),
  (39, 'A', 'positive', 'A lê os próprios registos de recurrences', 'select count(*) from public.recurrences where user_id = auth.uid()'),
  (40, 'A', 'positive', 'A lê os próprios registos de bills', 'select count(*) from public.bills where user_id = auth.uid()'),
  (41, 'A', 'positive', 'A lê os próprios registos de transactions', 'select count(*) from public.transactions where user_id = auth.uid()'),
  (42, 'A', 'positive', 'A lê os próprios registos de budgets', 'select count(*) from public.budgets where user_id = auth.uid()'),
  (43, 'A', 'positive', 'A lê os próprios registos de goals', 'select count(*) from public.goals where user_id = auth.uid()'),
  (44, 'A', 'positive', 'A lê os próprios registos de goal_contributions', 'select count(*) from public.goal_contributions where user_id = auth.uid()'),
  (45, 'A', 'positive', 'A lê os próprios registos de audit_logs', 'select count(*) from public.audit_logs where user_id = auth.uid()'),
  (46, 'A', 'positive', 'A lê os próprios registos de sync_operations', 'select count(*) from public.sync_operations where user_id = auth.uid()'),
  (47, 'A', 'positive', 'A lê os próprios registos de backup_metadata', 'select count(*) from public.backup_metadata where user_id = auth.uid()'),
  (48, 'B', 'positive', 'B lê os próprios registos de profiles', 'select count(*) from public.profiles where id = auth.uid()'),
  (49, 'B', 'positive', 'B lê os próprios registos de user_preferences', 'select count(*) from public.user_preferences where user_id = auth.uid()'),
  (50, 'B', 'positive', 'B lê os próprios registos de user_devices', 'select count(*) from public.user_devices where user_id = auth.uid()'),
  (51, 'B', 'positive', 'B lê os próprios registos de exchange_rate_sets', 'select count(*) from public.exchange_rate_sets where user_id = auth.uid()'),
  (52, 'B', 'positive', 'B lê os próprios registos de exchange_rate_quotes', 'select count(*) from public.exchange_rate_quotes where user_id = auth.uid()'),
  (53, 'B', 'positive', 'B lê os próprios registos de accounts', 'select count(*) from public.accounts where user_id = auth.uid()'),
  (54, 'B', 'positive', 'B lê os próprios registos de categories', 'select count(*) from public.categories where user_id = auth.uid()'),
  (55, 'B', 'positive', 'B lê os próprios registos de cards', 'select count(*) from public.cards where user_id = auth.uid()'),
  (56, 'B', 'positive', 'B lê os próprios registos de recurrences', 'select count(*) from public.recurrences where user_id = auth.uid()'),
  (57, 'B', 'positive', 'B lê os próprios registos de bills', 'select count(*) from public.bills where user_id = auth.uid()'),
  (58, 'B', 'positive', 'B lê os próprios registos de transactions', 'select count(*) from public.transactions where user_id = auth.uid()'),
  (59, 'B', 'positive', 'B lê os próprios registos de budgets', 'select count(*) from public.budgets where user_id = auth.uid()'),
  (60, 'B', 'positive', 'B lê os próprios registos de goals', 'select count(*) from public.goals where user_id = auth.uid()'),
  (61, 'B', 'positive', 'B lê os próprios registos de goal_contributions', 'select count(*) from public.goal_contributions where user_id = auth.uid()'),
  (62, 'B', 'positive', 'B lê os próprios registos de audit_logs', 'select count(*) from public.audit_logs where user_id = auth.uid()'),
  (63, 'B', 'positive', 'B lê os próprios registos de sync_operations', 'select count(*) from public.sync_operations where user_id = auth.uid()'),
  (64, 'B', 'positive', 'B lê os próprios registos de backup_metadata', 'select count(*) from public.backup_metadata where user_id = auth.uid()'),
  (65, 'A', 'count:0', 'A tenta ler os registos de B em profiles → 0 linhas', 'select count(*) from public.profiles where id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (66, 'A', 'count:0', 'A tenta ler os registos de B em user_preferences → 0 linhas', 'select count(*) from public.user_preferences where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (67, 'A', 'count:0', 'A tenta ler os registos de B em user_devices → 0 linhas', 'select count(*) from public.user_devices where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (68, 'A', 'count:0', 'A tenta ler os registos de B em exchange_rate_sets → 0 linhas', 'select count(*) from public.exchange_rate_sets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (69, 'A', 'count:0', 'A tenta ler os registos de B em exchange_rate_quotes → 0 linhas', 'select count(*) from public.exchange_rate_quotes where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (70, 'A', 'count:0', 'A tenta ler os registos de B em accounts → 0 linhas', 'select count(*) from public.accounts where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (71, 'A', 'count:0', 'A tenta ler os registos de B em categories → 0 linhas', 'select count(*) from public.categories where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (72, 'A', 'count:0', 'A tenta ler os registos de B em cards → 0 linhas', 'select count(*) from public.cards where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (73, 'A', 'count:0', 'A tenta ler os registos de B em recurrences → 0 linhas', 'select count(*) from public.recurrences where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (74, 'A', 'count:0', 'A tenta ler os registos de B em bills → 0 linhas', 'select count(*) from public.bills where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (75, 'A', 'count:0', 'A tenta ler os registos de B em transactions → 0 linhas', 'select count(*) from public.transactions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (76, 'A', 'count:0', 'A tenta ler os registos de B em budgets → 0 linhas', 'select count(*) from public.budgets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (77, 'A', 'count:0', 'A tenta ler os registos de B em goals → 0 linhas', 'select count(*) from public.goals where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (78, 'A', 'count:0', 'A tenta ler os registos de B em goal_contributions → 0 linhas', 'select count(*) from public.goal_contributions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (79, 'A', 'count:0', 'A tenta ler os registos de B em audit_logs → 0 linhas', 'select count(*) from public.audit_logs where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (80, 'A', 'count:0', 'A tenta ler os registos de B em sync_operations → 0 linhas', 'select count(*) from public.sync_operations where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (81, 'A', 'count:0', 'A tenta ler os registos de B em backup_metadata → 0 linhas', 'select count(*) from public.backup_metadata where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (82, 'A', 'count:0', 'A não vê nenhuma linha alheia em nenhuma tabela (total)', 'select (select count(*) from public.user_preferences where user_id <> auth.uid()) + (select count(*) from public.user_devices where user_id <> auth.uid()) + (select count(*) from public.exchange_rate_sets where user_id <> auth.uid()) + (select count(*) from public.exchange_rate_quotes where user_id <> auth.uid()) + (select count(*) from public.accounts where user_id <> auth.uid()) + (select count(*) from public.categories where user_id <> auth.uid()) + (select count(*) from public.cards where user_id <> auth.uid()) + (select count(*) from public.recurrences where user_id <> auth.uid()) + (select count(*) from public.bills where user_id <> auth.uid()) + (select count(*) from public.transactions where user_id <> auth.uid()) + (select count(*) from public.budgets where user_id <> auth.uid()) + (select count(*) from public.goals where user_id <> auth.uid()) + (select count(*) from public.goal_contributions where user_id <> auth.uid()) + (select count(*) from public.audit_logs where user_id <> auth.uid()) + (select count(*) from public.sync_operations where user_id <> auth.uid()) + (select count(*) from public.backup_metadata where user_id <> auth.uid()) + (select count(*) from public.profiles where id <> auth.uid())'),
  (83, 'B', 'count:0', 'B tenta ler os registos de A em profiles → 0 linhas', 'select count(*) from public.profiles where id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (84, 'B', 'count:0', 'B tenta ler os registos de A em user_preferences → 0 linhas', 'select count(*) from public.user_preferences where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (85, 'B', 'count:0', 'B tenta ler os registos de A em user_devices → 0 linhas', 'select count(*) from public.user_devices where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (86, 'B', 'count:0', 'B tenta ler os registos de A em exchange_rate_sets → 0 linhas', 'select count(*) from public.exchange_rate_sets where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (87, 'B', 'count:0', 'B tenta ler os registos de A em exchange_rate_quotes → 0 linhas', 'select count(*) from public.exchange_rate_quotes where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (88, 'B', 'count:0', 'B tenta ler os registos de A em accounts → 0 linhas', 'select count(*) from public.accounts where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (89, 'B', 'count:0', 'B tenta ler os registos de A em categories → 0 linhas', 'select count(*) from public.categories where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (90, 'B', 'count:0', 'B tenta ler os registos de A em cards → 0 linhas', 'select count(*) from public.cards where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (91, 'B', 'count:0', 'B tenta ler os registos de A em recurrences → 0 linhas', 'select count(*) from public.recurrences where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (92, 'B', 'count:0', 'B tenta ler os registos de A em bills → 0 linhas', 'select count(*) from public.bills where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (93, 'B', 'count:0', 'B tenta ler os registos de A em transactions → 0 linhas', 'select count(*) from public.transactions where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (94, 'B', 'count:0', 'B tenta ler os registos de A em budgets → 0 linhas', 'select count(*) from public.budgets where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (95, 'B', 'count:0', 'B tenta ler os registos de A em goals → 0 linhas', 'select count(*) from public.goals where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (96, 'B', 'count:0', 'B tenta ler os registos de A em goal_contributions → 0 linhas', 'select count(*) from public.goal_contributions where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (97, 'B', 'count:0', 'B tenta ler os registos de A em audit_logs → 0 linhas', 'select count(*) from public.audit_logs where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (98, 'B', 'count:0', 'B tenta ler os registos de A em sync_operations → 0 linhas', 'select count(*) from public.sync_operations where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (99, 'B', 'count:0', 'B tenta ler os registos de A em backup_metadata → 0 linhas', 'select count(*) from public.backup_metadata where user_id = ''aaaaaaaa-0000-4000-8000-0000000000a1'''),
  (100, 'B', 'count:0', 'B não vê nenhuma linha alheia em nenhuma tabela (total)', 'select (select count(*) from public.user_preferences where user_id <> auth.uid()) + (select count(*) from public.user_devices where user_id <> auth.uid()) + (select count(*) from public.exchange_rate_sets where user_id <> auth.uid()) + (select count(*) from public.exchange_rate_quotes where user_id <> auth.uid()) + (select count(*) from public.accounts where user_id <> auth.uid()) + (select count(*) from public.categories where user_id <> auth.uid()) + (select count(*) from public.cards where user_id <> auth.uid()) + (select count(*) from public.recurrences where user_id <> auth.uid()) + (select count(*) from public.bills where user_id <> auth.uid()) + (select count(*) from public.transactions where user_id <> auth.uid()) + (select count(*) from public.budgets where user_id <> auth.uid()) + (select count(*) from public.goals where user_id <> auth.uid()) + (select count(*) from public.goal_contributions where user_id <> auth.uid()) + (select count(*) from public.audit_logs where user_id <> auth.uid()) + (select count(*) from public.sync_operations where user_id <> auth.uid()) + (select count(*) from public.backup_metadata where user_id <> auth.uid()) + (select count(*) from public.profiles where id <> auth.uid())'),
  (101, 'A', 'affected:0', 'A tenta alterar um registo de B em profiles → 0 linhas', 'update public.profiles set full_name = ''INVADIDO'' where id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (102, 'A', 'affected:0', 'A tenta alterar um registo de B em user_preferences → 0 linhas', 'update public.user_preferences set timezone = ''UTC'' where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (103, 'A', 'affected:0', 'A tenta alterar um registo de B em user_devices → 0 linhas', 'update public.user_devices set label = ''INVADIDO'' where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (104, 'A', 'affected:0', 'A tenta alterar um registo de B em exchange_rate_sets → 0 linhas', 'update public.exchange_rate_sets set name = ''INVADIDO'' where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (105, 'A', 'affected:0', 'A tenta alterar um registo de B em exchange_rate_quotes → 0 linhas', 'update public.exchange_rate_quotes set source = ''INVADIDO'' where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (106, 'A', 'affected:0', 'A tenta alterar um registo de B em accounts → 0 linhas', 'update public.accounts set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (107, 'A', 'affected:0', 'A tenta alterar um registo de B em categories → 0 linhas', 'update public.categories set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (108, 'A', 'affected:0', 'A tenta alterar um registo de B em cards → 0 linhas', 'update public.cards set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (109, 'A', 'affected:0', 'A tenta alterar um registo de B em recurrences → 0 linhas', 'update public.recurrences set description = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (110, 'A', 'affected:0', 'A tenta alterar um registo de B em bills → 0 linhas', 'update public.bills set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (111, 'A', 'affected:0', 'A tenta alterar um registo de B em transactions → 0 linhas', 'update public.transactions set description = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (112, 'A', 'affected:0', 'A tenta alterar um registo de B em budgets → 0 linhas', 'update public.budgets set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (113, 'A', 'affected:0', 'A tenta alterar um registo de B em goals → 0 linhas', 'update public.goals set name = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (114, 'A', 'affected:0', 'A tenta alterar um registo de B em goal_contributions → 0 linhas', 'update public.goal_contributions set description = ''INVADIDO'', rev = rev + 1 where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (115, 'A', 'denied:42501', 'A tenta alterar audit_logs (sem UPDATE para clientes) → recusado', 'update public.audit_logs set user_id = user_id where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (116, 'A', 'denied:42501', 'A tenta alterar sync_operations (sem UPDATE para clientes) → recusado', 'update public.sync_operations set user_id = user_id where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (117, 'A', 'denied:42501', 'A tenta alterar backup_metadata (sem UPDATE para clientes) → recusado', 'update public.backup_metadata set user_id = user_id where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (118, 'A', 'denied:42501', 'A tenta apagar em profiles (sem DELETE para clientes) → recusado', 'delete from public.profiles where id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (119, 'A', 'denied:42501', 'A tenta apagar em user_preferences (sem DELETE para clientes) → recusado', 'delete from public.user_preferences where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (120, 'A', 'affected:0', 'A tenta apagar um registo de B em user_devices → 0 linhas', 'delete from public.user_devices where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (121, 'A', 'affected:0', 'A tenta apagar um registo de B em exchange_rate_sets → 0 linhas', 'delete from public.exchange_rate_sets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (122, 'A', 'affected:0', 'A tenta apagar um registo de B em exchange_rate_quotes → 0 linhas', 'delete from public.exchange_rate_quotes where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (123, 'A', 'affected:0', 'A tenta apagar um registo de B em accounts → 0 linhas', 'delete from public.accounts where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (124, 'A', 'affected:0', 'A tenta apagar um registo de B em categories → 0 linhas', 'delete from public.categories where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (125, 'A', 'affected:0', 'A tenta apagar um registo de B em cards → 0 linhas', 'delete from public.cards where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (126, 'A', 'affected:0', 'A tenta apagar um registo de B em recurrences → 0 linhas', 'delete from public.recurrences where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (127, 'A', 'affected:0', 'A tenta apagar um registo de B em bills → 0 linhas', 'delete from public.bills where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (128, 'A', 'affected:0', 'A tenta apagar um registo de B em transactions → 0 linhas', 'delete from public.transactions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (129, 'A', 'affected:0', 'A tenta apagar um registo de B em budgets → 0 linhas', 'delete from public.budgets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (130, 'A', 'affected:0', 'A tenta apagar um registo de B em goals → 0 linhas', 'delete from public.goals where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (131, 'A', 'affected:0', 'A tenta apagar um registo de B em goal_contributions → 0 linhas', 'delete from public.goal_contributions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (132, 'A', 'denied:42501', 'A tenta apagar em audit_logs (sem DELETE para clientes) → recusado', 'delete from public.audit_logs where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (133, 'A', 'denied:42501', 'A tenta apagar em sync_operations (sem DELETE para clientes) → recusado', 'delete from public.sync_operations where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (134, 'A', 'affected:0', 'A tenta apagar um registo de B em backup_metadata → 0 linhas', 'delete from public.backup_metadata where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (135, 'A', 'denied:42501', 'A tenta inserir em user_devices com o user_id de B → recusado pela RLS', 'insert into public.user_devices (user_id, device_id) values (''bbbbbbbb-0000-4000-8000-0000000000b2'', ''falso'')'),
  (136, 'A', 'denied:42501', 'A tenta inserir em accounts com o user_id de B → recusado pela RLS', 'insert into public.accounts (id, user_id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000001'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', ''cash'', ''ARS'', 0, ''active'', 1, now(), now(), ''x'')'),
  (137, 'A', 'denied:42501', 'A tenta inserir em categories com o user_id de B → recusado pela RLS', 'insert into public.categories (id, user_id, name, type, is_default, is_active, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000002'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', ''expense'', false, true, 1, now(), now(), ''x'')'),
  (138, 'A', 'denied:42501', 'A tenta inserir em cards com o user_id de B → recusado pela RLS', 'insert into public.cards (id, user_id, account_id, name, card_type, currency, status, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000003'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''10000000-0000-7000-8000-00000000000b'', ''x'', ''debit'', ''ARS'', ''active'', 1, now(), now(), ''x'')'),
  (139, 'A', 'denied:42501', 'A tenta inserir em recurrences com o user_id de B → recusado pela RLS', 'insert into public.recurrences (id, user_id, description, amount, currency, type, frequency, start_date, account_id, is_active, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000004'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', 1, ''ARS'', ''expense'', ''monthly'', ''2026-01-01'', ''10000000-0000-7000-8000-00000000000b'', true, 1, now(), now(), ''x'')'),
  (140, 'A', 'denied:42501', 'A tenta inserir em bills com o user_id de B → recusado pela RLS', 'insert into public.bills (id, user_id, name, amount, currency, due_date, status, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000005'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', 1, ''ARS'', ''2026-12-01'', ''pending'', 1, now(), now(), ''x'')'),
  (141, 'A', 'denied:42501', 'A tenta inserir em transactions com o user_id de B → recusado pela RLS', 'insert into public.transactions (id, user_id, type, description, amount, currency, account_id, date, status, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000006'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''expense'', ''x'', 1, ''ARS'', ''10000000-0000-7000-8000-00000000000b'', ''2026-11-20'', ''completed'', 1, now(), now(), ''x'')'),
  (142, 'A', 'denied:42501', 'A tenta inserir em budgets com o user_id de B → recusado pela RLS', 'insert into public.budgets (id, user_id, name, amount, currency, period, start_date, end_date, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000007'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', 1, ''ARS'', ''monthly'', ''2026-11-01'', ''2026-11-30'', 1, now(), now(), ''x'')'),
  (143, 'A', 'denied:42501', 'A tenta inserir em goals com o user_id de B → recusado pela RLS', 'insert into public.goals (id, user_id, name, kind, amount, initial_amount, currency, start_date, status, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000008'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''x'', ''other'', 1, 0, ''ARS'', ''2026-01-01'', ''active'', 1, now(), now(), ''x'')'),
  (144, 'A', 'denied:42501', 'A tenta inserir em goal_contributions com o user_id de B → recusado pela RLS', 'insert into public.goal_contributions (id, user_id, goal_id, amount, currency, date, rev, created_at, updated_at, device_id) values (''f0000000-0000-7000-8000-000000000009'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''90000000-0000-7000-8000-00000000000b'', 1, ''ARS'', ''2026-11-20'', 1, now(), now(), ''x'')'),
  (145, 'A', 'denied:42501', 'A tenta inserir em exchange_rate_sets com o user_id de B → recusado pela RLS', 'insert into public.exchange_rate_sets (user_id, id, name, kind, base) values (''bbbbbbbb-0000-4000-8000-0000000000b2'', ''falso'', ''x'', ''custom'', ''ARS'')'),
  (146, 'A', 'denied:42501', 'A tenta inserir em exchange_rate_quotes com o user_id de B → recusado pela RLS', 'insert into public.exchange_rate_quotes (user_id, rate_set_id, currency, mode, rate, quoted_at, source) values (''bbbbbbbb-0000-4000-8000-0000000000b2'', ''rls-b'', ''EUR'', ''manual'', ''1'', now(), ''manual'')'),
  (147, 'A', 'denied:42501', 'A tenta inserir em backup_metadata com o user_id de B → recusado pela RLS', 'insert into public.backup_metadata (id, user_id, device_id, created_at, format, schema_version, encrypted) values (''f0000000-0000-7000-8000-00000000000a'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''rls-test-b'', now(), ''pfm-export-json'', ''2.4.0'', false)'),
  (148, 'A', 'denied:42501', 'A tenta inserir em sync_operations com o user_id de B → recusado pela RLS', 'insert into public.sync_operations (operation_id, user_id, device_id, entity, record_key, op, result, client_created_at) values (''f0000000-0000-7000-8000-00000000000b'', ''bbbbbbbb-0000-4000-8000-0000000000b2'', ''rls-test-b'', ''accounts'', ''x'', ''create'', ''applied'', now())'),
  (149, 'A', 'denied:42501', 'A tenta criar um perfil para B → recusado', 'insert into public.profiles (id) values (''bbbbbbbb-0000-4000-8000-0000000000b2'')'),
  (150, 'A', 'denied:42501', 'A tenta criar preferências para B → recusado', 'insert into public.user_preferences (user_id) values (''bbbbbbbb-0000-4000-8000-0000000000b2'')'),
  (151, 'A', 'denied:42501', 'A tenta escrever na auditoria em nome de B → recusado', 'insert into public.audit_logs (user_id, table_name, record_key, action) values (''bbbbbbbb-0000-4000-8000-0000000000b2'', ''accounts'', ''x'', ''insert'')'),
  (152, 'A', 'denied:23503', 'A tenta criar transação na conta de B → recusado pela chave composta', 'insert into public.transactions (id, type, description, amount, currency, account_id, date, status, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000001'', ''expense'', ''x'', 1, ''ARS'', ''10000000-0000-7000-8000-00000000000b'', ''2026-11-20'', ''completed'', 1, now(), now(), ''x'')'),
  (153, 'A', 'denied:23503', 'A tenta criar transação com a categoria de B → recusado pela chave composta', 'insert into public.transactions (id, type, description, amount, currency, category_id, account_id, date, status, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000002'', ''expense'', ''x'', 1, ''ARS'', ''30000000-0000-7000-8000-00000000000b'', ''10000000-0000-7000-8000-00000000000a'', ''2026-11-20'', ''completed'', 1, now(), now(), ''x'')'),
  (154, 'A', 'denied:23503', 'A tenta criar transação com o cartão de B → recusado pela chave composta', 'insert into public.transactions (id, type, description, amount, currency, account_id, card_id, date, status, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000003'', ''expense'', ''x'', 1, ''ARS'', ''10000000-0000-7000-8000-00000000000a'', ''40000000-0000-7000-8000-00000000000b'', ''2026-11-20'', ''completed'', 1, now(), now(), ''x'')'),
  (155, 'A', 'denied:23503', 'A tenta criar transferência para a conta de B → recusado pela chave composta', 'insert into public.transactions (id, type, description, amount, currency, account_id, destination_account_id, date, status, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000004'', ''transfer'', ''x'', 1, ''ARS'', ''10000000-0000-7000-8000-00000000000a'', ''10000000-0000-7000-8000-00000000000b'', ''2026-11-20'', ''completed'', 1, now(), now(), ''x'')'),
  (156, 'A', 'denied:23503', 'A tenta criar cartão na conta de B → recusado pela chave composta', 'insert into public.cards (id, account_id, name, card_type, currency, status, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000005'', ''10000000-0000-7000-8000-00000000000b'', ''x'', ''debit'', ''ARS'', ''active'', 1, now(), now(), ''x'')'),
  (157, 'A', 'denied:23503', 'A tenta criar contribuição na meta de B → recusado pela chave composta', 'insert into public.goal_contributions (id, goal_id, amount, currency, date, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000006'', ''90000000-0000-7000-8000-00000000000b'', 1, ''ARS'', ''2026-11-20'', 1, now(), now(), ''x'')'),
  (158, 'A', 'denied:23503', 'A tenta criar contribuição ligada à transação de B → recusado pela chave composta', 'insert into public.goal_contributions (id, goal_id, amount, currency, date, transaction_id, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000007'', ''90000000-0000-7000-8000-00000000000a'', 1, ''ARS'', ''2026-11-20'', ''70000000-0000-7000-8000-00000000000b'', 1, now(), now(), ''x'')'),
  (159, 'A', 'denied:23503', 'A tenta criar conta doméstica com a recorrência de B → recusado pela chave composta', 'insert into public.bills (id, name, amount, currency, due_date, status, recurrence_id, occurrence_date, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000008'', ''x'', 1, ''ARS'', ''2026-12-01'', ''pending'', ''50000000-0000-7000-8000-00000000000b'', ''2026-12-01'', 1, now(), now(), ''x'')'),
  (160, 'A', 'denied:23503', 'A tenta criar orçamento na categoria de B → recusado pela chave composta', 'insert into public.budgets (id, name, category_id, amount, currency, period, start_date, end_date, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-000000000009'', ''x'', ''30000000-0000-7000-8000-00000000000b'', 1, ''ARS'', ''monthly'', ''2026-11-01'', ''2026-11-30'', 1, now(), now(), ''x'')'),
  (161, 'A', 'denied:23503', 'A tenta criar subcategoria de uma categoria de B → recusado pela chave composta', 'insert into public.categories (id, name, type, parent_id, is_default, is_active, rev, created_at, updated_at, device_id) values (''f1000000-0000-7000-8000-00000000000a'', ''x'', ''expense'', ''30000000-0000-7000-8000-00000000000b'', false, true, 1, now(), now(), ''x'')'),
  (162, 'A', 'denied:23503', 'A tenta criar cotação na configuração de taxa de B → recusado pela chave composta', 'insert into public.exchange_rate_quotes (rate_set_id, currency, mode, rate, quoted_at, source) values (''rls-b'', ''EUR'', ''manual'', ''1'', now(), ''manual'')'),
  (163, 'A', 'denied:23503', 'A tenta criar operação de sincronização no dispositivo de B → recusado pela chave composta', 'insert into public.sync_operations (operation_id, device_id, entity, record_key, op, result, client_created_at) values (''f1000000-0000-7000-8000-00000000000b'', ''rls-test-b'', ''accounts'', ''x'', ''create'', ''applied'', now())'),
  (164, 'A', 'denied:23503', 'A tenta criar backup no dispositivo de B → recusado pela chave composta', 'insert into public.backup_metadata (id, device_id, created_at, format, schema_version, encrypted) values (''f1000000-0000-7000-8000-00000000000c'', ''rls-test-b'', now(), ''pfm-export-json'', ''2.4.0'', false)'),
  (165, 'A', 'denied:23503', 'A tenta mudar a sua transação para a conta de B → recusado pela chave composta', 'update public.transactions set account_id = ''10000000-0000-7000-8000-00000000000b'', rev = rev + 1 where id = ''70000000-0000-7000-8000-00000000000a'''),
  (166, 'postgres', 'ok', 'preparação: verificar a FK diferida das preferências de imediato', 'set constraints public.user_preferences_active_rate_set_fk immediate'),
  (167, 'A', 'denied:23503', 'A tenta apontar as suas preferências para a configuração de taxa de B → recusado', 'update public.user_preferences set active_rate_set_id = ''rls-b'' where user_id = auth.uid()'),
  (168, 'anon', 'denied:42501', 'sem sessão (anon): ler profiles → recusado', 'select count(*) from public.profiles'),
  (169, 'anon', 'denied:42501', 'sem sessão (anon): ler user_preferences → recusado', 'select count(*) from public.user_preferences'),
  (170, 'anon', 'denied:42501', 'sem sessão (anon): ler user_devices → recusado', 'select count(*) from public.user_devices'),
  (171, 'anon', 'denied:42501', 'sem sessão (anon): ler exchange_rate_sets → recusado', 'select count(*) from public.exchange_rate_sets'),
  (172, 'anon', 'denied:42501', 'sem sessão (anon): ler exchange_rate_quotes → recusado', 'select count(*) from public.exchange_rate_quotes'),
  (173, 'anon', 'denied:42501', 'sem sessão (anon): ler accounts → recusado', 'select count(*) from public.accounts'),
  (174, 'anon', 'denied:42501', 'sem sessão (anon): ler categories → recusado', 'select count(*) from public.categories'),
  (175, 'anon', 'denied:42501', 'sem sessão (anon): ler cards → recusado', 'select count(*) from public.cards'),
  (176, 'anon', 'denied:42501', 'sem sessão (anon): ler recurrences → recusado', 'select count(*) from public.recurrences'),
  (177, 'anon', 'denied:42501', 'sem sessão (anon): ler bills → recusado', 'select count(*) from public.bills'),
  (178, 'anon', 'denied:42501', 'sem sessão (anon): ler transactions → recusado', 'select count(*) from public.transactions'),
  (179, 'anon', 'denied:42501', 'sem sessão (anon): ler budgets → recusado', 'select count(*) from public.budgets'),
  (180, 'anon', 'denied:42501', 'sem sessão (anon): ler goals → recusado', 'select count(*) from public.goals'),
  (181, 'anon', 'denied:42501', 'sem sessão (anon): ler goal_contributions → recusado', 'select count(*) from public.goal_contributions'),
  (182, 'anon', 'denied:42501', 'sem sessão (anon): ler audit_logs → recusado', 'select count(*) from public.audit_logs'),
  (183, 'anon', 'denied:42501', 'sem sessão (anon): ler sync_operations → recusado', 'select count(*) from public.sync_operations'),
  (184, 'anon', 'denied:42501', 'sem sessão (anon): ler backup_metadata → recusado', 'select count(*) from public.backup_metadata'),
  (185, 'anon', 'denied:42501', 'sem sessão (anon): inserir uma conta → recusado', 'insert into public.accounts (id, user_id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id) values (''f2000000-0000-7000-8000-000000000001'', ''aaaaaaaa-0000-4000-8000-0000000000a1'', ''x'', ''cash'', ''ARS'', 0, ''active'', 1, now(), now(), ''x'')'),
  (186, 'nosub', 'count:0', 'token authenticated sem identidade (sem sub): não vê nenhuma conta', 'select count(*) from public.accounts'),
  (187, 'nosub', 'denied:42501', 'token authenticated sem identidade: não insere', 'insert into public.accounts (id, name, account_type, currency, initial_balance, status, rev, created_at, updated_at, device_id) values (''f2000000-0000-7000-8000-000000000002'', ''x'', ''cash'', ''ARS'', 0, ''active'', 1, now(), now(), ''x'')'),
  (188, 'A', 'denied:42501', 'A tenta mudar o id do próprio perfil → recusado', 'update public.profiles set id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' where id = auth.uid()'),
  (189, 'A', 'denied:42501', 'A tenta mudar o próprio username (não editável pelo cliente) → recusado', 'update public.profiles set username = ''outro'' where id = auth.uid()'),
  (190, 'A', 'denied:42501', 'A tenta ler contact_email (fora do GRANT) → recusado', 'select contact_email from public.profiles'),
  (191, 'A', 'denied:42501', 'A tenta passar a sua conta para B (user_id) → recusado', 'update public.accounts set user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' where user_id = auth.uid()'),
  (192, 'A', 'denied:42501', 'A tenta mudar o user_id das suas preferências → recusado', 'update public.user_preferences set user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'''),
  (193, 'A', 'denied:42501', 'A tenta mudar server_updated_at/created_at → recusado', 'update public.accounts set created_at = now() where user_id = auth.uid()'),
  (194, 'A', 'denied:42501', 'A tenta chamar initialize_user (SECURITY DEFINER) → recusado', 'select public.initialize_user(''bbbbbbbb-0000-4000-8000-0000000000b2'', ''{}''::jsonb)'),
  (195, 'A', 'denied:42501', 'A tenta alterar a própria linha em auth.users (email, metadados, papel) → recusado', 'update auth.users set email = ''outro@example.invalid'' where id = auth.uid()'),
  (196, 'A', 'ok', 'A tenta conceder-se TRUNCATE (o PostgreSQL ignora: não é dono)', 'grant truncate on public.accounts to authenticated'),
  (197, 'A', 'count:0', '… e continua sem TRUNCATE', 'select count(*) from (select 1 where has_table_privilege(''authenticated'', ''public.accounts'', ''truncate'')) x'),
  (198, 'A', 'denied:42501', 'A tenta desativar a RLS → recusado', 'alter table public.accounts disable row level security'),
  (199, 'A', 'denied:42501', 'A tenta criar uma política permissiva → recusado', 'create policy x on public.accounts for select to authenticated using (true)'),
  (200, 'A', 'positive', 'A vê a sua auditoria (só metadados)', 'select count(*) from public.audit_logs where user_id = auth.uid()'),
  (201, 'A', 'count:0', 'a auditoria nunca guarda valores (sem nomes, descrições nem importes)', 'select count(*) from public.audit_logs a where a::text ~ ''(EJEMPLO|1234|INVADIDO)'''),
  (202, 'postgres', 'count:0', 'no fim: nenhum registo de B foi alterado por A', 'select (select count(*) from public.accounts where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' and name = ''INVADIDO'') + (select count(*) from public.transactions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' and description = ''INVADIDO'') + (select count(*) from public.profiles where id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' and full_name = ''INVADIDO'') + (select count(*) from public.user_devices where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' and label = ''INVADIDO'')'),
  (203, 'postgres', 'count:15', 'no fim: os 15 registos de teste de B continuam lá', 'select (select count(*) from public.accounts where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.categories where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.cards where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.recurrences where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.bills where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.transactions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.budgets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.goals where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.goal_contributions where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.user_devices where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.backup_metadata where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.sync_operations where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.exchange_rate_quotes where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'') + (select count(*) from public.exchange_rate_sets where user_id = ''bbbbbbbb-0000-4000-8000-0000000000b2'' and id = ''rls-b'')');

do $$
declare
  v_step record;
  v_seq integer[] := '{}';
  v_actor text[] := '{}';
  v_label text[] := '{}';
  v_expected text[] := '{}';
  v_obtained text[] := '{}';
  v_ok boolean[] := '{}';
  v_count bigint;
  v_rows bigint;
  v_state text;
  v_msg text;
  v_got text;
  v_pass boolean;
  v_stop boolean := false;
  v_user text;
begin
  begin
    for v_step in select * from aureon_rls_test_steps order by seq loop
      exit when v_stop;
      -- Sessão do passo (como o PostgREST): papel + claims do JWT
      execute 'reset role';
      v_user := case v_step.actor when 'A' then 'aaaaaaaa-0000-4000-8000-0000000000a1' when 'B' then 'bbbbbbbb-0000-4000-8000-0000000000b2' else null end;
      perform set_config('request.jwt.claim.sub', coalesce(v_user, ''), true);
      perform set_config('request.jwt.claims',
        case v_step.actor
          when 'postgres' then ''
          when 'anon' then '{"role": "anon"}'
          when 'nosub' then '{"role": "authenticated"}'
          else json_build_object('sub', v_user, 'role', 'authenticated', 'aud', 'authenticated')::text end, true);
      if v_step.actor in ('A', 'B', 'nosub') then execute 'set local role authenticated';
      elsif v_step.actor = 'anon' then execute 'set local role anon';
      end if;

      v_state := null; v_msg := null; v_count := null; v_rows := null;
      begin
        if v_step.kind like 'count:%' or v_step.kind = 'positive' then
          execute v_step.sql into v_count;
        else
          execute v_step.sql;
          get diagnostics v_rows = row_count;
        end if;
      exception when others then
        v_state := sqlstate; v_msg := sqlerrm;
      end;

      if v_step.kind = 'ok' then
        v_pass := v_state is null;
        v_got := coalesce(v_state || ' ' || v_msg, 'ok');
        if not v_pass and v_step.actor = 'postgres' then v_stop := true; end if;
      elsif v_step.kind = 'positive' then
        v_pass := v_state is null and v_count > 0;
        v_got := coalesce(v_state || ' ' || v_msg, v_count::text || ' linhas');
      elsif v_step.kind like 'count:%' then
        v_pass := v_state is null and v_count = split_part(v_step.kind, ':', 2)::bigint;
        v_got := coalesce(v_state || ' ' || v_msg, v_count::text);
      elsif v_step.kind like 'affected:%' then
        v_pass := v_state is null and v_rows = split_part(v_step.kind, ':', 2)::bigint;
        v_got := coalesce(v_state || ' ' || v_msg, v_rows::text || ' linhas afetadas');
      else -- denied:<sqlstate>
        v_pass := v_state = split_part(v_step.kind, ':', 2);
        v_got := coalesce(v_state || ' ' || v_msg, 'EXECUTOU (' || coalesce(v_rows, 0) || ' linhas)');
      end if;

      v_seq := v_seq || v_step.seq;
      v_actor := v_actor || v_step.actor;
      v_label := v_label || v_step.label;
      v_expected := v_expected || case
        when v_step.kind = 'ok' then 'executa'
        when v_step.kind = 'positive' then '> 0 linhas'
        when v_step.kind like 'count:%' then split_part(v_step.kind, ':', 2)
        when v_step.kind like 'affected:%' then split_part(v_step.kind, ':', 2) || ' linhas afetadas'
        when v_step.kind = 'denied:42501' then 'recusado (42501: RLS/privilégio)'
        when v_step.kind = 'denied:23503' then 'recusado (23503: chave estrangeira composta)'
        else v_step.kind end;
      v_obtained := v_obtained || left(v_got, 300);
      v_ok := v_ok || v_pass;
    end loop;
    -- Desfaz TUDO o que os passos gravaram (utilizadores, registos, auditoria).
    raise exception using errcode = 'P0001', message = 'aureon_rls_rollback';
  exception when raise_exception then
    if sqlerrm <> 'aureon_rls_rollback' then raise; end if;
  end;
  execute 'reset role';
  insert into aureon_rls_test_results (seq, actor, label, expected, obtained, ok)
  select * from unnest(v_seq, v_actor, v_label, v_expected, v_obtained, v_ok);
end $$;

select 0 as seq, 'RESUMO' as actor,
       count(*) || ' passos' as label,
       case when count(*) = 203 and bool_and(ok) then 'todos PASS' else count(*) filter (where not ok) || ' FALHAS de ' || count(*) end as expected,
       (select count(*) from auth.users where id in ('aaaaaaaa-0000-4000-8000-0000000000a1', 'bbbbbbbb-0000-4000-8000-0000000000b2'))::text
         || ' utilizadores de teste na base (esperado 0: tudo revertido)' as obtained,
       case when count(*) = 203 and bool_and(ok)
                 and not exists (select 1 from auth.users where id in ('aaaaaaaa-0000-4000-8000-0000000000a1', 'bbbbbbbb-0000-4000-8000-0000000000b2')) then 'PASS' else 'FALHA' end as resultado
from aureon_rls_test_results
union all
select seq, actor, label, expected, obtained, case when ok then 'PASS' else 'FALHA' end
from aureon_rls_test_results
order by seq;
