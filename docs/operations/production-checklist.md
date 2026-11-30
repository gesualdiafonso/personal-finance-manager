# Checklist de produção (Step 20)

Tudo manual. Nada aqui é feito pelo código nem por mim. Marcar cada item no painel correspondente.

## 1. Código

- [ ] Enviar a árvore final (Steps 19 e 20) para o GitHub e confirmar que o CI passa, incluindo o novo job `database`.
- [ ] (Recomendado) Fixar as ações do GitHub por SHA.

## 2. Supabase — base de dados (SQL Editor, por esta ordem, cada um uma vez)

- [ ] 01–09 já aplicados (Steps 13–15): `security/08` com 0 erros.
- [ ] `10_data_api.sql` (Step 16) → verificação `ok = true`.
- [ ] `11_sync_engine.sql` (Step 17) → verificação `ok = true`.
- [ ] `12_encryption.sql` (Step 18) → 5 linhas `ok = t`; voltar a correr `security/07` e `security/08`.
- [ ] Fazer o deploy **logo a seguir** ao 12.
- [ ] Quando todas as contas estiverem migradas ("Todos cifrados"): `13_encryption_validate.sql` → 16 restrições validadas.
- [ ] Settings → API: deixar o "Max rows" no valor por defeito, ou outro qualquer (a app pagina corretamente desde o Step 20).

## 3. Supabase — Auth e plataforma

- [ ] Authentication → URL Configuration: Site URL = domínio de produção; Redirect URLs só os domínios da app (sem curingas amplos).
- [ ] Confirmação de e-mail obrigatória; proteção contra palavras-passe vazadas e política de palavra-passe mínima (se o plano permitir).
- [ ] SMTP próprio configurado (o envio de e-mail incorporado é limitado e não é para produção).
- [ ] Database → Backups: anotar o plano e os backups disponíveis; ensaiar uma restauração num projeto novo (`docs/architecture/backup-recovery.md` §7). Se o plano for Free, não há backups automáticos.
- [ ] Rodar a chave secreta que foi exposta numa conversa anterior (se ainda não foi feito) e confirmar que nenhuma chave secreta está em variáveis `NEXT_PUBLIC_`.
- [ ] Correr `scripts/security/rls-http-check.mjs` contra um projeto de **desenvolvimento**, com duas contas de teste → tudo PASS.
- [ ] Security Advisor do Supabase sem avisos críticos.

## 4. Vercel

- [ ] Node.js 24.x nas definições do projeto (alinhado com `engines`).
- [ ] Variáveis (Production): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SITE_URL` (obrigatória), `NEXT_TELEMETRY_DISABLED=1`. **Nenhuma** chave secreta.
- [ ] Preview: um projeto Supabase separado (nunca o de produção).
- [ ] Domínio com HTTPS. Depois do deploy, confirmar os cabeçalhos: `curl -sI https://<domínio>/` deve mostrar `strict-transport-security`, `content-security-policy`, `x-frame-options: DENY`.
- [ ] `GET /api/health/supabase` → 200.

## 5. Ensaio pós-deploy (com uma conta de teste fictícia)

- [ ] Registo → verificar e-mail → criar a frase de cifrado → guardar o código.
- [ ] Criar uma conta e um movimento; recarregar; abrir noutro navegador (pede a frase) e ver os dados.
- [ ] Modo avião: alterar algo; voltar a ligar; confirmar a sincronização.
- [ ] Descarregar um respaldo e um CSV; restaurar o respaldo (deve dizer "Ya están").
- [ ] Instalar como PWA (Chrome/Edge e iOS "Adicionar ao ecrã principal"); abrir sem rede.
- [ ] Logout: as páginas privadas fecham-se.
