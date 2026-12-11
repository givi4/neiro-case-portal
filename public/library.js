// Organizes and searches the Assessments list. No page code here, so the tests can run it directly.

const words = (text) => String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** "PHQ-9" is found by "phq-9", "phq 9", and "phq9". */
const joined = (text) => words(text).join('');

/** Georgian endings change with grammar, so a longer Georgian word may differ in its last two letters. */
function stems(term) {
  if (/^[ა-ჿ]+$/.test(term)) return term.length >= 6 ? [term, term.slice(0, -2)] : [term];
  return term.length >= 4 && term.endsWith('s') ? [term, term.slice(0, -1)] : [term];
}

// A situation that starts with the typed word is about it; one that only mentions it ranks lower.
const WEIGHT = { code: 10, name: 6, situationStart: 5.5, situation: 5, keyword: 4, description: 3, group: 2, followUp: 1 };

/** Everything an instrument can be found by, as [weight, words] pairs. */
function fieldsOf(instrument, library) {
  const fields = [
    [WEIGHT.code, [...words(instrument.code), joined(instrument.code), ...instrument.code.split(' ').map(joined)]],
    [WEIGHT.name, [...words(instrument.name), ...words(instrument.nameKa)]],
    [WEIGHT.description, words(instrument.description)],
  ];
  for (const situation of library.situations) {
    const label = words(`${situation.label} ${situation.labelKa}`);
    const keywords = situation.keywords.flatMap((k) => [...words(k), joined(k)]);
    const starts = [situation.label, situation.labelKa].map((text) => words(text)[0]);
    if (situation.first.includes(instrument.id)) fields.push([WEIGHT.situationStart, starts], [WEIGHT.situation, label], [WEIGHT.keyword, keywords]);
    else if (situation.followUp.includes(instrument.id)) fields.push([WEIGHT.followUp, [...label, ...keywords]]);
  }
  for (const group of library.groups) {
    if (group.tests.some((t) => t.id === instrument.id)) {
      fields.push([WEIGHT.group, words(`${group.label} ${group.labelKa} ${group.keywords.join(' ')}`)]);
    }
  }
  return fields;
}

/** Best weight for one typed word, or 0 when nothing starts with it. Further matches only break ties. */
function termScore(term, fields) {
  const options = stems(term);
  const hits = fields.filter(([, list]) => options.some((stem) => list.some((word) => word.startsWith(stem)))).map(([weight]) => weight);
  return hits.length ? Math.max(...hits) + hits.reduce((a, b) => a + b, 0) / 1000 : 0;
}

/** Instruments matching every typed word, best match first. Ties keep the usual test order. */
export function searchInstruments(query, instruments, library) {
  const terms = String(query).split(/\s+/).map(words).filter((parts) => parts.length);
  if (!terms.length) return [];
  const scored = [];
  for (const instrument of instruments) {
    const fields = fieldsOf(instrument, library);
    const scores = terms.map((parts) => {
      const whole = termScore(parts.join(''), fields);
      const split = Math.min(...parts.map((part) => termScore(part, fields)));
      return Math.max(whole, split);
    });
    if (scores.every((n) => n > 0)) scored.push({ instrument, score: scores.reduce((a, b) => a + b, 0) });
  }
  return scored.sort((a, b) => b.score - a.score).map((x) => x.instrument);
}

/**
 * The titled lists to show for the current choice: a search, a situation, one group, or all groups.
 * A search or situation covers every test, because any test may be used with any client.
 */
export function librarySections({ query = '', group = null, situation = null }, instruments, library) {
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const entries = (tests) => tests.filter((t) => byId.has(t.id)).map((t) => ({ instrument: byId.get(t.id), role: library.roles[t.role] ?? null }));
  const plain = (ids) => entries(ids.map((id) => ({ id })));

  if (query.trim()) return [{ title: null, entries: searchInstruments(query, instruments, library).map((instrument) => ({ instrument, role: null })) }];

  const chosen = library.situations.find((s) => s.id === situation);
  if (chosen) {
    return [
      { title: 'Start with', entries: plain(chosen.first) },
      { title: 'Follow up with, if needed', entries: plain(chosen.followUp) },
    ].filter((s) => s.entries.length);
  }

  const groups = library.groups.filter((g) => !group || g.id === group);
  const sections = groups.map((g) => ({ title: g.label, hint: g.hint, entries: entries(g.tests) }));
  // A test added later without a group must still be reachable.
  const grouped = new Set(library.groups.flatMap((g) => g.tests.map((t) => t.id)));
  const rest = instruments.filter((i) => !grouped.has(i.id));
  if (!group && rest.length) sections.push({ title: 'Other tests', entries: plain(rest.map((i) => i.id)) });
  return sections;
}

/** Situations a test is the starting point for, shown as tags on its card. */
export const tagsOf = (id, library) => library.situations.filter((s) => s.first.includes(id)).map((s) => s.label);
