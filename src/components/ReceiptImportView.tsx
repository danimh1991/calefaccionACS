import { useMemo, useState } from "react";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { api } from "../api";
import { parseReceipt, type ParsedReceipt, type ReceiptLine } from "../receiptParser";
import { parseReadingsCsv } from "../csvImport";
import type { Bootstrap } from "../types";

type ImportRow = ParsedReceipt & { page: number; fixed: number | null; source: "pdf" | "csv"; manualReviewRequired: boolean; manuallyConfirmed: boolean };
type PdfTextItem = { str: string; transform: number[] };

export function ReceiptImportView({ data, token, onChanged, onBack }: { data: Bootstrap; token: string; onChanged: () => void; onBack: () => void }) {
  const [rows, setRows] = useState<ImportRow[]>([]); const [fileName, setFileName] = useState("");
  const [source, setSource] = useState<"pdf" | "csv" | null>(null);
  const [progress, setProgress] = useState(""); const [error, setError] = useState(""); const [message, setMessage] = useState(""); const [saving, setSaving] = useState(false);
  const activeDwellings = data.dwellings.filter((item) => item.active);
  const uniqueDwellingIds = new Set(rows.map((row) => row.dwellingId).filter((id): id is number => id !== null));
  const missing = activeDwellings.filter((item) => !uniqueDwellingIds.has(item.id));
  const rowErrors = (row: ImportRow) => [...new Set([...row.errors, ...localValidationErrors(row)])];
  const invalid = rows.filter((row) => rowErrors(row).length > 0 || (row.manualReviewRequired && !row.manuallyConfirmed));
  const duplicates = useMemo(() => {
    const seen = new Set<string>(); const repeated = new Set<string>();
    rows.forEach((row) => { if (!row.dwellingId || !row.date) return; const key = `${row.dwellingId}:${row.date}`; if (seen.has(key)) repeated.add(key); seen.add(key); });
    return repeated;
  }, [rows]);
  const ready = rows.length > 0 && invalid.length === 0 && missing.length === 0 && duplicates.size === 0;

  const readPdf = async (file: File) => {
    setSource("pdf"); setFileName(file.name); setRows([]); setError(""); setMessage(""); setProgress("Abriendo el PDF…");
    try {
      const { GlobalWorkerOptions, getDocument } = await import("pdfjs-dist");
      GlobalWorkerOptions.workerSrc = workerUrl;
      const document = await getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      const parsed: ImportRow[] = [];
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        setProgress(`Leyendo página ${pageNumber} de ${document.numPages}…`);
        const page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        const lines = groupLines(content.items.filter((item): item is typeof item & PdfTextItem => "str" in item && "transform" in item).map((item) => ({ str: item.str, x: item.transform[4], y: item.transform[5] })));
        if (!lines.length) parsed.push({ page: pageNumber, dwellingId: null, dwellingName: "", address: "", date: "", periodStart: "", periodEnd: "", heating: null, water: null, cooling: null, fixedDailyRate: null, fixed: null, source: "pdf", errors: ["La página no contiene texto seleccionable"], manualReviewRequired: true, manuallyConfirmed: false });
        else { const receipt = parseReceipt(lines, activeDwellings); parsed.push({ page: pageNumber, ...receipt, fixed: receipt.fixedDailyRate, source: "pdf", manualReviewRequired: receipt.errors.length > 0, manuallyConfirmed: false }); }
      }
      const counts = new Map<string, number>();
      parsed.forEach((row) => { if (!row.dwellingId || !row.date) return; const key = `${row.dwellingId}:${row.date}`; counts.set(key, (counts.get(key) ?? 0) + 1); });
      parsed.forEach((row) => { if (row.dwellingId && row.date && (counts.get(`${row.dwellingId}:${row.date}`) ?? 0) > 1) row.errors.push("Vivienda repetida para la misma fecha"); });
      const fixedRules = new Set(parsed.filter((row) => row.periodStart && row.periodEnd && row.fixedDailyRate !== null).map((row) => `${row.periodStart}|${row.periodEnd}|${row.fixedDailyRate}`));
      if (fixedRules.size > 1) parsed.forEach((row) => row.errors.push("El periodo o la tarifa de Término fijo no coincide con el resto del PDF"));
      parsed.forEach((row) => { row.manualReviewRequired = row.errors.length > 0; });
      setRows(parsed); setProgress("");
    } catch (reason) { setProgress(""); setError(reason instanceof Error ? reason.message : "No se pudo leer el PDF."); }
  };

  const readCsv = async (file: File) => {
    setSource("csv"); setFileName(file.name); setRows([]); setError(""); setMessage(""); setProgress("Leyendo el CSV…");
    try {
      const parsed = parseReadingsCsv(await file.text(), activeDwellings).map((row) => ({
        page: row.line, dwellingId: row.dwellingId, dwellingName: row.dwellingName, address: "", date: row.date,
        periodStart: "", periodEnd: row.date, heating: row.heating, water: row.water, cooling: row.cooling, fixedDailyRate: null, fixed: row.fixed, source: "csv" as const, errors: row.errors, manualReviewRequired: row.errors.length > 0, manuallyConfirmed: false,
      }));
      const counts = new Map<string, number>();
      parsed.forEach((row) => { if (row.dwellingId && row.date) counts.set(`${row.dwellingId}:${row.date}`, (counts.get(`${row.dwellingId}:${row.date}`) ?? 0) + 1); });
      parsed.forEach((row) => { if (row.dwellingId && row.date && (counts.get(`${row.dwellingId}:${row.date}`) ?? 0) > 1) row.errors.push("Vivienda repetida para la misma fecha"); });
      parsed.forEach((row) => { row.manualReviewRequired = row.errors.length > 0; });
      setRows(parsed); setProgress("");
    } catch (reason) { setProgress(""); setError(reason instanceof Error ? reason.message : "No se pudo leer el CSV."); }
  };

  const editRow = (index: number, patch: Partial<ImportRow>) => setRows((current) => current.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch, errors: [], manuallyConfirmed: false } : row));

  const confirmManual = async (index: number) => {
    const row = rows[index];
    const localErrors = localValidationErrors(row);
    if (localErrors.length) { setRows((current) => current.map((item, rowIndex) => rowIndex === index ? { ...item, errors: [], manuallyConfirmed: false } : item)); return; }
    try {
      const result = await validateReadings([row], token);
      const errors = result[0]?.errors ?? [];
      setRows((current) => current.map((item, rowIndex) => rowIndex === index ? { ...item, errors, manuallyConfirmed: errors.length === 0 } : item));
    } catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo validar la lectura manual."); }
  };

  const save = async () => {
    if (!ready) return;
    setSaving(true); setError(""); setMessage("");
    try {
      const validation = await validateReadings(rows, token);
      if (validation.some((item) => item.errors.length)) {
        setRows((current) => current.map((row, index) => ({ ...row, errors: validation[index]?.errors ?? [], manualReviewRequired: (validation[index]?.errors.length ?? 0) > 0 || row.manualReviewRequired, manuallyConfirmed: (validation[index]?.errors.length ?? 0) > 0 ? false : row.manuallyConfirmed })));
        setError("Hay lecturas que no superan la lectura anterior. Revísalas y confírmalas manualmente.");
        return;
      }
      const byDate = new Map<string, ImportRow[]>();
      rows.forEach((row) => byDate.set(row.date, [...(byDate.get(row.date) ?? []), row]));
      for (const [date, dateRows] of byDate) {
        await Promise.all([
          saveService("heating", date, dateRows, token),
          saveService("water", date, dateRows, token),
          saveService("cooling", date, dateRows, token),
        ]);
      }
      let fixedMessage = "";
      if (source === "csv") {
        await api("/imported-fixed-charges", token, { method: "PUT", body: JSON.stringify({ rows: rows.map((row) => ({ dwellingId: row.dwellingId, date: row.date, amount: row.fixed })) }) });
        fixedMessage = ` y ${rows.length} importes fijos registrados`;
      } else {
        const first = rows[0];
        const fixedResult = await api<{ changed: boolean }>("/fixed-neighbor-charges/import", token, { method: "POST", body: JSON.stringify({ periodStart: first.periodStart, periodEnd: first.periodEnd, dailyRate: first.fixedDailyRate }) });
        fixedMessage = fixedResult.changed ? " y una nueva regla de fijo creada" : "; el fijo ya coincidía con la regla vigente";
      }
      setMessage(`${rows.length} registros importados, ${rows.length * 3} lecturas guardadas${fixedMessage}.`); onChanged();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudieron guardar las lecturas."); }
    finally { setSaving(false); }
  };

  return <section><header className="page-header"><div><p className="eyebrow">Resumen del periodo · Entrada de datos</p><h1>Importar lecturas</h1><p>Usa el PDF habitual o un CSV. Puedes corregir cualquier dato antes de confirmar la importación.</p><div className="csv-example"><b>Ejemplo CSV</b><code>fecha;piso;calefaccion;frio;agua;fijo<br />17/09/2026;BAJO.A;7039;1256;78760;12,24</code></div></div><div className="header-actions"><button className="secondary" onClick={onBack}>Volver al resumen</button><label className="file-button secondary-file">Seleccionar CSV<input type="file" accept="text/csv,.csv" onChange={(event) => { const file = event.target.files?.[0]; if (file) void readCsv(file); event.target.value = ""; }} /></label><label className="file-button">Seleccionar PDF<input type="file" accept="application/pdf,.pdf" onChange={(event) => { const file = event.target.files?.[0]; if (file) void readPdf(file); event.target.value = ""; }} /></label></div></header>
    {progress && <div className="loading-line">{progress}</div>}{error && <div className="error-box">{error}</div>}{message && <div className="success-box">{message}</div>}
    {!rows.length && !progress && <article className="panel import-empty"><div className="import-choice-icons"><div className="import-icon csv-icon">CSV</div><div className="import-icon">PDF</div></div><h2>Selecciona un PDF o un CSV</h2><p>El PDF toma las lecturas del “Detalle de consumo” y revisa la tarifa de “Término fijo”. El CSV importa las tres lecturas acumuladas y el fijo realmente facturado a cada vivienda.</p></article>}
    {rows.length > 0 && <><div className="import-metrics"><article className="metric-card"><p>Archivo</p><strong>{fileName}</strong><span>{rows.length} páginas leídas</span></article><article className="metric-card calculated"><p>Viviendas correctas</p><strong>{rows.length - invalid.length}</strong><span>de {activeDwellings.length} esperadas</span></article><article className={`metric-card ${invalid.length || missing.length ? "actual" : "calculated"}`}><p>Revisión</p><strong>{invalid.length + missing.length}</strong><span>{invalid.length ? `${invalid.length} páginas con incidencias` : missing.length ? `${missing.length} viviendas ausentes` : "Lista para importar"}</span></article></div>
      {(invalid.length > 0 || missing.length > 0) && <div className="warning-stack"><p>No se guardará nada hasta que todas las incidencias se hayan corregido y confirmado.</p>{missing.length > 0 && <p>Faltan: {missing.map((item) => item.short_name).join(", ")}.</p>}</div>}
      <article className="panel table-panel"><div className="panel-title"><div><p className="eyebrow">Revisión previa</p><h2>Lecturas detectadas</h2></div><button className="primary" disabled={!ready || saving} onClick={() => void save()}>{saving ? "Guardando…" : "Importar todos los datos"}</button></div><div className="table-scroll"><table className="import-table editable-import-table"><thead><tr><th>{source === "csv" ? "Línea" : "Página"}</th><th>Vivienda</th><th>Fecha</th>{source === "pdf" && <th>Inicio periodo</th>}<th>Calefacción</th><th>Frío</th><th>Agua</th><th>{source === "csv" ? "Fijo facturado" : "Término fijo"}</th><th>Estado</th></tr></thead><tbody>{rows.map((row, index) => { const errors = rowErrors(row); return <tr key={row.page} className={errors.length || (row.manualReviewRequired && !row.manuallyConfirmed) ? "invalid-row" : ""}><td>{row.page}</td><td><select aria-label={`Vivienda ${row.page}`} value={row.dwellingId ?? ""} onChange={(event) => { const dwelling = activeDwellings.find((item) => item.id === Number(event.target.value)); editRow(index, { dwellingId: dwelling?.id ?? null, dwellingName: dwelling?.short_name ?? "", address: dwelling?.address ?? "" }); }}><option value="">Selecciona…</option>{activeDwellings.map((item) => <option value={item.id} key={item.id}>{item.short_name}</option>)}</select></td><td><input aria-label={`Fecha ${row.page}`} type="date" value={row.date} onChange={(event) => editRow(index, { date: event.target.value, periodEnd: event.target.value })} /></td>{source === "pdf" && <td><input aria-label={`Inicio periodo ${row.page}`} type="date" value={row.periodStart} onChange={(event) => editRow(index, { periodStart: event.target.value })} /></td>}<td><ReadingInput value={row.heating} label={`Calefacción ${row.page}`} onChange={(value) => editRow(index, { heating: value })} /></td><td><ReadingInput value={row.cooling} label={`Frío ${row.page}`} onChange={(value) => editRow(index, { cooling: value })} /></td><td><ReadingInput value={row.water} label={`Agua ${row.page}`} onChange={(value) => editRow(index, { water: value })} /></td><td><ReadingInput value={row.fixed} label={`Fijo ${row.page}`} step="0.000001" onChange={(value) => editRow(index, { fixed: value, fixedDailyRate: source === "pdf" ? value : row.fixedDailyRate })} /></td><td>{errors.length > 0 && <span className="import-error">{errors.join(" · ")}</span>}{row.manualReviewRequired && !row.manuallyConfirmed && <button className="manual-confirm" type="button" onClick={() => void confirmManual(index)}>Confirmar manualmente</button>}{!errors.length && (!row.manualReviewRequired || row.manuallyConfirmed) && <span className="import-ok">{row.manuallyConfirmed ? "Confirmado manualmente" : "Correcto"}</span>}</td></tr>; })}</tbody></table></div></article></>}
  </section>;
}

function localValidationErrors(row: ImportRow) {
  const errors: string[] = [];
  if (!row.dwellingId) errors.push("Selecciona una vivienda.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) errors.push("Indica una fecha válida.");
  if (row.source === "pdf" && !/^\d{4}-\d{2}-\d{2}$/.test(row.periodStart)) errors.push("Indica el inicio del periodo.");
  const values: Array<[string, number | null]> = [["Calefacción", row.heating], ["Frío", row.cooling], ["Agua", row.water], ["Fijo", row.fixed]];
  values.forEach(([label, value]) => { if (value === null || !Number.isFinite(value) || value < 0) errors.push(`${label}: valor no válido.`); });
  return errors;
}

async function validateReadings(rows: ImportRow[], token: string) {
  const result = await api<{ rows: Array<{ errors: string[] }> }>("/readings/import-validation", token, { method: "POST", body: JSON.stringify({ rows: rows.map((row) => ({ dwellingId: row.dwellingId, date: row.date, heating: row.heating, cooling: row.cooling, water: row.water })) }) });
  return result.rows;
}

function ReadingInput({ value, label, onChange, step = "1" }: { value: number | null; label: string; onChange: (value: number | null) => void; step?: string }) {
  return <input aria-label={label} inputMode="decimal" type="number" min="0" step={step} value={value ?? ""} onChange={(event) => onChange(event.target.value === "" ? null : Number(event.target.value))} />;
}
async function saveService(service: "heating" | "water" | "cooling", date: string, rows: ImportRow[], token: string) {
  const field = service === "heating" ? "heating" : service === "water" ? "water" : "cooling";
  await api("/readings", token, { method: "PUT", body: JSON.stringify({ service, date, rows: rows.map((row) => ({ dwellingId: row.dwellingId, value: row[field] })) }) });
}

function groupLines(items: Array<{ str: string; x: number; y: number }>): ReceiptLine[] {
  const groups: Array<{ y: number; items: Array<{ str: string; x: number }> }> = [];
  [...items].sort((a, b) => b.y - a.y || a.x - b.x).forEach((item) => {
    const group = groups.find((candidate) => Math.abs(candidate.y - item.y) <= 2.5);
    if (group) group.items.push({ str: item.str, x: item.x });
    else groups.push({ y: item.y, items: [{ str: item.str, x: item.x }] });
  });
  return groups.sort((a, b) => b.y - a.y).map((group) => {
    const cells = group.items.sort((a, b) => a.x - b.x).map((item) => item.str.trim()).filter(Boolean);
    return { cells, text: cells.join(" ") };
  });
}
