import test from 'node:test';
import assert from 'node:assert/strict';
import { librarySections, searchInstruments, tagsOf } from '../public/library.js';
import { content, instruments, itemApplies, library, noteKey, scoreInstrument, scoringConfig, validateAnswers } from '../src/scoring.js';
import { qeegRules } from '../src/qeeg.js';
import { georgianLabels } from '../src/report.js';

const instrument = (id) => instruments.find((i) => i.id === id);
const itemsOf = (id) => instrument(id).sections.flatMap((s) => s.items.map((it) => ({ ...it, optionSet: it.optionSet ?? s.optionSet })));

/** Answers with every item at its lowest value, then spread `target` points across the given items. */
function answersFor(id, target = 0, items = null, perItemMax = null) {
  const answers = {};
  for (const it of itemsOf(id)) {
    if (it.optional) continue;
    answers[it.id] = it.type === 'number' ? it.min : content.optionSets[it.optionSet][0].value;
  }
  let left = target;
  for (const itemId of items ?? itemsOf(id).filter((i) => !i.optional).map((i) => i.id)) {
    const it = itemsOf(id).find((x) => x.id === itemId);
    const max = perItemMax ?? (it.type === 'number' ? it.max : Math.max(...content.optionSets[it.optionSet].map((o) => o.value)));
    const add = Math.min(left, max - answers[itemId]);
    answers[itemId] += add;
    left -= add;
  }
  assert.equal(left, 0, `could not place ${target} points on ${id}`);
  return answers;
}

const measure = (result, key) => result.measures.find((m) => m.key === key);

function checkBoundaries(id, key, items, cases) {
  for (const [value, zone, atOrAbove] of cases) {
    const result = scoreInstrument(id, answersFor(id, value, items));
    const m = measure(result, key);
    assert.equal(m.value, value, `${id}/${key} value`);
    assert.equal(m.zone, zone, `${id}/${key} at ${value}`);
    if (atOrAbove !== undefined) assert.equal(m.atOrAboveCutoff, atOrAbove, `${id}/${key} cut-off flag at ${value}`);
  }
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

test('all 21 instruments have content and a scoring configuration', () => {
  assert.equal(instruments.length, 21);
  assert.equal(new Set(instruments.map((i) => i.id)).size, 21, 'no test is listed twice');
  assert.equal(new Set(instruments.map((i) => i.code)).size, 21, 'no code is listed twice');
  for (const i of instruments) assert.ok(scoringConfig.instruments[i.id], i.id);
  const counts = { 'pmq9-phq9': 18, gad7: 7, asq: 5, phq15: 15, asrs: 18, 'msi-bpd': 10, 'oci-r': 18, ed15: 15, itq: 18, ris: 10, aq10: 10, bns: 15,
    dass21: 21, olbi: 16, rses: 10, sas2: 15, sms28: 28, nsi: 22, moca: 33, 'interview-general': 66, 'interview-sport': 160 };
  for (const [id, n] of Object.entries(counts)) assert.equal(itemsOf(id).length, n, id);
  for (const i of instruments) {
    const items = itemsOf(i.id);
    assert.equal(new Set(items.map((x) => x.id)).size, items.length, `${i.id} item ids are unique`);
    for (const item of items) {
      assert.ok(item.text?.trim(), `${i.id} item ${item.id} text`);
      if (!['number', 'text'].includes(item.type)) assert.ok(content.optionSets[item.optionSet], `${i.id} item ${item.id} options`);
    }
  }
});

test('every question, instruction, title, and response label has Georgian text', () => {
  const georgian = /[Ⴀ-ჿ]/;
  for (const i of instruments) {
    assert.match(i.nameKa, georgian, `${i.id} name`);
    assert.match(i.instructionsKa, georgian, `${i.id} instructions`);
    for (const section of i.sections) {
      if (section.title) assert.match(section.titleKa ?? '', /\S/, `${i.id} section "${section.title}"`);
      if (section.intro) assert.match(section.introKa ?? '', georgian, `${i.id} intro of "${section.title}"`);
      for (const item of section.items) {
        assert.match(item.textKa ?? '', georgian, `${i.id} item ${item.id}`);
        if (item.hint) assert.match(item.hintKa ?? '', georgian, `${i.id} hint of ${item.id}`);
      }
    }
    if (i.ageNote) assert.match(i.ageNoteKa ?? '', georgian, `${i.id} age note`);
  }
  // Product and test names stay as printed on the Georgian forms.
  const names = ['QEEG', 'ABQ', 'RESTQ-Sport', 'SMS-II'];
  for (const [name, options] of Object.entries(content.optionSets)) {
    for (const option of options) {
      if (['rate10', 'scale11'].includes(name) || names.includes(option.label)) assert.equal(option.labelKa, option.label, 'numbers and names need no translation');
      else assert.match(option.labelKa, georgian, `${name}: ${option.label}`);
    }
  }
});

test('every score label has Georgian text for the report', () => {
  const found = new Set();
  const collect = (node) => {
    if (Array.isArray(node)) node.forEach(collect);
    else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (['label', 'note', 'unit'].includes(key) && typeof value === 'string') found.add(value);
        else collect(value);
      }
    }
  };
  collect(scoringConfig.instruments);
  const quadrant = scoringConfig.instruments['pmq9-phq9'].moodQuadrant;
  for (const key of ['neither', 'depressionOnly', 'maniaOnly', 'both']) found.add(quadrant[key]);
  const itq = scoringConfig.instruments.itq;
  for (const group of [itq.ptsd, itq.dso]) for (const name of Object.keys(group.clusters)) found.add(name);
  // Labels written in the scoring code rather than the configuration.
  for (const text of ['Descriptive scores, no cut-off', 'asQ screening result', 'ICD-11 classification', 'PTSD functional impairment', 'DSO functional impairment', 'Present', 'Not present', 'criterion met', 'not met',
    'DSO criteria are met, but PTSD criteria are not, so CPTSD criteria are not met.']) found.add(text);

  assert.ok(found.size > 60);
  const missing = [...found].filter((text) => !georgianLabels[text]);
  assert.deepEqual(missing, []);
});

test('the Georgian QEEG rule base covers every band and region, in the same order and number', () => {
  const { ka } = qeegRules;
  assert.equal(ka.requiredPhrase, 'შესაძლოა ასოცირდებოდეს / ვლინდებოდეს');
  for (const region of qeegRules.regions) assert.ok(ka.regions[region], region);
  for (const band of qeegRules.bands) {
    const text = ka.bands[band.key];
    assert.ok(text.name && text.short && text.function && text.hyperLabel && text.deficitLabel, band.key);
    assert.equal(text.hyper.length, band.hyper.length, `${band.key} hyper`);
    assert.equal(text.deficit.length, band.deficit.length, `${band.key} deficit`);
  }
});

test('Georgian and English forms offer the same scored options', () => {
  // The two GAD-7 and PMQ-9 sets differ only in wording, so a result means the same in either language.
  assert.deepEqual(content.optionSets.freq4.map((o) => o.value), content.optionSets.freq4Gad.map((o) => o.value));
  assert.equal(itemsOf('gad7')[0].optionSet, 'freq4Gad');
  const allTwos = Object.fromEntries(itemsOf('gad7').map((i) => [i.id, 2]));
  assert.equal(measure(scoreInstrument('gad7', validateAnswers('gad7', allTwos, {}).answers), 'total').value, 14);
});

test('every scoring key refers to items that exist', () => {
  for (const [id, cfg] of Object.entries(scoringConfig.instruments)) {
    const known = new Set(itemsOf(id).map((i) => i.id));
    for (const m of cfg.measures ?? []) for (const item of m.items) assert.ok(known.has(item), `${id}/${m.key} item ${item}`);
    for (const rule of cfg.itemAlerts ?? []) assert.ok(known.has(rule.item), `${id} alert on ${rule.item}`);
  }
});

test('PMQ-9 boundaries', () => {
  checkBoundaries('pmq9-phq9', 'pmq9', range(1, 9), [[9, 'green', false], [10, 'red', true], [11, 'red', true], [27, 'red', true]]);
});

test('PHQ-9 boundaries, using the form color bar', () => {
  checkBoundaries('pmq9-phq9', 'phq9', range(10, 18), [
    [4, 'green', false], [5, 'yellow', false], [9, 'yellow', false], [10, 'red', true], [11, 'red', true], [19, 'red', true], [20, 'severe', true], [27, 'severe', true],
  ]);
});

test('mood quadrant covers the four states in the key', () => {
  const build = (pmq, phq) => {
    const a = answersFor('pmq9-phq9');
    Object.assign(a, Object.fromEntries(Object.entries(answersFor('pmq9-phq9', pmq, range(1, 9))).filter(([k]) => Number(k) <= 9)));
    Object.assign(a, Object.fromEntries(Object.entries(answersFor('pmq9-phq9', phq, range(10, 18))).filter(([k]) => Number(k) >= 10)));
    return scoreInstrument('pmq9-phq9', a).summary;
  };
  assert.match(build(9, 9), /^Subthreshold depression and mania/);
  assert.match(build(9, 10), /^High depression \/ subthreshold mania/);
  assert.match(build(10, 9), /^Subthreshold depression \/ high mania/);
  assert.match(build(10, 10), /mixed/);
});

test('PHQ-9 self-harm item raises an alert', () => {
  const a = answersFor('pmq9-phq9');
  assert.equal(scoreInstrument('pmq9-phq9', a).alerts.length, 0);
  a[18] = 1;
  assert.equal(scoreInstrument('pmq9-phq9', a).alerts[0].level, 'high');
});

test('GAD-7 boundaries', () => {
  checkBoundaries('gad7', 'total', null, [
    [4, 'green', false], [5, 'yellow', false], [9, 'yellow', false], [10, 'red', true], [11, 'red', true], [14, 'red', true], [15, 'severe', true], [21, 'severe', true],
  ]);
});

test('asQ algorithm', () => {
  const answers = (core, acute) => {
    const a = { 1: 0, 2: 0, 3: 0, 4: 0 };
    core.forEach((id) => { a[id] = 1; });
    if (acute !== undefined) a[5] = acute;
    return a;
  };
  const negative = scoreInstrument('asq', answers([]));
  assert.equal(negative.outcome, 'negative');
  assert.equal(negative.overall.zone, 'green');
  assert.equal(negative.alerts.length, 0);

  const nonAcute = scoreInstrument('asq', answers([4], 0));
  assert.equal(nonAcute.outcome, 'nonAcute');
  assert.equal(nonAcute.overall.zone, 'yellow');
  assert.equal(nonAcute.alerts[0].level, 'high');

  const acute = scoreInstrument('asq', answers([1], 1));
  assert.equal(acute.outcome, 'acute');
  assert.equal(acute.overall.zone, 'severe');
  assert.equal(acute.alerts[0].level, 'critical');
});

test('asQ acute question is required only after a Yes, and is dropped otherwise', () => {
  const allNo = { 1: 0, 2: 0, 3: 0, 4: 0 };
  assert.equal(validateAnswers('asq', allNo, {}).ok, true);
  const stray = validateAnswers('asq', { ...allNo, 5: 1 }, {});
  assert.equal(stray.ok, true);
  assert.equal(stray.answers[5], undefined);
  assert.equal(scoreInstrument('asq', stray.answers).outcome, 'negative');
  const missing = validateAnswers('asq', { ...allNo, 2: 1 }, {});
  assert.deepEqual(missing.missing, [5]);
});

test('PHQ-15 boundaries and the sex-conditional item', () => {
  checkBoundaries('phq15', 'total', null, [
    [4, 'green', false], [5, 'yellow', false], [9, 'yellow', false], [10, 'red', true], [11, 'red', true], [14, 'red', true], [15, 'severe', true], [30, 'severe', true],
  ]);
  const item4 = itemsOf('phq15').find((i) => i.id === 4);
  assert.equal(itemApplies(item4, {}, { sex: 'Male' }), false);
  assert.equal(itemApplies(item4, {}, { sex: 'Female' }), true);
  assert.equal(itemApplies(item4, {}, { sex: 'Other' }), true);

  const a = answersFor('phq15');
  delete a[4];
  assert.equal(validateAnswers('phq15', a, { sex: 'Male' }).ok, true);
  assert.deepEqual(validateAnswers('phq15', a, { sex: 'Female' }).missing, [4]);
  a[4] = 2;
  const male = validateAnswers('phq15', a, { sex: 'Male' });
  assert.equal(measure(scoreInstrument('phq15', male.answers), 'total').value, 0);
});

test('ASRS Part A, Part B, and total boundaries', () => {
  checkBoundaries('asrs', 'partA', range(1, 6), [[9, 'green', false], [10, 'yellow', false], [13, 'yellow', false], [14, 'red', true], [15, 'red', true], [17, 'red', true], [18, 'severe', true], [24, 'severe', true]]);
  checkBoundaries('asrs', 'partB', range(7, 18), [[19, 'green', false], [20, 'yellow', false], [26, 'yellow', false], [27, 'red', true], [32, 'red', true], [33, 'severe', true]]);
  checkBoundaries('asrs', 'total', null, [[39, 'green', false], [40, 'red', true], [41, 'red', true]]);
  // The overall zone follows Part A only, even when Part B is high.
  const partBOnly = scoreInstrument('asrs', answersFor('asrs', 40, range(7, 18)));
  assert.equal(partBOnly.overall.zone, 'green');
});

test('MSI-BPD boundaries', () => {
  checkBoundaries('msi-bpd', 'total', null, [[4, 'green', false], [5, 'yellow', false], [6, 'yellow', false], [7, 'red', true], [8, 'red', true], [10, 'red', true]]);
});

test('OCI-R uses the 15-item OCD subscale and reports hoarding separately', () => {
  const ocd = [2, 3, 4, 5, 6, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18];
  checkBoundaries('oci-r', 'ocd', ocd, [
    [11, 'green', false], [12, 'yellow', true], [13, 'yellow', true], [21, 'yellow', true], [22, 'red', true], [36, 'red', true], [37, 'severe', true], [52, 'severe', true], [60, 'severe', true],
  ]);
  const hoardingOnly = scoreInstrument('oci-r', answersFor('oci-r', 12, [1, 7, 13]));
  assert.equal(measure(hoardingOnly, 'hoarding').value, 12);
  assert.equal(measure(hoardingOnly, 'hoarding').zone, 'neutral');
  assert.equal(measure(hoardingOnly, 'ocd').value, 0);
  assert.equal(hoardingOnly.overall.zone, 'green');
});

test('ED-15 mean scoring at the 2.1 cut-off', () => {
  const att = range(1, 10);
  const r = (sum) => scoreInstrument('ed15', answersFor('ed15', sum, att));
  assert.equal(measure(r(20), 'attitudinal').value, 2);
  assert.equal(measure(r(20), 'attitudinal').zone, 'green');
  assert.equal(measure(r(21), 'attitudinal').value, 2.1);
  assert.equal(measure(r(21), 'attitudinal').zone, 'red');
  assert.equal(measure(r(21), 'attitudinal').atOrAboveCutoff, true);
  assert.equal(measure(r(22), 'attitudinal').zone, 'red');

  // Eating concern uses a strict > comparison in the key. The weight and shape subscale uses >=.
  const eatingValue = scoreInstrument('ed15', answersFor('ed15', 9, [1, 3, 7, 8]));
  assert.equal(measure(eatingValue, 'eating').value, 2.25);
  assert.equal(measure(eatingValue, 'eating').zone, 'red');
  const eatingLow = scoreInstrument('ed15', answersFor('ed15', 8, [1, 3, 7, 8]));
  assert.equal(measure(eatingLow, 'eating').zone, 'green');

  const behavior = answersFor('ed15');
  behavior[11] = 3;
  behavior[13] = 7;
  const b = scoreInstrument('ed15', behavior);
  assert.equal(measure(b, 'binge').value, 3);
  assert.equal(measure(b, 'laxative').value, 7);
  assert.equal(b.overall.zone, 'green');
});

test('ED-15 behavior items enforce their ranges', () => {
  const a = answersFor('ed15');
  a[13] = 8;
  assert.deepEqual(validateAnswers('ed15', a, {}).invalid, [13]);
  a[13] = 7;
  a[11] = 40;
  assert.equal(validateAnswers('ed15', a, {}).ok, true);
});

test('ITQ algorithm follows the key', () => {
  const zeros = answersFor('itq');
  const ptsdCriteria = { 1: 2, 3: 2, 5: 2, 7: 2 };
  const dsoCriteria = { 10: 2, 12: 2, 14: 2, 16: 2 };

  assert.equal(scoreInstrument('itq', zeros).outcome, 'none');
  assert.equal(scoreInstrument('itq', zeros).overall.zone, 'green');

  const ptsd = scoreInstrument('itq', { ...zeros, ...ptsdCriteria });
  assert.equal(ptsd.outcome, 'ptsd');
  assert.equal(ptsd.overall.zone, 'red');

  const cptsd = scoreInstrument('itq', { ...zeros, ...ptsdCriteria, ...dsoCriteria });
  assert.equal(cptsd.outcome, 'cptsd');

  // A score of 1 is below the threshold of 2 for each criterion.
  for (const item of Object.keys(ptsdCriteria)) {
    assert.equal(scoreInstrument('itq', { ...zeros, ...ptsdCriteria, [item]: 1 }).outcome, 'none', `PTSD item ${item}`);
  }
  for (const item of Object.keys(dsoCriteria)) {
    assert.equal(scoreInstrument('itq', { ...zeros, ...ptsdCriteria, ...dsoCriteria, [item]: 1 }).outcome, 'ptsd', `DSO item ${item}`);
  }

  const dsoOnly = scoreInstrument('itq', { ...zeros, ...dsoCriteria });
  assert.equal(dsoOnly.outcome, 'none');
  assert.match(dsoOnly.summary, /DSO criteria are met/);
});

test('RIS boundaries', () => {
  checkBoundaries('ris', 'total', null, [[12, 'green', false], [13, 'red', true], [14, 'red', true], [40, 'red', true]]);
});

test('AQ-10 keying and boundaries', () => {
  const agreeScored = [1, 7, 8, 10];
  const disagreeScored = [2, 3, 4, 5, 6, 9];
  const build = (score) => {
    const a = {};
    agreeScored.forEach((i) => { a[i] = 'DD'; });
    disagreeScored.forEach((i) => { a[i] = 'DA'; });
    [...agreeScored, ...disagreeScored].slice(0, score).forEach((i) => {
      a[i] = agreeScored.includes(i) ? 'SA' : 'SD';
    });
    return a;
  };
  for (const [value, zone, flag] of [[0, 'green', false], [5, 'green', false], [6, 'red', true], [7, 'red', true], [10, 'red', true]]) {
    const m = measure(scoreInstrument('aq10', build(value)), 'total');
    assert.equal(m.value, value);
    assert.equal(m.zone, zone);
    assert.equal(m.atOrAboveCutoff, flag);
  }
  // Each of the four response options scores according to the direction of its item.
  assert.equal(measure(scoreInstrument('aq10', { ...build(0), 1: 'DA' }), 'total').value, 1);
  assert.equal(measure(scoreInstrument('aq10', { ...build(0), 1: 'SD' }), 'total').value, 0);
  assert.equal(measure(scoreInstrument('aq10', { ...build(0), 2: 'DD' }), 'total').value, 1);
  assert.equal(measure(scoreInstrument('aq10', { ...build(0), 2: 'SA' }), 'total').value, 0);
});

test('Basic Needs domains use means, with low scores in red', () => {
  const uniform = (v) => Object.fromEntries(range(1, 15).map((i) => [i, v]));
  const zoneAt = (a) => measure(scoreInstrument('bns', { ...uniform(10), 1: a[0], 2: a[1], 3: a[2] }), 'survival');
  assert.equal(zoneAt([4, 4, 4]).zone, 'red');
  assert.equal(zoneAt([4, 5, 5]).value, 4.6667);
  assert.equal(zoneAt([4, 5, 5]).zone, 'red');
  assert.equal(zoneAt([5, 5, 5]).zone, 'yellow');
  assert.equal(zoneAt([7, 7, 8]).zone, 'yellow');
  assert.equal(zoneAt([8, 8, 8]).zone, 'green');
  assert.equal(zoneAt([10, 10, 10]).zone, 'green');
  const worst = scoreInstrument('bns', { ...uniform(10), 13: 1, 14: 1, 15: 1 });
  assert.equal(worst.overall.zone, 'red');
  assert.equal(measure(worst, 'fun').display, '1.00');
});

test('validation rejects values outside the option set', () => {
  const a = answersFor('gad7');
  a[1] = 9;
  assert.deepEqual(validateAnswers('gad7', a, {}).invalid, [1]);
  a[1] = '1';
  assert.deepEqual(validateAnswers('gad7', a, {}).invalid, [1]);
  delete a[1];
  assert.deepEqual(validateAnswers('gad7', a, {}).missing, [1]);
  assert.equal(validateAnswers('nope', {}, {}).ok, false);
});

// --- Tests from the 'Tests and scales in georgian' folder -------------------------------------
test('DASS-21 doubles each scale and follows its severity bands', () => {
  const scales = {
    depression: [[3, 5, 10, 13, 16, 17, 21], [[8, 'green'], [10, 'yellow'], [12, 'yellow'], [14, 'red'], [20, 'red'], [22, 'severe'], [26, 'severe'], [28, 'severe'], [42, 'severe']]],
    anxiety: [[2, 4, 7, 9, 15, 19, 20], [[6, 'green'], [8, 'yellow'], [10, 'red'], [14, 'red'], [16, 'severe'], [18, 'severe'], [20, 'severe'], [42, 'severe']]],
    stress: [[1, 6, 8, 11, 12, 14, 18], [[14, 'green'], [16, 'yellow'], [18, 'yellow'], [20, 'red'], [24, 'red'], [26, 'severe'], [32, 'severe'], [34, 'severe'], [42, 'severe']]],
  };
  const every = Object.values(scales).flatMap(([items]) => items).sort((a, b) => a - b);
  assert.deepEqual(every, range(1, 21), 'each item belongs to exactly one scale');
  for (const [key, [items, cases]] of Object.entries(scales)) {
    for (const [value, zone] of cases) {
      const result = scoreInstrument('dass21', answersFor('dass21', value / 2, items));
      assert.equal(measure(result, key).value, value);
      assert.equal(measure(result, key).zone, zone, `${key} at ${value}`);
    }
  }
  const band = (value, items, key) => measure(scoreInstrument('dass21', answersFor('dass21', value / 2, items)), key).band;
  assert.equal(band(26, scales.depression[0], 'depression'), 'Severe');
  assert.equal(band(28, scales.depression[0], 'depression'), 'Extremely severe');
  assert.equal(band(18, scales.anxiety[0], 'anxiety'), 'Severe');
  assert.equal(band(20, scales.anxiety[0], 'anxiety'), 'Extremely severe');
  assert.equal(band(32, scales.stress[0], 'stress'), 'Severe');
  assert.equal(band(34, scales.stress[0], 'stress'), 'Extremely severe');
});

/** Answers by position on the printed form, so reversed items are checked against their wording. */
const byLabel = (id, labels) => Object.fromEntries(itemsOf(id).map((item) => {
  const label = typeof labels === 'function' ? labels(item.id) : labels;
  return [item.id, content.optionSets[item.optionSet].find((o) => o.label === label).value];
}));

test('OLBI matches the worked example on the form, with reversed items', () => {
  const e = [2, 4, 5, 8, 10, 12, 14, 16];
  const d = [1, 3, 6, 7, 9, 11, 13, 15];
  const example = Object.fromEntries([...e.map((id, i) => [id, [3, 3, 2, 3, 3, 4, 2, 3][i]]), ...d.map((id, i) => [id, [2, 3, 3, 2, 2, 3, 2, 2][i]])]);
  const result = scoreInstrument('olbi', example);
  assert.equal(measure(result, 'exhaustion').value, 23);
  assert.equal(measure(result, 'disengagement').value, 19);
  assert.equal(measure(result, 'total').value, 42);

  // Agreeing with a reversed item lowers the score, and agreeing with the others raises it.
  const agree = byLabel('olbi', 'Strongly agree');
  for (const id of [1, 5, 7, 10, 13, 14, 15, 16]) assert.equal(agree[id], 1, `item ${id} is reversed`);
  for (const id of [2, 3, 4, 6, 8, 9, 11, 12]) assert.equal(agree[id], 4, `item ${id} is not reversed`);

  const spread = (items, total) => {
    const a = Object.fromEntries(range(1, 16).map((i) => [i, 1]));
    let left = total - items.length;
    for (const id of items) { const add = Math.min(left, 3); a[id] += add; left -= add; }
    return scoreInstrument('olbi', a);
  };
  for (const [value, zone, flag] of [[17, 'green', false], [18, 'yellow', true], [22, 'yellow', true], [23, 'red', true], [24, 'red', true], [25, 'severe', true]]) {
    const m = measure(spread(e, value), 'exhaustion');
    assert.deepEqual([m.value, m.zone, m.atOrAboveCutoff], [value, zone, flag]);
  }
  for (const [value, zone, flag] of [[16, 'green', false], [17, 'yellow', true], [20, 'yellow', true], [21, 'red', true], [22, 'severe', true]]) {
    const m = measure(spread(d, value), 'disengagement');
    assert.deepEqual([m.value, m.zone, m.atOrAboveCutoff], [value, zone, flag]);
  }
  for (const [value, zone] of [[34, 'green'], [35, 'yellow']]) assert.equal(measure(spread(range(1, 16), value), 'total').zone, zone);
});

test('RSES reverses its negative items and flags low scores', () => {
  const positive = [1, 3, 4, 7, 10];
  const best = byLabel('rses', (id) => (positive.includes(id) ? 'Strongly agree' : 'Strongly disagree'));
  assert.equal(measure(scoreInstrument('rses', best), 'total').value, 30);
  const worst = byLabel('rses', (id) => (positive.includes(id) ? 'Strongly disagree' : 'Strongly agree'));
  const low = scoreInstrument('rses', worst);
  assert.equal(measure(low, 'total').value, 0);
  assert.equal(measure(low, 'competence').value, 0);
  assert.equal(measure(low, 'liking').value, 0);

  const at = (value) => {
    const a = { ...worst };
    let left = value;
    for (const id of range(1, 10)) { const add = Math.min(left, 3); a[id] += add; left -= add; }
    return measure(scoreInstrument('rses', a), 'total');
  };
  for (const [value, zone, band] of [[14, 'red', 'Low self-esteem'], [15, 'green', 'Within the normal range'], [25, 'green', 'Within the normal range'], [26, 'green', 'High self-esteem']]) {
    assert.deepEqual([at(value).value, at(value).zone, at(value).band], [value, zone, band]);
  }
  assert.equal(at(14).cutoffBelow, true);
});

test('SAS-2 boundaries and subscales', () => {
  const at = (value) => {
    const a = Object.fromEntries(range(1, 15).map((i) => [i, 1]));
    let left = value - 15;
    for (const id of range(1, 15)) { const add = Math.min(left, 3); a[id] += add; left -= add; }
    return scoreInstrument('sas2', a);
  };
  for (const [value, zone] of [[15, 'green'], [30, 'green'], [31, 'yellow'], [45, 'yellow'], [46, 'red'], [60, 'red']]) {
    assert.deepEqual([measure(at(value), 'total').value, at(value).overall.zone], [value, zone]);
  }
  const cfg = scoringConfig.instruments.sas2.measures.filter((m) => m.key !== 'total');
  assert.deepEqual(cfg.flatMap((m) => m.items).sort((a, b) => a - b), range(1, 15));
  const worry = Object.fromEntries(range(1, 15).map((i) => [i, [3, 5, 8, 9, 11].includes(i) ? 4 : 1]));
  assert.equal(measure(scoreInstrument('sas2', worry), 'worry').value, 20);
  assert.equal(measure(scoreInstrument('sas2', worry), 'somatic').value, 5);
});

test('SMS-28 and NSI report descriptive subscales without a zone', () => {
  const sms = scoringConfig.instruments.sms28.measures;
  assert.deepEqual(sms.flatMap((m) => m.items).sort((a, b) => a - b), range(1, 28), 'each item belongs to exactly one subscale');
  const answers = Object.fromEntries(range(1, 28).map((i) => [i, [3, 5, 19, 28].includes(i) ? 7 : 1]));
  const result = scoreInstrument('sms28', answers);
  assert.equal(measure(result, 'amotivation').value, 28);
  assert.equal(measure(result, 'know').value, 4);
  assert.deepEqual(result.overall, { zone: 'neutral', label: 'Descriptive scores, no cut-off' });

  const max = scoreInstrument('nsi', Object.fromEntries(range(1, 22).map((i) => [i, 4])));
  assert.deepEqual(['total', 'vestibular', 'somatosensory', 'cognitive', 'affective'].map((k) => measure(max, k).value), [88, 12, 28, 16, 24]);
  // Hearing and appetite count only in the total.
  const outside = scoreInstrument('nsi', Object.fromEntries(range(1, 22).map((i) => [i, i === 8 || i === 12 ? 4 : 0])));
  assert.deepEqual(outside.measures.map((m) => m.value), [8, 0, 0, 0, 0]);
  assert.equal(outside.overall.zone, 'neutral');
});

test('MoCA adds the education point, caps at 30, and flags scores below 26', () => {
  const points = itemsOf('moca').filter((i) => !i.optional && i.id !== 33).map((i) => i.id);
  const at = (value, education = 0) => {
    const a = { ...answersFor('moca', value, points), 33: education };
    const checked = validateAnswers('moca', a, {});
    assert.equal(checked.ok, true, 'the unscored memory trials and cues may stay blank');
    return scoreInstrument('moca', checked.answers);
  };
  for (const [value, zone] of [[9, 'severe'], [10, 'red'], [17, 'red'], [18, 'yellow'], [25, 'yellow'], [26, 'green'], [30, 'green']]) {
    const m = measure(at(value), 'total');
    assert.deepEqual([m.value, m.zone, m.atOrAboveCutoff], [value, zone, value >= 26]);
  }
  assert.equal(measure(at(25, 1), 'total').value, 26);
  assert.equal(measure(at(30, 1), 'total').value, 30);
  const full = at(30);
  assert.deepEqual(['visuospatial', 'naming', 'attention', 'language', 'abstraction', 'recall', 'orientation'].map((k) => measure(full, k).value), [5, 3, 6, 3, 2, 5, 6]);
  // Ticking recalled words changes no score.
  const cued = validateAnswers('moca', { ...answersFor('moca'), 9: [5, 1], 25: [2] }, {});
  assert.deepEqual(cued.answers[9], [1, 5]);
  assert.equal(measure(scoreInstrument('moca', cued.answers), 'total').value, 0);
});

test('interviews require only the two risk ratings and check every other answer', () => {
  for (const id of ['interview-general', 'interview-sport']) {
    assert.deepEqual(validateAnswers(id, {}, {}).missing, ['riskSuicidal', 'riskHomicidal']);
    const risk = { riskSuicidal: 0, riskHomicidal: 0 };
    const saved = validateAnswers(id, {
      ...risk, complaint: '  Written complaint  ', worse: '   ', sym_anxiety: [3, 1], bioSleep: 1, [noteKey('bioSleep')]: ' since May ', [noteKey('riskSuicidal')]: 'no note field', unknown: 'x',
    }, {});
    assert.deepEqual(saved.answers, { ...risk, complaint: 'Written complaint', sym_anxiety: [1, 3], bioSleep: 1, [noteKey('bioSleep')]: 'since May' });
    for (const bad of [{ complaint: 5 }, { complaint: 'x'.repeat(5001) }, { sym_anxiety: [99] }, { sym_anxiety: '1' }, { bioSleep: 7 }, { bioSleep: 1, [noteKey('bioSleep')]: 'x'.repeat(1001) }]) {
      assert.deepEqual(validateAnswers(id, { ...risk, ...bad }, {}).invalid, [Object.keys(bad)[0]]);
    }
  }
});

test('interview risk ratings set the zone and raise alerts', () => {
  for (const id of ['interview-general', 'interview-sport']) {
    const score = (answers) => scoreInstrument(id, { riskSuicidal: 0, riskHomicidal: 0, ...answers });
    const levels = (answers) => score(answers).alerts.map((a) => a.level);
    assert.deepEqual([score({}).overall.zone, levels({})], ['green', []]);
    assert.deepEqual([score({ riskSuicidal: 1 }).overall.zone, levels({ riskSuicidal: 1 })], ['yellow', ['high']]);
    assert.deepEqual([score({ riskSuicidal: 2 }).overall.zone, levels({ riskSuicidal: 2 })], ['severe', ['critical']]);
    assert.deepEqual([score({ riskHomicidal: 1 }).overall.zone, levels({ riskHomicidal: 1 })], ['yellow', []]);
    assert.deepEqual([score({ riskHomicidal: 2 }).overall.zone, levels({ riskHomicidal: 2 })], ['red', ['high']]);
    assert.deepEqual(levels({ sym_depressive: [1, 2] }), []);
    assert.deepEqual(levels({ sym_depressive: [9] }), ['high']);
    const suicide = content.optionSets[`${id}:sym_depressive`].find((o) => o.value === 9);
    assert.equal(suicide.labelKa, 'სიკვდილზე ან სუიციდზე ფიქრები', 'the alert watches the right box');

    const counted = measure(score({ sym_depressive: [1, 2] }), 'depressive');
    assert.deepEqual([counted.display, counted.zone], ['2 of 9', 'neutral']);
  }
  const sport = (answers) => scoreInstrument('interview-sport', { riskSuicidal: 0, riskHomicidal: 0, ...answers });
  assert.equal(measure(sport({}), 'selfHarm'), undefined, 'an unanswered optional rating is left out');
  assert.equal(sport({ riskSelfHarm: 0 }).alerts.length, 0);
  assert.equal(sport({ riskSelfHarm: 1 }).alerts[0].level, 'high');
  assert.equal(sport({ riskSelfHarm: 1 }).overall.zone, 'red');
  assert.equal(measure(sport({ distressNow: 0 }), 'distressNow').value, 0);
  assert.equal(measure(sport({}), 'distressNow'), undefined);
});

// --- Groups, situation tags, and search -------------------------------------------------------
test('the test library refers to real tests and leaves none out', () => {
  const known = new Set(instruments.map((i) => i.id));
  const georgian = /[ა-ჰ]/;
  for (const group of library.groups) {
    assert.match(group.labelKa, georgian);
    assert.equal(new Set(group.tests.map((x) => x.id)).size, group.tests.length, `${group.id} lists a test twice`);
    for (const x of group.tests) {
      assert.ok(known.has(x.id), `${group.id}: ${x.id}`);
      if (x.role) assert.ok(library.roles[x.role], `${group.id}: role ${x.role}`);
    }
  }
  for (const s of library.situations) {
    assert.match(s.labelKa, georgian);
    assert.ok(s.first.length, `${s.id} has a test to start with`);
    const all = [...s.first, ...s.followUp];
    assert.equal(new Set(all).size, all.length, `${s.id} lists a test twice`);
    for (const id of all) assert.ok(known.has(id), `${s.id}: ${id}`);
  }
  for (const list of [library.groups, library.situations]) assert.equal(new Set(list.map((x) => x.id)).size, list.length);
  for (const i of instruments) {
    assert.ok(library.groups.some((g) => g.tests.some((x) => x.id === i.id)), `${i.id} is in a group`);
    assert.ok(tagsOf(i.id, library).length, `${i.id} has a tag`);
  }
});

test('the sports and corporate groups hold every test from their folders', () => {
  const ids = (group) => librarySections({ group }, instruments, library)[0].entries.map((e) => e.instrument.id);
  for (const id of ['sas2', 'sms28', 'olbi', 'rses', 'nsi', 'interview-sport']) assert.ok(ids('sport').includes(id), id);
  for (const id of ['dass21', 'ris', 'bns', 'olbi', 'rses', 'interview-general']) assert.ok(ids('corporate').includes(id), id);
  for (const group of library.groups) assert.ok(ids(group.id).includes('asq'), 'the safety screen is in every group');
});

test('search finds tests by code, symptom, and situation in both languages', () => {
  const find = (q) => searchInstruments(q, instruments, library).map((i) => i.id);
  for (const q of ['PHQ-9', 'phq9', 'phq 9', ' PHQ‑9 ']) assert.equal(find(q)[0], 'pmq9-phq9', q);
  for (const [q, id] of [['dass', 'dass21'], ['dass21', 'dass21'], ['ocd', 'oci-r'], ['ADHD', 'asrs'], ['insomnia', 'ris'], ['sleep', 'ris'], ['burnout', 'olbi'], ['concussion', 'nsi'],
    ['PTSD', 'itq'], ['bipolar', 'pmq9-phq9'], ['self-esteem', 'rses'], ['self esteem', 'rses'], ['suicidal', 'asq'], ['memory', 'moca'], ['binge', 'ed15'], ['borderline', 'msi-bpd'],
    ['ძილი', 'ris'], ['უძილობა', 'ris'], ['გადაწვის', 'olbi'], ['დეპრესიის', 'pmq9-phq9'], ['აუტიზმი', 'aq10'], ['მეხსიერების', 'moca'], ['მოტივაცია', 'sms28']]) {
    const found = find(q);
    // Two tests share the first step for these, so either may lead.
    const places = ['დეპრესიის', 'მეხსიერების'].includes(q) ? 2 : 1;
    assert.ok(found.slice(0, places).includes(id), `${q}: ${found}`);
  }
  for (const id of ['sas2', 'sms28', 'nsi', 'interview-sport']) assert.ok(find('athletes').includes(id), id);
  assert.deepEqual(find('sport anxiety')[0], 'sas2', 'every word must match');
  assert.deepEqual(find('zzz'), []);
  assert.deepEqual(find('  - '), []);
});

test('a situation shows its tests in guideline order, whatever the group', () => {
  const view = (situation) => librarySections({ situation }, instruments, library).map((s) => [s.title, s.entries.map((e) => e.instrument.id)]);
  assert.deepEqual(view('sleep'), [['Start with', ['ris']], ['Follow up with, if needed', ['dass21', 'pmq9-phq9']]]);
  assert.deepEqual(view('autism'), [['Start with', ['aq10']]]);
  assert.deepEqual(librarySections({}, instruments, library).map((s) => s.title), library.groups.map((g) => g.label));
  const added = [...instruments, { id: 'later', code: 'New', name: 'Added later' }];
  assert.deepEqual(librarySections({}, added, library).at(-1).entries.map((e) => e.instrument.id), ['later'], 'a test with no group is still listed');
});
