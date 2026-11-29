# Step 18 — Relatório de testes (cifragem ao nível da aplicação e gestão de chaves)

Data: 2026-11-29. Resultados obtidos numa **extração limpa** do `AUREON-FINAL-RELEASE.zip` (`npm ci` → verificações). Nenhum SQL foi executado no Supabase; nenhum projeto real foi usado. Dados, frases e códigos sempre fictícios (EJEMPLO-FICTICIO).

## Resultados

| Verificação | Comando | Resultado |
| --- | --- | --- |
| Dependências, ESLint, TypeScript strict, guardas, schemas, dados | `npm run check` | OK |
| Testes unitários e de integração | `npm test` (dentro do `check`) | **644 passaram** (52 ficheiros) |
| Build sem Supabase + guarda de artefactos | `npm run build` + `guard:artifacts` | OK |
| Build em modo Supabase + guarda | `npm run build:e2e:supabase` + guarda | OK |
| E2E — todos os módulos, desktop e iPhone (cada teste é um dispositivo novo que desbloqueia com a frase) | `npm run test:e2e` | **105 passaram**, 2 ignorados (só desktop/só telemóvel) |
| E2E — autenticação, reposição da palavra-passe, migração | `npm run test:e2e:supabase` | **16 passaram** |
| SQL Step 13 + 09 (2 clusters PostgreSQL 16) | `run-local.sh` | OK (08: 189 verificações) |
| SQL Step 15 + 10 + 11 + **12/13** (2 clusters; também com `AUREON_SKIP_09=1`) | `run-security-local.sh` | OK — `security/08` 169 verificações depois do 12 e do 13; 99 (isolamento) OK; behaviour-10 22/22; behaviour-11 27/27; **behaviour-12 28/28**; 13 antes da migração = `PENDENTE accounts.name`, depois = 16 restrições validadas |

## Cobertura pedida (§13 do brief)

| Requisito | Onde |
| --- | --- |
| AES-256-GCM (ida e volta, IV 96 bits, etiqueta 128 bits) | `encryption-keys.test.ts` |
| IV aleatório | 50 cifragens do mesmo valor → 50 textos e 50 IV diferentes |
| Validação da etiqueta / texto cifrado adulterado | bit alterado na cifra, na etiqueta, no IV; texto truncado → `DECRYPTION_FAILED` |
| Texto cifrado inválido | formatos errados, versão desconhecida, versão de chave inexistente |
| Chave errada | outra chave do mesmo utilizador e chave de outro utilizador |
| Isolamento entre utilizadores | AAD com `userId`; mesma frase em dois utilizadores não abre o material do outro; RLS das tabelas de chaves (behaviour-12, A/B); Server Actions (`supabase-auth.test.ts`) |
| Troca de envelopes | outro registo, campo ou entidade → recusado (AAD) |
| Derivação de chaves | PBKDF2-SHA-256 600 000 com sal aleatório; KDF enfraquecido recusado (app, Zod, CHECK SQL); código de recuperação 160 bits / HKDF |
| Embrulho / desembrulho | DEK presa a utilizador, versão e raiz; chaves em memória não extraíveis |
| Rotação | DEK (novo com `k2`, histórico com `k1` legível, rotação concorrente = conflito); raiz (todas as DEK reembrulhadas, código novo, cofre antigo obsoleto) |
| Retoma de rotação interrompida | falha antes do commit = nada muda; falha antes da purga = material novo abre e `resumePendingPurge` termina |
| Recuperação | código → frase nova + código novo; frase e código antigos deixam de funcionar; dados intactos (serviço e interface) |
| Persistência cifrada | linhas no "Supabase" só com envelopes (FakeCloud, servidor HTTP falso, PostgreSQL); E2E: `/__test/raw` sem nomes, frase nem código |
| Fila cifrada | fila só com texto cifrado; repetição envia o **mesmo** texto cifrado com o mesmo `operation_id`; sem duplicados |
| Decifragem em vários dispositivos | outro navegador desbloqueia e lê (integração e E2E `sync.spec`) |
| Migração dos dados em claro | inventário → cifrar → atualizar → verificar presença e conteúdo → estado → limpeza do nome do Auth; sem duplicados |
| Migração interrompida | falha de rede na verificação → nada perdido; novo arranque termina; terceiro arranque sem trabalho |
| Conflito durante a migração | valor mais recente de outro dispositivo não é sobrescrito |
| Logout | `Keyring` bloqueado; nada cifra nem decifra |
| Mudança / reposição da palavra-passe de login | não toca no material de chaves (integração); E2E: reposição → novo dispositivo entra com a palavra-passe nova e abre os dados com a **mesma** frase |
| Servidor recusa texto em claro | Server Actions (`invalid-input`), FakeCloud, CHECK `…_sealed` (behaviour-12) |
| Nunca devolver dados corrompidos | um campo que não abre faz falhar o registo inteiro |
| Interface | `encryption-ui.test.tsx`: configuração (validações, código mostrado uma vez, confirmação do último grupo), desbloqueio (erro neutro, campo limpo), recuperação, migração ao entrar, Configuración → Cifrado (versões, rotação da DEK, código novo) |

## Testes novos

`tests/integration/encryption-keys.test.ts` (23), `tests/integration/encryption-migration.test.ts` (8), `tests/integration/encryption-ui.test.tsx` (5), 4 em `supabase-auth.test.ts` (Server Actions de chaves sobre HTTP, limpeza do nome), 5 em `tests/unit/database-schema.test.ts` (SQL 12/13), `database/tests/behaviour-12.sql` (28), passos E2E em `auth.setup.ts`, `auth.spec.ts`, `sync.spec.ts` e `supabase-auth.spec.ts`.

## Testes alterados

- Os testes de dados passaram a cifrar antes das Server Actions e a decifrar o que volta (um "navegador de teste" com chaves reais); os dados "de antes do Step 18" entram com `seedLegacy` (em claro, como na base real).
- `tests/setup.ts` cria e desbloqueia chaves para o utilizador de teste (só cerimónia rápida; chaves reais).
- E2E: o utilizador fictício cria as chaves no `auth.setup`; cada contexto de teste é um dispositivo novo e desbloqueia com a frase fictícia antes de começar.
- `transactions-create.test.tsx`: espera as categorias iniciais (semeadas de forma assíncrona) em vez de assumir que já existem.
