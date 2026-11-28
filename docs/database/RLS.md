# Row Level Security do AUREON (Step 15)

Estado: scripts **preparados e validados localmente** (PostgreSQL 16, dois ambientes de emulação). **Por executar pelo utilizador** no SQL Editor do Supabase: [database/sql/security/README.md](../../database/sql/security/README.md). Testes e vulnerabilidades: [RLS-TEST-REPORT.md](RLS-TEST-REPORT.md).

## 1. Princípio

A autorização vive **na base**, não na app. Nenhum utilizador acede aos dados de outro, venha o pedido da app, da API REST (PostgREST), do GraphQL ou de uma chamada RPC, e mesmo que o frontend seja manipulado. Há quatro camadas, e cada uma, sozinha, já bloqueia o acesso cruzado:

| Camada | Onde | O que garante |
| --- | --- | --- |
| **GRANT** | security/06 | `anon` não tem nada. `authenticated` só tem as operações e colunas de que a app precisa. Sem GRANT, nem a política chega a ser avaliada |
| **Políticas RLS** | security/02–04 | Cada operação só vale para linhas em que o dono é `auth.uid()` (do JWT assinado pelo Supabase Auth). `WITH CHECK` recusa `user_id` alheio enviado pelo cliente |
| **Chaves estrangeiras compostas** | Step 13 (05), verificadas em security/05 | Uma referência só pode apontar para um registo do mesmo utilizador. É necessário porque as verificações de FK **ignoram** a RLS |
| **Triggers de integridade** | Step 13 (06) | `id`, `user_id` e `created_at` são imutáveis, `rev` tem de crescer e a auditoria é escrita só pelo servidor |

Regras de desenho:
- todas as políticas são `TO authenticated` e usam `(select auth.uid()) = <dono>`;
- nunca há `USING (true)`, `WITH CHECK (true)`, políticas para `anon`/`public` ou políticas "globais";
- não se usa `FORCE ROW LEVEL SECURITY`: o dono (`postgres`) tem de continuar a escrever através das duas funções SECURITY DEFINER do Step 13 (auditoria e registo de utilizadores), e nenhum cliente é dono de tabelas;
- `(select auth.uid())`, em vez de `auth.uid()` direto, é a forma recomendada pelo Supabase: é avaliada uma vez por consulta e não linha a linha.

## 2. Políticas por tabela (58)

Nome de cada política: `aureon_<tabela>_<operação>_own`. Condição: `(select auth.uid()) = <dono>` em `USING` (SELECT, UPDATE, DELETE) e em `WITH CHECK` (INSERT, UPDATE).

| Tabela | Dono | SELECT | INSERT | UPDATE | DELETE | Porquê a falta de alguma operação |
| --- | --- | :-: | :-: | :-: | :-: | --- |
| `profiles` | `id` | ✓ | — | ✓ | — | O perfil é criado pelo trigger do registo e apagado em cascata com a conta |
| `user_preferences` | `user_id` | ✓ | — | ✓ | — | Igual: uma linha por utilizador, criada pelo trigger |
| `user_devices` | `user_id` | ✓ | ✓ | ✓ | ✓ | — |
| `exchange_rate_sets` | `user_id` | ✓ | ✓ | ✓ | ✓ | — |
| `exchange_rate_quotes` | `user_id` | ✓ | ✓ | ✓ | ✓ | — |
| `accounts`, `categories`, `cards`, `recurrences`, `bills`, `transactions`, `budgets`, `goals`, `goal_contributions` | `user_id` | ✓ | ✓ | ✓ | ✓ | — |
| `audit_logs` | `user_id` | ✓ | — | — | — | Escrita só pelo trigger `audit_row_change` (SECURITY DEFINER). O cliente nunca a altera |
| `sync_operations` | `user_id` | ✓ | ✓ | — | — | Registo de idempotência, só de acréscimo |
| `backup_metadata` | `user_id` | ✓ | ✓ | — | ✓ | Metadados imutáveis depois de criados |

A ausência de política numa operação equivale a **recusa**. O brief pedia políticas para as quatro operações; onde uma operação não deve vir do cliente, a escolha foi recusá-la (menor privilégio) e documentar o motivo aqui.

## 3. Matriz de permissões

| Tabela | `anon` | `authenticated` (tabela) | `authenticated` (colunas) | `service_role` |
| --- | --- | --- | --- | --- |
| 9 financeiras | nada | SELECT, INSERT, DELETE | UPDATE em todas exceto `id`, `user_id`, `created_at`, `server_updated_at` | tudo (servidor, ignora a RLS) |
| `exchange_rate_sets` | nada | SELECT, INSERT, DELETE | UPDATE `name, kind, base, deleted_at` | tudo |
| `exchange_rate_quotes` | nada | SELECT, INSERT, DELETE | UPDATE `rate, quoted_at, source` (a chave não muda) | tudo |
| `user_devices` | nada | SELECT, INSERT, DELETE | UPDATE `label, last_seen_at, revoked_at` | tudo |
| `user_preferences` | nada | SELECT | UPDATE nas preferências (não `user_id`, `rev`, datas do servidor) | tudo |
| `profiles` | nada | — | SELECT `id, username, full_name, phone, country, region, created_at, updated_at` · UPDATE `full_name, phone, country, region` | tudo |
| `audit_logs` | nada | SELECT | — | tudo |
| `sync_operations` | nada | SELECT, INSERT | — | tudo |
| `backup_metadata` | nada | SELECT, INSERT, DELETE | — | tudo |
| `audit_logs_id_seq` | nada | nada | — | uso |

Nunca há TRUNCATE, REFERENCES nem TRIGGER para clientes. Os mesmos dados de UPDATE estão no cabeçalho e nos GRANT de [06_permissions_hardening.sql](../../database/sql/security/06_permissions_hardening.sql). A verificação exata está no 08, e há também testes estáticos em `tests/unit/database-security.test.ts`.

`service_role` ignora a RLS por desenho do Supabase. Só pode existir no servidor (CI, scripts de administração) e **nunca** no frontend: o guard de build e o guard de artefactos (Step 12) recusam-no.

## 4. Relações protegidas (21 chaves compostas)

| De | Para |
| --- | --- |
| `transactions` | `accounts` (origem e destino), `categories`, `cards`, `bills`, `recurrences` |
| `cards` | `accounts` |
| `recurrences` | `accounts`, `categories` |
| `bills` | `accounts`, `categories`, `recurrences` |
| `budgets` | `categories` |
| `categories` | `categories` (pai) |
| `goal_contributions` | `goals`, `accounts`, `transactions` |
| `exchange_rate_quotes` | `exchange_rate_sets` |
| `user_preferences` | `exchange_rate_sets` (configuração ativa, FK diferida) |
| `sync_operations`, `backup_metadata` | `user_devices` |

Todas têm a forma `(user_id, x_id) → tabela (user_id, id)`. Como a política obriga `user_id = auth.uid()`, A só consegue referir registos seus. Isto é garantido pela base, mesmo que a RLS fosse retirada. Não há oráculo de existência: a referência a um id de B falha da mesma forma quer esse id exista quer não. As faturas de cartão ainda não existem no esquema; quando existirem, seguem a mesma regra.

## 5. Funções, triggers e views auditados

| Objeto | Segurança | Clientes podem executar? | Observações |
| --- | --- | --- | --- |
| `audit_row_change()` | SECURITY DEFINER, `search_path=''` | Não | Escreve só metadados (tabela, chave, ação, nomes de colunas) em `audit_logs`; nunca valores |
| `initialize_user(uuid, jsonb)` | SECURITY DEFINER, `search_path=''` | Não | Chamada só pelo trigger de registo |
| `handle_new_user()` | SECURITY DEFINER, `search_path=''` | Não | Trigger em `auth.users` |
| 14 funções de trigger (`protect_financial_row`, `enforce_*_refs`, `touch_*`, `set_server_updated_at`, …) | INVOKER | Não (os triggers não precisam de EXECUTE) | Correm com o utilizador: as leituras que fazem veem só as linhas dele, e a FK composta é a verificação final |
| 5 funções puras (`currency_minor_digits`, `conversion_amount`, `has_no_card_number`, `budget_period_is_valid`, `array_is_distinct`) | INVOKER, sem acesso a dados | `authenticated` sim (necessário às CHECK) | Expostas por RPC, mas inofensivas |
| Views | — | — | Nenhuma. Qualquer view futura em `public` tem de ter `security_invoker = true`; o 07 marca-a como ALERTA e o 08 falha |

Privilégios por omissão: o Supabase concede EXECUTE a `anon`/`authenticated` em todas as funções novas de `public`. O 06 retira essa concessão automática, por isso uma futura função SECURITY DEFINER não fica exposta por RPC sem um GRANT explícito.

## 6. Configuração PostgreSQL / Supabase envolvida

- RLS ativa (`relrowsecurity`) nas 17 tabelas; FORCE desligado (§1).
- `auth.uid()` lê o `sub` do JWT que o PostgREST coloca em `request.jwt.claims`. O papel (`anon`/`authenticated`) vem do claim `role` desse JWT, que é assinado pelo Supabase Auth, por isso um cliente não o consegue forjar.
- O papel `authenticator` do PostgREST muda para `anon` ou `authenticated` em cada pedido. A app nunca usa `service_role`.
- Schema exposto pela Data API: `public`. O GraphQL (`pg_graphql`), se estiver ativo, respeita os mesmos GRANT e a mesma RLS. Recomenda-se desligá-lo se não for usado.

## 7. Limitações conhecidas

- **Não executado num projeto Supabase real.** A validação foi local (motor PostgreSQL real, papéis e RLS reais, emulação mínima de `auth`). A prova no teu projeto é o `99_isolation_tests_rollback.sql` e, por HTTP, o `scripts/security/rls-http-check.mjs`.
- **A app ainda não grava dados financeiros no Supabase.** A sincronização é o Step 16/17. O Step 15 deixa a base pronta e fechada a acessos cruzados. Hoje só o perfil (Step 14) usa a base.
- **Oráculo de existência por UUID** (risco baixo, V-06 no relatório): as chaves primárias `id` são globais, por isso inserir um `id` que já existe noutra conta devolve "duplicado". Isso revela que esse UUID existe, mas nenhum dado. Os ids são UUIDv7 aleatórios. Fica para rever no desenho da sincronização.
- **EXECUTE de PUBLIC por omissão** (global do PostgreSQL) não foi alterado, para não mexer noutros schemas. O 08 garante que nenhuma função de `public` é executável por `anon`.
- O `07_rls_enablement.sql` do Step 13 não deve voltar a correr depois do Step 15: aborta sem alterar nada.
