import { networkInterfaces } from 'node:os';

const toInt = (ip) => ip.split('.').reduce((n, part) => (n * 256 + Number(part)) >>> 0, 0);

export function lanInterfaces() {
  return Object.values(networkInterfaces())
    .flat()
    .filter((iface) => iface && iface.family === 'IPv4' && !iface.internal);
}

export const lanAddresses = () => lanInterfaces().map((iface) => iface.address);

/** True for loopback, or for an address inside the subnet of one of the given interfaces. */
export function isLocalClient(rawIp, interfaces = lanInterfaces()) {
  const ip = rawIp.replace(/^::ffff:/, '');
  if (ip === '::1' || ip.startsWith('127.')) return true;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const client = toInt(ip);
  return interfaces.some((iface) => {
    const mask = toInt(iface.netmask);
    return ((client & mask) >>> 0) === ((toInt(iface.address) & mask) >>> 0);
  });
}
