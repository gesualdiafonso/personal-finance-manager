# Step 20 — Relatório de testes (segurança, QA, produção)

Data: 2026-11-29. Extração limpa do `AUREON-FINAL-RELEASE.zip` (`npm ci` → verificações). Nenhum SQL executado no Supabase; nada implantado. Dados fictícios.

| Verificação | Resultado |
| --- | --- |
| `npm ci`, `npm audit` | OK; 0 vulnerabilidades |
| `npm run check` — ESLint, TypeScript estrito, guardas, esquemas, dados, testes unitários e de integração (auth, autorização das Server Actions, cifra, sincronização, backup, todos os módulos) | OK — **682 testes** passaram (56 ficheiros) |
| `npm run build` + guarda de artefactos | OK (708 ficheiros públicos sem dados em claro nem chaves) |
| `build:e2e:supabase` + guarda | OK (707 ficheiros) |
| E2E — todos os módulos, desktop e iPhone: Painel, Transações, Contas, Cartões, Contas domésticas, Recorrências, Planeamento, Perfil, Configurações, PWA/offline, sincronização, respaldo, cabeçalhos de segurança, acessibilidade | **109 passaram**, 2 ignorados (só desktop/só telemóvel) |
| E2E Supabase — registo, verificação, login, logout, sessão expirada, recuperação/reposição, migração | **16 passaram** |
| SQL, cluster 1 — `run-local.sh` (Step 13: 189 verificações) e `run-security-local.sh` (RLS, isolamento 203 passos, SQL 10–13) | OK |
| SQL, cluster 2 — mesmos runners | `run-local.sh` OK. `run-security-local.sh`: **falhou uma vez** (1/203 passos do security/99 depois do 12; ver F-18). Depois disso, mais de 25 execuções completas e 30 diretas passaram. |
| SQL por TCP (simula o novo job de CI) | OK |

## Testes novos ou alterados no Step 20

- `tests/integration/supabase-auth.test.ts`: o carregamento completo com "max rows" = 3 (F-07).
- `tests/e2e/release-qa.spec.ts`: HSTS, COOP, Referrer-Policy, diretivas do CSP, sem `unsafe-eval`, sem `X-Powered-By`.
- `database/tests/run-security-local.sh`: quando o isolamento falha, lista os passos que falharam (verificado com uma falha simulada).

## Desempenho medido (JS inicial, gzip, build de produção)

| Rota | Antes | Depois |
| --- | --- | --- |
| `/` (Painel) | 457 KB | **335 KB** |
| `/transacciones` | 326 KB | 327 KB |
| `/configuracion` | 333 KB | 334 KB |
| `/cuentas` | 320 KB | 321 KB |
