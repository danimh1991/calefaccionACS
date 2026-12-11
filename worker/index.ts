import { calculateDwelling, calculatePeriod, type DwellingUsage, type PeriodInputs } from "../shared/calculations";
import { selectIncrementalReadingRange } from "../shared/readingRange";
import { resolveRuleEnd } from "../shared/ranges";

type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  APP_PIN?: string;
};

const BASE_PATH = "/calefaccionacs";

type PeriodRow = {
  id: number;
  name: string;
  start_date: string;
  end_date: string;
  day_adjustment: number;
  actual_heating_rate: number;
  actual_cooling_rate: number;
  actual_water_rate: number;
  actual_fixed_daily_rate: number;
  calculated_water_rate: number;
  calculated_fixed_daily_rate: number;
  fixed_electricity_daily: number;
  fixed_water_daily: number;
  administration_daily: number;
  sunflowers_daily: number;
};

type FixedConceptRow = {
  id: number;
  name: string;
  parent_id: number | null;
  parent_name: string | null;
  calculation_mode: "simple" | "separate";
  cost_treatment: "included" | "additional";
  notes: string | null;
  active: number;
  sort_order: number;
};

type FixedRuleRow = {
  id: number;
  concept_id: number;
  effective_from: string;
  effective_to: string | null;
  amount: number;
  frequency: "daily" | "monthly" | "annual";
  vat_rate: number;
  notes: string | null;
};

type FixedNeighborChargeRow = {
  id: number;
  effective_from: string;
  effective_to: string | null;
  daily_rate: number;
  notes: string | null;
};

const json = (data: unknown, init: ResponseInit = {}) =>
  Response.json(data, {
    ...init,
    headers: { "Cache-Control": "no-store", ...(init.headers ?? {}) },
  });

function apiPath(url: URL) {
  return url.pathname.startsWith(BASE_PATH)
    ? url.pathname.slice(BASE_PATH.length) || "/"
    : url.pathname;
}

function authorised(request: Request, env: Env) {
  if (!env.APP_PIN) return true;
  return request.headers.get("Authorization") === `Bearer ${env.APP_PIN}`;
}

function number(value: unknown, field: string) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Valor no válido para ${field}.`);
  return parsed;
}

function text(value: unknown, field: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Falta ${field}.`);
  return value.trim();
}

function periodInputs(
  period: PeriodRow,
  totals: { dwellings: number; invoices: number; heating: number; cooling: number; water: number },
  fixed: { costTotal: number; additionalCost: number },
  fixedCharge: { perDwellingTotal: number; revenue: number },
): PeriodInputs {
  return {
    startDate: period.start_date,
    endDate: period.end_date,
    dwellingCount: totals.dwellings,
    invoiceTotal: totals.invoices,
    fixedCostTotal: fixed.costTotal,
    actualFixedRevenue: fixedCharge.revenue,
    actualFixedPerDwelling: fixedCharge.perDwellingTotal,
    additionalFixedCost: fixed.additionalCost,
    heatingUsage: totals.heating,
    coolingUsage: totals.cooling,
    waterLitres: totals.water,
    actualHeatingRate: period.actual_heating_rate,
    actualCoolingRate: period.actual_cooling_rate,
    actualWaterRate: period.actual_water_rate,
    calculatedWaterRate: period.calculated_water_rate,
  };
}

async function bootstrap(env: Env) {
  const [dwellings, dates, invoices, periods, invoiceTypes] = await Promise.all([
    env.DB.prepare("SELECT id, address, short_name, sort_order, active FROM dwellings ORDER BY sort_order").all(),
    env.DB.prepare(`SELECT rd.id, rd.reading_date, rd.notes, GROUP_CONCAT(DISTINCT r.service) AS services
      FROM reading_dates rd LEFT JOIN readings r ON r.reading_date_id=rd.id
      GROUP BY rd.id ORDER BY rd.reading_date DESC`).all(),
    env.DB.prepare(`SELECT i.id, COALESCE(t.slug, i.invoice_type) AS invoice_type, COALESCE(t.name, i.invoice_type) AS invoice_type_name,
      i.invoice_type_id, i.invoice_date, i.amount, i.description
      FROM invoices i LEFT JOIN invoice_types t ON t.id = i.invoice_type_id
      ORDER BY i.invoice_date DESC, i.id DESC`).all(),
    env.DB.prepare("SELECT * FROM periods ORDER BY start_date DESC").all(),
    env.DB.prepare("SELECT id, name, slug, active, sort_order FROM invoice_types ORDER BY sort_order, name").all(),
  ]);
  return json({ dwellings: dwellings.results, readingDates: dates.results, invoices: invoices.results, periods: periods.results, invoiceTypes: invoiceTypes.results });
}

async function readings(request: Request, env: Env, url: URL) {
  if (request.method === "GET") {
    const service = url.searchParams.get("service");
    const date = url.searchParams.get("date");
    if (!service || !date) return json({ error: "Faltan servicio o fecha." }, { status: 400 });
    const result = await env.DB.prepare(`
      SELECT d.id AS dwelling_id, d.address, d.short_name, r.value
      FROM dwellings d
      LEFT JOIN reading_dates rd ON rd.reading_date = ?
      LEFT JOIN readings r ON r.dwelling_id = d.id AND r.reading_date_id = rd.id AND r.service = ?
      WHERE d.active = 1
      ORDER BY d.sort_order
    `).bind(date, service).all();
    return json({ rows: result.results });
  }

  if (request.method === "PUT") {
    const body = await request.json() as { service?: string; date?: string; notes?: string; rows?: Array<{ dwellingId: number; value: number }> };
    const service = text(body.service, "servicio");
    if (!["heating", "cooling", "water"].includes(service)) throw new Error("Servicio no válido.");
    const date = text(body.date, "fecha");
    const rows = body.rows ?? [];
    await env.DB.prepare("INSERT INTO reading_dates (reading_date, notes) VALUES (?, ?) ON CONFLICT(reading_date) DO UPDATE SET notes=excluded.notes")
      .bind(date, body.notes ?? null).run();
    const dateRow = await env.DB.prepare("SELECT id FROM reading_dates WHERE reading_date = ?").bind(date).first<{ id: number }>();
    if (!dateRow) throw new Error("No se pudo crear la fecha de lectura.");
    const statements = rows.map((row) => env.DB.prepare(`
      INSERT INTO readings (dwelling_id, reading_date_id, service, value)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(dwelling_id, reading_date_id, service)
      DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP
    `).bind(number(row.dwellingId, "vivienda"), dateRow.id, service, number(row.value, "lectura")));
    if (statements.length) await env.DB.batch(statements);
    return json({ ok: true, saved: statements.length });
  }

  return json({ error: "Método no permitido." }, { status: 405 });
}

async function readingHistory(env: Env, url: URL) {
  const dwellingId = number(url.searchParams.get("dwellingId"), "vivienda");
  const service = text(url.searchParams.get("service"), "servicio");
  if (!["heating", "cooling", "water"].includes(service)) throw new Error("Servicio no válido.");
  const dwelling = await env.DB.prepare("SELECT id, address, short_name FROM dwellings WHERE id = ?").bind(dwellingId).first();
  if (!dwelling) return json({ error: "Vivienda no encontrada." }, { status: 404 });
  const rows = await env.DB.prepare(`SELECT rd.reading_date, r.value
    FROM readings r JOIN reading_dates rd ON rd.id = r.reading_date_id
    WHERE r.dwelling_id = ? AND r.service = ? ORDER BY rd.reading_date DESC`)
    .bind(dwellingId, service).all();
  return json({ dwelling, rows: rows.results });
}

async function validateImportedReadings(request: Request, env: Env) {
  if (request.method !== "POST") return json({ error: "Método no permitido." }, { status: 405 });
  const body = await request.json() as { rows?: Array<{ dwellingId?: number; date?: string; heating?: number; cooling?: number; water?: number }> };
  const rows = body.rows ?? [];
  const services = ["heating", "cooling", "water"] as const;
  const results = await Promise.all(rows.map(async (row) => {
    const dwellingId = number(row.dwellingId, "vivienda");
    const date = text(row.date, "fecha");
    const errors: string[] = [];
    for (const service of services) {
      const value = number(row[service], `lectura de ${service}`);
      if (value < 0) { errors.push(`${serviceLabel(service)}: la lectura no puede ser negativa.`); continue; }
      const previous = await env.DB.prepare(`SELECT r.value, rd.reading_date
        FROM readings r JOIN reading_dates rd ON rd.id=r.reading_date_id
        WHERE r.dwelling_id=? AND r.service=? AND rd.reading_date<?
        ORDER BY rd.reading_date DESC LIMIT 1`).bind(dwellingId, service, date).first<{ value: number; reading_date: string }>();
      if (previous && value < previous.value) errors.push(`${serviceLabel(service)}: debe ser mayor que la lectura anterior (${previous.value}, ${previous.reading_date}).`);
    }
    return { errors };
  }));
  return json({ rows: results });
}

function serviceLabel(service: "heating" | "cooling" | "water") {
  return service === "heating" ? "Calefacción" : service === "cooling" ? "Frío" : "Agua";
}

async function importedFixedCharges(request: Request, env: Env) {
  if (request.method !== "PUT") return json({ error: "Método no permitido." }, { status: 405 });
  const body = await request.json() as { rows?: Array<{ dwellingId?: number; date?: string; amount?: number }> };
  const rows = body.rows ?? [];
  if (!rows.length) throw new Error("No hay importes fijos que guardar.");
  const parsed = rows.map((row) => ({ dwellingId: number(row.dwellingId, "vivienda"), date: text(row.date, "fecha"), amount: number(row.amount, "fijo") }));
  if (parsed.some((row) => row.amount < 0)) throw new Error("El fijo no puede ser negativo.");
  const statements = parsed.flatMap((row) => [
    env.DB.prepare("INSERT INTO reading_dates (reading_date) VALUES (?) ON CONFLICT(reading_date) DO NOTHING").bind(row.date),
    env.DB.prepare(`INSERT INTO imported_neighbor_fixed_charges (dwelling_id, reading_date_id, amount)
      VALUES (?, (SELECT id FROM reading_dates WHERE reading_date=?), ?)
      ON CONFLICT(dwelling_id, reading_date_id) DO UPDATE SET amount=excluded.amount, updated_at=CURRENT_TIMESTAMP`)
      .bind(row.dwellingId, row.date, row.amount),
  ]);
  await env.DB.batch(statements);
  return json({ ok: true, saved: parsed.length });
}

async function invoices(request: Request, env: Env, path: string) {
  if (request.method === "POST" && path === "/api/invoices") {
    const body = await request.json() as Record<string, unknown>;
    const typeId = number(body.invoiceTypeId, "tipo de factura");
    const type = await env.DB.prepare("SELECT id, slug FROM invoice_types WHERE id = ? AND active = 1").bind(typeId).first<{ id: number; slug: string }>();
    if (!type) throw new Error("Tipo de factura no válido.");
    const legacyType = ["electricity", "water"].includes(type.slug) ? type.slug : "other";
    const result = await env.DB.prepare("INSERT INTO invoices (invoice_type, invoice_type_id, invoice_date, amount, description) VALUES (?, ?, ?, ?, ?)")
      .bind(legacyType, type.id, text(body.invoiceDate, "fecha"), number(body.amount, "importe"), typeof body.description === "string" ? body.description.trim() || null : null)
      .run();
    return json({ ok: true, id: result.meta.last_row_id }, { status: 201 });
  }
  const match = path.match(/^\/api\/invoices\/(\d+)$/);
  if (request.method === "PUT" && match) {
    const body = await request.json() as Record<string, unknown>;
    const typeId = number(body.invoiceTypeId, "tipo de factura");
    const type = await env.DB.prepare("SELECT id, slug FROM invoice_types WHERE id = ? AND active = 1").bind(typeId).first<{ id: number; slug: string }>();
    if (!type) throw new Error("Tipo de factura no válido.");
    const legacyType = ["electricity", "water"].includes(type.slug) ? type.slug : "other";
    await env.DB.prepare(`UPDATE invoices SET invoice_type=?, invoice_type_id=?, invoice_date=?, amount=?, description=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(legacyType, type.id, text(body.invoiceDate, "fecha"), number(body.amount, "importe"), typeof body.description === "string" ? body.description.trim() || null : null, Number(match[1])).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE" && match) {
    await env.DB.prepare("DELETE FROM invoices WHERE id = ?").bind(Number(match[1])).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

function slugify(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

async function invoiceTypes(request: Request, env: Env, path: string) {
  if (request.method === "POST" && path === "/api/invoice-types") {
    const body = await request.json() as Record<string, unknown>;
    const name = text(body.name, "nombre");
    const baseSlug = slugify(name) || `tipo-${Date.now()}`;
    const result = await env.DB.prepare("INSERT INTO invoice_types (name, slug, sort_order) VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM invoice_types), 1))")
      .bind(name, `${baseSlug}-${Date.now().toString(36)}`).run();
    return json({ ok: true, id: result.meta.last_row_id }, { status: 201 });
  }
  const match = path.match(/^\/api\/invoice-types\/(\d+)$/);
  if (!match) return json({ error: "Tipo de factura no encontrado." }, { status: 404 });
  const id = Number(match[1]);
  if (request.method === "PUT") {
    const body = await request.json() as Record<string, unknown>;
    await env.DB.prepare("UPDATE invoice_types SET name = ?, updated_at=CURRENT_TIMESTAMP WHERE id = ?").bind(text(body.name, "nombre"), id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("UPDATE invoice_types SET active = 0, updated_at=CURRENT_TIMESTAMP WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

const PERIOD_FIELDS = [
  "name", "start_date", "end_date", "actual_heating_rate", "actual_cooling_rate",
  "actual_water_rate", "calculated_water_rate",
] as const;

function parsePeriod(body: Record<string, unknown>) {
  return {
    name: text(body.name, "nombre"),
    start_date: text(body.startDate, "fecha de inicio"),
    end_date: text(body.endDate, "fecha final"),
    actual_heating_rate: number(body.actualHeatingRate, "precio real de calefacción"),
    actual_cooling_rate: number(body.actualCoolingRate, "precio real de frío"),
    actual_water_rate: number(body.actualWaterRate, "precio real de agua"),
    calculated_water_rate: number(body.calculatedWaterRate, "precio calculado de agua"),
  };
}

async function periods(request: Request, env: Env, path: string) {
  if (request.method === "POST" && path === "/api/periods") {
    const values = parsePeriod(await request.json() as Record<string, unknown>);
    const columns = PERIOD_FIELDS.join(", ");
    const placeholders = PERIOD_FIELDS.map(() => "?").join(", ");
    const result = await env.DB.prepare(`INSERT INTO periods (${columns}) VALUES (${placeholders})`)
      .bind(...PERIOD_FIELDS.map((field) => values[field])).run();
    return json({ ok: true, id: result.meta.last_row_id }, { status: 201 });
  }

  const match = path.match(/^\/api\/periods\/(\d+)$/);
  if (!match) return json({ error: "Periodo no encontrado." }, { status: 404 });
  const id = Number(match[1]);
  if (request.method === "PUT") {
    const values = parsePeriod(await request.json() as Record<string, unknown>);
    await env.DB.prepare(`UPDATE periods SET ${PERIOD_FIELDS.map((field) => `${field} = ?`).join(", ")}, updated_at=CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(...PERIOD_FIELDS.map((field) => values[field]), id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM periods WHERE id = ?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

async function fixedData(env: Env) {
  const [concepts, rules] = await Promise.all([
    env.DB.prepare(`SELECT c.id, c.name, c.parent_id, p.name AS parent_name, c.calculation_mode,
      c.cost_treatment, c.notes, c.active, c.sort_order
      FROM fixed_concepts c LEFT JOIN fixed_concepts p ON p.id = c.parent_id
      WHERE c.active = 1 ORDER BY COALESCE(c.parent_id, c.id), c.parent_id IS NOT NULL, c.sort_order, c.name`).all<FixedConceptRow>(),
    env.DB.prepare("SELECT * FROM fixed_concept_rules ORDER BY concept_id, effective_from DESC").all<FixedRuleRow>(),
  ]);
  return concepts.results.map((concept) => ({ ...concept, rules: rules.results.filter((rule) => rule.concept_id === concept.id) }));
}

function daysInMonth(value: Date) {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
}

function daysInYear(value: Date) {
  const year = value.getUTCFullYear();
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
}

function dailyValue(amount: number, frequency: FixedRuleRow["frequency"], vatRate: number, day: Date) {
  const divisor = frequency === "monthly" ? daysInMonth(day) : frequency === "annual" ? daysInYear(day) : 1;
  return amount * (1 + vatRate / 100) / divisor;
}

async function calculateFixedCosts(env: Env, startDate: string, endDate: string) {
  const concepts = await fixedData(env);
  const childParents = new Set(concepts.filter((item) => item.parent_id !== null).map((item) => item.parent_id));
  const leaves = concepts.filter((item) => !childParents.has(item.id));
  const breakdown = leaves.map((concept) => ({
    conceptId: concept.id,
    name: concept.name,
    parentId: concept.parent_id,
    parentName: concept.parent_name,
    treatment: concept.cost_treatment,
    notes: concept.notes,
    costTotal: 0,
    uncoveredDays: 0,
  }));
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor <= end) {
    const day = cursor.toISOString().slice(0, 10);
    for (let index = 0; index < leaves.length; index += 1) {
      const concept = leaves[index];
      const rule = concept.rules.find((item) => item.effective_from <= day && (!item.effective_to || item.effective_to >= day));
      if (!rule) { breakdown[index].uncoveredDays += 1; continue; }
      const cost = dailyValue(rule.amount, rule.frequency, rule.vat_rate, cursor);
      breakdown[index].costTotal += cost;
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return {
    costTotal: breakdown.reduce((sum, item) => sum + item.costTotal, 0),
    additionalCost: breakdown.filter((item) => item.treatment === "additional").reduce((sum, item) => sum + item.costTotal, 0),
    breakdown,
  };
}

async function suggestedFixedNeighborRate(env: Env) {
  const concepts = await fixedData(env);
  const childParents = new Set(concepts.filter((item) => item.parent_id !== null).map((item) => item.parent_id));
  const leaves = concepts.filter((item) => !childParents.has(item.id));
  const effectiveFrom = leaves.flatMap((item) => item.rules.map((rule) => rule.effective_from)).sort().at(-1) ?? null;
  const dwelling = await env.DB.prepare("SELECT COUNT(*) AS total FROM dwellings WHERE active=1").first<{ total: number }>();
  const dwellingCount = Number(dwelling?.total ?? 0);
  if (!effectiveFrom || !dwellingCount) return { dailyRate: null, effectiveFrom };
  const day = new Date(`${effectiveFrom}T00:00:00Z`);
  const total = leaves.reduce((sum, concept) => {
    const rule = concept.rules.find((item) => item.effective_from <= effectiveFrom && (!item.effective_to || item.effective_to >= effectiveFrom));
    return sum + (rule ? dailyValue(rule.amount, rule.frequency, rule.vat_rate, day) : 0);
  }, 0);
  return { dailyRate: total / dwellingCount, effectiveFrom };
}

async function fixedNeighborChargeData(env: Env) {
  const result = await env.DB.prepare("SELECT id, effective_from, effective_to, daily_rate, notes FROM fixed_neighbor_charges ORDER BY effective_from DESC, id DESC").all<FixedNeighborChargeRow>();
  return result.results;
}

async function calculateFixedNeighborCharges(env: Env, startDate: string, endDate: string, dwellingCount: number) {
  const ranges = await fixedNeighborChargeData(env);
  const applied = new Map<number, { row: FixedNeighborChargeRow; days: number }>();
  let perDwellingTotal = 0;
  let uncoveredDays = 0;
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor <= end) {
    const day = cursor.toISOString().slice(0, 10);
    const range = ranges.find((item) => item.effective_from <= day && (!item.effective_to || item.effective_to >= day));
    if (!range) uncoveredDays += 1;
    else {
      perDwellingTotal += range.daily_rate;
      const current = applied.get(range.id);
      applied.set(range.id, { row: range, days: (current?.days ?? 0) + 1 });
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000);
  return {
    perDwellingTotal,
    revenue: perDwellingTotal * dwellingCount,
    averageDailyRate: days ? perDwellingTotal / days : 0,
    currentDailyRate: ranges[0]?.daily_rate ?? null,
    uncoveredDays,
    rangesApplied: [...applied.values()].map(({ row, days: appliedDays }) => ({
      id: row.id,
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
      dailyRate: row.daily_rate,
      days: appliedDays,
    })),
    source: "daily-rules" as const,
  };
}

async function calculateImportedFixedCharges(env: Env, startDate: string, endDate: string, dwellingCount: number) {
  const result = await env.DB.prepare(`SELECT c.dwelling_id, SUM(c.amount) AS amount
    FROM imported_neighbor_fixed_charges c JOIN reading_dates rd ON rd.id=c.reading_date_id
    JOIN dwellings d ON d.id=c.dwelling_id
    WHERE d.active=1 AND rd.reading_date>? AND rd.reading_date<=?
    GROUP BY c.dwelling_id`).bind(startDate, endDate).all<{ dwelling_id: number; amount: number }>();
  if (!result.results.length) return null;
  const byDwelling = new Map(result.results.map((row) => [row.dwelling_id, Number(row.amount)]));
  const revenue = [...byDwelling.values()].reduce((sum, amount) => sum + amount, 0);
  const days = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000);
  return {
    byDwelling, perDwellingTotal: dwellingCount ? revenue / dwellingCount : 0, revenue,
    averageDailyRate: days && dwellingCount ? revenue / dwellingCount / days : 0,
    currentDailyRate: null, uncoveredDays: Math.max(0, dwellingCount - byDwelling.size), rangesApplied: [], source: "csv" as const,
  };
}

function parseFixedNeighborCharge(body: Record<string, unknown>) {
  const effectiveFrom = text(body.effectiveFrom, "fecha de inicio");
  const effectiveTo = typeof body.effectiveTo === "string" && body.effectiveTo ? body.effectiveTo : null;
  if (effectiveTo && effectiveTo < effectiveFrom) throw new Error("La fecha final no puede ser anterior a la inicial.");
  const dailyRate = number(body.dailyRate, "precio por vecino y día");
  if (dailyRate < 0) throw new Error("El precio por vecino y día no puede ser negativo.");
  return { effectiveFrom, effectiveTo, dailyRate, notes: typeof body.notes === "string" ? body.notes.trim() || null : null };
}

async function ensureFixedNeighborChargeDoesNotOverlap(env: Env, values: ReturnType<typeof parseFixedNeighborCharge>, excludeId?: number) {
  const overlap = await env.DB.prepare(`SELECT id FROM fixed_neighbor_charges
    WHERE id != ? AND effective_from <= COALESCE(?, '9999-12-31')
      AND COALESCE(effective_to, '9999-12-31') >= ? LIMIT 1`)
    .bind(excludeId ?? -1, values.effectiveTo, values.effectiveFrom).first();
  if (overlap) throw new Error("Ese rango se solapa con otro fijo cobrado. Ajusta las fechas antes de guardarlo.");
}

async function fixedNeighborCharges(request: Request, env: Env, path: string) {
  if (request.method === "GET" && path === "/api/fixed-neighbor-charges") {
    const [charges, suggestion] = await Promise.all([fixedNeighborChargeData(env), suggestedFixedNeighborRate(env)]);
    return json({ charges, suggestion });
  }
  if (request.method === "POST" && path === "/api/fixed-neighbor-charges/import") {
    const body = await request.json() as Record<string, unknown>;
    const periodStart = text(body.periodStart, "fecha inicial del periodo");
    const periodEnd = text(body.periodEnd, "fecha final del periodo");
    if (periodEnd <= periodStart) throw new Error("El periodo del recibo no es válido.");
    const dailyRate = number(body.dailyRate, "tarifa de Término fijo");
    if (dailyRate < 0) throw new Error("La tarifa de Término fijo no puede ser negativa.");
    const startTimestamp = Date.parse(`${periodStart}T00:00:00Z`);
    if (!Number.isFinite(startTimestamp)) throw new Error("La fecha inicial del periodo no es válida.");
    const effectiveFrom = new Date(startTimestamp + 86_400_000).toISOString().slice(0, 10);
    const active = await env.DB.prepare(`SELECT id, effective_from, effective_to, daily_rate FROM fixed_neighbor_charges
      WHERE effective_from<=? AND (effective_to IS NULL OR effective_to>=?) ORDER BY effective_from DESC LIMIT 1`)
      .bind(effectiveFrom, effectiveFrom).first<Pick<FixedNeighborChargeRow, "id" | "effective_from" | "effective_to" | "daily_rate">>();
    if (active && Math.abs(active.daily_rate - dailyRate) < 0.0000005) return json({ ok: true, changed: false, id: active.id });
    const next = await env.DB.prepare("SELECT effective_from FROM fixed_neighbor_charges WHERE effective_from>? ORDER BY effective_from LIMIT 1")
      .bind(effectiveFrom).first<{ effective_from: string }>();
    const effectiveTo = resolveRuleEnd(periodEnd, next?.effective_from ?? null);
    const exact = await env.DB.prepare("SELECT id FROM fixed_neighbor_charges WHERE effective_from=?").bind(effectiveFrom).first<{ id: number }>();
    const note = `Importado de recibos PDF · periodo ${periodStart} a ${periodEnd}`;
    const statements = [env.DB.prepare("UPDATE fixed_neighbor_charges SET effective_to=date(?, '-1 day'), updated_at=CURRENT_TIMESTAMP WHERE effective_from<? AND (effective_to IS NULL OR effective_to>=?)")
      .bind(effectiveFrom, effectiveFrom, effectiveFrom)];
    if (exact) statements.push(env.DB.prepare("UPDATE fixed_neighbor_charges SET effective_to=?, daily_rate=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(effectiveTo, dailyRate, note, exact.id));
    else statements.push(env.DB.prepare("INSERT INTO fixed_neighbor_charges (effective_from, effective_to, daily_rate, notes) VALUES (?, ?, ?, ?)")
      .bind(effectiveFrom, effectiveTo, dailyRate, note));
    const results = await env.DB.batch(statements);
    return json({ ok: true, changed: true, id: exact?.id ?? results.at(-1)?.meta.last_row_id, effectiveFrom, effectiveTo }, { status: exact ? 200 : 201 });
  }
  if (request.method === "POST" && path === "/api/fixed-neighbor-charges") {
    const values = parseFixedNeighborCharge(await request.json() as Record<string, unknown>);
    const adjacent = await env.DB.prepare(`SELECT id, effective_from, effective_to FROM fixed_neighbor_charges
      WHERE effective_from = (SELECT MAX(effective_from) FROM fixed_neighbor_charges WHERE effective_from < ?)
         OR effective_from = (SELECT MIN(effective_from) FROM fixed_neighbor_charges WHERE effective_from > ?)
      ORDER BY effective_from`).bind(values.effectiveFrom, values.effectiveFrom).all<Pick<FixedNeighborChargeRow, "id" | "effective_from" | "effective_to">>();
    const previous = adjacent.results.filter((item) => item.effective_from < values.effectiveFrom).at(-1);
    const next = adjacent.results.find((item) => item.effective_from > values.effectiveFrom);
    const effectiveTo = resolveRuleEnd(values.effectiveTo, next?.effective_from ?? null);
    const statements = [];
    if (previous && (!previous.effective_to || previous.effective_to >= values.effectiveFrom)) {
      statements.push(env.DB.prepare("UPDATE fixed_neighbor_charges SET effective_to=date(?, '-1 day'), updated_at=CURRENT_TIMESTAMP WHERE id=?")
        .bind(values.effectiveFrom, previous.id));
    }
    statements.push(env.DB.prepare("INSERT INTO fixed_neighbor_charges (effective_from, effective_to, daily_rate, notes) VALUES (?, ?, ?, ?)")
      .bind(values.effectiveFrom, effectiveTo, values.dailyRate, values.notes));
    const results = await env.DB.batch(statements);
    return json({ ok: true, id: results.at(-1)?.meta.last_row_id }, { status: 201 });
  }
  const match = path.match(/^\/api\/fixed-neighbor-charges\/(\d+)$/);
  if (!match) return json({ error: "Tramo de fijo cobrado no encontrado." }, { status: 404 });
  const id = Number(match[1]);
  if (request.method === "PUT") {
    const values = parseFixedNeighborCharge(await request.json() as Record<string, unknown>);
    await ensureFixedNeighborChargeDoesNotOverlap(env, values, id);
    await env.DB.prepare("UPDATE fixed_neighbor_charges SET effective_from=?, effective_to=?, daily_rate=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .bind(values.effectiveFrom, values.effectiveTo, values.dailyRate, values.notes, id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM fixed_neighbor_charges WHERE id=?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

function parseRule(body: Record<string, unknown>) {
  const frequency = text(body.frequency, "periodicidad");
  if (!["daily", "monthly", "annual"].includes(frequency)) throw new Error("Periodicidad no válida.");
  return {
    concept_id: number(body.conceptId, "concepto"),
    effective_from: text(body.effectiveFrom, "fecha de vigencia"),
    effective_to: typeof body.effectiveTo === "string" && body.effectiveTo ? body.effectiveTo : null,
    amount: number(body.amount, "importe"),
    frequency,
    vat_rate: number(body.vatRate ?? 0, "IVA"),
    notes: typeof body.notes === "string" ? body.notes.trim() || null : null,
  };
}

async function fixedConcepts(request: Request, env: Env, path: string) {
  if (request.method === "GET" && path === "/api/fixed-concepts") return json({ concepts: await fixedData(env) });
  if (request.method === "POST" && path === "/api/fixed-concepts") {
    const body = await request.json() as Record<string, unknown>;
    const mode = body.calculationMode === "separate" ? "separate" : "simple";
    const treatment = body.costTreatment === "included" ? "included" : "additional";
    const parentId = body.parentId ? number(body.parentId, "concepto principal") : null;
    const result = await env.DB.prepare(`INSERT INTO fixed_concepts
      (name, parent_id, calculation_mode, cost_treatment, notes, sort_order)
      VALUES (?, ?, ?, ?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM fixed_concepts WHERE parent_id = ? OR (parent_id IS NULL AND ? IS NULL)), 1))`)
      .bind(text(body.name, "nombre"), parentId, mode, treatment, typeof body.notes === "string" ? body.notes.trim() || null : null, parentId, parentId).run();
    return json({ ok: true, id: result.meta.last_row_id }, { status: 201 });
  }
  const match = path.match(/^\/api\/fixed-concepts\/(\d+)$/);
  if (!match) return json({ error: "Concepto no encontrado." }, { status: 404 });
  const id = Number(match[1]);
  if (request.method === "PUT") {
    const body = await request.json() as Record<string, unknown>;
    await env.DB.prepare(`UPDATE fixed_concepts SET name=?, calculation_mode=?, cost_treatment=?, notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(text(body.name, "nombre"), body.calculationMode === "separate" ? "separate" : "simple", body.costTreatment === "included" ? "included" : "additional", typeof body.notes === "string" ? body.notes.trim() || null : null, id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("UPDATE fixed_concepts SET active=0, updated_at=CURRENT_TIMESTAMP WHERE id=? OR parent_id=?").bind(id, id).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

async function fixedRules(request: Request, env: Env, path: string) {
  if (request.method === "POST" && path === "/api/fixed-rules/batch") {
    const body = await request.json() as Record<string, unknown>;
    const effectiveFrom = text(body.effectiveFrom, "fecha de vigencia");
    const effectiveTo = typeof body.effectiveTo === "string" && body.effectiveTo ? body.effectiveTo : null;
    if (effectiveTo && effectiveTo < effectiveFrom) throw new Error("La fecha final no puede ser anterior a la inicial.");
    const rows = Array.isArray(body.rows) ? body.rows as Array<Record<string, unknown>> : [];
    if (!rows.length) throw new Error("No hay subcategorías que guardar.");
    const parsed = rows.map((row) => {
      const frequency = text(row.frequency, "periodicidad");
      if (!["daily", "monthly", "annual"].includes(frequency)) throw new Error("Periodicidad no válida.");
      const amount = number(row.amount, "importe");
      const vatRate = number(row.vatRate ?? 0, "IVA");
      if (amount < 0 || vatRate < 0) throw new Error("Los importes y el IVA no pueden ser negativos.");
      return { conceptId: number(row.conceptId, "concepto"), amount, frequency, vatRate, notes: typeof row.notes === "string" ? row.notes.trim() || null : null };
    });
    const placeholders = parsed.map(() => "?").join(",");
    const valid = await env.DB.prepare(`SELECT id FROM fixed_concepts WHERE active=1 AND calculation_mode='simple' AND id IN (${placeholders})`)
      .bind(...parsed.map((row) => row.conceptId)).all<{ id: number }>();
    if (new Set(valid.results.map((row) => row.id)).size !== parsed.length) throw new Error("Alguna subcategoría ya no está disponible.");
    const existingRules = await env.DB.prepare(`SELECT concept_id, effective_from FROM fixed_concept_rules
      WHERE concept_id IN (${placeholders}) ORDER BY concept_id, effective_from`)
      .bind(...parsed.map((row) => row.conceptId)).all<{ concept_id: number; effective_from: string }>();
    const statements = parsed.flatMap((row) => {
      const nextStart = existingRules.results.find((item) => item.concept_id === row.conceptId && item.effective_from > effectiveFrom)?.effective_from ?? null;
      const resolvedEnd = resolveRuleEnd(effectiveTo, nextStart);
      return [env.DB.prepare("UPDATE fixed_concept_rules SET effective_to=date(?, '-1 day'), updated_at=CURRENT_TIMESTAMP WHERE concept_id=? AND effective_from < ? AND (effective_to IS NULL OR effective_to >= ?)")
        .bind(effectiveFrom, row.conceptId, effectiveFrom, effectiveFrom), env.DB.prepare(`INSERT INTO fixed_concept_rules (concept_id, effective_from, effective_to, amount, frequency, vat_rate, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(concept_id, effective_from) DO UPDATE SET effective_to=excluded.effective_to, amount=excluded.amount,
        frequency=excluded.frequency, vat_rate=excluded.vat_rate, notes=excluded.notes, updated_at=CURRENT_TIMESTAMP`)
        .bind(row.conceptId, effectiveFrom, resolvedEnd, row.amount, row.frequency, row.vatRate, row.notes)];
    });
    await env.DB.batch(statements);
    return json({ ok: true, saved: parsed.length });
  }
  if (request.method === "POST" && path === "/api/fixed-rules") {
    const values = parseRule(await request.json() as Record<string, unknown>);
    const concept = await env.DB.prepare("SELECT calculation_mode FROM fixed_concepts WHERE id=? AND active=1").bind(values.concept_id).first<{ calculation_mode: string }>();
    if (!concept || concept.calculation_mode !== "simple") throw new Error("Añade la regla a un concepto simple o a un subconcepto.");
    const next = await env.DB.prepare("SELECT effective_from FROM fixed_concept_rules WHERE concept_id=? AND effective_from>? ORDER BY effective_from LIMIT 1")
      .bind(values.concept_id, values.effective_from).first<{ effective_from: string }>();
    const effectiveTo = resolveRuleEnd(values.effective_to, next?.effective_from ?? null);
    await env.DB.prepare("UPDATE fixed_concept_rules SET effective_to=date(?, '-1 day'), updated_at=CURRENT_TIMESTAMP WHERE concept_id=? AND effective_from < ? AND (effective_to IS NULL OR effective_to >= ?)")
      .bind(values.effective_from, values.concept_id, values.effective_from, values.effective_from).run();
    const result = await env.DB.prepare(`INSERT INTO fixed_concept_rules
      (concept_id, effective_from, effective_to, amount, frequency, vat_rate, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(concept_id, effective_from) DO UPDATE SET effective_to=excluded.effective_to, amount=excluded.amount,
      frequency=excluded.frequency, vat_rate=excluded.vat_rate, notes=excluded.notes, updated_at=CURRENT_TIMESTAMP`)
      .bind(values.concept_id, values.effective_from, effectiveTo, values.amount, values.frequency, values.vat_rate, values.notes).run();
    return json({ ok: true, id: result.meta.last_row_id }, { status: 201 });
  }
  const match = path.match(/^\/api\/fixed-rules\/(\d+)$/);
  if (!match) return json({ error: "Regla no encontrada." }, { status: 404 });
  const id = Number(match[1]);
  if (request.method === "PUT") {
    const values = parseRule(await request.json() as Record<string, unknown>);
    await env.DB.prepare(`UPDATE fixed_concept_rules SET effective_from=?, effective_to=?, amount=?, frequency=?, vat_rate=?,
      notes=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
      .bind(values.effective_from, values.effective_to, values.amount, values.frequency, values.vat_rate, values.notes, id).run();
    return json({ ok: true });
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM fixed_concept_rules WHERE id=?").bind(id).run();
    return json({ ok: true });
  }
  return json({ error: "Método no permitido." }, { status: 405 });
}

async function summary(env: Env, id: number) {
  const period = await env.DB.prepare("SELECT * FROM periods WHERE id = ?").bind(id).first<PeriodRow>();
  if (!period) return json({ error: "Periodo no encontrado." }, { status: 404 });

  const readingDateRows = await env.DB.prepare(`
    SELECT rd.reading_date
    FROM reading_dates rd
    WHERE rd.reading_date <= ?
      AND EXISTS (
        SELECT 1 FROM readings r
        JOIN dwellings d ON d.id = r.dwelling_id
        WHERE r.reading_date_id = rd.id AND d.active = 1
      )
    ORDER BY rd.reading_date
  `).bind(period.end_date).all<{ reading_date: string }>();
  const selectedRange = selectIncrementalReadingRange(readingDateRows.results.map((row) => row.reading_date), period.start_date, period.end_date);
  if (!selectedRange.endDate) {
    return json({ error: "No hay lecturas dentro de las fechas del periodo." }, { status: 422 });
  }
  if (!selectedRange.startDate) {
    return json({ error: "No hay una lectura anterior con la que calcular el consumo incremental." }, { status: 422 });
  }
  const readingRange = { start_date: selectedRange.startDate, end_date: selectedRange.endDate };

  const usageResult = await env.DB.prepare(`
    SELECT d.id AS dwelling_id, d.address, d.short_name,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'heating' THEN r.value END) AS heating_start,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'heating' THEN r.value END) AS heating_end,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'cooling' THEN r.value END) AS cooling_start,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'cooling' THEN r.value END) AS cooling_end,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'water' THEN r.value END) AS water_start,
      MAX(CASE WHEN rd.reading_date = ? AND r.service = 'water' THEN r.value END) AS water_end
    FROM dwellings d
    LEFT JOIN readings r ON r.dwelling_id = d.id
    LEFT JOIN reading_dates rd ON rd.id = r.reading_date_id AND rd.reading_date IN (?, ?)
    WHERE d.active = 1
    GROUP BY d.id
    ORDER BY d.sort_order
  `).bind(
    readingRange.start_date, readingRange.end_date,
    readingRange.start_date, readingRange.end_date,
    readingRange.start_date, readingRange.end_date,
    readingRange.start_date, readingRange.end_date,
  ).all<Record<string, string | number | null>>();

  const missing: string[] = [];
  const usage: DwellingUsage[] = usageResult.results.map((row) => {
    const fields = ["heating_start", "heating_end", "cooling_start", "cooling_end", "water_start", "water_end"];
    if (fields.some((field) => row[field] === null || row[field] === undefined)) missing.push(String(row.short_name));
    const diff = (end: string, start: string) => row[end] === null || row[end] === undefined || row[start] === null || row[start] === undefined
      ? 0
      : Number(row[end]) - Number(row[start]);
    return {
      dwellingId: Number(row.dwelling_id),
      address: String(row.address),
      shortName: String(row.short_name),
      heating: diff("heating_end", "heating_start"),
      cooling: diff("cooling_end", "cooling_start"),
      waterLitres: diff("water_end", "water_start"),
    };
  });
  const negative = usage.filter((item) => item.heating < 0 || item.cooling < 0 || item.waterLitres < 0).map((item) => item.shortName);
  if (negative.length) return json({ error: "Hay consumos negativos; revisa los contadores.", negative }, { status: 422 });

  const invoiceRows = await env.DB.prepare(`SELECT i.id, i.invoice_date, i.amount, i.description,
      COALESCE(t.name, CASE i.invoice_type WHEN 'electricity' THEN 'Luz' WHEN 'water' THEN 'Agua' ELSE 'Otros' END) AS type_name
    FROM invoices i LEFT JOIN invoice_types t ON t.id=i.invoice_type_id
    WHERE i.invoice_date > ? AND i.invoice_date <= ?
    ORDER BY i.invoice_date, i.id`).bind(period.start_date, period.end_date)
    .all<{ id: number; invoice_date: string; amount: number; description: string | null; type_name: string }>();
  const totals = {
    dwellings: usage.length,
    invoices: invoiceRows.results.reduce((sum, invoice) => sum + Number(invoice.amount), 0),
    heating: usage.reduce((sum, item) => sum + item.heating, 0),
    cooling: usage.reduce((sum, item) => sum + item.cooling, 0),
    water: usage.reduce((sum, item) => sum + item.waterLitres, 0),
  };
  const [fixed, configuredFixedCharge, importedFixedCharge] = await Promise.all([
    calculateFixedCosts(env, period.start_date, period.end_date),
    calculateFixedNeighborCharges(env, period.start_date, readingRange.end_date, totals.dwellings),
    calculateImportedFixedCharges(env, period.start_date, readingRange.end_date, totals.dwellings),
  ]);
  const fixedCharge = importedFixedCharge ?? configuredFixedCharge;
  const inputs = periodInputs(period, totals, fixed, fixedCharge);
  const result = calculatePeriod(inputs);
  const rows = usage.map((item) => calculateDwelling(item, inputs, result.calculatedThermalRate, result.days, importedFixedCharge?.byDwelling.get(item.dwellingId)));
  const warnings: string[] = [];
  if (missing.length) warnings.push(`Hay lecturas incompletas en ${missing.length} viviendas (${missing.join(", ")}); los consumos que no pueden calcularse se muestran a cero.`);
  const uncovered = fixed.breakdown.filter((item) => item.uncoveredDays > 0);
  if (uncovered.length) warnings.push(`Hay conceptos fijos sin regla durante parte del periodo: ${uncovered.map((item) => item.name).join(", ")}.`);
  if (fixedCharge.uncoveredDays) warnings.push(fixedCharge.source === "csv" ? `Falta el fijo importado por CSV para ${fixedCharge.uncoveredDays} viviendas.` : `Falta una tarifa de fijo cobrado para ${fixedCharge.uncoveredDays} días del periodo.`);
  if (result.thermalUsage === 0) warnings.push("No hay consumo térmico para absorber el saldo restante.");
  return json({
    period,
    readingRange: { startDate: readingRange.start_date, endDate: readingRange.end_date },
    totals,
    invoiceBreakdown: invoiceRows.results.map((invoice) => ({ id: invoice.id, invoiceDate: invoice.invoice_date, amount: Number(invoice.amount), typeName: invoice.type_name, description: invoice.description })),
    result,
    fixed,
    fixedCharge,
    warnings,
    rows,
  });
}

async function api(request: Request, env: Env, url: URL) {
  const path = apiPath(url);
  if (path === "/api/health") return json({ ok: true, authenticated: authorised(request, env) });
  if (!authorised(request, env)) return json({ error: "PIN incorrecto." }, { status: 401 });
  if (path === "/api/bootstrap" && request.method === "GET") return bootstrap(env);
  if (path === "/api/readings/history" && request.method === "GET") return readingHistory(env, url);
  if (path === "/api/readings/import-validation") return validateImportedReadings(request, env);
  if (path === "/api/readings") return readings(request, env, url);
  if (path === "/api/imported-fixed-charges") return importedFixedCharges(request, env);
  if (path === "/api/invoices" || path.startsWith("/api/invoices/")) return invoices(request, env, path);
  if (path === "/api/invoice-types" || path.startsWith("/api/invoice-types/")) return invoiceTypes(request, env, path);
  if (path === "/api/fixed-concepts" || path.startsWith("/api/fixed-concepts/")) return fixedConcepts(request, env, path);
  if (path === "/api/fixed-rules" || path.startsWith("/api/fixed-rules/")) return fixedRules(request, env, path);
  if (path === "/api/fixed-neighbor-charges" || path.startsWith("/api/fixed-neighbor-charges/")) return fixedNeighborCharges(request, env, path);
  if (path === "/api/periods" || /^\/api\/periods\/\d+$/.test(path)) return periods(request, env, path);
  const summaryMatch = path.match(/^\/api\/summary\/(\d+)$/);
  if (summaryMatch && request.method === "GET") return summary(env, Number(summaryMatch[1]));
  return json({ error: "Ruta no encontrada." }, { status: 404 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (apiPath(url).startsWith("/api/")) return await api(request, env, url);
      if (url.pathname.startsWith(BASE_PATH) && !["127.0.0.1", "localhost"].includes(url.hostname)) {
        const assetUrl = new URL(request.url);
        assetUrl.pathname = url.pathname.slice(BASE_PATH.length) || "/";
        return env.ASSETS.fetch(new Request(assetUrl, request));
      }
      return env.ASSETS.fetch(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Error inesperado.";
      return json({ error: message }, { status: 400 });
    }
  },
} satisfies ExportedHandler<Env>;
