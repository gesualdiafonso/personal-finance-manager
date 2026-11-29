# AUREON — Scripts SQL para o Supabase (Step 13 + 09 do Step 14 + 10 do Step 16 + 11 do Step 17)

Estes ficheiros criam a base de dados do AUREON no teu projeto Supabase. **És tu que os executas, um a um, no SQL Editor do painel.** Nada aqui é aplicado automaticamente: nem pela app, nem por CLI, nem por CI.

Os scripts foram validados num PostgreSQL 16 **local e descartável**, com uma emulação mínima do Supabase, incluindo uma em que `postgres` não é superutilizador, como no Supabase ([relatório](../../docs/database/STEP-13-VALIDATION.md)). **Não foram executados em nenhum projeto Supabase.**

## 1. Configuração necessária no Supabase

- Um projeto criado ([docs/SUPABASE_SETUP.md](../../docs/SUPABASE_SETUP.md) §1–2, região `sa-east-1`).
- Acesso ao painel com a tua conta (o SQL Editor executa como `postgres`). **Não precisas** da palavra-passe da base, da chave secreta nem da `service_role`.
- Nenhuma extensão a ativar.
- Recomendado: começar num projeto de desenvolvimento (`aureon-dev`) e só depois repetir em produção.

## 2. Como executar um script no SQL Editor

1. Supabase Dashboard → o teu projeto → **SQL Editor** → **New query**.
2. Abre o ficheiro no teu computador, copia **todo** o conteúdo **de um só script** e cola-o.
3. Lê o cabeçalho (o que faz e de que depende).
4. Carrega em **Run**.
5. Confirma o resultado esperado (§4). Só então passas ao seguinte.

> **Nunca coles vários scripts de uma vez**, nem a coleção inteira. Cada script verifica que o anterior foi aplicado e que ele próprio ainda não o foi; executá-los separadamente é o que permite saber exatamente onde algo falhou.

Se o editor mostrar um aviso sobre operações destrutivas ou RLS, lê-o. Os scripts 01–07 não apagam nada; só o 99 é destrutivo.

## 3. Ordem exata

| # | Ficheiro | Escreve? | O que faz |
| --- | --- | --- | --- |
| 1 | `00_preflight_checks.sql` | Não (só leitura) | Verifica a versão, o schema `auth`, os papéis e que ainda não há nada do AUREON |
| 2 | `01_extensions.sql` | Sim | Nenhuma extensão; 4 tipos partilhados, 5 funções puras e privilégios por omissão seguros |
| 3 | `02_identity_schema.sql` | Sim | `profiles`, `user_preferences`, `user_devices`, `exchange_rate_sets`, `exchange_rate_quotes` |
| 4 | `03_financial_schema.sql` | Sim | `accounts`, `categories`, `cards`, `recurrences`, `bills`, `transactions`, `budgets`, `goals`, `goal_contributions` |
| 5 | `04_system_schema.sql` | Sim | `sync_operations`, `audit_logs`, `backup_metadata` |
| 6 | `05_constraints_and_indexes.sql` | Sim | Chaves estrangeiras compostas, índices, uma contribuição viva por transação |
| 7 | `06_functions_and_triggers.sql` | Sim | Triggers de manutenção, integridade e auditoria; inicialização de utilizadores (trigger em `auth.users`) |
| 8 | `07_rls_enablement.sql` | Sim (idempotente) | Confirma RLS ativa, nenhuma concessão a clientes, nenhuma política |
| 9 | `08_verification.sql` | Não (só leitura) | Verificação final de tudo |
| 10 | `09_profile_access.sql` | Sim (idempotente) | **Step 14, opcional:** cada utilizador autenticado lê e altera só o seu perfil (2 políticas em `profiles` e privilégios por coluna). Termina com a sua própria verificação. Depois, volta a correr o 08 (§11) |
| 11 | `10_data_api.sql` | Sim (idempotente) | **Step 16:** `aureon_apply_changes` (§12) |
| 12 | `11_sync_engine.sql` | Sim (idempotente) | **Step 17:** `aureon_sync_push` / `aureon_sync_pull` (§13) |
| 13 | `12_encryption.sql` | Sim (idempotente) | **Step 18:** material de chaves embrulhado, funções `aureon_keys_*`, colunas cifradas (§14) |
| 14 | `13_encryption_validate.sql` | Só valida restrições | **Step 18, depois da migração:** confirma que não há texto em claro e valida as 16 restrições `…_sealed` (§15) |
| — | `99_uninstall_empty_install.sql` | **Destrutivo** | Só para recuperação de uma instalação **vazia** (§6) |
| 11+ | [`security/`](security/README.md) 00–08, 99 | Sim (02–04, 06) | **Step 15:** RLS por utilizador, privilégios mínimos, verificação e teste de isolamento |

## 4. Resultado esperado

O SQL Editor mostra apenas o resultado da **última** instrução de cada script, e cada script termina com uma tabela pensada para isso.

| Script | Deves ver |
| --- | --- |
| 00 | 11 linhas, todas `OK` (a 2.ª pode ser `AVISO` se não executares como `postgres`; a 11.ª é `INFO` com o número de utilizadores) |
| 01 | `AUREON 01 aplicado: 4 tipos, 5 funções puras, privilégios por omissão seguros…` |
| 02 | `AUREON 02 aplicado: 5 tabelas de identidade/preferências…` |
| 03 | `AUREON 03 aplicado: 9 tabelas financeiras…` |
| 04 | `AUREON 04 aplicado: 3 tabelas de sistema…` |
| 05 | `AUREON 05 aplicado: FKs compostas, índices…` |
| 06 | `AUREON 06 aplicado: 17 funções, triggers…` |
| 07 | 17 linhas, uma por tabela: `rls = ATIVA`, `politicas = 0`, `anon_select`, `authenticated_select` e `authenticated_insert` a `false`, `estado = OK — fechada até ao Step 15` |
| 08 | 1.ª linha `RESUMO · 189 verificações · 0 com erro · OK`, depois as restantes linhas, todas `OK` |

Uma mensagem de erro do tipo `AUREON 0X já foi aplicado` significa que esse script já tinha sido executado com sucesso. Não é um problema: nada foi alterado.

## 5. Verificação

1. Executa o `08_verification.sql`.
2. Lê a 1.ª linha (`RESUMO`). Com `0 com erro` e estado `OK`, a estrutura está completa e correta.
3. Se houver erros, aparecem logo a seguir ao resumo, com estado `ERRO`. A coluna `encontrado` diz o que falta ou está errado (por exemplo `em falta: transactions_account_fk`, `DESATIVADA`, `anon TEM privilégios`).
4. Também podes confirmar no painel: **Table Editor** (17 tabelas, todas com o cadeado de RLS) e **Advisors → Security Advisor**. É normal o Advisor avisar que há tabelas com RLS e sem políticas: é intencional até ao Step 15 (§8).

O `08` compara com uma lista gerada a partir do esquema validado localmente (`scripts/db/generate-verification.mjs`) e cobre:

- tabelas e colunas, com tipos e nulidade;
- chaves primárias, estrangeiras, de unicidade e checks;
- índices, triggers e funções (SECURITY DEFINER, `search_path`, EXECUTE);
- tipos partilhados;
- RLS e privilégios, incluindo os privilégios por omissão;
- perfis dos utilizadores existentes.

## 6. Recuperação se um script falhar

Os scripts 01–07 correm cada um **numa única transação**: se uma instrução falhar, **tudo o que esse script fez é desfeito automaticamente** e a base fica como estava antes dele.

1. Lê a mensagem de erro. Os erros previstos começam por `AUREON` ou `Falta o script…` e dizem o que fazer.
2. Corrige a causa (por exemplo, executar primeiro o script em falta).
3. Executa de novo **o mesmo script**.
4. Executa o `00` ou o `08` para confirmar o estado.

Erros comuns:

| Mensagem | Causa | O que fazer |
| --- | --- | --- |
| `Falta o script 0X…` | Ordem trocada | Executar os scripts em falta, por ordem |
| `AUREON 0X já foi aplicado…` | Script repetido | Nada; passar ao seguinte |
| `permission denied` / `must be owner` | Não estás a executar como `postgres` | Confirmar o papel do SQL Editor (linha 2 do `00`) |
| `Existem N políticas RLS…` (07) | Alguém criou políticas antes do Step 15 | Rever e remover essas políticas no painel (Authentication → Policies) e repetir o 07 |
| `00` com `ERRO` na linha 8 ou 9 | Já existem tabelas ou tipos com estes nomes | Ver §7 |

## 7. Scripts executados em parte

- **Um script interrompido a meio** (erro, separador fechado, rede) **não deixa nada a meio**: a transação é revertida. Basta executá-lo de novo.
- **Vários scripts, mas não todos:** executa o `00`. A linha 8 lista as tabelas que já existem. Continua a partir do primeiro script que ainda não correu; cada script recusa correr se faltar o anterior.
- **Instalação errada ou incompleta, sem dados reais:** executa o `99_uninstall_empty_install.sql`. Ele recusa correr se houver qualquer dado financeiro (contas, movimentos, cotações, sincronização, backups). Remove tudo o que 01–07 criaram, sem tocar nos utilizadores de `auth.users`. Depois recomeça no `00`.
- **Com dados reais:** não uses o `99`. Pede ajuda antes de alterar a estrutura.
- **Repor os privilégios por omissão originais do Supabase** (não recomendado; reabre tabelas novas à chave publicável):
  ```sql
  alter default privileges for role postgres in schema public grant all on tables to anon, authenticated;
  alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated;
  ```

## 8. Registar os scripts executados

Mantém um registo simples, por projeto (dev e produção), por exemplo em `docs/database/EXECUTION-LOG.md` ou numa nota tua:

| Script | Projeto | Data e hora | Por quem | Resultado | Observações |
| --- | --- | --- | --- | --- | --- |
| 00 | aureon-dev | 2026-11-29 10:05 | (tu) | 11 OK | — |
| 01 | aureon-dev | … | … | "AUREON 01 aplicado…" | — |
| … | | | | | |
| 08 | aureon-dev | … | … | RESUMO 189 / 0 erros | — |

Guarda também a versão dos ficheiros que usaste: o commit do repositório ou a data do ZIP.

## 9. RLS ativa sem políticas (intencional até ao Step 15)

> **Step 15:** as políticas por utilizador e os GRANT mínimos estão em [security/](security/README.md) (00–08 e 99). Depois de os aplicar, **não voltes a correr o 07** (aborta quando há políticas, sem alterar nada); o 08 continua válido e aceita só as políticas `aureon_*_own`.

Todas as 17 tabelas têm **Row Level Security ativa** e **nenhuma política**, e os papéis `anon` e `authenticated` **não têm privilégios** nelas.

- **Efeito:** a app, através da chave publicável, não consegue ler nem escrever **nada**. Uma consulta devolve `permission denied`. É o estado pretendido até ao Step 15.
- **Porquê:** criar as tabelas sem RLS deixá-las-ia abertas a qualquer pessoa com a chave publicável. Criar políticas incompletas agora seria pior do que não as ter.
- **Quem continua a aceder:** o SQL Editor (`postgres`, dono das tabelas) e a `service_role` (servidor; nunca no browser).
- **Não se usa `FORCE ROW LEVEL SECURITY`:** bloquearia o próprio dono e os triggers de auditoria e de inicialização.
- **No Step 15** entram as políticas por operação (`user_id = auth.uid()`) e os GRANTs mínimos a `authenticated`, com testes de isolamento entre dois utilizadores.

## 10. Limitações conhecidas até ao Step 15

- **Sem autorização por utilizador:** não há políticas, por isso a app ainda não usa estas tabelas. A autenticação local e o IndexedDB continuam a ser o que a app usa.
- **O trigger de novos utilizadores** (`on_auth_user_created_aureon`) já cria perfil, preferências e duas configurações de taxa vazias (Oficial, MEP) para cada registo no Supabase Auth, incluindo os utilizadores que já existiam quando o 06 correu.
- **Sincronização:**
  - `sync_operations` exige que o dispositivo esteja registado em `user_devices`;
  - o cursor `server_updated_at` tem a limitação clássica de transações longas, e o pull do Step 17 deve reler uma pequena janela de sobreposição.
- **Cifragem (Step 18):** as CHECK de comprimento e de "sem número de cartão" valem para texto em claro. Quando os campos passarem a ir cifrados, o Step 18 terá de ajustar esses limites.
- **Taxas e `bigint`:**
  - as taxas são texto exato, para não passarem por vírgula flutuante;
  - os valores `bigint` cabem num número JavaScript (garantido pelo tipo `money_minor`).
- **Fica na aplicação:** as regras de fluxo (estado das contas domésticas, sobreposição de orçamentos, conclusão de metas, edição de movimentos cancelados, duplicados) continuam no domínio da app, não na base.
- **Versão:** validado em PostgreSQL 16; os projetos Supabase usam 15 ou 17, e não foram usadas funcionalidades exclusivas de uma versão.

Mais detalhe:

- [Diagrama de entidades](../../docs/database/ERD.md)
- [Mapeamento TypeScript ↔ PostgreSQL](../../docs/database/TYPESCRIPT-POSTGRES-MAPPING.md)
- [Segurança da base](../../docs/database/SECURITY.md)
- [Validação](../../docs/database/STEP-13-VALIDATION.md)

## 11. Script 09 — acesso ao próprio perfil (Step 14)

Para que serve: com Supabase Auth ativo, a página Perfil grava também na nuvem o nome, o telefone, o país e a região (`public.profiles`), sempre com a sessão do próprio utilizador e a chave publicável. Sem o 09, a app funciona na mesma: o perfil fica só no dispositivo e a página avisa disso.

- **Quando:** depois de 01–08 aplicados e com o 08 a mostrar 0 falhas.
- **Como:** igual aos outros (§2). É idempotente, por isso pode ser repetido.
- **Resultado esperado:** 8 linhas, todas com `ok = true`:
  - RLS ativa;
  - as 2 políticas `aureon_profiles_select_own` e `aureon_profiles_update_own`, só para `authenticated`;
  - nenhum privilégio de tabela;
  - `SELECT` só nas colunas `id, username, full_name, phone, country, region, created_at, updated_at`;
  - `UPDATE` só em `full_name, phone, country, region`;
  - sem `INSERT`/`DELETE`/`contact_email`;
  - nada para `anon`;
  - as outras 16 tabelas com 0 políticas.
- **Depois:** volta a correr `08_verification.sql`. Deve continuar a mostrar `RESUMO … 0 com erro`, porque o 08 aceita exatamente estas 2 políticas em `profiles`.
- **Se abortar com "já tem outras políticas":** alguém criou políticas em `profiles`. Nada foi alterado. Revê-as antes de continuar.
- **Atenção:** depois do 09, **não voltes a correr o 07**. O 07 aborta se existirem políticas, e nesse caso não muda nada.
- **Reverter:** o bloco no cabeçalho do ficheiro (2 `drop policy` + `revoke`).
- **Validação local:** `database/tests/run-local.sh` aplica o 09 duas vezes, corre `database/tests/behaviour-09.sql` (15 verificações por papel: A só vê e altera a sua linha, não muda `username`/`contact_email`/`id`, não insere nem apaga, `anon` sem acesso) e confirma o 08 com 0 falhas. Isto foi feito em PostgreSQL 16 local, nos dois clusters de emulação. **Não foi executado em nenhum projeto Supabase.**

## 12. Script 10 — API de dados (Step 16)

Para que serve: desde o Step 16 os dados financeiros vivem no Supabase. A app grava-os através de **uma** função, `public.aureon_apply_changes(jsonb)`, que aplica um lote de alterações às 9 tabelas financeiras numa só transação. Sem o 10, a app autentica mas recusa gravar com "La base de datos en la nube todavía no está lista (faltan scripts SQL)".

- **Pré-requisitos:** 01–08 (Step 13, 08 com 0 falhas), 09 e o Step 15 completo (`security/02`→`06`, 58 políticas; `security/08` com 0 erros). O script verifica as 58 políticas e aborta sem mudar nada se faltarem.
- **Como:** igual aos outros (§2). É idempotente (`create or replace`), pode ser repetido.
- **O que a função garante:**
  - `SECURITY INVOKER` com `search_path` fixo: corre com a sessão de quem chama — **a RLS, os GRANT por coluna, as FKs compostas e os triggers aplicam-se todos**;
  - `user_id` de cada linha é sempre `auth.uid()` (o valor do cliente é descartado);
  - lista fechada de 9 tabelas; no máximo 1000 alterações por chamada;
  - `insert`, `insert_if_absent` (idempotente: `on conflict (id) do nothing`), `update` com `base_rev` (se a linha mudou: erro `AU409` e nada do lote fica gravado), `delete`;
  - só `authenticated` pode executar; `anon` e `public` não.
- **Resultado esperado:** uma linha `aureon_apply_changes | INVOKER | search_path=… | true | false | ok = true`.
- **Depois:** volta a correr `security/07_views_functions_audit.sql` e `security/08_security_verification.sql`; ambos aceitam esta função (INVOKER) e devem continuar sem erros.
- **Reverter:** `drop function if exists public.aureon_apply_changes(jsonb);` (a app deixa de conseguir gravar; os dados ficam).
- **Validação local:** `database/tests/run-security-local.sh` aplica o 10 duas vezes, volta a correr 07/08/99 e corre `database/tests/behaviour-10.sql` (22 verificações: atomicidade, conflitos, dono forçado, injeção de tabela/colunas, `anon` recusado, `insert_if_absent` entre utilizadores) nos dois clusters de emulação. **Não foi executado em nenhum projeto Supabase.**

## 13. Script 11 — Motor de sincronização (Step 17)

Para que serve: desde o Step 17 a app guarda numa fila local (cifrada) as alterações feitas sem rede e envia-as depois, e cada dispositivo só descarrega o que mudou. Sem o 11, a app continua a abrir (carregamento completo), mas as alterações não chegam ao servidor: ficam na fila local (cifrada) e o indicador mostra "Error de sincronización" até o script ser executado; depois são enviadas sem duplicados.

- **Pré-requisitos:** 01–10 e o Step 15 completo (58 políticas). O script verifica-os e aborta sem mudar nada se faltarem.
- **Como:** igual aos outros (§2). Idempotente (`create or replace`).
- **Não cria tabelas, colunas, índices nem políticas.** Usa o que o Step 13 já preparou: `sync_operations` (idempotência por `operation_id` e lápides de eliminações), `user_devices`, `server_updated_at` e os índices `(user_id, server_updated_at, id)`; e as políticas do Step 15.
- **O que as funções garantem** (ambas `SECURITY INVOKER`, `search_path` vazio, só `authenticated` executa):
  - `aureon_sync_push(p_device_id, p_operations)` — lote atómico; uma operação já aplicada é ignorada (`duplicates`); um registo eliminado não é recriado (`tombstoned`); cada alteração passa pelo `aureon_apply_changes` do SQL 10 (dono = `auth.uid()`, conflito AU409); um dispositivo com `revoked_at` não escreve;
  - `aureon_sync_pull(p_since, p_limit)` — só as linhas do utilizador alteradas desde o cursor, por tabela (máx. 1000; acima disso `has_more` e a app faz um carregamento completo), as eliminações e as preferências/perfil; nunca devolve `user_id`.
- **Resultado esperado:** duas linhas (`aureon_sync_pull`, `aureon_sync_push`) com `INVOKER` e `ok = true`.
- **Depois:** voltar a correr `security/07` e `security/08` (aceitam estas duas funções; 0 erros).
- **Reverter:** `drop function if exists public.aureon_sync_pull(timestamptz, integer); drop function if exists public.aureon_sync_push(text, jsonb);` — a app deixa de sincronizar; os dados e a fila local não são afetados.
- **Validação local:** `database/tests/run-security-local.sh` aplica o 11 duas vezes, volta a correr 07/08/99 e corre `database/tests/behaviour-11.sql` (27 verificações: idempotência, ordem, conflito sem efeitos, atomicidade, eliminação lógica e física, lápides, pull incremental, limite, isolamento A/B, `operation_id` alheio, lista fechada, dispositivo bloqueado, `anon`). **Não foi executado em nenhum projeto Supabase.**

## 14. Script 12 — Cifragem ao nível da aplicação (Step 18)

Para que serve: desde o Step 18 a app cifra **no navegador** (AES-256-GCM) os campos de texto sensíveis — nomes, instituição, descrições, notas; nome, telefone e região do perfil — antes de os enviar. Este script prepara a base para guardar **só** envelopes e material de chaves **embrulhado**. Desenho completo e modelo de ameaças: [`docs/security/encryption.md`](../../docs/security/encryption.md).

- **Pré-requisitos:** 01–11 e o Step 15 completo (58 políticas; `security/08` com 0 erros). O script verifica-os e aborta sem mudar nada se faltarem.
- **Como:** igual aos outros (§2). Idempotente: pode ser repetido.
- **O que cria:**
  - `public.aureon_is_sealed(text)` — reconhece um envelope `enc:v1:A256GCM:k<n>:<iv>:<cifra>` (pura, usada nas CHECK);
  - `encryption_state`, `encryption_key_envelopes`, `encryption_data_keys` — RLS ativa, 11 políticas `aureon_encryption_*_owner` (`(select auth.uid()) = user_id`), GRANT mínimos (UPDATE só em colunas de estado). Guardam só chaves **embrulhadas** (64 car. base64url), com algoritmo, `format_version`, versões e KDF; a CHECK recusa PBKDF2 com menos de 600 000 iterações;
  - funções `aureon_keys_setup`, `aureon_keys_replace_envelope`, `aureon_keys_add_data_key`, `aureon_keys_rotate_root`, `aureon_keys_purge` (+ 2 auxiliares), todas `SECURITY INVOKER`, `search_path` vazio, só `authenticated`; conflitos com `AU409`; o setup recusa se já houver chaves;
  - nas 9 tabelas financeiras e em `profiles`: as CHECK de texto passam a aceitar **o envelope ou o texto antigo** (que continua sujeito às regras do Step 13); 16 CHECK novas `<tabela>_<coluna>_sealed` **NOT VALID** obrigam o envelope em todas as escritas novas sem invalidar as linhas antigas.
- **Não** usa `service_role`, `SECURITY DEFINER`, nem desliga a RLS. Importes, moedas, datas, estados e FKs ficam em claro (precisos às regras do Step 13) — risco residual documentado.
- **Resultado esperado:** 5 linhas, todas `ok = t` (`aureon_is_sealed`, as 3 tabelas com RLS e políticas, as funções INVOKER, as 16 restrições `_sealed`).
- **Depois:** voltar a correr `security/07` e `security/08` (aceitam as funções `aureon_*` INVOKER; 0 erros). O `security/99` continua a passar (remove as `_sealed` só dentro da sua transação de teste).
- **Ordem com o deploy:** executar o 12 e fazer o deploy da versão do Step 18 **logo a seguir**. Separadores abertos da versão anterior que gravem nesse intervalo recebem um erro: as alterações ficam na fila local cifrada como "falhadas", e a versão nova cifra-as ao "Reintentar". Nada é perdido.
- **Reverter:** bloco ROLLBACK comentado no fim do ficheiro. **Atenção:** apagar as tabelas de chaves torna os dados já cifrados ilegíveis para sempre. Só reverter numa base sem dados cifrados.
- **Validação local:** `database/tests/run-security-local.sh` insere uma linha antiga em claro, aplica o 12 duas vezes, corre 07/08/99, o 13 antes (PENDENTE) e depois da migração (16 validadas) e `database/tests/behaviour-12.sql` (28 verificações: RLS das chaves A/B, `anon` recusado, setup único, conflitos, rotação exige todas as versões, purge, KDF fraco recusado, envelope obrigatório nas escritas novas, linha antiga em claro continua válida e é migrável para envelope). **Não foi executado em nenhum projeto Supabase.**

## 15. Script 13 — Validar as colunas cifradas (Step 18, depois da migração)

Para que serve: as restrições `…_sealed` do 12 são `NOT VALID` (não verificam as linhas antigas). Quando todos os utilizadores tiverem entrado na versão do Step 18 e a migração tiver terminado (Configuración → Cifrado → "Datos anteriores: Todos cifrados"), o 13 confirma que já não há texto em claro e valida-as.

- **Como:** SQL Editor (§2). Não altera dados; pode ser repetido as vezes que for preciso.
- **Resultado:** uma mensagem `OK <restrição>` por restrição validada ou `PENDENTE <tabela>.<coluna> — n linha(s)` para as que ainda têm texto em claro (essas ficam por validar; repetir mais tarde). A tabela final lista as 16 restrições com `convalidated`.
- **Reverter:** não é preciso; para voltar a `NOT VALID` seria necessário recriar a restrição (`alter table … drop constraint …; alter table … add constraint … not valid;`).

