// What a capture records: the streams and the presets that switch them as a
// set, the record Settings keep them in, and the policy a capture pins at
// Start.
//
// Pure: no chrome.* and no DOM, so the service worker, the popup, Settings
// and the CLI share it, and Node tests it (tests/policy.test.mjs).
//
// The record is what a person chose, kept in chrome.storage.local.record. The
// policy is what a capture was recorded with: the record resolved against
// what this version records and what the server offered at Start, plus the
// settings that shape every capture (filters, tabs, masking, redaction). It
// is stored with the capture and sent to a server that keeps it
// (docs/protocol.md, the policy feature), so that a reader can tell what was
// not recorded from what did not happen.

/**
 * The most Chrome keeps of one response body, in bytes: the
 * maxResourceBufferSize the recorder enables the Network domain with (see
 * enableDomains() in background.js). Chrome evicts a larger body, so no
 * body cap can exceed it.
 */
export const CHROME_BODY_CEILING = 33_554_432;

/**
 * The largest cap written to the legacy maxBodyBytes key (see
 * legacyMirror()): what releases 1.0.0 and 1.0.1 used by default, and what a
 * server of theirs on Vercel accepts in one request with room to spare.
 */
export const LEGACY_BODY_LIMIT = 2_000_000;

/**
 * The largest request body Chrome hands over with its request, the
 * maxPostDataSize the recorder enables the Network domain with (see
 * enableDomains() in background.js), under every record, as releases 1.0
 * told it. It is no limit on what is kept: a larger body is asked for once
 * its request is done (see fetchPostData() in capture.js), which Chrome 156
 * answers up to just under 32 MiB whatever maxPostDataSize says, and a
 * form submission's body comes with its request whatever its size. A
 * higher maxPostDataSize keeps no more, and has every body up to it held
 * in the worker for as long as its request runs.
 *
 * And the most of a WebSocket frame or an event stream's message, in bytes,
 * as releases 1.0 kept it: capture.js clips a frame to the length its
 * segments are given.
 */
export const POST_LIMIT = 1_000_000;
export const FRAME_LIMIT = 65_536;
/**
 * What a record that keeps every body with no limit (see fullBodies()), as
 * Full site does, keeps of a WebSocket frame or an event stream's message.
 */
export const FULL_FRAME_LIMIT = 1_048_576;

/** The largest policy a server keeps: compact JSON, UTF-8 bytes (docs/protocol.md). */
export const POLICY_MAX_BYTES = 4096;

/** The shape of the policy, for a reader to tell later shapes apart. */
export const POLICY_VERSION = 1;

/**
 * The switches of a record besides its body settings: the page streams, and
 * the reload of tabs open at Start, which serves them.
 */
const PAGE_SWITCHES = Object.freeze(['actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage', 'reloadAtStart']);

/**
 * The page switches this version records: actions (what the debugger
 * reports, navigations, tabs and dialogs, and what the page agent sees a
 * person do; see page.js), outlines (page/outline.js), snapshots
 * (page/snapshot.js and snapshots.js) and screenshots, the browser's log
 * messages and storage (activity.js), and the reload of the tabs open at
 * Start. A switch that is on and not built here, as one a later version
 * saved, is pinned off (see resolvePolicy()).
 */
export const BUILT = Object.freeze(['actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage', 'reloadAtStart']);

/** The page streams, whose events a capture records with the events feature. */
const PAGE_STREAMS = Object.freeze(['actions', 'outlines', 'snapshots', 'screenshots', 'console', 'storage']);

/**
 * Whether a capture pinned with `policy` records page activity, as events:
 * a page stream is on in it. Null and a policy of release 1.0, which had
 * none, record none.
 */
export function recordsPageActivity(policy) {
  return isObject(policy) && PAGE_STREAMS.some((name) => policy[name] === true || (typeof policy[name] === 'string' && policy[name] !== 'off'));
}

/** Values each switch takes. */
export const BODIES = Object.freeze(['text', 'all', 'none']);
const CONSOLE = Object.freeze(['off', 'browser']);
const STORAGE = Object.freeze(['off', 'changes']);

/**
 * The caps the popup and Settings offer, in bytes; null is No limit, which
 * leaves Chrome's own ceiling. A cap saved by release 1.0 that is not one of
 * these is kept, and offered alongside them.
 */
export const BODY_CAPS = Object.freeze([1_000_000, 2_000_000, 10_000_000, 32_000_000, null]);

/**
 * The presets, as data. Picking one sets every switch to its values;
 * changing a switch afterwards makes the record Custom (see withSwitches()).
 * A preset never touches the privacy settings, the filters, the tabs
 * recorded or uploading.
 */
export const PRESETS = Object.freeze({
  network: Object.freeze({
    bodies: 'text',
    maxBodyBytes: 2_000_000,
    actions: false,
    outlines: false,
    snapshots: false,
    screenshots: false,
    console: 'off',
    storage: 'off',
    reloadAtStart: false,
  }),
  light: Object.freeze({
    bodies: 'text',
    maxBodyBytes: 2_000_000,
    actions: true,
    outlines: false,
    snapshots: false,
    screenshots: false,
    console: 'off',
    storage: 'off',
    reloadAtStart: false,
  }),
  standard: Object.freeze({
    bodies: 'text',
    maxBodyBytes: 2_000_000,
    actions: true,
    outlines: true,
    snapshots: false,
    screenshots: false,
    console: 'off',
    storage: 'off',
    reloadAtStart: false,
  }),
  full: Object.freeze({
    bodies: 'all',
    maxBodyBytes: null,
    actions: true,
    outlines: true,
    snapshots: true,
    screenshots: true,
    console: 'browser',
    storage: 'changes',
    reloadAtStart: true,
  }),
});

const SWITCHES = Object.freeze(Object.keys(PRESETS.network));

export const PRESET_LABELS = Object.freeze({
  network: 'Network only',
  light: 'Light',
  standard: 'Standard',
  full: 'Full site',
  custom: 'Custom',
});

/**
 * The presets the popup and Settings offer, besides Custom: Network only;
 * Light, which adds Actions, read with `netcapture timeline`; Standard,
 * which adds Outlines, read with `netcapture outline`; and Full site, which
 * keeps every body and adds snapshots, screenshots, the browser's messages
 * and storage, for studying or rebuilding a site, read with `netcapture
 * snapshot`, the reports and `export --format wacz` or `bundle`. Network
 * only is the default, and no setting is ever made Full site but by a
 * person choosing it.
 */
export const OFFERED_PRESETS = Object.freeze(['network', 'light', 'standard', 'full']);

/**
 * What the popup and Settings say beside a preset, besides what it records
 * (recordSummary()): Full site's cost, from design 13.2, and what it
 * records that is not masked.
 */
const PRESET_NOTES = Object.freeze({
  full: 'About 50–150 MB stored per hour of use. Screenshots are not masked, and storage often holds sign-in tokens, which are not either.',
});

/** The note the popup and Settings show under a record of a preset that has one, or null. */
export function presetNote(record) {
  return isObject(record) && Object.hasOwn(PRESET_NOTES, record.preset) ? PRESET_NOTES[record.preset] : null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCap = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 1;

/** A preset's record: its name and a copy of its switches. */
export function presetRecord(name) {
  if (!Object.hasOwn(PRESETS, name)) throw new Error(`no preset called ${name}`);
  return { preset: name, ...PRESETS[name] };
}

/** The preset whose switches `record` has, or 'custom'. */
export function matchPreset(record) {
  for (const [name, values] of Object.entries(PRESETS)) {
    if (SWITCHES.every((key) => record?.[key] === values[key])) return name;
  }
  return 'custom';
}

/**
 * What a record made of these switches is named: the preset it matches, when
 * this version offers that preset, and Custom otherwise. Switches that
 * happen to match a preset not offered yet, such as Standard's, are Custom
 * until a version offers it.
 */
function nameOf(record) {
  const name = matchPreset(record);
  return OFFERED_PRESETS.includes(name) ? name : 'custom';
}

/**
 * `record` with the switches in `patch` changed, named after the preset it
 * now matches: Custom, unless the change brought it back to the switches of
 * a preset this version offers.
 */
export function withSwitches(record, patch) {
  const next = { ...record, ...patch };
  return { ...next, preset: nameOf(next) };
}

/**
 * A stored record, made valid: null when it is not an object at all.
 *
 * A named preset takes the switches this version gives it, since what a
 * preset includes changes between versions and the person chose the preset.
 * Custom keeps its own switches, each made valid on its own, and so does a
 * preset this version does not know. Only an explicit null cap is No limit.
 * Either is then named after the preset its switches match, if this version
 * offers it: Custom is any combination that matches no preset offered, so
 * that a capture pinned as Custom recorded something no preset offered does.
 */
export function normalizeRecord(raw) {
  if (!isObject(raw)) return null;
  if (raw.preset !== 'custom' && Object.hasOwn(PRESETS, raw.preset)) return presetRecord(raw.preset);
  const base = PRESETS.network;
  const switches = {
    bodies: BODIES.includes(raw.bodies) ? raw.bodies : base.bodies,
    maxBodyBytes: raw.maxBodyBytes === null ? null : isCap(raw.maxBodyBytes) ? Math.floor(raw.maxBodyBytes) : base.maxBodyBytes,
    actions: raw.actions === true,
    outlines: raw.outlines === true,
    snapshots: raw.snapshots === true,
    screenshots: raw.screenshots === true,
    console: CONSOLE.includes(raw.console) ? raw.console : 'off',
    storage: STORAGE.includes(raw.storage) ? raw.storage : 'off',
    reloadAtStart: raw.reloadAtStart === true,
  };
  return { preset: nameOf(switches), ...switches };
}

/**
 * The record for settings of release 1.0, which kept only `bodies` and
 * `maxBodyBytes`: every page stream off, and named Network only when they
 * are its values. A cap that is blank, 0 or not a number is 2,000,000 bytes,
 * as 1.0's Settings page read it.
 */
export function recordFromLegacy({ bodies, maxBodyBytes } = {}) {
  const record = {
    ...PRESETS.network,
    bodies: BODIES.includes(bodies) ? bodies : PRESETS.network.bodies,
    maxBodyBytes: isCap(maxBodyBytes) ? Math.floor(maxBodyBytes) : PRESETS.network.maxBodyBytes,
  };
  return { preset: nameOf(record), ...record };
}

/**
 * What a record writes to the legacy `bodies` and `maxBodyBytes` keys, for
 * a rollback to release 1.0. The cap is at most LEGACY_BODY_LIMIT, and never
 * null: 1.0 compares `size > maxBodyBytes`, so null, read as 0, would skip
 * every body, and a cap above what a server of 1.0 on Vercel accepts made
 * 1.0.0 send an entry refused as too large for ever.
 */
export function legacyMirror(record) {
  return { bodies: record.bodies, maxBodyBytes: Math.min(record.maxBodyBytes ?? Infinity, LEGACY_BODY_LIMIT) };
}

/** The largest body kept under `cap` (null for No limit), in bytes. */
export function bodyCeiling(cap) {
  return Math.min(cap ?? Infinity, CHROME_BODY_CEILING);
}

/**
 * Whether `record` keeps every body with no limit: Bodies All and Cap No
 * limit, Full site's bodies, which is how a person asks for every body as
 * large as Chrome keeps it. Its frames are then kept as large too, up to
 * FULL_FRAME_LIMIT (see frameCeiling()).
 */
export function fullBodies(record) {
  return record?.bodies === 'all' && record?.maxBodyBytes === null;
}

/**
 * Whether a capture pinned with `policy` stores blobs: it keeps every body
 * with no limit (see fullBodies()), as Full site does, whose large bodies
 * are blobs, or it records snapshots or screenshots (see recordsShots()),
 * and its server offered the blobs feature when it started, or did not
 * answer then (`server: 'unknown'`), in which case they are held as blobs
 * until a handshake says whether the server takes them. Network only,
 * Light, Standard and a capped Custom without snapshots or screenshots keep
 * their bodies in their entries on every server, as against one of release
 * 1.0: their stored captures, and the operations they cost a server, do not
 * change when its operator lists blobs for someone else.
 */
export function usesBlobs(policy) {
  return (fullBodies(policy) || recordsShots(policy)) && (policy.server?.blobs === true || policy.server === 'unknown');
}

/**
 * Whether a capture pinned with `policy` records snapshots or screenshots,
 * which are stored as blobs, and for which, with snapshots, the
 * stylesheets, fonts, images and media its pages use are stored as blobs at
 * any size, for the snapshots to name by their digests (design 3.2). Both
 * are pinned off on a server without blobs.
 */
export function recordsShots(policy) {
  return isObject(policy) && (policy.snapshots === true || policy.screenshots === true);
}

/** The most of a WebSocket frame or an event stream's message kept under `record`, in bytes. */
export function frameCeiling(record) {
  return fullBodies(record) ? FULL_FRAME_LIMIT : FRAME_LIMIT;
}

/** Bytes in MB, to one decimal place, rounded down: what a server takes is never said to be more than it is. */
const megabytes = (bytes) => (Math.floor(bytes / 100_000) / 10).toLocaleString('en-US', { minimumFractionDigits: 1 });

/**
 * What the popup says before Start of a record with snapshots or
 * screenshots that the next capture cannot keep, or '': with uploading
 * off, that they are not recorded, since a snapshot is nothing but
 * references to blobs, which this browser keeps only on their way to a
 * server (docs/extension.md, Snapshots and screenshots); and against a
 * server whose last handshake (`features`, null when not known) listed no
 * `blobs`, that it stores none, and, when its request limit
 * (`maxChunkBytes`) is under the record's cap, what that leaves of a body
 * (design 2.5: a request's limit less 65,536 bytes, as text; three
 * quarters of it in base64), and, when it lists other features, that its
 * operator can enable blobs (design 2.7).
 */
export function shotsNote(record, { uploadEnabled = true, features = null, maxChunkBytes = null } = {}) {
  if (!(record?.snapshots === true || record?.screenshots === true)) return '';
  if (!uploadEnabled) return 'Uploading is off: snapshots and screenshots are not recorded, since this browser keeps them only on their way to the server.';
  if (!Array.isArray(features) || features.includes('blobs')) return '';
  const limit = Number.isSafeInteger(maxChunkBytes) && maxChunkBytes > 65_536 ? maxChunkBytes - 65_536 : null;
  const cut = limit !== null && record.bodies !== 'none' && (record.maxBodyBytes ?? Infinity) > limit;
  const bodies = cut ? `, and bodies are limited to about ${megabytes(limit)} MB (${megabytes(Math.floor(limit / 4) * 3)} MB binary)` : '';
  // A server that lists features but not blobs is of a release that has
  // them, off unless its operator names them (on Vercel, the default); one
  // that lists none, as of release 1.0 or another's, may have none to turn on.
  if (!features.length) return `This server does not store snapshots or screenshots${bodies}.`;
  return `This server does not store snapshots or screenshots${bodies}; the server operator can enable blobs.`;
}

/** A cap as the popup and Settings name it. */
export function capLabel(cap) {
  if (cap === null) return 'No limit';
  if (cap < 10_000) return `${cap.toLocaleString('en-US')} bytes`;
  return `${(cap / 1_000_000).toLocaleString('en-US', { maximumFractionDigits: 2 })} MB`;
}

/**
 * What the server offered at Start, as the policy keeps it: null with
 * uploads off, 'unknown' when its handshake did not answer, and otherwise
 * the netcapture features this extension uses and its request limit. A
 * vendor's own features are left out.
 */
function serverPart(server) {
  if (server === null || server === undefined) return null;
  if (!isObject(server)) return 'unknown';
  const features = Array.isArray(server.features) ? server.features : [];
  return {
    policy: features.includes('policy'),
    events: features.includes('events'),
    blobs: features.includes('blobs'),
    maxChunkBytes: Number(server.maxChunkBytes) || null,
  };
}

// --- never describe ------------------------------------------------------------------

/**
 * The most selectors **Never describe elements matching** takes. The agent
 * tests each on its own, against the element acted on and every element whose
 * text it reads, so their number adds to what every action costs on the
 * page's main thread. Settings saves no more (options.js), and
 * page/describe.js takes no more.
 */
export const PAGE_IGNORE_MAX = 100;

/**
 * The selectors of Never describe elements matching a capture applies: the
 * first PAGE_IGNORE_MAX that are not blank, which is also how many its
 * policy counts.
 */
export function pageIgnoreList(list) {
  return (Array.isArray(list) ? list : []).filter((s) => typeof s === 'string' && s.trim()).slice(0, PAGE_IGNORE_MAX);
}

// --- page sites ------------------------------------------------------------------
//
// Page activity is recorded only in tabs whose top-level document is on the
// sites chosen when recording starts (the policy's `pages`): by default the
// site of the active tab, or every site. A site is a host name, and a page is
// on it when its host is that name or a name under it: example.com takes in
// www.example.com and shop.example.com, and not notexample.com. The network
// is recorded whatever the sites (see Tabs and the URL filters).

/** The most sites a capture keeps, and the longest name a site can have. */
const MAX_PAGE_SITES = 50;
const MAX_SITE_CHARS = 253;
const WEB_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** The host of a web URL, lower-cased, without a trailing dot; null for any other URL. */
function hostOf(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? ''));
  } catch {
    return null;
  }
  if (!WEB_SCHEMES.has(parsed.protocol)) return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return host || null;
}

/**
 * The site proposed for the page at `url` when recording starts: its host
 * without a leading `www.`, so that the site's other names are taken in.
 * Null for a page that has no host, such as a new tab page, about:blank or a
 * file.
 */
export function siteOf(url) {
  const host = hostOf(url);
  if (!host) return null;
  return host.startsWith('www.') && host.length > 4 ? host.slice(4) : host;
}

/** One site as a person wrote it, as a host name; null when it is none. */
function siteFrom(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim().toLowerCase();
  if (!text) return null;
  // A URL pasted whole names its host; otherwise what follows the host goes.
  if (!text.includes('://')) text = `http://${text.replace(/^\*?\./, '')}`;
  const host = hostOf(text);
  if (!host || host.length > MAX_SITE_CHARS || !/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/.test(host)) return null;
  return host;
}

/**
 * Page sites made valid: 'all', or a list of host names, each once, at most
 * MAX_PAGE_SITES. `input` is a list, or text with the sites separated by
 * commas, spaces or lines, as a person types them; 'all' anywhere in it is
 * every site. What is no host is dropped, so that nothing left is no site,
 * never every site.
 */
export function normalizePages(input) {
  if (input === 'all') return 'all';
  const items = typeof input === 'string' ? input.split(/[\s,]+/) : Array.isArray(input) ? input : [];
  if (items.some((item) => typeof item === 'string' && item.trim().toLowerCase() === 'all')) return 'all';
  const out = [];
  for (const item of items) {
    const site = siteFrom(item);
    if (site && !out.includes(site)) out.push(site);
    if (out.length === MAX_PAGE_SITES) break;
  }
  return out;
}

/** Whether the page at `url` is on `pages`: 'all', or a list of sites (see normalizePages()). */
export function onPageSites(url, pages) {
  if (pages === 'all') return true;
  if (!Array.isArray(pages)) return false;
  const host = hostOf(url);
  if (!host) return false;
  return pages.some((site) => host === site || host.endsWith(`.${site}`));
}

/** Page sites as the popup and the policy line name them. */
export function pagesLabel(pages) {
  if (pages === 'all') return 'all sites';
  return Array.isArray(pages) && pages.length ? pages.join(', ') : 'no site';
}

/**
 * The policy a capture pins at Start.
 *
 * `record` is the person's choice (see normalizeRecord()); `settings` holds
 * maskCredentials, redactSecrets, scope, includeUrls, excludeUrls and
 * pageIgnore, and the maxPostBytes and wsFrameBytes the capture applies,
 * which are otherwise POST_LIMIT and what the record gives (see
 * frameCeiling());
 * `maskRules` is the version of the masking rules (RULES in mask.js), pinned
 * when credentials are masked, so that an entry without `_masked` reads as
 * one in which those rules found nothing; `server` is the handshake's
 * capabilities, 'unknown' when it did not answer, or null with uploads off;
 * `pages` the page sites, a list or 'all'; `extension` and `chrome` the
 * versions recording.
 *
 * The resolved values are kept, not just the preset's name, because what a
 * preset includes changes between versions. A switch this version does not
 * record (`built`), and snapshots and screenshots on a server known to lack
 * blobs, or with uploads off (`server` null), which leaves no server to
 * store them, are pinned off with the reason in `off`. Clipped to
 * POLICY_MAX_BYTES (see clipPolicy()).
 */
export function resolvePolicy({ record, settings = {}, maskRules = null, server = null, pages = 'all', extension = null, chrome = null, built = BUILT } = {}) {
  const chosen = normalizeRecord(record) ?? presetRecord('network');
  const offered = serverPart(server);
  const off = {};
  const resolved = {};
  for (const name of PAGE_SWITCHES) {
    const value = chosen[name];
    const on = value !== false && value !== 'off';
    const why = !on
      ? null
      : !built.includes(name)
        ? 'extension'
        : (name === 'snapshots' || name === 'screenshots') && (offered === null || (isObject(offered) && !offered.blobs))
          ? 'server'
          : null;
    if (why) off[name] = why;
    resolved[name] = why ? (typeof value === 'boolean' ? false : 'off') : value;
  }
  const anyPageStream = PAGE_STREAMS.some((name) => resolved[name] !== false && resolved[name] !== 'off');
  // On unless turned off, as Settings read it: a missing key is on.
  const masked = settings.maskCredentials !== false;
  const policy = {
    v: POLICY_VERSION,
    preset: chosen.preset,
    bodies: chosen.bodies,
    maxBodyBytes: chosen.maxBodyBytes,
    bodyCeiling: bodyCeiling(chosen.maxBodyBytes),
    // What the capture applies, which its pinned settings say: a capture
    // begun before these were pinned applied those of release 1.0.
    maxPostBytes: Number.isSafeInteger(settings.maxPostBytes) ? settings.maxPostBytes : POST_LIMIT,
    wsFrameBytes: Number.isSafeInteger(settings.wsFrameBytes) ? settings.wsFrameBytes : frameCeiling(chosen),
    ...resolved,
    ...(anyPageStream ? { pages: normalizePages(pages) } : {}),
    // How many selectors keep elements from being described: their number,
    // not the selectors, which can name what a page holds; those applied.
    ...(anyPageStream ? { pageIgnore: pageIgnoreList(settings.pageIgnore).length } : {}),
    maskCredentials: masked,
    ...(masked && maskRules !== null ? { maskRules } : {}),
    redactSecrets: Boolean(settings.redactSecrets),
    scope: settings.scope ?? 'all-tabs',
    include: [...(settings.includeUrls ?? [])],
    exclude: [...(settings.excludeUrls ?? [])],
    server: offered,
    ...(Object.keys(off).length ? { off } : {}),
    extension,
    chrome,
  };
  return clipPolicy(policy);
}

const utf8Bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * `policy` within `max` bytes of compact JSON: the longest of its filter and
 * site lists gives up its last item until it fits, and `clipped` counts what
 * each list left out. A server drops a larger policy whole.
 *
 * Settings take any number of patterns, and this runs in the service worker
 * at Start, so the work grows with the lists' length, never with its square:
 * each item is measured once, a list's size cut to its first k items is a
 * running sum, and the policy's size after each item given up is worked out
 * from those rather than by serialising it again.
 */
export function clipPolicy(policy, max = POLICY_MAX_BYTES) {
  if (utf8Bytes(policy) <= max) return policy;
  const { clipped: _before, ...rest } = policy;
  const lists = ['include', 'exclude', 'pages'].filter((key) => Array.isArray(rest[key]));
  // sizes[key][k]: the bytes of the list's first k items, as a JSON array.
  const sizes = {};
  for (const key of lists) {
    const sums = [2];
    rest[key].forEach((item, i) => sums.push(sums[i] + utf8Bytes(item) + (i ? 1 : 0)));
    sizes[key] = sums;
  }
  // The policy's bytes besides its lists, and `clipped`.
  const fixed = utf8Bytes({ ...rest, ...Object.fromEntries(lists.map((key) => [key, []])) }) - 2 * lists.length;
  const keep = Object.fromEntries(lists.map((key) => [key, rest[key].length]));
  const clipped = {};
  const bytes = () =>
    fixed +
    lists.reduce((sum, key) => sum + sizes[key][keep[key]], 0) +
    (Object.keys(clipped).length ? ',"clipped":'.length + utf8Bytes(clipped) : 0);
  while (bytes() > max) {
    // The longest list with an item left; of two as long, the first.
    let longest = null;
    for (const key of lists) {
      if (keep[key] && (longest === null || sizes[key][keep[key]] > sizes[longest][keep[longest]])) longest = key;
    }
    if (longest === null) break;
    keep[longest] -= 1;
    clipped[longest] = (clipped[longest] ?? 0) + 1;
  }
  const out = { ...rest };
  for (const key of lists) out[key] = rest[key].slice(0, keep[key]);
  if (Object.keys(clipped).length) out.clipped = clipped;
  return out;
}

// --- reading a policy ---------------------------------------------------------

// What another client wrote into a policy is printed as cli/lib/events.mjs
// prints what a page wrote, so that the policy line can be read beside the
// rest of a timeline: what UNPRINTABLE names written out, and a member that
// is not one of this line's own words quoted (token()). The extension loads
// nothing from cli/, so the two are kept alike here, and
// extension/tests/policy.test.mjs checks the characters.

/** Control characters, separators of lines and paragraphs, format characters (those that reorder a line among them) and unpaired surrogates. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}\p{Cf}\p{Cs}]/gu;

/** `c` as JSON escapes it, one \u escape for each UTF-16 unit. */
function escaped(c) {
  if (c === '\n') return '\\n';
  if (c === '\r') return '\\r';
  if (c === '\t') return '\\t';
  let out = '';
  for (let i = 0; i < c.length; i++) out += `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`;
  return out;
}

/** A string another client wrote, fit for one line: what UNPRINTABLE names escaped, and clipped to `max` characters. */
function printable(value, max = 80) {
  const text = String(value).replace(UNPRINTABLE, escaped);
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/**
 * A member another client wrote, as a preset, a site or a stream: as it is
 * when it is one word of letters, digits and `_ . : @ + - [ ]`, and quoted
 * otherwise, its own quotes escaped, so that it cannot pass for the line's
 * own words.
 */
function token(value, max = 80) {
  const text = String(value);
  return text.length <= max && /^[A-Za-z0-9_.:@+\-[\]]+$/.test(text) ? text : `"${printable(text.replace(/\\/g, '\\\\').replace(/"/g, '\\"'), max)}"`;
}

/**
 * A body ceiling in the policy line, exactly, so that no two ceilings print
 * alike: in the decimal units the popup and Settings offer caps in (2M is
 * 2,000,000 bytes, 500K 500,000), in mebibytes when it is a whole number of
 * them (32MiB, Chrome's ceiling), and otherwise in bytes.
 */
function limit(bytes) {
  const n = Number(bytes);
  if (!Number.isSafeInteger(n) || n <= 0) return '?';
  if (n % 1_000_000 === 0) return `${n / 1_000_000}M`;
  if (n % 1_048_576 === 0) return `${n / 1_048_576}MiB`;
  if (n % 1_000 === 0) return `${n / 1_000}K`;
  return `${n.toLocaleString('en-US')} bytes`;
}

/** A preset's name as people read it, or the name itself, quoted unless it is one word, when it is not one of ours. */
function labelOf(preset) {
  return Object.hasOwn(PRESET_LABELS, preset) ? PRESET_LABELS[preset] : token(preset);
}

/**
 * The line `netcapture index` prints for a capture (and `list`, in short):
 * what it was recorded with, from the policy in its metadata. A capture
 * without one, recorded by a client of 1.0 or kept by a server without the
 * policy feature, says so, with the legacy `bodies` field when it has one.
 * Both servers keep a start without `bodies` as an empty string, which is
 * not one.
 */
export function policyLine(capture) {
  const policy = capture?.policy;
  if (!isObject(policy)) {
    const legacy = capture?.bodies;
    const bodies = typeof legacy === 'string' && legacy !== '' ? ` (bodies ${token(legacy)})` : '';
    return `not recorded${bodies}`;
  }
  const parts = [policy.preset === undefined ? 'no preset' : labelOf(policy.preset)];
  // Each site a word or quoted, and the list kept to the line.
  if (Array.isArray(policy.pages)) parts.push(`pages ${policy.pages.length ? printable(policy.pages.map((site) => token(site)).join(', '), 120) : 'no site'}`);
  else if (policy.pages === 'all') parts.push('pages all sites');
  if (policy.bodies === 'none') parts.push('bodies none');
  else if (policy.bodies !== undefined) {
    // No limit leaves Chrome's ceiling, which a cap saved by release 1.0 can equal.
    const noLimit = policy.maxBodyBytes === null ? ' (no limit)' : '';
    parts.push(`bodies ${token(policy.bodies)} ≤${limit(policy.bodyCeiling)}${noLimit}`);
  }
  for (const stream of ['actions', 'outlines', 'snapshots', 'screenshots']) if (policy[stream] === true) parts.push(stream);
  if (typeof policy.console === 'string' && policy.console !== 'off') parts.push('console');
  if (typeof policy.storage === 'string' && policy.storage !== 'off') parts.push('storage');
  if (isObject(policy.off)) {
    for (const [stream, why] of Object.entries(policy.off)) parts.push(`${token(stream)} off (${token(why)})`);
  }
  if (policy.maskCredentials === true) parts.push('credentials masked');
  if (policy.maskCredentials === false) parts.push('credentials not masked');
  if (policy.redactSecrets === true) parts.push('cookies redacted');
  if (policy.redactSecrets === false) parts.push('cookies kept');
  return parts.join(' · ');
}

/** What `netcapture list` prints for a capture's policy: its preset, or that it has none. */
export function presetLabel(capture) {
  const policy = capture?.policy;
  if (!isObject(policy)) return 'policy not recorded';
  return policy.preset === undefined ? 'policy without preset' : labelOf(policy.preset);
}

/** The line under the popup's Record choice: what the chosen record keeps. */
export function recordSummary(record) {
  const bodies =
    record.bodies === 'none'
      ? 'no bodies'
      : `${record.bodies === 'all' ? 'all' : 'text'} bodies ${record.maxBodyBytes === null ? 'with no size limit' : `up to ${capLabel(record.maxBodyBytes)}`}${
          fullBodies(record) ? ', WebSocket frames up to 1 MiB' : ''
        }`;
  const streams = ['actions', 'outlines', 'snapshots', 'screenshots'].filter((name) => record[name] === true);
  if (record.console && record.console !== 'off') streams.push('console');
  if (record.storage && record.storage !== 'off') streams.push('storage');
  if (record.reloadAtStart === true) streams.push('open tabs reloaded at Start');
  return [`Requests and responses, ${bodies}`, ...streams].join(', ');
}
