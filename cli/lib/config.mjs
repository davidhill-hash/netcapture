// Where `netcapture` finds its server and its secret: a flag, then the
// environment, then a .env.local or .env file in the root of the clone.
//
// There is deliberately no default server: the CLI sends a secret that grants
// access to every capture, so the destination is never assumed.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The root of the clone the CLI runs from, where its .env files are. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The value of `name` in the clone's .env.local, else its .env, or null. */
export function fromEnvFile(name) {
  for (const file of ['.env.local', '.env']) {
    try {
      const text = readFileSync(resolve(ROOT, file), 'utf8');
      const line = text.split('\n').find((l) => l.startsWith(`${name}=`));
      if (line) return line.slice(name.length + 1).trim().replace(/^["']|["']$/g, '');
    } catch {
      /* next file */
    }
  }
  return null;
}

/** The secret: NETCAPTURE_SECRET, from the environment or a .env file, or null. */
export function secretFromEnvironment() {
  return process.env.NETCAPTURE_SECRET || fromEnvFile('NETCAPTURE_SECRET');
}

/**
 * The server's address, without a trailing slash, or '' when none is
 * configured. --url overrides the environment for a single run, so one
 * shell can reach both a local reference server and a remote one.
 */
export function serverFromEnvironment(flag) {
  return (flag('url') || process.env.NETCAPTURE_URL || fromEnvFile('NETCAPTURE_URL') || '').replace(/\/+$/, '');
}
