# Backup e recuperação (Step 19)

> Estado (2026-11-29): **implementado e testado localmente** — respaldo JSON, exportações CSV, restauração com pré-visualização. **Não há alterações à base de dados** (nenhum SQL novo). A estratégia de backups geridos do Supabase (§7) é **procedimento documentado**: nada foi configurado nem verificado num projeto real.

Código: [`src/services/backup/backup.ts`](../../src/services/backup/backup.ts), [`src/services/backup/csv.ts`](../../src/services/backup/csv.ts), interface em [`src/features/settings/backup-panel.tsx`](../../src/features/settings/backup-panel.tsx) (Configuración → Respaldo y exportación).

## 1. Três coisas diferentes

| | Respaldo JSON da app | Exportação CSV | Backups geridos do Supabase |
| --- | --- | --- | --- |
| Para quê | Guardar e restaurar **os dados de uma conta** | Informes e folhas de cálculo | Recuperar **a base de dados inteira** (todas as contas) |
| Quem o faz | O utilizador, no navegador | O utilizador, no navegador | A plataforma Supabase (depende do plano) |
| Conteúdo | Todos os registos e relações, configurações e preferências do perfil | Uma tabela por ficheiro, só registos ativos | Tudo, incluindo Auth e material de chaves embrulhado |
| Cifra | Textos sensíveis cifrados com as chaves da conta (Step 18) | **Nenhuma** (texto simples) | A do fornecedor; os textos já estão cifrados pela app |
| Restaura? | Sim, na mesma conta, com as mesmas chaves | Não | Sim, o projeto inteiro (ou um projeto novo) |

O exportador antigo (`src/services/exchange`, formato `pfm.export`, Step 02) continua a existir só para a cópia de segurança dos dados **locais anteriores ao Step 16** (ecrã de migração). Não é o respaldo do Step 19.

## 2. Formato do respaldo JSON (`aureon.backup`, versão 1)

```jsonc
{
  "format": "aureon.backup", "formatVersion": 1,
  "backupId": "<uuid v7>", "createdAt": "2026-11-29T15:00:00-03:00",
  "app": { "name": "AUREON", "version": "0.1.0" }, "schemaVersion": "2.4.0",
  "owner": { "userId": "<uuid da conta>" },
  "encryption": { "scheme": "aureon-field-envelope", "envelopeVersion": 1, "algorithm": "A256GCM",
                  "rootVersion": 1, "keyVersions": [1], "note": "…" },   // versões, NUNCA chaves
  "pendingChanges": 0,
  "counts": { "accounts": 3, "transactions": 120, … },
  "data": { "records": { "accounts": [ … ], … },   // as 9 entidades, incluindo registos eliminados (soft delete)
            "settings": { … }, "profile": { "fullName": "enc:v1:…", "phone": "enc:v1:…", … } },
  "integrity": { "algorithm": "SHA-256", "sha256": "<hex>", "seal": "enc:v1:A256GCM:k1:…" }
}
```

- **Cifra:** os mesmos envelopes do Step 18 (`enc:v1:A256GCM:k<n>:…`), feitos com o `Keyring` da conta, com o mesmo AAD (`utilizador|entidade|registo|campo`). Não há uma segunda implementação de cifra. Importes, datas e relações ficam em claro, como no Supabase (risco residual documentado em [encryption.md](../security/encryption.md) §7).
- **Sem segredos:** nenhuma chave (nem embrulhada), frase, código de recuperação, token, palavra-passe ou e-mail. Só as versões das chaves necessárias para abrir. Testado.
- **Integridade em duas camadas:**
  1. `sha256` do JSON canónico sem o bloco `integrity` → deteta corrupção e truncagem, mesmo sem chaves;
  2. `seal` = esse hash cifrado com a chave de dados da conta (AAD `utilizador|backups|<backupId>|sha256`) → quem editar o ficheiro e recalcular o hash **não** consegue refazer o selo sem as chaves (adulteração detetada). Envelopes trocados entre registos também falham (AAD).
- **Nome:** `aureon-respaldo-AAAA-MM-DD.json`. Feito a partir da cópia de trabalho (o que o utilizador vê, incluindo alterações ainda na fila; o campo `pendingChanges` avisa).

## 3. Restauração (11 passos)

| # | Passo | Implementação |
| --- | --- | --- |
| 1 | Escolher o ficheiro | `<input type=file>` no painel; nada sai do navegador |
| 2 | Estrutura | JSON válido, `format`, esquema Zod estrito, contagens = registos (truncagem) |
| 3 | Versão | `formatVersion` = 1; `schemaVersion` mesma major e não mais recente que a app |
| 4 | Integridade | SHA-256; depois o selo cifrado (passo 5) |
| 5 | Cifra e dono | `owner.userId` = conta atual; chaves desbloqueadas; versões das chaves presentes; o selo abre e coincide; **todos** os campos sensíveis vêm cifrados e abrem; cada registo passa no esquema do domínio |
| 6 | Pré-visualização | tabela por entidade: no respaldo · a acrescentar · já existem · em conflito · bloqueados |
| 7 | Duplicados e conflitos | por **id estável**: ausente → acrescentar; igual → omitir; diferente → conflito (indica qual foi modificado por último) |
| 8 | Resumo | conflitos e bloqueados listados; preferências e perfil **nunca** são alterados |
| 9 | Confirmação | diálogo explícito; conflitos só são substituídos com a caixa "Usar a versão do respaldo" marcada |
| 10 | Execução | pela arquitetura existente: transação da cópia de trabalho → `onCommit` → `SyncEngine.submit` (cifra, idempotência por `operation_id`, fila offline) → `aureon_sync_push`; lotes de 100 de uma entidade, cada um atómico no servidor; cada registo é relido dentro da transação (uma alteração feita entretanto nunca é sobrescrita) |
| 11 | Verificação | `syncNow` e leitura de volta de cada registo escrito no Supabase: presente, cifrado e a decifrar para o mesmo valor |

**Integridade relacional:** um registo cuja referência (conta, categoria, tarjeta, recorrência, conta doméstica, meta, movimento, categoria-pai) não existe nem nos dados atuais nem no respaldo fica **bloqueado**, e com ele os que dependem dele (repetido até estabilizar). Também se bloqueia um aporte que violaria "um aporte vivo por movimento" (índice único da base).

**Conflito escolhido pelo utilizador:** gravado como uma atualização normal (`rev + 1`, `base_rev` = atual) — concorrência otimista do SQL 10.

## 4. Falhas e recuperação

| Situação | Comportamento |
| --- | --- |
| JSON inválido, ficheiro cortado | `invalid-json` / `incomplete`; nada é escrito |
| Não é um respaldo AUREON | `not-a-backup` |
| Versão não suportada | `unsupported-version` (atualizar a app) |
| Conteúdo alterado | `corrupted` (hash) ou `tampered` (selo) |
| Respaldo de outra conta | `wrong-owner` antes de decifrar; mesmo editando o dono, as chaves da outra conta não abrem nada |
| Chaves bloqueadas | `keys-locked` (desbloquear com a frase) |
| Chaves diferentes / em falta | `cannot-decrypt` — explicado; **sem frase nem código, os dados não se recuperam** (ver §6) |
| Registos inválidos | `invalid-records`; nada é escrito |
| Fila com pendentes ou conflitos | `sync-pending`: resolver primeiro em "Datos y sincronización" (evita misturar estados) |
| Sem ligação | `offline`: a restauração exige ligação para verificar |
| Lote recusado pelo servidor | `write-failed`: esse lote não ficou em lado nenhum (atómico), os anteriores ficam; estado `partial` |
| Rede perdida a meio | os lotes ficam na fila cifrada (Step 17); relatório com "pendentes"; enviados ao voltar a ligação |
| Registo recusado (lápide: eliminado antes) | contado como "rechazado"; a cópia de trabalho é recarregada do Supabase (sem divergência local/nuvem) |
| Separador fechado a meio | estado `running/partial` em `localStorage` (`aureon.restore.<uid>`, só contagens e ids); o painel avisa; repetir com o mesmo ficheiro completa (o que existe é omitido — idempotente) |

Nada é apagado em nenhum momento (nem no IndexedDB, nem no Supabase).

## 5. Exportações CSV

Ficheiros: `transacciones`, `cuentas`, `categorias`, `recurrencias`, `cuentas_domesticas`, `presupuestos`, `metas`, `aportes_metas` (`aureon-<nome>-AAAA-MM-DD.csv`).

- UTF-8 com BOM (o Excel reconhece a codificação); separador `;` e vírgula decimal (convenção das folhas de cálculo em es-AR); sem separador de milhares; datas ISO `AAAA-MM-DD`; CRLF; aspas RFC 4180.
- Colunas em snake_case sem acentos, iguais entre ficheiros (`id`, `moneda`, `importe`, `categoria`, `cuenta`…); nomes de conta/categoria resolvidos (subcategoria como `Pai > Filha`); despesas com sinal negativo em `transacciones`.
- Proteção contra injeção de fórmulas: texto que começa por `= + - @`, tab ou CR leva um apóstrofo.
- Registos eliminados (soft delete) ficam de fora. **Texto simples**: o painel avisa antes de descarregar. Não servem para restaurar.

## 6. Cifra e recuperação das chaves

- O respaldo abre com as chaves da conta enquanto existirem: depois de **rodar a chave de dados** (as versões antigas ficam), de **rodar a chave raiz** (as chaves de dados são reembrulhadas, não mudam) ou de **recuperar com o código** (idem), os respaldos antigos continuam a abrir.
- Se as chaves estiverem bloqueadas: desbloquear com a frase; se a frase foi esquecida: recuperar com o código (Step 18) e depois restaurar.
- **Sem frase e sem código, ou numa conta nova** (outras chaves), o respaldo **não pode ser decifrado** e a app diz isso — não se promete recuperação.
- O ficheiro não contém material de chaves; guardá-lo noutro lado não enfraquece a cifra. Quem tiver o ficheiro e as chaves da conta lê-o; quem tiver só o ficheiro vê importes, datas e a estrutura (como no Supabase).

## 7. Backups geridos do Supabase (procedimento operacional — não verificado)

O que a documentação oficial do Supabase diz (consultada a 2026-11-29; confirmar no painel antes de confiar):

- Backups diários automáticos só nos planos **Pro, Team e Enterprise** (retenção de 7, 14 e até 30 dias), em **Database → Backups**. O plano **Free não tem backups automáticos**.
- **Point-in-Time Recovery (PITR)** é um add-on pago; RPO de cerca de 2 minutos no pior caso; com PITR ativo deixam de ser feitos os backups diários.
- Os backups da base **não incluem os objetos do Storage** (o AUREON não usa Storage).

**Estado no AUREON:** desconhecido. Não há evidência de qual plano o projeto usa nem de que um backup tenha sido restaurado alguma vez. **Não assumir que existe.**

**Procedimento recomendado (manual):**
1. No painel: Database → Backups. Anotar o plano, se há backups diários e a data do mais recente; se o plano for Free, só os respaldos JSON dos utilizadores protegem os dados.
2. Ensaio de restauração (uma vez, e depois de mudanças grandes): restaurar o backup mais recente para um **projeto novo** ("Restore to new project"), nunca por cima da produção; ligar uma cópia local da app a esse projeto; entrar com uma conta de teste fictícia; confirmar que os dados abrem com a frase de cifrado.
3. Registar o tempo de recuperação real e o que não sobreviveu.
4. Restauração real de produção (desastre): afeta todas as contas; restaura também `encryption_*` (material de chaves embrulhado) e `sync_operations` — as chaves continuam a corresponder aos dados do mesmo momento. Alterações feitas depois do backup perdem-se no servidor; os dispositivos com fila pendente reenviam-nas (idempotência por `operation_id`).
5. **Limitação importante:** um backup da base restaura os dados **cifrados**; não recupera chaves que o utilizador perdeu (sem frase nem código, continuam ilegíveis).

## 8. Limitações

- A restauração não altera preferências nem perfil (só informa se diferem).
- Restauração apenas para a mesma conta (`owner.userId`), por desenho; migrar dados entre contas não é suportado.
- Um registo cujo id foi eliminado antes no servidor (lápide do Step 17) não pode ser recriado pela restauração (é reportado).
- Respaldos até 50 MB; o processamento é feito em memória no navegador.
- A verificação compara os textos decifrados e o importe de cada registo escrito; não reconcilia saldos (calculados).
- Exportações CSV em texto simples; uma folha de cálculo pode reinterpretar formatos ao abrir.
