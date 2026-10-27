// Types of policy.mjs, written by hand (see normalise.d.mts).

/** A capture as a reader has it: its metadata, with the policy it pinned, if any, and the legacy `bodies` of a client of 1.0. */
export interface PolicyCapture {
  policy?: unknown;
  bodies?: unknown;
}

/** The policy line: "Light · pages blog.example.com · bodies text ≤2M · actions · credentials masked", or "not recorded (bodies text)". */
export declare function policyLine(capture: PolicyCapture | null | undefined): string;
/** The preset as `list` prints it: its name, "policy without preset" or "policy not recorded". */
export declare function presetLabel(capture: PolicyCapture | null | undefined): string;
