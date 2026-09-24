// Turns whatever a person or agent typed ("17 pro", "checkout", "5F3A", "@focus") into one
// simulator, or explains precisely why it can't. Deterministic by design: agents depend on it.
import { slugify } from './simctl.js';

export const FOCUS_WORDS = new Set(['', '@focus', 'focus', 'focused', '@current', 'current', '.', '@']);
const BOOTED_WORDS = new Set(['@booted', 'booted']);

export class ResolveError extends Error {
  constructor(code, message, candidates = []) {
    super(message);
    this.code = code; // 'not_found' | 'ambiguous' | 'no_focus'
    this.candidates = candidates;
  }
}

function haystack(d, state) {
  const alias = aliasesFor(d.udid, state).join(' ');
  return [d.name, d.deviceType.name, d.runtime.name, d.family, d.state, d.slug, alias, d.udid]
    .join(' ')
    .toLowerCase();
}

export function aliasesFor(udid, state) {
  return Object.entries(state.aliases || {})
    .filter(([, u]) => u === udid)
    .map(([a]) => a);
}

function tokens(q) {
  return q
    .toLowerCase()
    .replace(/[()@,]/g, ' ')
    .split(/[\s_]+/)
    .filter(Boolean);
}

/** Orders candidates the way a human scans them: focused, booted, pinned, recent, name. */
export function rank(devices, state) {
  const pinned = new Set(state.pinned || []);
  const recent = state.recent || {};
  return [...devices].sort((a, b) => {
    const score = (d) => (d.udid === state.focus ? 8 : 0) + (d.booted ? 4 : 0) + (pinned.has(d.udid) ? 2 : 0);
    return (
      score(b) - score(a) ||
      (recent[b.udid] || 0) - (recent[a.udid] || 0) ||
      a.name.localeCompare(b.name)
    );
  });
}

function pickOne(matches, query, state, { preferBooted = true } = {}) {
  if (matches.length === 1) return matches[0];
  if (preferBooted) {
    const booted = matches.filter((d) => d.booted);
    if (booted.length === 1) return booted[0];
  }
  const shown = rank(matches, state);
  throw new ResolveError(
    'ambiguous',
    `"${query}" matches ${matches.length} simulators. Use a UDID, alias, or a more specific name.`,
    shown,
  );
}

/**
 * Resolution order (first rule that matches wins):
 *   1. focus words (@focus, current, empty) -> the focused device, else the only booted one
 *   2. @booted -> the only booted device
 *   3. exact UDID, alias, slug, or name (case-insensitive)
 *   4. UDID prefix (4+ hex chars)
 *   5. every word appears in name/type/OS/alias; a unique booted match wins ties
 */
export function resolveDevice(query, devices, state, { first = false } = {}) {
  const q = String(query ?? '').trim();
  const lower = q.toLowerCase();
  const pickFirst = (list) => rank(list, state)[0];

  if (FOCUS_WORDS.has(lower)) {
    const focused = devices.find((d) => d.udid === state.focus);
    if (focused) return focused;
    const booted = devices.filter((d) => d.booted && d.family !== 'watch');
    if (booted.length === 1) return booted[0];
    if (first && booted.length) return pickFirst(booted);
    throw new ResolveError(
      'no_focus',
      booted.length
        ? `No simulator is focused and ${booted.length} are booted. Pick one with \`simportal use <name>\`.`
        : 'No simulator is focused or booted. Boot one with `simportal boot <name>`.',
      rank(booted.length ? booted : devices, state),
    );
  }

  if (BOOTED_WORDS.has(lower)) {
    const booted = devices.filter((d) => d.booted);
    if (!booted.length) throw new ResolveError('not_found', 'No simulator is booted.', []);
    return first ? pickFirst(booted) : pickOne(booted, q, state);
  }

  const byUdid = devices.find((d) => d.udid.toLowerCase() === lower);
  if (byUdid) return byUdid;
  const aliasUdid = Object.entries(state.aliases || {}).find(([a]) => a.toLowerCase() === lower)?.[1];
  const byAlias = aliasUdid && devices.find((d) => d.udid === aliasUdid);
  if (byAlias) return byAlias;
  const slug = slugify(q);
  const bySlug = devices.find((d) => d.slug === slug);
  if (bySlug) return bySlug;
  const byName = devices.filter((d) => d.name.toLowerCase() === lower);
  if (byName.length) return first ? pickFirst(byName) : pickOne(byName, q, state);

  if (/^[0-9a-f-]{4,}$/i.test(q)) {
    const byPrefix = devices.filter((d) => d.udid.toLowerCase().startsWith(lower));
    if (byPrefix.length) return first ? pickFirst(byPrefix) : pickOne(byPrefix, q, state, { preferBooted: false });
  }

  const words = tokens(q);
  const matches = devices.filter((d) => {
    const hay = haystack(d, state);
    return words.every((w) => hay.includes(w));
  });
  if (!matches.length) {
    throw new ResolveError('not_found', `No simulator matches "${q}". Run \`simportal list\` to see them all.`, []);
  }
  if (first) return pickFirst(matches);
  // Prefer devices whose own name (not just type/OS) contains every word.
  const nameMatches = matches.filter((d) => words.every((w) => `${d.name} ${aliasesFor(d.udid, state).join(' ')}`.toLowerCase().includes(w)));
  if (nameMatches.length === 1) return nameMatches[0];
  return pickOne(nameMatches.length ? nameMatches : matches, q, state);
}

/** Filters for list views (no ambiguity errors, just matching). */
export function filterDevices(query, devices, state) {
  const words = tokens(String(query || ''));
  if (!words.length) return devices;
  return devices.filter((d) => {
    const hay = haystack(d, state);
    return words.every((w) => hay.includes(w));
  });
}
