# Step 20 — Auditoria de segurança, QA e preparação para produção

Data: 2026-11-29. Âmbito: a árvore entregue no fim do Step 19 (o `main` do GitHub, commit `55c748e`, ainda **não** tem o Step 19 — ver F-01). Nada foi implantado, nenhum SQL foi executado no Supabase, nenhum registo de produção foi tocado.

Classificação: **Crítico · Alto · Médio · Baixo · Informativo**. "Corrigido" = alterado e testado neste step; "Aceite" = risco residual documentado; "Aberto" = depende de ação manual ou fica fora do âmbito.

## 1. Resumo

- **Crítico: 0 · Alto: 0.**
- **Médio: 4** — 2 corrigidos (F-06, F-07), 1 aceite (F-04), 1 aberto (F-10, lacuna funcional).
- **Baixo: 8** — 4 corrigidos (F-02, F-03, F-08, F-12), 4 abertos (F-05, F-09, F-15, F-18).
- **Informativo: 6.**
- Isolamento entre utilizadores, cifra, sincronização e backup/restauração **verificados por testes executados** (ver `docs/testing/step-20-test-report.md`). Os testes de RLS correm em PostgreSQL 16 local com emulação do Supabase; o isolamento **num projeto Supabase real** ainda tem de ser confirmado com `scripts/security/rls-http-check.mjs` (checklist §3).

## 2. Achados

| ID | Sev. | Área | Achado | Estado |
| --- | --- | --- | --- | --- |
| F-01 | Info | Repositório | O `main` do GitHub está no Step 18 + limpeza; o Step 19 (backup) foi entregue mas ainda não foi enviado. Esta auditoria cobre a árvore entregue (Steps 1–19). | Aberto (enviar) |
| F-02 | Baixo | Cabeçalhos | Faltavam `Strict-Transport-Security` e `Cross-Origin-Opener-Policy`. | **Corrigido**: HSTS (2 anos, `includeSubDomains`, só em produção) e COOP `same-origin`; teste E2E verifica-os, mais CSP sem `unsafe-eval` e sem `X-Powered-By` |
| F-03 | Baixo | Configuração | `.env.example` dizia que "nada financeiro é enviado ao Supabase" (falso desde o Step 16) e tratava `NEXT_PUBLIC_SITE_URL` como opcional. | **Corrigido** |
| F-04 | Médio | XSS / CSP | `script-src 'unsafe-inline'`: as páginas são estáticas (cacheComponents) e trazem scripts inline do Next.js; um CSP com nonce exige renderização dinâmica de todas as páginas. Mitigações verificadas: React escapa tudo; o único `dangerouslySetInnerHTML` é o script de tema, constante; nenhum `eval`/`innerHTML`/`new Function` em `src/`; `connect-src` fechado (app, Supabase do projeto, DolarApi); `object-src 'none'`, `base-uri`, `form-action`, `frame-ancestors 'none'`. | Aceite |
| F-05 | Baixo | Auth | Sem `NEXT_PUBLIC_SITE_URL`, a origem dos links de e-mail (verificação, recuperação) vem dos cabeçalhos do pedido. Mitigado pela lista de redirecionamentos permitidos do Supabase e pelo encaminhamento por Host da Vercel. | Aberto: definir a variável em produção (checklist) |
| F-06 | Médio | Desempenho | O Painel carregava logo a biblioteca de gráficos (recharts + decimal.js, ~130 KB gzip). | **Corrigido**: carregada a pedido, com um marcador da mesma altura (sem salto). JS inicial do Painel: **457 → 335 KB gzip (−27 %)** |
| F-07 | Médio | Integridade | `loadSnapshot` parava a paginação quando uma página vinha com menos de 1000 linhas: num projeto com "Max rows" do PostgREST abaixo de 1000, o carregamento terminava cedo e **faltavam dados em silêncio**. As cotações (`exchange_rate_quotes`) usavam um único `.limit(5000)`, também cortado pelo limite. | **Corrigido**: avança pelas linhas recebidas e só pára numa página vazia; ordem total estável por tabela; teste com "max rows" = 3 |
| F-08 | Baixo | CI | O CI não corria os scripts SQL nem os testes de RLS e isolamento. | **Corrigido**: job `database` com PostgreSQL 16 (os mesmos runners). Validado localmente por TCP; **ainda não executado no GitHub** (sem push) |
| F-09 | Baixo | Cadeia de fornecimento | As ações do GitHub (`actions/checkout@v4`…) não estão fixadas por SHA. | Aberto (recomendação) |
| F-10 | Médio | Funcional | **Informes** (`/informes`) é um placeholder; as **Categorias** não têm ecrã de gestão (só as predefinidas, usadas nos formulários e nas exportações). O Step 20 proíbe funcionalidade nova. | Aberto (lacuna funcional, para um step futuro) |
| F-11 | Info | Vercel | `engines` = `^22.22.2 \|\| ^24.15.0`; a definição do projeto (26.x) é ignorada e a Vercel usa 24.x (aviso no build). | Aberto: escolher 24.x no projeto |
| F-12 | Baixo | Testes | O E2E "expired session" falhava cerca de 1 em 4 vezes (corrida do próprio teste). | Corrigido no Step 19 (10/10) |
| F-13 | Info | Chaves | O cofre "recordar neste dispositivo" sobrevive ao logout (por desenho, Step 18) e está ligado ao utilizador; num computador partilhado deve desmarcar-se. | Aceite (explicado na interface) |
| F-14 | Info | Cifra | Importes, datas e relações em claro no Supabase e nos respaldos; não é E2E; um dispositivo comprometido vê tudo. | Aceite (documentado no Step 18) |
| F-15 | Baixo | Verificação | `scripts/security/rls-http-check.mjs` (verificação HTTP real) cobre as tabelas financeiras do Step 15, mas não `encryption_*`, `sync_operations` nem `user_devices`; estas estão cobertas pelos testes SQL locais (behaviour-11/12, security/99). | Aberto (alargar antes de produção, ou aceitar a cobertura SQL) |
| F-16 | Info | Backups | Backups geridos do Supabase não verificados (dependem do plano; o Free não tem). | Aberto (checklist; ver backup-recovery.md §7) |
| F-18 | Baixo | Testes SQL | Na verificação final, o `security/99` no segundo cluster falhou **uma vez** num dos 203 passos ("1 FALHAS de 203", logo a seguir ao script 12). O passo não ficou registado. Não se reproduziu depois: mais de 25 execuções completas (incluindo arranques a frio do cluster) e 30 execuções diretas, todas com 203/203. O teste usa dados fixos e não depende do relógio. | Aberto: o runner passou a **listar os passos que falham** (verificado com uma falha simulada); se voltar a acontecer, o passo fica identificado. Até lá, tratar como não explicado |
| F-17 | Info | Desempenho | Base comum de ~320 KB gzip em todas as rotas: React, runtime do Next, esquemas Zod, camada de dados, cifra e sincronização, dicionário es-AR. Reduzi-la exige separar a camada de dados (sem ganho proporcional para uma PWA com cache). | Aceite |

## 3. Verificado sem achados

- **Segredos:** nenhuma chave real no repositório (pesquisa por `sb_secret_`, JWT e afins). A chave de serviço não é usada pela app; o build falha se uma variável `NEXT_PUBLIC_` tiver uma chave privilegiada; guarda de artefactos verifica 700 ficheiros públicos. `.env*` ignorados, exceto `.env.example`.
- **Dependências:** `npm audit` — 0 vulnerabilidades (produção e desenvolvimento).
- **Registos:** nenhum `console.*` em `src/`; as fronteiras de erro mostram só mensagens com código, nunca o texto interno.
- **Autenticação:** feita no servidor (Server Actions); cookies `HttpOnly`, `Secure` em produção, `SameSite=Lax`; links de e-mail de uso único; `safeNext` contra redirecionamentos abertos; mensagens neutras.
- **Autorização:** cada Server Action valida a sessão com o servidor de Auth (`getUser`) e usa o token do próprio utilizador. A RLS decide tudo; nenhum `user_id` vem do cliente. Funções SQL `SECURITY INVOKER`, `search_path` vazio.
- **CSRF:** Server Actions com verificação de `Origin` do Next.js, mais `SameSite=Lax`. As rotas são só GET e sem efeitos, exceto `/auth/confirm` (token de uso único).
- **Injeção SQL:** PostgREST parametrizado; nas funções, `format('%I')` para identificadores e `USING` para valores.
- **Validação:** Zod no cliente e no servidor; esquemas estritos; textos sensíveis só aceites cifrados (Server Action e CHECK `_sealed`).
- **Cifra e chaves:** Web Crypto (AES-256-GCM, PBKDF2 600 000, HKDF); chaves não extraíveis; nada em claro no servidor nem no armazenamento local (testado).
- **Backups:** cifrados com as chaves da conta, SHA-256 mais selo, dono validado, restauração pela sincronização (testado; ver Step 19).
- **Service worker:** não guarda `/api/`, `/auth/`, `/data/` nem POST; páginas guardadas são cascas sem dados.

## 4. Correções feitas

| Ficheiro | Alteração |
| --- | --- |
| `next.config.ts` | HSTS e COOP; justificação do CSP (F-04) |
| `.env.example` | Descrição correta (Steps 16–18); `NEXT_PUBLIC_SITE_URL` obrigatória em produção |
| `src/features/dashboard/dashboard-page.tsx` | Gráfico carregado a pedido (`next/dynamic`) |
| `src/lib/supabase/data-service.ts` | Paginação robusta; cotações paginadas |
| `tests/helpers/fake-supabase-server.mjs` (+ `.d.mts`) | Simulação de "max rows" |
| `tests/integration/supabase-auth.test.ts` | Teste F-07 |
| `tests/e2e/release-qa.spec.ts` | Asserções dos cabeçalhos de segurança |
| `.github/workflows/ci.yml` | Job `database` (SQL, RLS, isolamento) |
| `database/tests/run-security-local.sh` | Ao falhar, lista os passos do `security/99` que falharam (F-18) |
| `docs/security/step-20-audit.md`, `docs/operations/production-checklist.md`, `docs/testing/step-20-test-report.md` | Documentação |

## 5. Alterações à base de dados

**Nenhuma no Step 20.** As migrações pendentes de execução manual são as dos steps anteriores (ver a checklist): 10 e 11 (Steps 16–17), 12 e depois 13 (Step 18). O AUREON não sabe quais já foram aplicadas em produção — confirmar com as consultas de verificação de cada script.
