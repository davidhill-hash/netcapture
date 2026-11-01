// Types of security-headers.mjs, written by hand: next.config.mjs imports
// the module as Node loads it, without a build, and proxy.ts reads these.

export declare const SECURITY_HEADERS: Readonly<{ 'X-Content-Type-Options': 'nosniff'; 'Referrer-Policy': 'no-referrer' }>;
export declare const STATIC_CSP: string;
export declare const BLOB_CSP: string;
export declare function newNonce(): string;
export declare function pageCsp(options: { nonce: string; dev?: boolean; viewOrigin?: string | null }): string;
export declare function viewOriginOf(raw: unknown): string | null;
export declare function viewCsp(options: { origin: string; token: string }): string;
