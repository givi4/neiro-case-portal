import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const scoringConfig = JSON.parse(readFileSync(path.join(ROOT, 'config/scoring.json'), 'utf8'));
export const content = JSON.parse(readFileSync(path.join(ROOT, 'content/instruments.json'), 'utf8'));

/** Adds the Georgian form text to the definitions. Scoring never reads it, so both languages score alike. */
function mergeGeorgian(georgian) {
  for (const [name, options] of Object.entries(content.optionSets)) {
    options.forEach((option, i) => {
      option.labelKa = georgian.optionSets[name]?.[i] ?? option.label;
    });
  }
  for (const instrument of content.instruments) {
    const ka = georgian.instruments[instrument.id];
    instrument.nameKa = ka.name;
    instrument.instructionsKa = ka.instructions;
    instrument.ageNoteKa = ka.ageNote ?? null;
    instrument.sections.forEach((section, i) => {
      section.titleKa = ka.sections[i] ?? null;
      for (const item of section.items) item.textKa = ka.items[item.id];
    });
  }
}

mergeGeorgian(JSON.parse(readFileSync(path.join(ROOT, 'content/instruments.ka.json'), 'utf8')));

/** Interview forms hold both languages in one file, and most questions have their own answer options. */
function addInterviews(interviews) {
  Object.assign(content.optionSets, interviews.optionSets);
  for (const instrument of interviews.instruments) {
    for (const item of instrument.sections.flatMap((section) => section.items)) {
      if (!item.options) continue;
      item.optionSet = `${instrument.id}:${item.id}`;
      content.optionSets[item.optionSet] = item.options;
      delete item.options;
    }
    content.instruments.push(instrument);
  }
}

addInterviews(JSON.parse(readFileSync(path.join(ROOT, 'content/interviews.json'), 'utf8')));

/** How the Assessments list is grouped, tagged, and searched. Scoring never reads it. */
export const library = JSON.parse(readFileSync(path.join(ROOT, 'content/library.json'), 'utf8'));

export const instruments = content.instruments;
export const instrumentIds = instruments.map((i) => i.id);
const byId = new Map(instruments.map((i) => [i.id, i]));

export const getInstrument = (id) => byId.get(id);

const MAX_TEXT = 5000;
const MAX_NOTE = 1000;

/** The short note beside an answer is stored under its own key. */
export const noteKey = (itemId) => `${itemId}.note`;

const ZONE_RANK = { neutral: 0, green: 1, yellow: 2, red: 3, severe: 4 };

/** Rounding guards the >=/> cut-off comparisons against binary floating point noise in means. */
const clean = (n) => Math.round(n * 10000) / 10000;

function allItems(instrument) {
  return instrument.sections.flatMap((section) =>
    section.items.map((item) => ({ ...item, optionSet: item.optionSet ?? section.optionSet })),
  );
}

export function itemApplies(item, answers, intake) {
  const rule = item.appliesWhen;
  if (!rule) return true;
  if (rule.sexNot) return intake?.sex !== rule.sexNot;
  if (rule.anyOf) return rule.anyOf.some((id) => answers[id] === rule.equals);
  return true;
}

/**
 * Validates submitted answers against the instrument definition.
 * Returns only the answers that apply, so conditional items that do not apply are never scored.
 */
export function validateAnswers(instrumentId, rawAnswers, intake) {
  const instrument = byId.get(instrumentId);
  if (!instrument) return { ok: false, errors: [`Unknown instrument: ${instrumentId}`] };
  const raw = rawAnswers && typeof rawAnswers === 'object' ? rawAnswers : {};
  const answers = {};
  const missing = [];
  const invalid = [];

  for (const item of allItems(instrument)) {
    if (!itemApplies(item, answers, intake)) continue;
    if (item.note) {
      const note = raw[noteKey(item.id)] ?? '';
      if (typeof note !== 'string' || note.length > MAX_NOTE) invalid.push(item.id);
      else if (note.trim()) answers[noteKey(item.id)] = note.trim();
    }
    const value = raw[item.id];
    const blank = value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
    if (blank) {
      if (!item.optional) missing.push(item.id);
      continue;
    }
    if (item.type === 'text') {
      if (typeof value !== 'string' || value.length > MAX_TEXT) invalid.push(item.id);
      else answers[item.id] = value.trim();
    } else if (item.type === 'multi') {
      const options = content.optionSets[item.optionSet];
      const known = Array.isArray(value) && value.every((v) => options.some((o) => o.value === v));
      if (known) answers[item.id] = options.map((o) => o.value).filter((v) => value.includes(v));
      else invalid.push(item.id);
    } else if (item.type === 'number') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < item.min || n > item.max) invalid.push(item.id);
      else answers[item.id] = n;
    } else {
      const options = content.optionSets[item.optionSet];
      if (options.some((o) => o.value === value)) answers[item.id] = value;
      else invalid.push(item.id);
    }
  }

  if (missing.length || invalid.length) {
    const errors = [];
    if (missing.length) errors.push(`Unanswered items: ${missing.join(', ')}`);
    if (invalid.length) errors.push(`Invalid answers for items: ${invalid.join(', ')}`);
    return { ok: false, errors, missing, invalid };
  }
  return { ok: true, answers };
}

function bandFor(bands, value) {
  let match = bands[0];
  for (const band of bands) {
    if (band.exclusive ? value > band.from : value >= band.from) match = band;
  }
  return match;
}

function aq10Score(items, answers, keys) {
  return items.reduce((total, id) => {
    const answer = answers[id];
    if (keys.agreeItems.includes(id)) return total + (keys.agreeValues.includes(answer) ? 1 : 0);
    if (keys.disagreeItems.includes(id)) return total + (keys.disagreeValues.includes(answer) ? 1 : 0);
    return total;
  }, 0);
}

/** The answer chosen for one question, with the zone the configuration gives it. */
function choiceMeasure(def, answers) {
  const outcome = def.outcomes[answers[def.items[0]]];
  return {
    key: def.key, label: def.label, value: null, display: outcome.label, categorical: true,
    primary: Boolean(def.primary), zone: outcome.zone, band: outcome.label,
  };
}

/** How many boxes are ticked in one checklist. */
function countMeasure(def, answers, sizes) {
  const value = def.items.reduce((total, id) => total + (answers[id]?.length ?? 0), 0);
  const max = def.items.reduce((total, id) => total + sizes.get(id), 0);
  return { key: def.key, label: def.label, value, display: `${value} of ${max}`, min: 0, max, primary: false, zone: 'neutral', band: null };
}

function computeMeasure(def, answers, cfg) {
  const values = def.items.map((id) => answers[id] ?? 0);
  let value;
  if (def.method === 'mean') value = clean(values.reduce((a, b) => a + b, 0) / values.length);
  else if (def.method === 'aq10') value = aq10Score(def.items, answers, cfg.keys);
  else value = values.reduce((a, b) => a + b, 0) * (def.multiplier ?? 1);
  if (def.cap !== undefined) value = Math.min(value, def.cap);

  const bands = def.bandSet ? cfg.bandSets[def.bandSet] : def.bands;
  const measure = {
    key: def.key,
    label: def.label,
    value,
    display: def.decimals ? value.toFixed(def.decimals) : String(value),
    min: def.min ?? null,
    max: def.max ?? null,
    primary: Boolean(def.primary),
    unit: def.unit ?? null,
    zone: 'neutral',
    band: null,
  };
  if (def.cutoff !== undefined) {
    measure.cutoff = def.cutoff;
    measure.atOrAboveCutoff = def.cutoffExclusive ? value > def.cutoff : value >= def.cutoff;
    // On these scales a low score is the concern, so the flagged side is below the cut-off.
    if (def.cutoffBelow) measure.cutoffBelow = true;
  }
  if (bands) {
    const band = bandFor(bands, value);
    measure.zone = band.zone;
    measure.band = band.label;
    measure.bands = bands.map((b) => ({ from: b.from, zone: b.zone, label: b.label }));
  }
  return measure;
}

function worstZone(measures) {
  return measures.reduce((worst, m) => (ZONE_RANK[m.zone] > ZONE_RANK[worst] ? m.zone : worst), 'neutral');
}

function moodSummary(measures, cfg) {
  const q = cfg.moodQuadrant;
  const mania = measures.find((m) => m.key === q.maniaMeasure).atOrAboveCutoff;
  const depression = measures.find((m) => m.key === q.depressionMeasure).atOrAboveCutoff;
  if (mania && depression) return q.both;
  if (mania) return q.maniaOnly;
  if (depression) return q.depressionOnly;
  return q.neither;
}

/** A rule fires on a value at or above a level, on an exact choice, or on one ticked box. */
function alertApplies(rule, answer) {
  if (answer === undefined) return false;
  if (rule.equals !== undefined) return answer === rule.equals;
  if (rule.includes !== undefined) return answer.includes(rule.includes);
  return answer >= rule.atLeast;
}

function scoreMeasures(instrumentId, cfg, answers) {
  const sizes = new Map(allItems(byId.get(instrumentId)).map((item) => [item.id, content.optionSets[item.optionSet]?.length ?? 0]));
  const measures = cfg.measures
    // A score that rests on an unanswered optional question is left out, not reported as zero.
    .filter((def) => !def.optional || def.items.some((id) => answers[id] !== undefined))
    .map((def) => {
      if (def.method === 'choice') return choiceMeasure(def, answers);
      if (def.method === 'count') return countMeasure(def, answers, sizes);
      return computeMeasure(def, answers, cfg);
    });
  const primary = measures.filter((m) => m.primary);
  const zone = worstZone(primary);
  const result = {
    overall: { zone, label: primary.length === 1 ? primary[0].band : null },
    measures,
    summary: cfg.summary === 'moodQuadrant' ? moodSummary(measures, cfg) : null,
    alerts: [],
  };
  for (const rule of cfg.itemAlerts ?? []) {
    if (alertApplies(rule, answers[rule.item])) result.alerts.push({ level: rule.level, message: rule.message });
  }
  if (zone === 'neutral') result.overall.label = 'Descriptive scores, no cut-off';
  if (!result.overall.label) {
    const flagged = primary.filter((m) => ZONE_RANK[m.zone] === ZONE_RANK[zone]);
    result.overall.label = flagged.map((m) => `${m.label.split(' (')[0]}: ${m.band}`).join('; ');
  }
  return result;
}

function scoreAsq(cfg, answers) {
  const anyCoreYes = cfg.coreItems.some((id) => answers[id] === cfg.yesValue);
  const outcomeKey = !anyCoreYes ? 'negative' : answers[cfg.acuteItem] === cfg.yesValue ? 'acute' : 'nonAcute';
  const outcome = cfg.outcomes[outcomeKey];
  const alert = cfg.alerts[outcomeKey];
  return {
    overall: { zone: outcome.zone, label: outcome.label },
    outcome: outcomeKey,
    measures: [
      {
        key: 'screen', label: 'asQ screening result', value: null, display: outcome.label, categorical: true,
        primary: true, zone: outcome.zone, band: outcome.label,
      },
    ],
    summary: outcome.note,
    alerts: alert ? [{ level: alert.level, message: alert.message }] : [],
  };
}

function scoreItq(cfg, answers) {
  const endorsed = (id) => (answers[id] ?? 0) >= cfg.threshold;
  const evaluate = (group) => {
    const clusters = Object.entries(group.clusters).map(([name, items]) => ({
      name,
      met: items.some(endorsed),
      score: items.reduce((sum, id) => sum + (answers[id] ?? 0), 0),
    }));
    const functional = group.functional.some(endorsed);
    return { clusters, functional, met: clusters.every((c) => c.met) && functional };
  };
  const ptsd = evaluate(cfg.ptsd);
  const dso = evaluate(cfg.dso);
  // CPTSD subsumes PTSD, so the two diagnoses are mutually exclusive.
  const outcomeKey = ptsd.met && dso.met ? 'cptsd' : ptsd.met ? 'ptsd' : 'none';
  const outcome = cfg.outcomes[outcomeKey];
  const clusterMeasures = [...ptsd.clusters, ...dso.clusters].map((c) => ({
    key: c.name, label: c.name, value: c.score, display: `${c.score} of 8 (${c.met ? 'criterion met' : 'not met'})`,
    min: 0, max: 8, primary: false, zone: 'neutral', band: null,
  }));
  const fnLine = (key, label, met) => ({
    key, label, value: met ? 1 : 0, display: met ? 'Present' : 'Not present', categorical: true, primary: false, zone: 'neutral', band: null,
  });
  return {
    overall: { zone: outcome.zone, label: outcome.label },
    outcome: outcomeKey,
    measures: [
      { key: 'diagnosis', label: 'ICD-11 classification', value: null, display: outcome.label, categorical: true, primary: true, zone: outcome.zone, band: outcome.label },
      ...clusterMeasures,
      fnLine('ptsdFunctional', 'PTSD functional impairment', ptsd.functional),
      fnLine('dsoFunctional', 'DSO functional impairment', dso.functional),
    ],
    summary: outcomeKey === 'none' && dso.met ? 'DSO criteria are met, but PTSD criteria are not, so CPTSD criteria are not met.' : null,
    alerts: [],
  };
}

/** Scores already-validated answers and returns zones, measures, and any alerts. */
export function scoreInstrument(instrumentId, answers) {
  const cfg = scoringConfig.instruments[instrumentId];
  if (!cfg) throw new Error(`No scoring configuration for ${instrumentId}`);
  if (cfg.algorithm === 'asq') return scoreAsq(cfg, answers);
  if (cfg.algorithm === 'itq') return scoreItq(cfg, answers);
  return scoreMeasures(instrumentId, cfg, answers);
}
