-- =============================================================================
-- AUREON · 13 — Confirmar a cifragem e validar as restrições (Step 18, opcional)
-- =============================================================================
-- Depende de: 12. Execução: MANUAL, no SQL Editor, DEPOIS de cada utilizador ter aberto a app
-- e concluído "Cifrando tus datos" (a migração corre no navegador, com as chaves do utilizador).
-- Idempotente. Não lê nem mostra conteúdo: só conta valores que NÃO são envelopes.
--
-- 1. Relatório: por tabela e coluna, quantas linhas ainda têm texto em claro.
-- 2. Para cada coluna sem texto em claro, VALIDA a restrição "<tabela>_<coluna>_sealed" (criada
--    NOT VALID pelo 12): a partir daí a base garante que essa coluna só tem envelopes.
--    Colunas com texto em claro ficam como estão (aparecem no relatório).
-- Reverter: alter table public.<t> drop constraint <t>_<col>_sealed; e voltar a criá-la NOT VALID (ver 12).
-- =============================================================================

do $$
declare
  r record;
  v_col text;
  v_plain bigint;
begin
  if to_regprocedure('public.aureon_is_sealed(text)') is null then
    raise exception 'Execute primeiro o script 12.';
  end if;
  for r in select c.conrelid::regclass::text as tbl, c.conname, c.convalidated,
                  (regexp_match(pg_get_constraintdef(c.oid), 'aureon_is_sealed\(([a-z_]+)\)'))[1] as col
             from pg_constraint c
            where c.connamespace = 'public'::regnamespace and c.conname like '%\_sealed'
            order by 1, 2 loop
    v_col := r.col; -- a coluna é o argumento de aureon_is_sealed na própria restrição
    execute format('select count(*) from %s where %I is not null and not public.aureon_is_sealed(%I)', r.tbl, v_col, v_col) into v_plain;
    if v_plain = 0 then
      if not r.convalidated then execute format('alter table %s validate constraint %I', r.tbl, r.conname); end if;
      raise notice 'OK      %.% — só envelopes (restrição validada)', r.tbl, v_col;
    else
      raise notice 'PENDENTE %.% — % linha(s) ainda em claro (o dono tem de abrir a app)', r.tbl, v_col, v_plain;
    end if;
  end loop;
end $$;

select c.conrelid::regclass::text as tabela, c.conname as restricao, c.convalidated as validada
from pg_constraint c
where c.connamespace = 'public'::regnamespace and c.conname like '%\_sealed'
order by 1, 2;
