// Recorder configuration: defaults, persistence and the project-name rules.
//
// Defaults record as much as possible. Narrowing (body caps, URL filters) is
// opt-in.

import { BAKED_SERVER_BASE } from './baked.js';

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

  /** 'all' | 'text' | 'none': which response bodies to pull out of Chrome. */
  bodies: 'text',
  /** Maximum stored size of a single response body, in bytes. */
  maxBodyBytes: 2_000_000,
  /** Chrome inlines request post bodies up to this size, in bytes. */
  maxPostBytes: 1_000_000,

  /** Only record URLs matching one of these (substring or /regex/). Empty = everything. */
  includeUrls: [],
  /** Drop URLs matching one of these, even if they matched an include. */
  excludeUrls: [],

  /** true replaces cookie and authorization header values with [redacted]. */
  redactSecrets: false,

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

export async function loadConfig() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return {
    ...stored,
    serverBase: String(stored.serverBase || '').trim().replace(/\/+$/, ''),
    ingestSecret: String(stored.ingestSecret || '').trim(),
    project: normalizeProject(stored.project),
    projects: (Array.isArray(stored.projects) ? stored.projects : [])
      .map((p) => normalizeProject(p, ''))
      .filter(Boolean),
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
  'bodies',
  'maxBodyBytes',
  'maxPostBytes',
  'includeUrls',
  'excludeUrls',
  'redactSecrets',
  'scope',
  'flushEntries',
  'flushBytes',
];

/** The pinned settings out of a config, for the recorder state. */
export function pinSettings(config) {
  return Object.fromEntries(PINNED_SETTINGS.map((key) => [key, config[key]]));
}

/**
 * The config a capture records with.
 *
 * A new capture takes the stored settings and the project picked for it. A
 * resumed one keeps the project and the settings it started with. A capture
 * started by 1.0.0 saved no settings, so it resumes with the current ones, as
 * it did before.
 */
export function captureConfig(stored, { project = null, resume = null } = {}) {
  return {
    ...stored,
    ...(resume?.settings || {}),
    project: resume ? normalizeProject(resume.project) : normalizeProject(project ?? stored.project),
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
