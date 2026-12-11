import { useEffect, useState } from "react";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { api } from "../api";
import { parseUtilityInvoice, type ParsedUtilityInvoice } from "../invoiceParser";
import type { Bootstrap, FixedConcept, Invoice, InvoiceType } from "../types";
import type { ReceiptLine } from "../receiptParser";
import { topLayer, useNavigation } from "../navigation";

const money = new Intl.NumberFormat("es-ES", { style: "currency", currency: "EUR" });
const emptyForm = { invoiceTypeId: "", invoiceDate: "", amount: "", description: "" };
type PdfTextItem = { str: string; transform: number[] };
type ImportedRule = { conceptId: number | null; name: string; amount: string; currentAmount: number | null; frequency: "daily"; vatRate: number; changed: boolean };

export function InvoicesView({ data, token, onChanged }: { data: Bootstrap; token: string; onChanged: () => void }) {
  const firstType = data.invoiceTypes.find((item) => item.active)?.id ?? 0;
  const [form, setForm] = useState({ ...emptyForm, invoiceTypeId: String(firstType) });
  const [editingId, setEditingId] = useState<number | null>(null);
  const [typeName, setTypeName] = useState(""); const [error, setError] = useState(""); const [message, setMessage] = useState(""); const [saving, setSaving] = useState(false);
  const [readingPdf, setReadingPdf] = useState(false); const [imported, setImported] = useState<ParsedUtilityInvoice | null>(null); const [importFile, setImportFile] = useState(""); const [importedRules, setImportedRules] = useState<ImportedRule[]>([]); const [updateFixed, setUpdateFixed] = useState(false);
  const { location, pushLayer, closeLayer } = useNavigation();
  const layer = topLayer(location);
  const editingType = layer?.kind === "invoice-type-edit" ? data.invoiceTypes.find((item) => item.id === layer.typeId) ?? null : null;
  useEffect(() => { setTypeName(editingType?.name ?? ""); }, [editingType?.id, editingType?.name]);

  const resetForm = () => { setForm({ ...emptyForm, invoiceTypeId: String(firstType) }); setEditingId(null); setImported(null); setImportedRules([]); setImportFile(""); setUpdateFixed(false); };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setSaving(true); setError(""); setMessage("");
    try {
      await api(editingId ? `/invoices/${editingId}` : "/invoices", token, { method: editingId ? "PUT" : "POST", body: JSON.stringify(form) });
      if (imported && updateFixed) {
        if (importedRules.some((row) => row.conceptId === null)) throw new Error("La factura se guardó, pero falta algún concepto fijo relacionado. Configúralo antes de actualizar precios.");
        await api("/fixed-rules/batch", token, { method: "POST", body: JSON.stringify({ effectiveFrom: imported.periodStart, effectiveTo: "", rows: importedRules.map((row) => ({ conceptId: row.conceptId, amount: row.amount, frequency: row.frequency, vatRate: row.vatRate, notes: `Importado de ${importFile}` })) }) });
      }
      setMessage(editingId ? "Factura actualizada." : updateFixed ? "Factura creada y precios fijos actualizados." : "Factura creada."); resetForm(); onChanged();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo guardar la factura."); }
    finally { setSaving(false); }
  };

  const readInvoicePdf = async (file: File) => {
    setReadingPdf(true); setError(""); setMessage(""); setImported(null); setImportFile(file.name);
    try {
      const { GlobalWorkerOptions, getDocument } = await import("pdfjs-dist");
      GlobalWorkerOptions.workerSrc = workerUrl;
      const document = await getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      const lines: ReceiptLine[] = [];
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
        const page = await document.getPage(pageNumber); const content = await page.getTextContent();
        lines.push(...groupLines(content.items.filter((item): item is typeof item & PdfTextItem => "str" in item && "transform" in item).map((item) => ({ str: item.str, x: item.transform[4], y: item.transform[5] }))));
      }
      const parsed = parseUtilityInvoice(lines);
      if (parsed.errors.length) throw new Error(parsed.errors.join(" "));
      const type = data.invoiceTypes.find((item) => item.slug === parsed.invoiceType && item.active);
      if (!type) throw new Error(`No existe un tipo de factura activo para ${parsed.invoiceType === "electricity" ? "Luz" : "Agua"}.`);
      const fixed = await api<{ concepts: FixedConcept[] }>("/fixed-concepts", token);
      const rules = parsed.fixedPrices.map((price) => {
        const concept = fixed.concepts.find((item) => item.parent_id !== null && normalize(item.name) === normalize(price.name));
        const current = concept?.rules.find((rule) => rule.effective_from <= parsed.periodStart && (!rule.effective_to || rule.effective_to >= parsed.periodStart));
        const changed = !current || Math.abs(current.amount - price.amount) > 0.000001 || current.frequency !== price.frequency || Math.abs(current.vat_rate - price.vatRate) > 0.001;
        return { conceptId: concept?.id ?? null, name: price.name, amount: String(price.amount), currentAmount: current?.amount ?? null, frequency: price.frequency, vatRate: price.vatRate, changed };
      });
      setImported(parsed); setImportedRules(rules); setUpdateFixed(rules.some((row) => row.changed)); setEditingId(null);
      setForm({ invoiceTypeId: String(type.id), invoiceDate: parsed.invoiceDate, amount: String(parsed.amount), description: parsed.description });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo leer la factura PDF."); }
    finally { setReadingPdf(false); }
  };

  const editInvoice = (invoice: Invoice) => { setImported(null); setImportedRules([]); setEditingId(invoice.id); setForm({ invoiceTypeId: String(invoice.invoice_type_id), invoiceDate: invoice.invoice_date, amount: String(invoice.amount), description: invoice.description ?? "" }); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const saveType = async (event: React.FormEvent) => { event.preventDefault(); try { await api(editingType ? `/invoice-types/${editingType.id}` : "/invoice-types", token, { method: editingType ? "PUT" : "POST", body: JSON.stringify({ name: typeName }) }); setTypeName(""); if (editingType) closeLayer("invoice-type-edit"); onChanged(); } catch (reason) { setError(reason instanceof Error ? reason.message : "No se pudo guardar el tipo."); } };
  const remove = async (id: number) => { if (!confirm("¿Eliminar esta factura?")) return; await api(`/invoices/${id}`, token, { method: "DELETE" }); if (editingId === id) resetForm(); onChanged(); };
  const removeType = async (item: InvoiceType) => { if (!confirm(`¿Quitar el tipo “${item.name}”? Las facturas existentes se conservan.`)) return; await api(`/invoice-types/${item.id}`, token, { method: "DELETE" }); onChanged(); };
  const changedRules = importedRules.filter((row) => row.changed);
  const invoiceFields = <><label>Tipo<select required value={form.invoiceTypeId} onChange={(e) => setForm({ ...form, invoiceTypeId: e.target.value })}>{data.invoiceTypes.filter((item) => item.active).map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><label>Fecha<input required type="date" value={form.invoiceDate} onChange={(e) => setForm({ ...form, invoiceDate: e.target.value })} /></label><label>Importe (€)<input required type="number" min="0" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label><label>Descripción opcional<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label></>;

  return <section><header className="page-header"><div><p className="eyebrow">Costes del periodo</p><h1>Facturas</h1><p>El cierre incluye las facturas con fecha posterior al inicio y hasta la fecha final, incluida.</p></div><div className="header-actions"><label className="file-button">{readingPdf ? "Leyendo factura…" : "Importar factura PDF"}<input disabled={readingPdf} type="file" accept="application/pdf,.pdf" onChange={(event) => { const file = event.target.files?.[0]; if (file) void readInvoicePdf(file); event.target.value = ""; }} /></label></div></header>{error && <div className="error-box">{error}</div>}{message && <div className="success-box">{message}</div>}
    {imported && <article className="panel invoice-import-preview"><div className="panel-title"><div><p className="eyebrow">Factura detectada · {importFile}</p><h2>{imported.invoiceType === "electricity" ? "Electricidad" : "Agua"} · {formatDate(imported.periodStart)} — {formatDate(imported.periodEnd)}</h2></div></div>{changedRules.length ? <div className="warning-stack"><p><b>Han cambiado {changedRules.length} precios fijos</b> respecto a la configuración vigente. Revisa los valores y te recomendamos actualizar las reglas desde el inicio de esta factura.</p></div> : <div className="success-box">Los precios fijos coinciden con la configuración vigente.</div>}<div className="fixed-price-preview">{importedRules.map((row, index) => <label key={row.name} className={row.changed ? "changed-price" : ""}><span><b>{row.name}</b><small>{row.currentAmount === null ? "Sin precio vigente" : `Vigente: ${row.currentAmount.toLocaleString("es-ES", { maximumFractionDigits: 6 })} €/día`}</small></span><input aria-label={row.name} type="number" min="0" step="0.000001" value={row.amount} onChange={(event) => setImportedRules((current) => current.map((item, rowIndex) => rowIndex === index ? { ...item, amount: event.target.value, changed: item.currentAmount === null || Math.abs(Number(event.target.value) - item.currentAmount) > 0.000001 } : item))} /><em>€/día + {row.vatRate}% IVA</em></label>)}</div>{changedRules.length > 0 && <label className="check-line"><input type="checkbox" checked={updateFixed} onChange={(event) => setUpdateFixed(event.target.checked)} /> Actualizar estos precios fijos al guardar la factura</label>}<form className="imported-invoice-form" onSubmit={submit}><div><p className="eyebrow">Datos de la factura</p><h3>Revisa y confirma el registro</h3></div><div className="imported-invoice-fields">{invoiceFields}</div><div className="imported-invoice-actions"><button className="secondary" type="button" onClick={resetForm}>Cancelar</button><button className="primary" disabled={saving}>{saving ? "Guardando…" : updateFixed ? "Añadir y actualizar precios" : "Añadir factura"}</button></div></form></article>}
    <div className="two-column invoices-layout"><div>{!imported && <form className="panel invoice-form" onSubmit={submit}><div className="panel-title"><div><p className="eyebrow">{editingId ? "Edición" : "Nueva entrada"}</p><h2>{editingId ? "Editar factura" : "Añadir factura"}</h2></div></div>{invoiceFields}<button className="primary" disabled={saving}>{saving ? "Guardando…" : editingId ? "Guardar cambios" : "Añadir factura"}</button>{editingId && <button className="secondary" type="button" onClick={resetForm}>Cancelar</button>}</form>}
      <form className="panel type-form" onSubmit={saveType}><div className="panel-title"><div><p className="eyebrow">Configuración</p><h2>Tipos de factura</h2></div></div><div className="inline-form"><input required placeholder="Nombre del tipo" value={typeName} onChange={(e) => setTypeName(e.target.value)} /><button className="primary">{editingType ? "Guardar" : "Añadir"}</button></div>{editingType && <button type="button" className="text-button" onClick={() => closeLayer("invoice-type-edit")}>Cancelar edición</button>}<div className="type-list">{data.invoiceTypes.filter((item) => item.active).map((item) => <div key={item.id}><span>{item.name}</span><div className="row-actions"><button type="button" onClick={() => pushLayer({ kind: "invoice-type-edit", typeId: item.id })}>Editar</button><button type="button" onClick={() => void removeType(item)}>Quitar</button></div></div>)}</div></form></div>
      <article className="panel"><div className="panel-title"><div><p className="eyebrow">Histórico</p><h2>{data.invoices.length} facturas</h2></div></div><div className="invoice-list">{data.invoices.map((invoice) => <div key={invoice.id}><span className={`invoice-kind ${invoice.invoice_type}`}>{invoice.invoice_type_name}</span><span><b>{formatDate(invoice.invoice_date)}</b><small>{invoice.description || "Sin descripción"}</small></span><strong>{money.format(invoice.amount)}</strong><div className="invoice-actions"><button aria-label={`Editar factura ${formatDate(invoice.invoice_date)}`} onClick={() => editInvoice(invoice)}>Editar</button><button aria-label="Eliminar factura" onClick={() => void remove(invoice.id)}>×</button></div></div>)}</div></article></div>
  </section>;
}

function normalize(value: string) { return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
function formatDate(value: string) { return new Intl.DateTimeFormat("es-ES", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`)); }
function groupLines(items: Array<{ str: string; x: number; y: number }>): ReceiptLine[] {
  const groups: Array<{ y: number; items: Array<{ str: string; x: number }> }> = [];
  [...items].sort((a, b) => b.y - a.y || a.x - b.x).forEach((item) => { const group = groups.find((candidate) => Math.abs(candidate.y - item.y) <= 2.5); if (group) group.items.push({ str: item.str, x: item.x }); else groups.push({ y: item.y, items: [{ str: item.str, x: item.x }] }); });
  return groups.sort((a, b) => b.y - a.y).map((group) => { const cells = group.items.sort((a, b) => a.x - b.x).map((item) => item.str.trim()).filter(Boolean); return { cells, text: cells.join(" ") }; });
}
