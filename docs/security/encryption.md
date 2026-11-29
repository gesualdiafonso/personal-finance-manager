# Cifragem ao nível da aplicação e gestão de chaves (Step 18)

> Estado: implementado no código e validado localmente (testes unitários/integração, E2E contra o servidor Supabase **falso**, SQL em dois clusters PostgreSQL 16 de emulação). **Os scripts 12 e 13 não foram executados em nenhum projeto Supabase** — são manuais (ver §11).

## 1. O que isto é — e o que não é

O AUREON cifra **no navegador**, antes de qualquer envio, os campos de texto que descrevem a vida financeira do utilizador. O Supabase guarda envelopes cifrados e material de chaves **embrulhado**; nunca recebe uma chave em claro, a frase de cifrado nem o código de recuperação.

**Não é "cifragem ponta-a-ponta" no sentido forte** e a app não o afirma em lado nenhum:

- o código que cifra é servido pelo próprio servidor da app; quem controlar esse servidor (ou injetar JavaScript na página) pode alterar o código e capturar a frase ou as chaves enquanto a app está aberta;
- os **importes, moedas, datas, tipos, estados, categorias (ids) e relações** continuam em claro (ver §7) — o Supabase e quem tiver acesso à base veem a *forma* das finanças (quanto, quando, com que frequência), não as descrições;
- um dispositivo comprometido (malware, extensão maliciosa, alguém com o navegador aberto) vê tudo o que o utilizador vê.

O que a cifragem **garante**: uma cópia da base de dados (fuga, backup roubado, acesso indevido ao painel, um `service_role` exposto) não revela nomes de contas, instituições, descrições, notas, nomes de metas/orçamentos/faturas nem o nome, telefone e região do perfil.

## 2. Normas usadas (só Web Crypto)

| Uso | Primitiva | Parâmetros |
| --- | --- | --- |
| Campos e embrulho de chaves | AES-256-GCM | IV de 96 bits aleatório por operação (`crypto.getRandomValues`), etiqueta de 128 bits, AAD obrigatório |
| Frase de cifrado → chave | PBKDF2-SHA-256 | 600 000 iterações, sal aleatório de 128 bits por envelope |
| Código de recuperação → chave | HKDF-SHA-256 | o código já tem 160 bits de entropia (não precisa de alongamento) |
| Chave raiz → subchave de embrulho | HKDF-SHA-256 | `salt = userId`, `info = aureon/v1/dek-wrap/<versão raiz>` |
| Aleatoriedade | `crypto.getRandomValues` | nunca `Math.random()` |

Nenhum algoritmo próprio, nenhuma dependência nova. Código: `src/services/crypto/{field-envelope,keys,keyring,key-service,encryption-migration}.ts`.

## 3. Hierarquia de chaves

```
frase de cifrado ──PBKDF2──┐                     código de recuperação ──HKDF──┐
                           ▼                                                    ▼
                 envelope "passphrase"                                envelope "recovery"
                 (AES-GCM, no Supabase)                               (AES-GCM, no Supabase)
                           └──────────────┬─────────────────────────────────────┘
                                          ▼
                         Chave Raiz do Utilizador (URK, 256 bits, aleatória)
                                          │ HKDF(URK, userId, "aureon/v1/dek-wrap/<raiz>")
                                          ▼
                 Chaves de dados DEK v1, v2, … (256 bits, aleatórias; embrulhadas, no Supabase)
                                          │ AES-256-GCM, AAD = utilizador|entidade|registo|campo
                                          ▼
                         envelopes dos campos (enc:v1:A256GCM:k<v>:…)
```

- **Por utilizador**: cada conta tem a sua URK e as suas DEK; nada é partilhado. O AAD de cada envelope inclui o `userId`, por isso um envelope de outro utilizador não abre nem com a mesma frase (testado).
- **Separadas da autenticação**: a frase de cifrado não é a palavra-passe de login. Mudar ou repor a palavra-passe no Supabase Auth não toca em nenhuma chave (testado em integração e E2E). O Supabase Auth **não** gere chaves de cifragem — não se assume isso em lado nenhum.
- **Em memória**: depois de desbloqueadas, a URK e as DEK existem só como `CryptoKey` **não extraíveis**; os bytes em claro são apagados (`fill(0)`) logo após a importação. O "logout" bloqueia o `Keyring` (as chaves são descartadas).

## 4. Formato do envelope

```
enc:v1:A256GCM:k<versão da DEK>:<IV base64url, 16 car.>:<cifra+etiqueta base64url>
```

- `v1` versão do formato; `A256GCM` algoritmo; `k<n>` versão da chave de dados que cifrou.
- AAD = `aureon|<cabeçalho>|<userId>|<entidade>|<idDoRegisto>|<campo>`: o envelope está preso ao seu lugar — copiado para outro registo, campo, tabela ou utilizador, **não abre** (sem troca silenciosa de valores).
- Máximo 8 100 caracteres (validado na app e por `public.aureon_is_sealed` na base).
- Qualquer bit alterado (cifra, IV, etiqueta, cabeçalho) ⇒ `DECRYPTION_FAILED`. **Nunca** se devolve um valor parcial ou corrompido: o registo inteiro falha e a sessão mostra o erro.

## 5. Onde vive cada coisa

| Item | Onde | Forma |
| --- | --- | --- |
| Frase de cifrado | só na cabeça do utilizador | nunca guardada nem enviada |
| Código de recuperação | com o utilizador (mostrado **uma vez**) | nunca guardado nem enviado; só o envelope que ele abre |
| URK, DEK | memória do separador | `CryptoKey` não extraível |
| Envelopes da URK e DEK embrulhadas | Supabase (`encryption_*`, SQL 12, RLS) | AES-GCM |
| "Lembrar neste dispositivo" | IndexedDB `aureon-sync`, store `vault` | URK selada com a chave do dispositivo do Step 17 (AES-KW + AES-GCM, chave não extraível) |
| Campos sensíveis | Supabase, fila e cache locais | envelopes; a fila e a cache são ainda cifradas em repouso (Step 17) |

Nada disto vai para `localStorage`, `sessionStorage`, URLs ou registos (`console`). O estado da migração (`aureon.encryption-migration.<uid>`) guarda apenas contagens.

**Sobre "lembrar neste dispositivo"** (ligado por defeito, explicado no ecrã): protege contra a cópia dos ficheiros do navegador e contra outra conta no mesmo navegador; **não** protege contra quem use este navegador com a sessão aberta, nem contra JavaScript malicioso na origem. Desligado, a frase é pedida em cada arranque. "Olvidar este dispositivo" (Configuración → Cifrado) apaga o cofre.

## 6. Fluxos

### 6.1 Primeira vez (`needs-key-setup`)
1. Depois do login e **antes de qualquer dado** ser carregado: o utilizador escolhe a frase (≥ 12 caracteres, confirmação).
2. O navegador gera URK, DEK v1 e um código de recuperação (160 bits, Crockford base32, 8 grupos de 4).
3. Envia `aureon_keys_setup` com os dois envelopes e a DEK embrulhada; a função recusa se já houver chaves (nunca substitui em silêncio).
4. **Verifica**: volta a ler o material e abre-o com a frase antes de o usar.
5. Mostra o código **uma vez**; só continua quando o utilizador escreve o último grupo.

### 6.2 Desbloquear (`needs-unlock`)
Noutro dispositivo (ou sem "lembrar"): a frase abre o envelope `passphrase`. Frase errada ⇒ mensagem neutra (`AUTH_FAILED`), campo limpo. Sem rede e sem cofre local ⇒ não há dados (não se inventa nada).

### 6.3 Recuperar (frase esquecida)
O código abre o envelope `recovery`; o utilizador define uma frase nova; é emitido **um código novo** (o usado deixa de funcionar). Os dados e as DEK não mudam. Os envelopes antigos só são eliminados (`aureon_keys_purge`) **depois** de os novos terem sido lidos do servidor e abertos com os segredos novos.

### 6.4 Recuperação — o que **não** é possível
Sem a frase **e** sem o código, ninguém (nem o AUREON, nem o Supabase) consegue decifrar os dados. É a consequência direta de as chaves nunca estarem no servidor. O ecrã do código diz isto explicitamente. Uma reposição da palavra-passe de login **não** dá acesso às chaves — e também não as destrói.

### 6.5 Mudar a frase · novo código
Configuración → Cifrado. Ambos pedem a frase atual; escrevem o envelope novo, verificam e só então removem o anterior.

## 7. Campos cifrados

| Entidade | Campos cifrados |
| --- | --- |
| accounts | `name`, `institution` |
| categories | `name` |
| cards | `name` |
| recurrences | `description`, `notes` |
| bills | `name`, `description`, `notes` |
| transactions | `description`, `notes` |
| budgets | `name`, `description` |
| goals | `name`, `description` |
| goal_contributions | `description` |
| profiles | `full_name`, `phone`, `region` |

**Ficam em claro (risco residual, aceite e documentado):** importes, moedas, câmbios, datas, tipos, estados, ids/FKs, país, preferências e e-mail de login. As regras do Step 13 (CHECK de importes, FKs compostas, triggers de saldo/consistência) precisam deles no servidor; cifrá-los exigiria mover toda a integridade financeira para o cliente. Números de cartão ou de conta completos **nunca** são guardados (regra anterior, mantida).

**Consequência — verificação "sem número de cartão"**: a CHECK `has_no_card_number()` do Step 13 continua a aplicar-se ao texto em claro antigo, mas não consegue ver dentro de um envelope. A mesma regra corre **no cliente** (`src/domain/schemas.ts`) antes de cifrar; o servidor valida a estrutura do registo com os envelopes substituídos por um marcador (`validateSealedRecord`), e recusa texto sensível em claro em escritas novas (Server Action + CHECK `…_sealed`).

**Nome do registo**: o nome escrito no registo fica no `user_metadata` do Supabase Auth. Depois de o perfil estar cifrado e verificado, a app apaga `full_name` desse metadata (`scrubSignupName`).

## 8. Rotação

- **Chave de dados** (`aureon_keys_add_data_key`, conflito `AU409` se outra rotação ganhou): o novo é cifrado com `k<n+1>`; as versões anteriores ficam (`retired`) e continuam a abrir o histórico. Nada é recifrado.
- **Chave raiz** (`aureon_keys_rotate_root`, pede a frase): URK nova; **todas** as DEK são reembrulhadas (a função recusa se faltar alguma versão); envelopes novos e **código de recuperação novo**. Atómica no servidor; os embrulhos antigos ficam (`retired`/`superseded`, `rotation_state = purge-pending`) até a app **verificar** o material novo; só então `aureon_keys_purge`.
- **Retoma segura**: falha antes do commit ⇒ nada mudou. Falha entre o commit e a limpeza (separador fechado) ⇒ no próximo desbloqueio, com o material novo já aberto, a app corre `resumePendingPurge`. Nunca se apaga a chave anterior antes de a nova estar verificada.
- Os outros dispositivos com cofre de uma raiz antiga deixam de abrir em silêncio (o cofre é considerado obsoleto) e pedem a frase.

## 9. Integração com a camada de dados e a fila (Step 17)

- `SyncEngine.submit` cifra o registo **uma vez**, antes de o enviar ou pôr em fila: a operação guardada já leva os envelopes, por isso uma repetição (resposta perdida, backoff) envia **exatamente o mesmo texto cifrado** com o mesmo `operation_id` — a idempotência do SQL 11 mantém-se (testado).
- Operações em fila de antes do Step 18 (texto em claro) são cifradas no envio e regravadas cifradas; com as chaves bloqueadas a fila **para** (não envia em claro — sem alternativa insegura).
- `pull`/`load`/conflitos: os registos chegam cifrados e são abertos no cliente; um envelope que não abre faz falhar o carregamento (`DECRYPTION_FAILED`), nunca mostra lixo.
- O material de chaves nunca entra na fila.

## 10. Migração dos dados em claro (10 passos)

`migrateToEncryption` corre depois do desbloqueio sempre que o carregamento encontra texto sensível em claro (estado `encrypting`, com progresso):

1. **Inventário** — no carregamento, ids dos registos com campos em claro (por entidade) e o perfil.
2. **Chaves** — exige o `Keyring` desbloqueado do próprio utilizador.
3. **Lotes** — 250 registos por lote, por ordem de dependências.
4. **Cifrar** — cada registo é regravado (`rev + 1`) pela camada de dados ⇒ o motor cifra.
5. **Atualizar** — enviado pelo `SyncEngine` (idempotente); conflito com outro dispositivo ⇒ nada é sobrescrito.
6. **Verificar presença** — `fetchRecords`: nenhum campo sensível em claro no servidor.
7. **Verificar conteúdo** — o envelope abre e é igual ao valor que a app tem.
8. **Estado** — `done` ou `partial` (só contagens, em `localStorage`).
9. **Limpeza** — nome do registo removido do metadata do Auth (após o perfil verificado).
10. **Retoma** — interrompido (rede, separador), o próximo arranque refaz o inventário a partir do servidor e continua; sem duplicados (os ids não mudam). "Continuar y terminar después" deixa usar a app; nada é apagado.

Depois de **todos** os utilizadores migrarem, `13_encryption_validate.sql` valida as 16 restrições `…_sealed` (ver §11).

## 11. Base de dados (SQL 12 e 13 — manuais)

- **12_encryption.sql** — `aureon_is_sealed`, as três tabelas `encryption_*` (RLS, 11 políticas `aureon_encryption_*_owner`, GRANT mínimos), sete funções `aureon_keys_*` (todas `SECURITY INVOKER`, `search_path` vazio, só `authenticated`), CHECK de texto relaxadas para "envelope OU texto antigo válido", e 16 CHECK `…_sealed` **NOT VALID** (obrigam o envelope em escritas novas; as linhas antigas continuam válidas). Sem `service_role`, sem `SECURITY DEFINER`, sem RLS desligada. Bloco ROLLBACK comentado no fim (apagar as tabelas de chaves torna os dados cifrados ilegíveis).
- **13_encryption_validate.sql** — para cada restrição `…_sealed`, conta valores ainda em claro; valida-a se forem 0 (`OK`) ou indica `PENDENTE <tabela>.<coluna> — n linha(s)`. Não altera dados. Pode ser repetido.
- Instruções passo a passo: `database/sql/README.md` §14–§15 e `docs/SUPABASE_SETUP.md` §14.

## 12. Modelo de ameaças

| Ameaça | Mitigação | Residual |
| --- | --- | --- |
| Fuga/cópia da base ou backup | campos sensíveis cifrados; chaves só embrulhadas | importes, datas, estrutura visíveis |
| `service_role` exposto / admin curioso | idem; RLS mantém o isolamento entre utilizadores | idem |
| Outro utilizador autenticado | RLS (Step 15) + AAD com `userId` + chaves por utilizador | — |
| Envelope trocado/alterado no servidor | AES-GCM + AAD (registo, campo, entidade, utilizador) ⇒ erro | um envelope **antigo do mesmo campo** pode ser reposto (sem anti-replay); a coluna `rev` e os conflitos limitam o efeito |
| Frase fraca + base roubada | PBKDF2 600 000, sal por envelope, mínimo de 12 caracteres | ataque de dicionário offline continua possível contra frases fracas |
| Downgrade do KDF guardado | CHECK no SQL 12 + Zod + `openRoot` recusam iterações < 600 000 | — |
| Ficheiros do navegador copiados | fila/cache/cofre cifrados com chave não extraível | — |
| Dispositivo comprometido / XSS / extensão | **nenhuma** (limitação do modelo de navegador) | total enquanto a app está aberta |
| Servidor da app comprometido | **nenhuma** (serve o código que cifra) | total |
| Frase e código perdidos | — | dados irrecuperáveis (por desenho) |
| Reposição da palavra-passe de login | as chaves não dependem dela | — |

## 13. Limitações do navegador

- A memória do separador não pode ser completamente protegida: `CryptoKey` não extraível impede a exportação pela API, não impede código malicioso de **usar** a chave enquanto a página está aberta.
- `fill(0)` em `Uint8Array` reduz a janela, mas o motor JavaScript pode ter cópias que não controlamos; as strings (a frase) não podem ser apagadas.
- PBKDF2 a 600 000 iterações demora ~0,3–1 s em portáteis e mais em telemóveis antigos; é o compromisso recomendado (OWASP 2023) para PBKDF2-SHA-256. Argon2 não existe na Web Crypto e não se acrescentou uma dependência.

## 13-A. Respaldos (Step 19)

Os respaldos JSON reutilizam estes envelopes e o mesmo `Keyring` (sem segunda implementação de cifra) e acrescentam um selo de integridade com AAD `utilizador|backups|<id>|sha256`. Não contêm material de chaves. Ver [backup-recovery.md](../architecture/backup-recovery.md).

## 14. Testes (§13 do pedido)

`tests/integration/encryption-keys.test.ts` (23), `encryption-migration.test.ts` (8), `encryption-ui.test.tsx` (5); `supabase-auth.test.ts` (Server Actions de chaves + recusa de texto em claro, sobre HTTP); `tests/unit/database-schema.test.ts` (SQL 12/13 estático); `database/tests/behaviour-12.sql` (28 verificações em PostgreSQL real); E2E (`auth.setup`, `auth.spec`, `sync.spec`, `supabase-auth.spec`). Relatório: `docs/testing/step-18-test-report.md`.
