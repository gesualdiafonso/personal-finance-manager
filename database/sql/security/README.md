# AUREON — Segurança da base: Row Level Security (Step 15)

Estes scripts aplicam a autorização do AUREON **dentro do PostgreSQL**: cada utilizador só lê, cria, altera e apaga os seus próprios dados, seja qual for o caminho do pedido (app, API REST, GraphQL, RPC). **És tu que os executas, um a um, no SQL Editor do Supabase.** Nada é aplicado pela app, por CLI ou por CI.

Foram validados num PostgreSQL 16 **local e descartável**, nos dois ambientes de emulação do Step 13 (um deles com `postgres` sem superutilizador e `auth.users` de outro dono, como no Supabase). O teste de isolamento com dois utilizadores passou nos dois ambientes (203/203). **Não foram executados em nenhum projeto Supabase.** Relatório: [docs/database/RLS-TEST-REPORT.md](../../../docs/database/RLS-TEST-REPORT.md). Arquitetura e matriz: [docs/database/RLS.md](../../../docs/database/RLS.md).

## 1. Antes de começar

- Step 13 aplicado (`database/sql/01`–`07`) e `08_verification.sql` com **0 com erro**.
- O `09_profile_access.sql` (Step 14) é opcional. Estes scripts mantêm as suas duas políticas com os mesmos nomes, por isso funcionam com ou sem ele.
- Recomendado: fazer primeiro num projeto de **desenvolvimento** e só depois em produção.
- Não precisas da palavra-passe da base, da chave secreta nem da `service_role`.

## 2. Ordem exata

| # | Ficheiro | Escreve? | O que faz | Deves ver |
| --- | --- | --- | --- | --- |
| 1 | `00_security_preflight.sql` | Não | Confirma tabelas, RLS, `auth.uid()`, papéis e que não há políticas desconhecidas | Todas as linhas `OK`/`INFO` |
| 2 | `01_rls_audit.sql` | Não | Fotografia do estado atual (RLS, políticas, privilégios, FKs) | Antes: 0 políticas (ou 2 em `profiles`), nenhum privilégio |
| 3 | `02_profiles_policies.sql` | Sim | Políticas de `profiles`, `user_preferences`, `user_devices`, `exchange_rate_sets`, `exchange_rate_quotes` | 5 linhas, RLS `ativa`, operações listadas |
| 4 | `03_financial_policies.sql` | Sim | 4 políticas em cada uma das 9 tabelas financeiras | 9 linhas, `DELETE, INSERT, SELECT, UPDATE` |
| 5 | `04_system_policies.sql` | Sim | `audit_logs` (só leitura), `sync_operations` (ler/inserir), `backup_metadata` (ler/inserir/apagar) | 3 linhas |
| 6 | `05_relationship_security.sql` | Não | Verifica as 21 chaves estrangeiras compostas (relações só dentro do mesmo utilizador) | 21 linhas `isolada por user_id` |
| 7 | `06_permissions_hardening.sql` | Sim | **Abre a base à app**: privilégios mínimos para `authenticated`, nada para `anon` | 17 linhas; coluna `anon` sempre vazia |
| 8 | `07_views_functions_audit.sql` | Não | Views, funções SECURITY DEFINER, funções expostas por RPC, triggers | Nenhuma linha `ALERTA` |
| 9 | `08_security_verification.sql` | Não | Verificação exata de tudo (169 verificações) | 1.ª linha `RESUMO … todas OK … 0 com erro` |
| 10 | `99_isolation_tests_rollback.sql` | **Nada fica gravado** | Teste com dois utilizadores fictícios, 203 passos, **revertido no fim** | 1.ª linha `RESUMO … todos PASS … 0 utilizadores de teste na base … PASS` |

Como executar cada um: SQL Editor → **New query** → colar **um só** ficheiro → ler o cabeçalho → **Run** → confirmar o resultado → seguinte. **Nunca coles a coleção inteira.**

Os scripts 02–04 sozinhos não abrem nada: sem os GRANT do 06, `authenticated` continua sem acesso. Por isso podes parar entre scripts sem expor nada. Se o 06 parar com "Esperadas 58 políticas", falta um dos scripts 02–04.

Também podes voltar a correr o `08` do Step 13 (`database/sql/08_verification.sql`): continua a dar 0 erros, porque aceita as políticas `aureon_*_own` e recusa qualquer outra.

## 3. Repetir, recuperar, reverter

- **Repetir:** 02, 03, 04 e 06 são idempotentes (recriam exatamente o mesmo estado). 00, 01, 05, 07, 08 e 99 só leem.
- **Um script parou:** cada script corre numa transação e nada foi alterado. A mensagem diz o que falta. A causa mais provável é uma política criada à mão: remove-a e corre de novo.
- **Alguém mudou privilégios à mão:** o 08 mostra `FALHA`. Correr de novo o **06** repõe o desenho.
- **Não voltes a correr o `07_rls_enablement.sql` do Step 13:** ele aborta quando existem políticas, e nesse caso não muda nada.
- **Reverter tudo** (volta ao estado fechado do Step 13). Faz isto só se precisares, no SQL Editor:
  ```sql
  begin;
  revoke all on table public.profiles, public.user_preferences, public.user_devices, public.exchange_rate_sets,
    public.exchange_rate_quotes, public.accounts, public.categories, public.cards, public.recurrences, public.bills,
    public.transactions, public.budgets, public.goals, public.goal_contributions, public.audit_logs,
    public.sync_operations, public.backup_metadata from anon, authenticated;
  do $$ declare r record; begin
    for r in select tablename, policyname from pg_policies where schemaname = 'public' and policyname like 'aureon\_%\_own' loop
      execute format('drop policy %I on public.%I', r.policyname, r.tablename);
    end loop; end $$;
  commit;
  ```
  A RLS fica ativa e a app volta a não ter acesso às tabelas. O perfil na nuvem do Step 14 também deixa de funcionar até voltares a aplicar o 09 ou o Step 15.

## 4. Testar o isolamento no teu projeto

1. **SQL Editor** (recomendado, 1 minuto): corre o `99_isolation_tests_rollback.sql`. Cria os utilizadores A e B (`@example.invalid`) e os registos de cada um, tenta os 10 cenários de ataque e **desfaz tudo no fim**. Usa os teus `auth.uid()`, políticas, GRANT e chaves estrangeiras reais, com o papel e o JWT simulados exatamente como o PostgREST faz em cada pedido. Se a 1.ª linha não disser `PASS`, procura as linhas `FALHA`.
2. **HTTP, com sessões reais de login** (opcional): cria duas contas de teste na tua app (emails teus, verificados) e corre, no teu computador:
   ```bash
   SUPABASE_URL=https://<ref>.supabase.co SUPABASE_PUBLISHABLE_KEY=sb_publishable_… \
   RLS_TEST_A_EMAIL=… RLS_TEST_A_PASSWORD=… RLS_TEST_B_EMAIL=… RLS_TEST_B_PASSWORD=… \
   node scripts/security/rls-http-check.mjs --confirm-test-accounts
   ```
   O script entra como A e como B pelo Supabase Auth e ataca pela API pública com a chave publicável. Cria só registos com ids fictícios e apaga-os no fim. Recusa chaves privilegiadas. As passwords ficam só no teu terminal.

## 5. Checklist — a segurança está mesmo aplicada no Supabase?

- [ ] `00_security_preflight.sql`: tudo `OK`.
- [ ] 02, 03, 04, 05, 06 executados por esta ordem, sem erros.
- [ ] `07_views_functions_audit.sql`: nenhuma linha `ALERTA`.
- [ ] `08_security_verification.sql`: `RESUMO … todas OK … 0 com erro`.
- [ ] `99_isolation_tests_rollback.sql`: `RESUMO … todos PASS … PASS`.
- [ ] Dashboard → **Database → Tables** (ou **Authentication → Policies**): as 17 tabelas mostram "RLS enabled" e as políticas `aureon_…_own`; nenhuma outra.
- [ ] Dashboard → **Advisors → Security Advisor**: sem avisos de RLS desativada, políticas permissivas ou funções expostas nestas tabelas.
- [ ] Dashboard → **Project Settings → Data API**: expor só o schema `public`. Se não usas GraphQL, desligar o **pg_graphql** (Database → Extensions).
- [ ] Dashboard → **Project Settings → API Keys**: a chave secreta nunca saiu do servidor. Se alguma vez foi partilhada (num chat, num email, no Git), **rodá-la**.
- [ ] (Opcional) `scripts/security/rls-http-check.mjs` com duas contas de teste: tudo `PASS`.
