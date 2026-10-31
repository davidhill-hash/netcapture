import { BAKED_SERVER_BASE } from './baked.js';
import { loadRecord, saveRecord } from './config.js';
import { fullBodies, normalizePages, pagesLabel, siteOf } from './policy.js';
import { recordAfter, showRecord, switchesOf } from './record-controls.js';

const $ = (sel) => document.querySelector(sel);

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

const send = (msg) => chrome.runtime.sendMessage(msg);

/**
 * Past this much kept in this browser, Save .har may fail, the file being
 * too large to put together, and the popup says so (design 4.12, 13.5).
 */
const LOCAL_WARN_BYTES = 2 * 1024 ** 3;

/** What the extension keeps in this browser, its IndexedDB queue above all, in bytes as Chrome counts it, or null. */
async function localUsage() {
  try {
    const { usage } = await navigator.storage.estimate();
    return Number.isFinite(usage) ? usage : null;
  } catch {
    return null;
  }
}

/**
 * The size of what the extension keeps in this browser, for a capture that
 * keeps every body with no limit, whose bodies of up to 32 MiB each, and
 * with uploading off everything it records, stay here (the unlimitedStorage
 * permission lets Chrome's quota refuse none of it); and past
 * LOCAL_WARN_BYTES whatever is recorded, with a warning that Save .har may
 * fail and that uploading does not. Counted for the extension, every
 * capture's together: what one capture holds would take reading it all,
 * every time the popup opens.
 */
function paintLocal(state, record, usage) {
  const over = usage !== null && usage > LOCAL_WARN_BYTES;
  const full = fullBodies(state.policy) || (!state.recording && fullBodies(record));
  for (const el of document.querySelectorAll('.local')) el.classList.toggle('hidden', usage === null || !(full || over));
  $('#local').textContent = fmtBytes(usage ?? 0);
  $('#localWarn').classList.toggle('hidden', !over);
}

// What the <select> currently offers, so the 1 Hz refresh only touches the DOM
// when the list changed. Rebuilding every tick would close an open dropdown.
let renderedProjects = null;

const NEW = '__new__';

function paintProjects(projects, selected, recording) {
  const select = $('#project');
  const input = $('#newProject');
  // A capture's project is fixed when it starts, so neither control may change
  // it while recording.
  select.disabled = recording;
  input.disabled = recording;

  // Do not rebuild while the select has focus or a new name is being typed:
  // the server's project names arrive shortly after the popup opens, and a
  // rebuild would close an open dropdown or reset the select away from the
  // new-project option and orphan the input. The first paint is exempt, since
  // the popup can open with the select already focused and the picker would
  // otherwise stay empty.
  const busy = document.activeElement === select || !input.classList.contains('hidden');
  if (busy && renderedProjects !== null) return;

  const key = JSON.stringify([projects, selected]);
  if (renderedProjects !== key) {
    renderedProjects = key;
    select.innerHTML = '';
    for (const name of projects) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    }
    const add = document.createElement('option');
    add.value = NEW;
    add.textContent = 'New project…';
    select.appendChild(add);
    select.value = selected;
  }
}

const recordControls = {
  preset: $('#preset'),
  bodies: $('#bodies'),
  cap: $('#cap'),
  actions: $('#actions'),
  outlines: $('#outlines'),
  snapshots: $('#snapshots'),
  screenshots: $('#screenshots'),
  console: $('#console'),
  storage: $('#storage'),
  reloadAtStart: $('#reloadAtStart'),
  summary: $('#recordSummary'),
};
/**
 * The notes beside the switches: that pixels are never masked, and before
 * Start, with snapshots on and the reload off, that the page each open tab
 * shows is snapshotted without what it loaded before Start (design 4.8).
 */
function paintRecordNotes(record, recording) {
  $('#screenshotNote').classList.toggle('hidden', record?.screenshots !== true);
  // Storage values are masked for credentials only: a bearer token there is kept.
  $('#storageNote').classList.toggle('hidden', record?.storage !== 'changes');
  $('#reloadNote').classList.toggle('hidden', recording || record?.snapshots !== true || record?.reloadAtStart === true);
}

/** The record the Record controls show, which a change to them starts from. */
let shownRecord = null;

/**
 * Show what the next capture records, from Settings, or while recording what
 * the capture pinned, which cannot change: its policy, or until that is
 * pinned the record it started with.
 */
function paintRecord(state, stored) {
  const recording = Boolean(state.recording);
  const record = recording ? (state.policy ?? state.settings?.record ?? stored) : stored;
  paintRecordNotes(record, recording);
  // Not while one of them has the focus: a repaint would close an open choice.
  if (!recording && Object.values(recordControls).includes(document.activeElement) && shownRecord) return;
  shownRecord = record;
  showRecord(recordControls, record, { disabled: recording });
}

// Each change is saved at once: the popup closes when it loses the focus.
for (const control of switchesOf(recordControls)) {
  control.addEventListener('change', async () => {
    // Custom, picked as such, is chosen with the streams: picking it opens
    // them, and the record stays what its switches are until one changes.
    const custom = control === recordControls.preset && control.value === 'custom';
    const next = recordAfter(recordControls, control, shownRecord);
    shownRecord = await saveRecord(next);
    showRecord(recordControls, shownRecord);
    paintRecordNotes(shownRecord, false);
    if (custom) $('#streams').open = true;
    // The Pages line, with page activity switched on or off.
    paintPages({}, shownRecord, await proposedPages());
  });
}

// --- page sites -----------------------------------------------------------------
//
// Page activity is recorded only on the sites chosen at Start: by default the
// site of the active tab, which the popup proposes each time it opens, and
// the person can change it, or choose All sites, until Start. The choice is
// for that recording only, and is not saved.

/** What the person made of the sites since the popup opened: null to keep the proposal. */
let pagesChoice = null;
/** The sites the Pages line shows, which Start is sent. */
let shownPages = [];

/** Whether a record, or a pinned policy, records page activity. */
const pageStreamsOn = (record) =>
  ['actions', 'outlines', 'snapshots', 'screenshots'].some((name) => record?.[name] === true) ||
  ['console', 'storage'].some((name) => typeof record?.[name] === 'string' && record[name] !== 'off');

/** The site of the tab Start takes: the active tab of the toolbar's window. */
async function proposedPages() {
  const windowId = await toolbarWindowId();
  const [tab] = await chrome.tabs.query(windowId != null ? { active: true, windowId } : { active: true, lastFocusedWindow: true }).catch(() => []);
  const site = siteOf(tab?.url);
  return site ? [site] : [];
}

/**
 * The Pages line: while recording the sites the capture pinned; otherwise
 * those the next capture would record on, with change, which opens a box for
 * the sites and All sites. Shown whenever page activity is recorded. Before
 * Start the sites are what the person made of them, or else `proposal`, from
 * proposedPages(), which is worked out first: the line never shows without
 * its sites, and repaint() paints everything at once.
 */
function paintPages(state, record, proposal) {
  const recording = Boolean(state.recording);
  const pinned = recording ? (state.policy ?? state.settings?.record) : null;
  const on = pageStreamsOn(recording ? pinned : record);
  if (!on) {
    $('#pages').classList.add('hidden');
    return;
  }
  if (recording) {
    // The sites recorded on, which the policy lists, clipped when long.
    const pages = state.settings?.pages ?? state.policy?.pages ?? 'all';
    $('#pagesText').textContent = pagesLabel(pages);
    $('#pagesChange').classList.add('hidden');
    $('#pagesEdit').classList.add('hidden');
    $('#pages').classList.remove('hidden');
    return;
  }
  shownPages = pagesChoice ? (pagesChoice.all ? 'all' : normalizePages(pagesChoice.text)) : (proposal ?? []);
  $('#pagesText').textContent = pagesLabel(shownPages);
  $('#pagesChange').classList.remove('hidden');
  $('#pages').classList.remove('hidden');
  // The box follows the proposal until the person changes the sites, and
  // not while they are typing them. From then on it holds what they typed,
  // also while All sites is checked, so that unchecking it goes back to
  // those sites rather than to none.
  if (!pagesChoice && document.activeElement !== $('#pagesInput')) {
    $('#pagesInput').value = shownPages.join(', ');
    $('#pagesAll').checked = false;
  }
  $('#pagesInput').disabled = $('#pagesAll').checked;
}

$('#pagesChange').addEventListener('click', (event) => {
  event.preventDefault();
  const edit = $('#pagesEdit');
  edit.classList.toggle('hidden');
  if (!edit.classList.contains('hidden') && !$('#pagesAll').checked) $('#pagesInput').focus();
});
for (const control of [$('#pagesInput'), $('#pagesAll')]) {
  control.addEventListener(control.type === 'checkbox' ? 'change' : 'input', () => {
    pagesChoice = { all: $('#pagesAll').checked, text: $('#pagesInput').value };
    shownPages = pagesChoice.all ? 'all' : normalizePages(pagesChoice.text);
    $('#pagesText').textContent = pagesLabel(shownPages);
    $('#pagesInput').disabled = pagesChoice.all;
  });
}

function paint(state) {
  const on = Boolean(state.recording);
  $('#dot').classList.toggle('on', on);
  $('#title').textContent = on ? `Recording: ${state.label || state.captureId}` : 'Not recording';
  $('#toggle').textContent = on ? 'Stop recording' : 'Start recording';
  $('#toggle').classList.toggle('stop', on);
  $('#label').disabled = on;
  if (!on && !$('#label').value) $('#label').value = '';

  $('#entries').textContent = (state.entries || 0).toLocaleString();
  $('#uploaded').textContent = (state.uploaded || 0).toLocaleString();
  $('#pending').textContent = (state.pending || 0).toLocaleString();
  $('#bytes').textContent = fmtBytes(state.bytes || 0);
  // Page activity, for a capture that records it: its events, Mark with
  // Actions, and Snapshot now with Outlines.
  const streams = state.policy ?? state.settings?.record;
  const actions = streams?.actions === true;
  const outlines = streams?.outlines === true;
  // Snapshot now takes snapshots, and screenshots, too.
  const snapshots = streams?.snapshots === true || streams?.screenshots === true;
  for (const el of document.querySelectorAll('.events')) el.classList.toggle('hidden', !pageStreamsOn(streams));
  $('#events').textContent = (state.events || 0).toLocaleString();
  // Counters only for the streams a capture records.
  for (const el of document.querySelectorAll('.snapshots')) el.classList.toggle('hidden', !(on && streams?.snapshots === true));
  for (const el of document.querySelectorAll('.screenshots')) el.classList.toggle('hidden', !(on && streams?.screenshots === true));
  $('#snapshotCount').textContent = (state.snapshots || 0).toLocaleString();
  $('#screenshotCount').textContent = (state.screenshots || 0).toLocaleString();
  // Large bodies stored once per project, for a capture whose server takes
  // them: those still waiting to upload, and their bytes.
  for (const el of document.querySelectorAll('.blobs')) el.classList.toggle('hidden', !state.blobs);
  $('#blobs').textContent = state.blobs ? `${state.blobs.blobs.toLocaleString()} (${fmtBytes(state.blobs.bytes)})` : '0';
  $('#markRow').classList.toggle('hidden', !(on && (actions || outlines || snapshots) && !state.stopping));
  $('#markText').classList.toggle('hidden', !actions);
  $('#mark').classList.toggle('hidden', !actions);
  $('#snapshot').classList.toggle('hidden', !(outlines || snapshots));

  const link = $('#link');
  if (state.browseUrl) {
    link.innerHTML = '';
    const a = document.createElement('a');
    a.href = state.browseUrl;
    a.target = '_blank';
    a.textContent = 'Browse captures on the server';
    link.appendChild(a);
    link.classList.remove('hidden');
  } else {
    link.classList.add('hidden');
  }

  const attach = $('#attach');
  const errs = state.attachErrors || [];
  if (errs.length) {
    // Chrome's own message is the only reliable reason: DevTools does not
    // block an attach, and chrome:// pages are never tried.
    attach.textContent = `${errs.length} tab${errs.length > 1 ? 's' : ''} could not be attached. Hover for Chrome's reason.`;
    attach.title = errs.map((e) => `${e.url || `tab ${e.tabId}`}: ${e.message}`).join('\n');
    attach.classList.remove('hidden');
  } else {
    attach.title = '';
    attach.classList.add('hidden');
  }

  paintWaiting(state);

  const err = $('#error');
  const said = [state.detachError, notKeptText(state.notKept), state.lastError].filter(Boolean).join(' ');
  if (said) {
    err.textContent = said;
    err.classList.remove('hidden');
  } else {
    err.classList.add('hidden');
  }
}

/**
 * What the capture could not keep in this browser, as the worker counts it
 * (see notKept() in background.js), or null when it kept everything.
 */
function notKeptText(notKept) {
  if (!notKept) return null;
  const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
  const parts = [
    ...count(notKept.entries, 'request', 'requests'),
    ...count(notKept.bodies, "body (its request kept without it)", "bodies (their requests kept without them)"),
    ...count(notKept.pages, 'page', 'pages'),
    ...count(notKept.events, 'event', 'events'),
  ];
  return parts.length ? `This browser could not keep ${parts.join(', ')} of this capture (${notKept.error})` : null;
}

const SERVER_KEEPS_NO_EVENTS = 'This server stores network only; page activity stays in this browser (Save .har).';

/**
 * Say when page activity stays in this browser rather than going to the
 * server: for the capture shown, as the worker says, and before Start, for
 * Actions chosen against a server whose last handshake did not list the
 * events feature.
 */
function paintPageNote(state, record, settings) {
  const held = state.eventsHeld;
  const base = String(settings.serverBase || '').trim().replace(/\/+$/, '');
  const known = settings.serverFeatures?.serverBase === base ? settings.serverFeatures.features : null;
  const text =
    held === 'refused'
      ? "The server did not keep this capture's page activity; it stays in this browser (Save .har)."
      : held === 'server'
        ? SERVER_KEEPS_NO_EVENTS
        : !state.recording && pageStreamsOn(record) && settings.uploadEnabled && Array.isArray(known) && !known.includes('events')
          ? SERVER_KEEPS_NO_EVENTS
          : '';
  $('#pageNote').textContent = text;
  $('#pageNote').classList.toggle('hidden', !text);
  // Snapshots and screenshots are stored as blobs: before Start, said when the server cannot keep them.
  const shots = !state.recording && (record?.snapshots === true || record?.screenshots === true);
  const blobs = !shots
    ? ''
    : !settings.uploadEnabled
      ? 'Uploading is off: snapshots and screenshots are not recorded.'
      : Array.isArray(known) && !known.includes('blobs')
        ? 'This server does not store snapshots or screenshots (it does not offer blobs); the server operator can enable them.'
        : '';
  $('#blobsNote').textContent = blobs;
  $('#blobsNote').classList.toggle('hidden', !blobs);
}

/** A Discard clicked once, by capture id: the time until which a second click discards. */
const armed = new Map();
const ARMED_MS = 4000;
// What the waiting list shows, so the 1 Hz refresh only rebuilds it when it changed.
let renderedWaiting = null;

/** What one stopped capture still waiting to upload is listed as. */
function describeWaiting(item, shownId) {
  if (item.finished) {
    // Uploaded, and finished: only page activity the server did not keep is left.
    const events = `${(item.events || 0).toLocaleString()} event${item.events === 1 ? '' : 's'}`;
    const why = item.eventsHeld === 'refused' ? 'the server did not keep them' : 'the server does not store page activity';
    return `${events} from ${item.captureId} kept in this browser: ${why}.`;
  }
  const what = item.entries
    ? `${item.entries.toLocaleString()} request${item.entries === 1 ? '' : 's'}`
    : item.pages
      ? 'Page details'
      : null;
  if (!item.uploadable) {
    return `${what || 'Nothing'} from ${item.captureId} cannot be uploaded, because the version that recorded ${what ? 'them' : 'it'} did not keep the project.`;
  }
  const parts = [what ? `${what} from ${item.captureId} waiting to upload.` : `${item.captureId} waiting to be finished on the server.`];
  if (item.retryAt) parts.push(`Next try at ${new Date(item.retryAt).toLocaleTimeString()}.`);
  // The shown capture's error is in the error box already.
  if (item.lastError && item.captureId !== shownId) parts.push(`Last try: ${item.lastError}`);
  return parts.join(' ');
}

/**
 * List the stopped captures with something left to upload, each with Save
 * .har and Discard. They are uploaded on their own, by the next tries and
 * Push now; Discard drops them, on a second click.
 */
function paintWaiting(state) {
  const box = $('#waiting');
  const now = Date.now();
  for (const [id, until] of armed) if (until <= now) armed.delete(id);
  const items = state.waiting || [];
  const key = JSON.stringify([items, state.captureId, [...armed.keys()]]);
  if (key === renderedWaiting) return;
  renderedWaiting = key;
  box.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'item';
    row.dataset.capture = item.captureId;
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = describeWaiting(item, state.captureId);
    row.appendChild(text);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const save = document.createElement('button');
    save.dataset.act = 'save';
    save.textContent = 'Save .har';
    save.addEventListener('click', async () => {
      const result = await send({ type: 'download', captureId: item.captureId });
      if (result?.error) showError(result.error);
    });
    const drop = document.createElement('button');
    drop.dataset.act = 'discard';
    drop.textContent = armed.has(item.captureId) ? 'Click again to discard' : 'Discard';
    drop.addEventListener('click', async () => {
      if (!armed.has(item.captureId)) {
        armed.set(item.captureId, Date.now() + ARMED_MS);
        renderedWaiting = null;
        return paintWaiting(state);
      }
      armed.delete(item.captureId);
      const after = await send({ type: 'discard', captureId: item.captureId });
      if (after?.error) showError(after.error);
      else repaint(after);
    });
    actions.append(save, drop);
    row.appendChild(actions);
    box.appendChild(row);
  }
  box.classList.toggle('hidden', !items.length);
}

function showError(text) {
  $('#error').textContent = text;
  $('#error').classList.remove('hidden');
}

/**
 * Show a banner when captures will stay in this browser.
 *
 * A fresh clone has no server and no secret. Recording locally is supported, so
 * Start stays enabled and this only reports the state.
 */
function paintSetup(settings) {
  const missing = !settings.uploadEnabled
    ? null
    : !settings.serverBase
      ? 'No server configured. Captures stay in this browser.'
      : !settings.ingestSecret
        ? 'No secret configured. Captures stay in this browser.'
        : null;
  $('#setupText').textContent = missing || '';
  $('#setup').classList.toggle('hidden', !missing);
}

/**
 * What the capture does with credentials and cookies, in one line that opens
 * Settings: the pinned settings while recording, the current ones otherwise.
 */
function paintPrivacy(settings) {
  const credentials = settings.maskCredentials === false ? 'Credentials recorded' : 'Credentials masked';
  const cookies = settings.redactSecrets ? 'cookies redacted' : 'cookies kept';
  $('#privacy').textContent = `${credentials} · ${cookies}`;
}

/**
 * Set when OK or Settings is clicked on the notice: a refresh that read the
 * storage before the click, and paints after it, would show it again.
 */
let maskNoticeDismissed = false;

/**
 * The notice that credentials are now masked, owed once to a profile that
 * recorded before they were (see maskNoticeAfterInstall() in config.js),
 * until OK or Settings is clicked.
 */
function paintMaskNotice(settings) {
  $('#maskNotice').classList.toggle('hidden', maskNoticeDismissed || settings.maskNotice !== 'pending');
}

async function dismissMaskNotice() {
  maskNoticeDismissed = true;
  $('#maskNotice').classList.add('hidden');
  await chrome.storage.local.set({ maskNotice: 'seen' });
}

/** Counted as each state from the worker reaches repaint(), and the count of the last one painted. */
let states = 0;
let painted = 0;

/** Paint the whole popup from the status the worker gives now. It takes no argument, as a callback. */
async function refresh() {
  return repaint(await send({ type: 'status' }));
}

/**
 * Paint the whole popup from `state`: the worker's status, or its answer to a
 * button just clicked. What else the popup shows is read first, and then
 * everything is painted at once, so that no part shows an older state than
 * the rest; and a state that came before the last one painted paints nothing,
 * as the status a 1 Hz refresh had before Start or Stop answered is older
 * than their answer.
 */
async function repaint(state) {
  const ticket = ++states;
  const [settings, record, usage] = await Promise.all([
    chrome.storage.local.get({
      project: 'default',
      projects: [],
      // The defaults config.js applies, read here only to decide the banner,
      // the notice and the privacy line.
      uploadEnabled: true,
      serverBase: BAKED_SERVER_BASE,
      ingestSecret: '',
      maskCredentials: true,
      redactSecrets: false,
      maskNotice: null,
      // What the server last said it offers (see rememberFeatures() in background.js).
      serverFeatures: null,
    }),
    loadRecord(),
    localUsage(),
  ]);
  const merged = state || {};
  const proposal = merged.recording || pagesChoice ? null : await proposedPages();
  if (ticket < painted) return;
  painted = ticket;
  paintSetup(settings);
  paintRecord(merged, record);
  paintPages(merged, record, proposal);
  paintPageNote(merged, record, settings);
  paintMaskNotice(settings);
  paintPrivacy(merged.recording && merged.settings ? merged.settings : settings);
  paintLocal(merged, record, usage);
  if (!merged.recording) merged.project = settings.project;
  const known = settings.projects?.length ? settings.projects : [settings.project || 'default'];
  // While recording, show the project the capture is filed under even if it is
  // no longer in the remembered list.
  const selected = merged.project || settings.project || 'default';
  paintProjects([...new Set([...known, selected])], selected, Boolean(merged.recording));
  paint(merged);
}

$('#project').addEventListener('change', async () => {
  const select = $('#project');
  const input = $('#newProject');
  if (select.value === NEW) {
    input.classList.remove('hidden');
    input.value = '';
    input.focus();
    return;
  }
  input.classList.add('hidden');
  await send({ type: 'setProject', project: select.value });
  renderedProjects = null;
  refresh();
});

/**
 * Commit whatever is in the new-project box as the selected project.
 *
 * Called on Enter, on blur and from Start, so a typed name is never silently
 * discarded in favour of the previously selected project. Resolves to the
 * saved name, or null if there was nothing to save.
 */
let committing = null;
function commitNewProject() {
  // Enter also blurs the field, so two callers can fire for one keystroke.
  // They share the first call's result.
  if (committing) return committing;
  committing = (async () => {
    const input = $('#newProject');
    if (input.classList.contains('hidden')) return null;
    const name = input.value.trim();
    input.classList.add('hidden');
    input.value = '';
    renderedProjects = null;
    if (!name) {
      await refresh();
      return null;
    }
    const result = await send({ type: 'setProject', project: name });
    if (result?.error) {
      $('#error').textContent = result.error;
      $('#error').classList.remove('hidden');
    }
    await refresh();
    return result?.project ?? null;
  })().finally(() => {
    committing = null;
  });
  return committing;
}

$('#newProject').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') $('#newProject').value = '';
  if (event.key === 'Escape' || event.key === 'Enter') commitNewProject();
});
$('#newProject').addEventListener('blur', () => commitNewProject());

/**
 * The window whose toolbar opened this popup, for Start to take its active
 * tab. The worker can only ask for the last focused window, which is the same
 * window when a person clicks the toolbar, but not when another window took
 * the focus since, as automation does. Undefined when this page is open in a
 * tab of its own rather than as the toolbar popup.
 */
let toolbarWindow = null;
function toolbarWindowId() {
  toolbarWindow ??= (async () => {
    if (await chrome.tabs.getCurrent().catch(() => null)) return undefined;
    return (await chrome.windows.getCurrent().catch(() => null))?.id;
  })();
  return toolbarWindow;
}

$('#toggle').addEventListener('click', async () => {
  const state = await send({ type: 'status' });
  $('#toggle').disabled = true;
  try {
    // The answer paints the whole popup before the button is enabled again:
    // the project picker, the Pages line and the page note change with it.
    if (state.recording) return await repaint(await send({ type: 'stop' }));
    // Commit a name still sitting in the new-project box. Clicking Start blurs
    // that field, so this usually awaits the commit already under way.
    const typed = await commitNewProject();
    const picked = $('#project').value;
    await repaint(
      await send({
        type: 'start',
        label: $('#label').value.trim(),
        // Passed explicitly rather than read from storage, so the capture is
        // filed under what the picker shows.
        project: typed || (picked && picked !== NEW ? picked : undefined),
        windowId: await toolbarWindowId(),
        // The sites the Pages line shows, when it is shown.
        ...($('#pages').classList.contains('hidden') ? {} : { pages: shownPages }),
      }),
    );
  } finally {
    $('#toggle').disabled = false;
  }
});

$('#download').addEventListener('click', async () => {
  const state = await send({ type: 'status' });
  // With uploads on, the local database holds only entries that have not been
  // uploaded yet, so the complete capture is the server's copy.
  if (state.uploadEnabled && state.captureId) {
    await send({ type: 'flush' });
    const after = await send({ type: 'status' });
    // Entries a stopped capture still cannot upload are not on the server, so
    // they are saved to a file below instead; so is page activity the server
    // does not keep.
    if (!after.eventsHeld && (after.recording || !after.pending)) {
      if (state.browseUrl) {
        chrome.tabs.create({ url: state.browseUrl });
      } else {
        $('#error').textContent = `This server has no web UI. Download with: netcapture get ${state.captureId}`;
        $('#error').classList.remove('hidden');
      }
      return;
    }
  }
  const result = await send({ type: 'download', captureId: state.captureId });
  if (result?.error) showError(result.error);
});

$('#flush').addEventListener('click', async () => repaint(await send({ type: 'flush' })));

// Mark: a note in the page activity, at this moment, in the tab the popup
// was opened over.
$('#mark').addEventListener('click', async () => {
  const button = $('#mark');
  button.disabled = true;
  try {
    const result = await send({ type: 'mark', text: $('#markText').value.trim(), windowId: await toolbarWindowId() });
    if (result?.error) return showError(result.error);
    $('#markText').value = '';
    button.textContent = 'Marked';
    setTimeout(() => (button.textContent = 'Mark'), 1200);
    repaint(result);
  } finally {
    button.disabled = false;
  }
});
$('#markText').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('#mark').click();
});
// Snapshot now: the outlines and the snapshot of the tab the popup was
// opened over, taken now, with a mark of the moment, and its note, with
// Actions on.
$('#snapshot').addEventListener('click', async () => {
  const button = $('#snapshot');
  button.disabled = true;
  try {
    const result = await send({ type: 'snapshot', text: $('#markText').value.trim(), windowId: await toolbarWindowId() });
    if (result?.error) return showError(result.error);
    $('#markText').value = '';
    button.textContent = 'Taken';
    setTimeout(() => (button.textContent = 'Snapshot now'), 1200);
    repaint(result);
  } finally {
    button.disabled = false;
  }
});
$('#options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#openSettings').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#privacy').addEventListener('click', (event) => {
  event.preventDefault();
  chrome.runtime.openOptionsPage();
});
$('#maskNoticeOk').addEventListener('click', () => dismissMaskNotice());
$('#maskNoticeSettings').addEventListener('click', async () => {
  await dismissMaskNotice();
  chrome.runtime.openOptionsPage();
});

// The server is authoritative about which projects exist, so merge its list
// into the local one and a browser that has never recorded for a project can
// still pick it. Best-effort: the picker is usable from local state alone.
send({ type: 'projects' })
  .then(refresh)
  .catch(() => {});

// A list change held back while the picker had focus is applied on blur.
$('#project').addEventListener('blur', () => refresh());

refresh();
setInterval(refresh, 1000);
