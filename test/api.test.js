import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { gate, protect, toCsv } from '../src/analytics.js';
import { buildApp } from '../src/app.js';
import { saveMasterKey } from '../src/auth.js';
import { openDatabase } from '../src/db.js';
import { content, getInstrument } from '../src/scoring.js';
import { isLocalClient } from '../src/network.js';
import { qeegRules, buildAnalysis } from '../src/qeeg.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADERS = { 'x-portal-request': '1' };
let app;
let dataDir;

/** A cookie-holding client, so one test can act as several different devices. */
function device() {
  const jar = {};
  const call = async (method, url, body, extraHeaders = {}) => {
    const res = await app.inject({
      method,
      url,
      headers: { ...HEADERS, ...extraHeaders, ...(body && !Buffer.isBuffer(body) ? { 'content-type': 'application/json' } : {}) },
      cookies: { ...jar },
      payload: body && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
    });
    for (const c of res.cookies) {
      if (c.value) jar[c.name] = c.value;
      else delete jar[c.name];
    }
    return res;
  };
  return { call, jar };
}

const multipartBody = (buffer, filename = 'map.pdf') => {
  const boundary = '----portaltest';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, buffer, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
};

async function sourcePdf(pages = 3, rotate = 0) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const page = doc.addPage([500, 700]);
    page.drawText(`SOURCE-MARKER-PAGE-${i}`, { x: 40, y: 600, size: 18, font });
    if (rotate) page.setRotation({ type: 'degrees', angle: rotate });
  }
  return Buffer.from(await doc.save());
}

async function pdfText(buffer) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: false, verbosity: 0 }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(content.items.map((it) => it.str).join(' '));
  }
  await doc.destroy();
  return pages;
}

const intake = (therapistId, clientCode, overrides = {}) => ({
  fullName: 'Test Client', age: 30, sex: 'Female', clientCode, therapistId, ...overrides,
});
const round2 = (n) => Number(n.toFixed(2));
const gadAnswers = (value) => Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((i) => [i, value]));
const enter = (d, therapistId, pin, confirmPin) => d.call('POST', '/api/auth/enter', { therapistId, pin, confirmPin });
const submit = (d, instrumentId, intakeData, answers) => d.call('POST', '/api/assessments', { instrumentId, intake: intakeData, answers });

let therapists;
const A = () => therapists[0].id;
const B = () => therapists[1].id;

before(async () => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'portal-test-'));
  app = await buildApp({ dataDir, secureCookies: true, bcryptRounds: 4 });
  therapists = (await device().call('GET', '/api/therapists')).json().therapists;
});

after(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test('fixed therapists are seeded and new ones can be added', async () => {
  const d = device();
  assert.deepEqual(therapists.map((t) => t.name), ['Davit Eradze', 'Anano Bubuteishvili', 'Givi Makharadze', 'Keti Vardiashvili']);
  assert.equal(therapists[3].title, 'Psychiatrist');
  const added = await d.call('POST', '/api/therapists', { name: 'New Therapist' });
  assert.equal(added.statusCode, 200);
  assert.equal(added.json().hasPin, false);
  assert.equal((await d.call('POST', '/api/therapists', { name: 'new therapist' })).statusCode, 409);
  assert.equal((await d.call('POST', '/api/therapists', { name: '  ' })).statusCode, 400);
});

test('state-changing requests need the portal header and a matching origin', async () => {
  const noHeader = await app.inject({ method: 'POST', url: '/api/therapists', payload: { name: 'X' } });
  assert.equal(noHeader.statusCode, 403);
  const crossOrigin = await app.inject({
    method: 'POST', url: '/api/therapists', headers: { ...HEADERS, origin: 'https://evil.example', host: 'portal.local' }, payload: { name: 'X' },
  });
  assert.equal(crossOrigin.statusCode, 403);
});

test('PIN is chosen on first use, stored hashed, and required on entry and exit', async () => {
  const d = device();
  assert.equal((await enter(d, A(), '123')).statusCode, 400);
  assert.equal((await enter(d, A(), 'abcd', 'abcd')).statusCode, 400);
  assert.equal((await enter(d, A(), '1111', '2222')).statusCode, 400);
  assert.equal((await d.call('GET', '/api/panel')).statusCode, 401);

  const entered = await enter(d, A(), '1111', '1111');
  assert.equal(entered.statusCode, 200);
  const cookie = entered.cookies.find((c) => c.name === 'portal_session');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.sameSite, 'Strict');
  assert.equal(cookie.maxAge, undefined);
  assert.equal((await d.call('GET', '/api/panel')).statusCode, 200);

  // Exit is refused without the right PIN, and the session stays open.
  assert.equal((await d.call('POST', '/api/auth/exit', {})).statusCode, 401);
  assert.equal((await d.call('POST', '/api/auth/exit', { pin: '9999' })).statusCode, 401);
  assert.equal((await d.call('GET', '/api/panel')).statusCode, 200);
  assert.equal((await d.call('POST', '/api/auth/exit', { pin: '1111' })).statusCode, 200);
  assert.equal((await d.call('GET', '/api/panel')).statusCode, 401);

  // There is no "remember me": a new entry needs the PIN again.
  assert.equal((await enter(d, A(), '0000')).statusCode, 401);
  assert.equal((await enter(d, A(), '1111')).statusCode, 200);
  assert.equal((await d.call('POST', '/api/auth/exit', { pin: '1111' })).statusCode, 200);

  // The page may still be in the write-ahead log, so check both database files.
  const raw = ['portal.sqlite', 'portal.sqlite-wal']
    .map((name) => readFileSync(path.join(dataDir, name)).toString('latin1'))
    .join('');
  assert.ok(raw.includes('$2a$'), 'a bcrypt hash is stored');
  assert.ok(!/"pin":"1111"/.test(raw), 'the PIN is not stored in plain text');
});

test('progressive lockout after repeated wrong PINs', async () => {
  const d = device();
  const id = therapists[2].id;
  await enter(d, id, '4321', '4321');
  await d.call('POST', '/api/auth/exit', { pin: '4321' });
  for (let i = 0; i < 4; i++) assert.equal((await enter(d, id, '0000')).statusCode, 401, `attempt ${i + 1}`);
  const fifth = await enter(d, id, '0000');
  assert.equal(fifth.statusCode, 423);
  assert.equal(fifth.json().retryAfter, 60);
  // Even the correct PIN is refused during the lockout.
  assert.equal((await enter(d, id, '4321')).statusCode, 423);
});

test('idle sessions expire', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-idle-'));
  const shortApp = await buildApp({ dataDir: dir, bcryptRounds: 4, idleMs: 20 });
  const therapistId = (await shortApp.inject({ url: '/api/therapists' })).json().therapists[0].id;
  const res = await shortApp.inject({
    method: 'POST', url: '/api/auth/enter', headers: { ...HEADERS, 'content-type': 'application/json' },
    payload: JSON.stringify({ therapistId, pin: '1234', confirmPin: '1234' }),
  });
  const session = res.cookies.find((c) => c.name === 'portal_session').value;
  await new Promise((r) => setTimeout(r, 40));
  // Polling the session status must not keep an abandoned session alive.
  const status = await shortApp.inject({ url: '/api/auth/session', cookies: { portal_session: session } });
  assert.equal(status.json().active, false);
  const panel = await shortApp.inject({ url: '/api/panel', cookies: { portal_session: session } });
  assert.equal(panel.statusCode, 401);
  await shortApp.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a submission without a session is write-only and saved to the chosen therapist', async () => {
  const anon = device();
  const res = await submit(anon, 'gad7', intake(A(), 'ANON-1'), gadAnswers(2));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { saved: true });

  const therapist = device();
  await enter(therapist, A(), '1111');
  const panel = (await therapist.call('GET', '/api/panel')).json();
  const client = panel.clients.find((c) => c.clientCode === 'ANON-1');
  assert.ok(client);
  assert.equal(client.worstZone, 'red');
  const detail = (await therapist.call('GET', `/api/clients/${client.id}`)).json();
  assert.equal(detail.results[0].scores.measures[0].value, 14);
  assert.equal(detail.results[0].phase, 'pre');
  await therapist.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('mandatory intake fields and complete answers are enforced', async () => {
  const d = device();
  for (const bad of [{ fullName: '' }, { age: 0 }, { age: 'x' }, { sex: '' }, { clientCode: ' ' }]) {
    assert.equal((await submit(d, 'gad7', intake(A(), 'BAD', bad), gadAnswers(1))).statusCode, 400, JSON.stringify(bad));
  }
  assert.equal((await submit(d, 'gad7', intake(99999, 'BAD'), gadAnswers(1))).statusCode, 400);
  assert.equal((await submit(d, 'nope', intake(A(), 'BAD'), gadAnswers(1))).statusCode, 400);
  const partial = gadAnswers(1);
  delete partial[3];
  const res = await submit(d, 'gad7', intake(A(), 'BAD'), partial);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.json().missing, [3]);
});

test('pre and post labels, relabeling, and demographic mismatch flags', async () => {
  const anon = device();
  await submit(anon, 'gad7', intake(A(), 'PREPOST'), gadAnswers(2));
  await submit(anon, 'gad7', intake(A(), 'PREPOST'), gadAnswers(1));
  await submit(anon, 'gad7', intake(A(), 'PREPOST', { fullName: 'Someone Else', age: 31 }), gadAnswers(0));

  const t = device();
  await enter(t, A(), '1111');
  const id = (await t.call('GET', '/api/panel')).json().clients.find((c) => c.clientCode === 'PREPOST').id;
  let detail = (await t.call('GET', `/api/clients/${id}`)).json();
  assert.deepEqual(detail.results.map((r) => r.phase), ['pre', 'post', 'post']);
  assert.equal(detail.client.fullName, 'Test Client', 'not silently merged');
  assert.equal(detail.results.length, 3, 'mismatched result still saved');
  assert.equal(detail.flags.length, 1);
  assert.equal(detail.flags[0].submitted.fullName, 'Someone Else');

  assert.equal((await t.call('PATCH', `/api/results/${detail.results[1].id}`, { phase: 'pre' })).statusCode, 200);
  assert.equal((await t.call('PATCH', `/api/results/${detail.results[1].id}`, { phase: 'x' })).statusCode, 400);

  await t.call('POST', `/api/flags/${detail.flags[0].id}/resolve`, { apply: true });
  detail = (await t.call('GET', `/api/clients/${id}`)).json();
  assert.equal(detail.flags.length, 0);
  assert.equal(detail.client.fullName, 'Someone Else');
  assert.equal(detail.results[1].phase, 'pre');
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('the form language is recorded and does not change the score', async () => {
  const anon = device();
  await submit(anon, 'gad7', intake(A(), 'LANG-EN'), gadAnswers(2));
  const ka = await anon.call('POST', '/api/assessments', { instrumentId: 'gad7', intake: intake(A(), 'LANG-KA'), answers: gadAnswers(2), language: 'ka' });
  assert.equal(ka.statusCode, 200);
  const odd = await anon.call('POST', '/api/assessments', { instrumentId: 'gad7', intake: intake(A(), 'LANG-ODD'), answers: gadAnswers(2), language: 'xx' });
  assert.equal(odd.statusCode, 200);

  const t = device();
  await enter(t, A(), '1111');
  const { clients } = (await t.call('GET', '/api/panel')).json();
  const result = async (code) => (await t.call('GET', `/api/clients/${clients.find((c) => c.clientCode === code).id}`)).json().results[0];
  const [en, georgian, unknown] = [await result('LANG-EN'), await result('LANG-KA'), await result('LANG-ODD')];
  assert.equal(en.language, 'en');
  assert.equal(georgian.language, 'ka');
  assert.equal(unknown.language, 'en', 'an unknown value falls back to English');
  assert.deepEqual(georgian.scores, en.scores);

  const clientId = clients.find((c) => c.clientCode === 'LANG-KA').id;
  const reportId = (await t.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
  const pages = await pdfText((await t.call('GET', `/api/reports/${reportId}/file`)).rawPayload);
  assert.ok(pages.join(' ').replace(/\s+/g, ' ').includes('Georgian form'));
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('a database from before Georgian forms is upgraded in place', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-upgrade-'));
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(path.join(dir, 'portal.sqlite'));
  old.exec(`CREATE TABLE results (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL, instrument_id TEXT NOT NULL, phase TEXT NOT NULL,
    answers TEXT NOT NULL, scores TEXT NOT NULL, scoring_version TEXT NOT NULL, content_version TEXT NOT NULL, submitted_at TEXT NOT NULL);`);
  old.exec(`INSERT INTO results (client_id, instrument_id, phase, answers, scores, scoring_version, content_version, submitted_at)
    VALUES (1, 'gad7', 'pre', '{}', '{}', 'v', 'v', '2026-01-01')`);
  old.close();
  const upgraded = await buildApp({ dataDir: dir, bcryptRounds: 4 });
  await upgraded.close();
  const check = new DatabaseSync(path.join(dir, 'portal.sqlite'));
  assert.equal(check.prepare('SELECT language FROM results').get().language, 'en');
  check.close();
  rmSync(dir, { recursive: true, force: true });
});

test('acute asQ raises an alert that persists until acknowledged', async () => {
  const anon = device();
  const res = await submit(anon, 'asq', intake(A(), 'ASQ-1'), { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
  assert.deepEqual(res.json(), { saved: true }, 'the submitter sees no result');
  const t = device();
  await enter(t, A(), '1111');
  let panel = (await t.call('GET', '/api/panel')).json();
  const alert = panel.alerts.find((a) => a.client_id === panel.clients.find((c) => c.clientCode === 'ASQ-1').id);
  assert.equal(alert.level, 'critical');
  assert.equal(panel.alerts[0].level, 'critical', 'critical alerts sort first');

  await t.call('POST', '/api/auth/exit', { pin: '1111' });
  await enter(t, A(), '1111');
  panel = (await t.call('GET', '/api/panel')).json();
  assert.ok(panel.alerts.some((a) => a.id === alert.id), 'still there after re-entry');

  assert.equal((await t.call('POST', `/api/alerts/${alert.id}/ack`, {})).statusCode, 200);
  panel = (await t.call('GET', '/api/panel')).json();
  assert.ok(!panel.alerts.some((a) => a.id === alert.id));
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('a signed-in therapist sees the score immediately, but only for their own client', async () => {
  const t = device();
  await enter(t, A(), '1111');
  const own = (await submit(t, 'gad7', intake(A(), 'LIVE-1'), gadAnswers(1))).json();
  assert.equal(own.scores.measures[0].value, 7);
  assert.ok(own.clientId);
  const other = (await submit(t, 'gad7', intake(B(), 'LIVE-2'), gadAnswers(1))).json();
  assert.deepEqual(other, { saved: true });
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('therapist isolation on every client resource', async () => {
  const anon = device();
  await submit(anon, 'asq', intake(A(), 'PRIVATE-A'), { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });

  const a = device();
  await enter(a, A(), '1111');
  const clientId = (await a.call('GET', '/api/panel')).json().clients.find((c) => c.clientCode === 'PRIVATE-A').id;
  const pdf = await sourcePdf();
  const up = multipartBody(pdf);
  const upload = await a.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers);
  assert.equal(upload.statusCode, 200);
  const fileId = upload.json().id;
  await a.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
  const reportId = (await a.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
  const detail = (await a.call('GET', `/api/clients/${clientId}`)).json();
  const resultId = detail.results[0].id;
  const alertId = detail.alerts[0].id;
  assert.equal((await a.call('GET', `/api/reports/${reportId}/file`)).statusCode, 200);

  const b = device();
  await enter(b, B(), '2222', '2222');
  const bPanel = (await b.call('GET', '/api/panel')).json();
  assert.ok(!bPanel.clients.some((c) => c.clientCode === 'PRIVATE-A'));
  assert.ok(!bPanel.alerts.some((x) => x.client_id === clientId));

  const blocked = [
    ['GET', `/api/clients/${clientId}`],
    ['PUT', `/api/clients/${clientId}/assessment`, { text: 'x' }],
    ['GET', `/api/clients/${clientId}/qeeg-analysis`],
    ['PUT', `/api/clients/${clientId}/qeeg-findings`, { findings: {} }],
    ['POST', `/api/clients/${clientId}/report`, {}],
    ['GET', `/api/reports/${reportId}/file`],
    ['GET', `/api/qeeg/${fileId}/file`],
    ['POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true }],
    ['DELETE', `/api/qeeg/${fileId}`],
    ['PATCH', `/api/results/${resultId}`, { phase: 'post' }],
    ['POST', `/api/alerts/${alertId}/ack`, {}],
  ];
  for (const [method, url, body] of blocked) {
    assert.equal((await b.call(method, url, body)).statusCode, 404, `${method} ${url} as therapist B`);
  }
  const upB = multipartBody(pdf);
  assert.equal((await b.call('POST', `/api/clients/${clientId}/qeeg`, upB.body, upB.headers)).statusCode, 404);

  const nobody = device();
  for (const [method, url, body] of blocked) {
    assert.equal((await nobody.call(method, url, body)).statusCode, 401, `${method} ${url} with no session`);
  }

  // A's data is untouched by B's attempts.
  const after = (await a.call('GET', `/api/clients/${clientId}`)).json();
  assert.equal(after.alerts.length, 1);
  assert.equal(after.client.assessmentText, '');
  assert.equal(after.qeegFiles.length, 1);
  await a.call('POST', '/api/auth/exit', { pin: '1111' });
  await b.call('POST', '/api/auth/exit', { pin: '2222' });
});

test('QEEG baseline rules: PDF only, 2+ pages, confirmation required before findings', async () => {
  const t = device();
  await enter(t, A(), '1111');
  const clientId = (await t.call('POST', '/api/clients', { fullName: 'Q Client', age: 40, sex: 'Male', clientCode: 'QEEG-RULES' })).json().id;

  const notPdf = multipartBody(Buffer.from('hello'));
  assert.equal((await t.call('POST', `/api/clients/${clientId}/qeeg`, notPdf.body, notPdf.headers)).statusCode, 400);

  const one = multipartBody(await sourcePdf(1));
  const onePage = (await t.call('POST', `/api/clients/${clientId}/qeeg`, one.body, one.headers)).json();
  assert.equal(onePage.pageCount, 1);
  assert.equal((await t.call('POST', `/api/qeeg/${onePage.id}/baseline`, { confirmedAbsolutePower: true })).statusCode, 400);

  const findings = { findings: { beta: { finding: 'hyper', regions: ['Frontal'] } } };
  assert.equal((await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, findings)).statusCode, 409);

  const three = multipartBody(await sourcePdf(3));
  const threePage = (await t.call('POST', `/api/clients/${clientId}/qeeg`, three.body, three.headers)).json();
  assert.equal((await t.call('POST', `/api/qeeg/${threePage.id}/baseline`, {})).statusCode, 400);
  assert.equal((await t.call('POST', `/api/qeeg/${threePage.id}/baseline`, { confirmedAbsolutePower: true })).statusCode, 200);
  assert.equal((await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, findings)).statusCode, 200);
  assert.equal((await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, { findings: { beta: { finding: 'x' } } })).statusCode, 400);

  assert.equal((await t.call('DELETE', `/api/qeeg/${threePage.id}`)).statusCode, 200);
  assert.equal((await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, findings)).statusCode, 409);
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('every generated symptom statement carries the required phrase and only rule-base content', () => {
  for (const band of qeegRules.bands) {
    for (const finding of ['hyper', 'deficit']) {
      const analysis = buildAnalysis({ [band.key]: { finding, regions: ['Frontal', 'Left hemisphere'] } });
      const statement = analysis.bands.find((b) => b.key === band.key).statements[0];
      assert.ok(statement.includes('may be associated with / may manifest as'), statement);
      for (const symptom of band[finding]) assert.ok(statement.includes(symptom), `${statement} / ${symptom}`);
    }
  }
  const worded = buildAnalysis({ beta: { finding: 'hyper', regions: ['Frontal', 'Central', 'Left hemisphere'] } }).bands.find((b) => b.key === 'beta');
  assert.ok(worded.statements[0].startsWith('High Beta (21-30 Hz) hyperactivity in frontal and central regions of the left hemisphere may be'), worded.statements[0]);
  const expected = buildAnalysis({ delta: { finding: 'expected' } }).bands[0].statements[0];
  assert.ok(!expected.includes('may be associated'), 'no symptom language without a finding');
});

test('full report: sections, exact heading, page 2 only, required phrase, no forbidden word', async () => {
  const t = device();
  await enter(t, A(), '1111');
  const code = 'REPORT-1';
  const anon = device();
  const person = intake(A(), code, { fullName: 'გიორგი ბერიძე', age: 34, sex: 'Male' });
  await submit(anon, 'gad7', person, gadAnswers(3));
  await submit(anon, 'gad7', person, gadAnswers(1));
  await submit(anon, 'asq', person, { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 });
  const clientId = (await t.call('GET', '/api/panel')).json().clients.find((c) => c.clientCode === code).id;
  await t.call('PUT', `/api/clients/${clientId}/assessment`, { text: 'Verbal assessment marker. ქართული ტექსტი.\nSecond paragraph.' });

  // Before a baseline is confirmed, the report states that no QEEG is included.
  const noMap = (await t.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
  const noMapPages = await pdfText((await t.call('GET', `/api/reports/${noMap}/file`)).rawPayload);
  assert.ok(noMapPages.join(' ').includes('No confirmed baseline'));
  assert.ok(!noMapPages.join(' ').includes('SOURCE-MARKER'));

  const up = multipartBody(await sourcePdf(3));
  const fileId = (await t.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
  await t.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
  await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, {
    findings: {
      delta: { finding: 'deficit', regions: ['Frontal'] },
      theta: { finding: 'hyper', regions: ['Fronto-central'], note: 'Theta note marker' },
      alpha: { finding: 'expected' },
      beta: { finding: 'hyper', regions: ['Frontal', 'Central'] },
    },
  });
  const reportId = (await t.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
  const res = await t.call('GET', `/api/reports/${reportId}/file`);
  assert.equal(res.headers['content-type'], 'application/pdf');
  const pages = await pdfText(res.rawPayload);
  const all = pages.join('\n');

  assert.ok(all.includes('გიორგი ბერიძე'), 'Georgian client name renders');
  assert.ok(all.includes('Verbal assessment marker'));
  assert.ok(all.includes('ქართული ტექსტი'), 'Georgian narrative renders');

  // Exactly one page carries source content, and it is source page 2.
  assert.equal(pages.filter((p) => p.includes('SOURCE-MARKER')).length, 1);
  assert.ok(all.includes('SOURCE-MARKER-PAGE-2'));
  assert.ok(!all.includes('SOURCE-MARKER-PAGE-1'));
  assert.ok(!all.includes('SOURCE-MARKER-PAGE-3'));

  // The psychometric pages carry the exact title.
  const psychometric = pages.filter((p) => p.includes('GAD-7') || p.includes('RIS'));
  assert.ok(psychometric.length >= 1);
  for (const p of psychometric) assert.ok(p.startsWith('Psychometric Data'), p.slice(0, 60));

  // All 21 instruments are listed, and the ones without results say so.
  for (const code2 of ['PMQ-9 & PHQ-9', 'GAD-7', 'asQ', 'PHQ-15', 'ASRS v1.1', 'MSI-BPD', 'OCI-R', 'ED-15', 'ITQ', 'RIS', 'AQ-10', 'Basic Needs Scale',
    'DASS-21', 'OLBI', 'RSES', 'SAS-2', 'SMS-28', 'NSI', 'MoCA', 'Clinical Interview', 'Sport Interview']) {
    assert.ok(all.includes(code2), code2);
  }
  assert.equal((all.match(/Not administered/g) ?? []).length, 19);

  const normalized = all.replace(/\s+/g, ' ');
  const phraseCount = (normalized.match(/may be associated with \/ may manifest as/g) ?? []).length;
  assert.equal(phraseCount, 3, 'one statement each for delta, theta, and beta findings');
  assert.ok(normalized.includes('Theta note marker'));
  assert.ok(!/patient/i.test(all), 'the forbidden word does not appear');
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('Georgian report: same structure and page 2 rule, in the wording of the brief', async () => {
  const t = device();
  await enter(t, A(), '1111');
  const code = 'REPORT-KA';
  const anon = device();
  const person = intake(A(), code, { fullName: 'მარიამ კაპანაძე', age: 41, sex: 'Female' });
  await submit(anon, 'gad7', person, gadAnswers(3));
  await submit(anon, 'gad7', person, gadAnswers(1));
  await submit(anon, 'asq', person, { 1: 1, 2: 0, 3: 0, 4: 0, 5: 0 });
  const clientId = (await t.call('GET', '/api/panel')).json().clients.find((c) => c.clientCode === code).id;
  await t.call('PUT', `/api/clients/${clientId}/assessment`, { text: 'Clinician wrote this in English.' });
  const up = multipartBody(await sourcePdf(3));
  const fileId = (await t.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
  await t.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
  await t.call('PUT', `/api/clients/${clientId}/qeeg-findings`, {
    findings: {
      delta: { finding: 'deficit', regions: ['Frontal', 'Central', 'Left hemisphere'] },
      theta: { finding: 'hyper', regions: ['Fronto-central'] },
      alpha: { finding: 'expected' },
    },
  });

  const created = await t.call('POST', `/api/clients/${clientId}/report`, { language: 'ka' });
  assert.equal(created.statusCode, 200);
  const pages = await pdfText((await t.call('GET', `/api/reports/${created.json().id}/file`)).rawPayload);
  const all = pages.join('\n').replace(/\s+/g, ' ');

  const psychometric = pages.filter((p) => p.includes('GAD-7') || p.includes('RIS'));
  assert.ok(psychometric.length >= 1);
  for (const p of psychometric) assert.ok(p.startsWith('ფსიქომეტრიული მონაცემები'), p.slice(0, 60));
  assert.equal((all.match(/შესაძლოა ასოცირდებოდეს \/ ვლინდებოდეს/g) ?? []).length, 2, 'one statement each for the delta and theta findings');
  assert.ok(all.includes('ფრონტალური და ცენტრალური ზონები, მარცხენა ჰემისფერო'));
  assert.ok(all.includes('დავით ერაძე'), 'seeded therapists use their Georgian names');
  assert.ok(all.includes('მდედრობითი'));
  assert.ok(all.includes('მარიამ კაპანაძე'));
  assert.ok(all.includes('მსუბუქი'), 'the latest GAD-7 band is translated');
  assert.ok(all.includes('მძიმე'), 'the Pre GAD-7 band is translated');
  assert.ok(all.includes('არა-მწვავე დადებითი სკრინინგი'), 'asQ outcome is translated');
  assert.ok(all.includes('Clinician wrote this in English.'), 'typed text is kept as written');
  assert.ok(all.includes('ინგლისური ფორმა'), 'results from the English form are marked');

  assert.equal(pages.filter((p) => p.includes('SOURCE-MARKER')).length, 1);
  assert.ok(all.includes('SOURCE-MARKER-PAGE-2'));

  for (const english of ['Psychometric Data', 'Client Information', 'Not administered', 'may be associated', 'Moderate', 'Confidential', 'Female']) {
    assert.ok(!all.includes(english), `English text left in the Georgian report: ${english}`);
  }
  const listed = (await t.call('GET', `/api/clients/${clientId}`)).json().reports;
  assert.equal(listed[0].language, 'ka');

  // An unknown language falls back to English rather than failing.
  const fallback = await t.call('POST', `/api/clients/${clientId}/report`, { language: 'fr' });
  assert.equal(fallback.statusCode, 200);
  assert.equal((await t.call('GET', `/api/clients/${clientId}`)).json().reports[0].language, 'en');
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('an interview keeps its written answers for the therapist and prints them in both languages', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-interview-'));
  const local = await buildApp({ dataDir: dir, secureCookies: true, bcryptRounds: 4 });
  const saved = app;
  app = local;
  try {
    const owner = (await device().call('GET', '/api/therapists')).json().therapists[0].id;
    const t = device();
    await enter(t, owner, '4321', '4321');
    const person = intake(owner, 'INT-1');
    const anon = device();
    const blocked = await submit(anon, 'interview-general', person, { complaint: 'Text' });
    assert.equal(blocked.statusCode, 400);
    const long = Array.from({ length: 160 }, (_, i) => `word${i}`).join(' ');
    const sent = await submit(anon, 'interview-general', person, {
      complaint: 'COMPLAINT-MARKER first line\nსაჩივარი', onset: long, distress: 7, sym_depressive: [1, 9], sym_psychotic: [1], 'sym_psychotic.note': 'CHECKLIST-NOTE', bioSleep: 0, txMedication: 1, 'txMedication.note': 'NOTE-MARKER', riskSuicidal: 1, riskHomicidal: 0,
    });
    assert.deepEqual(sent.json(), { saved: true }, 'a signed-out device sees only a confirmation');
    await submit(anon, 'moca', person, Object.fromEntries([...Array.from({ length: 8 }, (_, i) => i + 1), ...Array.from({ length: 14 }, (_, i) => i + 11), ...Array.from({ length: 7 }, (_, i) => i + 27)].map((i) => [i, 0])));

    const clientId = (await t.call('GET', '/api/panel')).json().clients[0].id;
    const detail = (await t.call('GET', `/api/clients/${clientId}`)).json();
    const result = detail.results.find((r) => r.instrumentId === 'interview-general');
    assert.equal(result.answers['txMedication.note'], 'NOTE-MARKER');
    assert.equal(result.scores.alerts.length, 2);

    const print = async (language) => (await pdfText((await t.call('GET', `/api/results/${result.id}/questionnaire?language=${language}`)).rawPayload)).join(' ').replace(/\s+/g, ' ');
    const en = await print('en');
    for (const text of ['COMPLAINT-MARKER first line', 'საჩივარი', 'word159', 'Note: NOTE-MARKER', 'Note: CHECKLIST-NOTE', 'Thoughts of death or suicide', 'Passive ideation', 'Not recorded', '2 of 9']) assert.ok(en.includes(text), text);
    assert.ok(!en.includes('Not applicable'));
    const ka = await print('ka');
    for (const text of ['შენიშვნა: NOTE-MARKER', 'სიკვდილზე ან სუიციდზე ფიქრები', 'პასიური იდეაცია', 'არ არის ჩაწერილი', '2 / 9']) assert.ok(ka.includes(text), text);
    for (const english of ['Passive ideation', 'Not recorded', 'boxes ticked']) assert.ok(!ka.includes(english), english);

    // The case report carries the ratings, not the written interview.
    const reportId = (await t.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
    const report = (await pdfText((await t.call('GET', `/api/reports/${reportId}/file`)).rawPayload)).join(' ').replace(/\s+/g, ' ');
    assert.ok(report.includes('Passive ideation'));
    assert.ok(report.includes('Possible severe impairment'));
    assert.ok(!report.includes('COMPLAINT-MARKER') && !report.includes('NOTE-MARKER'));
  } finally {
    app = saved;
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a therapist can delete their own client, with everything stored for them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-delete-'));
  const local = await buildApp({ dataDir: dir, secureCookies: true, bcryptRounds: 4 });
  const saved = app;
  app = local;
  try {
    const ids = (await device().call('GET', '/api/therapists')).json().therapists.map((x) => x.id);
    const owner = device();
    const other = device();
    await enter(owner, ids[0], '4321', '4321');
    await enter(other, ids[1], '8765', '8765');

    const person = intake(ids[0], 'GONE-1', { fullName: 'UNIQUE-DELETED-NAME' });
    await submit(device(), 'asq', person, { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
    await submit(device(), 'gad7', intake(ids[0], 'KEEP-1'), gadAnswers(1));
    const panel = (await owner.call('GET', '/api/panel')).json();
    const clientId = panel.clients.find((c) => c.clientCode === 'GONE-1').id;
    const keepId = panel.clients.find((c) => c.clientCode === 'KEEP-1').id;
    await owner.call('PUT', `/api/clients/${clientId}/assessment`, { text: 'UNIQUE-DELETED-TEXT' });
    const up = multipartBody(await sourcePdf(2));
    const fileId = (await owner.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
    await owner.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
    await owner.call('PUT', `/api/clients/${clientId}/qeeg-findings`, { findings: { delta: { finding: 'deficit' } } });
    const reportId = (await owner.call('POST', `/api/clients/${clientId}/report`, {})).json().id;

    // Another therapist cannot see that the client exists, even with their own valid PIN.
    assert.equal((await other.call('DELETE', `/api/clients/${clientId}`, { pin: '8765' })).statusCode, 404);
    // Signed-out devices are refused.
    assert.equal((await device().call('DELETE', `/api/clients/${clientId}`, { pin: '4321' })).statusCode, 401);
    // A wrong PIN changes nothing and leaves the session open.
    assert.equal((await owner.call('DELETE', `/api/clients/${clientId}`, { pin: '0000' })).statusCode, 403);
    assert.equal((await owner.call('DELETE', `/api/clients/${clientId}`, {})).statusCode, 403);
    assert.equal((await owner.call('GET', `/api/clients/${clientId}`)).statusCode, 200);

    const res = await owner.call('DELETE', `/api/clients/${clientId}`, { pin: '4321' });
    assert.equal(res.statusCode, 200);
    const days = (Date.parse(res.json().purgeAt) - Date.now()) / 86400000;
    assert.ok(days > 14.9 && days <= 15, `purged after 15 days, got ${days}`);

    // It leaves every view at once, but nothing is removed yet.
    assert.equal((await owner.call('GET', `/api/clients/${clientId}`)).statusCode, 404);
    assert.equal((await owner.call('GET', `/api/reports/${reportId}/file`)).statusCode, 404);
    assert.equal((await owner.call('GET', `/api/qeeg/${fileId}/file`)).statusCode, 404);
    const after = (await owner.call('GET', '/api/panel')).json();
    assert.deepEqual(after.clients.map((c) => c.id), [keepId], 'the other client is untouched');
    assert.equal(after.alerts.length, 0, 'the alert leaves with the client');
    assert.deepEqual(after.deleted.map((c) => c.id), [clientId]);
    assert.equal((await device().call('GET', '/api/stats')).json().total, 1);
    assert.equal(existsSync(path.join(dir, 'uploads', String(clientId))), true);
    assert.equal(existsSync(path.join(dir, 'reports', String(clientId))), true);

    // Only the owner can restore it, and everything comes back.
    assert.equal((await other.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 404);
    assert.equal((await device().call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 401);
    assert.equal((await owner.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 200);
    assert.equal((await owner.call('GET', `/api/reports/${reportId}/file`)).statusCode, 200);
    assert.equal((await owner.call('GET', '/api/panel')).json().alerts.length, 1);
    assert.equal((await device().call('GET', '/api/stats')).json().total, 2);
    assert.equal((await owner.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 404, 'not deleted now');

    // While it waits, its code is free for a new client, and restoring then has to refuse.
    await owner.call('DELETE', `/api/clients/${clientId}`, { pin: '4321' });
    await submit(device(), 'gad7', intake(ids[0], 'GONE-1', { fullName: 'Second Person' }), gadAnswers(0));
    const panel2 = (await owner.call('GET', '/api/panel')).json();
    const newId = panel2.clients.find((c) => c.clientCode === 'GONE-1').id;
    assert.ok(newId > clientId, 'a new client never takes an old ID');
    assert.equal((await owner.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 409);

    // Nothing goes before day 15. After that, it is removed everywhere.
    const DAY = 86400000;
    assert.deepEqual(local.purgeDeleted(Date.now() + 14 * DAY), { clients: 0, files: 0 });
    assert.equal(existsSync(path.join(dir, 'uploads', String(clientId))), true);
    assert.deepEqual(local.purgeDeleted(Date.now() + 16 * DAY), { clients: 1, files: 0 });
    const final = (await owner.call('GET', '/api/panel')).json();
    assert.deepEqual(final.deleted, []);
    assert.deepEqual(final.clients.map((c) => c.id).sort(), [keepId, newId].sort(), 'other clients are untouched');
    assert.equal((await owner.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 404);
    assert.equal(existsSync(path.join(dir, 'uploads', String(clientId))), false);
    assert.equal(existsSync(path.join(dir, 'reports', String(clientId))), false);

    // The name and notes must be gone from the database files too, not just hidden.
    for (const name of ['portal.sqlite', 'portal.sqlite-wal']) {
      const file = path.join(dir, name);
      if (!existsSync(file)) continue;
      const raw = readFileSync(file).toString('latin1');
      assert.ok(!raw.includes('UNIQUE-DELETED'), `deleted text remains in ${name}`);
    }
  } finally {
    app = saved;
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Runs a test against its own app and data folder, with a master key already set. */
async function withOwnApp(name, testKey, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), `portal-${name}-`));
  const setup = openDatabase(path.join(dir, 'portal.sqlite'), []);
  if (testKey) await saveMasterKey(setup, testKey, 4);
  setup.close();
  // That first open marked seeding as done, so this removes the mark to get the usual therapists.
  const reset = new (await import('node:sqlite')).DatabaseSync(path.join(dir, 'portal.sqlite'));
  reset.exec("DELETE FROM settings WHERE key = 'therapists_seeded'");
  reset.close();
  let local = await buildApp({ dataDir: dir, secureCookies: true, bcryptRounds: 4 });
  const saved = app;
  app = local;
  try {
    await fn({
      dir,
      restart: async () => {
        await local.close();
        local = await buildApp({ dataDir: dir, secureCookies: true, bcryptRounds: 4 });
        app = local;
      },
      purge: (at) => local.purgeDeleted(at),
    });
  } finally {
    app = saved;
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a deleted QEEG file waits 15 days, can be restored, and stops being the baseline', async () => {
  await withOwnApp('qeeg', null, async ({ dir, purge }) => {
    const id = (await device().call('GET', '/api/therapists')).json().therapists[0].id;
    const t = device();
    await enter(t, id, '4321', '4321');
    const clientId = (await t.call('POST', '/api/clients', { fullName: 'Q Client', age: 40, sex: 'Other', clientCode: 'Q-1' })).json().id;
    const up = multipartBody(await sourcePdf(2));
    const fileId = (await t.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
    await t.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
    const folder = path.join(dir, 'uploads', String(clientId));
    assert.equal(readdirSync(folder).length, 1);

    assert.equal((await t.call('DELETE', `/api/qeeg/${fileId}`)).statusCode, 200);
    const detail = (await t.call('GET', `/api/clients/${clientId}`)).json();
    assert.deepEqual(detail.qeegFiles, []);
    assert.equal(detail.deletedQeegFiles[0].id, fileId);
    assert.equal(detail.retentionDays, 15);
    assert.equal(readdirSync(folder).length, 1, 'the file stays on disk while it waits');
    assert.equal((await t.call('GET', `/api/qeeg/${fileId}/file`)).statusCode, 404);
    assert.equal((await t.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true })).statusCode, 404);
    assert.equal((await t.call('DELETE', `/api/qeeg/${fileId}`)).statusCode, 404);

    // Restored files come back without baseline status, so the report cannot use one unconfirmed.
    assert.equal((await t.call('POST', `/api/qeeg/${fileId}/restore`, {})).statusCode, 200);
    assert.equal((await t.call('POST', `/api/qeeg/${fileId}/restore`, {})).statusCode, 404);
    const restored = (await t.call('GET', `/api/clients/${clientId}`)).json();
    assert.equal(restored.qeegFiles[0].is_baseline, 0);
    assert.equal((await t.call('GET', `/api/qeeg/${fileId}/file`)).statusCode, 200);

    await t.call('DELETE', `/api/qeeg/${fileId}`);
    assert.deepEqual(purge(Date.now() + 14 * 86400000), { clients: 0, files: 0 });
    assert.deepEqual(purge(Date.now() + 16 * 86400000), { clients: 0, files: 1 });
    assert.equal(readdirSync(folder).length, 0, 'the file is gone');
    const final = (await t.call('GET', `/api/clients/${clientId}`));
    assert.equal(final.statusCode, 200, 'the client stays');
    assert.deepEqual(final.json().deletedQeegFiles, []);
  });
});

test('administration needs the master key, and can rename and delete therapists', async () => {
  const testKey = 'test-master-key-value';
  await withOwnApp('admin', testKey, async ({ restart }) => {
    const list = async () => (await device().call('GET', '/api/therapists')).json().therapists;
    const [first, second] = await list();
    const stranger = device();
    const owner = device();
    const colleague = device();
    await enter(owner, first.id, '4321', '4321');
    await enter(colleague, second.id, '8765', '8765');

    // --- Nothing is reachable without the key, including with a therapist's session.
    for (const d of [stranger, owner]) {
      assert.equal((await d.call('GET', '/api/admin/overview')).statusCode, 401);
      assert.equal((await d.call('PATCH', `/api/admin/therapists/${first.id}`, { name: 'Hacked' })).statusCode, 401);
      assert.equal((await d.call('DELETE', `/api/admin/therapists/${first.id}`, {})).statusCode, 401);
      assert.equal((await d.call('POST', '/api/admin/clients/1/assign', { therapistId: first.id })).statusCode, 401);
      assert.equal((await d.call('POST', '/api/admin/clients/1/restore', {})).statusCode, 401);
    }
    assert.equal((await stranger.call('POST', '/api/admin/enter', { masterKey: 'wrong-key-value' })).statusCode, 401);
    assert.equal((await stranger.call('GET', '/api/admin/overview')).statusCode, 401);

    const admin = device();
    const opened = await admin.call('POST', '/api/admin/enter', { masterKey: testKey });
    assert.equal(opened.statusCode, 200);
    const adminCookie = opened.cookies.find((c) => c.name === 'portal_admin');
    assert.equal(adminCookie.httpOnly, true);
    assert.equal(adminCookie.secure, true);
    assert.equal(adminCookie.sameSite, 'Strict');
    assert.equal((await admin.call('GET', '/api/panel')).statusCode, 401, 'the admin session gives no therapist access');

    // --- Renaming keeps the PIN and the cases.
    const rename = (id, name) => admin.call('PATCH', `/api/admin/therapists/${id}`, { name });
    assert.equal((await rename(first.id, '   ')).statusCode, 400);
    assert.equal((await rename(first.id, second.name.toUpperCase())).statusCode, 409, 'names stay unique');
    assert.equal((await rename(99999, 'Nobody')).statusCode, 404);
    assert.equal((await rename(first.id, '  New Name  ')).statusCode, 200);
    assert.equal((await list()).find((t) => t.id === first.id).name, 'New Name');
    assert.equal((await rename(first.id, 'new name')).statusCode, 200, 'a therapist can change the case of their own name');
    assert.equal((await rename(first.id, 'New Name')).statusCode, 200);
    assert.equal((await owner.call('GET', '/api/auth/session')).json().therapist.name, 'New Name');
    assert.equal((await enter(device(), first.id, '4321')).statusCode, 200);

    // --- Cases of a deleted therapist are kept as unassigned, including those waiting to be purged.
    await submit(device(), 'asq', intake(first.id, 'CASE-A', { fullName: 'Alert Client' }), { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
    await submit(device(), 'gad7', intake(first.id, 'SAME', { fullName: 'First Same' }), gadAnswers(1));
    await submit(device(), 'gad7', intake(first.id, 'BIN-1', { fullName: 'Binned Client' }), gadAnswers(1));
    await submit(device(), 'gad7', intake(second.id, 'SAME', { fullName: 'Second Same' }), gadAnswers(1));
    const clients = (await owner.call('GET', '/api/panel')).json().clients;
    const idOf = (code) => clients.find((c) => c.clientCode === code).id;
    await owner.call('DELETE', `/api/clients/${idOf('BIN-1')}`, { pin: '4321' });

    const before = (await admin.call('GET', '/api/admin/overview')).json();
    const row = before.therapists.find((t) => t.id === first.id);
    assert.equal(row.clientCount, 2, 'the holding area is not counted');
    assert.equal(row.openAlerts, 1);
    assert.ok(!JSON.stringify(row).includes('pin_hash'), 'the hash is never sent');
    const totalBefore = (await device().call('GET', '/api/stats')).json().total;

    const deleted = await admin.call('DELETE', `/api/admin/therapists/${first.id}`, {});
    assert.deepEqual(deleted.json(), { deleted: true, moved: 3 });
    assert.equal((await admin.call('DELETE', `/api/admin/therapists/${first.id}`, {})).statusCode, 404);
    assert.equal((await owner.call('GET', '/api/panel')).statusCode, 401, 'their session ended');
    assert.equal((await enter(device(), first.id, '4321')).statusCode, 400, 'they cannot sign in');
    assert.ok(!(await list()).some((t) => t.id === first.id));
    assert.equal((await device().call('GET', '/api/stats')).json().total, totalBefore, 'their cases still count');

    const after = (await admin.call('GET', '/api/admin/overview')).json();
    assert.deepEqual(after.unassigned.map((c) => c.clientCode).sort(), ['CASE-A', 'SAME']);
    assert.equal(after.unassigned.find((c) => c.clientCode === 'CASE-A').formerTherapist, 'New Name');
    assert.equal(after.unassigned.find((c) => c.clientCode === 'CASE-A').openAlerts, 1, 'the alert stays visible');
    assert.deepEqual(after.deletedUnassigned.map((c) => c.clientCode), ['BIN-1']);
    assert.ok(after.deletedUnassigned[0].purgeAt);

    // Other therapists cannot see unassigned cases, so isolation still holds.
    const colleaguePanel = (await colleague.call('GET', '/api/panel')).json();
    assert.deepEqual(colleaguePanel.clients.map((c) => c.clientCode), ['SAME']);
    assert.equal((await colleague.call('GET', `/api/clients/${idOf('CASE-A')}`)).statusCode, 404);

    // --- Assigning opens the case to the chosen therapist, unless the code would clash.
    const assign = (clientId, therapistId) => admin.call('POST', `/api/admin/clients/${clientId}/assign`, { therapistId });
    assert.equal((await assign(idOf('SAME'), second.id)).statusCode, 409);
    assert.equal((await assign(idOf('CASE-A'), 99999)).statusCode, 400);
    assert.equal((await assign(99999, second.id)).statusCode, 404);
    assert.equal((await assign(idOf('CASE-A'), second.id)).statusCode, 200);
    assert.equal((await assign(idOf('CASE-A'), second.id)).statusCode, 404, 'no longer unassigned');
    const opened2 = await colleague.call('GET', `/api/clients/${idOf('CASE-A')}`);
    assert.equal(opened2.statusCode, 200);
    assert.equal(opened2.json().results.length, 1);
    assert.equal(opened2.json().alerts.length, 1, 'the new therapist sees the alert');
    assert.equal((await colleague.call('GET', '/api/panel')).json().alerts.length, 1);

    // Two deleted therapists can leave cases with the same code.
    assert.equal((await admin.call('DELETE', `/api/admin/therapists/${second.id}`, {})).statusCode, 200);
    const both = (await admin.call('GET', '/api/admin/overview')).json();
    assert.equal(both.unassigned.filter((c) => c.clientCode === 'SAME').length, 2);

    // A deleted case comes back as unassigned.
    assert.equal((await admin.call('POST', `/api/admin/clients/${idOf('CASE-A')}/restore`, {})).statusCode, 404);
    assert.equal((await admin.call('POST', `/api/admin/clients/${idOf('BIN-1')}/restore`, {})).statusCode, 200);
    const restored = (await admin.call('GET', '/api/admin/overview')).json();
    assert.ok(restored.unassigned.some((c) => c.clientCode === 'BIN-1'));
    assert.deepEqual(restored.deletedUnassigned, []);

    // --- Locking ends access.
    await admin.call('POST', '/api/admin/lock', {});
    assert.equal((await admin.call('GET', '/api/admin/overview')).statusCode, 401);

    // --- A restart does not bring back deleted or old names, and deleted IDs are not reused.
    await restart();
    const names = (await list()).map((t) => t.name);
    assert.ok(!names.includes(first.name) && !names.includes(second.name), names.join());
    const added = await device().call('POST', '/api/therapists', { name: 'Brand New' });
    assert.ok(added.json().id > Math.max(first.id, second.id, ...(await list()).filter((t) => t.name !== 'Brand New').map((t) => t.id)));
  });
});

test('Delete now skips the holding period, but only for items already deleted', async () => {
  const testKey = 'test-master-key-value';
  await withOwnApp('erase', testKey, async ({ dir }) => {
    const [first, second] = (await device().call('GET', '/api/therapists')).json().therapists;
    const owner = device();
    const other = device();
    await enter(owner, first.id, '4321', '4321');
    await enter(other, second.id, '8765', '8765');
    const rawDb = () => ['portal.sqlite', 'portal.sqlite-wal']
      .filter((name) => existsSync(path.join(dir, name)))
      .map((name) => readFileSync(path.join(dir, name)).toString('latin1')).join('');

    // --- A client: must be in Recently deleted, and the PIN is required.
    await submit(device(), 'gad7', intake(first.id, 'ERASE-1', { fullName: 'ERASE-NAME-MARKER' }), gadAnswers(1));
    await submit(device(), 'gad7', intake(first.id, 'KEEP-1', { fullName: 'Keep Client' }), gadAnswers(1));
    const clients = (await owner.call('GET', '/api/panel')).json().clients;
    const clientId = clients.find((c) => c.clientCode === 'ERASE-1').id;
    const up = multipartBody(await sourcePdf(2));
    const fileId = (await owner.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
    await owner.call('POST', `/api/clients/${clientId}/report`, {});

    const eraseClient = (d, pin) => d.call('POST', `/api/clients/${clientId}/erase`, { pin });
    assert.equal((await eraseClient(owner, '4321')).statusCode, 404, 'an active client cannot be erased directly');
    await owner.call('DELETE', `/api/clients/${clientId}`, { pin: '4321' });
    assert.equal((await eraseClient(device(), '4321')).statusCode, 401);
    assert.equal((await eraseClient(other, '8765')).statusCode, 404, 'another therapist cannot reach it');
    assert.equal((await eraseClient(owner, '0000')).statusCode, 403, 'a wrong PIN does not sign the therapist out');
    assert.equal((await owner.call('GET', '/api/panel')).statusCode, 200);
    assert.equal((await owner.call('GET', '/api/panel')).json().deleted.length, 1, 'a wrong PIN removes nothing');
    assert.equal(existsSync(path.join(dir, 'uploads', String(clientId))), true);

    assert.equal((await eraseClient(owner, '4321')).statusCode, 200);
    const panel = (await owner.call('GET', '/api/panel')).json();
    assert.deepEqual(panel.deleted, []);
    assert.deepEqual(panel.clients.map((c) => c.clientCode), ['KEEP-1'], 'other clients are untouched');
    assert.equal((await owner.call('POST', `/api/clients/${clientId}/restore`, {})).statusCode, 404, 'it cannot come back');
    assert.equal((await owner.call('GET', `/api/qeeg/${fileId}/file`)).statusCode, 404);
    assert.equal(existsSync(path.join(dir, 'uploads', String(clientId))), false);
    assert.equal(existsSync(path.join(dir, 'reports', String(clientId))), false);
    assert.ok(!rawDb().includes('ERASE-NAME-MARKER'), 'gone from the database files too');

    // --- A QEEG file: same rules, and the client stays.
    const keepId = panel.clients[0].id;
    const up2 = multipartBody(await sourcePdf(2));
    const keptFile = (await owner.call('POST', `/api/clients/${keepId}/qeeg`, up2.body, up2.headers)).json().id;
    const eraseFile = (d, pin) => d.call('POST', `/api/qeeg/${keptFile}/erase`, { pin });
    assert.equal((await eraseFile(owner, '4321')).statusCode, 404, 'an active file cannot be erased directly');
    await owner.call('DELETE', `/api/qeeg/${keptFile}`);
    assert.equal((await eraseFile(other, '8765')).statusCode, 404);
    assert.equal((await eraseFile(owner, '0000')).statusCode, 403);
    assert.equal(readdirSync(path.join(dir, 'uploads', String(keepId))).length, 1);
    assert.equal((await eraseFile(owner, '4321')).statusCode, 200);
    assert.equal(readdirSync(path.join(dir, 'uploads', String(keepId))).length, 0);
    const detail = (await owner.call('GET', `/api/clients/${keepId}`));
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().deletedQeegFiles, []);

    // --- Administration: for deleted cases left by a deleted therapist.
    await submit(device(), 'gad7', intake(second.id, 'ADMIN-1'), gadAnswers(1));
    await submit(device(), 'gad7', intake(second.id, 'ADMIN-2'), gadAnswers(1));
    const theirs = (await other.call('GET', '/api/panel')).json().clients;
    const binned = theirs.find((c) => c.clientCode === 'ADMIN-1').id;
    const active = theirs.find((c) => c.clientCode === 'ADMIN-2').id;
    await other.call('DELETE', `/api/clients/${binned}`, { pin: '8765' });
    const admin = device();
    await admin.call('POST', '/api/admin/enter', { masterKey: testKey });
    await admin.call('DELETE', `/api/admin/therapists/${second.id}`, {});
    assert.equal((await device().call('POST', `/api/admin/clients/${binned}/erase`, {})).statusCode, 401);
    assert.equal((await owner.call('POST', `/api/admin/clients/${binned}/erase`, {})).statusCode, 401, 'a therapist session is not enough');
    assert.equal((await admin.call('POST', `/api/admin/clients/${active}/erase`, {})).statusCode, 404, 'an unassigned active case is protected');
    assert.equal((await admin.call('POST', `/api/admin/clients/${keepId}/erase`, {})).statusCode, 404, 'a therapist\'s case is out of reach');
    assert.equal((await admin.call('POST', `/api/admin/clients/${binned}/erase`, {})).statusCode, 200);
    const overview = (await admin.call('GET', '/api/admin/overview')).json();
    assert.deepEqual(overview.deletedUnassigned, []);
    assert.deepEqual(overview.unassigned.map((c) => c.id), [active]);
  });
});

test('questionnaires can be exported with their answers, and only by the assigned therapist', async () => {
  await withOwnApp('export', null, async ({ dir }) => {
    const [first, second] = (await device().call('GET', '/api/therapists')).json().therapists;
    const owner = device();
    const other = device();
    await enter(owner, first.id, '4321', '4321');
    await enter(other, second.id, '8765', '8765');
    const person = intake(first.id, 'EXP-1', { fullName: 'Export Client', sex: 'Male' });
    await submit(device(), 'gad7', person, gadAnswers(1));
    await submit(device(), 'gad7', person, gadAnswers(2));
    await submit(device(), 'phq15', person, Object.fromEntries(Array.from({ length: 15 }, (_, i) => [i + 1, 0])));
    const clientId = (await owner.call('POST', '/api/clients', { fullName: 'Empty Client', age: 20, sex: 'Other', clientCode: 'EXP-EMPTY' })).json().id;
    const panel = (await owner.call('GET', '/api/panel')).json();
    const exportId = panel.clients.find((c) => c.clientCode === 'EXP-1').id;
    const results = (await owner.call('GET', `/api/clients/${exportId}`)).json().results;
    const [firstGad, secondGad] = results.filter((r) => r.instrumentId === 'gad7');
    const pages = async (res) => (await pdfText(res.rawPayload)).join(' ').replace(/\s+/g, ' ');
    const gad = getInstrument('gad7');
    const question = gad.sections[0].items[0];
    const options = content.optionSets[question.optionSet ?? gad.sections[0].optionSet];

    // --- One administration, in English.
    const single = await owner.call('GET', `/api/results/${firstGad.id}/questionnaire`);
    assert.equal(single.statusCode, 200);
    assert.equal(single.headers['content-type'], 'application/pdf');
    const text = await pages(single);
    assert.ok(text.includes('Export Client'));
    assert.ok(text.includes(question.text.replace(/\s+/g, ' ')), 'the question is printed');
    assert.ok(text.includes(options.find((o) => o.value === 1).label), 'the chosen answer is printed');
    assert.ok(!text.includes(options.find((o) => o.value === 3).label), 'answers not chosen are not printed');
    assert.ok(text.includes('GAD-7 total'), 'the score is printed');
    assert.ok(!text.includes('PHQ-15'), 'other tests are left out');

    // --- The same one in Georgian.
    const georgian = await pages(await owner.call('GET', `/api/results/${firstGad.id}/questionnaire?language=ka`));
    assert.ok(georgian.includes(question.textKa.replace(/\s+/g, ' ')), 'the Georgian question is printed');
    assert.ok(georgian.includes(options.find((o) => o.value === 1).labelKa));
    assert.ok(georgian.includes('კითხვარის პასუხები'));
    assert.ok(georgian.includes('ინგლისურ ფორმაზე'), 'it says the form was completed in English');
    assert.ok(!georgian.includes(question.text.replace(/\s+/g, ' ')));
    // An unknown language falls back to English.
    assert.ok((await pages(await owner.call('GET', `/api/results/${firstGad.id}/questionnaire?language=fr`))).includes('Questionnaire Responses'));

    // --- All of a client's: every administration, grouped by test, with questions that did not apply marked.
    const all = await owner.call('GET', `/api/clients/${exportId}/questionnaires`);
    assert.equal(all.statusCode, 200);
    const allPages = await pdfText(all.rawPayload);
    const allText = allPages.join(' ').replace(/\s+/g, ' ');
    assert.equal((allText.match(/GAD-7 total/g) ?? []).length, 2, 'both administrations are printed');
    assert.ok(allText.indexOf('GAD-7') < allText.indexOf('PHQ-15'), 'in the usual test order');
    assert.ok(allText.includes('Not applicable'), 'PHQ-15 item 4 for a male client');

    // --- Isolation and state.
    for (const url of [`/api/results/${firstGad.id}/questionnaire`, `/api/clients/${exportId}/questionnaires`]) {
      assert.equal((await device().call('GET', url)).statusCode, 401);
      assert.equal((await other.call('GET', url)).statusCode, 404);
    }
    assert.equal((await owner.call('GET', `/api/clients/${clientId}/questionnaires`)).statusCode, 409, 'nothing to export');
    assert.equal((await owner.call('GET', `/api/results/${secondGad.id}/questionnaire`)).statusCode, 200);

    // --- Exports are not kept.
    assert.deepEqual((await owner.call('GET', `/api/clients/${exportId}`)).json().reports, []);
    assert.deepEqual(readdirSync(path.join(dir, 'reports')), []);

    // --- A deleted client's answers cannot be exported.
    await owner.call('DELETE', `/api/clients/${exportId}`, { pin: '4321' });
    assert.equal((await owner.call('GET', `/api/clients/${exportId}/questionnaires`)).statusCode, 404);
    assert.equal((await owner.call('GET', `/api/results/${firstGad.id}/questionnaire`)).statusCode, 404);
  });
});

test('business analytics has its own passcode and reaches nothing else', async () => {
  const masterKey = 'test-master-key-value';
  const passcode = 'test-business-passcode';
  await withOwnApp('bizlogin', masterKey, async ({ dir }) => {
    const [first] = (await device().call('GET', '/api/therapists')).json().therapists;
    const therapist = device();
    await enter(therapist, first.id, '4321', '4321');
    const admin = device();
    await admin.call('POST', '/api/admin/enter', { masterKey });

    // --- Refused until a passcode is set, and only Administration can set one.
    const open = (d, value) => d.call('POST', '/api/business/enter', { passcode: value });
    assert.equal((await open(device(), passcode)).statusCode, 409);
    const setPasscode = (d, value, confirm = value) => d.call('POST', '/api/admin/business-login', { passcode: value, confirm });
    assert.equal((await setPasscode(device(), passcode)).statusCode, 401);
    assert.equal((await setPasscode(therapist, passcode)).statusCode, 401);
    assert.equal((await setPasscode(admin, 'short')).statusCode, 400);
    assert.equal((await setPasscode(admin, passcode, 'different-value')).statusCode, 400);
    assert.equal((await setPasscode(admin, masterKey)).statusCode, 400, 'it cannot be the master key');
    assert.equal((await admin.call('GET', '/api/admin/overview')).json().businessLoginSet, false);
    assert.equal((await setPasscode(admin, passcode)).statusCode, 200);
    assert.equal((await admin.call('GET', '/api/admin/overview')).json().businessLoginSet, true);
    for (const name of ['portal.sqlite', 'portal.sqlite-wal']) {
      assert.ok(!readFileSync(path.join(dir, name)).toString('latin1').includes(passcode), `plain passcode in ${name}`);
    }

    // --- Other logins do not open analytics.
    const urls = ['/api/business/overview', '/api/business/export/summary', '/api/business/export/results'];
    for (const d of [device(), therapist, admin]) {
      for (const url of urls) assert.equal((await d.call('GET', url)).statusCode, 401, url);
    }
    assert.equal((await open(device(), masterKey)).statusCode, 401, 'the master key is not the passcode');

    // --- The passcode opens analytics and nothing else.
    const biz = device();
    const opened = await open(biz, passcode);
    assert.equal(opened.statusCode, 200);
    const cookie = opened.cookies.find((c) => c.name === 'portal_business');
    assert.equal(cookie.httpOnly, true);
    assert.equal(cookie.secure, true);
    assert.equal(cookie.sameSite, 'Strict');
    assert.equal((await biz.call('GET', '/api/business/overview')).statusCode, 200);
    assert.equal((await biz.call('GET', '/api/panel')).statusCode, 401);
    assert.equal((await biz.call('GET', '/api/admin/overview')).statusCode, 401);
    assert.equal((await biz.call('GET', '/api/clients/1')).statusCode, 401);

    // --- A new passcode signs out existing sessions; locking ends access.
    assert.equal((await setPasscode(admin, 'second-business-passcode')).statusCode, 200);
    assert.equal((await biz.call('GET', '/api/business/overview')).statusCode, 401);
    assert.equal((await open(device(), passcode)).statusCode, 401);
    assert.equal((await open(biz, 'second-business-passcode')).statusCode, 200);
    assert.equal((await biz.call('GET', '/api/business/session')).json().active, true);
    await biz.call('POST', '/api/business/lock', {});
    assert.equal((await biz.call('GET', '/api/business/overview')).statusCode, 401);
  });
});

test('business analytics reports outcomes and hides small groups', async () => {
  const masterKey = 'test-master-key-value';
  const passcode = 'test-business-passcode';
  await withOwnApp('bizdata', masterKey, async ({ dir }) => {
    const [first, second] = (await device().call('GET', '/api/therapists')).json().therapists;
    const admin = device();
    await admin.call('POST', '/api/admin/enter', { masterKey });
    await admin.call('POST', '/api/admin/business-login', { passcode, confirm: passcode });
    const biz = device();
    await biz.call('POST', '/api/business/enter', { passcode });
    const overview = async (period = 'all') => (await biz.call('GET', `/api/business/overview?period=${period}`)).json();
    const owner = device();
    await enter(owner, first.id, '4321', '4321');

    // --- An empty portal shows zeros, and the row export is refused.
    const empty = await overview();
    assert.equal(empty.activity.totalClients, 0);
    assert.equal(empty.rowExportAvailable, false);
    assert.deepEqual(empty.outcomes.rows, []);
    assert.equal((await biz.call('GET', '/api/business/export/results')).statusCode, 409);

    // --- A few clients: activity counts show, but anything about the clients themselves does not.
    const mark = (n) => `SECRETNAME${n}`;
    const person = (n, overrides = {}) => intake(first.id, `SECRETCODE${n}`, { fullName: mark(n), age: 30, sex: 'Female', ...overrides });
    await submit(device(), 'gad7', person(1), gadAnswers(3));
    await submit(device(), 'gad7', person(1), gadAnswers(1));
    await submit(device(), 'asq', person(2), { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
    const few = await overview();
    assert.equal(few.activity.totalClients, 2);
    assert.equal(few.activity.testsCompleted, 3);
    assert.equal(few.activity.bySex.find((r) => r.label === 'Female').count, null, 'a small group is hidden');
    assert.equal(few.activity.bySex.find((r) => r.label === 'Male').count, 0, 'an empty group stays visible');
    assert.equal(few.safety.asqAcute, null);
    assert.equal(few.safety.alertsOpen, null, 'hidden, but still different from zero');
    assert.equal(few.outcomes.pairedClients, null);
    assert.equal(few.outcomes.rows[0].pairs, null);
    assert.equal(few.outcomes.rows[0].preMean, undefined, 'no figures for a small group');
    assert.equal(few.caseMix.find((r) => r.code === 'GAD-7').zones.yellow, null, 'a total of 7 is in the yellow zone');

    // --- Enough clients: the figures appear and add up. Seven improve from 21 to 7, one worsens.
    for (let n = 3; n <= 9; n++) {
      await submit(device(), 'gad7', person(n), gadAnswers(3));
      await submit(device(), 'gad7', person(n), gadAnswers(1));
    }
    await submit(device(), 'gad7', person(10, { sex: 'Male', age: 70 }), gadAnswers(0));
    await submit(device(), 'gad7', person(10, { sex: 'Male', age: 70 }), gadAnswers(2));
    const bns = (low) => Object.fromEntries(Array.from({ length: 15 }, (_, i) => [i + 1, low]));
    for (let n = 3; n <= 7; n++) {
      await submit(device(), 'bns', person(n), bns(2));
      await submit(device(), 'bns', person(n), bns(9));
      // Raw item scores: 0 everywhere is the lowest self-esteem and 3 the highest.
      const esteem = (v) => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, v]));
      assert.equal((await submit(device(), 'rses', person(n), esteem(0))).statusCode, 200);
      assert.equal((await submit(device(), 'rses', person(n), esteem(3))).statusCode, 200);
      const interview = { riskSuicidal: 0, riskHomicidal: 0, complaint: 'SECRETCOMPLAINT', bioSleep: 1, 'bioSleep.note': 'SECRETSLEEP' };
      assert.equal((await submit(device(), n % 2 ? 'interview-general' : 'interview-sport', person(n), interview)).statusCode, 200);
    }
    const full = await overview();
    const gad = full.outcomes.rows.find((r) => r.code === 'GAD-7');
    // Eight clients at 21 to 7 (clients 1, 3-9) and one at 0 to 14 (client 10).
    assert.equal(gad.pairs, 9);
    assert.equal(gad.preMean, round2((8 * 21 + 0) / 9));
    assert.equal(gad.postMean, round2((8 * 7 + 14) / 9));
    assert.equal(gad.improvedPct, 89);
    assert.equal(gad.worsenedPct, 11);
    assert.equal(gad.unchangedPct, 0);
    assert.equal(gad.higherIsBetter, false);
    assert.equal(gad.clinicalAtPre, 8);
    assert.equal(gad.leftClinicalPct, 100);
    const needs = full.outcomes.rows.find((r) => r.label === 'Survival');
    assert.equal(needs.higherIsBetter, true, 'Basic Needs runs the other way');
    assert.equal(needs.improvedPct, 100, 'a higher Basic Needs score counts as better');
    assert.equal(needs.leftClinicalPct, 100, 'red zone at Pre, green at Post');
    const esteemRow = full.outcomes.rows.find((r) => r.code === 'RSES');
    assert.equal(esteemRow.higherIsBetter, true, 'RSES runs the other way too');
    assert.equal(esteemRow.clinicalAtPre, 5, 'a score below the cut-off is the clinical range');
    assert.equal(esteemRow.leftClinicalPct, 100);
    assert.equal(full.outcomes.pairedClients, 9);

    // The one hidden zone cell cannot be worked out, because the next smallest is hidden with it.
    const mix = full.caseMix.find((r) => r.code === 'GAD-7');
    assert.equal(mix.clients, 9);
    assert.equal(full.activity.caseload.find((r) => r.label === first.name).clients, 10);
    assert.equal(full.activity.caseload.find((r) => r.label === second.name).clients, 0);
    assert.equal(full.coOccurrence.length, 0);

    // --- No client details anywhere in the page data, or in either file.
    const summaryRes = await biz.call('GET', '/api/business/export/summary?period=all');
    const rowsRes = await biz.call('GET', '/api/business/export/results');
    assert.equal(rowsRes.statusCode, 200);
    assert.match(rowsRes.headers['content-type'], /text\/csv/);
    assert.match(rowsRes.headers['content-disposition'], /^attachment/);
    assert.equal(rowsRes.headers['cache-control'], 'no-store');
    await owner.call('PUT', `/api/clients/${(await owner.call('GET', '/api/panel')).json().clients[0].id}/assessment`, { text: 'SECRETNOTE' });
    const pageText = JSON.stringify(await overview());
    for (const text of [pageText, summaryRes.body, rowsRes.body, (await biz.call('GET', '/api/business/export/results')).body]) {
      assert.ok(!text.includes('SECRET'), 'no name, code, or note');
      assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(text.replace(/"generatedAt":"[^"]+"/, '')), 'no exact timestamps');
    }

    // --- The row export: reference numbers, months, no suicide screens, rare groups blanked.
    assert.ok(rowsRes.body.startsWith('﻿'), 'Excel reads it as UTF-8');
    const lines = rowsRes.body.replace('﻿', '').trim().split('\r\n').map((l) => l.split(','));
    const [header, ...data] = lines;
    const column = (name) => header.indexOf(name);
    assert.deepEqual(header.slice(0, 4), ['client_ref', 'age_band', 'sex', 'test']);
    assert.ok(data.every((row) => /^C[0-9a-f]{12}$/.test(row[column('client_ref')])));
    assert.ok(data.every((row) => /^\d{4}-\d{2}$/.test(row[column('month')])));
    assert.ok(!data.some((row) => row[column('test')] === 'asQ'), 'suicide screens stay out of row data');
    assert.ok(!data.some((row) => /Interview/.test(row[column('test')])), 'interviews stay out of row data');
    assert.ok(data.some((row) => row[column('test')] === 'RSES'));
    assert.equal(new Set(data.map((row) => row[column('client_ref')])).size, 9);
    const rare = data.filter((row) => row[column('score')] === '0' && row[column('test')] === 'GAD-7');
    assert.ok(rare.length >= 1);
    assert.ok(rare.every((row) => row[column('age_band')] === '' && row[column('sex')] === ''), 'one 65+ male is blanked');
    assert.ok(data.some((row) => row[column('age_band')] === '25-34' && row[column('sex')] === 'Female'), 'common groups stay');
    // The same client keeps the same reference in the next export, but it is not their code.
    const again = (await biz.call('GET', '/api/business/export/results')).body;
    assert.equal(again.split('\r\n')[1].split(',')[0], data[0][column('client_ref')]);

    // --- Summary file: hidden groups stay hidden.
    assert.ok(summaryRes.body.includes('Fewer than 5'));
    assert.ok(!summaryRes.body.includes('null'));

    // --- Period filter, using a test backdated by 60 days.
    const { DatabaseSync } = await import('node:sqlite');
    const backdate = new DatabaseSync(path.join(dir, 'portal.sqlite'));
    const sixtyDaysAgo = new Date(Date.now() - 60 * 86400000).toISOString();
    backdate.prepare("UPDATE results SET submitted_at = ? WHERE instrument_id = 'bns'").run(sixtyDaysAgo);
    const firstResult = new Date(Date.now() - 40 * 86400000).toISOString();
    backdate.prepare("UPDATE results SET submitted_at = ? WHERE instrument_id = 'gad7' AND phase = 'pre'").run(firstResult);
    backdate.close();
    const recent = await overview('30d');
    assert.equal(recent.period, '30d');
    assert.ok(!recent.caseMix.some((r) => r.code === 'Basic Needs Scale'), 'older tests leave the period');
    assert.ok(recent.activity.testsCompleted < full.activity.testsCompleted);
    assert.ok((await overview('90d')).caseMix.some((r) => r.code === 'Basic Needs Scale'));
    assert.equal((await overview('nonsense')).period, '12m', 'an unknown period falls back');
    // Everyone tested over 30 days ago has a Post. Client 2 was only screened today, so is not due yet.
    assert.equal(recent.safety.noPostAfter30Days, 0);

    // --- A deleted client leaves every figure.
    const clients = (await owner.call('GET', '/api/panel')).json().clients;
    await owner.call('DELETE', `/api/clients/${clients[0].id}`, { pin: '4321' });
    assert.equal((await overview()).activity.totalClients, full.activity.totalClients - 1);
  });
});

test('protecting small groups also hides the group that would give them away', () => {
  assert.deepEqual(protect([6, 1, 0], 5), [null, null, 0], 'one hidden cell plus a known total could be subtracted');
  assert.deepEqual(protect([9, 7, 2], 5), [9, null, null]);
  assert.deepEqual(protect([2, 3, 9], 5), [null, null, 9], 'two hidden cells protect each other');
  assert.deepEqual(protect([5, 6, 7], 5), [5, 6, 7]);
  assert.deepEqual(protect([0, 0, 0], 5), [0, 0, 0]);
  assert.deepEqual(protect([3], 5), [null]);
  assert.equal(gate(0, 5), 0);
  assert.equal(gate(4, 5), null);
  assert.equal(gate(5, 5), 5);
});

test('CSV cells cannot run as formulas in Excel', () => {
  const csv = toCsv([['=1+1', '+SUM(A1)', '-3', '@x', 'plain', 'a,b', 'say "hi"', -2, 0, null]]);
  assert.equal(csv, `﻿'=1+1,'+SUM(A1),'-3,'@x,plain,"a,b","say ""hi""",-2,0,\r\n`);
});

test('a database from before unassigned cases is upgraded without losing anything', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-upgrade2-'));
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(path.join(dir, 'portal.sqlite'));
  old.exec(`
    PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
    CREATE TABLE therapists (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, title TEXT NOT NULL DEFAULT '', pin_hash TEXT,
      failed_attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE clients (id INTEGER PRIMARY KEY, therapist_id INTEGER NOT NULL REFERENCES therapists(id), client_code TEXT NOT NULL COLLATE NOCASE,
      full_name TEXT NOT NULL, age INTEGER NOT NULL, sex TEXT NOT NULL, assessment_text TEXT NOT NULL DEFAULT '', assessment_updated_at TEXT,
      created_at TEXT NOT NULL, UNIQUE (therapist_id, client_code));
    CREATE TABLE results (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id), instrument_id TEXT NOT NULL, phase TEXT NOT NULL,
      answers TEXT NOT NULL, scores TEXT NOT NULL, scoring_version TEXT NOT NULL, content_version TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en', submitted_at TEXT NOT NULL);
    CREATE TABLE qeeg_files (id INTEGER PRIMARY KEY, client_id INTEGER NOT NULL REFERENCES clients(id), original_name TEXT NOT NULL, stored_name TEXT NOT NULL,
      size_bytes INTEGER NOT NULL, page_count INTEGER NOT NULL, is_baseline INTEGER NOT NULL DEFAULT 0, uploaded_at TEXT NOT NULL);
    INSERT INTO therapists (id, name, pin_hash, created_at) VALUES (1, 'Davit Eradze', 'existing-hash', '2026-01-01'), (5, 'Added Later', NULL, '2026-01-02');
    INSERT INTO clients (id, therapist_id, client_code, full_name, age, sex, assessment_text, created_at)
      VALUES (7, 1, 'C-7', 'Kept Client', 30, 'Female', 'Kept text', '2026-01-03');
    INSERT INTO results (client_id, instrument_id, phase, answers, scores, scoring_version, content_version, submitted_at)
      VALUES (7, 'gad7', 'pre', '{}', '{}', 'v', 'v', '2026-01-04');
    INSERT INTO qeeg_files (client_id, original_name, stored_name, size_bytes, page_count, is_baseline, uploaded_at)
      VALUES (7, 'map.pdf', 'stored.pdf', 10, 2, 1, '2026-01-05');
  `);
  old.close();

  const upgraded = await buildApp({ dataDir: dir, bcryptRounds: 4 });
  await upgraded.close();
  // Opening it a second time must change nothing further.
  const again = await buildApp({ dataDir: dir, bcryptRounds: 4 });
  await again.close();

  const check = new DatabaseSync(path.join(dir, 'portal.sqlite'));
  const client = check.prepare('SELECT * FROM clients').get();
  assert.equal(client.id, 7);
  assert.equal(client.therapist_id, 1);
  assert.equal(client.assessment_text, 'Kept text');
  assert.equal(client.deleted_at, null);
  const therapist = check.prepare('SELECT * FROM therapists WHERE id = 1').get();
  assert.equal(therapist.pin_hash, 'existing-hash');
  assert.ok(check.prepare('SELECT 1 FROM therapists WHERE id = 5').get());
  assert.equal(check.prepare('SELECT COUNT(*) n FROM therapists').get().n, 5, 'the three missing original therapists are added once');
  assert.equal(check.prepare('SELECT is_baseline FROM qeeg_files').get().is_baseline, 1);
  assert.equal(check.prepare('SELECT deleted_at FROM qeeg_files').get().deleted_at, null);
  assert.equal(check.prepare('SELECT COUNT(*) n FROM results WHERE client_id = 7').get().n, 1);
  assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(!check.prepare("SELECT sql FROM sqlite_master WHERE name = 'results'").get().sql.includes('clients_new'));
  // Links from other tables still work: a result for a missing client is refused.
  assert.throws(() => check.exec("PRAGMA foreign_keys = ON; INSERT INTO results (client_id, instrument_id, phase, answers, scores, scoring_version, content_version, submitted_at) VALUES (999, 'gad7', 'pre', '{}', '{}', 'v', 'v', 'x')"));
  // An active therapist still cannot have two clients with one code.
  assert.throws(() => check.exec("INSERT INTO clients (therapist_id, client_code, full_name, age, sex, created_at) VALUES (1, 'c-7', 'Copy', 20, 'Male', 'x')"));
  check.close();
  rmSync(dir, { recursive: true, force: true });
});

test('the report lists scales from most to least severe', async () => {
  await withOwnApp('order', null, async () => {
    const id = (await device().call('GET', '/api/therapists')).json().therapists[0].id;
    const t = device();
    await enter(t, id, '4321', '4321');
    const person = intake(id, 'ORDER-1');
    const anon = device();
    const bns = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [i + 1, i < 3 ? 9 : i >= 12 ? 1 : 6]));
    await submit(anon, 'phq15', person, Object.fromEntries(Array.from({ length: 15 }, (_, i) => [i + 1, 0])));
    await submit(anon, 'gad7', person, gadAnswers(3));
    await submit(anon, 'bns', person, bns);
    await submit(anon, 'asq', person, { 1: 1, 2: 0, 3: 0, 4: 0, 5: 1 });
    const clientId = (await t.call('GET', '/api/panel')).json().clients[0].id;
    for (const [language, order, within] of [
      ['en', ['asQ', 'GAD-7', 'Basic Needs Scale', 'PHQ-15', 'PMQ-9', 'RIS'], ['Fun and enjoyment', 'Power and competence', 'Survival']],
      ['ka', ['asQ', 'GAD-7', 'Basic Needs Scale', 'PHQ-15', 'PMQ-9', 'RIS'], ['გართობისა', 'ძალაუფლებისა', 'გადარჩენის']],
    ]) {
      const reportId = (await t.call('POST', `/api/clients/${clientId}/report`, { language })).json().id;
      const pages = await pdfText((await t.call('GET', `/api/reports/${reportId}/file`)).rawPayload);
      const text = pages.join(' ');
      const places = order.map((code) => text.indexOf(code));
      assert.ok(places.every((p) => p >= 0), `${language}: ${places}`);
      assert.deepEqual(places, [...places].sort((a, b) => a - b), `${language} instrument order: ${places}`);
      const inner = within.map((label) => text.indexOf(label));
      assert.ok(inner.every((p) => p >= 0), `${language}: ${inner}`);
      assert.deepEqual(inner, [...inner].sort((a, b) => a - b), `${language} order within an instrument: ${inner}`);
    }
  });
});

test('PINs can be changed in the app, and reset only with the master key', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-master-'));
  const testKey = 'test-master-key-value';
  const lockout = { freeAttempts: 2, baseSeconds: 60, maxSeconds: 3600 };
  const local = await buildApp({ dataDir: dir, secureCookies: true, bcryptRounds: 4, lockout });
  const saved = app;
  app = local;
  try {
    const id = (await device().call('GET', '/api/therapists')).json().therapists[0].id;
    const first = device();
    const second = device();
    await enter(first, id, '1111', '1111');
    await enter(second, id, '1111');

    // --- Changing a PIN needs the current one and a signed-in session.
    const change = (d, currentPin, newPin, confirmPin = newPin) => d.call('POST', '/api/auth/change-pin', { currentPin, newPin, confirmPin });
    assert.equal((await change(device(), '1111', '2222')).statusCode, 401);
    assert.equal((await change(first, '1111', '12')).statusCode, 400);
    assert.equal((await change(first, '1111', '2222', '3333')).statusCode, 400);
    assert.equal((await change(first, '9999', '2222')).statusCode, 401);
    assert.equal((await first.call('GET', '/api/panel')).statusCode, 200, 'a wrong PIN leaves the session open');
    assert.equal((await change(first, '1111', '2222')).statusCode, 200);
    assert.equal((await first.call('GET', '/api/panel')).statusCode, 200, 'this device stays signed in');
    assert.equal((await second.call('GET', '/api/panel')).statusCode, 401, 'other devices are signed out');
    assert.equal((await enter(device(), id, '1111')).statusCode, 401, 'the old PIN no longer works');
    assert.equal((await enter(device(), id, '2222')).statusCode, 200);

    // --- A reset is refused until a master key has been set on the host.
    const reset = (d, masterKey, newPin = '3333', therapistId = id) =>
      d.call('POST', '/api/auth/reset-pin', { therapistId, masterKey, newPin, confirmPin: newPin });
    assert.equal((await reset(device(), testKey)).statusCode, 409);

    const pinScript = path.join(ROOT, 'scripts/pin.js');
    const runPin = (...args) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', pinScript, ...args], {
      env: { ...process.env, PORTAL_DATA_DIR: dir }, encoding: 'utf8', stdio: 'pipe',
    });
    assert.throws(() => runPin('master', 'short'), 'a short key is refused');
    assert.match(runPin('master', testKey), /Master key saved/);
    assert.match(runPin('list'), /Master key: set/);

    // Only the hash is stored.
    for (const name of ['portal.sqlite', 'portal.sqlite-wal']) {
      assert.ok(!readFileSync(path.join(dir, name)).toString('latin1').includes(testKey), `plain key in ${name}`);
    }

    // --- A reset ends sessions, does not sign in, and lifts a therapist's lockout.
    await enter(device(), id, '0000');
    await enter(device(), id, '0000');
    assert.equal((await enter(device(), id, '2222')).statusCode, 423, 'the therapist is locked out');
    assert.equal((await first.call('GET', '/api/panel')).statusCode, 200);

    assert.equal((await reset(device(), testKey, '12')).statusCode, 400);
    assert.equal((await reset(device(), testKey, '3333', 99999)).statusCode, 400);
    assert.equal((await reset(device(), 'wrong-key-value')).statusCode, 401);
    const resetter = device();
    assert.equal((await reset(resetter, testKey)).statusCode, 200);
    assert.equal(resetter.jar.portal_session, undefined, 'a reset does not sign anyone in');
    assert.equal((await resetter.call('GET', '/api/panel')).statusCode, 401);
    assert.equal((await first.call('GET', '/api/panel')).statusCode, 401, 'existing sessions end');
    assert.equal((await enter(device(), id, '2222')).statusCode, 401, 'the old PIN no longer works');
    assert.equal((await enter(device(), id, '3333')).statusCode, 200);

    // --- Guessing the key locks the reset route, without affecting normal entry.
    assert.equal((await reset(device(), 'wrong-key-value')).statusCode, 401);
    assert.equal((await reset(device(), 'wrong-key-value')).statusCode, 423);
    assert.equal((await reset(device(), testKey)).statusCode, 423, 'even the right key waits out the lockout');
    assert.equal((await enter(device(), id, '3333')).statusCode, 200);

    // Setting the key again clears the lockout, and removing it disables resets.
    runPin('master', testKey);
    assert.equal((await reset(device(), testKey, '4444')).statusCode, 200);
    assert.match(runPin('master-clear'), /Master key removed/);
    assert.equal((await reset(device(), testKey)).statusCode, 409);
  } finally {
    app = saved;
    await local.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotated source pages are embedded without error', async () => {
  const t = device();
  await enter(t, A(), '1111');
  const clientId = (await t.call('POST', '/api/clients', { fullName: 'R Client', age: 40, sex: 'Other', clientCode: 'ROTATED' })).json().id;
  const up = multipartBody(await sourcePdf(2, 90));
  const fileId = (await t.call('POST', `/api/clients/${clientId}/qeeg`, up.body, up.headers)).json().id;
  await t.call('POST', `/api/qeeg/${fileId}/baseline`, { confirmedAbsolutePower: true });
  const reportId = (await t.call('POST', `/api/clients/${clientId}/report`, {})).json().id;
  const pages = await pdfText((await t.call('GET', `/api/reports/${reportId}/file`)).rawPayload);
  assert.ok(pages.join(' ').includes('SOURCE-MARKER-PAGE-2'));
  await t.call('POST', '/api/auth/exit', { pin: '1111' });
});

test('dashboard statistics are aggregates with no client-identifying data', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'portal-stats-'));
  const statsApp = await buildApp({ dataDir: dir, bcryptRounds: 4 });
  const id = (await statsApp.inject({ url: '/api/therapists' })).json().therapists[0].id;
  const add = (clientCode, age, sex) => statsApp.inject({
    method: 'POST', url: '/api/assessments', headers: { ...HEADERS, 'content-type': 'application/json' },
    payload: JSON.stringify({ instrumentId: 'gad7', answers: gadAnswers(0), intake: { fullName: `SECRET ${clientCode}`, age, sex, clientCode, therapistId: id } }),
  });
  await add('A', 17, 'Female');
  await add('B', 18, 'Male');
  await add('C', 24, 'Male');
  await add('D', 65, 'Other');
  const res = await statsApp.inject({ url: '/api/stats' });
  const stats = res.json();
  assert.equal(stats.total, 4);
  assert.equal(stats.newClients, 4);
  assert.deepEqual(stats.bySex, [{ label: 'Female', count: 1 }, { label: 'Male', count: 2 }, { label: 'Other', count: 1 }]);
  const age = Object.fromEntries(stats.byAge.map((b) => [b.label, b.count]));
  assert.equal(age['Under 18'], 1);
  assert.equal(age['18-24'], 2);
  assert.equal(age['65+'], 1);
  assert.ok(!res.body.includes('SECRET'));
  await statsApp.close();
  rmSync(dir, { recursive: true, force: true });
});

test('requests from outside the local subnet are refused', async () => {
  const ifaces = [{ address: '192.168.1.20', netmask: '255.255.255.0' }];
  assert.equal(isLocalClient('127.0.0.1', ifaces), true);
  assert.equal(isLocalClient('::1', ifaces), true);
  assert.equal(isLocalClient('192.168.1.77', ifaces), true);
  assert.equal(isLocalClient('::ffff:192.168.1.77', ifaces), true);
  assert.equal(isLocalClient('192.168.2.77', ifaces), false);
  assert.equal(isLocalClient('8.8.8.8', ifaces), false);

  const dir = mkdtempSync(path.join(tmpdir(), 'portal-net-'));
  const closed = await buildApp({ dataDir: dir, bcryptRounds: 4, isAllowedClient: () => false });
  assert.equal((await closed.inject({ url: '/api/therapists' })).statusCode, 403);
  await closed.close();
  rmSync(dir, { recursive: true, force: true });
});

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

test('the word "patient" appears nowhere in the UI, content, or configuration', () => {
  const files = [...walk(path.join(ROOT, 'public')), ...walk(path.join(ROOT, 'content')), ...walk(path.join(ROOT, 'config')), path.join(ROOT, 'src/report.js')];
  assert.ok(files.length >= 5);
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!/patient/i.test(text), file);
    assert.ok(!text.includes('პაციენტ'), `Georgian form of the word in ${file}`);
  }
});

test('no external network dependencies at runtime', () => {
  for (const file of walk(path.join(ROOT, 'public'))) {
    const text = readFileSync(file, 'utf8').replaceAll('http://www.w3.org/', '');
    assert.ok(!/https?:\/\//i.test(text), `external URL in ${file}`);
    assert.ok(!/(^|["'(\s])\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(text), `protocol-relative URL in ${file}`);
  }
  for (const file of walk(path.join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!/\bfetch\(|http\.request|https\.request|node:http|node:net\b/.test(text), `outbound client in ${file}`);
  }
});

test('the logo is served to the forms and printed on the first page of each PDF', async () => {
  for (const name of ['en-black', 'en-white', 'ka-black', 'ka-white']) {
    const res = await device().call('GET', `/brand/logo-${name}.png`);
    assert.equal(res.statusCode, 200, name);
    assert.equal(res.headers['content-type'], 'image/png');
  }
  const { PDFDocument, PDFName } = await import('pdf-lib');
  const { generateQuestionnairePdf, generateReport } = await import('../src/report.js');
  const { scoreInstrument } = await import('../src/scoring.js');
  const client = { full_name: 'Logo Test', client_code: 'L-1', age: 30, sex: 'Female', assessment_text: '' };
  const therapist = { name: 'Davit Eradze', title: '' };
  const result = { id: 1, instrument_id: 'gad7', phase: 'pre', language: 'en', submitted_at: '2026-01-01', answers: gadAnswers(1), scores: scoreInstrument('gad7', gadAnswers(1)) };
  const images = (page) => page.node.Resources().lookup(PDFName.of('XObject'))?.keys().length ?? 0;
  for (const language of ['en', 'ka']) {
    const logo = (await PDFDocument.load(readFileSync(path.join(ROOT, `assets/logo-${language}.pdf`)))).getPage(0).getSize();
    const files = [
      await generateQuestionnairePdf({ client, therapist, results: [result], language }),
      await generateReport({ client, therapist, resultsByInstrument: { gad7: [result] }, qeeg: null, findings: {}, language }),
    ];
    for (const bytes of files) {
      const [first, ...rest] = (await PDFDocument.load(bytes)).getPages();
      const objects = first.node.Resources().lookup(PDFName.of('XObject'));
      assert.equal(objects.keys().length, 1);
      const box = objects.lookup(objects.keys()[0]).dict.lookup(PDFName.of('BBox')).asArray().map((n) => n.asNumber());
      assert.ok(Math.abs(box[2] - logo.width) < 0.01, `${language} logo`);
      for (const page of rest) assert.equal(images(page), 0, 'only the first page has it');
    }
  }
});
