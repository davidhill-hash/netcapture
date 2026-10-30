// Types of css-urls.mjs, written by hand (see normalise.d.mts).

/** A CSS string's text, its escapes read. */
export declare function unescapeCss(text: string): string;

/** `text` as the content of a double-quoted CSS string. */
export declare const escCssString: (text: string) => string;

/** The URLs of a stylesheet's text, where each is, and the characters looked at to find them, which is linear in its length. */
export declare function scanCssUrls(text: string): { tokens: { start: number; end: number; raw: string; gap?: string }[]; steps: number };

/** `text`, a stylesheet at `base`, with each url() and @import given to `map`, whose string replaces it; null leaves it. */
export declare function rewriteCssUrls(text: string, base: string, map: (absolute: string, raw: string) => string | null): string;

/** Every URL a stylesheet at `base` names, absolute, once each. */
export declare function cssUrls(text: string, base: string): string[];
