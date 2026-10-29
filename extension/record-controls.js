// The Record, Bodies, Cap, Actions, Outlines, Page snapshots, Screenshots,
// Console, Storage and Reload open tabs controls, which the popup and
// Settings share: showing a record, or a capture's pinned policy, in them,
// and the record a change to them makes. The rules are policy.js's.

import { BODY_CAPS, OFFERED_PRESETS, PRESET_LABELS, capLabel, presetNote, presetRecord, recordSummary, withSwitches } from './policy.js';

/** A cap as a <select> value: bytes, or 'none' for No limit. */
const capValue = (cap) => (cap === null ? 'none' : String(cap));
const capOf = (value) => (value === 'none' ? null : Number(value));

/**
 * Give `select` these [value, text] options, unless it has them already, and
 * select `value`. A select rebuilt while it is open closes, and the popup
 * repaints every second.
 */
function setOptions(select, options, value) {
  const now = [...select.options].map((o) => [o.value, o.textContent]);
  if (JSON.stringify(now) !== JSON.stringify(options)) {
    select.replaceChildren(
      ...options.map(([v, text]) => {
        const option = document.createElement('option');
        option.value = v;
        option.textContent = text;
        return option;
      }),
    );
  }
  select.value = value;
}

/**
 * Show `record`, a record or a capture's pinned policy, in `controls`:
 * { preset, bodies, cap } <select>s, the `actions`, `outlines`,
 * `snapshots`, `screenshots` and `reloadAtStart` checkboxes, an optional
 * `console` <select> (Off, Browser messages) and `storage` checkbox (on for
 * `changes`), an optional `summary` element, and an optional `note`
 * element, shown with the preset's note (presetNote()) and hidden without.
 *
 * Record offers the presets this version offers and Custom, and Cap the caps
 * of policy.js. Each also offers the value shown when it is not one of those,
 * as a preset saved by a later version, or a cap saved by release 1.0, so
 * that nothing is shown as something it is not.
 */
export function showRecord(controls, record, { disabled = false } = {}) {
  const presets = [...OFFERED_PRESETS];
  if (record.preset !== 'custom' && !presets.includes(record.preset)) presets.push(record.preset);
  presets.push('custom');
  setOptions(
    controls.preset,
    presets.map((name) => [name, PRESET_LABELS[name] ?? name]),
    record.preset,
  );
  const caps = BODY_CAPS.includes(record.maxBodyBytes)
    ? BODY_CAPS
    : [...BODY_CAPS.filter((cap) => cap !== null), record.maxBodyBytes].sort((a, b) => a - b).concat(null);
  setOptions(
    controls.cap,
    caps.map((cap) => [capValue(cap), capLabel(cap)]),
    capValue(record.maxBodyBytes),
  );
  controls.bodies.value = record.bodies;
  for (const name of CHECKBOXES) if (controls[name]) controls[name].checked = record[name] === true;
  if (controls.console) controls.console.value = record.console === 'browser' ? 'browser' : 'off';
  if (controls.storage) controls.storage.checked = record.storage === 'changes';
  if (controls.summary) controls.summary.textContent = recordSummary(record);
  if (controls.note) {
    const note = presetNote(record);
    controls.note.textContent = note ?? '';
    // Settings hide by the attribute, the popup by its class.
    controls.note.hidden = !note;
    controls.note.classList.toggle('hidden', !note);
  }
  for (const control of switchesOf(controls)) control.disabled = disabled;
}

/** The switches of a record shown as checkboxes, each under its own name. */
const CHECKBOXES = Object.freeze(['actions', 'outlines', 'snapshots', 'screenshots', 'reloadAtStart']);

/** The controls that change a record, which a change event is listened for on. */
export function switchesOf(controls) {
  return [controls.preset, controls.bodies, controls.cap, ...CHECKBOXES.map((name) => controls[name]), controls.console, controls.storage].filter(Boolean);
}

/**
 * The record `controls` make after a change to `changed`, one of them, when
 * they showed `record`. Picking a preset sets every switch to its values;
 * changing Bodies, Cap, Actions or Outlines gives Custom, unless the change matches a
 * preset offered again. Picking Custom changes nothing: Custom is a
 * combination that matches no preset, made by changing a switch, so the
 * record keeps the name its switches have.
 */
export function recordAfter(controls, changed, record) {
  if (changed === controls.preset) {
    const name = controls.preset.value;
    return name === 'custom' ? withSwitches(record, {}) : presetRecord(name);
  }
  return withSwitches(record, {
    bodies: controls.bodies.value,
    maxBodyBytes: capOf(controls.cap.value),
    ...Object.fromEntries(CHECKBOXES.filter((name) => controls[name]).map((name) => [name, controls[name].checked])),
    ...(controls.console ? { console: controls.console.value === 'browser' ? 'browser' : 'off' } : {}),
    ...(controls.storage ? { storage: controls.storage.checked ? 'changes' : 'off' } : {}),
  });
}
