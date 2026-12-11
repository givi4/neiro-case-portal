// Business analytics. Everything leaving this file is totals or de-identified rows: no names, real
// client codes, exact dates, or free text. The small-group rules live in protect() and gate().
import { createHmac, randomBytes } from 'node:crypto';
import { getSetting, setSetting } from './db.js';
import { instruments } from './scoring.js';

export const SEXES = ['Female', 'Male', 'Other'];
export const AGE_BANDS = [
  { label: 'Under 18', min: 0, max: 17 },
  { label: '18-24', min: 18, max: 24 },
  { label: '25-34', min: 25, max: 34 },
  { label: '35-44', min: 35, max: 44 },
  { label: '45-54', min: 45, max: 54 },
  { label: '55-64', min: 55, max: 64 },
  { label: '65+', min: 65, max: 200 },
];

/** Fixed periods only, because comparing two free date ranges could isolate one person. */
export const PERIODS = { '30d': 30, '90d': 90, '12m': 365, all: null };
export const DEFAULT_PERIOD = '12m';

const DAY_MS = 86400000;
const NO_POST_AFTER_DAYS = 30;
const ZONES = ['green', 'yellow', 'red', 'severe', 'neutral'];
const RANK = { neutral: 0, green: 1, yellow: 2, red: 3, severe: 4 };
/** Suicide screens and interview risk ratings never leave in the row export. */
const NOT_EXPORTED = new Set(['asq', 'interview-general', 'interview-sport']);
const isFlagged = (zone) => zone === 'red' || zone === 'severe';
const round = (n, places = 1) => Number(n.toFixed(places));
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const ageBand = (age) => AGE_BANDS.find((b) => age >= b.min && age <= b.max)?.label ?? 'Unknown';
const instrumentCode = (id) => instruments.find((i) => i.id === id)?.code ?? id;

/** A single count: zero stays visible, and a small group comes back as null, shown as "<5". */
export const gate = (n, minGroup) => (n > 0 && n < minGroup ? null : n);

/**
 * Counts that add up to a known total. Hiding only one would let anyone work it out by
 * subtraction, so the next smallest is hidden with it.
 */
export function protect(counts, minGroup) {
  const out = counts.map((n) => gate(n, minGroup));
  if (out.filter((n) => n === null).length === 1) {
    const visible = out.map((n, i) => ({ n, i })).filter(({ n }) => n > 0).sort((a, b) => a.n - b.n);
    if (visible.length) out[visible[0].i] = null;
  }
  return out;
}

function loadData(db) {
  const clients = db.prepare(`SELECT id, age, sex, therapist_id, created_at, assessment_text <> '' AS has_assessment
    FROM clients WHERE deleted_at IS NULL`).all();
  const results = db.prepare(`SELECT r.id, r.client_id, r.instrument_id, r.phase, r.scores, r.language, r.submitted_at
    FROM results r JOIN clients c ON c.id = r.client_id WHERE c.deleted_at IS NULL ORDER BY r.submitted_at, r.id`).all()
    .map((r) => ({ ...r, scores: JSON.parse(r.scores) }));
  return { clients, results };
}

/** Results grouped by client and test, each list oldest first. */
function byClientAndInstrument(results) {
  const groups = new Map();
  for (const result of results) {
    const key = `${result.client_id}|${result.instrument_id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  return [...groups.values()];
}

function buildActivity(db, { clients, results }, inPeriod, nowMs, minGroup) {
  const periodResults = results.filter((r) => inPeriod(r.submitted_at));
  const activeIds = new Set(periodResults.map((r) => r.client_id));
  const activeClients = clients.filter((c) => activeIds.has(c.id));

  const months = [];
  const start = new Date(nowMs);
  for (let i = 11; i >= 0; i--) {
    months.push(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
  }
  const monthly = months.map((month) => ({
    month,
    newClients: clients.filter((c) => c.created_at.startsWith(month)).length,
    tests: results.filter((r) => r.submitted_at.startsWith(month)).length,
  }));

  const reports = db.prepare(`SELECT r.created_at FROM reports r JOIN clients c ON c.id = r.client_id WHERE c.deleted_at IS NULL`).all();
  const caseloadRow = (label, match) => ({
    label,
    clients: clients.filter(match).length,
    activeClients: activeClients.filter(match).length,
  });
  const therapists = db.prepare('SELECT id, name FROM therapists ORDER BY name COLLATE NOCASE').all();
  const caseload = therapists.map((t) => caseloadRow(t.name, (c) => c.therapist_id === t.id));
  const unassigned = caseloadRow('Unassigned', (c) => c.therapist_id === null);
  if (unassigned.clients) caseload.push(unassigned);

  const testCounts = instruments.map((i) => periodResults.filter((r) => r.instrument_id === i.id).length);
  const safeTests = protect(testCounts, minGroup);
  const sexCounts = protect(SEXES.map((s) => activeClients.filter((c) => c.sex === s).length), minGroup);
  const ageCounts = protect(AGE_BANDS.map((b) => activeClients.filter((c) => c.age >= b.min && c.age <= b.max).length), minGroup);

  return {
    totalClients: clients.length,
    newClients: clients.filter((c) => inPeriod(c.created_at)).length,
    activeClients: activeClients.length,
    testsCompleted: periodResults.length,
    reportsGenerated: reports.filter((r) => inPeriod(r.created_at)).length,
    monthly,
    caseload,
    byInstrument: instruments.map((i, n) => ({ label: i.code, count: safeTests[n] })),
    bySex: SEXES.map((label, n) => ({ label, count: sexCounts[n] })),
    byAge: AGE_BANDS.map(({ label }, n) => ({ label, count: ageCounts[n] })),
  };
}

function buildCaseMix({ results }, inPeriod, minGroup) {
  const latest = byClientAndInstrument(results.filter((r) => inPeriod(r.submitted_at))).map((list) => list[list.length - 1]);
  const rows = [];
  for (const instrument of instruments) {
    const zones = latest.filter((r) => r.instrument_id === instrument.id).map((r) => r.scores.overall.zone);
    if (!zones.length) continue;
    const safe = protect(ZONES.map((z) => zones.filter((x) => x === z).length), minGroup);
    rows.push({
      code: instrument.code,
      clients: gate(zones.length, minGroup),
      zones: Object.fromEntries(ZONES.map((z, i) => [z, safe[i]])),
    });
  }

  const flaggedByClient = new Map();
  for (const result of latest) {
    if (!isFlagged(result.scores.overall.zone)) continue;
    if (!flaggedByClient.has(result.client_id)) flaggedByClient.set(result.client_id, []);
    flaggedByClient.get(result.client_id).push(result.instrument_id);
  }
  const pairs = new Map();
  for (const ids of flaggedByClient.values()) {
    const ordered = instruments.map((i) => i.id).filter((id) => ids.includes(id));
    for (let a = 0; a < ordered.length; a++) {
      for (let b = a + 1; b < ordered.length; b++) {
        const key = `${ordered[a]}|${ordered[b]}`;
        pairs.set(key, (pairs.get(key) ?? 0) + 1);
      }
    }
  }
  // Pairs below the minimum are left out entirely, not shown as "<5".
  const coOccurrence = [...pairs.entries()]
    .filter(([, n]) => n >= minGroup)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([key, clients]) => {
      const [a, b] = key.split('|');
      return { a: instrumentCode(a), b: instrumentCode(b), clients };
    });
  return { caseMix: rows, coOccurrence };
}

/**
 * On the flagged side of the published cut-off where the test has one, otherwise the red or dark
 * red zones. MoCA and RSES flag scores below their cut-off.
 */
const inClinicalRange = (m) => (m.cutoff !== undefined ? m.atOrAboveCutoff !== Boolean(m.cutoffBelow) : isFlagged(m.zone));

/** Basic Needs, RSES, and MoCA run the other way, with the red zone at the bottom of the scale. */
const higherIsBetter = (m) => RANK[m.bands[0].zone] > RANK[m.bands[m.bands.length - 1].zone];

function buildOutcomes({ results }, inPeriod, minGroup) {
  const measures = new Map();
  const paired = new Set();
  for (const list of byClientAndInstrument(results)) {
    const baseline = list.find((r) => r.phase === 'pre') ?? list[0];
    const latest = list[list.length - 1];
    if (latest.id === baseline.id || latest.phase !== 'post' || !inPeriod(latest.submitted_at)) continue;
    paired.add(latest.client_id);
    for (const before of baseline.scores.measures) {
      if (!before.primary || before.categorical || !before.bands) continue;
      const after = latest.scores.measures.find((m) => m.key === before.key);
      if (!after) continue;
      const key = `${latest.instrument_id}|${before.key}`;
      if (!measures.has(key)) measures.set(key, { instrumentId: latest.instrument_id, label: before.label, higher: higherIsBetter(before), pairs: [] });
      measures.get(key).pairs.push({ before, after });
    }
  }

  const rows = [];
  for (const instrument of instruments) {
    for (const entry of measures.values()) {
      if (entry.instrumentId !== instrument.id) continue;
      const n = entry.pairs.length;
      if (n < minGroup) {
        rows.push({ code: instrument.code, label: entry.label, pairs: null });
        continue;
      }
      const preMean = mean(entry.pairs.map((p) => p.before.value));
      const postMean = mean(entry.pairs.map((p) => p.after.value));
      const moved = entry.pairs.map((p) => (p.after.value - p.before.value) * (entry.higher ? 1 : -1));
      const pct = (count) => Math.round((count / n) * 100);
      const clinical = entry.pairs.filter((p) => inClinicalRange(p.before));
      rows.push({
        code: instrument.code,
        label: entry.label,
        pairs: n,
        preMean: round(preMean, 2),
        postMean: round(postMean, 2),
        change: round(postMean - preMean, 2),
        higherIsBetter: entry.higher,
        improvedPct: pct(moved.filter((m) => m > 0).length),
        unchangedPct: pct(moved.filter((m) => m === 0).length),
        worsenedPct: pct(moved.filter((m) => m < 0).length),
        clinicalAtPre: gate(clinical.length, minGroup),
        leftClinicalPct: clinical.length >= minGroup
          ? Math.round((clinical.filter((p) => !inClinicalRange(p.after)).length / clinical.length) * 100)
          : null,
      });
    }
  }
  return { pairedClients: gate(paired.size, minGroup), rows };
}

function buildSafety(db, { clients, results }, inPeriod, nowMs, minGroup) {
  const asq = results.filter((r) => r.instrument_id === 'asq' && inPeriod(r.submitted_at));
  const outcomes = ['negative', 'nonAcute', 'acute'];
  const safeAsq = protect(outcomes.map((o) => asq.filter((r) => r.scores.outcome === o).length), minGroup);

  const alerts = db.prepare(`SELECT a.level, a.created_at, a.acknowledged_at, c.therapist_id FROM alerts a
    JOIN clients c ON c.id = a.client_id WHERE c.deleted_at IS NULL`).all();
  const raised = alerts.filter((a) => inPeriod(a.created_at));
  const open = alerts.filter((a) => !a.acknowledged_at);
  const hoursToAcknowledge = raised.filter((a) => a.acknowledged_at)
    .map((a) => (Date.parse(a.acknowledged_at) - Date.parse(a.created_at)) / 3600000);
  const oldestOpen = open.length ? Math.min(...open.map((a) => Date.parse(a.created_at))) : null;

  const firstResult = new Map();
  const hasPost = new Set();
  for (const r of results) {
    if (!firstResult.has(r.client_id)) firstResult.set(r.client_id, r.submitted_at);
    if (r.phase === 'post') hasPost.add(r.client_id);
  }
  const followUpCutoff = new Date(nowMs - NO_POST_AFTER_DAYS * DAY_MS).toISOString();
  const noPost = [...firstResult.entries()].filter(([id, first]) => !hasPost.has(id) && first <= followUpCutoff).length;
  const tested = new Set(results.map((r) => r.client_id));
  const openFlags = db.prepare(`SELECT COUNT(*) n FROM demographic_flags f JOIN clients c ON c.id = f.client_id
    WHERE c.deleted_at IS NULL AND f.resolved_at IS NULL`).get().n;

  return {
    asqScreens: gate(asq.length, minGroup),
    asqNegative: safeAsq[0],
    asqNonAcute: safeAsq[1],
    asqAcute: safeAsq[2],
    alertsRaised: gate(raised.length, minGroup),
    alertsOpen: gate(open.length, minGroup),
    criticalOpen: gate(open.filter((a) => a.level === 'critical').length, minGroup),
    medianHoursToAcknowledge: hoursToAcknowledge.length >= minGroup ? round(median(hoursToAcknowledge)) : null,
    oldestOpenDays: oldestOpen === null ? null : Math.floor((nowMs - oldestOpen) / DAY_MS),
    unassignedCases: clients.filter((c) => c.therapist_id === null).length,
    unassignedOpenAlerts: gate(open.filter((a) => a.therapist_id === null).length, minGroup),
    noPostAfter30Days: gate(noPost, minGroup),
    noVerbalAssessment: gate(clients.filter((c) => tested.has(c.id) && !c.has_assessment).length, minGroup),
    openDetailMismatches: gate(openFlags, minGroup),
  };
}

export function buildOverview(db, { period, minGroup, nowMs = Date.now() }) {
  const chosen = Object.hasOwn(PERIODS, period) ? period : DEFAULT_PERIOD;
  const days = PERIODS[chosen];
  const since = days === null ? '' : new Date(nowMs - days * DAY_MS).toISOString();
  const inPeriod = (iso) => iso >= since;
  const data = loadData(db);
  const exportable = new Set(data.results.filter((r) => !NOT_EXPORTED.has(r.instrument_id)).map((r) => r.client_id)).size;
  return {
    period: chosen,
    minGroup,
    generatedAt: new Date(nowMs).toISOString(),
    rowExportAvailable: exportable >= minGroup,
    activity: buildActivity(db, data, inPeriod, nowMs, minGroup),
    ...buildCaseMix(data, inPeriod, minGroup),
    outcomes: buildOutcomes(data, inPeriod, minGroup),
    safety: buildSafety(db, data, inPeriod, nowMs, minGroup),
  };
}

// --- CSV ------------------------------------------------------------------------------------
/** Text starting with these characters would run as a formula in Excel. */
function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const text = /^[=+\-@\t\r]/.test(String(value)) ? `'${value}` : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** The byte order mark makes Excel read Georgian and other non-Latin text correctly. */
export const toCsv = (rows) => `﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;

/** Every figure on the page as a flat table. Hidden small groups stay hidden. */
export function buildSummaryRows(overview) {
  const show = (value) => (value === null ? `Fewer than ${overview.minGroup}` : value);
  const rows = [['section', 'metric', 'group', 'value']];
  const add = (section, metric, group, value) => rows.push([section, metric, group, show(value)]);
  const { activity, safety, outcomes } = overview;
  for (const key of ['totalClients', 'newClients', 'activeClients', 'testsCompleted', 'reportsGenerated']) add('Activity', key, '', activity[key]);
  for (const m of activity.monthly) {
    add('Activity by month', 'newClients', m.month, m.newClients);
    add('Activity by month', 'tests', m.month, m.tests);
  }
  for (const row of activity.caseload) {
    add('Caseload', 'clients', row.label, row.clients);
    add('Caseload', 'activeClients', row.label, row.activeClients);
  }
  for (const row of activity.byInstrument) add('Tests completed', 'tests', row.label, row.count);
  for (const row of activity.bySex) add('Active clients', 'sex', row.label, row.count);
  for (const row of activity.byAge) add('Active clients', 'age', row.label, row.count);
  for (const row of overview.caseMix) {
    add('Case mix', 'clients', row.code, row.clients);
    for (const zone of ZONES) add('Case mix', zone, row.code, row.zones[zone]);
  }
  for (const pair of overview.coOccurrence) add('Flagged together', 'clients', `${pair.a} + ${pair.b}`, pair.clients);
  add('Outcomes', 'clientsWithPreAndPost', '', outcomes.pairedClients);
  for (const row of outcomes.rows) {
    const group = `${row.code}: ${row.label}`;
    add('Outcomes', 'pairs', group, row.pairs);
    if (row.pairs === null) continue;
    for (const key of ['preMean', 'postMean', 'change', 'improvedPct', 'unchangedPct', 'worsenedPct', 'clinicalAtPre', 'leftClinicalPct']) add('Outcomes', key, group, row[key]);
  }
  for (const [key, value] of Object.entries(safety)) add('Safety and quality', key, '', value);
  return rows;
}

function clientSalt(db) {
  let salt = getSetting(db, 'analytics_salt');
  if (!salt) {
    salt = randomBytes(32).toString('hex');
    setSetting(db, 'analytics_salt', salt);
  }
  return salt;
}

/**
 * One row per score, for analysis in other tools. Reference numbers cannot be turned back into a
 * client without the database. Suicide screens and clinical interviews are left out, and the month replaces the date.
 * Returns null when too few clients would be included for the rows to be safe to share.
 */
export function buildResultRows(db, { minGroup }) {
  const { clients, results } = loadData(db);
  const included = results.filter((r) => !NOT_EXPORTED.has(r.instrument_id));
  const includedIds = new Set(included.map((r) => r.client_id));
  if (includedIds.size < minGroup) return null;

  const salt = clientSalt(db);
  const reference = (id) => `C${createHmac('sha256', salt).update(String(id)).digest('hex').slice(0, 12)}`;
  const byId = new Map(clients.map((c) => [c.id, c]));
  const groupOf = (c) => `${ageBand(c.age)}|${c.sex}`;
  const groupSizes = new Map();
  for (const id of includedIds) {
    const group = groupOf(byId.get(id));
    groupSizes.set(group, (groupSizes.get(group) ?? 0) + 1);
  }

  const rows = [['client_ref', 'age_band', 'sex', 'test', 'administration', 'phase', 'month', 'measure', 'score', 'zone', 'classification', 'form_language']];
  const seen = new Map();
  for (const result of included) {
    const client = byId.get(result.client_id);
    // A rare age and sex combination could point to one person, so both are blanked for that group.
    const safeGroup = groupSizes.get(groupOf(client)) >= minGroup;
    const key = `${result.client_id}|${result.instrument_id}`;
    const administration = (seen.get(key) ?? 0) + 1;
    seen.set(key, administration);
    for (const measure of result.scores.measures) {
      rows.push([
        reference(result.client_id),
        safeGroup ? ageBand(client.age) : '',
        safeGroup ? client.sex : '',
        instrumentCode(result.instrument_id),
        administration,
        result.phase,
        result.submitted_at.slice(0, 7),
        measure.label,
        measure.categorical ? null : measure.value,
        measure.zone,
        measure.band ?? (measure.categorical ? measure.display : null),
        result.language ?? 'en',
      ]);
    }
  }
  return rows;
}
