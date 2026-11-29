# Arquitetura do AUREON

Índice de alto nível. Estado em 2026-11-28 (Step 16). Detalhe: [architecture/overview.md](architecture/overview.md) (arquitetura atual, por camada) e [audit/supabase-blueprint.md](audit/supabase-blueprint.md) (destino).

## Implementado vs. planeado

| Área | Estado | Onde |
| --- | --- | --- |
| Next.js 16 App Router, páginas estáticas, PWA offline | **Implementado** | `src/app`, `scripts/pwa` |
| Domínio (Zod + regras puras), módulos financeiros | **Implementado** | `src/domain`, `src/features` |
| **Dados no Supabase — fonte única de verdade** (camada de dados centralizada, cópia de trabalho só em memória, escrita atómica com concorrência otimista, sem cache financeira persistente) | **Implementado (Step 16)** | [architecture/supabase-data.md](architecture/supabase-data.md), `src/services/cloud`, `src/lib/supabase/data-service.ts`, `src/features/data` |
| Repositórios (validação, regras, `rev`) — agora sobre a cópia de trabalho | Implementado | `src/services/repositories`, `src/services/storage/memory-db.ts` |
| Migração dos dados antigos do IndexedDB (detetar, provar dono, validar, enviar idempotente, verificar, só então apagar) | **Implementado (Step 16)** | `src/services/legacy/legacy-migration.ts` |
| IndexedDB (`pfm-local` v4) | **Só leitura de dados antigos para a migração**; a app não cria bases | `src/services/storage/local-store.ts` |
| Login local (PBKDF2) | **Removido no Step 16** (o verificador só serve para provar o dono de dados antigos) | `src/services/auth/password.ts` |
| **Supabase Auth** (email + password, verificação, recuperação, sessões `HttpOnly`, proteção de rotas no servidor) | **Implementado (Step 14) — obrigatório desde o Step 16** | [architecture/supabase-auth.md](architecture/supabase-auth.md), `src/lib/supabase/auth-service.ts`, `src/features/auth/cloud-*` |
| Exportação/importação JSON 2.4.0 | Implementado (sem UI de descarga) | `src/services/exchange` |
| Dependências Supabase (`@supabase/supabase-js` 2.119.2, `@supabase/ssr` 0.12.7) | **Implementado (Step 12)** | `package.json` |
| Configuração Supabase validada (Zod), recusa de chaves privilegiadas | **Implementado (Step 12)** | `src/lib/supabase/config.ts`, `next.config.ts` |
| Cliente Supabase de servidor (em uso, Step 14); cliente de browser (sem uso desde o Step 14) | Implementado | `src/lib/supabase/server.ts`, `client.ts` |
| Proxy Next.js 16 (refresh de sessão + **proteção de rotas no servidor**, nega por omissão) | **Implementado (Step 12/14)** | `src/proxy.ts`, `src/lib/supabase/proxy.ts` |
| Health check da ligação | **Implementado (Step 12)** | `src/lib/supabase/health.ts`, `/api/health/supabase`, Configuración → Nube |
| CSP global (com `connect-src` limitado ao projeto Supabase e à DolarApi) | **Implementado (Step 12)** | `next.config.ts` |
| Esquema PostgreSQL (17 tabelas, FKs compostas, CHECK, triggers, auditoria, RLS ativa sem políticas) | **Preparado e validado localmente (Step 13); por executar pelo utilizador no SQL Editor** | [database/sql/README.md](../database/sql/README.md), [database/](database/) |
| Acesso ao próprio perfil na nuvem (2 políticas em `profiles`, por coluna) | **Preparado (Step 14), opcional; por executar no SQL Editor** | [database/sql/09_profile_access.sql](../database/sql/09_profile_access.sql) |
| Row Level Security: 58 políticas por operação (`auth.uid()` = dono), GRANT mínimos, `anon` sem nada, FKs compostas verificadas, auditoria de funções e views, teste de isolamento A/B | **Preparado e validado localmente (Step 15); por executar pelo utilizador no SQL Editor** | [database/RLS.md](database/RLS.md), [database/sql/security](../database/sql/security/README.md) |
| API de dados `aureon_apply_changes` (INVOKER, atómica, `user_id` = `auth.uid()`) | **Preparado e validado localmente (Step 16); por executar no SQL Editor** | [database/sql/README.md §12](../database/sql/README.md) |
| Modo offline com cache local | Fora de âmbito até haver cifragem local (Step 18) | [architecture/supabase-data.md §6](architecture/supabase-data.md) |
| Cifragem ao nível da aplicação | Planeado — Step 18 (OD-11/12/13) | blueprint §5 |
| Backup JSON cifrado, independente do Supabase | Planeado | blueprint §8 |

## Visão atual (Step 16)

```mermaid
flowchart LR
  subgraph Browser
    UI["Módulos (cliente)"] --> Repo["Repositórios"] --> Mem[("Cópia de trabalho<br/>em memória")]
    Mem -->|"cada commit, antes de aplicar"| Sess["data-session"]
    UI --> Prov["CloudAuthProvider<br/>(sem tokens)"] --> Sess
    Prov --> Mig["legacy-migration"] -.-> IDB[("IndexedDB antigo<br/>(só leitura, apagado após verificação)")]
  end
  subgraph Next["Servidor Next.js (Vercel)"]
    Proxy["src/proxy.ts<br/>refresh + proteção de rotas"]
    Actions["Server Actions<br/>cloud-actions.ts · data-actions.ts"]
    Session["GET /api/auth/session"]
  end
  Prov -->|"quem sou?"| Session
  Sess & Mig -->|"Server Actions"| Actions
  Actions & Session & Proxy -->|"cookies HttpOnly"| Auth[("Supabase Auth")]
  Actions -->|"token do utilizador · RLS"| PG[("PostgreSQL<br/>17 tabelas · 58 políticas")]
```

**Regras desta fase:**

- o Supabase é a fonte única de verdade; a interface nunca fala com a base diretamente;
- cada operação de dados exige sessão; o dono é sempre `auth.uid()`, nunca um id vindo do browser;
- o browser não guarda tokens, passwords nem registos financeiros (nem IndexedDB nem LocalStorage);
- sem variáveis Supabase configuradas, a app mostra o ecrã de configuração em falta (não há modo local).

## Decisões

[ADR-006](decisions/ADR-006-supabase-hibrido.md) (Supabase + IndexedDB) substitui o [ADR-001](decisions/ADR-001-sem-base-de-dados.md). Decisões em aberto: [decisions/open-decisions.md](decisions/open-decisions.md).
