import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { buildApp, portalConfig } from './app.js';
import { lanAddresses } from './network.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.PORTAL_DATA_DIR ?? path.join(ROOT, 'data'));
const port = Number(process.env.PORTAL_PORT ?? portalConfig.port);

/** Re-creates the certificate when the machine gets a new LAN address, so its names stay valid. */
function loadCertificate() {
  const dir = path.join(dataDir, 'tls');
  mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  const metaPath = path.join(dir, 'names.json');
  const ips = ['127.0.0.1', ...lanAddresses()];
  const names = ['localhost', hostname()];

  if (existsSync(keyPath) && existsSync(certPath) && existsSync(metaPath)) {
    const known = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (ips.every((ip) => known.ips.includes(ip))) {
      return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
    }
  }

  const pems = selfsigned.generate([{ name: 'commonName', value: 'Psychological Case Portal' }], {
    days: 825,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [...names.map((value) => ({ type: 2, value })), ...ips.map((ip) => ({ type: 7, ip }))] },
    ],
  });
  writeFileSync(keyPath, pems.private);
  writeFileSync(certPath, pems.cert);
  writeFileSync(metaPath, JSON.stringify({ ips, names }));
  return { key: pems.private, cert: pems.cert };
}

// Local UI testing only: plain HTTP, bound to this machine alone, never reachable from the network.
const loopbackHttp = process.env.PORTAL_LOOPBACK_HTTP === '1';

const app = await buildApp({
  dataDir,
  secureCookies: !loopbackHttp,
  https: loopbackHttp ? undefined : loadCertificate(),
});

await app.listen({ host: loopbackHttp ? '127.0.0.1' : '0.0.0.0', port });

const scheme = loopbackHttp ? 'http' : 'https';
console.log('\nPsychological Case Portal is running.\n');
console.log(`  On this computer:   ${scheme}://localhost:${port}`);
if (!loopbackHttp) {
  const addresses = lanAddresses();
  for (const address of addresses) console.log(`  On the same Wi-Fi:  https://${address}:${port}`);
  if (!addresses.length) console.log('  No network connection detected. Connect to Wi-Fi and restart to share the portal.');
  console.log('\n  Browsers will warn about the self-signed certificate on first visit. See README.md.');
}
console.log(`  Data folder: ${dataDir}\n`);
