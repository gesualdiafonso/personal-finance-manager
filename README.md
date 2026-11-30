# AUREON — Personal Financial Intelligence

*Wealth is built with intention.*

AUREON (antes Personal Finance Manager) é uma aplicação web de finanças pessoais: responsiva, instalável como PWA, single-user, com os dados na conta Supabase de cada utilizador, multimoeda (ARS como moeda principal por omissão; USD, EUR, BRL, UYU, CLP, PYG, GBP), com conversões explícitas e rotuladas como estimativa ([docs/features/currency-exchange.md](docs/features/currency-exchange.md)), no fuso horário `America/Argentina/Buenos_Aires`. Interface em espanhol (es-AR).

**Estado (Step 10 — release final):** Panel, Transacciones, Cuentas, Tarjetas, Cuentas domésticas (fase 1: gestão, sem pagamentos), Presupuesto (orçamentos e metas), Configuración, identidade AUREON com tema claro e escuro. Por fazer: pagamentos de contas domésticas, recorrências (interface e geração), faturas de cartão, relatórios (Informes) e cifragem local. Relatório final: [docs/testing/step-10-final-qa.md](docs/testing/step-10-final-qa.md).

## Arquitetura em poucas linhas

- **Supabase é a fonte única de verdade** (Step 16, [dados no Supabase](docs/architecture/supabase-data.md)). Os dados financeiros vivem no PostgreSQL do Supabase, protegidos por RLS (`auth.uid() = user_id`, [Step 15](docs/database/RLS.md)). O browser tem uma cópia de trabalho em memória durante a sessão e, desde o Step 17, uma camada de sincronização **cifrada** ([motor de sincronização](docs/architecture/sync-engine.md)): as alterações feitas sem rede ficam numa fila e são enviadas depois, de forma idempotente, e a app pode abrir sem rede a partir da última sincronização. Desde o Step 18, os nomes, descrições e notas são **cifrados no navegador** antes de chegarem ao Supabase, com chaves de cada utilizador protegidas por uma frase de cifrado e um código de recuperação ([cifragem](docs/security/encryption.md); não é E2E, os importes e as datas ficam em claro). Nunca guarda tokens nem passwords. Os dados antigos do IndexedDB migram-se de forma assistida e só são apagados depois de verificados na nuvem.
- **Ingresso** ([Supabase Auth](docs/architecture/supabase-auth.md), Step 14): email e password, email verificado, recuperação por email e sessão em cookies `HttpOnly` geridos pelo servidor; as páginas privadas são recusadas no servidor sem sessão. A conta local do dispositivo foi retirada no Step 16.
- A interface nunca fala com a base: todas as leituras e escritas passam por Server Actions com a sessão do utilizador (sem `service_role`).
- A fonte oficial opcional são ficheiros JSON versionados em `data/` (aqui só exemplos **fictícios**); a app nunca escreve no GitHub. Dados publicados são sempre cifrados ([ADR-003](docs/decisions/ADR-003-cifragem.md)).
- **Dinheiro em inteiros** (centavos), sempre com moeda; nunca vírgula flutuante como valor.
- **Cifragem:** a do fornecedor (Supabase em repouso, TLS em trânsito); a cifragem ao nível da aplicação é do Step 18 ([segurança](docs/architecture/data-security.md)). No dispositivo, só a camada de sincronização, cifrada (desenho aprovado, opção 2).

## Começar

Requisitos: Node.js 22 (≥ 22.22.2, fixado em `.nvmrc`) ou 24 (≥ 24.15.0); npm 10 ou 11. **Variáveis obrigatórias desde o Step 16:** `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, com os scripts SQL 01–11 e `security/` aplicados no projeto ([.env.example](.env.example), [ENVIRONMENT.md](docs/ENVIRONMENT.md), [SUPABASE_SETUP.md](docs/SUPABASE_SETUP.md)). Sem elas, a app mostra o ecrã de configuração em falta.

```bash
npm ci
npm run dev                 # http://localhost:3000 (sem service worker)
npm run build && npm start  # produção local (gera public/sw.js antes do build)
```

| Comando | O que faz |
| --- | --- |
| `npm run check` | Todas as verificações rápidas, como na CI: dependências proibidas, ESLint, TypeScript strict, tokens, JSON Schemas, dados de exemplo, migrações, changeset e testes |
| `npm test` | Vitest: testes unitários e de integração (jsdom + fake-indexeddb + servidor Supabase falso) |
| `npm run build:e2e:supabase` | Build de produção em modo Supabase para os E2E (aponta ao servidor falso dos testes) |
| `npm run test:e2e` | Playwright sobre esse build (desktop 1440×900 e iPhone 390×844), dados no servidor falso |
| `npm run test:e2e:supabase` | Fluxos de autenticação e migração com um servidor falso vazio por teste |
| `npm run lint` / `npm run typecheck` | ESLint / tipos de rotas + `tsc --noEmit` |
| `npm run build` / `npm start` | Build e servidor de produção |
| `npm run guard:artifacts` | Falha se houver dados em texto simples nos artefactos públicos (depois do build) |
| `npm run tokens:build` | Gera `src/styles/tokens.css` a partir de `docs/design-system/tokens.json` |
| `npm run icons:build` | Gera os ícones PNG da PWA a partir do monograma AUREON |
| `npm run data:validate` · `data:migrate` · `data:checksums` · `data:changeset` | Ferramentas dos ficheiros de dados |

Mais detalhe: [instalação](docs/development/setup.md), [testes](docs/development/testing.md), [ambiente](docs/development/environment.md), [deploy na Vercel](docs/deployment/VERCEL.md).

## Estrutura

```text
data/            dados oficiais versionados (aqui: só exemplos FICTÍCIOS)
schemas/         JSON Schema gerados a partir do Zod
docs/            branding/ (AUREON), design-system/, architecture/, features/, deployment/, decisions/, testing/, reports/
public/          brand/ (logótipos SVG), icons/ (PWA), sw.js (gerado no build)
scripts/         tokens, schemas, dados, service worker, ícones, guardas da CI
src/app/         rotas (App Router): as nove áreas, offline, manifest, ícone
src/components/  brand/ (logótipo), ui/, layout/ (sidebar, rail, tab bar, cabeçalho móvel), shared/
src/domain/      modelos Zod, dinheiro, regras (saldos, transações, contas a pagar, orçamentos, metas, Panel)
src/features/    accounts, cards, transactions, bills, planning, dashboard, settings
src/services/    storage/ (IndexedDB, LocalStorage), repositories/, data/, exchange/, versioning/, crypto/
src/styles/      tokens.css gerado, fontes WOFF2 locais (Manrope, Cormorant Garamond)
tests/           unit/, integration/, e2e/, fixtures/
```

## Documentação

- Marca: [identidade](docs/branding/BRAND-IDENTITY.md) · [cores](docs/branding/COLOR-SYSTEM.md) · [tipografia](docs/branding/TYPOGRAPHY.md) · [logótipo](docs/branding/LOGO-SYSTEM.md) · [interface](docs/branding/UI-BRANDING.md) · [Design System](docs/design-system/README.md)
- Funcionalidades: [Panel](docs/features/dashboard.md) · [Contas](docs/features/accounts.md) · [Cartões](docs/features/cards.md) · [Transações](docs/features/transactions.md) · [Orçamentos](docs/features/budgets.md) · [Metas](docs/features/financial-goals.md)
- **Migração para Supabase (Steps 12–15 feitos; restante por implementar):** [**RLS e segurança da base (Step 15)**](docs/database/RLS.md) · [scripts de segurança](database/sql/security/README.md) · [Supabase Auth](docs/architecture/supabase-auth.md) · [checklist do painel (§11)](docs/SUPABASE_SETUP.md#11-checklist-manual-do-step-14-alterações-exatas-no-painel) · [decisões do Step 14](docs/decisions/step-14-auth-decisions.md) · [configuração no painel](docs/SUPABASE_SETUP.md) · [ambiente](docs/ENVIRONMENT.md) · [**scripts SQL para o SQL Editor**](database/sql/README.md) · [diagrama de entidades](docs/database/ERD.md) · [ADR-006](docs/decisions/ADR-006-supabase-hibrido.md) · [auditoria do Step 11](docs/audit/STEP-11-ARCHITECTURE-AUDIT.md) · [blueprint e roteiro 12–20](docs/audit/supabase-blueprint.md) · [mapeamento PostgreSQL](docs/audit/postgresql-mapping.md)
- Arquitetura: [visão geral](docs/architecture/overview.md) · [autenticação e perfil](docs/architecture/authentication.md) · [cálculos financeiros](docs/architecture/financial-calculations.md) · [persistência local](docs/architecture/local-persistence.md) · [versionamento](docs/architecture/data-versioning.md) · [importação/exportação](docs/architecture/data-import-export.md) · [segurança](docs/architecture/data-security.md) · [**cifragem e chaves (Step 18)**](docs/security/encryption.md) · [**backup e recuperação (Step 19)**](docs/architecture/backup-recovery.md) · [**auditoria e checklist de produção (Step 20)**](docs/security/step-20-audit.md) · [PWA](docs/architecture/pwa.md)
- Decisões em aberto (OD-1, OD-2, OD-4, OD-7, ADR-005, secções 11–14 do brief original): [open-decisions.md](docs/decisions/open-decisions.md)
