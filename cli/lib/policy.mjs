// What a reader prints of the policy a capture pinned at Start: the line
// `index`, `timeline` and the web UI show, and the preset `list` shows.
// extension/policy.js defines both, beside the policy itself; this module
// gives them to the commands and to the web UI, which reads them through
// policy.d.mts, as it reads the other modules of cli/lib.

export { policyLine, presetLabel } from '../../extension/policy.js';
