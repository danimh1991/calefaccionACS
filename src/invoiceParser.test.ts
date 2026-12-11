import { describe, expect, it } from "vitest";
import { parseUtilityInvoice } from "./invoiceParser";
import type { ReceiptLine } from "./receiptParser";

const line = (text: string): ReceiptLine => ({ text, cells: text.split(" | ") });

describe("lector de facturas reales", () => {
  it("extrae total, fecha y potencia P1 a P6 de una factura eléctrica", () => {
    const lines = [
      line("IMPORTE FACTURA: | 1.471,88 €"), line("Periodo de consumo: | De 01/11/2026 al 30/11/2026"), line("Fecha Factura: | 10/12/2026"), line("DETALLE DE LA FACTURA Término Potencia Tarifa ML"),
      ...[1, 2, 3, 4, 5].map((period) => line(`P${period} 60,000 kW x 30 Días x 0,064046 €/kW día 115,28 €`)),
      line("P6 118,000 kW x 30 Días x 0,012170 €/kW día 43,08 €"),
    ];
    const result = parseUtilityInvoice(lines);
    expect(result).toMatchObject({ invoiceType: "electricity", invoiceDate: "2026-12-10", amount: 1471.88, periodStart: "2026-11-01", periodEnd: "2026-11-30", errors: [] });
    expect(result.fixedPrices).toHaveLength(6);
    expect(result.fixedPrices[0].amount).toBe(3.84276);
    expect(result.fixedPrices[5].amount).toBe(1.43606);
  });

  it("convierte las cuatro cuotas de agua a precios diarios", () => {
    const lines = [line("Consumo bimestral Importe de la factura"), line("Madrid, 13 de mayo de 2026"), line("11/MAR/2026 - 12/MAY/2026"), line("Total factura | (IVA incluido) | 446,51 €"), line("TU FACTURA EN DETALLE ADUCCIÓN DEPURACIÓN"), line("CUOTA SERVICIO | 0,0188 fórmula | 21,86 | 10 % | CUOTA SERVICIO | fórmula | 10,56 | 10 %"), line("CUOTA SERVICIO | 0,0085 fórmula | 9,88 | 10 % | CUOTA SERVICIO | fórmula | 3,44 | 10 %")];
    const result = parseUtilityInvoice(lines);
    expect(result).toMatchObject({ invoiceType: "water", invoiceDate: "2026-05-13", amount: 446.51, periodStart: "2026-03-11", periodEnd: "2026-05-12", errors: [] });
    expect(result.fixedPrices.map((item) => item.amount)).toEqual([0.352581, 0.159355, 0.170323, 0.055484]);
  });
});
