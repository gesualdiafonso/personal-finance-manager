# Step 17 — Relatório de testes (motor de sincronização)

Data: 2026-11-29. Resultados obtidos numa **extração limpa** do `AUREON-FINAL-RELEASE.zip` (`npm ci` → verificações). Nenhum SQL foi executado no Supabase; nenhum projeto real foi usado. Dados sempre fictícios.

## Resultados

| Verificação | Comando | Resultado |
| --- | --- | --- |
| Dependências, ESLint, TypeScript strict, guardas, schemas, dados | `npm run check` | OK |
| Testes unitários e de integração | `npm test` (dentro do `check`) | **599 passaram** (49 ficheiros) |
| Build sem Supabase + guarda de artefactos | `npm run build` + `guard:artifacts` | OK (702 ficheiros sem dados nem chaves) |
| Build em modo Supabase + guarda | `npm run build:e2e:supabase` + guarda | OK (701 ficheiros) |
| E2E — todos os módulos, desktop e iPhone (inclui sincronização offline e entre dispositivos) | `npm run test:e2e` | **105 passaram**, 2 ignorados (só desktop/só telemóvel) |
| E2E — autenticação e migração | `npm run test:e2e:supabase` | **16 passaram** |
| SQL Step 13 + 09 (2 clusters PostgreSQL 16) | `run-local.sh` | OK (08: 189 verificações) |
| SQL Step 15 + 10 + 11 (2 clusters) | `run-security-local.sh` | OK — `security/08` 169 verificações depois do 11; isolamento 203/203; behaviour-10 22/22; **behaviour-11 27/27** |
| Pull real do PostgreSQL → mapeamento da app | verificação manual pontual | linhas de `aureon_sync_pull` (conta, categoria, transação com conversão, preferências, perfil) mapeadas com valores exatos |

## Cobertura pedida (§12 do brief)

| Requisito | Onde |
| --- | --- |
| Sincronização inicial | `sync-engine.test.ts` (carregamento, cursor, cópia cifrada) |
| CREATE/UPDATE/DELETE | `sync-engine.test.ts`, `data-session.test.ts`, `supabase-auth.test.ts` (cliente real → RPC), E2E de todos os módulos |
| Fila offline | `sync-engine.test.ts` (metadados exigidos, payload cifrado, ordem), `sync.spec.ts` (E2E) |
| Reconexão automática | evento `online` → envio (`sync-engine.test.ts`, `cloud-auth-ui.test.tsx`, `sync.spec.ts`) |
| Prevenção de duplicados | resposta perdida, pedidos repetidos e concorrentes, reenvio do mesmo `operation_id` (fake, cliente real e PostgreSQL) |
| Recuperação de sincronização interrompida | grupo aplicado mas não retirado da fila → retomado sem duplicar |
| Retry e backoff exponencial | valores do backoff, espera respeitada, limite de 8 tentativas, "Reintentar" |
| Sessão expirada | pausa, fila preservada, evento de novo login, retoma |
| Deteção de conflitos | dois dispositivos, edição vs eliminação, várias alterações ao mesmo registo, "conservar a minha" / "usar a da nuvem" (motor e interface) |
| Consistência entre dispositivos | pull incremental sem novo carregamento; carregamento completo acima de uma página; E2E com dois contextos |
| Isolamento de utilizadores | outro utilizador não processa, não decifra nem vê a fila/cópia; item adulterado não é enviado; RLS no PostgreSQL |
| Registos eliminados | eliminação lógica e física recebidas; lápide impede ressurreição (fake, cliente real e PostgreSQL) |
| Persistência da fila | recarregar sem rede → abre da cópia cifrada com o pendente; E2E |
| Invalidação da cache | cópia atualizada depois de cada sincronização, apagada no logout; abertura offline limitada a 72 h |

Testes novos: `tests/integration/sync-engine.test.ts` (26), `tests/integration/sync-ui.test.tsx` (5), 2 em `cloud-auth-ui.test.tsx`, 4 em `supabase-auth.test.ts`, 4 em `database-schema.test.ts`, `database/tests/behaviour-11.sql` (27), `tests/e2e/sync.spec.ts` (desktop + iPhone).

Testes alterados: os que exigiam "nenhuma base IndexedDB" passaram a exigir "só `aureon-sync`, sem nada legível" (Vitest e E2E); o teste de PWA offline passou a esperar os dados da cópia cifrada e o estado "Sin conexión"; contagens de chamadas `apply` passaram a `push`.

## Limitações

- O PostgREST real não foi exercitado (HTTP testado contra o servidor falso com o cliente Supabase real; funções testadas em PostgreSQL real).
- Sem testes de vetores conhecidos nem de rotação de chave (secção C do desenho de cifragem — Step 18).
