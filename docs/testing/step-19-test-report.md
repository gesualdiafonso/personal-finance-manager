# Step 19 — Relatório de testes (backup e recuperação)

Data: 2026-11-29. Resultados obtidos numa **extração limpa** do `AUREON-FINAL-RELEASE.zip` (`npm ci` → verificações). Nenhum SQL foi executado no Supabase (o Step 19 não tem SQL). Dados sempre fictícios (EJEMPLO-FICTICIO).

## Resultados

| Verificação | Resultado |
| --- | --- |
| `npm run check` (dependências, ESLint, TypeScript, guardas, dados, testes) | OK — **681 testes** passaram (56 ficheiros) |
| `npm run build` + `guard:artifacts` | OK (701 ficheiros sem dados em claro nem chaves) |
| `build:e2e:supabase` + guarda | OK (700 ficheiros) |
| E2E principal (desktop + iPhone), inclui `backup.spec.ts` | **109 passaram**, 2 ignorados |
| E2E Supabase (auth, reposição, migração) | **16 passaram** |
| SQL nos dois clusters PostgreSQL 16 (`run-local.sh`, `run-security-local.sh`) | OK — sem alterações; regressão confirmada |

## Cobertura pedida (§4)

| Requisito | Onde |
| --- | --- |
| Exportação JSON | `backup-restore.test.ts` (formato, metadados, dono, contagens, campos cifrados, sem segredos, ida e volta igual à cópia de trabalho); `backup-ui.test.tsx`; E2E `backup.spec.ts` (ficheiro descarregado) |
| Exportação CSV | `backup-csv.test.ts` (BOM, `;`, vírgula decimal, datas ISO, aspas, injeção de fórmulas, eliminados fora, todas as exportações); UI e E2E |
| Versionamento | `formatVersion` 2 e `schemaVersion` 3.0.0 / 2.9.0 recusados |
| Integridade | hash alterado → `corrupted`; hash recalculado sem chaves → `tampered`; envelopes trocados → `tampered`; truncagem → `incomplete` |
| Cifra / decifra | todos os campos sensíveis cifrados; chaves bloqueadas → `keys-locked`; outras chaves / versões em falta → `cannot-decrypt` |
| Ficheiros inválidos | JSON inválido, ficheiro cortado, outro formato, estrutura incompleta, registos inválidos (mesmo re-selados pelo dono) |
| Duplicados | restaurar sobre os mesmos dados → tudo "já existe"; repetição idempotente (unidade e E2E) |
| Dono | respaldo de outra conta → `wrong-owner`; dono editado → as chaves da outra conta não abrem |
| Pré-visualização | contagens por entidade, conflitos com "mais recente", bloqueados por referência em falta (com dependentes) |
| Restauração | conta perdida restaurada por completo, verificada no servidor e cifrada; conflito conservado por defeito; substituição explícita (`rev + 1`) |
| Restauração interrompida | lote recusado → nada desse lote em lado nenhum, anteriores guardados, estado `partial`, repetição termina sem duplicados |
| Falhas de sincronização | rede perdida → pendentes na fila cifrada, enviados depois; fila com pendentes → `sync-pending`; lápide → `rejected` e cópia realinhada |
| Preservação dos dados | dados criados depois do respaldo intactos; nada é apagado |

## Testes novos

`tests/integration/backup-restore.test.ts` (18), `tests/integration/backup-csv.test.ts` (5), `tests/integration/backup-ui.test.tsx` (4), `tests/e2e/backup.spec.ts` (2 × desktop/iPhone).

## Teste alterado

`tests/e2e-supabase/supabase-auth.spec.ts` — "an expired session…": falhava ~1 em 4 execuções. A página aberta, com o tráfego em segundo plano do Step 18, por vezes via a sessão morta antes da navegação do teste. O teste agora sai da app (`about:blank`) antes de expirar a sessão; a asserção mantém-se. Passou 10/10 em repetição.
