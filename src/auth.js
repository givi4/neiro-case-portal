import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { getSetting, setSetting } from './db.js';

export const COOKIE_NAME = 'portal_session';
export const ADMIN_COOKIE_NAME = 'portal_admin';
export const BUSINESS_COOKIE_NAME = 'portal_business';
export const isValidPin = (pin) => typeof pin === 'string' && /^\d{4}$/.test(pin);
export const hashPin = (pin, rounds) => bcrypt.hash(pin, rounds);

// bcrypt reads only the first 72 bytes, so a longer key would be weaker than it looks.
export const isValidMasterKey = (key) => typeof key === 'string' && key.length >= 8 && Buffer.byteLength(key) <= 72;

// Each secret has its own lockout, so guessing one never blocks the other.
const SECRETS = {
  master: {
    hash: 'master_key_hash',
    failed: 'master_failed_attempts',
    locked: 'master_locked_until',
    name: 'master key',
    missing: 'No master key has been set on this portal. Set one on the host computer.',
  },
  business: {
    hash: 'business_key_hash',
    failed: 'business_failed_attempts',
    locked: 'business_locked_until',
    name: 'business passcode',
    missing: 'No business passcode has been set. Set one in Administration.',
  },
};

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

/** Sessions live in memory only, so restarting the server forces every therapist to re-enter a PIN. */
export class SessionStore {
  constructor(idleMs) {
    this.idleMs = idleMs;
    this.sessions = new Map();
  }

  create(therapistId) {
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(hashToken(token), { therapistId, lastSeen: Date.now() });
    return token;
  }

  /** Returns the session, sliding its idle window, or null if missing or expired. */
  touch(token) {
    if (!token) return null;
    const key = hashToken(token);
    const session = this.sessions.get(key);
    if (!session) return null;
    if (Date.now() - session.lastSeen > this.idleMs) {
      this.sessions.delete(key);
      return null;
    }
    session.lastSeen = Date.now();
    return session;
  }

  /** Reads a session without sliding its idle window, so a status check never keeps it alive. */
  peek(token) {
    if (!token) return null;
    const session = this.sessions.get(hashToken(token));
    if (!session || Date.now() - session.lastSeen > this.idleMs) return null;
    return session;
  }

  destroy(token) {
    if (token) this.sessions.delete(hashToken(token));
  }

  /** Ends a therapist's other sessions after a PIN change, so an old device cannot stay signed in. */
  destroyForTherapist(therapistId, keepToken) {
    const keep = keepToken ? hashToken(keepToken) : null;
    for (const [key, session] of this.sessions) {
      if (session.therapistId === therapistId && key !== keep) this.sessions.delete(key);
    }
  }
}

export class PinGuard {
  constructor(db, { lockout, rounds, ipLimit }) {
    this.db = db;
    this.lockout = lockout;
    this.rounds = rounds;
    this.ipLimit = ipLimit;
    this.ipFailures = new Map();
  }

  ipBlocked(ip) {
    const entry = this.ipFailures.get(ip);
    if (!entry) return false;
    if (Date.now() - entry.first > this.ipLimit.windowMinutes * 60000) {
      this.ipFailures.delete(ip);
      return false;
    }
    return entry.count >= this.ipLimit.maxFailures;
  }

  recordIpFailure(ip) {
    const entry = this.ipFailures.get(ip);
    if (!entry || Date.now() - entry.first > this.ipLimit.windowMinutes * 60000) {
      this.ipFailures.set(ip, { first: Date.now(), count: 1 });
    } else {
      entry.count += 1;
    }
  }

  /**
   * Checks a PIN with per-therapist progressive lockout.
   * Returns { ok: true } or { ok: false, status, error, retryAfter? }.
   */
  async verify(therapist, pin, ip) {
    if (this.ipBlocked(ip)) {
      return { ok: false, status: 429, error: 'Too many failed attempts from this device. Try again later.' };
    }
    const lockedFor = Math.ceil((therapist.locked_until - Date.now()) / 1000);
    if (lockedFor > 0) {
      return { ok: false, status: 423, error: `Too many failed attempts. Try again in ${formatWait(lockedFor)}.`, retryAfter: lockedFor };
    }
    const matches = isValidPin(pin) && therapist.pin_hash && (await bcrypt.compare(pin, therapist.pin_hash));
    if (matches) {
      this.db.prepare('UPDATE therapists SET failed_attempts = 0, locked_until = 0 WHERE id = ?').run(therapist.id);
      return { ok: true };
    }

    this.recordIpFailure(ip);
    const attempts = therapist.failed_attempts + 1;
    const { wait, lockedUntil } = this.lockoutAfter(attempts);
    this.db.prepare('UPDATE therapists SET failed_attempts = ?, locked_until = ? WHERE id = ?').run(attempts, lockedUntil, therapist.id);
    if (wait) {
      return { ok: false, status: 423, error: `Too many failed attempts. Try again in ${formatWait(wait)}.`, retryAfter: wait };
    }
    const left = this.lockout.freeAttempts - attempts;
    return { ok: false, status: 401, error: `Incorrect PIN. ${left} ${left === 1 ? 'attempt' : 'attempts'} left before lockout.` };
  }

  lockoutAfter(attempts) {
    const { freeAttempts, baseSeconds, maxSeconds } = this.lockout;
    if (attempts < freeAttempts) return { wait: 0, lockedUntil: 0 };
    const wait = Math.min(baseSeconds * 2 ** (attempts - freeAttempts), maxSeconds);
    return { wait, lockedUntil: Date.now() + wait * 1000 };
  }

  /** Checks the master key or the business passcode. Only their bcrypt hashes are stored. */
  async verifySecret(kind, key, ip) {
    const secret = SECRETS[kind];
    if (this.ipBlocked(ip)) {
      return { ok: false, status: 429, error: 'Too many failed attempts from this device. Try again later.' };
    }
    const hash = getSetting(this.db, secret.hash);
    if (!hash) return { ok: false, status: 409, error: secret.missing };

    const lockedFor = Math.ceil((Number(getSetting(this.db, secret.locked) ?? 0) - Date.now()) / 1000);
    if (lockedFor > 0) {
      return { ok: false, status: 423, error: `Too many failed attempts. Try again in ${formatWait(lockedFor)}.`, retryAfter: lockedFor };
    }
    const matches = isValidMasterKey(key) && (await bcrypt.compare(key, hash));
    if (matches) {
      setSetting(this.db, secret.failed, 0);
      setSetting(this.db, secret.locked, 0);
      return { ok: true };
    }

    this.recordIpFailure(ip);
    const attempts = Number(getSetting(this.db, secret.failed) ?? 0) + 1;
    const { wait, lockedUntil } = this.lockoutAfter(attempts);
    setSetting(this.db, secret.failed, attempts);
    setSetting(this.db, secret.locked, lockedUntil);
    if (wait) {
      return { ok: false, status: 423, error: `Too many failed attempts. Try again in ${formatWait(wait)}.`, retryAfter: wait };
    }
    const left = this.lockout.freeAttempts - attempts;
    return { ok: false, status: 401, error: `Incorrect ${secret.name}. ${left} ${left === 1 ? 'attempt' : 'attempts'} left before lockout.` };
  }

  verifyMaster(key, ip) {
    return this.verifySecret('master', key, ip);
  }

  /** Lets a new business passcode be refused if it would also open Administration. */
  async matchesMaster(key) {
    const hash = getSetting(this.db, SECRETS.master.hash);
    return Boolean(hash) && isValidMasterKey(key) && bcrypt.compare(key, hash);
  }
}

async function saveSecret(db, kind, key, rounds) {
  const secret = SECRETS[kind];
  setSetting(db, secret.hash, await bcrypt.hash(key, rounds));
  setSetting(db, secret.failed, 0);
  setSetting(db, secret.locked, 0);
}

/** Stores the hash of a new master key and clears any lockout. Run from the host computer only. */
export const saveMasterKey = (db, key, rounds) => saveSecret(db, 'master', key, rounds);

export const saveBusinessPasscode = (db, key, rounds) => saveSecret(db, 'business', key, rounds);

export const hasBusinessPasscode = (db) => Boolean(getSetting(db, SECRETS.business.hash));

export function clearMasterKey(db) {
  const { hash, failed, locked } = SECRETS.master;
  db.prepare('DELETE FROM settings WHERE key IN (?, ?, ?)').run(hash, failed, locked);
}

function formatWait(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
}
