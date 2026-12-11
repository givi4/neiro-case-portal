// Host-side PIN and master key administration. The master key can only be set from this computer.
//   npm run pin -- list
//   npm run pin -- set "Davit Eradze" 1234
//   npm run pin -- clear "Davit Eradze"
//   npm run pin -- master "new master key"
//   npm run pin -- master-clear
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdirSync, readFileSync } from 'node:fs';
import { clearMasterKey, hashPin, isValidMasterKey, isValidPin, saveMasterKey } from '../src/auth.js';
import { getSetting, openDatabase } from '../src/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = JSON.parse(readFileSync(path.join(ROOT, 'config/portal.json'), 'utf8'));
const dataDir = path.resolve(process.env.PORTAL_DATA_DIR ?? path.join(ROOT, 'data'));
mkdirSync(dataDir, { recursive: true });
const db = openDatabase(path.join(dataDir, 'portal.sqlite'), config.seedTherapists);

const [command, name, pin] = process.argv.slice(2);
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
const find = () => {
  const therapist = db.prepare('SELECT * FROM therapists WHERE name = ?').get(name ?? '');
  if (!therapist) fail(`No therapist named "${name}". Run: npm run pin -- list`);
  return therapist;
};

if (command === 'list') {
  for (const t of db.prepare('SELECT * FROM therapists ORDER BY id').all()) {
    const locked = t.locked_until > Date.now() ? ', locked out' : '';
    console.log(`${t.name}${t.title ? ` (${t.title})` : ''}: ${t.pin_hash ? 'PIN set' : 'no PIN yet'}${locked}`);
  }
  console.log(`Master key: ${getSetting(db, 'master_key_hash') ? 'set' : 'not set'}`);
} else if (command === 'master') {
  // The key is the second argument here, not a therapist name.
  if (!isValidMasterKey(name)) fail('The master key must be 8 to 72 characters long.');
  await saveMasterKey(db, name, config.bcryptRounds);
  console.log('Master key saved. Only its hash is stored, so it cannot be read back.');
} else if (command === 'master-clear') {
  clearMasterKey(db);
  console.log('Master key removed. PINs cannot be reset in the portal until a new one is set.');
} else if (command === 'set') {
  const therapist = find();
  if (!isValidPin(pin)) fail('The PIN must be exactly 4 digits.');
  const hash = await hashPin(pin, config.bcryptRounds);
  db.prepare('UPDATE therapists SET pin_hash = ?, failed_attempts = 0, locked_until = 0 WHERE id = ?').run(hash, therapist.id);
  console.log(`PIN set for ${therapist.name}. Restart the portal if it is running to end any open sessions.`);
} else if (command === 'clear') {
  const therapist = find();
  db.prepare('UPDATE therapists SET pin_hash = NULL, failed_attempts = 0, locked_until = 0 WHERE id = ?').run(therapist.id);
  console.log(`PIN cleared for ${therapist.name}. They will choose a new PIN the next time they enter.`);
} else {
  fail('Usage: npm run pin -- list | set "<name>" <4 digits> | clear "<name>" | master "<key>" | master-clear');
}
db.close();
