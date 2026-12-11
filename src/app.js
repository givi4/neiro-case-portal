import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { AGE_BANDS, SEXES, buildOverview, buildResultRows, buildSummaryRows, toCsv } from './analytics.js';
import { ADMIN_COOKIE_NAME, BUSINESS_COOKIE_NAME, COOKIE_NAME, PinGuard, SessionStore, hasBusinessPasscode, hashPin, isValidMasterKey, isValidPin, saveBusinessPasscode } from './auth.js';
import { openDatabase, transaction } from './db.js';
import { isLocalClient } from './network.js';
import { FINDINGS, InvalidPdfError, buildAnalysis, inspectPdf, qeegRules } from './qeeg.js';
import { generateQuestionnairePdf, generateReport } from './report.js';
import { content, instruments, library, scoreInstrument, scoringConfig, validateAnswers, getInstrument } from './scoring.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const portalConfig = JSON.parse(readFileSync(path.join(ROOT, 'config/portal.json'), 'utf8'));

const ZONE_RANK = { neutral: 0, green: 1, yellow: 2, red: 3, severe: 4 };

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const notFound = () => httpError(404, 'Not found.');
const now = () => new Date().toISOString();
const DAY_MS = 86400000;
const purgeDate = (deletedAt) => new Date(Date.parse(deletedAt) + portalConfig.deletedRetentionDays * DAY_MS).toISOString();

function cleanIntake(body) {
  const fullName = typeof body?.fullName === 'string' ? body.fullName.trim() : '';
  const clientCode = typeof body?.clientCode === 'string' ? body.clientCode.trim() : '';
  const age = Number(body?.age);
  const sex = body?.sex;
  const errors = [];
  if (!fullName || fullName.length > 200) errors.push('Client full name is required.');
  if (!clientCode || clientCode.length > 64) errors.push('Client code / ID is required.');
  if (!Number.isInteger(age) || age < 1 || age > 120) errors.push('Age must be a whole number from 1 to 120.');
  if (!SEXES.includes(sex)) errors.push('Sex is required.');
  if (errors.length) throw httpError(400, errors.join(' '));
  return { fullName, clientCode, age, sex };
}

/** Builds the Fastify app. All options exist so tests can use a temporary data directory and faster hashing. */
export async function buildApp({
  dataDir,
  secureCookies = true,
  bcryptRounds = portalConfig.bcryptRounds,
  idleMs = portalConfig.idleMinutes * 60000,
  lockout = portalConfig.pinLockout,
  isAllowedClient = isLocalClient,
  https,
} = {}) {
  mkdirSync(dataDir, { recursive: true });
  const uploadsDir = path.join(dataDir, 'uploads');
  const reportsDir = path.join(dataDir, 'reports');
  mkdirSync(uploadsDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });

  const db = openDatabase(path.join(dataDir, 'portal.sqlite'), portalConfig.seedTherapists);
  const sessions = new SessionStore(idleMs);
  const adminSessions = new SessionStore(idleMs);
  const businessSessions = new SessionStore(idleMs);
  const guard =new PinGuard(db, { lockout, rounds: bcryptRounds, ipLimit: portalConfig.ipFailureLimit });

  const app = Fastify({ logger: false, https, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: portalConfig.maxUploadMb * 1024 * 1024, files: 1 } });
  await app.register(fastifyStatic, { root: path.join(ROOT, 'public') });
  app.addHook('onClose', async () => db.close());

  // --- Global request policy ---------------------------------------------------------------
  app.addHook('onRequest', async (request, reply) => {
    if (!isAllowedClient(request.ip)) return reply.code(403).send({ error: 'This portal is only available on the local network.' });
    reply.headers({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');

    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      // A custom header cannot be set cross-origin without CORS, which this server never grants.
      if (request.headers['x-portal-request'] !== '1') return reply.code(403).send({ error: 'Request rejected.' });
      const origin = request.headers.origin;
      if (origin) {
        let originHost = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          // handled by the null check below
        }
        if (originHost !== request.headers.host) return reply.code(403).send({ error: 'Request rejected.' });
      }
    }
  });

  app.setErrorHandler((err, request, reply) => {
    if (err.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.code(413).send({ error: `The file is larger than the ${portalConfig.maxUploadMb} MB limit.` });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) console.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong on the server.' : err.message, ...(err.details ?? {}) });
  });

  // --- Helpers -----------------------------------------------------------------------------
  const setSessionCookie = (reply, token) =>
    reply.setCookie(COOKIE_NAME, token, { path: '/', httpOnly: true, secure: secureCookies, sameSite: 'strict' });

  const getTherapist = (id) => db.prepare('SELECT * FROM therapists WHERE id = ?').get(id);

  const currentSession = (request) => sessions.touch(request.cookies[COOKIE_NAME]);

  const requireTherapist = (request) => {
    const session = currentSession(request);
    if (!session) throw httpError(401, 'Your session has ended. Please enter your PIN.');
    return session.therapistId;
  };

  /** Every per-client lookup is scoped to the therapist, so another therapist's records return 404. */
  const ownClient = (request) => {
    const therapistId = requireTherapist(request);
    const client = db.prepare('SELECT * FROM clients WHERE id = ? AND therapist_id = ? AND deleted_at IS NULL').get(Number(request.params.id), therapistId);
    if (!client) throw notFound();
    return client;
  };

  const ownedRow = (request, table) => {
    const therapistId = requireTherapist(request);
    const row = db
      .prepare(`SELECT t.* FROM ${table} t JOIN clients c ON c.id = t.client_id WHERE t.id = ? AND c.therapist_id = ? AND c.deleted_at IS NULL`)
      .get(Number(request.params.id), therapistId);
    if (!row) throw notFound();
    return row;
  };

  const resultsFor = (clientId) =>
    db
      .prepare('SELECT * FROM results WHERE client_id = ? ORDER BY submitted_at, id')
      .all(clientId)
      .map((r) => ({ ...r, scores: JSON.parse(r.scores), answers: JSON.parse(r.answers) }));

  const findingsFor = (clientId) => {
    const out = {};
    for (const row of db.prepare('SELECT * FROM qeeg_findings WHERE client_id = ?').all(clientId)) {
      out[row.band] = { finding: row.finding, regions: JSON.parse(row.regions), note: row.note };
    }
    return out;
  };

  /** A file waiting to be purged can only be restored, so every other route treats it as gone. */
  const ownedActiveFile = (request) => {
    const file = ownedRow(request, 'qeeg_files');
    if (file.deleted_at) throw notFound();
    return file;
  };

  const baselineFor = (clientId) => db.prepare('SELECT * FROM qeeg_files WHERE client_id = ? AND is_baseline = 1 AND deleted_at IS NULL').get(clientId);

  const activeClientWithCode = (therapistId, clientCode) =>
    db.prepare('SELECT * FROM clients WHERE therapist_id = ? AND client_code = ? AND deleted_at IS NULL').get(therapistId, clientCode);

  const insertClient = (therapistId, intake) =>
    db
      .prepare('INSERT INTO clients (therapist_id, client_code, full_name, age, sex, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(therapistId, intake.clientCode, intake.fullName, intake.age, intake.sex, now()).lastInsertRowid;

  const checkNewPin = (pin, confirmPin) => {
    if (!isValidPin(pin)) throw httpError(400, 'Choose a PIN of exactly 4 digits.');
    if (pin !== confirmPin) throw httpError(400, 'The two PIN entries do not match.');
  };

  const savePin = async (therapistId, pin) => {
    const hash = await hashPin(pin, bcryptRounds);
    db.prepare('UPDATE therapists SET pin_hash = ?, failed_attempts = 0, locked_until = 0 WHERE id = ?').run(hash, therapistId);
  };

  /** Retries because Windows can briefly hold a file open. A failure is logged, not fatal, so the purge carries on. */
  const removePath = (target) => {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      console.error(err);
    }
  };

  /** Permanently removes the given clients and QEEG files, from the database and from disk. */
  const erase = ({ clients = [], files = [] }) => {
    transaction(db, () => {
      for (const { id } of files) db.prepare('DELETE FROM qeeg_files WHERE id = ?').run(id);
      for (const { id } of clients) {
        for (const table of ['alerts', 'demographic_flags', 'results', 'qeeg_findings', 'qeeg_files', 'reports']) {
          db.prepare(`DELETE FROM ${table} WHERE client_id = ?`).run(id);
        }
        db.prepare('DELETE FROM clients WHERE id = ?').run(id);
      }
    });
    // Clears the write-ahead log too, which would otherwise keep the purged records for a while.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const file of files) removePath(path.join(uploadsDir, String(file.client_id), file.stored_name));
    for (const { id } of clients) {
      removePath(path.join(uploadsDir, String(id)));
      removePath(path.join(reportsDir, String(id)));
    }
  };

  /** Removes whatever has reached the end of its holding period. */
  const purgeDeleted = (at = Date.now()) => {
    const cutoff = new Date(at - portalConfig.deletedRetentionDays * DAY_MS).toISOString();
    const clients = db.prepare('SELECT id FROM clients WHERE deleted_at IS NOT NULL AND deleted_at <= ?').all(cutoff);
    const files = db.prepare('SELECT id, client_id, stored_name FROM qeeg_files WHERE deleted_at IS NOT NULL AND deleted_at <= ?').all(cutoff);
    if (!clients.length && !files.length) return { clients: 0, files: 0 };
    erase({ clients, files });
    console.log(`${now()} Purged ${clients.length} deleted client(s) and ${files.length} deleted QEEG file(s).`);
    return { clients: clients.length, files: files.length };
  };

  /** The front end reads a 401 outside /api/auth/ as an ended session, and a wrong PIN must not sign the therapist out. */
  const confirmPin = async (request, therapistId) => {
    const check = await guard.verify(getTherapist(therapistId), request.body?.pin, request.ip);
    if (!check.ok) throw httpError(check.status === 401 ? 403 : check.status, check.error, { details: { retryAfter: check.retryAfter } });
  };

  const runPurge = () => {
    try {
      purgeDeleted();
    } catch (err) {
      console.error(err);
    }
  };
  // Runs at start and hourly, so anything due while the computer was off goes at the next start.
  runPurge();
  const purgeTimer = setInterval(runPurge, 3600000);
  purgeTimer.unref();
  app.addHook('onClose', async () => clearInterval(purgeTimer));
  app.decorate('purgeDeleted', purgeDeleted);

  const requireAdmin = (request) => {
    if (!adminSessions.touch(request.cookies[ADMIN_COOKIE_NAME])) throw httpError(401, 'The administration session has ended. Please enter the master key.');
  };

  const requireBusiness = (request) => {
    if (!businessSessions.touch(request.cookies[BUSINESS_COOKIE_NAME])) throw httpError(401, 'The business session has ended. Please enter the passcode.');
  };

  const sendCsv = (reply, fileName, rows) =>
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${fileName}"`)
      .send(toCsv(rows));

  const adminClient = (row) => ({
    id: row.id,
    fullName: row.full_name,
    clientCode: row.client_code,
    age: row.age,
    sex: row.sex,
    formerTherapist: row.former_therapist,
    openAlerts: db.prepare('SELECT COUNT(*) n FROM alerts WHERE client_id = ? AND acknowledged_at IS NULL').get(row.id).n,
    resultCount: db.prepare('SELECT COUNT(*) n FROM results WHERE client_id = ?').get(row.id).n,
    purgeAt: row.deleted_at ? purgeDate(row.deleted_at) : null,
  });

  // --- Public routes -----------------------------------------------------------------------
  app.get('/api/therapists', async () => ({
    therapists: db
      .prepare('SELECT id, name, title, pin_hash FROM therapists ORDER BY id')
      .all()
      .map((t) => ({ id: t.id, name: t.name, title: t.title, hasPin: Boolean(t.pin_hash) })),
  }));

  app.post('/api/therapists', async (request) => {
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
    const title = typeof request.body?.title === 'string' ? request.body.title.trim() : '';
    if (!name || name.length > 120) throw httpError(400, 'Therapist name is required.');
    if (title.length > 120) throw httpError(400, 'Title is too long.');
    if (db.prepare('SELECT 1 FROM therapists WHERE name = ?').get(name)) throw httpError(409, 'A therapist with this name already exists.');
    const id = db.prepare('INSERT INTO therapists (name, title, created_at) VALUES (?, ?, ?)').run(name, title, now()).lastInsertRowid;
    return { id: Number(id), name, title, hasPin: false };
  });

  app.get('/api/stats', async () => {
    const cutoff = new Date(Date.now() - portalConfig.newClientWindowDays * 86400000).toISOString();
    const total = db.prepare('SELECT COUNT(*) n FROM clients WHERE deleted_at IS NULL').get().n;
    const recent = db.prepare('SELECT COUNT(*) n FROM clients WHERE created_at >= ? AND deleted_at IS NULL').get(cutoff).n;
    const countSex = db.prepare('SELECT COUNT(*) n FROM clients WHERE sex = ? AND deleted_at IS NULL');
    const countAge = db.prepare('SELECT COUNT(*) n FROM clients WHERE age BETWEEN ? AND ? AND deleted_at IS NULL');
    return {
      total,
      newClients: recent,
      windowDays: portalConfig.newClientWindowDays,
      bySex: SEXES.map((label) => ({ label, count: countSex.get(label).n })),
      byAge: AGE_BANDS.map(({ label, min, max }) => ({ label, count: countAge.get(min, max).n })),
    };
  });

  app.get('/api/instruments', async () => ({
    version: content.version,
    optionSets: content.optionSets,
    instruments,
    library,
    sexes: SEXES,
  }));

  app.post('/api/assessments', async (request) => {
    const { instrumentId, answers, intake: rawIntake } = request.body ?? {};
    const language = request.body?.language === 'ka' ? 'ka' : 'en';
    if (!getInstrument(instrumentId)) throw httpError(400, 'Unknown instrument.');
    const intake = cleanIntake(rawIntake);
    const therapist = getTherapist(Number(rawIntake?.therapistId));
    if (!therapist) throw httpError(400, 'Please select a therapist.');

    const validated = validateAnswers(instrumentId, answers, intake);
    if (!validated.ok) throw httpError(400, validated.errors.join(' '), { details: { missing: validated.missing ?? [], invalid: validated.invalid ?? [] } });
    const scores = scoreInstrument(instrumentId, validated.answers);
    const submittedAt = now();

    const saved = transaction(db, () => {
      let client = activeClientWithCode(therapist.id, intake.clientCode);
      let mismatch = false;
      if (client) {
        mismatch =
          client.full_name.trim().toLowerCase() !== intake.fullName.toLowerCase() ||
          client.age !== intake.age ||
          client.sex !== intake.sex;
      } else {
        client = { id: insertClient(therapist.id, intake) };
      }
      const prior = db.prepare('SELECT COUNT(*) n FROM results WHERE client_id = ? AND instrument_id = ?').get(client.id, instrumentId).n;
      const resultId = db
        .prepare('INSERT INTO results (client_id, instrument_id, phase, answers, scores, scoring_version, content_version, language, submitted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(client.id, instrumentId, prior === 0 ? 'pre' : 'post', JSON.stringify(validated.answers), JSON.stringify(scores), scoringConfig.version, content.version, language, submittedAt).lastInsertRowid;
      const insertAlert = db.prepare('INSERT INTO alerts (client_id, result_id, level, message, created_at) VALUES (?, ?, ?, ?, ?)');
      for (const alert of scores.alerts) insertAlert.run(client.id, resultId, alert.level, alert.message, submittedAt);
      if (mismatch) {
        db.prepare('INSERT INTO demographic_flags (client_id, result_id, submitted, created_at) VALUES (?, ?, ?, ?)')
          .run(client.id, resultId, JSON.stringify(intake), submittedAt);
      }
      return { clientId: Number(client.id), resultId: Number(resultId) };
    });

    // Submission is write-only unless the assigned therapist is signed in on this device.
    const session = currentSession(request);
    if (session && session.therapistId === therapist.id) return { saved: true, clientId: saved.clientId, scores };
    return { saved: true };
  });

  // --- PIN and session routes --------------------------------------------------------------
  app.get('/api/auth/session', async (request) => {
    const session = sessions.peek(request.cookies[COOKIE_NAME]);
    if (!session) return { active: false };
    const t = getTherapist(session.therapistId);
    return { active: true, therapist: { id: t.id, name: t.name, title: t.title } };
  });

  app.post('/api/auth/enter', async (request, reply) => {
    const { therapistId, pin, confirmPin } = request.body ?? {};
    const therapist = getTherapist(Number(therapistId));
    if (!therapist) throw httpError(400, 'Please select a therapist.');

    if (!therapist.pin_hash) {
      checkNewPin(pin, confirmPin);
      await savePin(therapist.id, pin);
    } else {
      const check = await guard.verify(therapist, pin, request.ip);
      if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    }
    sessions.destroy(request.cookies[COOKIE_NAME]);
    setSessionCookie(reply, sessions.create(therapist.id));
    return { therapist: { id: therapist.id, name: therapist.name, title: therapist.title } };
  });

  app.post('/api/auth/exit', async (request, reply) => {
    const session = currentSession(request);
    if (!session) return { exited: true };
    const therapist = getTherapist(session.therapistId);
    const check = await guard.verify(therapist, request.body?.pin, request.ip);
    if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    sessions.destroy(request.cookies[COOKIE_NAME]);
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    return { exited: true };
  });

  app.post('/api/auth/change-pin', async (request) => {
    const session = currentSession(request);
    if (!session) throw httpError(401, 'Your session has ended. Please enter your PIN.');
    const { currentPin, newPin, confirmPin } = request.body ?? {};
    // A typing slip in the new PIN should not use up an attempt on the current one.
    checkNewPin(newPin, confirmPin);
    const check = await guard.verify(getTherapist(session.therapistId), currentPin, request.ip);
    if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    await savePin(session.therapistId, newPin);
    sessions.destroyForTherapist(session.therapistId, request.cookies[COOKIE_NAME]);
    return { changed: true };
  });

  /** For a forgotten PIN or a lockout. It ends the therapist's sessions and does not sign anyone in. */
  app.post('/api/auth/reset-pin', async (request) => {
    const { therapistId, masterKey, newPin, confirmPin } = request.body ?? {};
    const therapist = getTherapist(Number(therapistId));
    if (!therapist) throw httpError(400, 'Please select a therapist.');
    checkNewPin(newPin, confirmPin);
    const check = await guard.verifyMaster(masterKey, request.ip);
    if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    await savePin(therapist.id, newPin);
    sessions.destroyForTherapist(therapist.id);
    console.log(`${now()} PIN reset with the master key for ${therapist.name} from ${request.ip}`);
    return { reset: true };
  });

  // --- Administration, unlocked by the master key ------------------------------------------
  app.post('/api/admin/enter', async (request, reply) => {
    const check = await guard.verifyMaster(request.body?.masterKey, request.ip);
    if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    adminSessions.destroy(request.cookies[ADMIN_COOKIE_NAME]);
    const token = adminSessions.create('admin');
    reply.setCookie(ADMIN_COOKIE_NAME, token, { path: '/', httpOnly: true, secure: secureCookies, sameSite: 'strict' });
    console.log(`${now()} Administration opened with the master key from ${request.ip}`);
    return { entered: true };
  });

  app.get('/api/admin/session', async (request) => ({ active: Boolean(adminSessions.peek(request.cookies[ADMIN_COOKIE_NAME])) }));

  /** Only removes access, so it needs no key. */
  app.post('/api/admin/lock', async (request, reply) => {
    adminSessions.destroy(request.cookies[ADMIN_COOKIE_NAME]);
    reply.clearCookie(ADMIN_COOKIE_NAME, { path: '/' });
    return { locked: true };
  });

  app.get('/api/admin/overview', async (request) => {
    requireAdmin(request);
    const countClients = db.prepare('SELECT COUNT(*) n FROM clients WHERE therapist_id = ? AND deleted_at IS NULL');
    const countAlerts = db.prepare(`SELECT COUNT(*) n FROM alerts a JOIN clients c ON c.id = a.client_id
      WHERE c.therapist_id = ? AND c.deleted_at IS NULL AND a.acknowledged_at IS NULL`);
    return {
      therapists: db.prepare('SELECT id, name, title, pin_hash FROM therapists ORDER BY name COLLATE NOCASE').all().map((t) => ({
        id: t.id,
        name: t.name,
        title: t.title,
        hasPin: Boolean(t.pin_hash),
        clientCount: countClients.get(t.id).n,
        openAlerts: countAlerts.get(t.id).n,
      })),
      unassigned: db.prepare('SELECT * FROM clients WHERE therapist_id IS NULL AND deleted_at IS NULL ORDER BY full_name COLLATE NOCASE').all().map(adminClient),
      deletedUnassigned: db.prepare('SELECT * FROM clients WHERE therapist_id IS NULL AND deleted_at IS NOT NULL ORDER BY deleted_at').all().map(adminClient),
      businessLoginSet: hasBusinessPasscode(db),
    };
  });

  app.post('/api/admin/business-login', async (request) => {
    requireAdmin(request);
    const { passcode, confirm } = request.body ?? {};
    if (!isValidMasterKey(passcode)) throw httpError(400, 'The passcode must be 8 to 72 characters long.');
    if (passcode !== confirm) throw httpError(400, 'The two entries do not match.');
    if (await guard.matchesMaster(passcode)) throw httpError(400, 'Choose a passcode different from the master key, so business users cannot open Administration.');
    await saveBusinessPasscode(db, passcode, bcryptRounds);
    businessSessions.destroyForTherapist('business');
    console.log(`${now()} Business passcode changed from ${request.ip}`);
    return { saved: true };
  });

  app.patch('/api/admin/therapists/:id', async (request) => {
    requireAdmin(request);
    const therapist = getTherapist(Number(request.params.id));
    if (!therapist) throw notFound();
    const name = typeof request.body?.name === 'string' ? request.body.name.trim() : '';
    if (!name || name.length > 120) throw httpError(400, 'Therapist name is required.');
    if (db.prepare('SELECT 1 FROM therapists WHERE name = ? AND id <> ?').get(name, therapist.id)) {
      throw httpError(409, 'A therapist with this name already exists.');
    }
    db.prepare('UPDATE therapists SET name = ? WHERE id = ?').run(name, therapist.id);
    return { id: therapist.id, name };
  });

  /** The therapist's cases are kept and become unassigned, including any waiting to be purged. */
  app.delete('/api/admin/therapists/:id', async (request) => {
    requireAdmin(request);
    const therapist = getTherapist(Number(request.params.id));
    if (!therapist) throw notFound();
    const moved = transaction(db, () => {
      const { changes } = db.prepare('UPDATE clients SET therapist_id = NULL, former_therapist = ? WHERE therapist_id = ?').run(therapist.name, therapist.id);
      db.prepare('DELETE FROM therapists WHERE id = ?').run(therapist.id);
      return Number(changes);
    });
    sessions.destroyForTherapist(therapist.id);
    console.log(`${now()} Therapist ${therapist.name} deleted from administration; ${moved} case(s) now unassigned.`);
    return { deleted: true, moved };
  });

  app.post('/api/admin/clients/:id/assign', async (request) => {
    requireAdmin(request);
    const client = db.prepare('SELECT * FROM clients WHERE id = ? AND therapist_id IS NULL AND deleted_at IS NULL').get(Number(request.params.id));
    if (!client) throw notFound();
    const therapist = getTherapist(Number(request.body?.therapistId));
    if (!therapist) throw httpError(400, 'Please select a therapist.');
    if (activeClientWithCode(therapist.id, client.client_code)) {
      throw httpError(409, `${therapist.name} already has a client with code ${client.client_code}, so this case cannot be assigned to them.`);
    }
    db.prepare('UPDATE clients SET therapist_id = ?, former_therapist = NULL WHERE id = ?').run(therapist.id, client.id);
    return { assigned: true };
  });

  /** For cases deleted before their therapist was. They come back as unassigned. */
  app.post('/api/admin/clients/:id/restore', async (request) => {
    requireAdmin(request);
    const client = db.prepare('SELECT id FROM clients WHERE id = ? AND therapist_id IS NULL AND deleted_at IS NOT NULL').get(Number(request.params.id));
    if (!client) throw notFound();
    db.prepare('UPDATE clients SET deleted_at = NULL WHERE id = ?').run(client.id);
    return { restored: true };
  });

  app.post('/api/admin/clients/:id/erase', async (request) => {
    requireAdmin(request);
    const client = db.prepare('SELECT id FROM clients WHERE id = ? AND therapist_id IS NULL AND deleted_at IS NOT NULL').get(Number(request.params.id));
    if (!client) throw notFound();
    erase({ clients: [client] });
    return { erased: true };
  });

  // --- Business analytics: totals and de-identified rows only, behind their own passcode ----
  app.post('/api/business/enter', async (request, reply) => {
    const check = await guard.verifySecret('business', request.body?.passcode, request.ip);
    if (!check.ok) throw httpError(check.status, check.error, { details: { retryAfter: check.retryAfter } });
    businessSessions.destroy(request.cookies[BUSINESS_COOKIE_NAME]);
    reply.setCookie(BUSINESS_COOKIE_NAME, businessSessions.create('business'), { path: '/', httpOnly: true, secure: secureCookies, sameSite: 'strict' });
    return { entered: true };
  });

  app.get('/api/business/session', async (request) => ({ active: Boolean(businessSessions.peek(request.cookies[BUSINESS_COOKIE_NAME])) }));

  /** Only removes access, so it needs no passcode. */
  app.post('/api/business/lock', async (request, reply) => {
    businessSessions.destroy(request.cookies[BUSINESS_COOKIE_NAME]);
    reply.clearCookie(BUSINESS_COOKIE_NAME, { path: '/' });
    return { locked: true };
  });

  const overviewFor = (request) => buildOverview(db, { period: request.query.period, minGroup: portalConfig.analyticsMinGroup });

  app.get('/api/business/overview', async (request) => {
    requireBusiness(request);
    return overviewFor(request);
  });

  app.get('/api/business/export/summary', async (request, reply) => {
    requireBusiness(request);
    const overview = overviewFor(request);
    console.log(`${now()} Business summary exported from ${request.ip}`);
    return sendCsv(reply, `business-summary-${overview.period}-${now().slice(0, 10)}.csv`, buildSummaryRows(overview));
  });

  app.get('/api/business/export/results', async (request, reply) => {
    requireBusiness(request);
    const rows = buildResultRows(db, { minGroup: portalConfig.analyticsMinGroup });
    if (!rows) throw httpError(409, `This export needs at least ${portalConfig.analyticsMinGroup} clients with test results.`);
    console.log(`${now()} De-identified results exported from ${request.ip}`);
    return sendCsv(reply, `deidentified-results-${now().slice(0, 10)}.csv`, rows);
  });

  /** Drops a session left over from a closed tab. It only removes access, so it needs no PIN. */
  app.post('/api/auth/lock', async (request, reply) => {
    sessions.destroy(request.cookies[COOKIE_NAME]);
    reply.clearCookie(COOKIE_NAME, { path: '/' });
    return { locked: true };
  });

  // --- Therapist panel ---------------------------------------------------------------------
  app.get('/api/panel', async (request) => {
    const therapistId = requireTherapist(request);
    const clients = db.prepare('SELECT * FROM clients WHERE therapist_id = ? AND deleted_at IS NULL ORDER BY full_name COLLATE NOCASE').all(therapistId);
    const latestResults = db.prepare(`
      SELECT r.client_id, r.instrument_id, r.scores, r.submitted_at FROM results r
      JOIN clients c ON c.id = r.client_id
      WHERE c.therapist_id = ? AND c.deleted_at IS NULL ORDER BY r.submitted_at, r.id`).all(therapistId);
    const perClient = new Map();
    for (const row of latestResults) {
      const entry = perClient.get(row.client_id) ?? { byInstrument: new Map(), last: null };
      entry.byInstrument.set(row.instrument_id, JSON.parse(row.scores).overall.zone);
      entry.last = row.submitted_at;
      perClient.set(row.client_id, entry);
    }
    const alerts = db.prepare(`
      SELECT a.id, a.level, a.message, a.created_at, c.id client_id, c.full_name, c.client_code, r.instrument_id
      FROM alerts a JOIN clients c ON c.id = a.client_id JOIN results r ON r.id = a.result_id
      WHERE c.therapist_id = ? AND c.deleted_at IS NULL AND a.acknowledged_at IS NULL
      ORDER BY CASE a.level WHEN 'critical' THEN 0 ELSE 1 END, a.created_at DESC`).all(therapistId);
    return {
      deleted: db.prepare('SELECT id, full_name, client_code, deleted_at FROM clients WHERE therapist_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at').all(therapistId)
        .map((c) => ({ id: c.id, fullName: c.full_name, clientCode: c.client_code, deletedAt: c.deleted_at, purgeAt: purgeDate(c.deleted_at) })),
      clients: clients.map((c) => {
        const entry = perClient.get(c.id);
        const zones = entry ? [...entry.byInstrument.values()] : [];
        return {
          id: c.id,
          fullName: c.full_name,
          clientCode: c.client_code,
          age: c.age,
          sex: c.sex,
          createdAt: c.created_at,
          lastResultAt: entry?.last ?? null,
          instrumentCount: zones.length,
          worstZone: zones.reduce((w, z) => (ZONE_RANK[z] > ZONE_RANK[w] ? z : w), 'neutral'),
        };
      }),
      alerts,
    };
  });

  app.post('/api/clients', async (request) => {
    const therapistId = requireTherapist(request);
    const intake = cleanIntake(request.body);
    if (activeClientWithCode(therapistId, intake.clientCode)) {
      throw httpError(409, 'You already have a client with this code.');
    }
    return { id: Number(insertClient(therapistId, intake)) };
  });

  app.get('/api/clients/:id', async (request) => {
    const client = ownClient(request);
    return {
      client: {
        id: client.id,
        fullName: client.full_name,
        clientCode: client.client_code,
        age: client.age,
        sex: client.sex,
        assessmentText: client.assessment_text,
        assessmentUpdatedAt: client.assessment_updated_at,
        createdAt: client.created_at,
      },
      results: resultsFor(client.id).map((r) => ({
        id: r.id,
        instrumentId: r.instrument_id,
        phase: r.phase,
        scores: r.scores,
        answers: r.answers,
        language: r.language,
        submittedAt: r.submitted_at,
      })),
      alerts: db.prepare(`SELECT id, level, message, created_at FROM alerts WHERE client_id = ? AND acknowledged_at IS NULL
        ORDER BY CASE level WHEN 'critical' THEN 0 ELSE 1 END, created_at DESC`).all(client.id),
      flags: db.prepare('SELECT id, submitted, created_at FROM demographic_flags WHERE client_id = ? AND resolved_at IS NULL ORDER BY created_at DESC').all(client.id)
        .map((f) => ({ ...f, submitted: JSON.parse(f.submitted) })),
      retentionDays: portalConfig.deletedRetentionDays,
      qeegFiles: db.prepare('SELECT id, original_name, size_bytes, page_count, is_baseline, uploaded_at FROM qeeg_files WHERE client_id = ? AND deleted_at IS NULL ORDER BY uploaded_at DESC, id DESC').all(client.id),
      deletedQeegFiles: db.prepare('SELECT id, original_name, deleted_at FROM qeeg_files WHERE client_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at').all(client.id)
        .map((f) => ({ id: f.id, originalName: f.original_name, purgeAt: purgeDate(f.deleted_at) })),
      findings: findingsFor(client.id),
      reports: db.prepare('SELECT id, size_bytes, language, created_at FROM reports WHERE client_id = ? ORDER BY created_at DESC, id DESC').all(client.id),
    };
  });

  app.delete('/api/clients/:id', async (request) => {
    const client = ownClient(request);
    await confirmPin(request, client.therapist_id);
    const deletedAt = now();
    db.prepare('UPDATE clients SET deleted_at = ? WHERE id = ?').run(deletedAt, client.id);
    return { deleted: true, purgeAt: purgeDate(deletedAt) };
  });

  app.post('/api/clients/:id/restore', async (request) => {
    const therapistId = requireTherapist(request);
    const client = db.prepare('SELECT * FROM clients WHERE id = ? AND therapist_id = ? AND deleted_at IS NOT NULL').get(Number(request.params.id), therapistId);
    if (!client) throw notFound();
    if (activeClientWithCode(therapistId, client.client_code)) {
      throw httpError(409, `You now have another client with code ${client.client_code}, so this case cannot be restored.`);
    }
    db.prepare('UPDATE clients SET deleted_at = NULL WHERE id = ?').run(client.id);
    return { restored: true };
  });

  /** Skips the rest of the holding period. Only works on a client already in Recently deleted. */
  app.post('/api/clients/:id/erase', async (request) => {
    const therapistId = requireTherapist(request);
    const client = db.prepare('SELECT id FROM clients WHERE id = ? AND therapist_id = ? AND deleted_at IS NOT NULL').get(Number(request.params.id), therapistId);
    if (!client) throw notFound();
    await confirmPin(request, therapistId);
    erase({ clients: [client] });
    return { erased: true };
  });

  app.put('/api/clients/:id/assessment', async (request) => {
    const client = ownClient(request);
    const text = request.body?.text;
    if (typeof text !== 'string' || text.length > 50000) throw httpError(400, 'Assessment text is invalid.');
    const stamp = now();
    db.prepare('UPDATE clients SET assessment_text = ?, assessment_updated_at = ? WHERE id = ?').run(text, stamp, client.id);
    return { savedAt: stamp };
  });

  app.patch('/api/results/:id', async (request) => {
    const result = ownedRow(request, 'results');
    const phase = request.body?.phase;
    if (!['pre', 'post'].includes(phase)) throw httpError(400, 'Phase must be Pre or Post.');
    db.prepare('UPDATE results SET phase = ? WHERE id = ?').run(phase, result.id);
    return { id: result.id, phase };
  });

  app.post('/api/alerts/:id/ack', async (request) => {
    const alert = ownedRow(request, 'alerts');
    db.prepare('UPDATE alerts SET acknowledged_at = ? WHERE id = ?').run(now(), alert.id);
    return { acknowledged: true };
  });

  app.post('/api/flags/:id/resolve', async (request) => {
    const flag = ownedRow(request, 'demographic_flags');
    if (request.body?.apply === true) {
      const s = JSON.parse(flag.submitted);
      db.prepare('UPDATE clients SET full_name = ?, age = ?, sex = ? WHERE id = ?').run(s.fullName, s.age, s.sex, flag.client_id);
    }
    db.prepare('UPDATE demographic_flags SET resolved_at = ? WHERE id = ?').run(now(), flag.id);
    return { resolved: true };
  });

  // --- QEEG --------------------------------------------------------------------------------
  app.get('/api/qeeg/rules', async (request) => {
    requireTherapist(request);
    return { regions: qeegRules.regions, bands: qeegRules.bands, basis: qeegRules.basis };
  });

  app.post('/api/clients/:id/qeeg', async (request) => {
    const client = ownClient(request);
    const part = await request.file();
    if (!part) throw httpError(400, 'No file was uploaded.');
    const buffer = await part.toBuffer();
    let info;
    try {
      info = await inspectPdf(buffer);
    } catch (err) {
      if (err instanceof InvalidPdfError) throw httpError(400, err.message);
      throw err;
    }
    const dir = path.join(uploadsDir, String(client.id));
    mkdirSync(dir, { recursive: true });
    const storedName = `${randomUUID()}.pdf`;
    writeFileSync(path.join(dir, storedName), buffer);
    const id = db
      .prepare('INSERT INTO qeeg_files (client_id, original_name, stored_name, size_bytes, page_count, uploaded_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(client.id, path.basename(part.filename || 'qeeg.pdf').slice(0, 200), storedName, buffer.length, info.pageCount, now()).lastInsertRowid;
    return { id: Number(id), pageCount: info.pageCount };
  });

  const inlinePdf = (reply, filePath, downloadName) =>
    reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `inline; filename="${downloadName}"`)
      .send(createReadStream(filePath));

  app.get('/api/qeeg/:id/file', async (request, reply) => {
    const file = ownedActiveFile(request);
    return inlinePdf(reply, path.join(uploadsDir, String(file.client_id), file.stored_name), `qeeg-${file.id}.pdf`);
  });

  app.post('/api/qeeg/:id/baseline', async (request) => {
    const file = ownedActiveFile(request);
    if (request.body?.confirmedAbsolutePower !== true) {
      throw httpError(400, 'Confirm that this is a baseline Absolute Power QEEG PRO map.');
    }
    if (file.page_count < 2) throw httpError(400, 'A map used for the report must have at least 2 pages.');
    transaction(db, () => {
      db.prepare('UPDATE qeeg_files SET is_baseline = 0 WHERE client_id = ?').run(file.client_id);
      db.prepare('UPDATE qeeg_files SET is_baseline = 1 WHERE id = ?').run(file.id);
    });
    return { baselineId: file.id };
  });

  app.delete('/api/qeeg/:id', async (request) => {
    const file = ownedActiveFile(request);
    // It stops being the baseline, so restoring it later needs a fresh Absolute Power confirmation.
    const deletedAt = now();
    db.prepare('UPDATE qeeg_files SET deleted_at = ?, is_baseline = 0 WHERE id = ?').run(deletedAt, file.id);
    return { deleted: true, purgeAt: purgeDate(deletedAt) };
  });

  app.post('/api/qeeg/:id/restore', async (request) => {
    const file = ownedRow(request, 'qeeg_files');
    if (!file.deleted_at) throw notFound();
    db.prepare('UPDATE qeeg_files SET deleted_at = NULL WHERE id = ?').run(file.id);
    return { restored: true };
  });

  /** Skips the rest of the holding period. Only works on a file already in Recently deleted. */
  app.post('/api/qeeg/:id/erase', async (request) => {
    const file = ownedRow(request, 'qeeg_files');
    if (!file.deleted_at) throw notFound();
    await confirmPin(request, requireTherapist(request));
    erase({ files: [file] });
    return { erased: true };
  });

  app.put('/api/clients/:id/qeeg-findings', async (request) => {
    const client = ownClient(request);
    if (!baselineFor(client.id)) throw httpError(409, 'Confirm a baseline Absolute Power QEEG PRO map before recording findings.');
    const findings = request.body?.findings ?? {};
    const upsert = db.prepare(`
      INSERT INTO qeeg_findings (client_id, band, finding, regions, note) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (client_id, band) DO UPDATE SET finding = excluded.finding, regions = excluded.regions, note = excluded.note`);
    transaction(db, () => {
      for (const band of qeegRules.bands) {
        const f = findings[band.key];
        if (!f) continue;
        if (!FINDINGS.includes(f.finding)) throw httpError(400, 'Invalid finding.');
        const regions = Array.isArray(f.regions) ? f.regions.filter((r) => qeegRules.regions.includes(r)) : [];
        const note = typeof f.note === 'string' ? f.note.slice(0, 2000) : '';
        upsert.run(client.id, band.key, f.finding, JSON.stringify(regions), note);
      }
    });
    return { analysis: buildAnalysis(findingsFor(client.id)) };
  });

  app.get('/api/clients/:id/qeeg-analysis', async (request) => {
    const client = ownClient(request);
    return { analysis: buildAnalysis(findingsFor(client.id)) };
  });

  // --- Report ------------------------------------------------------------------------------
  app.post('/api/clients/:id/report', async (request) => {
    const client = ownClient(request);
    const language = request.body?.language === 'ka' ? 'ka' : 'en';
    const therapist = getTherapist(client.therapist_id);
    const resultsByInstrument = {};
    for (const result of resultsFor(client.id)) (resultsByInstrument[result.instrument_id] ??= []).push(result);
    const baseline = baselineFor(client.id);
    const qeeg = baseline ? { bytes: readFileSync(path.join(uploadsDir, String(client.id), baseline.stored_name)) } : null;

    const pdf = await generateReport({ client, therapist, resultsByInstrument, qeeg, findings: findingsFor(client.id), language });

    const dir = path.join(reportsDir, String(client.id));
    mkdirSync(dir, { recursive: true });
    const storedName = `${randomUUID()}.pdf`;
    writeFileSync(path.join(dir, storedName), pdf);
    const id = db
      .prepare('INSERT INTO reports (client_id, stored_name, size_bytes, language, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(client.id, storedName, pdf.length, language, now()).lastInsertRowid;
    return { id: Number(id) };
  });

  // --- Questionnaire exports. Made on request and not saved, so they leave no extra copies behind. ---
  const sendQuestionnaires = async (request, reply, client, results, fileName) => {
    const pdf = await generateQuestionnairePdf({
      client,
      therapist: getTherapist(client.therapist_id),
      results,
      language: request.query.language === 'ka' ? 'ka' : 'en',
    });
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${fileName}"`).send(pdf);
  };

  app.get('/api/clients/:id/questionnaires', async (request, reply) => {
    const client = ownClient(request);
    const order = new Map(instruments.map((instrument, i) => [instrument.id, i]));
    // Grouped by test in the usual order. The sort is stable, so each test stays oldest first.
    const results = resultsFor(client.id).sort((a, b) => order.get(a.instrument_id) - order.get(b.instrument_id));
    if (!results.length) throw httpError(409, 'This client has no completed questionnaires.');
    return sendQuestionnaires(request, reply, client, results, `questionnaires-${client.id}.pdf`);
  });

  app.get('/api/results/:id/questionnaire', async (request, reply) => {
    const row = ownedRow(request, 'results');
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(row.client_id);
    const result = { ...row, scores: JSON.parse(row.scores), answers: JSON.parse(row.answers) };
    return sendQuestionnaires(request, reply, client, [result], `questionnaire-${row.id}.pdf`);
  });

  app.get('/api/reports/:id/file', async (request, reply) => {
    const report = ownedRow(request, 'reports');
    return inlinePdf(reply, path.join(reportsDir, String(report.client_id), report.stored_name), `report-${report.id}.pdf`);
  });

  return app;
}
