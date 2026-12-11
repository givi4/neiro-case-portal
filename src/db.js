import { DatabaseSync } from 'node:sqlite';

// AUTOINCREMENT stops a deleted ID being reused, so a form still open for a deleted therapist
// can never reach a new one, and a new client can never inherit an old client's folder.
const THERAPISTS_TABLE = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  title TEXT NOT NULL DEFAULT '',
  pin_hash TEXT,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL`;

// therapist_id is NULL for unassigned cases. Codes stay unique only among a therapist's active
// clients (see idx_clients_active_code), because deleted and unassigned cases can share a code.
const CLIENTS_TABLE = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  therapist_id INTEGER REFERENCES therapists(id),
  client_code TEXT NOT NULL COLLATE NOCASE,
  full_name TEXT NOT NULL,
  age INTEGER NOT NULL,
  sex TEXT NOT NULL,
  assessment_text TEXT NOT NULL DEFAULT '',
  assessment_updated_at TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  former_therapist TEXT`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS therapists (${THERAPISTS_TABLE}
);
CREATE TABLE IF NOT EXISTS clients (${CLIENTS_TABLE}
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_active_code ON clients (therapist_id, client_code)
  WHERE deleted_at IS NULL AND therapist_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS results (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  instrument_id TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('pre', 'post')),
  answers TEXT NOT NULL,
  scores TEXT NOT NULL,
  scoring_version TEXT NOT NULL,
  content_version TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  submitted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_results_client ON results (client_id, instrument_id, submitted_at);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  result_id INTEGER NOT NULL REFERENCES results(id),
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT
);
CREATE TABLE IF NOT EXISTS demographic_flags (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  result_id INTEGER NOT NULL REFERENCES results(id),
  submitted TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS qeeg_files (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  page_count INTEGER NOT NULL,
  is_baseline INTEGER NOT NULL DEFAULT 0,
  uploaded_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS qeeg_findings (
  client_id INTEGER NOT NULL REFERENCES clients(id),
  band TEXT NOT NULL,
  finding TEXT NOT NULL,
  regions TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (client_id, band)
);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id),
  stored_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** SQLite cannot change a column's constraints in place, so older tables are copied into the new shape. */
function rebuildIfOld(db, table, definition, columns) {
  const current = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql;
  if (!current || current.includes('AUTOINCREMENT')) return;
  const list = columns.join(', ');
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    transaction(db, () => {
      db.exec(`CREATE TABLE ${table}_new (${definition})`);
      db.exec(`INSERT INTO ${table}_new (${list}) SELECT ${list} FROM ${table}`);
      db.exec(`DROP TABLE ${table}`);
      db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

export function openDatabase(filePath, seedTherapists = []) {
  const db = new DatabaseSync(filePath);
  // secure_delete overwrites removed rows, so purged client data does not linger in the file.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
  rebuildIfOld(db, 'therapists', THERAPISTS_TABLE, ['id', 'name', 'title', 'pin_hash', 'failed_attempts', 'locked_until', 'created_at']);
  rebuildIfOld(db, 'clients', CLIENTS_TABLE, ['id', 'therapist_id', 'client_code', 'full_name', 'age', 'sex', 'assessment_text', 'assessment_updated_at', 'created_at']);
  db.exec(SCHEMA);
  // Results and reports made before Georgian forms and reports existed were all in English.
  const addColumn = (table, name, definition) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!columns.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  };
  addColumn('results', 'language', "TEXT NOT NULL DEFAULT 'en'");
  addColumn('reports', 'language', "TEXT NOT NULL DEFAULT 'en'");
  addColumn('qeeg_files', 'deleted_at', 'TEXT');
  // Seeding only once means a deleted or renamed therapist does not come back at the next start.
  if (!getSetting(db, 'therapists_seeded')) {
    const insert = db.prepare('INSERT OR IGNORE INTO therapists (name, title, created_at) VALUES (?, ?, ?)');
    for (const t of seedTherapists) insert.run(t.name, t.title ?? '', new Date().toISOString());
    setSetting(db, 'therapists_seeded', 1);
  }
  return db;
}

export const getSetting = (db, key) => db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
