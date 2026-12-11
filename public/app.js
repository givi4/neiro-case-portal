// Psychological Case Portal front end. All text reaches the DOM through h(), which never parses HTML.
import { librarySections, tagsOf } from '/library.js';

const ZONE_WORD = { green: 'Green', yellow: 'Yellow', red: 'Red', severe: 'Dark red', neutral: 'Descriptive' };
const FINDING_LABEL = { not_recorded: 'Not recorded', expected: 'Within expected range' };
const TAB_KEY = 'portal-tab-session';
const LANG_KEY = 'portal-form-language';
const REPORT_LANG_KEY = 'portal-report-language';

// Text for the client-facing assessment pages only. The rest of the portal is in English.
const FORM_TEXT = {
  en: {
    clientDetails: 'Client details',
    fullName: 'Client full name',
    age: 'Age',
    sex: 'Sex',
    select: 'Select',
    sexes: { Female: 'Female', Male: 'Male', Other: 'Other' },
    clientCode: 'Client code / ID',
    therapist: 'Therapist',
    selectTherapist: 'Select a therapist',
    continue: 'Continue to the questions',
    editDetails: 'Edit client details',
    submit: 'Submit / Save Results',
    progress: (done, total) => `${done} of ${total} answered`,
    progressRequired: (done, total) => `${done} of ${total} required answered`,
    optional: 'optional',
    required: 'required',
    note: 'Note',
    missing: (n) => (n === 1 ? 'Please answer the highlighted question.' : `Please answer the ${n} highlighted questions.`),
    thanks: 'Thank you',
    saved: (code, name) => `The ${code} results have been saved to the case held by ${name}.`,
    another: 'Start another assessment for this client',
    finish: 'Finish',
  },
  ka: {
    clientDetails: 'კლიენტის მონაცემები',
    fullName: 'კლიენტის სახელი, გვარი',
    age: 'ასაკი',
    sex: 'სქესი',
    select: 'აირჩიეთ',
    sexes: { Female: 'მდედრობითი', Male: 'მამრობითი', Other: 'სხვა' },
    clientCode: 'კლიენტის კოდი / ID',
    therapist: 'თერაპევტი',
    selectTherapist: 'აირჩიეთ თერაპევტი',
    continue: 'კითხვებზე გადასვლა',
    editDetails: 'მონაცემების შეცვლა',
    submit: 'შედეგების გაგზავნა / შენახვა',
    progress: (done, total) => `პასუხი გაცემულია: ${done} / ${total}`,
    progressRequired: (done, total) => `სავალდებულო პასუხები: ${done} / ${total}`,
    optional: 'არასავალდებულო',
    required: 'სავალდებულო',
    note: 'შენიშვნა',
    missing: (n) => (n === 1 ? 'გთხოვთ, უპასუხოთ მონიშნულ კითხვას.' : `გთხოვთ, უპასუხოთ მონიშნულ კითხვებს (${n}).`),
    thanks: 'გმადლობთ',
    saved: (code, name) => `${code} შედეგები შენახულია თერაპევტის ქეისში: ${name}.`,
    another: 'ამ კლიენტისთვის სხვა ტესტის დაწყება',
    finish: 'დასრულება',
  },
};

const NO_FILTER = { query: '', group: null, situation: null };
const state = { libraryFilter: { ...NO_FILTER }, session: null, admin: false, business: false, businessPeriod: '12m', notice: null, catalog: null, prefill: null, formDirty: false, openCards: new Set(), lang: 'en', reportLang: 'en' };

try {
  if (localStorage.getItem(LANG_KEY) === 'ka') state.lang = 'ka';
  if (localStorage.getItem(REPORT_LANG_KEY) === 'ka') state.reportLang = 'ka';
} catch { /* storage may be blocked, so English stays the default */ }

const formText = () => FORM_TEXT[state.lang];
const inGeorgian = () => state.lang === 'ka';
const root = document.getElementById('app');

// --- DOM helpers ---------------------------------------------------------------------------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function s(tag, attrs, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  applyAttrs(el, attrs);
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

function applyAttrs(el, attrs) {
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value' && el.tagName !== 'OPTION') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
}

const day = (iso) => (iso ? iso.slice(0, 10) : '');
const dateTime = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '');
const sizeText = (bytes) => (bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);
const therapistLabel = (t) => (t.title ? `${t.name} (${t.title})` : t.name);

function zoneBadge(zone, text) {
  return h('span', { class: `zone zone-${zone}` }, h('span', { class: 'zone-dot', 'aria-hidden': 'true' }), `${ZONE_WORD[zone]}: ${text}`);
}

// --- API -----------------------------------------------------------------------------------
class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function api(method, url, body) {
  const options = { method, headers: { 'x-portal-request': '1' }, credentials: 'same-origin' };
  if (body instanceof FormData) options.body = body;
  else if (method !== 'GET') {
    options.headers['content-type'] = 'application/json';
    options.body = JSON.stringify(body ?? {});
  }
  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new ApiError('The portal could not be reached. Check the Wi-Fi connection.', 0, {});
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.session && !url.startsWith('/api/auth/')) endLocalSession('Your session ended after a period of inactivity. Please enter your PIN.');
    throw new ApiError(data.error ?? 'Something went wrong.', res.status, data);
  }
  return data;
}

function endLocalSession(notice) {
  state.session = null;
  state.notice = notice ?? null;
  state.openCards.clear();
  state.libraryFilter = { ...NO_FILTER };
  try { sessionStorage.removeItem(TAB_KEY); } catch { /* storage may be blocked */ }
  if (location.hash === '#/' || location.hash === '') route();
  else leaveForHome();
}

/**
 * Goes home when a session ends. A half-filled assessment stays open, because the form needs no
 * sign-in and a long interview must not be lost. Only the signed-in header goes away.
 */
function leaveForHome() {
  if (state.formDirty && location.hash.startsWith('#/test/')) root.querySelector('.topbar')?.replaceWith(topbar());
  else location.hash = '#/';
}

const getCatalog = async () => (state.catalog ??= await api('GET', '/api/instruments'));

// --- Layout --------------------------------------------------------------------------------
function render(...content) {
  root.replaceChildren(topbar(), h('main', null, content));
  window.scrollTo(0, 0);
}

/** The center's logo in the form's language. The white version replaces the black one on dark screens. */
function formLogo() {
  const [code, name, width] = inGeorgian() ? ['ka', 'ნეირო', 110] : ['en', 'Neiro', 91];
  return h('picture', { class: 'form-logo' },
    h('source', { srcset: `/brand/logo-${code}-white.png`, media: '(prefers-color-scheme: dark)' }),
    h('img', { src: `/brand/logo-${code}-black.png`, alt: name, width: String(width), height: '56' }));
}

function topbar() {
  const home = state.session ? '#/panel' : '#/';
  return h('header', { class: 'topbar' },
    h('a', { class: 'brand', href: home }, 'Psychological Case Portal'),
    state.session
      ? [
          h('span', { class: 'who' }, therapistLabel(state.session)),
          h('button', { onclick: changePinDialog }, 'Change PIN'),
          h('button', { onclick: exitDialog }, 'Exit case area'),
        ]
      : null);
}

function errorBox() {
  return h('p', { class: 'msg-err', role: 'alert', hidden: true });
}

function showError(box, err) {
  box.textContent = err?.message ?? String(err);
  box.hidden = false;
}

// --- PIN dialogs ---------------------------------------------------------------------------
function pinField(label, autofocus) {
  const input = h('input', {
    class: 'pin-input', type: 'password', inputmode: 'numeric', autocomplete: 'off', pattern: '[0-9]{4}',
    maxlength: '4', required: true, 'aria-label': label, autofocus,
  });
  return { input, field: h('label', { class: 'field' }, label, input) };
}

function openDialog(content) {
  const dialog = h('dialog', null, content);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function enterDialog(therapist) {
  const firstUse = !therapist.hasPin;
  const pin = pinField(firstUse ? 'Choose a 4-digit PIN' : 'Enter your 4-digit PIN', true);
  const confirm = firstUse ? pinField('Enter the same PIN again') : null;
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, firstUse ? 'Set PIN and enter' : 'Enter');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        const res = await api('POST', '/api/auth/enter', { therapistId: therapist.id, pin: pin.input.value, confirmPin: confirm?.input.value });
        state.session = res.therapist;
        state.notice = null;
        try { sessionStorage.setItem(TAB_KEY, '1'); } catch { /* storage may be blocked */ }
        dialog.close();
        location.hash = '#/panel';
      } catch (err) {
        showError(error, err);
        pin.input.value = '';
        if (confirm) confirm.input.value = '';
        pin.input.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, therapistLabel(therapist)),
    firstUse ? h('p', { class: 'small muted' }, 'This is your first time entering. The PIN you choose here is required every time you enter or exit your case area.') : null,
    pin.field, confirm?.field, error,
    firstUse ? null : h('div', null, h('button', {
      type: 'button',
      class: 'link-btn',
      onclick: () => { dialog.close(); resetPinDialog(therapist); },
    }, 'Forgot your PIN or locked out?')),
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

function changePinDialog() {
  const current = pinField('Current PIN', true);
  const next = pinField('New 4-digit PIN');
  const again = pinField('Enter the new PIN again');
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Change PIN');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await api('POST', '/api/auth/change-pin', { currentPin: current.input.value, newPin: next.input.value, confirmPin: again.input.value });
        form.replaceChildren(
          h('h2', null, 'PIN changed'),
          h('p', null, 'Use your new PIN from now on. Any other device signed in to your case area has been signed out.'),
          h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'primary', onclick: () => dialog.close() }, 'Done')));
      } catch (err) {
        showError(error, err);
        for (const field of [current, next, again]) field.input.value = '';
        current.input.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, 'Change your PIN'), current.field, next.field, again.field, error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

function resetPinDialog(therapist) {
  const masterKey = h('input', { type: 'password', autocomplete: 'off', required: true, autofocus: true });
  const next = pinField('New 4-digit PIN');
  const again = pinField('Enter the new PIN again');
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Reset PIN');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await api('POST', '/api/auth/reset-pin', { therapistId: therapist.id, masterKey: masterKey.value, newPin: next.input.value, confirmPin: again.input.value });
        dialog.close();
        enterDialog({ ...therapist, hasPin: true });
      } catch (err) {
        showError(error, err);
        masterKey.value = '';
        next.input.value = '';
        again.input.value = '';
        masterKey.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, `Reset PIN for ${therapist.name}`),
    h('p', { class: 'small muted' }, 'Enter the master key to set a new PIN. Your cases are not changed.'),
    h('label', { class: 'field' }, 'Master key', masterKey),
    next.field, again.field, error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

function deleteClientDialog(client, detail) {
  const qeegCount = detail.qeegFiles.length;
  const counts = [
    `${detail.results.length} test ${detail.results.length === 1 ? 'result' : 'results'}`,
    `${detail.reports.length} PDF ${detail.reports.length === 1 ? 'report' : 'reports'}`,
    `${qeegCount} QEEG ${qeegCount === 1 ? 'file' : 'files'}`,
  ].join(', ');
  const pin = pinField('Enter your PIN to confirm', true);
  const error = errorBox();
  const submit = h('button', { class: 'danger', type: 'submit' }, 'Delete client');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        const res = await api('DELETE', `/api/clients/${client.id}`, { pin: pin.input.value });
        state.notice = `${client.fullName} was moved to Recently deleted and will be permanently removed on ${day(res.purgeAt)}.`;
        state.openCards.clear();
        dialog.close();
        location.hash = '#/panel';
      } catch (err) {
        showError(error, err);
        pin.input.value = '';
        pin.input.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, `Delete ${client.fullName}?`),
    h('p', null, `This removes code ${client.clientCode}, the verbal assessment, ${counts}, and any alerts from your cases. You can restore them from Recently deleted for ${detail.retentionDays} days. After that, they are permanently removed.`),
    detail.alerts.length ? h('p', { class: 'msg-err' }, `This client has ${detail.alerts.length} unacknowledged ${detail.alerts.length === 1 ? 'alert' : 'alerts'}.`) : null,
    pin.field, error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

function deleteNowDialog({ name, detail, url, onDone }) {
  const pin = pinField('Enter your PIN to confirm', true);
  const error = errorBox();
  const submit = h('button', { class: 'danger', type: 'submit' }, 'Delete now');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await api('POST', url, { pin: pin.input.value });
        dialog.close();
        onDone();
      } catch (err) {
        showError(error, err);
        pin.input.value = '';
        pin.input.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, `Delete ${name} now?`),
    h('p', null, `${detail} This cannot be undone.`),
    pin.field, error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

function exitDialog() {
  const pin = pinField('Enter your PIN to exit', true);
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Exit');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await api('POST', '/api/auth/exit', { pin: pin.input.value });
        dialog.close();
        endLocalSession();
      } catch (err) {
        showError(error, err);
        pin.input.value = '';
        pin.input.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, 'Exit case area'), pin.field, error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Stay'), submit));
  const dialog = openDialog(form);
}

function confirmDialog({ title, body, actionLabel, danger, checkbox }) {
  return new Promise((resolve) => {
    let result = false;
    const box = checkbox ? h('input', { type: 'checkbox', required: true }) : null;
    const form = h('form', { onsubmit: (e) => { e.preventDefault(); result = true; dialog.close(); } },
      h('h2', null, title),
      h('p', null, body),
      box ? h('label', { class: 'row small' }, box, h('span', { style: 'flex:1' }, checkbox)) : null,
      h('div', { class: 'dialog-actions' },
        h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        h('button', { type: 'submit', class: danger ? 'danger' : 'primary' }, actionLabel)));
    const dialog = openDialog(form);
    dialog.addEventListener('close', () => resolve(result));
  });
}

// --- Landing page --------------------------------------------------------------------------
async function landingPage() {
  const [{ therapists }, stats, catalog] = await Promise.all([api('GET', '/api/therapists'), api('GET', '/api/stats'), getCatalog()]);
  render(
    state.notice ? h('p', { class: 'notice', role: 'status' }, state.notice) : null,
    h('div', { class: 'grid-2' }, therapistCard(therapists), addTherapistCard()),
    dashboardCard(stats),
    h('section', { class: 'card' },
      h('h2', null, 'Assessments'),
      h('p', { class: 'muted small', style: 'margin:-6px 0 12px' }, 'Results are saved to the case of the therapist selected on the form.'),
      libraryBrowser(catalog)),
    h('section', { class: 'card report-bar' },
      h('div', null,
        h('h2', null, 'Business analytics'),
        h('p', { class: 'small muted' }, 'Totals for running the practice, with no client details. Needs the business passcode.')),
      h('button', { onclick: businessEntryDialog }, 'Open analytics')),
    h('section', { class: 'card report-bar' },
      h('div', null,
        h('h2', null, 'Administration'),
        h('p', { class: 'small muted' }, 'Rename or delete therapists, assign unassigned cases, and set the business passcode. Needs the master key.')),
      h('button', { onclick: adminEntryDialog }, 'Open administration')));
}

function secretEntryDialog({ title, label, send, onOpen }) {
  const secret = h('input', { type: 'password', autocomplete: 'off', required: true, autofocus: true });
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Open');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await send(secret.value);
        dialog.close();
        onOpen();
      } catch (err) {
        showError(error, err);
        secret.value = '';
        secret.focus();
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, title),
    h('label', { class: 'field' }, label, secret),
    error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

// --- Administration ------------------------------------------------------------------------
function adminEntryDialog() {
  secretEntryDialog({
    title: 'Open administration',
    label: 'Master key',
    send: (masterKey) => api('POST', '/api/admin/enter', { masterKey }),
    onOpen: () => {
      state.admin = true;
      location.hash = '#/admin';
    },
  });
}

function businessPasscodeCard(isSet) {
  const passcode = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: '8', maxlength: '72' });
  const confirm = h('input', { type: 'password', autocomplete: 'new-password', required: true, maxlength: '72' });
  const error = errorBox();
  const status = h('p', { class: 'small', role: 'status' });
  const SET_TEXT = 'A passcode is set. Choosing a new one signs out anyone using analytics.';
  const help = h('p', { class: 'small muted' }, isSet ? SET_TEXT : 'No passcode is set yet, so no one can open Business analytics. Use a different passcode from the master key.');
  return h('section', { class: 'card stack' },
    h('h2', null, 'Business analytics passcode'),
    help,
    h('form', {
      class: 'stack',
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        status.textContent = '';
        try {
          await api('POST', '/api/admin/business-login', { passcode: passcode.value, confirm: confirm.value });
          passcode.value = '';
          confirm.value = '';
          help.textContent = SET_TEXT;
          status.textContent = 'Passcode saved.';
        } catch (err) { showError(error, err); }
      },
    },
      h('div', { class: 'field-grid' },
        h('label', { class: 'field' }, 'New passcode (8 or more characters)', passcode),
        h('label', { class: 'field' }, 'Enter it again', confirm)),
      error,
      h('div', { class: 'row' }, h('button', { type: 'submit' }, 'Save passcode'), status)));
}

// --- Business analytics ---------------------------------------------------------------------
function businessEntryDialog() {
  secretEntryDialog({
    title: 'Open business analytics',
    label: 'Business passcode',
    send: (passcode) => api('POST', '/api/business/enter', { passcode }),
    onOpen: () => {
      state.business = true;
      location.hash = '#/business';
    },
  });
}

const PERIOD_LABELS = { '30d': 'Last 30 days', '90d': 'Last 90 days', '12m': 'Last 12 months', all: 'All time' };
const CASE_MIX_ZONES = ['severe', 'red', 'yellow', 'green'];

/** A hidden small group reaches the page as null. */
const shown = (value, suffix = '') => (value === null || value === undefined ? '<5' : `${value}${suffix}`);

function statTile(value, label, tip) {
  return h('div', { class: 'tile', 'data-tip': tip },
    h('div', { class: 'tile-value' }, shown(value)),
    h('div', { class: 'tile-label' }, label));
}

/** Monthly columns from a zero baseline. One measure each, so no chart needs two scales. */
function columnChart(title, rows, valueKey, unit) {
  const W = 420;
  const H = 150;
  const pad = { l: 24, r: 6, t: 16, b: 22 };
  const max = Math.max(1, ...rows.map((r) => r[valueKey]));
  const slot = (W - pad.l - pad.r) / rows.length;
  const barWidth = Math.min(slot - 4, 18);
  const y = (v) => pad.t + (1 - v / max) * (H - pad.t - pad.b);
  const baseline = H - pad.b;
  const monthName = (month) => new Date(`${month}-15T00:00:00Z`).toLocaleString('en', { month: 'short', timeZone: 'UTC' });
  const total = rows.reduce((sum, r) => sum + r[valueKey], 0);
  return h('div', { class: 'stack', style: 'gap:6px' },
    h('h3', null, title),
    s('svg', { class: 'trend', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}: ${total} over the last 12 months, highest month ${max}.` },
      s('line', { class: 'cut', x1: pad.l, x2: W - pad.r, y1: y(max), y2: y(max) }),
      s('text', { x: pad.l - 5, y: y(max) + 4, 'text-anchor': 'end' }, String(max)),
      s('text', { x: pad.l - 5, y: baseline + 4, 'text-anchor': 'end' }, '0'),
      s('line', { class: 'axis', x1: pad.l, x2: W - pad.r, y1: baseline, y2: baseline }),
      rows.map((row, i) => {
        const value = row[valueKey];
        const x = pad.l + i * slot + (slot - barWidth) / 2;
        const top = y(value);
        const r = Math.min(4, baseline - top);
        return [
          value ? s('path', { class: 'column', d: `M${x} ${baseline}V${top + r}Q${x} ${top} ${x + r} ${top}H${x + barWidth - r}Q${x + barWidth} ${top} ${x + barWidth} ${top + r}V${baseline}Z` }) : null,
          i % 2 === 1 || rows.length < 7 ? s('text', { x: x + barWidth / 2, y: H - 6, 'text-anchor': 'middle' }, monthName(row.month)) : null,
          s('rect', { class: 'hit', x: pad.l + i * slot, y: pad.t, width: slot, height: baseline - pad.t, 'data-tip': `${row.month}: ${value} ${value === 1 ? unit[0] : unit[1]}` }),
        ];
      })),
    h('details', { class: 'small' },
      h('summary', null, 'Show as a table'),
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Month'), h('th', null, title))),
        h('tbody', null, rows.map((row) => h('tr', null, h('td', null, row.month), h('td', { class: 'num' }, String(row[valueKey])))))))));
}

function caseMixTable(rows) {
  const zoneHead = (zone) => h('th', null, h('span', { class: `zone zone-${zone}` }, h('span', { class: 'zone-dot', 'aria-hidden': 'true' }), ZONE_WORD[zone]));
  return h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, h('th', null, 'Test'), h('th', null, 'Clients'), CASE_MIX_ZONES.map(zoneHead), h('th', { style: 'min-width:120px' }, 'Share'))),
    h('tbody', null, rows.map((row) => {
      const visible = CASE_MIX_ZONES.filter((z) => row.zones[z]);
      const sum = visible.reduce((a, z) => a + row.zones[z], 0);
      // Hidden groups stay in the bar as grey, so the visible zones keep their true share.
      const hidden = row.clients - sum;
      return h('tr', null,
        h('td', { class: 'nowrap' }, row.code),
        h('td', { class: 'num' }, shown(row.clients)),
        CASE_MIX_ZONES.map((z) => h('td', { class: 'num' }, shown(row.zones[z]))),
        h('td', null, sum && row.clients ? h('div', { class: 'scale', style: 'margin:0' },
          visible.map((z) => h('span', { class: `scale-seg seg-${z}`, style: `width:${(row.zones[z] / row.clients) * 100}%`, 'data-tip': `${ZONE_WORD[z]}: ${row.zones[z]} clients` })),
          hidden > 0 ? h('span', { class: 'scale-seg seg-hidden', style: `width:${(hidden / row.clients) * 100}%`, 'data-tip': 'Small groups, hidden so no one can be picked out' }) : null) : h('span', { class: 'small muted' }, 'Too few to show')));
    }))));
}

function outcomesTable(rows) {
  return h('div', { class: 'table-wrap' }, h('table', null,
    h('thead', null, h('tr', null, ['Test', 'Measure', 'Clients', 'Average Pre', 'Average Post', 'Change', 'Improved', 'No change', 'Worse', 'Left clinical range'].map((t) => h('th', null, t)))),
    h('tbody', null, rows.map((row) => (row.pairs === null
      ? h('tr', null, h('td', { class: 'nowrap' }, row.code), h('td', null, row.label), h('td', { class: 'num' }, '<5'), h('td', { colspan: '7', class: 'small muted' }, 'Too few clients to show'))
      : h('tr', null,
          h('td', { class: 'nowrap' }, row.code),
          h('td', null, row.label),
          h('td', { class: 'num' }, String(row.pairs)),
          h('td', { class: 'num' }, String(row.preMean)),
          h('td', { class: 'num' }, String(row.postMean)),
          h('td', { class: 'num', 'data-tip': row.higherIsBetter ? 'On this scale, higher is better' : 'On this scale, lower is better' }, row.change > 0 ? `+${row.change}` : String(row.change)),
          h('td', { class: 'num' }, `${row.improvedPct}%`),
          h('td', { class: 'num' }, `${row.unchangedPct}%`),
          h('td', { class: 'num' }, `${row.worsenedPct}%`),
          h('td', { class: 'num', 'data-tip': row.leftClinicalPct === null ? 'Fewer than 5 clients started in the clinical range' : `Of ${row.clinicalAtPre} clients who started in the clinical range` }, shown(row.leftClinicalPct, '%'))))))));
}

function safetyRows(rows) {
  return h('div', { class: 'table-wrap' }, h('table', null,
    h('tbody', null, rows.map(([label, value, note]) => h('tr', null,
      h('td', null, label, note ? h('div', { class: 'small muted' }, note) : null),
      h('td', { class: 'num', style: 'text-align:right;font-weight:600' }, value))))));
}

async function businessPage() {
  let data;
  try {
    data = await api('GET', `/api/business/overview?period=${state.businessPeriod}`);
  } catch (err) {
    if (err.status !== 401) throw err;
    state.business = false;
    state.notice = 'The business session ended. Enter the passcode to open analytics again.';
    location.hash = '#/';
    return;
  }
  const { activity, safety, outcomes } = data;
  const periodSelect = h('select', {
    'aria-label': 'Period',
    onchange: (e) => {
      state.businessPeriod = e.target.value;
      route();
    },
  }, Object.entries(PERIOD_LABELS).map(([value, label]) => h('option', { value }, label)));
  periodSelect.value = data.period;
  const hasData = activity.totalClients > 0;

  render(
    h('div', { class: 'page-head' },
      h('div', null,
        h('h1', null, 'Business analytics'),
        h('p', { class: 'muted small' }, `Groups under ${data.minGroup} clients show as <${data.minGroup}, so no one can be picked out. Scores come from screening tests and are not diagnoses.`)),
      h('div', { class: 'row' },
        periodSelect,
        h('button', { onclick: () => { location.hash = '#/'; } }, 'Leave analytics'))),

    h('section', { class: 'card stack' },
      h('h2', null, 'Activity'),
      h('div', { class: 'tiles', style: 'margin:0' },
        statTile(activity.newClients, 'New clients', 'Clients added in this period'),
        statTile(activity.activeClients, 'Active clients', 'Clients with at least one test in this period'),
        statTile(activity.testsCompleted, 'Tests completed', 'Tests submitted in this period'),
        statTile(activity.reportsGenerated, 'Reports generated', 'PDF reports made in this period'),
        statTile(activity.totalClients, 'All clients', 'All clients on file today, whatever the period')),
      h('div', { class: 'grid-2' },
        columnChart('New clients per month', activity.monthly, 'newClients', ['new client', 'new clients']),
        columnChart('Tests completed per month', activity.monthly, 'tests', ['test', 'tests']))),

    hasData ? h('section', { class: 'card stack' },
      h('h2', null, 'Who the practice serves'),
      h('div', { class: 'grid-2' },
        barChart('Active clients by sex', activity.bySex),
        barChart('Active clients by age', activity.byAge)),
      h('div', { class: 'grid-2' },
        barChart('Clients by therapist', activity.caseload.map((row) => ({ label: row.label, count: row.clients })), { wide: true }),
        barChart('Number of each test completed', activity.byInstrument, { wide: true, unit: ['test', 'tests'] }))) : null,

    h('section', { class: 'card stack' },
      h('h2', null, 'Outcomes'),
      h('p', { class: 'small muted' }, 'Compares each client\'s Pre result with their latest Post result, where that Post falls in this period. "Improved" means any change in the better direction, not a clinically proven one. Results are not split by therapist, because therapists with harder cases would look worse. asQ and ITQ are left out, because their results are categories and not scores.'),
      h('p', null, 'Clients with both a Pre and a Post result: ', h('b', null, shown(outcomes.pairedClients))),
      outcomes.rows.length
        ? outcomesTable(outcomes.rows)
        : h('p', { class: 'empty' }, 'No client has both a Pre and a Post result in this period yet.')),

    h('section', { class: 'card stack' },
      h('h2', null, 'Case mix'),
      h('p', { class: 'small muted' }, 'Each client\'s latest result per test in this period, by color zone.'),
      data.caseMix.length ? caseMixTable(data.caseMix) : h('p', { class: 'empty' }, 'No tests were completed in this period.'),
      h('h3', null, 'Flagged together'),
      data.coOccurrence.length
        ? h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Tests', 'Clients in red or dark red on both'].map((t) => h('th', null, t)))),
            h('tbody', null, data.coOccurrence.map((p) => h('tr', null, h('td', null, `${p.a} + ${p.b}`), h('td', { class: 'num' }, String(p.clients)))))))
        : h('p', { class: 'empty' }, `No pair of tests has ${data.minGroup} or more clients in red or dark red on both.`)),

    h('section', { class: 'card stack' },
      h('h2', null, 'Safety and quality'),
      h('div', { class: 'grid-2' },
        h('div', { class: 'stack' },
          h('h3', null, 'Safety'),
          safetyRows([
            ['asQ screens completed', shown(safety.asqScreens), 'In this period'],
            ['Non-acute positive screens', shown(safety.asqNonAcute), 'In this period'],
            ['Acute positive screens', shown(safety.asqAcute), 'In this period'],
            ['Alerts raised', shown(safety.alertsRaised), 'In this period'],
            ['Median time to acknowledge an alert', safety.medianHoursToAcknowledge === null ? 'Too few' : `${safety.medianHoursToAcknowledge} hours`, 'Alerts raised in this period'],
            ['Open alerts', shown(safety.alertsOpen), 'Today'],
            ['Open critical alerts', shown(safety.criticalOpen), 'Today'],
            ['Oldest open alert', safety.oldestOpenDays === null ? 'None' : `${safety.oldestOpenDays} days`, 'Today'],
          ])),
        h('div', { class: 'stack' },
          h('h3', null, 'Quality'),
          safetyRows([
            ['Unassigned cases', String(safety.unassignedCases), 'Today. Assign these in Administration.'],
            ['Open alerts on unassigned cases', shown(safety.unassignedOpenAlerts), 'No therapist can see these until the case is assigned'],
            ['No Post test after 30 days', shown(safety.noPostAfter30Days), 'Clients first tested over 30 days ago'],
            ['Tested, with no verbal assessment', shown(safety.noVerbalAssessment), 'Today'],
            ['Client detail mismatches to review', shown(safety.openDetailMismatches), 'Today'],
          ])))),

    h('section', { class: 'card stack' },
      h('h2', null, 'Export'),
      h('p', { class: 'small muted' }, 'CSV files open in Excel. Each export is noted in the host\'s console window. A file you download is your responsibility to store safely, and it stays outside the portal\'s deletion rules.'),
      h('div', { class: 'file-row' },
        h('div', null,
          h('b', null, 'Summary'),
          h('div', { class: 'small muted' }, `Every figure on this page for ${PERIOD_LABELS[data.period].toLowerCase()}, with the same groups hidden.`)),
        h('a', { class: 'btn nowrap', href: `/api/business/export/summary?period=${data.period}`, download: '' }, 'Download CSV')),
      h('div', { class: 'file-row' },
        h('div', null,
          h('b', null, 'De-identified results'),
          h('div', { class: 'small muted' }, 'One row per score for all time, for analysis in other tools. It has a reference number instead of a name, the month instead of the date, and no notes or individual answers. asQ and clinical interview results are left out. Age and sex are blanked for rare combinations.')),
        data.rowExportAvailable
          ? h('a', { class: 'btn nowrap', href: '/api/business/export/results', download: '' }, 'Download CSV')
          : h('span', { class: 'small muted' }, `Needs ${data.minGroup} or more clients with results`))));
}

function renameTherapistDialog(therapist) {
  const name = h('input', { required: true, maxlength: '120', autocomplete: 'off', value: therapist.name, autofocus: true });
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Save name');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      submit.disabled = true;
      try {
        await api('PATCH', `/api/admin/therapists/${therapist.id}`, { name: name.value });
        dialog.close();
        route();
      } catch (err) {
        showError(error, err);
      } finally {
        submit.disabled = false;
      }
    },
  },
    h('h2', null, `Rename ${therapist.name}`),
    h('label', { class: 'field' }, 'Full name', name),
    h('p', { class: 'small muted' }, 'Their PIN and cases stay the same. PDF reports made earlier keep the old name.'),
    error,
    h('div', { class: 'dialog-actions' }, h('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'), submit));
  const dialog = openDialog(form);
}

async function deleteTherapist(therapist) {
  const cases = therapist.clientCount === 1 ? '1 case' : `${therapist.clientCount} cases`;
  const alerts = therapist.openAlerts
    ? ` ${therapist.openAlerts === 1 ? '1 unacknowledged alert goes' : `${therapist.openAlerts} unacknowledged alerts go`} with them, and no one will see ${therapist.openAlerts === 1 ? 'it' : 'them'} until the case is assigned.`
    : '';
  const ok = await confirmDialog({
    title: `Delete ${therapist.name}?`,
    body: `Their profile and PIN will be removed. Their ${cases} will be kept and moved to Unassigned.${alerts}`,
    actionLabel: 'Delete therapist',
    danger: true,
  });
  if (!ok) return;
  // Reloading shows the outcome either way, and an ended session returns to the start page.
  await api('DELETE', `/api/admin/therapists/${therapist.id}`).catch(() => {});
  route();
}

function assignControl(client, therapists) {
  const select = h('select', { 'aria-label': `Therapist for ${client.fullName}` },
    h('option', { value: '' }, 'Select a therapist'),
    therapists.map((t) => h('option', { value: String(t.id) }, therapistLabel(t))));
  const error = errorBox();
  return h('div', { class: 'stack', style: 'gap:6px' },
    h('div', { class: 'row' },
      select,
      h('button', {
        onclick: async () => {
          error.hidden = true;
          if (!select.value) return showError(error, new Error('Select a therapist first.'));
          try {
            await api('POST', `/api/admin/clients/${client.id}/assign`, { therapistId: Number(select.value) });
            route();
          } catch (err) { showError(error, err); }
          return undefined;
        },
      }, 'Assign')),
    error);
}

async function adminPage() {
  let data;
  try {
    data = await api('GET', '/api/admin/overview');
  } catch (err) {
    if (err.status !== 401) throw err;
    state.admin = false;
    state.notice = 'The administration session ended. Enter the master key to open it again.';
    location.hash = '#/';
    return;
  }
  render(
    h('div', { class: 'page-head' },
      h('h1', null, 'Administration'),
      h('button', { onclick: () => { location.hash = '#/'; } }, 'Leave administration')),
    h('section', { class: 'card stack' },
      h('h2', null, 'Therapists'),
      data.therapists.length
        ? h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Name', 'Clients', 'Open alerts', 'PIN', ''].map((t) => h('th', null, t)))),
            h('tbody', null, data.therapists.map((t) => h('tr', null,
              h('td', null, therapistLabel(t)),
              h('td', { class: 'num' }, String(t.clientCount)),
              h('td', { class: 'num' }, String(t.openAlerts)),
              h('td', { class: 'nowrap' }, t.hasPin ? 'Set' : 'Not set'),
              h('td', null, h('div', { class: 'row', style: 'justify-content:flex-end' },
                h('button', { onclick: () => renameTherapistDialog(t) }, 'Rename'),
                h('button', { class: 'danger', onclick: () => deleteTherapist(t) }, 'Delete'))))))))
        : h('p', { class: 'empty' }, 'There are no therapists.')),
    h('section', { class: 'card stack' },
      h('h2', null, 'Unassigned'),
      h('p', { class: 'small muted' }, 'Cases kept from deleted therapists. Assign a case to a therapist to open it. No one can see its results or alerts until then.'),
      data.unassigned.length
        ? h('div', { class: 'table-wrap' }, h('table', null,
            h('thead', null, h('tr', null, ['Client', 'Code / ID', 'Previous therapist', 'Tests', 'Open alerts', 'Assign to'].map((t) => h('th', null, t)))),
            h('tbody', null, data.unassigned.map((c) => h('tr', null,
              h('td', null, c.fullName),
              h('td', null, c.clientCode),
              h('td', null, c.formerTherapist ?? ''),
              h('td', { class: 'num' }, String(c.resultCount)),
              h('td', { class: 'num' }, c.openAlerts ? h('b', { class: 'danger' }, String(c.openAlerts)) : '0'),
              h('td', null, assignControl(c, data.therapists)))))))
        : h('p', { class: 'empty' }, 'There are no unassigned cases.')),
    businessPasscodeCard(data.businessLoginSet),
    data.deletedUnassigned.length
      ? h('section', { class: 'card stack' },
          h('h2', null, 'Recently deleted, unassigned'),
          h('p', { class: 'small muted' }, 'Deleted before their therapist was. Restoring a case moves it to Unassigned.'),
          h('div', null, data.deletedUnassigned.map((c) => h('div', { class: 'file-row' },
            h('div', null, h('span', { class: 'file-name' }, `${c.fullName} (${c.clientCode})`), h('div', { class: 'small muted' }, `Permanently removed on ${day(c.purgeAt)}`)),
            h('div', { class: 'row' },
              h('button', {
                onclick: async () => {
                  await api('POST', `/api/admin/clients/${c.id}/restore`);
                  route();
                },
              }, 'Restore'),
              h('button', {
                class: 'danger',
                onclick: async () => {
                  const ok = await confirmDialog({
                    title: `Delete ${c.fullName} now?`,
                    body: 'This permanently removes this client and everything stored for them, without waiting for the removal date. This cannot be undone.',
                    actionLabel: 'Delete now',
                    danger: true,
                  });
                  if (!ok) return;
                  await api('POST', `/api/admin/clients/${c.id}/erase`, {}).catch(() => {});
                  route();
                },
              }, 'Delete now'))))))
      : null);
}

function therapistCard(therapists) {
  const select = h('select', { id: 'therapist-select', required: true },
    h('option', { value: '' }, 'Select a therapist'),
    therapists.map((t) => h('option', { value: String(t.id) }, therapistLabel(t))));
  const enter = h('button', { class: 'primary', type: 'submit', disabled: true }, 'Enter case area');
  const buttons = new Map();
  const sync = () => {
    enter.disabled = !select.value;
    for (const [id, btn] of buttons) btn.setAttribute('aria-pressed', String(String(id) === select.value));
  };
  select.addEventListener('change', sync);
  const list = h('ul', { class: 'therapist-list' }, therapists.map((t) => {
    const button = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => { select.value = String(t.id); sync(); } },
      h('span', null, t.name, t.title ? h('span', { class: 'tag' }, ` · ${t.title}`) : null),
      h('span', { class: 'tag' }, t.hasPin ? 'PIN set' : 'No PIN yet'));
    buttons.set(t.id, button);
    return h('li', null, button);
  }));
  return h('section', { class: 'card' },
    h('h1', { style: 'margin-bottom:14px' }, 'Therapists'),
    list,
    h('form', {
      class: 'stack',
      onsubmit: (e) => {
        e.preventDefault();
        const therapist = therapists.find((t) => String(t.id) === select.value);
        if (therapist) enterDialog(therapist);
      },
    },
      h('label', { class: 'field' }, 'Therapist', select),
      enter));
}

function addTherapistCard() {
  const name = h('input', { required: true, maxlength: '120', autocomplete: 'off' });
  const title = h('input', { maxlength: '120', autocomplete: 'off', placeholder: 'For example, Psychiatrist' });
  const error = errorBox();
  return h('section', { class: 'card' },
    h('h2', null, 'Add a therapist'),
    h('form', {
      class: 'stack',
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        try {
          await api('POST', '/api/therapists', { name: name.value, title: title.value });
          route();
        } catch (err) { showError(error, err); }
      },
    },
      h('label', { class: 'field' }, 'Full name', name),
      h('label', { class: 'field' }, 'Title (optional)', title),
      error,
      h('p', { class: 'small muted' }, 'New therapists choose their own PIN the first time they enter.'),
      h('div', null, h('button', { type: 'submit' }, 'Add therapist'))));
}

/** A count of null is a small group the server has hidden, so it gets no bar and no share. */
function barChart(title, rows, { wide = false, unit = ['client', 'clients'] } = {}) {
  const max = Math.max(1, ...rows.map((r) => r.count ?? 0));
  const total = rows.reduce((a, r) => a + (r.count ?? 0), 0);
  const anyHidden = rows.some((r) => r.count === null);
  return h('div', { class: 'stack' },
    h('h3', null, title),
    h('div', { class: wide ? 'bars wide' : 'bars' }, rows.map((row) => {
      const share = total ? Math.round((row.count / total) * 100) : 0;
      const tip = row.count === null
        ? `${row.label}: fewer than 5 ${unit[1]}`
        : `${row.label}: ${row.count} ${row.count === 1 ? unit[0] : unit[1]}${anyHidden ? '' : ` (${share}%)`}`;
      return h('div', { class: 'bar-row', 'data-tip': tip },
        h('span', null, row.label),
        h('span', { class: 'bar-track' }, row.count ? h('span', { class: 'bar-fill', style: `width:${(row.count / max) * 100}%` }) : null),
        h('span', { class: 'bar-value' }, row.count === null ? '<5' : String(row.count)));
    })));
}

function dashboardCard(stats) {
  return h('section', { class: 'card' },
    h('h2', null, 'Client statistics'),
    h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('div', { class: 'tile-value' }, String(stats.newClients)), h('div', { class: 'tile-label' }, `New clients, last ${stats.windowDays} days`)),
      h('div', { class: 'tile' }, h('div', { class: 'tile-value' }, String(stats.total)), h('div', { class: 'tile-label' }, 'Total clients'))),
    stats.total === 0
      ? h('p', { class: 'empty' }, 'Sex and age distributions will appear after the first client is added.')
      : h('div', { class: 'grid-2' }, barChart('By sex', stats.bySex), barChart('By age', stats.byAge)));
}

/**
 * The searchable list of tests. One choice applies at a time: typing clears the buttons, and a
 * button clears the search, so nothing is hidden by a filter someone forgot about.
 */
function libraryBrowser(catalog) {
  const { library, instruments } = catalog;
  const results = h('div', { class: 'stack-lg' });
  const count = h('p', { class: 'small muted', role: 'status' });
  const search = h('input', { type: 'search', placeholder: 'Search by symptom, situation, or test', 'aria-label': 'Search tests', autocomplete: 'off', value: state.libraryFilter.query });
  const buttons = [];

  const choose = (change) => {
    state.libraryFilter = { ...NO_FILTER, ...change };
    if (search.value !== state.libraryFilter.query) search.value = state.libraryFilter.query;
    draw();
  };
  const button = (label, key, id) => {
    const isOn = () => (id === null ? !state.libraryFilter.query.trim() && !state.libraryFilter.group && !state.libraryFilter.situation : state.libraryFilter[key] === id);
    const node = h('button', { type: 'button', class: 'chip', onclick: () => choose(isOn() ? {} : { [key]: id }) }, label);
    buttons.push({ node, isOn });
    return node;
  };
  const card = ({ instrument: i, role }) => {
    const tags = tagsOf(i.id, library);
    return h('a', { href: `#/test/${i.id}` },
      h('span', { class: 'row between' }, h('b', null, i.code), role ? h('span', { class: 'badge' }, role) : null),
      h('span', { class: 'small' }, i.name),
      h('span', { class: 'small muted' }, i.cutoffLabel),
      tags.length ? h('span', { class: 'card-tags' }, tags.map((tag) => h('span', { class: 'card-tag' }, tag))) : null);
  };

  function draw() {
    for (const { node, isOn } of buttons) node.setAttribute('aria-pressed', String(isOn()));
    const sections = librarySections(state.libraryFilter, instruments, library);
    const shown = new Set(sections.flatMap((x) => x.entries.map((e) => e.instrument.id))).size;
    count.textContent = `${shown} ${shown === 1 ? 'test' : 'tests'}`;
    results.replaceChildren(...(shown
      ? sections.map((x) => h('section', null,
          x.title ? h('h3', null, x.title) : null,
          x.hint ? h('p', { class: 'small muted' }, x.hint) : null,
          h('div', { class: 'catalog' }, x.entries.map(card))))
      : [h('p', { class: 'empty' }, 'No test matches. Try a shorter word, or choose a situation above.')]));
  }

  search.addEventListener('input', () => choose({ query: search.value }));
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') choose({});
    else if (e.key === 'Enter' && search.value.trim()) results.querySelector('.catalog a')?.click();
  });

  const node = h('div', { class: 'stack library' },
    search,
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Setting' }, h('span', { class: 'chips-label' }, 'Setting'), button('All', 'group', null), library.groups.map((g) => button(g.label, 'group', g.id))),
    h('div', { class: 'chips', role: 'group', 'aria-label': 'Situation' }, h('span', { class: 'chips-label' }, 'Situation'), library.situations.map((x) => button(x.label, 'situation', x.id))),
    count,
    results);
  draw();
  return node;
}

// --- Assessment form -----------------------------------------------------------------------
async function catalogPage() {
  const catalog = await getCatalog();
  render(
    h('div', { class: 'page-head' },
      h('div', null,
        h('h1', null, 'Start an assessment'),
        state.prefill ? h('p', { class: 'muted' }, `For ${state.prefill.fullName} · Code ${state.prefill.clientCode}`) : null)),
    h('section', { class: 'card' }, libraryBrowser(catalog)));
}

async function testPage(id) {
  const [catalog, { therapists }] = await Promise.all([getCatalog(), api('GET', '/api/therapists')]);
  const instrument = catalog.instruments.find((i) => i.id === id);
  if (!instrument) return notFoundPage();
  const prefill = state.prefill ?? {};
  state.prefill = null;

  // Everything the person has entered lives here, so switching language never loses it.
  const flow = {
    step: 'intake',
    answers: {},
    draft: {
      fullName: prefill.fullName ?? '',
      age: prefill.age ?? '',
      sex: prefill.sex ?? '',
      clientCode: prefill.clientCode ?? '',
      therapistId: String(prefill.therapistId ?? state.session?.id ?? ''),
    },
  };
  let fields = null;

  const captureDraft = () => {
    if (flow.step !== 'intake' || !fields) return;
    for (const key of Object.keys(flow.draft)) flow.draft[key] = fields[key].value;
  };

  const head = () => {
    const name = inGeorgian() ? instrument.nameKa : instrument.name;
    const ageNote = inGeorgian() ? instrument.ageNoteKa : instrument.ageNote;
    return h('div', { class: 'page-head form-head' },
      h('div', { class: 'form-title' },
        formLogo(),
        h('div', null,
          h('h1', null, instrument.code),
          h('p', { class: 'muted' }, name, ageNote ? ` · ${ageNote}` : ''))),
      languageSwitch((lang) => {
        captureDraft();
        state.lang = lang;
        try { localStorage.setItem(LANG_KEY, lang); } catch { /* storage may be blocked */ }
        const y = window.scrollY;
        draw();
        window.scrollTo(0, y);
      }));
  };

  const intakeForm = () => {
    const t = formText();
    fields = {
      fullName: h('input', { required: true, maxlength: '200', autocomplete: 'off', value: flow.draft.fullName }),
      age: h('input', { type: 'number', min: '1', max: '120', step: '1', required: true, autocomplete: 'off', value: flow.draft.age }),
      sex: h('select', { required: true }, h('option', { value: '' }, t.select), catalog.sexes.map((x) => h('option', { value: x }, t.sexes[x]))),
      clientCode: h('input', { required: true, maxlength: '64', autocomplete: 'off', value: flow.draft.clientCode }),
      therapistId: h('select', { required: true }, h('option', { value: '' }, t.selectTherapist), therapists.map((x) => h('option', { value: String(x.id) }, therapistLabel(x)))),
    };
    fields.sex.value = flow.draft.sex;
    fields.therapistId.value = flow.draft.therapistId;
    return h('form', {
      class: 'card stack',
      onsubmit: (e) => {
        e.preventDefault();
        captureDraft();
        flow.step = 'items';
        draw();
        window.scrollTo(0, 0);
      },
    },
      h('h2', null, t.clientDetails),
      h('div', { class: 'field-grid' },
        h('label', { class: 'field' }, t.fullName, fields.fullName),
        h('label', { class: 'field' }, t.age, fields.age),
        h('label', { class: 'field' }, t.sex, fields.sex),
        h('label', { class: 'field' }, t.clientCode, fields.clientCode),
        h('label', { class: 'field' }, t.therapist, fields.therapistId)),
      h('div', null, h('button', { class: 'primary', type: 'submit' }, t.continue)));
  };

  const draw = () => {
    document.documentElement.lang = state.lang;
    if (flow.step === 'intake') {
      render(head(), intakeForm());
      return;
    }
    const intake = {
      fullName: flow.draft.fullName.trim(),
      age: Number(flow.draft.age),
      sex: flow.draft.sex,
      clientCode: flow.draft.clientCode.trim(),
      therapistId: Number(flow.draft.therapistId),
    };
    const therapist = therapists.find((x) => x.id === intake.therapistId);
    render(head(), itemsForm(instrument, catalog, intake, therapist, flow.answers, () => {
      flow.step = 'intake';
      draw();
    }));
  };

  draw();
}

function languageSwitch(onChange) {
  const option = (lang, label) => h('button', {
    type: 'button',
    lang,
    'aria-pressed': String(state.lang === lang),
    onclick: () => { if (state.lang !== lang) onChange(lang); },
  }, label);
  return h('div', { class: 'lang-switch', role: 'group', 'aria-label': 'Form language' }, option('en', 'English'), option('ka', 'ქართული'));
}

function applies(item, answers, intake) {
  const rule = item.appliesWhen;
  if (!rule) return true;
  if (rule.sexNot) return intake.sex !== rule.sexNot;
  if (rule.anyOf) return rule.anyOf.some((id) => answers[id] === rule.equals);
  return true;
}

/** Numbered tests show the number. Interview questions have named ids and show only their text. */
const itemNumber = (item) => (typeof item.id === 'number' ? `${item.id}. ` : '');
const noteKey = (item) => `${item.id}.note`;

function itemsForm(instrument, catalog, intake, therapist, answers, onBack) {
  const t = formText();
  const georgian = inGeorgian();
  const blocks = new Map();
  const progressText = h('span', { class: 'small muted num' });
  const progressFill = h('span', { class: 'progress-fill' });
  const error = errorBox();
  const submit = h('button', { class: 'primary', type: 'submit' }, t.submit);
  const everyItem = instrument.sections.flatMap((section) => section.items);
  const optionalCount = everyItem.filter((item) => item.optional).length;
  // Only the less common kind is marked, so the form is not full of labels.
  const mostlyOptional = optionalCount > everyItem.length / 2;
  const tagFor = (item) => {
    if (mostlyOptional) return item.optional ? null : t.required;
    return item.optional ? t.optional : null;
  };

  const refresh = () => {
    let total = 0;
    let done = 0;
    for (const { item, node } of blocks.values()) {
      const active = applies(item, answers, intake);
      node.hidden = !active;
      if (active && !item.optional) {
        total += 1;
        if (answers[item.id] !== undefined) done += 1;
      }
    }
    progressText.textContent = (optionalCount ? t.progressRequired : t.progress)(done, total);
    progressFill.style.width = `${total ? (done / total) * 100 : 0}%`;
  };

  const makeItem = (item, optionSet) => {
    const name = `item-${item.id}`;
    const text = georgian ? item.textKa : item.text;
    const onAnswered = (value, key = item.id) => {
      state.formDirty = true;
      if (value === undefined) delete answers[key];
      else answers[key] = value;
      blocks.get(item.id).node.classList.remove('missing');
      error.hidden = true;
      refresh();
    };
    const textInput = (key, label, long, maxlength) => {
      const oninput = (e) => onAnswered(e.target.value.trim() ? e.target.value : undefined, key);
      // Enter in a one-line box would otherwise submit an interview that is still being written.
      const onkeydown = (e) => { if (!long && e.key === 'Enter') e.preventDefault(); };
      return h(long ? 'textarea' : 'input', { class: long ? 'long-text' : null, maxlength, autocomplete: 'off', 'aria-label': label, value: answers[key] ?? '', oninput, onkeydown });
    };
    let control;
    if (item.type === 'text') {
      control = textInput(item.id, text, item.long, '5000');
    } else if (item.type === 'multi') {
      const options = catalog.optionSets[item.optionSet ?? optionSet];
      const toggle = (value, on) => {
        const chosen = options.map((o) => o.value).filter((v) => (v === value ? on : answers[item.id]?.includes(v)));
        onAnswered(chosen.length ? chosen : undefined);
      };
      control = h('div', { class: 'checks' }, options.map((option) =>
        h('label', { class: 'check' },
          h('input', { type: 'checkbox', checked: answers[item.id]?.includes(option.value), onchange: (e) => toggle(option.value, e.target.checked) }),
          h('span', null, georgian ? option.labelKa : option.label))));
    } else if (item.type === 'number') {
      control = h('input', {
        class: 'num-input', type: 'number', min: String(item.min), max: String(item.max), step: '1', inputmode: 'numeric', 'aria-label': text,
        value: answers[item.id] ?? '',
        oninput: (e) => {
          const v = e.target.value === '' ? undefined : Number(e.target.value);
          onAnswered(Number.isInteger(v) && v >= item.min && v <= item.max ? v : undefined);
        },
      });
    } else {
      const options = catalog.optionSets[item.optionSet ?? optionSet];
      const scale = { 10: 'rate10', 11: 'rate10 rate11' }[options.length] ?? '';
      control = h('div', { class: `options ${scale}` }, options.map((option) =>
        h('label', { class: 'opt' },
          h('input', {
            type: 'radio', name, value: String(option.value), checked: answers[item.id] === option.value,
            onchange: () => onAnswered(option.value),
            // A second click on an optional answer clears it. A first click runs before the answer is stored.
            onclick: (e) => {
              if (!item.optional || answers[item.id] !== option.value) return;
              e.target.checked = false;
              onAnswered(undefined);
            },
          }),
          h('span', null, georgian ? option.labelKa : option.label))));
    }
    const node = h('fieldset', { class: 'item', id: name },
      h('legend', null,
        itemNumber(item) ? h('span', { class: 'item-number' }, itemNumber(item).trim()) : null,
        text,
        tagFor(item) ? h('span', { class: 'tag' }, ` (${tagFor(item)})`) : null),
      item.hint ? h('p', { class: 'small muted item-hint' }, georgian ? item.hintKa : item.hint) : null,
      control,
      item.note ? h('label', { class: 'item-note small' }, h('span', { class: 'muted' }, t.note), textInput(noteKey(item), `${text}: ${t.note}`, false, '1000')) : null);
    blocks.set(item.id, { item, node });
    return node;
  };

  const form = h('form', {
    class: 'stack',
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      const missing = [...blocks.values()].filter(({ item, node }) => !node.hidden && !item.optional && answers[item.id] === undefined);
      for (const { node } of blocks.values()) node.classList.remove('missing');
      if (missing.length) {
        for (const { node } of missing) node.classList.add('missing');
        showError(error, t.missing(missing.length));
        missing[0].node.scrollIntoView({ block: 'center' });
        return;
      }
      submit.disabled = true;
      try {
        const res = await api('POST', '/api/assessments', { instrumentId: instrument.id, intake, answers, language: state.lang });
        state.formDirty = false;
        state.libraryFilter = { ...NO_FILTER };
        showConfirmation(instrument, intake, therapist, res);
      } catch (err) {
        showError(error, err);
        submit.disabled = false;
      }
    },
  },
    h('section', { class: 'card stack' },
      h('div', { class: 'row between' },
        h('span', { class: 'small' }, h('b', null, intake.fullName), ` · ${intake.clientCode} · ${therapist.name}`),
        h('button', { type: 'button', class: 'link-btn', onclick: onBack }, t.editDetails)),
      h('p', { class: 'instructions' }, georgian ? instrument.instructionsKa : instrument.instructions)),
    h('section', { class: 'card' },
      instrument.sections.map((section) => {
        const title = georgian ? section.titleKa : section.title;
        return [
          title ? h('h3', { class: 'section-title' }, title) : null,
          section.intro ? h('p', { class: 'small muted' }, georgian ? section.introKa : section.intro) : null,
          section.items.map((item) => makeItem(item, section.optionSet)),
        ];
      })),
    h('div', { class: 'submit-bar' },
      h('span', null, progressText, h('span', { class: 'progress-track', 'aria-hidden': 'true' }, progressFill)),
      error,
      submit));
  refresh();
  return form;
}

function showConfirmation(instrument, intake, therapist, res) {
  if (res.scores) {
    render(
      h('div', { class: 'page-head' }, h('h1', null, 'Result saved')),
      res.scores.alerts.map((a) => alertBox(a.level, a.message)),
      h('section', { class: 'card result-card' },
        h('div', { class: 'result-head', style: 'padding-top:16px' },
          h('div', null, h('h2', null, instrument.code), h('p', { class: 'muted small' }, intake.fullName)),
          res.scores.overall.zone !== 'neutral' ? zoneBadge(res.scores.overall.zone, res.scores.overall.label) : null),
        h('div', null, res.scores.measures.map((m) => measureView(m))),
        res.scores.summary ? h('p', { class: 'note' }, res.scores.summary) : null),
      h('div', { class: 'row' },
        h('a', { class: 'btn primary', href: `#/client/${res.clientId}` }, 'Open client case'),
        h('a', { class: 'btn', href: '#/tests' }, 'Start another assessment')));
    return;
  }
  const t = formText();
  render(
    h('section', { class: 'card stack' },
      formLogo(),
      h('h1', null, t.thanks),
      h('p', null, t.saved(instrument.code, therapist.name)),
      h('div', { class: 'row' },
        h('button', {
          class: 'primary',
          onclick: () => { state.prefill = { ...intake }; location.hash = '#/tests'; },
        }, t.another),
        h('a', { class: 'btn', href: '#/' }, t.finish))));
}

// --- Therapist panel -----------------------------------------------------------------------
function alertBox(level, message, meta, onAck) {
  return h('div', { class: `alert alert-${level}`, role: level === 'critical' ? 'alert' : 'status' },
    h('div', null,
      h('strong', null, level === 'critical' ? 'Critical alert' : 'Review needed'),
      h('span', null, message),
      meta ? h('div', { class: 'small muted' }, meta) : null),
    onAck ? h('button', { onclick: onAck }, 'Acknowledge') : null);
}

async function panelPage() {
  const data = await api('GET', '/api/panel');
  const search = h('input', { type: 'search', placeholder: 'Search by name or code', 'aria-label': 'Search clients' });
  const tbody = h('tbody');
  const drawRows = () => {
    const q = search.value.trim().toLowerCase();
    const rows = data.clients.filter((c) => !q || c.fullName.toLowerCase().includes(q) || c.clientCode.toLowerCase().includes(q));
    tbody.replaceChildren(...rows.map((c) => h('tr', { class: 'client-row', onclick: () => { location.hash = `#/client/${c.id}`; } },
      h('td', null, h('a', { href: `#/client/${c.id}` }, c.fullName)),
      h('td', null, c.clientCode),
      h('td', { class: 'num' }, String(c.age)),
      h('td', null, c.sex),
      h('td', { class: 'num' }, String(c.instrumentCount)),
      h('td', null, c.instrumentCount ? h('span', { class: `zone zone-${c.worstZone}` }, h('span', { class: 'zone-dot', 'aria-hidden': 'true' }), ZONE_WORD[c.worstZone]) : h('span', { class: 'muted' }, 'None')),
      h('td', { class: 'nowrap' }, day(c.lastResultAt) || h('span', { class: 'muted' }, 'None')))));
  };
  search.addEventListener('input', drawRows);
  drawRows();

  const addForm = addClientForm();
  const notice = state.notice;
  state.notice = null;
  const restoreError = errorBox();
  render(
    notice ? h('p', { class: 'notice', role: 'status' }, notice) : null,
    h('div', { class: 'page-head' },
      h('h1', null, 'My clients'),
      h('a', { class: 'btn primary', href: '#/tests' }, 'Start an assessment')),
    data.alerts.length ? h('section', { class: 'stack', 'aria-label': 'Alerts' }, data.alerts.map((a) =>
      alertBox(a.level, a.message, [`${a.full_name} (${a.client_code}) · ${dateTime(a.created_at)} · `, h('a', { href: `#/client/${a.client_id}` }, 'Open case')], async () => {
        await api('POST', `/api/alerts/${a.id}/ack`);
        route();
      }))) : null,
    h('section', { class: 'card stack' },
      data.clients.length
        ? [
            search,
            h('div', { class: 'table-wrap' }, h('table', null,
              h('thead', null, h('tr', null, ['Client', 'Code / ID', 'Age', 'Sex', 'Tests', 'Highest zone', 'Last result'].map((t) => h('th', null, t)))),
              tbody)),
          ]
        : h('p', { class: 'empty' }, 'You have no clients yet. Clients appear here when an assessment is submitted with you as the therapist, or when you add one below.')),
    h('section', { class: 'card' }, h('details', null, h('summary', null, 'Add a client without a test'), addForm)),
    data.deleted.length
      ? h('section', { class: 'card' }, h('details', null,
          h('summary', null, `Recently deleted (${data.deleted.length})`),
          h('div', { class: 'stack', style: 'margin-top:12px' },
            h('p', { class: 'small muted' }, 'Restore a client to bring back everything stored for them.'),
            restoreError,
            h('div', null, data.deleted.map((c) => h('div', { class: 'file-row' },
              h('div', null,
                h('span', { class: 'file-name' }, `${c.fullName} (${c.clientCode})`),
                h('div', { class: 'small muted' }, `Deleted ${day(c.deletedAt)} · Permanently removed on ${day(c.purgeAt)}`)),
              h('div', { class: 'row' }, h('button', {
                onclick: async () => {
                  restoreError.hidden = true;
                  try {
                    await api('POST', `/api/clients/${c.id}/restore`);
                    route();
                  } catch (err) { showError(restoreError, err); }
                },
              }, 'Restore'),
                h('button', {
                  class: 'danger',
                  onclick: () => deleteNowDialog({
                    name: c.fullName,
                    detail: 'This permanently removes this client and everything stored for them, without waiting for the removal date.',
                    url: `/api/clients/${c.id}/erase`,
                    onDone: route,
                  }),
                }, 'Delete now'))))))))
      : null);
}

function addClientForm() {
  const f = {
    fullName: h('input', { required: true, maxlength: '200', autocomplete: 'off' }),
    age: h('input', { type: 'number', min: '1', max: '120', required: true, autocomplete: 'off' }),
    sex: h('select', { required: true }, h('option', { value: '' }, 'Select'), ['Female', 'Male', 'Other'].map((x) => h('option', { value: x }, x))),
    clientCode: h('input', { required: true, maxlength: '64', autocomplete: 'off' }),
  };
  const error = errorBox();
  return h('form', {
    class: 'stack', style: 'margin-top:12px',
    onsubmit: async (e) => {
      e.preventDefault();
      error.hidden = true;
      try {
        const { id } = await api('POST', '/api/clients', {
          fullName: f.fullName.value, age: Number(f.age.value), sex: f.sex.value, clientCode: f.clientCode.value,
        });
        location.hash = `#/client/${id}`;
      } catch (err) { showError(error, err); }
    },
  },
    h('div', { class: 'field-grid' },
      h('label', { class: 'field' }, 'Client full name', f.fullName),
      h('label', { class: 'field' }, 'Age', f.age),
      h('label', { class: 'field' }, 'Sex', f.sex),
      h('label', { class: 'field' }, 'Client code / ID', f.clientCode)),
    error,
    h('div', null, h('button', { type: 'submit' }, 'Add client')));
}

// --- Result views --------------------------------------------------------------------------
function scaleView(measure) {
  const span = measure.max - measure.min;
  const pct = (v) => ((Math.min(Math.max(v, measure.min), measure.max) - measure.min) / span) * 100;
  const segments = measure.bands.map((band, i) => {
    const next = i + 1 < measure.bands.length ? measure.bands[i + 1].from : measure.max;
    return h('span', { class: `scale-seg seg-${band.zone}`, style: `width:${((next - band.from) / span) * 100}%`, 'data-tip': `${ZONE_WORD[band.zone]}: ${band.label}, from ${band.from}` });
  });
  return [
    h('div', { class: 'scale', role: 'img', 'aria-label': `${measure.display} on a scale from ${measure.min} to ${measure.max}, ${measure.band}` },
      segments,
      h('span', { class: 'scale-mark', style: `left:${pct(measure.value)}%`, 'data-tip': `Score: ${measure.display}` })),
    h('div', { class: 'scale-ends' },
      h('span', null, String(measure.min)),
      measure.cutoff !== undefined ? h('span', null, `cut-off ${measure.cutoff}`) : null,
      h('span', null, String(measure.max))),
  ];
}

function measureView(measure) {
  const scaleText = measure.bands ? ` of ${measure.max}` : '';
  const unit = measure.unit ? ` ${measure.unit}` : '';
  return h('div', { class: 'measure' },
    h('div', { class: 'measure-head' },
      h('span', { class: 'measure-label' }, measure.label),
      measure.categorical && measure.zone !== 'neutral'
        ? zoneBadge(measure.zone, measure.display)
        : h('span', { class: 'measure-value' }, `${measure.display}${scaleText}${unit}`)),
    measure.bands ? [scaleView(measure), zoneBadge(measure.zone, measure.band)] : null);
}

function trendChart(measureKey, label, results) {
  const points = results.map((r) => ({ result: r, measure: r.scores.measures.find((m) => m.key === measureKey) })).filter((p) => p.measure);
  const first = points[0].measure;
  const W = 420;
  const H = 130;
  const pad = { l: 28, r: 34, t: 10, b: 22 };
  const min = first.min ?? 0;
  const max = first.max ?? Math.max(...points.map((p) => p.measure.value), 1);
  const x = (i) => pad.l + (points.length === 1 ? 0 : (i / (points.length - 1)) * (W - pad.l - pad.r));
  const y = (v) => pad.t + (1 - (v - min) / (max - min)) * (H - pad.t - pad.b);

  const bands = (first.bands ?? []).map((band, i, all) => {
    const top = i + 1 < all.length ? all[i + 1].from : max;
    return s('rect', { class: `zone-band band-${band.zone}`, x: pad.l, width: W - pad.l - pad.r, y: y(top), height: y(band.from) - y(top) });
  });
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.measure.value).toFixed(1)}`).join(' ');
  const last = points[points.length - 1];

  return h('div', null,
    h('div', { class: 'trend-title' }, label),
    s('svg', { class: 'trend', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${label} across ${points.length} administrations. Latest score ${last.measure.display}.` },
      bands,
      s('text', { x: pad.l - 6, y: y(max) + 4, 'text-anchor': 'end' }, String(max)),
      s('text', { x: pad.l - 6, y: y(min) + 4, 'text-anchor': 'end' }, String(min)),
      first.cutoff !== undefined ? s('line', { class: 'cut', x1: pad.l, x2: W - pad.r, y1: y(first.cutoff), y2: y(first.cutoff) }) : null,
      s('path', { class: 'line', d: line }),
      points.map((p, i) => [
        s('circle', { class: 'dot', cx: x(i), cy: y(p.measure.value), r: 5 }),
        s('circle', {
          class: 'hit', cx: x(i), cy: y(p.measure.value), r: 16,
          'data-tip': `${p.result.phase === 'pre' ? 'Pre' : 'Post'}, ${day(p.result.submittedAt)}: ${p.measure.display}${p.measure.band ? ` (${p.measure.band})` : ''}`,
        }),
        s('text', { x: x(i), y: H - 6, 'text-anchor': i === 0 && points.length > 1 ? 'start' : i === points.length - 1 && points.length > 1 ? 'end' : 'middle' }, p.result.phase === 'pre' ? 'Pre' : 'Post'),
      ]),
      s('text', { class: 'value-label', x: x(points.length - 1) + 9, y: y(last.measure.value) + 4 }, last.measure.display)));
}

/** The language is read at click time, so the link always follows the PDF language menu. */
function pdfLink(url, label) {
  return h('a', {
    class: 'btn nowrap',
    href: url,
    target: '_blank',
    rel: 'noopener',
    onclick: (e) => { e.currentTarget.href = `${url}?language=${state.reportLang}`; },
  }, label);
}

function instrumentCard(instrument, results, catalog, reload) {
  const latest = results[results.length - 1];
  const primary = latest.scores.measures.filter((m) => m.primary && !m.categorical);
  const allItems = instrument.sections.flatMap((sec) => sec.items.map((it) => ({ ...it, optionSet: it.optionSet ?? sec.optionSet })));

  const answerLabel = (item, value) => {
    const option = (v) => catalog.optionSets[item.optionSet]?.find((o) => o.value === v)?.label ?? String(v);
    return Array.isArray(value) ? value.map(option).join('; ') : option(value);
  };
  const answerRow = (item) => {
    const value = latest.answers[item.id];
    const note = latest.answers[noteKey(item)];
    return h('li', { class: item.type === 'text' || item.type === 'multi' ? 'answer-long' : null },
      h('span', null, `${itemNumber(item)}${item.text}`),
      value === undefined ? null : h('b', null, answerLabel(item, value)),
      note ? h('span', { class: 'answer-note' }, `Note: ${note}`) : null);
  };

  return h('details', {
    class: 'card result-card',
    open: state.openCards.has(instrument.id),
    ontoggle: (e) => {
      if (e.target.open) state.openCards.add(instrument.id);
      else state.openCards.delete(instrument.id);
    },
  },
    h('summary', { class: 'result-summary' },
      h('span', null,
        h('b', null, instrument.code),
        h('span', { class: 'muted small' }, ` · ${instrument.name} · ${results.length === 1 ? '1 administration' : `${results.length} administrations`}, latest ${day(latest.submittedAt)}`)),
      latest.scores.overall.zone !== 'neutral' ? zoneBadge(latest.scores.overall.zone, latest.scores.overall.label) : null),
    h('div', null, latest.scores.measures.map((m) => measureView(m))),
    latest.scores.summary ? h('p', { class: 'note' }, latest.scores.summary) : null,
    results.length > 1 && primary.length
      ? h('div', { class: 'trend-grid' }, primary.map((m) => trendChart(m.key, m.label, results)))
      : null,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Date'), h('th', null, 'Phase'), primary.length ? primary.map((m) => h('th', null, m.label.split(' (')[0])) : h('th', null, 'Result'), results.length > 1 && primary.length === 1 ? h('th', null, 'Change from first') : null, h('th', null, 'Answers'))),
      h('tbody', null, results.map((r, index) => {
        const phase = h('select', {
          'aria-label': `Phase for ${day(r.submittedAt)}`,
          onchange: async (e) => {
            await api('PATCH', `/api/results/${r.id}`, { phase: e.target.value });
            reload();
          },
        }, h('option', { value: 'pre' }, 'Pre'), h('option', { value: 'post' }, 'Post'));
        phase.value = r.phase;
        const change = primary.length === 1 && index > 0
          ? Number((r.scores.measures.find((m) => m.key === primary[0].key).value - results[0].scores.measures.find((m) => m.key === primary[0].key).value).toFixed(2))
          : null;
        return h('tr', null,
          h('td', { class: 'nowrap' }, day(r.submittedAt)),
          h('td', null, phase),
          primary.length
            ? primary.map((m) => {
                const value = r.scores.measures.find((x) => x.key === m.key);
                return h('td', { class: 'num' }, value ? h('span', { class: `zone zone-${value.zone}` }, h('span', { class: 'zone-dot', 'aria-hidden': 'true' }), value.display) : '');
              })
            : h('td', null, h('span', { class: `zone zone-${r.scores.overall.zone}` }, h('span', { class: 'zone-dot', 'aria-hidden': 'true' }), r.scores.overall.label)),
          results.length > 1 && primary.length === 1 ? h('td', { class: 'num' }, change === null ? '' : change > 0 ? `+${change}` : String(change)) : null,
          h('td', null, pdfLink(`/api/results/${r.id}/questionnaire`, 'Export PDF')));
      })))),
    h('details', null,
      h('summary', null, latest.language === 'ka'
        ? 'Answers from the latest administration (completed on the Georgian form, shown here in English)'
        : 'Answers from the latest administration'),
      h('ul', { class: 'answers' }, allItems
        .filter((item) => latest.answers[item.id] !== undefined || latest.answers[noteKey(item)] !== undefined)
        .map(answerRow))));
}

// --- Client case ---------------------------------------------------------------------------
async function clientPage(id) {
  const [detail, catalog, rules] = await Promise.all([api('GET', `/api/clients/${id}`), getCatalog(), api('GET', '/api/qeeg/rules')]);
  const { client } = detail;
  // Refreshing after an action keeps the clinician where they were on this long page.
  const reload = async () => {
    const y = window.scrollY;
    await route();
    window.scrollTo(0, y);
  };

  const byInstrument = new Map();
  for (const r of detail.results) {
    if (!byInstrument.has(r.instrumentId)) byInstrument.set(r.instrumentId, []);
    byInstrument.get(r.instrumentId).push(r);
  }
  const notDone = catalog.instruments.filter((i) => !byInstrument.has(i.id));

  const startFrom = (hash) => {
    state.prefill = { fullName: client.fullName, age: client.age, sex: client.sex, clientCode: client.clientCode, therapistId: state.session.id };
    location.hash = hash;
  };

  const startSelect = h('select', { 'aria-label': 'Choose an assessment' }, catalog.instruments.map((i) => h('option', { value: i.id }, i.code)));
  const assessment = assessmentCard(client);

  render(
    h('p', { class: 'small' }, h('a', { href: '#/panel' }, 'My clients')),
    h('div', { class: 'page-head' },
      h('div', null,
        h('h1', null, client.fullName),
        h('p', { class: 'muted' }, `Code ${client.clientCode} · Age ${client.age} · ${client.sex} · Client since ${day(client.createdAt)}`)),
      h('div', { class: 'row' }, startSelect,
        h('button', { onclick: () => startFrom(`#/test/${startSelect.value}`) }, 'Start assessment'),
        h('button', { onclick: () => startFrom('#/tests') }, 'Find a test'))),
    detail.alerts.length ? h('div', { class: 'stack' }, detail.alerts.map((a) =>
      alertBox(a.level, a.message, dateTime(a.created_at), async () => {
        await api('POST', `/api/alerts/${a.id}/ack`);
        reload();
      }))) : null,
    detail.flags.map((f) => flagBox(f, client, reload)),
    reportCard(client, detail.reports, assessment.flush, reload, detail.results.length),
    h('section', { class: 'stack' },
      h('h2', null, 'Psychometric Data'),
      byInstrument.size
        ? catalog.instruments.filter((i) => byInstrument.has(i.id)).map((i) => instrumentCard(i, byInstrument.get(i.id), catalog, reload))
        : h('div', { class: 'card empty' }, 'No assessments have been submitted for this client yet.'),
      notDone.length && byInstrument.size ? h('p', { class: 'small muted' }, `Not administered: ${notDone.map((i) => i.code).join(', ')}`) : null),
    assessment.node,
    qeegCard(client, detail, rules, reload),
    h('section', { class: 'card report-bar' },
      h('div', null,
        h('h2', null, 'Delete client'),
        h('p', { class: 'small muted' }, `Moves this client and everything stored for them to Recently deleted. They are permanently removed after ${detail.retentionDays} days. Copies in earlier backups are not affected.`)),
      h('button', { class: 'danger', onclick: () => deleteClientDialog(client, detail) }, 'Delete client')));
}

function flagBox(flag, client, reload) {
  const s0 = flag.submitted;
  const resolve = (apply) => async () => {
    await api('POST', `/api/flags/${flag.id}/resolve`, { apply });
    reload();
  };
  return h('div', { class: 'notice stack' },
    h('p', null, h('b', null, 'Client details differ. '), `A form submitted on ${dateTime(flag.created_at)} under code ${client.clientCode} gave: ${s0.fullName}, age ${s0.age}, ${s0.sex}. The result was saved to this case, so please check that it belongs here.`),
    h('div', { class: 'row' },
      h('button', { onclick: resolve(false) }, 'Keep current details'),
      h('button', { onclick: resolve(true) }, 'Use submitted details')));
}

function assessmentCard(client) {
  const status = h('span', { class: 'small muted', role: 'status' }, client.assessmentUpdatedAt ? `Last saved ${dateTime(client.assessmentUpdatedAt)}` : '');
  const textarea = h('textarea', { value: client.assessmentText, 'aria-label': 'Psychological assessment and anamnesis', maxlength: '50000' });
  let timer = null;
  let dirty = false;
  const save = async () => {
    clearTimeout(timer);
    if (!dirty) return;
    dirty = false;
    status.textContent = 'Saving...';
    try {
      const res = await api('PUT', `/api/clients/${client.id}/assessment`, { text: textarea.value });
      status.textContent = `Saved ${dateTime(res.savedAt)}`;
    } catch (err) {
      dirty = true;
      status.textContent = `Not saved: ${err.message}`;
      throw err;
    }
  };
  textarea.addEventListener('input', () => {
    dirty = true;
    status.textContent = 'Unsaved changes';
    clearTimeout(timer);
    timer = setTimeout(() => save().catch(() => {}), 1200);
  });
  textarea.addEventListener('blur', () => save().catch(() => {}));
  return {
    flush: save,
    node: h('section', { class: 'card stack' },
      h('h2', { style: 'margin:0' }, 'Psychological assessment and anamnesis'),
      h('p', { class: 'small muted' }, 'Brief verbal explanation by the psychologist or clinician. This text appears in the report.'),
      textarea,
      status),
  };
}

function qeegCard(client, detail, rules, reload) {
  const baseline = detail.qeegFiles.find((f) => f.is_baseline);
  const error = errorBox();
  const fileInput = h('input', {
    type: 'file', accept: 'application/pdf,.pdf', class: 'visually-hidden', id: 'qeeg-file',
    onchange: async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      error.hidden = true;
      const form = new FormData();
      form.append('file', file);
      uploadLabel.textContent = 'Uploading...';
      try {
        await api('POST', `/api/clients/${client.id}/qeeg`, form);
        reload();
      } catch (err) {
        showError(error, err);
        uploadLabel.textContent = 'Upload QEEG PDF';
        e.target.value = '';
      }
    },
  });
  const uploadLabel = h('label', { class: 'btn', for: 'qeeg-file' }, 'Upload QEEG PDF');

  return h('section', { class: 'card stack' },
    h('h2', { style: 'margin:0' }, 'QEEG brain maps'),
    h('p', { class: 'small muted' }, 'Interpretation uses baseline Absolute Power QEEG PRO maps only. The report shows page 2 of the baseline file and no other page.'),
    h('div', { class: 'row' }, fileInput, uploadLabel),
    error,
    detail.qeegFiles.length
      ? h('div', null, detail.qeegFiles.map((f) => h('div', { class: 'file-row' },
          h('div', null,
            h('span', { class: 'file-name' }, f.original_name), ' ',
            f.is_baseline ? h('span', { class: 'badge' }, 'Baseline') : null,
            h('div', { class: 'small muted' }, `${f.page_count} ${f.page_count === 1 ? 'page' : 'pages'} · ${sizeText(f.size_bytes)} · Uploaded ${day(f.uploaded_at)}`)),
          h('div', { class: 'row' },
            h('a', { class: 'btn', href: `/api/qeeg/${f.id}/file`, target: '_blank', rel: 'noopener' }, 'View'),
            !f.is_baseline && f.page_count >= 2 ? h('button', {
              onclick: async () => {
                const ok = await confirmDialog({
                  title: 'Set as baseline map',
                  body: `"${f.original_name}" will be used for the QEEG section of the report.`,
                  actionLabel: 'Set as baseline',
                  checkbox: 'I confirm this is a baseline Absolute Power QEEG PRO map.',
                });
                if (!ok) return;
                try {
                  await api('POST', `/api/qeeg/${f.id}/baseline`, { confirmedAbsolutePower: true });
                  reload();
                } catch (err) { showError(error, err); }
              },
            }, 'Set as baseline') : null,
            !f.is_baseline && f.page_count < 2 ? h('span', { class: 'small muted' }, 'Needs 2+ pages to be a baseline') : null,
            h('button', {
              class: 'danger',
              onclick: async () => {
                const ok = await confirmDialog({
                  title: 'Delete this file?',
                  body: `"${f.original_name}" will be removed from this case. You can restore it for ${detail.retentionDays} days. After that, it is permanently removed.${f.is_baseline ? ' It will stop being the baseline map, including if you restore it.' : ''}`,
                  actionLabel: 'Delete file',
                  danger: true,
                });
                if (!ok) return;
                await api('DELETE', `/api/qeeg/${f.id}`);
                reload();
              },
            }, 'Delete')))))
      : h('p', { class: 'empty' }, 'No QEEG files have been uploaded.'),
    detail.deletedQeegFiles.length
      ? h('details', null,
          h('summary', null, `Recently deleted files (${detail.deletedQeegFiles.length})`),
          h('div', null, detail.deletedQeegFiles.map((f) => h('div', { class: 'file-row' },
            h('div', null, h('span', { class: 'file-name' }, f.originalName), h('div', { class: 'small muted' }, `Permanently removed on ${day(f.purgeAt)}`)),
            h('div', { class: 'row' },
              h('button', {
                onclick: async () => {
                  await api('POST', `/api/qeeg/${f.id}/restore`);
                  reload();
                },
              }, 'Restore'),
              h('button', {
                class: 'danger',
                onclick: () => deleteNowDialog({
                  name: `"${f.originalName}"`,
                  detail: 'This permanently removes this file, without waiting for the removal date.',
                  url: `/api/qeeg/${f.id}/erase`,
                  onDone: reload,
                }),
              }, 'Delete now'))))))
      : null,
    baseline
      ? findingsForm(client, detail.findings, rules)
      : h('p', { class: 'notice small' }, 'Set a baseline map to record findings and generate the brainwave analysis.'));
}

function findingsForm(client, findings, rules) {
  const analysisBox = h('div', { class: 'stack' });
  const status = h('span', { class: 'small muted', role: 'status' });
  const controls = new Map();

  const drawAnalysis = (analysis) => {
    analysisBox.replaceChildren(
      h('h3', null, 'Generated brainwave analysis'),
      h('p', { class: 'small muted' }, analysis.basis),
      ...analysis.bands.map((band) => h('div', { class: 'stack', style: 'gap:4px' },
        h('b', { class: 'small' }, `${band.name} (${band.range})`),
        band.statements.map((text) => h('p', { class: 'statement' }, text)),
        band.note ? h('p', { class: 'statement small' }, `Clinician note: ${band.note}`) : null)));
  };

  const blocks = rules.bands.map((band) => {
    const current = findings[band.key] ?? { finding: 'not_recorded', regions: [], note: '' };
    const select = h('select', null,
      h('option', { value: 'not_recorded' }, FINDING_LABEL.not_recorded),
      h('option', { value: 'hyper' }, band.hyperLabel),
      h('option', { value: 'deficit' }, band.deficitLabel),
      h('option', { value: 'expected' }, FINDING_LABEL.expected));
    select.value = current.finding;
    const boxes = rules.regions.map((region) => ({
      region,
      input: h('input', { type: 'checkbox', checked: current.regions.includes(region) }),
    }));
    const note = h('input', { value: current.note, maxlength: '2000', placeholder: 'Optional note' });
    controls.set(band.key, { select, boxes, note });
    return h('div', { class: 'band-block' },
      h('div', null, h('b', null, `${band.name} (${band.range})`), h('div', { class: 'small muted' }, band.function)),
      h('label', { class: 'field' }, 'Finding', select),
      h('div', { class: 'regions', role: 'group', 'aria-label': `${band.name} regions` }, boxes.map(({ region, input }) => h('label', null, input, region))),
      h('label', { class: 'field' }, 'Clinician note', note));
  });

  api('GET', `/api/clients/${client.id}/qeeg-analysis`).then((res) => drawAnalysis(res.analysis)).catch(() => {});

  return h('form', {
    class: 'stack',
    onsubmit: async (e) => {
      e.preventDefault();
      status.textContent = 'Saving...';
      const payload = {};
      for (const [key, c] of controls) {
        payload[key] = { finding: c.select.value, regions: c.boxes.filter((b) => b.input.checked).map((b) => b.region), note: c.note.value };
      }
      try {
        const res = await api('PUT', `/api/clients/${client.id}/qeeg-findings`, { findings: payload });
        drawAnalysis(res.analysis);
        status.textContent = 'Findings saved.';
      } catch (err) {
        status.textContent = err.message;
      }
    },
  },
    h('h3', null, 'Findings from the baseline map'),
    h('div', null, blocks),
    h('div', { class: 'row' }, h('button', { type: 'submit' }, 'Save findings and update analysis'), status),
    analysisBox);
}

function reportCard(client, reports, flushAssessment, reload, resultCount) {
  const error = errorBox();
  const button = h('button', {
    class: 'primary',
    onclick: async () => {
      error.hidden = true;
      button.disabled = true;
      button.textContent = 'Generating...';
      try {
        await flushAssessment();
        await api('POST', `/api/clients/${client.id}/report`, { language: language.value });
        reload();
      } catch (err) {
        showError(error, err);
        button.disabled = false;
        button.textContent = 'Interpretation & PDF Report Generation';
      }
    },
  }, 'Interpretation & PDF Report Generation');
  const language = h('select', {
    onchange: (e) => {
      state.reportLang = e.target.value;
      try { localStorage.setItem(REPORT_LANG_KEY, e.target.value); } catch { /* storage may be blocked */ }
    },
  }, h('option', { value: 'en' }, 'English'), h('option', { value: 'ka', lang: 'ka' }, 'ქართული'));
  language.value = state.reportLang;
  const [latest] = reports;
  return h('section', { class: 'card stack' },
    h('div', { class: 'report-bar' },
      h('div', null,
        h('h2', null, 'Report'),
        h('p', { class: 'small muted' }, 'Combines demographics, the verbal assessment, Psychometric Data, the QEEG map, and the brainwave analysis. Text you typed, such as the assessment and notes, appears as you wrote it.')),
      h('div', { class: 'row' }, h('label', { class: 'row small' }, 'PDF language', language), button)),
    error,
    resultCount ? h('div', { class: 'report-bar' },
      h('p', { class: 'small muted' }, 'Export completed questionnaires with every question and answer, in the PDF language above. To export a single one, open its test below. Exports are not saved in the portal.'),
      pdfLink(`/api/clients/${client.id}/questionnaires`, 'Export all questionnaires (PDF)')) : null,
    latest ? h('div', null, reports.slice(0, 5).map((r, i) => h('div', { class: 'file-row' },
      h('span', null, `Report of ${dateTime(r.created_at)}`, i === 0 ? ' ' : '', i === 0 ? h('span', { class: 'badge' }, 'Latest') : null, h('span', { class: 'small muted' }, ` · ${r.language === 'ka' ? 'Georgian' : 'English'} · ${sizeText(r.size_bytes)}`)),
      h('a', { class: i === 0 ? 'btn primary' : 'btn', href: `/api/reports/${r.id}/file`, target: '_blank', rel: 'noopener' }, 'Open PDF')))) : null);
}

function notFoundPage() {
  render(h('section', { class: 'card stack' }, h('h1', null, 'Page not found'), h('p', null, h('a', { href: state.session ? '#/panel' : '#/' }, 'Go back'))));
}

// --- Router --------------------------------------------------------------------------------
async function route() {
  const hash = location.hash.replace(/^#/, '') || '/';
  const [, section, param] = hash.split('/');
  document.documentElement.lang = 'en';
  // Client details carried into a new test must not reach someone else's form later.
  if (section !== 'test' && section !== 'tests') state.prefill = null;
  try {
    if (section === 'admin') {
      if (state.admin) return await adminPage();
      location.hash = '#/';
      return undefined;
    }
    // Leaving the page ends administration, so the key is needed again next time.
    if (state.admin) {
      state.admin = false;
      await api('POST', '/api/admin/lock').catch(() => {});
    }
    if (section === 'business') {
      if (state.business) return await businessPage();
      location.hash = '#/';
      return undefined;
    }
    if (state.business) {
      state.business = false;
      await api('POST', '/api/business/lock').catch(() => {});
    }
    if (section === 'test' && param) return await testPage(param);
    if (section === 'tests') return await catalogPage();
    if (section === 'panel' || section === 'client') {
      if (!state.session) {
        location.hash = '#/';
        return undefined;
      }
      return section === 'panel' ? await panelPage() : await clientPage(Number(param));
    }
    if (state.session) {
      location.hash = '#/panel';
      return undefined;
    }
    if (section === '' || section === undefined) return await landingPage();
    return notFoundPage();
  } catch (err) {
    if (err.status === 401) return undefined;
    if (err.status === 404) return notFoundPage();
    render(h('section', { class: 'card stack' }, h('h1', null, 'Something went wrong'), h('p', null, err.message), h('div', null, h('button', { onclick: route }, 'Try again'))));
    return undefined;
  }
}

// --- Tooltip -------------------------------------------------------------------------------
const tooltip = document.getElementById('tooltip');
document.addEventListener('pointermove', (e) => {
  const target = e.target.closest?.('[data-tip]');
  if (!target) {
    tooltip.hidden = true;
    return;
  }
  tooltip.textContent = target.getAttribute('data-tip');
  tooltip.hidden = false;
  const box = tooltip.getBoundingClientRect();
  tooltip.style.left = `${Math.min(e.clientX + 12, window.innerWidth - box.width - 8)}px`;
  tooltip.style.top = `${Math.max(e.clientY - box.height - 10, 8)}px`;
});

window.addEventListener('beforeunload', (e) => {
  if (state.formDirty) e.preventDefault();
});
window.addEventListener('hashchange', () => {
  state.formDirty = false;
  route();
});

/** Takes data off the screen once the server has ended an idle session. */
setInterval(async () => {
  if (state.admin) {
    const admin = await fetch('/api/admin/session').then((r) => r.json()).catch(() => null);
    if (admin && !admin.active) {
      state.admin = false;
      state.notice = 'The administration session ended. Enter the master key to open it again.';
      leaveForHome();
    }
  }
  if (state.business) {
    const business = await fetch('/api/business/session').then((r) => r.json()).catch(() => null);
    if (business && !business.active) {
      state.business = false;
      state.notice = 'The business session ended. Enter the passcode to open analytics again.';
      leaveForHome();
    }
  }
  if (!state.session) return;
  const status = await fetch('/api/auth/session').then((r) => r.json()).catch(() => null);
  if (status && !status.active) endLocalSession('Your session ended after a period of inactivity. Please enter your PIN.');
}, 30000);

async function boot() {
  const status = await fetch('/api/auth/session').then((r) => r.json()).catch(() => ({ active: false }));
  let tabHasSession = false;
  try { tabHasSession = sessionStorage.getItem(TAB_KEY) === '1'; } catch { /* storage may be blocked */ }
  if (status.active && tabHasSession) state.session = status.therapist;
  // A session cookie with no matching tab means the tab was closed, so entry must require the PIN again.
  else if (status.active) await api('POST', '/api/auth/lock').catch(() => {});
  // Reloading the page always needs the master key or business passcode again.
  await api('POST', '/api/admin/lock').catch(() => {});
  await api('POST', '/api/business/lock').catch(() => {});
  if (location.hash.startsWith('#/admin') || location.hash.startsWith('#/business')) location.hash = '#/';
  route();
}

boot();
