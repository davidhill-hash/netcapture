// Types of client.mjs, written by hand (see normalise.d.mts).

import type { Flag } from './args.mjs';

export declare const PROTOCOL_VERSION: 1;

/** A failure the CLI reports with its message alone, and exit status 1. */
export declare class CliError extends Error {}
export declare function fail(message: string): never;
/** A request given up because the server sent nothing for too long (see fetchIdle()). */
export declare class StalledError extends CliError {}
/** How long a request waits for the server to send something, before it is given up. */
export declare const IDLE_MS: number;
/** fetch(), given up with a StalledError when the server sends nothing for `idleMs` while it is waited for. */
export declare function fetchIdle(url: string, init?: RequestInit, options?: { idleMs?: number; what?: string }): Promise<Response>;
/** The JSON of the response to `path`; what is not JSON is said by where it came from, never quoted. */
export declare function jsonOf(res: Response, path: string): Promise<any>;
/** A refusal of the server, its status and the start of its answer, printed escaped. */
export declare function refused(res: Response): Promise<never>;
/** The path of a capture's read route, with its project and further query (`&view=…`). */
export declare const withProject: (id: string, project: string, extra?: string) => string;

/** A row of the capture listing (docs/protocol.md). */
export interface CaptureRow {
  id: string;
  project: string;
  [member: string]: unknown;
}

export interface Client {
  base: string;
  secret: string | null;
  auth: { 'x-netcapture-secret': string };
  api(path: string, init?: RequestInit, options?: { idleMs?: number }): Promise<Response>;
  captures(project: string | null, options?: { limit?: string | number | null; before?: string | null }): Promise<CaptureRow[]>;
  projectOf(id: string): Promise<string>;
  /** Entry `n` of a capture, as stored. */
  entry(id: string, project: string, n: number): Promise<unknown>;
  /** Entries of a capture, in the order of `ns`, a few at a time; `known` holds those already read. */
  entries(id: string, project: string, ns: readonly number[], known?: ReadonlyMap<number, unknown>): Promise<unknown[]>;
  capabilities(): Promise<Record<string, unknown> | null>;
  requireEvents(): Promise<void>;
}

export declare function createClient(options: { base: string; secret: string | null; flag: Flag }): Client;
