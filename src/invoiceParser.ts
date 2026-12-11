import type { ReceiptLine } from "./receiptParser";

export type ImportedFixedPrice = {
  key: "P1" | "P2" | "P3" | "P4" | "P5" | "P6" | "aduccion" | "distribucion" | "alcantarillado" | "depuracion";
  name: string;
  amount: number;
  frequency: "daily";
  vatRate: number;
};

export type ParsedUtilityInvoice = {
  invoiceType: "electricity" | "water";
  invoiceDate: string;
  amount: number | null;
  description: string;
  periodStart: string;
  periodEnd: string;
  fixedPrices: ImportedFixedPrice[];
  errors: string[];
};

const plain = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase();

function spanishNumber(value: string) {
  const parsed = Number(value.replace(/\s/g, "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}

function isoDate(value: string) {
  const [day, month, year] = value.split("/");
  const namedMonths: Record<string, string> = { ENE: "01", FEB: "02", MAR: "03", ABR: "04", MAY: "05", JUN: "06", JUL: "07", AGO: "08", SEP: "09", OCT: "10", NOV: "11", DIC: "12" };
  return `${year}-${namedMonths[plain(month)] ?? month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function namedSpanishDate(value: string) {
  const months: Record<string, string> = { enero: "01", febrero: "02", marzo: "03", abril: "04", mayo: "05", junio: "06", julio: "07", agosto: "08", septiembre: "09", octubre: "10", noviembre: "11", diciembre: "12" };
  const match = plain(value).toLocaleLowerCase("es").match(/(\d{1,2})\s+de\s+([a-z]+)\s+de\s+(\d{4})/);
  return match && months[match[2]] ? `${match[3]}-${months[match[2]]}-${match[1].padStart(2, "0")}` : "";
}

function periodDays(start: string, end: string) {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000);
}

export function parseUtilityInvoice(lines: ReceiptLine[]): ParsedUtilityInvoice {
  const text = lines.map((line) => line.text).join("\n");
  const normalized = plain(text);
  const electricity = normalized.includes("DETALLE DE LA FACTURA") && normalized.includes("TERMINO POTENCIA");
  const water = normalized.includes("TU FACTURA EN DETALLE") && normalized.includes("ADUCCION") && normalized.includes("DEPURACION");
  if (!electricity && !water) throw new Error("El PDF no parece una factura de luz o de agua compatible.");
  return electricity ? parseElectricity(lines, text) : parseWater(lines, text);
}

function parseElectricity(lines: ReceiptLine[], text: string): ParsedUtilityInvoice {
  const totalMatch = text.match(/IMPORTE FACTURA[\s:|]*([\d.]+,\d{2})\s*€/i) ?? text.match(/TOTAL IMPORTE FACTURA\s*\n?\s*([\d.]+,\d{2})\s*€/i);
  const dateMatch = text.match(/Fecha Factura[\s:|]*(\d{2}\/\d{2}\/\d{4})/i);
  const periodMatch = text.match(/Periodo de consumo[\s:|]*De\s*(\d{2}\/\d{2}\/\d{4})\s*al\s*(\d{2}\/\d{2}\/\d{4})/i);
  const fixedPrices: ImportedFixedPrice[] = [];
  for (const line of lines) {
    const match = line.text.match(/^\s*P([1-6])\s+([\d.,]+)\s*kW\s*x\s*\d+\s*D[ií]as\s*x\s*([\d.,]+)\s*€\/kW/i);
    if (!match) continue;
    const power = spanishNumber(match[2]);
    const rate = spanishNumber(match[3]);
    if (power !== null && rate !== null) fixedPrices.push({ key: `P${match[1]}` as ImportedFixedPrice["key"], name: `Potencia P${match[1]}`, amount: round(power * rate, 6), frequency: "daily", vatRate: 21 });
  }
  const invoiceDate = dateMatch ? isoDate(dateMatch[1]) : "";
  const periodStart = periodMatch ? isoDate(periodMatch[1]) : "";
  const periodEnd = periodMatch ? isoDate(periodMatch[2]) : "";
  const amount = totalMatch ? spanishNumber(totalMatch[1]) : null;
  const errors = requiredErrors(invoiceDate, amount, periodStart, periodEnd);
  if (fixedPrices.length !== 6) errors.push(`Se detectaron ${fixedPrices.length} de los 6 precios de potencia P1–P6.`);
  return { invoiceType: "electricity", invoiceDate, amount, description: periodStart && periodEnd ? `Electricidad · ${periodStart} a ${periodEnd}` : "Factura de electricidad importada", periodStart, periodEnd, fixedPrices, errors };
}

function parseWater(lines: ReceiptLine[], text: string): ParsedUtilityInvoice {
  const totalMatch = text.match(/Total factura\s*(?:\|\s*)?\(IVA incluido\)\s*(?:\|\s*)?([\d.]+,\d{2})\s*€/i) ?? text.match(/Importe de la factura[\s\S]{0,80}?([\d.]+,\d{2})\s*(?:\|\s*)?€/i);
  const invoiceDate = namedSpanishDate(text);
  const periodMatch = text.match(/(\d{2}\/(?:\d{2}|[A-Z]{3})\/\d{4})\s*[-–]\s*(\d{2}\/(?:\d{2}|[A-Z]{3})\/\d{4})/i);
  const periodStart = periodMatch ? isoDate(periodMatch[1]) : "";
  const periodEnd = periodMatch ? isoDate(periodMatch[2]) : "";
  const days = periodStart && periodEnd ? periodDays(periodStart, periodEnd) : 0;
  const quotaLines = lines.filter((line) => plain(line.text).includes("CUOTA SERVICIO"));
  const quotaPairs = quotaLines.map((line) => [...line.text.matchAll(/([\d.]+,\d{2})\s*(?:€\s*)?(?:\|\s*)?10\s*%/gi)].map((match) => spanishNumber(match[1])).filter((value): value is number => value !== null));
  const [first = [], second = []] = quotaPairs;
  const values = [first[0], second[0], first[1], second[1]];
  const definitions: Array<{ key: ImportedFixedPrice["key"]; name: string }> = [
    { key: "aduccion", name: "Aducción · cuota de servicio" },
    { key: "distribucion", name: "Distribución · cuota de servicio" },
    { key: "alcantarillado", name: "Alcantarillado · cuota de servicio" },
    { key: "depuracion", name: "Depuración · cuota de servicio" },
  ];
  const fixedPrices = definitions.flatMap((definition, index) => values[index] === undefined || days <= 0 ? [] : [{ ...definition, amount: round(values[index]! / days, 6), frequency: "daily" as const, vatRate: 10 }]);
  const amount = totalMatch ? spanishNumber(totalMatch[1]) : null;
  const errors = requiredErrors(invoiceDate, amount, periodStart, periodEnd);
  if (fixedPrices.length !== 4) errors.push(`Se detectaron ${fixedPrices.length} de las 4 cuotas de servicio del agua.`);
  return { invoiceType: "water", invoiceDate, amount, description: periodStart && periodEnd ? `Agua · ${periodStart} a ${periodEnd}` : "Factura de agua importada", periodStart, periodEnd, fixedPrices, errors };
}

function requiredErrors(invoiceDate: string, amount: number | null, periodStart: string, periodEnd: string) {
  const errors: string[] = [];
  if (!invoiceDate) errors.push("No se encontró la fecha de factura.");
  if (amount === null) errors.push("No se encontró el importe total.");
  if (!periodStart || !periodEnd) errors.push("No se encontró el periodo facturado.");
  return errors;
}

function round(value: number, decimals: number) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
