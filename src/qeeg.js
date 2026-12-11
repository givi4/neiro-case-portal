import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const qeegRules = JSON.parse(readFileSync(path.join(ROOT, 'config/qeeg-rules.json'), 'utf8'));

export const FINDINGS = ['not_recorded', 'hyper', 'deficit', 'expected'];

const joinList = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;

const joinRegions = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

/** Example: "in frontal and central regions of the left hemisphere". */
function describeRegions(regions) {
  const areas = regions.filter((r) => !r.includes('hemisphere')).map((r) => r.toLowerCase());
  const sides = regions.filter((r) => r.includes('hemisphere')).map((r) => r.toLowerCase());
  const areaText = areas.length ? `${joinRegions(areas)} regions` : '';
  const sideText = sides.length ? `the ${joinRegions(sides)}` : '';
  if (areaText && sideText) return ` in ${areaText} of ${sideText}`;
  return areaText || sideText ? ` in ${areaText || sideText}` : '';
}

const joinKa = (items) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} და ${items[items.length - 1]}`;

/** Example: " (ფრონტალური და ცენტრალური ზონები, მარცხენა ჰემისფერო)". */
function describeRegionsKa(regions) {
  const { ka } = qeegRules;
  const areas = regions.filter((r) => !r.includes('hemisphere')).map((r) => ka.regions[r]);
  const sides = regions.filter((r) => r.includes('hemisphere')).map((r) => ka.regions[r]);
  const parts = [];
  if (areas.length) parts.push(`${joinKa(areas)} ${areas.length > 1 ? ka.areaMany : ka.areaOne}`);
  if (sides.length) parts.push(joinKa(sides));
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Rule-based text generation: symptom wording comes only from config/qeeg-rules.json. */
export function buildBandAnalysis(band, finding = {}, language = 'en') {
  const kind = FINDINGS.includes(finding.finding) ? finding.finding : 'not_recorded';
  const regions = (finding.regions ?? []).filter((r) => qeegRules.regions.includes(r));
  const ka = language === 'ka' ? qeegRules.ka : null;
  const text = ka ? { ...band, ...ka.bands[band.key] } : band;
  const where = ka ? describeRegionsKa(regions) : describeRegions(regions);
  // Georgian ends the phrase with a colon, because it takes two verbs that govern different cases.
  const symptoms = (label, list) => (ka
    ? `${label}${where} ${ka.requiredPhrase}: ${joinKa(list)}.`
    : `${label}${where} ${qeegRules.requiredPhrase} ${joinList(list)}.`);
  const statements = [];
  if (kind === 'hyper') {
    statements.push(symptoms(text.hyperLabel, text.hyper));
  } else if (kind === 'deficit') {
    statements.push(symptoms(text.deficitLabel, text.deficit));
  } else if (kind === 'expected') {
    statements.push(ka ? ka.expected.replace('{band}', text.short) : `${band.name} activity is within the expected range.`);
  } else {
    statements.push(ka ? ka.notRecorded.replace('{band}', text.short) : `No ${band.name.toLowerCase()} finding has been recorded.`);
  }
  return {
    key: band.key,
    name: text.name,
    range: band.range,
    function: text.function,
    finding: kind,
    regions,
    note: (finding.note ?? '').trim(),
    statements,
  };
}

export function buildAnalysis(findingsByBand, language = 'en') {
  return {
    basis: language === 'ka' ? qeegRules.ka.basis : qeegRules.basis,
    bands: qeegRules.bands.map((band) => buildBandAnalysis(band, findingsByBand[band.key], language)),
  };
}

export class InvalidPdfError extends Error {}

/** Validates an upload and returns its page count. Encrypted or unreadable PDFs are rejected. */
export async function inspectPdf(buffer) {
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') throw new InvalidPdfError('The file is not a PDF.');
  try {
    const doc = await PDFDocument.load(buffer, { updateMetadata: false });
    return { pageCount: doc.getPageCount() };
  } catch (err) {
    if (/encrypt/i.test(err.message)) throw new InvalidPdfError('Password-protected PDFs cannot be used.');
    throw new InvalidPdfError('The PDF could not be read.');
  }
}
