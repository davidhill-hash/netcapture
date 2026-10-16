import { DEFAULTS, loadRecord, normalizeProject, saveRecord, selectProject } from './config.js';
import { recordAfter, showRecord } from './record-controls.js';

const lines = (value) => value.split('\n').map((s) => s.trim()).filter(Boolean);

const recordControls = {
  preset: document.getElementById('preset'),
  bodies: document.getElementById('bodies'),
  cap: document.getElementById('cap'),
  summary: document.getElementById('recordSummary'),
};
/** What the Record controls show: the saved record, with the changes not saved yet. */
let draft = null;

for (const control of [recordControls.preset, recordControls.bodies, recordControls.cap]) {
  control.addEventListener('change', () => {
    draft = recordAfter(recordControls, control, draft);
    showRecord(recordControls, draft);
  });
}

async function load() {
  const s = await chrome.storage.local.get(DEFAULTS);
  const record = await loadRecord();
  document.getElementById('serverBase').value = s.serverBase;
  document.getElementById('ingestSecret').value = s.ingestSecret;
  document.getElementById('project').value = s.project;
  document.getElementById('uploadEnabled').checked = Boolean(s.uploadEnabled);
  draft = record;
  showRecord(recordControls, record);
  document.getElementById('scope').value = s.scope;
  document.getElementById('includeUrls').value = (s.includeUrls || []).join('\n');
  document.getElementById('excludeUrls').value = (s.excludeUrls || []).join('\n');
  document.getElementById('redactSecrets').checked = Boolean(s.redactSecrets);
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
  await chrome.storage.local.set({
    // A trailing slash would double up when the request path is appended.
    serverBase: document.getElementById('serverBase').value.trim().replace(/\/+$/, ''),
    ingestSecret: document.getElementById('ingestSecret').value.trim(),
    uploadEnabled: document.getElementById('uploadEnabled').checked,
    scope: document.getElementById('scope').value,
    includeUrls: lines(document.getElementById('includeUrls').value),
    excludeUrls: lines(document.getElementById('excludeUrls').value),
    redactSecrets: document.getElementById('redactSecrets').checked,
  });
  await saveRecord(draft);
  // selectProject is the single writer for `project` and its place in the
  // remembered list, so it is used here rather than a second copy of the rules.
  await selectProject(normalizeProject(document.getElementById('project').value));
  await load();

  const saved = document.getElementById('saved');
  saved.hidden = false;
  setTimeout(() => (saved.hidden = true), 1600);
});

load();
