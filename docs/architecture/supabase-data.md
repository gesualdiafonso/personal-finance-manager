# Dados no Supabase (Step 16)

Estado: 2026-11-28. A partir do Step 16 o **Supabase é a fonte única de verdade** dos dados financeiros. O IndexedDB deixou de ser o armazenamento da aplicação: serve apenas para **ler e migrar** dados antigos (Steps 1–15) e é apagado depois de a migração ser verificada.

Ver também: [supabase-auth.md](supabase-auth.md) (autenticação, Step 14), [../database/RLS.md](../database/RLS.md) (políticas, Step 15), [../../database/sql/README.md](../../database/sql/README.md) §12 (script 10).

## 1. Arquitetura

```mermaid
flowchart LR
  subgraph Browser
    UI["Módulos (páginas)"] --> Hook["use-local-data<br/>(mutate / useLocalQuery)"]
    Hook --> Repo["Repositórios<br/>(validação, regras)"]
    Repo --> Mem[("MemoryDb<br/>cópia de trabalho<br/>só em memória")]
    Mem -->|"onCommit: antes de aplicar"| Sess["data-session<br/>(planCommit / sendPlan)"]
    Prov["CloudAuthProvider"] --> Sess
    Prov --> Legacy["legacy-migration<br/>(lê IndexedDB antigo)"]
    Legacy -.-> IDB[("IndexedDB antigo<br/>pfm-local · pfm-local~uid")]
  end
  subgraph Next["Servidor Next.js"]
    DA["Server Actions<br/>data-actions.ts"] --> DS["data-service.ts<br/>(Zod + mapeamento)"]
  end
  Sess -->|"transporte"| DA
  Legacy -->|"insert_if_absent + verificação"| DA
  DS -->|"sessão do utilizador (cookies HttpOnly)"| PG[("PostgreSQL<br/>RLS auth.uid() = user_id")]
  DS -->|"rpc"| Fn["aureon_apply_changes<br/>(SECURITY INVOKER, atómica)"] --> PG
```

| Camada | Ficheiro | Responsabilidade |
| --- | --- | --- |
| Interface | `src/features/**` | Não fala com a base. Usa `useLocalQuery` (leitura) e `mutate` (escrita) — a mesma API de antes |
| Hook de dados | `src/hooks/use-local-data.ts` | Entrega a cópia de trabalho da sessão; notifica alterações; recarrega quando outro separador muda dados |
| Repositórios | `src/services/repositories/` | Validação Zod, integridade referencial, moedas, regras de negócio, `rev`. Inalterados |
| Cópia de trabalho | `src/services/storage/memory-db.ts` | Implementação **em memória** do subconjunto da API `idb` que os repositórios usam (stores, índices, transações com auto-commit e abort). **Nada é persistido** |
| Sessão de dados | `src/services/cloud/data-session.ts` | Carrega o snapshot do utilizador; transforma cada commit em alterações para a nuvem; envia **antes** de aplicar em memória; trata erros e conflitos |
| Transporte | `src/features/data/cloud-transport.ts` → `data-actions.ts` | Server Actions: verificam a sessão com o Auth (`getUser`) e chamam o serviço |
| Serviço | `src/lib/supabase/data-service.ts` | Única porta para as tabelas: valida tudo de novo com Zod, mapeia camelCase ⇄ snake_case, chama a RPC; devolve só códigos seguros |
| Mapeamento | `src/services/cloud/row-mapping.ts` | Registo ⇄ linha (`conv_*` das conversões, instantes com fuso, `user_id` nunca vem do cliente) |
| Base | `database/sql/10_data_api.sql` | `public.aureon_apply_changes(jsonb)` — aplica um lote numa transação, com RLS |

## 2. Integração com o Supabase

- **Sem chave privilegiada.** O servidor usa a chave publicável e o **token do próprio utilizador** (cookies `HttpOnly`). Todas as leituras e escritas passam pela RLS do Step 15 (`auth.uid() = user_id`), pelos GRANT por coluna e pelas FKs compostas `(user_id, x_id)`. A `service_role` não é usada em lado nenhum.
- **O dono nunca vem do frontend.** Os esquemas Zod são estritos (um `user_id` no registo é recusado antes de sair do servidor); a função 10 remove `user_id` de cada linha e põe `auth.uid()`.
- **Escrita atómica.** Um commit da interface (por exemplo, uma transferência que mexe em duas contas) é um lote: ou entra tudo, ou nada. Até 1000 alterações por chamada; lotes maiores dividem-se.
- **Concorrência otimista.** Um `update` leva o `rev` que o cliente viu (`base_rev`); se a linha mudou entretanto, a função falha com `AU409` e nada é gravado. A app mostra o conflito e recarrega a cópia — **nunca sobrescreve em silêncio**.
- **Leitura.** `loadSnapshot` lê as 9 tabelas em páginas de 1000 linhas, `user_preferences`, conjuntos e cotações de câmbio e o perfil. Cada linha é validada com Zod ao chegar.
- **Preferências.** Financial Settings, preferências de visualização e campos editáveis do perfil gravam-se com `saveCloudPreferences` (uma atualização de `user_preferences`, upsert/remoção de conjuntos e cotações, atualização de `profiles`).

## 3. Fluxo de autenticação e de dados

1. `GET /api/auth/session` → quem está autenticado (sem tokens no browser).
2. Email não verificado → ecrã de verificação. Nenhum dado é pedido.
3. Verificado → **deteção de dados antigos** (§5). Se houver, o ecrã de migração aparece **antes** de qualquer dado da nuvem ser carregado.
4. Caso contrário → `openDataSession(userId)`: carrega o snapshot e semeia a cópia de trabalho. Estado `loading-data`.
5. Sucesso → `signed-in`. Falha (rede, função 10 em falta, dados inválidos) → `data-error` com mensagem compreensível e **Reintentar**. Nada parcial é mostrado.
6. **Sessão expirada** durante o uso: qualquer chamada que receba `session-missing` emite `aureon:session-expired`; o provider confirma com o servidor e leva ao login com "Tu sesión terminó o expiró".
7. **Logout**: termina a sessão no servidor e apaga a cópia de trabalho da memória. Outro utilizador no mesmo browser começa do zero (testado).
8. **Outro separador ou dispositivo**: ao voltar ao separador (`visibilitychange`) ou por `BroadcastChannel`, a cópia é recarregada do servidor.

## 4. Acesso aos dados

| Estado de uma operação | Comportamento |
| --- | --- |
| A carregar | `useLocalQuery` → `loading` (as páginas mostram o seu estado de carregamento) |
| Sucesso | A alteração já está **no servidor** quando a interface a mostra |
| Validação | Recusada no cliente (repositório) e de novo no servidor; nada é enviado/gravado |
| Rede indisponível | `NETWORK_UNAVAILABLE` — a alteração não é aplicada nem localmente; o formulário mantém os valores e pode tentar de novo |
| Sessão expirada | `UNAUTHENTICATED` + evento de sessão expirada → login |
| Conflito | `CONFLICT` — mensagem; a cópia recarrega do servidor |
| Referência | `REFERENCE_CONSTRAINT` (FK composta) |
| Base não preparada | `CLOUD_NOT_READY` — falta executar o script 10 (ou 01–08 / segurança) |

## 5. Migração dos dados antigos (IndexedDB → Supabase)

Código: `src/services/legacy/legacy-migration.ts`. Ecrã: `LegacyMigrationScreen`.

1. **Detetar** — `indexedDB.databases()`; candidatas: `pfm-local~<userId>` (Step 14, desta identidade) e `pfm-local`.
2. **Identificar o utilizador** — uma base com dono (registo `owner` do Step 14) só é oferecida a esse dono; a de **outro** utilizador nunca é lida para além do dono, nem migrada (`IDENTITY_MISMATCH`). Uma base sem dono com conta local exige a **password local**, verificada no dispositivo contra o verificador PBKDF2 (nunca enviada). Sem conta local, exige confirmação explícita. "Estos datos no son míos" deixa-a intacta e não volta a perguntar a essa identidade.
3. **Ler** e 4. **validar** — cada registo contra o esquema Zod e a verificação de integridade local. Um registo inválido bloqueia a migração **antes** de enviar o que quer que seja (`MIGRATION_BLOCKED`).
5. **Associar a `user.id`** — feito pelo servidor (`auth.uid()`), não pelo cliente.
6. **Transferir** — `insert_if_absent` em lotes de 250, pela ordem das referências (categorias-mãe antes das filhas).
7. **Idempotência** — um id que já existe é ignorado (`on conflict (id) do nothing`): repetir, retomar ou migrar uma cópia restaurada não cria duplicados. Antes de enviar, grava-se `cloud-upload` na base antiga: um envio interrompido aparece como "retomar".
8. **Verificar** — cada registo é lido de volta por id e comparado campo a campo (`sameRecord`). Um id ocupado por **outra** conta não aparece na leitura (RLS) → a migração falha e nada é apagado.
9. **Registar o estado** — `localStorage["aureon.migration.<userId>"]` (contagens, data, origem; sem dados financeiros).
10. **Apagar** — `indexedDB.deleteDatabase` **só depois** da verificação completa.

Em caso de falha: os dados locais ficam intactos, a mensagem explica o que aconteceu, **Reintentar** retoma sem duplicados, e **Descargar una copia (JSON)** exporta a base antiga antes de qualquer decisão. Não migram: a fila de exportação (`outbox`), o histórico de publicações e as cópias da versão 1 (`legacy_v1`) — são técnicos; a cópia JSON preserva-os.

## 6. O que fica no IndexedDB

**Nada da aplicação.** Depois do Step 16:

- a app não cria nenhuma base IndexedDB (testado: `indexedDB.databases()` vazio após login, escrita e logout);
- não há cache financeira persistente: sem rede não se mostram dados antigos — mostra-se o ecrã de erro com Reintentar (decisão: sem cifragem ao nível da aplicação, que é do Step 18, guardar registos financeiros no dispositivo violaria a regra de não os guardar sem cifra);
- o código de `src/services/storage/local-store.ts` mantém-se **só** para abrir bases antigas na migração (e nos testes das ferramentas de dados);
- o LocalStorage guarda apenas: tema, `aureon.device-id` (identificador opaco do dispositivo, gravado em `device_id`), o marcador `aureon.had-session` ("1", para explicar uma sessão expirada), o estado da migração e a escolha "não são meus". Nunca tokens, passwords, credenciais ou registos financeiros.

## 7. Variáveis de ambiente

O Supabase passa a ser **obrigatório**: sem `NEXT_PUBLIC_SUPABASE_URL` e `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` o build mostra o ecrã "Falta configurar la nube" (não há modo local). Ver [../ENVIRONMENT.md](../ENVIRONMENT.md). `SUPABASE_SECRET_KEY` continua sem uso e nunca pode ser `NEXT_PUBLIC_`.

## 8. Scripts SQL

| Script | O que faz | Rollback |
| --- | --- | --- |
| `database/sql/10_data_api.sql` | Cria `public.aureon_apply_changes(jsonb)` (SECURITY INVOKER, `search_path` fixo, só `authenticated` executa) | `drop function if exists public.aureon_apply_changes(jsonb);` |

Pré-requisitos: 01–08 (Step 13), 09 (perfil) e `security/02`–`06` (58 políticas). Executar manualmente no SQL Editor; **nunca** é executado automaticamente. Validado localmente em PostgreSQL 16 (dois clusters), `database/tests/behaviour-10.sql` (22 verificações). Relatório: [../testing/step-16-test-report.md](../testing/step-16-test-report.md).

## 9. Segurança

- RLS `auth.uid() = user_id` em todas as tabelas financeiras (Step 15, inalterada; nada foi relaxado).
- A função 10 é INVOKER: corre com os direitos e as políticas de quem chama; não contorna nada.
- Cartões: só os últimos 4 dígitos; os esquemas recusam números completos também em descrições e notas.
- Sem segredos no bundle (guardas de build e de artefactos; teste E2E ao bundle).
- Cifragem: a do fornecedor (Supabase em repouso e TLS em trânsito). Cifragem ao nível da aplicação: Step 18.

## 10. Limitações

- **Sem modo offline** para dados (por decisão, até haver cifragem local).
- O PostgREST real não foi exercitado nesta máquina: a integração HTTP é testada contra o servidor falso dos testes; a função e as políticas são testadas em PostgreSQL real.
- O backup JSON continua sem botão de descarga na interface (exceto na migração).
