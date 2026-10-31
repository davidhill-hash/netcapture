import { DEFAULTS, loadRecord, normalizeProject, recordOf, saveRecord, selectProject } from './config.js';
import { PAGE_IGNORE_MAX } from './policy.js';
import { recordAfter, showRecord, switchesOf } from './record-controls.js';

const lines = (value) => value.split('\n').map((s) => s.trim()).filter(Boolean);

const recordControls = {
  preset: document.getElementById('preset'),
  bodies: document.getElementById('bodies'),
  cap: document.getElementById('cap'),
  actions: document.getElementById('actions'),
  outlines: document.getElementById('outlines'),
  snapshots: document.getElementById('snapshots'),
  screenshots: document.getElementById('screenshots'),
  console: document.getElementById('console'),
  storage: document.getElementById('storage'),
  reloadAtStart: document.getElementById('reloadAtStart'),
  summary: document.getElementById('recordSummary'),
  note: document.getElementById('presetNote'),
};
/** What the Record controls show: the saved record, with the changes not saved yet. */
let draft = null;
/**
 * Whether the Record controls were changed here since the record was read.
 * The popup saves its own Record choice at once, so Save writes the record
 * only then: a draft read when the page opened would otherwise undo a choice
 * made in the popup since, when Save is clicked for another setting.
 */
let recordChanged = false;

for (const control of switchesOf(recordControls)) {
  control.addEventListener('change', () => {
    draft = recordAfter(recordControls, control, draft);
    recordChanged = true;
    showRecord(recordControls, draft);
  });
}

// Until they are changed here, the Record controls follow the stored record,
// as the popup changes it.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !['record', 'bodies', 'maxBodyBytes'].some((key) => key in changes) || recordChanged) return;
  const record = recordOf(await chrome.storage.local.get({ record: null, bodies: DEFAULTS.bodies, maxBodyBytes: DEFAULTS.maxBodyBytes }));
  if (recordChanged) return;
  draft = record;
  showRecord(recordControls, record);
});

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  const record = await loadRecord();
  document.getElementById('serverBase').value = s.serverBase;
  document.getElementById('ingestSecret').value = s.ingestSecret;
  document.getElementById('project').value = s.project;
  document.getElementById('uploadEnabled').checked = Boolean(s.uploadEnabled);
  draft = record;
  recordChanged = false;
  showRecord(recordControls, record);
  document.getElementById('scope').value = s.scope;
  document.getElementById('includeUrls').value = (s.includeUrls || []).join('\n');
  document.getElementById('excludeUrls').value = (s.excludeUrls || []).join('\n');
  // On unless turned off: a missing key reads as on (see config.js).
  document.getElementById('maskCredentials').checked = s.maskCredentials !== false;
  document.getElementById('redactSecrets').checked = Boolean(s.redactSecrets);
  document.getElementById('pageIgnore').value = (s.pageIgnore || []).join('\n');
  paintKnownProjects(s.projects || []);

  // Offer projects the server knows about but this browser has never recorded
  // under, alongside the locally remembered names.
  const known = await chrome.runtime.sendMessage({ type: 'projects' }).catch(() => null);
  if (known?.projects) paintKnownProjects(known.projects);
}

function paintKnownProjects(names) {
  const list = document.getElementById('knownProjects');
  list.innerHTML = '';
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    list.appendChild(option);
  }
  document.getElementById('projectHint').textContent = names.length
    ? `Known here: ${names.join(', ')}`
    : '';
}

document.getElementById('save').addEventListener('click', async () => {
  // More selectors than are applied are not saved, nor is anything else,
  // and the page says so: a list cut short without a word would have the
  // elements it names after the first 100 described.
  const pageIgnore = lines(document.getElementById('pageIgnore').value);
  const problem = document.getElementById('pageIgnoreProblem');
  problem.hidden = pageIgnore.length <= PAGE_IGNORE_MAX;
  problem.textContent = problem.hidden
    ? ''
    : `At most ${PAGE_IGNORE_MAX} selectors are applied, and ${pageIgnore.length} are listed. Nothing was saved: remove ${pageIgnore.length - PAGE_IGNORE_MAX} and save again.`;
  if (!problem.hidden) return;
  await chrome.storage.local.set({
    // A trailing slash would double up when the request path is appended.
    serverBase: document.getElementById('serverBase').value.trim().replace(/\/+$/, ''),
    ingestSecret: document.getElementById('ingestSecret').value.trim(),
    uploadEnabled: document.getElementById('uploadEnabled').checked,
    scope: document.getElementById('scope').value,
    includeUrls: lines(document.getElementById('includeUrls').value),
    excludeUrls: lines(document.getElementById('excludeUrls').value),
    maskCredentials: document.getElementById('maskCredentials').checked,
    redactSecrets: document.getElementById('redactSecrets').checked,
    pageIgnore,
  });
  if (recordChanged) await saveRecord(draft);
  // selectProject is the single writer for `project` and its place in the
  // remembered list, so it is used here rather than a second copy of the rules.
  await selectProject(normalizeProject(document.getElementById('project').value));
  await load();

  const saved = document.getElementById('saved');
  saved.hidden = false;
  setTimeout(() => (saved.hidden = true), 1600);
});

load();
