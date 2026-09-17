// The server address baked into an extension archive.
//
// scripts/build-extension-zip.mjs substitutes the value into the copy inside
// the archive and never modifies this file, so the string must stay empty in
// source. A clone therefore points at no server by default, because a capture
// carries live session cookies.
//
// The extension is plain ESM loaded from disk, so this file must exist. A
// missing import would prevent the extension from loading.
export const BAKED_SERVER_BASE = '';
