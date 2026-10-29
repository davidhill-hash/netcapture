// Recorder configuration: defaults, persistence and the project-name rules.
//
// Defaults record as much as possible. Narrowing (body caps, URL filters) is
// opt-in.

import { BAKED_SERVER_BASE } from './baked.js';
import { FRAME_LIMIT, POST_LIMIT, bodyCeiling, frameCeiling, legacyMirror, normalizePages, normalizeRecord, recordFromLegacy } from './policy.js';

export const DEFAULTS = {
  /**
   * Where finished chunks are POSTed. No trailing slash.
   *
   * Blank unless this copy was built by a server (see baked.js), in which case
   * captures stay in this browser until Settings supplies a server.
   */
  serverBase: BAKED_SERVER_BASE,
  /** Shared secret for the server. Blank disables uploads. */
  ingestSecret: '',
  /**
   * Which project these captures belong to.
   *
   * Becomes the path captures are stored under and the filter they are listed
   * by. Chosen by the user rather than derived from the URL, since a site can
   * belong to several projects and a project usually spans several sites.
   */
  project: 'default',
  /**
   * Every project name this browser has recorded under, most recent first.
   *
   * A convenience list for the popup's picker, populated before the server has
   * answered and usable with uploads off. The server is authoritative, and a
   * name absent from here still works when typed.
   */
  projects: [],
  /** false keeps everything in the extension's own database instead of uploading. */
  uploadEnabled: true,

  /**
   * What captures record: a preset, or Custom, and the switches (see
   * normalizeRecord() in policy.js). null until it is first read, when it is
   * built from `bodies` and `maxBodyBytes` (see loadRecord()).
   */
  record: null,
  /**
   * The settings of release 1.0, which a record replaces. Read once, to
   * build the record, and from then on written with every change to it
   * (see saveRecord()), for a rollback to 1.0. A capture records with what
   * loadConfig() derives from the record instead.
   */
  bodies: 'text',
  maxBodyBytes: 2_000_000,

  /** Only record URLs matching one of these (substring or /regex/). Empty = everything. */
  includeUrls: [],
  /** Drop URLs matching one of these, even if they matched an include. */
  excludeUrls: [],

  /**
   * Mask the credentials a person types (passwords, one-time codes, card
   * numbers and security codes, PINs) in request URLs, headers, bodies and
   * the WebSocket frames a page sends, before anything is stored (mask.js).
   * On unless turned off: a missing key, as in a profile from before this
   * setting, reads as on.
   */
  maskCredentials: true,
  /** true replaces cookie and authorization header values with [redacted]. */
  redactSecrets: false,
  /**
   * CSS selectors, one per line in Settings: an element matching one, or
   * inside one, is never described in page activity, only said to be
   * ignored (see page/describe.js).
   */
  pageIgnore: [],

  /** Record every tab, or only the one active when the capture started. */
  scope: 'all-tabs',

  /** Flush thresholds. Whichever trips first triggers an upload. */
  flushEntries: 150,
  flushBytes: 1_500_000,
};

/**
 * Fold a project name to the characters the ingest route accepts, since the
 * name becomes a path segment on the server.
 *
 * Invalid characters are replaced with a dash rather than rejected: this runs
 * on every keystroke of a text field. A name made only of dots, which a
 * server refuses, falls back as an empty one does.
 */
export function normalizeProject(raw, fallback = 'default') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : fallback;
}

/** The record in `stored` storage, or the one its legacy keys make when it has none. */
export function recordOf(stored) {
  return normalizeRecord(stored?.record) ?? recordFromLegacy(stored ?? {});
}

/**
 * Save the record captures will record with, made valid, and mirror it into
 * the legacy keys (see legacyMirror() in policy.js). The one writer of all
 * three, so that they never disagree. Resolves to the record saved.
 */
export async function saveRecord(record) {
  const valid = normalizeRecord(record) ?? recordFromLegacy({});
  await chrome.storage.local.set({ record: valid, ...legacyMirror(valid) });
  return valid;
}

/**
 * The record captures will record with. A browser that has none yet, a
 * fresh one or one that ran release 1.0, gets the one its legacy keys make,
 * saved.
 */
export async function loadRecord() {
  const stored = await chrome.storage.local.get({ record: null, bodies: DEFAULTS.bodies, maxBodyBytes: DEFAULTS.maxBodyBytes });
  const record = recordOf(stored);
  if (!stored.record) await saveRecord(record);
  return record;
}

/**
 * The settings, with the body settings a capture applies derived from the
 * record: `bodies`; `maxBodyBytes` as the largest body kept, a number also
 * under No limit (see bodyCeiling() in policy.js); `maxPostBytes`, the
 * largest request body Chrome is told to hand over with its request, a
 * larger one being asked for once the request is done (see POST_LIMIT);
 * and `wsFrameBytes`, the most of a WebSocket frame or an event stream's
 * message kept (see frameCeiling()).
 */
export async function loadConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  const record = stored.record ? recordOf(stored) : await loadRecord();
  return {
    ...stored,
    record,
    bodies: record.bodies,
    maxBodyBytes: bodyCeiling(record.maxBodyBytes),
    maxPostBytes: POST_LIMIT,
    wsFrameBytes: frameCeiling(record),
    serverBase: String(stored.serverBase || '').trim().replace(/\/+$/, ''),
    ingestSecret: String(stored.ingestSecret || '').trim(),
    project: normalizeProject(stored.project),
    projects: (Array.isArray(stored.projects) ? stored.projects : [])
      .map((p) => normalizeProject(p, ''))
      .filter(Boolean),
    // Only an explicit false turns masking off.
    maskCredentials: stored.maskCredentials !== false,
  };
}

/**
 * The settings fixed for a capture's lifetime.
 *
 * They decide what the capture records and where it goes, so the settings a
 * capture started with are saved in the recorder state, and a capture resumed
 * after a service worker restart keeps them instead of picking up whatever
 * Settings holds by then. ingestSecret is left out: it authenticates rather
 * than shaping the capture, a rotated secret should take effect, and the state
 * is mirrored to chrome.storage and returned to the popup.
 */
export const PINNED_SETTINGS = [
  'serverBase',
  'uploadEnabled',
  'record',
  'bodies',
  'maxBodyBytes',
  'maxPostBytes',
  'wsFrameBytes',
  'includeUrls',
  'excludeUrls',
  'maskCredentials',
  'redactSecrets',
  'pageIgnore',
  'scope',
  'flushEntries',
  'flushBytes',
  // Not a setting: the sites page activity is recorded on, chosen at Start
  // (see captureConfig()).
  'pages',
];

/**
 * The keys a profile holds once netcapture has been used in it: the
 * recorder state, mirrored here since 1.0.0, and the settings.
 */
const USED_KEYS = ['recorderState', ...Object.keys(DEFAULTS)];

/**
 * What chrome.runtime.onInstalled leaves in `maskNotice`, which the popup
 * reads: 'pending' shows the one-time notice that credentials are now masked,
 * 'seen' does not. Returns the value to store, or null to leave it.
 *
 * The notice is for a profile that recorded without masking: an update from
 * a version without it, or an install that finds such a version's storage
 * (Chrome can report a reloaded unpacked extension as installed). A fresh
 * install starts with masking on and has nothing to be told. Once set, the
 * value is never changed here, so the notice comes once.
 *
 * @param {string} reason   onInstalled's reason
 * @param {object} stored   everything in chrome.storage.local
 */
export function maskNoticeAfterInstall(reason, stored) {
  if (stored.maskNotice != null || (reason !== 'install' && reason !== 'update')) return null;
  return reason === 'update' || USED_KEYS.some((key) => key in stored) ? 'pending' : 'seen';
}

/** The pinned settings out of a config, for the recorder state. */
export function pinSettings(config) {
  return Object.fromEntries(PINNED_SETTINGS.map((key) => [key, config[key]]));
}

/**
 * The config a capture records with.
 *
 * A new capture takes the stored settings, the project picked for it and the
 * sites its page activity is recorded on (`pages`, a list of sites or 'all';
 * see normalizePages() in policy.js), which Start chooses. A resumed one
 * keeps the project, the settings and the sites it started with; one that
 * pinned no sites, begun before they could be chosen, records every site, as
 * it did. A capture started by 1.0.0 saved no settings, so it resumes with
 * the current ones, as it did before.
 */
export function captureConfig(stored, { project = null, resume = null, pages = 'all' } = {}) {
  const pinned = resume?.settings || null;
  return {
    ...stored,
    ...(pinned || {}),
    // One begun by 1.0.1 pinned its body settings without a record: the
    // record they make is what it records with.
    ...(pinned && !pinned.record ? { record: recordFromLegacy(pinned) } : {}),
    // One begun before a setting was pinned applied what releases 1.0 did,
    // whatever the record gives now.
    ...(pinned && pinned.maxPostBytes === undefined ? { maxPostBytes: POST_LIMIT } : {}),
    ...(pinned && pinned.wsFrameBytes === undefined ? { wsFrameBytes: FRAME_LIMIT } : {}),
    project: resume ? normalizeProject(resume.project) : normalizeProject(project ?? stored.project),
    pages: normalizePages(resume ? (pinned?.pages ?? 'all') : pages),
  };
}

/**
 * Switch the project the next capture will be filed under, and move it to the
 * front of the remembered list.
 *
 * Not called while a capture is running: a capture's project is fixed at
 * start(), because chunks are addressed by (project, captureId) and moving the
 * target mid-capture would strand the chunks already uploaded.
 */
export async function selectProject(raw) {
  const project = normalizeProject(raw);
  const { projects = [] } = await chrome.storage.local.get({ projects: [] });
  const rest = (Array.isArray(projects) ? projects : [])
    .map((p) => normalizeProject(p, ''))
    .filter((p) => p && p !== project);
  await chrome.storage.local.set({ project, projects: [project, ...rest].slice(0, 50) });
  return project;
}

/** Merge names the server knows about into the local list, preserving order. */
export async function mergeProjects(names) {
  const { projects = [] } = await chrome.storage.local.get({ projects: [] });
  const merged = [...(Array.isArray(projects) ? projects : []), ...(names || [])]
    .map((p) => normalizeProject(p, ''))
    .filter(Boolean);
  const unique = [...new Set(merged)].slice(0, 50);
  await chrome.storage.local.set({ projects: unique });
  return unique;
}

/** Compile a list of "substring or /regex/" patterns into URL predicates. */
export function compileMatchers(patterns) {
  return (patterns || [])
    .map((raw) => String(raw).trim())
    .filter(Boolean)
    .map((raw) => {
      const m = raw.match(/^\/(.*)\/([a-z]*)$/);
      if (m) {
        try {
          const re = new RegExp(m[1], m[2]);
          return (url) => re.test(url);
        } catch {
          // An invalid regex falls back to a substring match rather than
          // discarding the rest of the filter list.
          return (url) => url.includes(raw);
        }
      }
      const needle = raw.toLowerCase();
      return (url) => url.toLowerCase().includes(needle);
    });
}
