# Step 16 — Relatório de testes (Supabase como fonte única de verdade)

Data: 2026-11-28. Todos os resultados abaixo foram obtidos numa **extração limpa** do `AUREON-FINAL-RELEASE.zip` (`npm ci` → verificações). Nenhum SQL foi executado no Supabase; nenhum projeto real foi usado. Dados sempre fictícios (EJEMPLO-FICTICIO).

## Resultados

| Verificação | Comando | Resultado |
| --- | --- | --- |
| Dependências, ESLint, TypeScript strict, tokens, JSON Schemas, dados, migrações, changeset | `npm run check` | OK |
| Testes unitários e de integração | `npm test` (dentro do `check`) | **560 passaram** (47 ficheiros) |
| Build de produção sem Supabase (mostra o ecrã de configuração) | `npm run build` + `npm run guard:artifacts` | OK; 700 ficheiros sem dados nem chaves |
| Build de produção em modo Supabase (servidor falso) | `npm run build:e2e:supabase` + guard | OK; 699 ficheiros sem dados nem chaves |
| E2E — todos os módulos, desktop 1440×900 e iPhone 390×844, dados no servidor falso | `npm run test:e2e` | **103 passaram**, 2 ignorados (testes só-desktop/só-telemóvel) |
| E2E — fluxos de autenticação e migração (servidor vazio por teste) | `npm run test:e2e:supabase` | **16 passaram** |
| SQL Step 13 + 09 (dois clusters PostgreSQL 16 locais) | `database/tests/run-local.sh` | OK; 08: 189 verificações, 0 erros |
| SQL Step 15 + 10 (dois clusters) | `database/tests/run-security-local.sh` | OK; `security/08`: 169 verificações; isolamento: 203/203; `behaviour-10`: 22/22 |

## Cobertura pedida (§8 do brief)

| Requisito | Onde |
| --- | --- |
| Autenticação Supabase | `tests/integration/supabase-auth.test.ts` (cliente real contra GoTrue falso), `cloud-auth-ui.test.tsx`, `tests/e2e/auth.spec.ts`, `tests/e2e-supabase/` |
| CRUD | `data-session.test.ts` (criar, editar, cancelar, apagar → servidor), `supabase-auth.test.ts` (Server Actions → PostgREST/RPC falsos), E2E de todos os módulos |
| Isolamento entre utilizadores | `data-session.test.ts`, `supabase-auth.test.ts` (outro utilizador não lê, não toma ids, não altera nem apaga), `cloud-auth-ui.test.tsx` |
| RLS | PostgreSQL real: `security/99` (203 passos A/B), `behaviour-10.sql` (dono forçado, `anon` recusado, `insert_if_absent` entre utilizadores). Os testes com o servidor falso **não** contam como prova de RLS |
| Deteção de dados antigos | `legacy-migration.test.ts` (base vazia, sem dono, própria, de outro utilizador, "não são meus") |
| Migração com sucesso | `legacy-migration.test.ts`, `cloud-auth-ui.test.tsx`, E2E `supabase-auth.spec.ts` |
| Recuperação de falha | rede a meio do envio, interrupção depois do envio, falha na verificação — dados locais intactos, mensagem, nova tentativa |
| Sem duplicados | retomar, repetir e migrar uma cópia restaurada → mesmo número de registos |
| Verificação | comparação campo a campo; id ocupado por outra conta → falha e nada é apagado |
| Isolamento da cache | trocar de utilizador apaga a cópia anterior; nenhuma base IndexedDB criada |
| Logout e limpeza | sem sessão não há acesso a dados; cópia em memória apagada |
| Falha de rede | escrita recusada sem alterar nada; carregamento inicial → ecrã de erro com Reintentar |
| Integridade financeira | ida e volta de todos os registos de exemplo (mapeamento e HTTP real do cliente), somas por moeda, unidades mínimas, conversões, datas e relações |

## Testes retirados ou substituídos

- `auth-service.test.ts`, `auth-ui.test.tsx`, `identity-binding.test.ts`: testavam a conta local e a ligação identidade ↔ base local, **removidas** no Step 16. Os testes do verificador PBKDF2 passaram para `legacy-migration.test.ts`.
- `cloud-auth-ui.test.tsx`: reescrito para o Step 16 (dados na nuvem, migração, erro de dados).
- `supabase-browser.test.tsx`: removido o bloco "login local inalterado".
- Testes de páginas que liam a `outbox` passaram a verificar o servidor (a alteração chegou com o `rev` certo).
- E2E: a suíte principal corre agora sobre o build em modo Supabase; os testes de "funciona offline com dados" passaram a verificar que **nenhum dado** é mostrado sem rede.

## Limitações

- O PostgREST real não foi exercitado: a camada HTTP é testada contra o servidor falso dos testes, com o `@supabase/supabase-js` real; a função 10 e as políticas são testadas em PostgreSQL real.
- Teste HTTP de RLS contra PostgREST (`scripts/security/rls-http-check.mjs`): preparado no Step 15, não executado nesta máquina.
