# Motor de sincronização (Step 17)

Estado: 2026-11-29. O Supabase continua a ser a **fonte única de verdade**. O Step 17 acrescenta uma camada de sincronização no browser que permite usar a app sem rede durante algum tempo, envia as alterações pendentes quando a ligação volta e mantém vários dispositivos coerentes, **sem criar uma segunda base de dados financeira**.

Ver também: [supabase-data.md](supabase-data.md) (camada de dados, Step 16), [data-security.md](data-security.md) (desenho de cifragem aprovado), [../../database/sql/README.md](../../database/sql/README.md) §13 (script 11), [../testing/step-17-test-report.md](../testing/step-17-test-report.md).

## 1. Arquitetura

```mermaid
flowchart LR
  subgraph Browser
    UI["Módulos"] --> Repo["Repositórios"] --> Mem[("Cópia de trabalho<br/>em memória")]
    Mem -->|onCommit| Eng["SyncEngine<br/>(um por sessão)"]
    Eng -->|"sem rede / servidor em baixo / sessão expirada"| Q[("IndexedDB aureon-sync<br/>fila cifrada · cópia cifrada")]
    Eng -->|"pull incremental"| Mem
  end
  Eng -->|"push (idempotente)"| SA["Server Actions"]
  SA --> Push["aureon_sync_push"] --> PG[("PostgreSQL<br/>RLS")]
  SA --> Pull["aureon_sync_pull"] --> PG
```

| Peça | Ficheiro | Papel |
| --- | --- | --- |
| Motor | `src/services/sync/sync-engine.ts` | Envia ou põe na fila cada alteração; esvazia a fila (FIFO, backoff); pull incremental; conflitos; estado para a interface |
| Armazenamento local | `src/services/sync/sync-store.ts` | IndexedDB `aureon-sync`: `keys`, `queue`, `cache`, `meta` |
| Cifragem | `src/services/sync/sync-crypto.ts` | Desenho B, opção 2 (§5) |
| Sessão | `src/services/cloud/data-session.ts` | Carrega do Supabase (ou da cópia cifrada sem rede), aplica a fila por cima, liga o motor |
| Transporte | `src/services/cloud/transport.ts`, `src/features/data/*` | `push`/`pull` como Server Actions (sessão em cookies `HttpOnly`) |
| Serviço | `src/lib/supabase/data-service.ts` | `pushOperations`/`pullChanges`: valida tudo de novo (Zod) e chama as funções do SQL 11 |
| Base | `database/sql/11_sync_engine.sql` | `aureon_sync_push`, `aureon_sync_pull` (SECURITY INVOKER) |
| Interface | `src/components/layout/sync-status.tsx`, `src/features/settings/local-data-panel.tsx` | Indicador de estado, "Sincronizar ahora", falhas e conflitos |

## 2. Quando sincroniza

Orientado a eventos, sem *polling* contínuo:

| Gatilho | O que faz |
| --- | --- |
| Depois do login / ao abrir a app | Carregamento completo (paginado) → fila aplicada por cima → envio da fila |
| Ligação restabelecida (`online`) | Retira esperas de backoff dos pendentes → envio → pull |
| App volta ao primeiro plano (`visibilitychange`) | Pull (no máximo um a cada 10 s) |
| Depois de uma alteração | Envio imediato; se não for possível, fila + nova tentativa |
| "Sincronizar ahora" (manual) | Como o `online` |
| Outro separador do mesmo utilizador | Pull (BroadcastChannel, sem dados) |
| Temporizador | Um pull a cada 2 min **só com a app visível e online** (barato: um pedido que normalmente vem vazio) |

Nunca correm duas sincronizações ao mesmo tempo: no mesmo separador, um pedido durante uma execução agenda uma única execução seguinte; entre separadores, `navigator.locks` (quando existe) serializa o envio — e o servidor é idempotente de qualquer forma.

**Realtime do Supabase: não usado.** Exigiria entregar o token de acesso ao browser (a sessão vive em cookies `HttpOnly` desde o Step 14) e manteria uma ligação permanente por dispositivo. Os gatilhos acima dão o mesmo resultado prático (ao voltar ao primeiro plano a app atualiza-se) sem enfraquecer a sessão.

## 3. Fila de operações pendentes

Cada alteração da interface é um **grupo** (uma transação em memória: p. ex. pagar uma conta doméstica = conta paga + transação nova). Cada operação do grupo fica na store `queue`:

| Campo | Em claro? | Conteúdo |
| --- | --- | --- |
| `opId` | sim | uuidv7 — chave de idempotência no servidor |
| `userId` | sim | dono autenticado; verificado antes de processar |
| `groupId`, `seq` | sim | grupo atómico e ordem FIFO |
| `entity`, `entityId`, `kind` | sim | tipo de entidade, id do registo, `insert`/`update`/`delete`/`preferences` |
| `createdAt`, `retryCount`, `status`, `nextAttemptAt`, `lastError` | sim | metadados de sincronização (código de erro seguro, nunca mensagens) |
| `payload` | **cifrado** | `{record, baseRev}` ou preferências |
| `server` | **cifrado** | em conflito: a versão do servidor |

A fila sobrevive a recarregamentos e ao fecho da app. Nunca contém tokens, passwords, credenciais nem a `service_role`. Uma operação de outro utilizador nunca é processada: o motor só lê as suas (`userId`) e o conteúdo, ligado ao dono pelo AAD, não abre para outra pessoa (testado com um item adulterado).

**Envio imediato quando possível.** Online e com a fila vazia, a alteração vai logo para o servidor (como no Step 16). Se falhar por rede, servidor indisponível ou sessão expirada, fica na fila e é aplicada na cópia de trabalho — **nunca se perde**. Erros definitivos (validação, referência, permissão) e conflitos com ligação são recusados de imediato, como antes. Com pendentes na fila, as alterações novas entram na fila para manter a ordem.

## 4. Idempotência e duplicados

- **Na base de dados** (não só no cliente): `aureon_sync_push` regista cada operação em `public.sync_operations` (`operation_id` = PRIMARY KEY, do Step 13). Uma operação já registada para o utilizador é ignorada (`duplicates`). Reenviar depois de uma resposta perdida, de um separador fechado a meio ou de vários pedidos repetidos não aplica nada duas vezes.
- O grupo é atómico (uma chamada = uma transação): ou entra tudo, ou nada.
- O cliente só retira da fila o que o servidor confirmou; um envio interrompido é retomado no arranque seguinte.
- Um `operation_id` de outro utilizador é recusado (a chave é global) e nunca é tratado como duplicado.

## 5. Cifragem (desenho aprovado B, opção 2)

Implementa o desenho aprovado em 2026-11-24 ([data-security.md](data-security.md)), sem desvios:

- **DEK** aleatória AES-256-GCM por utilizador; cifra cada payload da fila e a cópia para uso sem rede. IV de 12 bytes novo em cada cifragem.
- **KEK** AES-KW **não exportável**, guardada no próprio IndexedDB como `CryptoKey` (os bytes nunca saem do motor criptográfico do browser); embrulha a DEK.
- **AAD** `aureon.sync|<finalidade>|<userId>|<id>`: um texto cifrado só abre para o seu dono, a sua finalidade e o seu item.
- Só Web Crypto; nenhum algoritmo próprio.

**O que protege:** uma cópia dos ficheiros do perfil do browser. **O que não protege:** quem usa o browser desbloqueado com a sessão aberta — tal como o desenho diz e a interface explica em Configuración. A parte da frase-passe (novo dispositivo, recuperação, exportações cifradas) fica para o Step 18.

### 5.1 Step 18 — conteúdo cifrado antes de entrar na fila

Desde o Step 18 há duas camadas: os campos sensíveis de cada registo são cifrados com as chaves do **utilizador** (envelopes `enc:v1:…`, [encryption.md](../security/encryption.md)) **antes** de o registo ser enviado ou posto em fila, e a fila continua cifrada em repouso com a DEK do dispositivo. A cifragem acontece uma vez em `submit`: uma repetição envia exatamente o mesmo texto cifrado com o mesmo `operation_id` (idempotência intacta). Operações antigas em claro são cifradas no envio; com as chaves bloqueadas, a fila para (nunca envia em claro). O cofre "recordar neste dispositivo" é uma store nova, `vault` (IndexedDB v2), selada com a mesma chave do dispositivo.

## 6. Conflitos

Estratégia por versão (`rev`, já existente desde o Step 1), sem *merge* campo a campo:

| Cenário | Resultado |
| --- | --- |
| O mesmo registo alterado em dois dispositivos | O segundo envio tem `base_rev` desatualizado → AU409 → **conflito**: nada é sobrescrito |
| Editado offline aqui, eliminado (lógico) noutro | A eliminação subiu o `rev` → conflito; a versão do servidor mostra "Eliminado" |
| Registo eliminado fisicamente; um dispositivo offline volta a criá-lo | Lápide em `sync_operations` → `tombstoned`: não ressuscita |
| Várias operações pendentes sobre o mesmo registo | Enviadas por ordem; se uma entrar em conflito, as seguintes sobre esse registo esperam pela decisão; as outras seguem |
| Rede cai a meio de um update | A resposta perdida é reenviada; o servidor reconhece o `operation_id` |

Em conflito, as duas versões ficam guardadas (a do utilizador na fila; a do servidor cifrada ao lado) e Configuración → Datos en la nube mostra-as lado a lado:

- **Conservar mi versión**: reenviada por cima da revisão atual do servidor (`base_rev` = revisão do servidor); as alterações seguintes ao mesmo registo deslocam a revisão em conformidade;
- **Usar la de la nube**: a alteração do utilizador é descartada (decisão explícita) e a cópia recarrega.

Nada é descartado em silêncio: falhas definitivas ficam na fila com "Reintentar" e "Descartar" (com confirmação).

## 7. Tentativas, ligação e sessões

- **Deteção de ligação:** `navigator.onLine` + falhas reais de rede do transporte.
- **Backoff exponencial:** 2 s, 4 s, 8 s… até 5 min, com ±20 % de variação; no máximo **8 tentativas** para falhas temporárias; depois o grupo fica "com erro" à espera de "Reintentar".
- **Sem rede** (o browser diz offline): não conta tentativas; retoma no evento `online`.
- **Erros definitivos** (validação, referência, permissão, conteúdo ilegível): sem novas tentativas automáticas.
- **Base sem o SQL 11:** pausa com erro (código `not-installed`).
- **Sessão expirada:** pausa a sincronização, mantém a fila, pede novo login (evento `aureon:session-expired`) e retoma com a sessão válida seguinte. No logout explícito tenta-se enviar o que falta durante 3 s; o que ficar fica cifrado para o próximo login desse utilizador (o menu de perfil avisa).
- **Logout num dispositivo** termina só a sessão desse dispositivo (`scope: local`); os outros continuam.

## 8. Consistência e uso sem rede

- O Supabase é autoritativo: o pull substitui as linhas locais, exceto as que têm operações pendentes, que são reaplicadas por cima. Nunca se volta a uma revisão mais antiga.
- O pull é **incremental** (`server_updated_at >= cursor − 5 min`; a margem apanha transações que confirmaram depois do cursor; a junção por `rev` torna as repetições inofensivas). Se uma tabela tiver mais de 1000 linhas alteradas, faz-se um carregamento completo paginado.
- Eliminações físicas chegam pela lista `deleted`; as lógicas como linhas com `deleted_at`.
- **Cópia para uso sem rede:** depois de cada sincronização (e de cada alteração) guarda-se um instantâneo cifrado do utilizador. Sem rede, a app abre a partir dele **se** o último login verificado neste browser tiver menos de 72 h (`aureon.offline-identity`: id e email, nunca tokens). Quando o servidor volta a responder, é ele que decide: sessão terminada → logout e cópia apagada.
- **Logout** apaga a cópia e o identificador offline; a fila fica (cifrada, do utilizador). Outro utilizador no mesmo browser nunca vê nem processa nada do anterior.

## 9. Interface

Indicador discreto no rodapé da barra lateral (desktop) e um ponto com rótulo junto ao perfil (telemóvel): **Sincronizado · Sincronizando… · Sin conexión · Cambios pendientes · Error de sincronización · Conflicto para revisar · Sesión vencida**, com "Sincronizar ahora". Configuración → Datos en la nube mostra estado, pendentes, última sincronização, origem (nuvem ou cópia sem rede), falhas, conflitos e a nota sobre a cifragem. Sem notificações intrusivas.

## 10. Alterações à base de dados

Só `database/sql/11_sync_engine.sql` (duas funções INVOKER). Nenhuma tabela, coluna, índice ou política nova: usa `sync_operations`, `user_devices`, `server_updated_at` e os índices de sincronização que o Step 13 já criou, e as políticas do Step 15. Reverter: `drop function` das duas.

## 11. Limitações

- Abrir sem rede exige ter aberto a app online neste browser nas últimas 72 h e que o service worker já controle a página.
- Conflitos resolvem-se por grupo (o que o utilizador gravou de uma vez), não campo a campo.
- Sem Realtime: um dispositivo parado em primeiro plano vê alterações de outro em até 2 min (ou ao tocar em "Sincronizar ahora").
- A cifragem local protege contra cópia de ficheiros, não contra uso do browser desbloqueado (desenho aceite).
- Lotes com mais de 1000 operações (importações grandes) são enviados em várias chamadas: cada uma é atómica, o conjunto não.
- O PostgREST real não foi exercitado: o HTTP é testado contra o servidor falso dos testes; as funções em PostgreSQL real (behaviour-11, 27 verificações).
