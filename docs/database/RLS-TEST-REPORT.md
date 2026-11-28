# Step 15 — Relatório de testes de isolamento e de vulnerabilidades

Executado em 2026-11-28, em PostgreSQL 16.15 **local**, nos dois ambientes de emulação do Step 13:
- **cluster A:** `postgres` superutilizador;
- **cluster B:** `postgres` sem superutilizador e `auth.users` de outro dono, como no Supabase.

Cada ambiente correu dois caminhos: Step 15 com o 09 do Step 14 já aplicado, e Step 15 diretamente sobre o Step 13. **Nenhum SQL foi executado no Supabase.** Utilizadores e dados são fictícios (EJEMPLO-FICTICIO, `@example.invalid`).

## 1. Como os testes simulam sessões (e porque não são *mocks*)

Em cada pedido de uma app com Supabase Auth, o PostgREST valida o JWT e executa `SET LOCAL ROLE authenticated` (ou `anon`) e `request.jwt.claims = <claims do token>`. O teste faz exatamente isso antes de cada passo. A partir daí, tudo é o PostgreSQL real a decidir: `auth.uid()`, políticas, GRANT, chaves estrangeiras e triggers. Não se simula nenhuma decisão de autorização.

| Camada | Coberta por | Estado |
| --- | --- | --- |
| Motor PostgreSQL (RLS, GRANT, FK) | `security/99` + `run-security-local.sh`, local | **Executado: PASS** |
| O mesmo, no teu projeto Supabase | `security/99` no SQL Editor (revertido no fim) | Preparado. Corre-o tu (README §4) |
| HTTP com sessões reais de login (Supabase Auth + Data API) | `scripts/security/rls-http-check.mjs` | Preparado, **não executado** (não há projeto real nem PostgREST aqui) |

## 2. Plano de testes com dois utilizadores (`security/99`, 203 passos)

| # | Cenário pedido | Passos | Resultado esperado | Local |
| --- | --- | --- | --- | --- |
| — | Preparação: A e B criam os **seus** registos em todas as tabelas, cada um com a sua sessão (prova que o INSERT próprio funciona) | 30 | executa | PASS |
| 1 | A consulta os próprios registos (17 tabelas) | 17 | > 0 linhas | PASS |
| 2 | B consulta os próprios registos | 17 | > 0 linhas | PASS |
| 3 | A tenta consultar os registos de B (por dono, por id, total) | 18 | 0 linhas | PASS |
| 4 | B tenta consultar os registos de A | 18 | 0 linhas | PASS |
| 5 | A tenta modificar registos de B | 17 | 0 linhas afetadas (ou recusa onde não há UPDATE) | PASS |
| 6 | A tenta eliminar registos de B | 17 | 0 linhas afetadas (ou recusa onde não há DELETE) | PASS |
| 7 | A tenta inserir com o `user_id` de B (14 tabelas, mais perfil, preferências e auditoria) | 17 | recusado (42501) | PASS |
| 8 | Ligar registos próprios a registos de B: transação na conta, categoria e cartão de B, transferência para a conta de B, cartão, contribuição, conta doméstica, orçamento, subcategoria, cotação, sincronização, backup, mudar a conta de uma transação, preferências → taxa de B | 15 | recusado (23503, FK composta) | PASS |
| 9 | Sem sessão (`anon`) a ler as 17 tabelas e a inserir; token `authenticated` sem `sub` | 20 | recusado / 0 linhas | PASS |
| 10 | Mudar identificador ou privilégios: `profiles.id`, `username`, ler `contact_email`, `accounts.user_id`, `user_preferences.user_id`, `created_at`, chamar `initialize_user`, alterar a própria linha em `auth.users`, autoconceder TRUNCATE (ignorado), desativar a RLS, criar uma política permissiva | 12 | recusado / sem efeito | PASS |
| — | Auditoria: A vê a sua, e a auditoria não contém valores | 2 | > 0 / 0 | PASS |
| — | No fim: nenhum registo de B foi alterado; os 15 registos de B estão lá | 2 | 0 / 15 | PASS |
| — | Depois do teste: utilizadores de teste na base | 1 | 0 (tudo revertido) | PASS |

Resultado: **203/203 PASS** em cada ambiente e caminho (4 execuções completas). Nenhum resíduo ficou: 0 utilizadores, 0 registos, 0 entradas de auditoria.

## 3. Restantes verificações locais (`database/tests/run-security-local.sh`)

| Verificação | Resultado |
| --- | --- |
| `security/00` sem `ERRO`; `01` corre só em leitura | PASS |
| `02`–`06` aplicados; `07` sem `ALERTA` | PASS |
| `security/08`: 169 verificações | **todas OK** |
| `08_verification.sql` do Step 13 depois do Step 15: 189 verificações | **0 com erro** |
| Repetir 02–06 e o 09 do Step 14 (idempotência) | 08 continua todo OK |
| **Injeção de falhas:** política `USING (true)` criada à mão | O 08 falha; o 99 deteta a leitura cruzada que ela abre; o 03 recusa correr sem alterar nada |
| **Injeção de falhas:** `SELECT` para `anon` e `UPDATE` de tabela para `authenticated` | O 08 falha; correr o 06 de novo repõe o desenho (08 OK) |
| **Injeção de falhas:** view sem `security_invoker` | O 07 marca ALERTA; o 08 falha |
| Script de reversão do README §3 | Volta ao estado do Step 13 (08 do Step 13 OK); reaplicar 02–06 → 08 OK |
| Suíte do Step 13 (`run-local.sh`), nos dois clusters | Continua verde (53/53, 09 15/15, 08 0 erros) |

Testes estáticos (CI, sem base): `tests/unit/database-security.test.ts`. Confirma que as 58 políticas são exatamente a matriz desenhada, que cada operação permitida tem política e GRANT e nada mais, que o UPDATE nunca chega a colunas de identidade ou do servidor, que não há atalhos permissivos, e que o 08 espera o mesmo que os scripts criam.

## 4. Vulnerabilidades auditadas

| Id | Tipo | Gravidade | Situação encontrada | Correção / estado |
| --- | --- | --- | --- | --- |
| V-01 | Funções com privilégios excessivos | Média | O Supabase concede por omissão EXECUTE a `anon` e `authenticated` em **funções novas** de `public`. Uma futura função SECURITY DEFINER ficaria exposta em `/rest/v1/rpc` sem ninguém dar por isso | **Corrigido** (06: privilégios por omissão revogados para funções; 07 e 08 verificam que nenhuma função é executável por `anon` e só as 5 puras por `authenticated`) |
| V-02 | Política permissiva / acesso horizontal | Alta (preventiva) | As políticas permissivas combinam-se com OR: uma política "de desenvolvimento" (`USING (true)`) anularia todo o isolamento | **Corrigido**: 02–04 abortam perante qualquer política desconhecida; o 08 exige o conjunto exato; testado por injeção |
| V-03 | IDOR por referência (FK ignora a RLS) | Alta | Verificações de FK correm sem RLS: com FKs simples, A poderia ligar registos seus aos de B | **Já mitigado no Step 13** (21 FKs compostas); verificado pelo 05/08; 15 ataques testados, todos recusados |
| V-04 | Manipulação de `user_id` | Alta | Um cliente pode enviar `user_id` de outra pessoa | **Corrigido**: `WITH CHECK ((select auth.uid()) = user_id)` em INSERT e UPDATE; testado em 17 tabelas |
| V-05 | Escalada / mudança de dono | Média | Passar um registo a outro utilizador, ou mudar `id`/`created_at` | **Corrigido**: UPDATE só por coluna (sem `id`, `user_id`, `created_at`, `server_updated_at`) + triggers do Step 13; testado |
| V-06 | IDOR — oráculo de existência | Baixa | As chaves primárias `id` são globais: inserir um UUID que já existe noutra conta devolve "duplicado" e revela que o UUID existe (nenhum dado) | **Aceite e documentado**: UUIDv7 com 74 bits aleatórios; nenhum endpoint lista ids alheios. A rever no desenho da sincronização (Step 16/17) |
| V-07 | Exposição de dados por views | Info | Não existem views | Regra para o futuro (`security_invoker`), verificada pelo 07/08 |
| V-08 | SECURITY DEFINER | Info | 3 funções, todas com `search_path=''`, sem EXECUTE para clientes, sem entrada controlada pelo cliente além da linha do trigger | Auditado, sem alterações |
| V-09 | Permissões indevidas | Média | Antes do Step 15 não havia nenhuma (base fechada). O risco era abrir demais | 06 parte de um estado limpo (REVOKE ALL) e concede o mínimo; 08 exato; testado por injeção |
| V-10 | SQL injection | Info | O único SQL dinâmico são triggers com `format('%I')` sobre argumentos fixos no DDL; o PostgREST é parametrizado; a app não monta SQL | Sem ação |
| V-11 | Exposição por endpoints da app | Info | `/api/auth/session` (só identidade do próprio, sem tokens), `/api/health/supabase` (sem dados), Server Actions do perfil (sessão do próprio + RLS) | Sem ação; a base recusa mesmo que o endpoint falhe |
| V-12 | Dependência de validação no frontend | Info | Toda a autorização está na base (RLS + GRANT + FK); o frontend não decide nada sobre posse | Coberto pelos testes 3–10 |
| V-13 | GRANT silencioso | Baixa | Um GRANT feito por quem não é dono dá só um aviso, não um erro | Testado: não dá nenhum privilégio |
| V-14 | EXECUTE global de PUBLIC em funções | Baixa (residual) | Revogar o default global afetaria outros schemas | Não alterado de propósito; o 08 garante que nenhuma função de `public` é executável por `anon` |
| V-15 | Exposição da chave `service_role`/secreta | **Alta (manual)** | Uma chave secreta foi partilhada fora do servidor (numa conversa) | **Ação tua:** rodar a chave em Project Settings → API Keys. A app não a usa e o build recusa-a em variáveis públicas |
| V-16 | GraphQL / Data API | Baixa (manual) | `pg_graphql` respeita os mesmos GRANT e RLS, mas aumenta a superfície | Recomendado desligar se não for usado (checklist do README) |

## 5. Como repetir

```bash
# Local (PostgreSQL descartável; recusa PGHOST com "supabase")
PGHOST=/tmp/pgsupa PGPORT=55433 database/tests/run-security-local.sh
AUREON_SKIP_09=1 PGHOST=/tmp/pgsupa PGPORT=55433 database/tests/run-security-local.sh
npx vitest run tests/unit/database-security.test.ts
```

No Supabase: siga [database/sql/security/README.md](../../database/sql/security/README.md) §2, §4 e §5.
