import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import { content, instruments, noteKey, scoringConfig } from './scoring.js';
import { buildAnalysis } from './qeeg.js';

const require = createRequire(import.meta.url);
const fontDir = path.join(path.dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const regularFont = readFileSync(path.join(fontDir, 'DejaVuSans.ttf'));
const boldFont = readFileSync(path.join(fontDir, 'DejaVuSans-Bold.ttf'));

export const PSYCHOMETRIC_TITLE = 'Psychometric Data';

/** The center's logo for each PDF language. A missing file only leaves the logo out. */
const LOGO = Object.fromEntries(['en', 'ka'].map((language) => {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), `../assets/logo-${language}.pdf`);
  return [language, existsSync(file) ? readFileSync(file) : null];
}));
const LOGO_HEIGHT = 68;

const A4 = [595.28, 841.89];
const MARGIN = 50;
const FOOTER = 34;
const hex = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);

const INK = hex('#1a1a19');
const MUTED = hex('#5e5d59');
const RULE = hex('#d5d4cc');
const ACCENT = hex('#1c5cab');
const WASH = hex('#f1f0ec');
const ZONE_COLOR = {
  green: hex('#0ca30c'),
  yellow: hex('#fab219'),
  red: hex('#d03b3b'),
  severe: hex('#8a1c1c'),
  neutral: hex('#b9b8b0'),
};
const ZONE_WORD = Object.fromEntries(Object.entries(scoringConfig.zones).map(([k, v]) => [k, v.label]));

const day = (iso) => (iso ? iso.slice(0, 10) : '');
const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => values[key]);

const EN_TEXT = {
  documentTitle: 'Psychological Assessment Report',
  portalName: 'Psychological Case Portal',
  clientInformation: 'Client Information',
  clientName: 'Client name',
  clientCode: 'Client code / ID',
  age: 'Age',
  sex: 'Sex',
  therapist: 'Therapist',
  reportDate: 'Report date',
  assessment: 'Psychological Assessment',
  noAssessment: 'No verbal assessment has been recorded.',
  psychometric: PSYCHOMETRIC_TITLE,
  legend: 'Scales are listed from most to least severe by the color zone of the latest result: dark red, red, yellow, green, then descriptive, with tests not administered last. On each scale, the solid marker shows the latest result and the outlined marker shows the Pre result. Each classification is given in words beside its color.',
  notAdministered: 'Not administered',
  pre: 'Pre',
  post: 'Post',
  administration: ' (administration {n} of {n})',
  otherForm: 'Georgian form',
  outOf: ' of {max}',
  cutoff: 'cut-off {value}',
  qeegMap: 'QEEG Brain Map',
  qeegMapNote: 'Absolute Power QEEG PRO baseline map (page 2 of the uploaded file).',
  qeegAnalysis: 'QEEG Brainwave Analysis',
  qeegNone: 'QEEG',
  qeegNoneText: 'No confirmed baseline Absolute Power QEEG PRO map is on file for this client, so no QEEG visual or brainwave analysis is included.',
  clinicianNote: 'Clinician note: {note}',
  footer: 'Confidential · Client code {code}',
  page: 'Page {page} of {pages}',
  questionnaireTitle: 'Questionnaire Responses',
  exportDate: 'Export date',
  notApplicable: 'Not applicable',
  notRecorded: 'Not recorded',
  note: 'Note: {note}',
  scoring: 'Scoring',
  otherFormNote: 'Completed on the Georgian form. The wording shown here is the English translation.',
};

const KA = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../content/report.ka.json'), 'utf8'));

/** Stored scores keep their English labels, so a report in either language can be made from any result. */
const LOCALES = {
  en: {
    t: EN_TEXT,
    zone: (zone) => ZONE_WORD[zone],
    label: (text) => text,
    display: (measure) => measure.display,
    instrumentName: (instrument) => instrument.name,
    sex: (sex) => sex,
    therapist: (t) => (t.title ? `${t.name} (${t.title})` : t.name),
  },
  ka: {
    t: KA.ui,
    zone: (zone) => KA.zones[zone],
    label: (text) => KA.labels[text] ?? text,
    display(measure) {
      const cluster = /^(\d+) of (\d+) \((criterion met|not met)\)$/.exec(measure.display);
      if (cluster) return `${cluster[1]} / ${cluster[2]} (${KA.labels[cluster[3]]})`;
      const count = /^(\d+) of (\d+)$/.exec(measure.display);
      if (count) return `${count[1]} / ${count[2]}`;
      return KA.labels[measure.display] ?? measure.display;
    },
    instrumentName: (instrument) => instrument.nameKa,
    sex: (sex) => KA.sexes[sex] ?? sex,
    therapist(t) {
      const name = KA.therapists[t.name] ?? t.name;
      return t.title ? `${name} (${KA.titles[t.title] ?? t.title})` : name;
    },
  },
};

/** Georgian labels used by the report, exported so a test can prove none is missing. */
export const georgianLabels = KA.labels;

/** Page cursor with word wrapping; a new page re-prints the running section heading. */
class Canvas {
  constructor(doc, regular, bold, loc) {
    this.doc = doc;
    this.regular = regular;
    this.bold = bold;
    this.loc = loc;
    this.page = null;
    this.y = 0;
    this.heading = null;
  }

  get width() {
    return this.page.getWidth() - MARGIN * 2;
  }

  addPage(size = A4) {
    this.page = this.doc.addPage(size);
    this.y = this.page.getHeight() - MARGIN;
    if (this.heading) this.drawHeading(this.heading);
  }

  drawHeading(title) {
    this.write(title, { size: 16, font: this.bold, color: ACCENT, after: 4 });
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: this.page.getWidth() - MARGIN, y: this.y },
      thickness: 1,
      color: ACCENT,
    });
    this.y -= 14;
  }

  section(title, { newPage = false, size } = {}) {
    this.heading = title;
    if (newPage || !this.page) this.addPage(size);
    else {
      this.ensure(60);
      this.y -= 10;
      this.drawHeading(title);
    }
  }

  ensure(height) {
    if (this.y - height < MARGIN + FOOTER) this.addPage();
  }

  wrap(text, font, size, maxWidth) {
    const lines = [];
    for (const paragraph of String(text).replace(/\r/g, '').replace(/\t/g, ' ').split('\n')) {
      let line = '';
      for (const rawWord of paragraph.split(' ')) {
        let word = rawWord;
        while (font.widthOfTextAtSize(word, size) > maxWidth && word.length > 1) {
          let cut = word.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(word.slice(0, cut), size) > maxWidth) cut--;
          if (line) {
            lines.push(line);
            line = '';
          }
          lines.push(word.slice(0, cut));
          word = word.slice(cut);
        }
        const candidate = line ? `${line} ${word}` : word;
        if (font.widthOfTextAtSize(candidate, size) > maxWidth && line) {
          lines.push(line);
          line = word;
        } else {
          line = candidate;
        }
      }
      lines.push(line);
    }
    return lines;
  }

  write(text, { size = 9.5, font, color = INK, x = MARGIN, maxWidth, after = 0, lineGap = 1.45 } = {}) {
    const f = font ?? this.regular;
    const width = maxWidth ?? this.width - (x - MARGIN);
    const lineHeight = size * lineGap;
    for (const line of this.wrap(text, f, size, width)) {
      this.ensure(lineHeight);
      this.y -= lineHeight;
      if (line) this.page.drawText(line, { x, y: this.y + size * 0.25, size, font: f, color });
    }
    this.y -= after;
  }

  rightText(text, y, { size = 9, font, color = INK } = {}) {
    const f = font ?? this.regular;
    const w = f.widthOfTextAtSize(text, size);
    this.page.drawText(text, { x: this.page.getWidth() - MARGIN - w, y, size, font: f, color });
  }

  rule() {
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: this.page.getWidth() - MARGIN, y: this.y },
      thickness: 0.5,
      color: RULE,
    });
  }
}

function drawDemographics(c, { client, therapist, generatedAt, dateLabel = c.loc.t.reportDate }) {
  const { t, sex, therapist: therapistName } = c.loc;
  const rows = [
    [t.clientName, client.full_name],
    [t.clientCode, client.client_code],
    [t.age, String(client.age)],
    [t.sex, sex(client.sex)],
    [t.therapist, therapistName(therapist)],
    [dateLabel, day(generatedAt)],
  ];
  for (const [label, value] of rows) {
    c.ensure(18);
    const top = c.y;
    c.write(label, { size: 9, color: MUTED, maxWidth: 120 });
    const bottomLabel = c.y;
    c.y = top;
    c.write(value, { size: 10, x: MARGIN + 130, maxWidth: c.width - 130 });
    c.y = Math.min(c.y, bottomLabel) - 4;
    c.rule();
    c.y -= 2;
  }
}

function drawScale(c, measure, previous) {
  const { min, max, bands } = measure;
  const barWidth = 300;
  const barHeight = 8;
  c.ensure(30);
  const barY = c.y - barHeight - 3;
  const span = max - min;
  const toX = (v) => MARGIN + (Math.min(Math.max(v, min), max) - min) / span * barWidth;

  bands.forEach((band, i) => {
    const start = toX(band.from);
    const end = i + 1 < bands.length ? toX(bands[i + 1].from) : MARGIN + barWidth;
    c.page.drawRectangle({ x: start, y: barY, width: Math.max(end - start - 1, 0.5), height: barHeight, color: ZONE_COLOR[band.zone] });
  });

  if (previous !== undefined && previous !== null) {
    c.page.drawRectangle({ x: toX(previous) - 1.5, y: barY - 2, width: 3, height: barHeight + 4, color: rgb(1, 1, 1), borderColor: INK, borderWidth: 0.7 });
  }
  c.page.drawRectangle({ x: toX(measure.value) - 1.5, y: barY - 3, width: 3, height: barHeight + 6, color: INK });

  // Zone marker plus word, so the classification never depends on color alone.
  const labelX = MARGIN + barWidth + 12;
  c.page.drawRectangle({ x: labelX, y: barY, width: 8, height: 8, color: ZONE_COLOR[measure.zone] });
  const label = `${c.loc.zone(measure.zone)}: ${c.loc.label(measure.band)}`;
  const saved = c.y;
  c.y = barY + 11;
  c.write(label, { size: 7.5, x: labelX + 12, maxWidth: c.page.getWidth() - MARGIN - labelX - 12, lineGap: 1.3 });
  const afterLabel = c.y;

  const ticks = [{ v: min, text: String(min) }, { v: max, text: String(max) }];
  if (measure.cutoff !== undefined) ticks.push({ v: measure.cutoff, text: fill(c.loc.t.cutoff, { value: measure.cutoff }) });
  const tickY = barY - 11;
  for (const tick of ticks) {
    const w = c.regular.widthOfTextAtSize(tick.text, 6.5);
    const x = Math.min(Math.max(toX(tick.v) - w / 2, MARGIN), MARGIN + barWidth - w);
    c.page.drawText(tick.text, { x, y: tickY, size: 6.5, font: c.regular, color: MUTED });
  }
  c.y = Math.min(saved - 30, afterLabel);
}

const ZONE_RANK = { neutral: 0, green: 1, yellow: 2, red: 3, severe: 4 };

/** Most severe first. Array.sort is stable, so ties keep their usual order. */
const bySeverity = (rank) => (a, b) => rank(b) - rank(a);

/** An instrument ranks by its worst measure. Within a zone, one with a safety alert comes first. */
function instrumentSeverity(results) {
  if (!results.length) return -1;
  const { scores } = results[results.length - 1];
  const worst = Math.max(...scores.measures.map((m) => ZONE_RANK[m.zone] ?? 0));
  return worst * 2 + (scores.alerts?.length ? 1 : 0);
}

/** Upper estimate of the space an administered instrument needs, used to keep it on one page. */
function estimateInstrumentHeight(results) {
  const latest = results[results.length - 1];
  const hasPre = results.length > 1;
  const measures = latest.scores.measures.reduce((total, m) => {
    if (m.bands) return total + 50 + (hasPre ? 11 : 0);
    if (m.categorical && m.zone !== 'neutral') return total + 30 + (hasPre ? 11 : 0);
    return total + 16 + (hasPre ? 11 : 0);
  }, 0);
  return 40 + measures + (latest.scores.summary ? 28 : 0);
}

function drawMeasure(c, measure, previousMeasure, preDate) {
  // The Pre line stays on the same page as the score it belongs to.
  const preLine = previousMeasure && preDate ? 11 : 0;
  c.ensure((measure.bands ? 44 : measure.categorical && measure.zone !== 'neutral' ? 26 : 14) + preLine);
  const { t, label, display, zone } = c.loc;
  const unit = measure.unit ? ` ${label(measure.unit)}` : '';
  const scale = measure.bands ? fill(t.outOf, { max: measure.max }) : '';
  const zoned = measure.categorical && measure.zone !== 'neutral';
  const valueText = zoned ? '' : `${display(measure)}${scale}${unit}`;
  const top = c.y;
  c.write(label(measure.label), { size: 8.5, font: c.bold, maxWidth: c.width - 150 });
  if (valueText) c.rightText(valueText, top - 10, { size: 8.5, font: c.bold });

  if (zoned) {
    c.page.drawRectangle({ x: MARGIN, y: c.y - 10, width: 8, height: 8, color: ZONE_COLOR[measure.zone] });
    c.write(`${zone(measure.zone)}: ${display(measure)}`, { size: 8.5, x: MARGIN + 12 });
  } else if (measure.bands) {
    const prev = previousMeasure && !previousMeasure.categorical ? previousMeasure.value : null;
    drawScale(c, measure, prev);
  }
  if (previousMeasure && preDate) {
    const band = previousMeasure.band ? ` (${label(previousMeasure.band)})` : '';
    const prior = previousMeasure.categorical ? display(previousMeasure) : `${display(previousMeasure)}${band}`;
    c.write(`${t.pre}, ${preDate}: ${prior}`, { size: 7.5, color: MUTED });
  }
  c.y -= 4;
}

function drawInstrument(c, instrument, results) {
  const { t, label, instrumentName, language } = c.loc;
  const needed = results.length ? Math.min(estimateInstrumentHeight(results), 640) : 40;
  // A long list without scales, such as an interview, may run on to the next page.
  const splits = needed > 400 && !results[results.length - 1].scores.measures.some((m) => m.bands);
  c.ensure(splits ? 160 : needed);
  c.y -= 4;
  c.page.drawRectangle({ x: MARGIN, y: c.y - 15, width: c.width, height: 15, color: WASH });
  const headY = c.y - 11;
  c.page.drawText(instrument.code, { x: MARGIN + 5, y: headY, size: 9.5, font: c.bold, color: INK });
  const codeWidth = c.bold.widthOfTextAtSize(instrument.code, 9.5);
  c.page.drawText(instrumentName(instrument), { x: MARGIN + 12 + codeWidth, y: headY, size: 8, font: c.regular, color: MUTED });
  c.y -= 19;

  if (!results.length) {
    c.write(t.notAdministered, { size: 8.5, color: MUTED, after: 4 });
    return;
  }

  const latest = results[results.length - 1];
  const baseline = results.length > 1 ? results.find((r) => r.phase === 'pre') ?? results[0] : null;
  const phaseWord = latest.phase === 'pre' ? t.pre : t.post;
  const count = results.length > 1 ? fill(t.administration, { n: results.length }) : '';
  // The form language can affect interpretation, so note it when it differs from the report's.
  const form = (latest.language ?? 'en') !== language ? `, ${t.otherForm}` : '';
  c.write(`${phaseWord}, ${day(latest.submitted_at)}${count}${form}`, { size: 7.5, color: MUTED, after: 2 });

  const measures = [...latest.scores.measures].sort(bySeverity((m) => ZONE_RANK[m.zone] ?? 0));
  for (const measure of measures) {
    const previous = baseline?.scores.measures.find((m) => m.key === measure.key);
    drawMeasure(c, measure, previous, baseline && baseline.id !== latest.id ? day(baseline.submitted_at) : null);
  }
  if (latest.scores.summary) c.write(label(latest.scores.summary), { size: 8, color: MUTED, after: 3 });
}

async function drawQeegPage(doc, c, sourceBytes) {
  const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const sourcePage = source.getPage(1);
  const rotation = ((sourcePage.getRotation().angle % 360) + 360) % 360;
  const [embedded] = await doc.embedPdf(source, [1]);
  const quarterTurn = rotation === 90 || rotation === 270;
  const visibleW = quarterTurn ? embedded.height : embedded.width;
  const visibleH = quarterTurn ? embedded.width : embedded.height;

  c.section(c.loc.t.qeegMap, { newPage: true, size: visibleW > visibleH ? [A4[1], A4[0]] : A4 });
  c.write(c.loc.t.qeegMapNote, { size: 8.5, color: MUTED, after: 8 });

  const availW = c.page.getWidth() - MARGIN * 2;
  const availH = c.y - MARGIN - FOOTER;
  const scale = Math.min(availW / visibleW, availH / visibleH);
  const w = visibleW * scale;
  const h = visibleH * scale;
  const left = MARGIN + (availW - w) / 2;
  const bottom = c.y - h;
  const placement = {
    0: { x: left, y: bottom },
    90: { x: left, y: bottom + h },
    180: { x: left + w, y: bottom + h },
    270: { x: left + w, y: bottom },
  }[rotation];
  c.page.drawPage(embedded, { ...placement, xScale: scale, yScale: scale, rotate: degrees(-rotation) });
  c.y = bottom - 6;
}

function drawAnalysis(c, analysis) {
  c.write(analysis.basis, { size: 9, color: MUTED, after: 8 });
  for (const band of analysis.bands) {
    c.ensure(50);
    c.write(`${band.name} (${band.range})`, { size: 10.5, font: c.bold, after: 1 });
    c.write(band.function, { size: 8.5, color: MUTED, after: 3 });
    for (const statement of band.statements) c.write(statement, { size: 9.5, after: 2 });
    if (band.note) c.write(fill(c.loc.t.clinicianNote, { note: band.note }), { size: 9, after: 2 });
    c.y -= 7;
  }
}

async function startDocument(language, title) {
  const loc = { ...LOCALES[language], language };
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  doc.setTitle(title(loc.t));
  doc.setProducer(EN_TEXT.portalName);
  doc.setCreator(EN_TEXT.portalName);
  const regular = await doc.embedFont(regularFont, { subset: true });
  const bold = await doc.embedFont(boldFont, { subset: true });
  return { doc, c: new Canvas(doc, regular, bold, loc), t: loc.t };
}

/** First page heading, with the logo at the top right. */
async function drawTitle(doc, c, title) {
  c.addPage();
  const top = c.y;
  const bytes = LOGO[c.loc.language];
  let reserved = 0;
  if (bytes) {
    const [logo] = await doc.embedPdf(bytes);
    const width = logo.width * (LOGO_HEIGHT / logo.height);
    c.page.drawPage(logo, { x: c.page.getWidth() - MARGIN - width, y: top - LOGO_HEIGHT, width, height: LOGO_HEIGHT });
    reserved = width + 20;
  }
  c.write(title, { size: 21, font: c.bold, maxWidth: c.width - reserved, after: 3 });
  c.write(c.loc.t.portalName, { size: 10, color: MUTED, maxWidth: c.width - reserved, after: 14 });
  if (bytes) c.y = Math.min(c.y, top - LOGO_HEIGHT - 8);
}

function drawFooters(doc, c, client) {
  const { t } = c.loc;
  const pages = doc.getPages();
  pages.forEach((page, i) => {
    const y = 26;
    page.drawLine({ start: { x: MARGIN, y: y + 12 }, end: { x: page.getWidth() - MARGIN, y: y + 12 }, thickness: 0.5, color: RULE });
    page.drawText(fill(t.footer, { code: client.client_code }), { x: MARGIN, y, size: 7.5, font: c.regular, color: MUTED });
    const label = fill(t.page, { page: i + 1, pages: pages.length });
    page.drawText(label, { x: page.getWidth() - MARGIN - c.regular.widthOfTextAtSize(label, 7.5), y, size: 7.5, font: c.regular, color: MUTED });
  });
}

const ANSWER_WIDTH = 165;

/** A question with written text or a list below it. Long answers may run on to the next page. */
function drawLongAnswer(c, question, lines, note) {
  c.ensure(44);
  c.write(question, { size: 9, after: 1 });
  for (const line of lines) c.write(line, { size: 9, font: c.bold, x: MARGIN + 10 });
  if (note) c.write(note, { size: 8.5, x: MARGIN + 10 });
  c.y -= 4;
  c.rule();
  c.y -= 1;
}

/** One question, its answer, and any note, kept together on a page. */
function drawAnswerRow(c, question, answer, answered, note) {
  const size = 9;
  const questionWidth = c.width - ANSWER_WIDTH - 12;
  const answerFont = answered ? c.bold : c.regular;
  const lines = Math.max(c.wrap(question, c.regular, size, questionWidth).length, c.wrap(answer, answerFont, size, ANSWER_WIDTH).length);
  const noteLines = note ? c.wrap(note, c.regular, 8.5, c.width - 10).length : 0;
  c.ensure(lines * size * 1.45 + noteLines * 8.5 * 1.45 + 8);
  const top = c.y;
  c.write(question, { size, maxWidth: questionWidth });
  const afterQuestion = c.y;
  c.y = top;
  c.write(answer, { size, font: answerFont, color: answered ? INK : MUTED, x: MARGIN + questionWidth + 12, maxWidth: ANSWER_WIDTH });
  c.y = Math.min(afterQuestion, c.y);
  if (note) c.write(note, { size: 8.5, x: MARGIN + 10 });
  c.y -= 4;
  c.rule();
  c.y -= 1;
}

function drawQuestionnaire(c, instrument, result, newPage) {
  const { t, label, instrumentName, language } = c.loc;
  const georgian = language === 'ka';
  c.section(`${instrument.code} · ${instrumentName(instrument)}`, { newPage });

  const phase = result.phase === 'pre' ? t.pre : t.post;
  const otherForm = (result.language ?? 'en') !== language ? ` · ${t.otherFormNote}` : '';
  c.write(`${phase}, ${day(result.submitted_at)}${otherForm}`, { size: 8, color: MUTED, after: 4 });
  c.write(georgian ? instrument.instructionsKa : instrument.instructions, { size: 8.5, color: MUTED, after: 6 });

  for (const section of instrument.sections) {
    const title = georgian ? section.titleKa : section.title;
    if (title) {
      c.ensure(36);
      c.y -= 4;
      c.write(title, { size: 9.5, font: c.bold, after: 3 });
    }
    const intro = georgian ? section.introKa : section.intro;
    if (intro) c.write(intro, { size: 8, color: MUTED, after: 3 });
    for (const item of section.items) {
      const value = result.answers[item.id];
      const options = content.optionSets[item.optionSet ?? section.optionSet];
      const optionText = (v) => {
        const option = options?.find((o) => o.value === v);
        return option ? (georgian ? option.labelKa : option.label) : String(v);
      };
      const text = georgian ? item.textKa : item.text;
      const question = typeof item.id === 'number' ? `${item.id}. ${text}` : text;
      const written = result.answers[noteKey(item.id)];
      const note = written ? fill(t.note, { note: written }) : null;
      if (value === undefined) drawAnswerRow(c, question, item.optional ? t.notRecorded : t.notApplicable, false, note);
      else if (item.type === 'text') drawLongAnswer(c, question, [value], note);
      else if (item.type === 'multi') drawLongAnswer(c, question, value.map((v) => `• ${optionText(v)}`), note);
      else drawAnswerRow(c, question, optionText(value), true, note);
    }
  }

  c.ensure(60);
  c.y -= 10;
  c.write(t.scoring, { size: 10, font: c.bold, color: ACCENT, after: 4 });
  for (const measure of result.scores.measures) drawMeasure(c, measure, null, null);
  if (result.scores.summary) c.write(label(result.scores.summary), { size: 8, color: MUTED, after: 3 });
}

/**
 * Prints completed questionnaires with their answers. results holds parsed results, in the
 * order to print them. The wording comes from the current content files.
 */
export async function generateQuestionnairePdf({ client, therapist, results, language = 'en', generatedAt = new Date().toISOString() }) {
  const { doc, c, t } = await startDocument(language, (text) => text.questionnaireTitle);
  await drawTitle(doc, c, t.questionnaireTitle);
  c.section(t.clientInformation);
  drawDemographics(c, { client, therapist, generatedAt, dateLabel: t.exportDate });

  results.forEach((result, i) => {
    const instrument = instruments.find((x) => x.id === result.instrument_id);
    if (instrument) drawQuestionnaire(c, instrument, result, i > 0);
  });
  drawFooters(doc, c, client);
  return Buffer.from(await doc.save());
}

/**
 * Builds the full report. resultsByInstrument maps instrument id to chronological results
 * with parsed scores; qeeg is { bytes } for the confirmed baseline map, or null.
 */
export async function generateReport({ client, therapist, resultsByInstrument, qeeg, findings, language = 'en', generatedAt = new Date().toISOString() }) {
  const { doc, c, t } = await startDocument(language, (text) => text.documentTitle);
  await drawTitle(doc, c, t.documentTitle);

  c.section(t.clientInformation);
  drawDemographics(c, { client, therapist, generatedAt });

  c.section(t.assessment);
  c.write(client.assessment_text.trim() || t.noAssessment, { size: 10, lineGap: 1.55 });

  c.section(t.psychometric, { newPage: true });
  c.write(t.legend, { size: 8, color: MUTED, after: 4 });
  const ordered = [...instruments].sort(bySeverity((i) => instrumentSeverity(resultsByInstrument[i.id] ?? [])));
  for (const instrument of ordered) drawInstrument(c, instrument, resultsByInstrument[instrument.id] ?? []);

  if (qeeg) {
    await drawQeegPage(doc, c, qeeg.bytes);
    c.section(t.qeegAnalysis, { newPage: true });
    drawAnalysis(c, buildAnalysis(findings, language));
  } else {
    c.section(t.qeegNone, { newPage: true });
    c.write(t.qeegNoneText, { size: 10 });
  }

  drawFooters(doc, c, client);
  return Buffer.from(await doc.save());
}
