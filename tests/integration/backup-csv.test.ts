import { describe, expect, it } from "vitest";
import { asLocalDate } from "@/lib/formatting/date";
import { getLocalDb, mutate } from "@/hooks/use-local-data";
import { buildCsv, CSV_EXPORTS, csvAmount, csvCell, toCsv } from "@/services/backup/csv";
import type { MemoryDb } from "@/services/storage/memory-db";

/** Step 19 — CSV exports (reporting): encoding, separators, decimals, dates, escaping. Fictitious data. */
const rows = (csv: string) => csv.replace(/^﻿/, "").trimEnd().split("\r\n");

describe("CSV primitives", () => {
  it("escapes separators, quotes and line breaks (RFC 4180) and neutralises formulas", () => {
    expect(csvCell("simple")).toBe("simple");
    expect(csvCell("a;b")).toBe('"a;b"');
    expect(csvCell('dijo "hola"')).toBe('"dijo ""hola"""');
    expect(csvCell("línea 1\nlínea 2")).toBe('"línea 1\nlínea 2"');
    expect(csvCell(" espacio ")).toBe('" espacio "');
    expect(csvCell("=HYPERLINK(\"x\")")).toBe("\"'=HYPERLINK(\"\"x\"\")\"");
    expect(csvCell("+54 11")).toBe("'+54 11");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("-12,50", "raw")).toBe("-12,50"); // numbers are not touched
    expect(csvCell(null)).toBe("");
    expect(csvCell(true, "raw")).toBe("si");
  });
  it("amounts: decimal comma, currency decimals, sign, no grouping", () => {
    expect(csvAmount(123456, "ARS")).toBe("1234,56");
    expect(csvAmount(-5, "ARS")).toBe("-0,05");
    expect(csvAmount(100000000, "USD")).toBe("1000000,00");
    expect(csvAmount(0, "ARS")).toBe("0,00");
  });
  it("UTF-8 BOM, ';' separator, CRLF and a header row", () => {
    const csv = toCsv([{ name: "nombre", value: (r: { n: string }) => r.n }], [{ n: "Ñandú" }]);
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv).toBe("﻿nombre\r\nÑandú\r\n");
  });
});

describe("CSV exports of the user's data", () => {
  async function seed() {
    const account = await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Banco; Sucursal", institution: "=EJEMPLO", accountType: "checking", currency: "ARS", initialBalance: 150050, openingDate: null, status: "active" }));
    await mutate((r) =>
      r.transactions.create({
        type: "expense",
        description: 'EJEMPLO-FICTICIO "Súper"',
        amount: 123456,
        currency: "ARS",
        categoryId: null,
        accountId: account.id,
        destinationAccountId: null,
        cardId: null,
        date: asLocalDate("2026-11-24"),
        status: "completed",
        notes: null,
        billId: null,
        recurrenceId: null,
      }),
    );
    const gone = await mutate((r) => r.accounts.create({ name: "EJEMPLO-FICTICIO Borrada", institution: null, accountType: "cash", currency: "ARS", initialBalance: 0, openingDate: null, status: "active" }));
    await mutate((r) => r.accounts.delete(gone.id, gone.rev));
    return account;
  }

  it("transactions: consistent columns, signed decimal amounts, ISO dates, decrypted texts, names resolved", async () => {
    await seed();
    const file = await buildCsv((await getLocalDb()) as unknown as MemoryDb, "transacciones", new Date("2026-11-29T12:00:00-03:00"));
    expect(file.fileName).toBe("aureon-transacciones-2026-11-29.csv");
    const [header, line] = rows(file.content);
    expect(header).toBe("id;fecha;tipo;estado;descripcion;importe;moneda;categoria;cuenta;cuenta_destino;tarjeta;notas;creado");
    expect(line).toContain(';2026-11-24;gasto;completada;"EJEMPLO-FICTICIO ""Súper""";-1234,56;ARS;;"EJEMPLO-FICTICIO Banco; Sucursal";');
    expect(file.rows).toBe(1);
  });

  it("accounts: deleted rows left out, formulas neutralised, every export builds", async () => {
    await seed();
    const db = (await getLocalDb()) as unknown as MemoryDb;
    const accounts = await buildCsv(db, "cuentas");
    expect(rows(accounts.content)[0]).toBe("id;nombre;institucion;tipo;moneda;saldo_inicial;fecha_apertura;estado");
    expect(accounts.content).not.toContain("Borrada");
    expect(accounts.content).toContain(";'=EJEMPLO;corriente;ARS;1500,50;;activa");
    for (const which of CSV_EXPORTS) {
      const f = await buildCsv(db, which);
      expect(f.content.startsWith("﻿")).toBe(true);
      expect(rows(f.content)[0]!.split(";")[0]).toBe("id");
    }
  });
});
