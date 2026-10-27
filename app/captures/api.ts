// How the capture browser calls the API: with the secret in its header on
// every call, never in a URL, and the caller's own headers beside it. Shared
// by the browser's components, and tested on its own
// (lib/tests/web-api.test.mjs).

import { SECRET_HEADER } from '../../lib/protocol';

/** A call the server answered with an error, or one that did not reach it (status 0). */
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * fetch(), with the secret in its header. The headers of `init` are kept,
 * in any form fetch() takes them, and a secret header among them is
 * replaced by `secret`: a call carries the UI's secret, whoever made it.
 */
export function apiFetch(secret: string, path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set(SECRET_HEADER, secret);
  return fetch(path, { ...init, headers });
}

/** The JSON of a call's answer, or an ApiError: the server's own `error` when it gave one, or that its answer could not be read. */
export async function apiJson<T>(secret: string, path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await apiFetch(secret, path, init);
  } catch (err) {
    // An abort is the caller's own doing, so it passes through unwrapped and
    // the caller can distinguish it from a network failure.
    if (init?.signal?.aborted) throw err;
    throw new ApiError(0, 'Could not reach the server.');
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const said =
      body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `failed (${res.status})`;
    throw new ApiError(res.status, said);
  }
  try {
    return (await res.json()) as T;
  } catch (err) {
    if (init?.signal?.aborted) throw err;
    // A streamed view whose read failed after its status went out ends its
    // body early, and a proxy can answer with a page of its own.
    throw new ApiError(res.status, "The server's answer could not be read: it was cut off, or is not JSON.");
  }
}

/** Whether `err` is an aborted fetch's. */
export function aborted(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}
