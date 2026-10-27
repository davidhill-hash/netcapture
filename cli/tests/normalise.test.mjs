// The shared reader normaliser, cli/lib/normalise.mjs: the entries of a live
// channel joined into one, and a revalidated 304 with its body read as the
// 200 it stands for.
//
//   node cli/tests/normalise.test.mjs

import assert from 'node:assert/strict';

import { byteSize } from '../../extension/batch.js';
import { fitEntry } from '../../extension/capture.js';
import { joinChannel, normaliseEntries, normaliseEntry, normaliseHar } from '../lib/normalise.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') {
      out.catch(() => {});
      throw new Error('check bodies must be synchronous');
    }
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

const T = Date.UTC(2026, 9, 16, 10, 0, 0, 0);
const at = (ms) => new Date(T + ms).toISOString();
const frozen = (value) => {
  for (const v of Object.values(value)) if (v && typeof v === 'object') frozen(v);
  return Object.freeze(value);
};

/** An entry of a live channel, as capture.js files it: `_segment` 0 is the handshake. */
function piece(segment, { id = 'ws.1', tab = 3, start, time, frames, masked, error, dropped, kind = 'ws' } = {}) {
  const ws = kind === 'ws';
  return {
    pageref: 'page_a_1',
    startedDateTime: at(start),
    time,
    request: { method: 'GET', url: ws ? 'wss://shop.example.com/live?otp=%5Bmasked%3Aone-time-code%5D' : 'https://shop.example.com/api/stream', headers: segment === 0 ? [{ name: 'Sec-WebSocket-Key', value: 'k' }] : [], queryString: [], cookies: [], headersSize: -1, bodySize: -1 },
    response: { status: ws ? 101 : 200, statusText: ws ? 'Switching Protocols' : 'OK', headers: segment === 0 ? [{ name: 'Upgrade', value: 'websocket' }] : [], cookies: [], content: { size: 0, mimeType: ws ? 'x-unknown' : 'text/event-stream' }, redirectURL: '', headersSize: -1, bodySize: -1 },
    cache: {},
    timings: segment === 0 ? { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: time, receive: 0 } : { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 0, receive: time },
    _resourceType: ws ? 'WebSocket' : 'EventSource',
    _requestId: id,
    _tabId: tab,
    _segment: segment,
    ...(frames ? { [ws ? '_webSocketMessages' : '_eventSourceMessages']: frames } : {}),
    ...(masked ? { _masked: masked } : {}),
    ...(error ? { _error: error } : {}),
    ...(dropped ? { [ws ? '_webSocketMessagesDropped' : '_eventSourceMessagesDropped']: dropped } : {}),
  };
}
const wsFrame = (type, time, data) => ({ type, time: (T + time) / 1000, opcode: 1, data });
const request = (url, start, extra = {}) => ({
  startedDateTime: at(start),
  time: 10,
  request: { method: 'GET', url, headers: [] },
  response: { status: 200, statusText: 'OK', headers: [{ name: 'Content-Type', value: 'application/json' }], content: { size: 2, mimeType: 'application/json', text: '{}' } },
  timings: { send: 0, wait: 10, receive: 0 },
  _requestId: extra._requestId ?? url,
  ...extra,
});

// --- a WebSocket's segments joined ------------------------------------------------
{
  const entries = frozen([
    request('https://shop.example.com/', 0),
    piece(0, { start: 100, time: 40 }),
    request('https://shop.example.com/api/cart', 500),
    piece(1, { start: 140, time: 9_860, frames: [wsFrame('send', 1_000, '{"type":"subscribe"}'), wsFrame('receive', 1_200, '{"ok":true}')], masked: [{ at: 'url:otp', reason: 'one-time-code' }] }),
    piece(2, {
      start: 10_000,
      time: 5_000,
      frames: [wsFrame('send', 12_000, '{"password":"[masked:password]"}'), wsFrame('receive', 15_000, '{"bye":1}')],
      masked: [{ at: 'frame:0:$.password', reason: 'password' }, { at: 'url:otp', reason: 'one-time-code' }],
      dropped: 3,
    }),
  ]);
  const out = normaliseEntries(entries);
  const socket = out.find((e) => e._resourceType === 'WebSocket');

  check("a channel's entries become one, in the place of its handshake, among the others as they were", () => {
    assert.deepEqual(out.map((e) => e.request.url), ['https://shop.example.com/', 'wss://shop.example.com/live?otp=%5Bmasked%3Aone-time-code%5D', 'https://shop.example.com/api/cart']);
    assert.deepEqual(out[0], entries[0]);
    assert.deepEqual(out[2], entries[2]);
  });
  check('carrying every frame of every segment, in order, and a placeholder for each an upload left out', () =>
    assert.deepEqual(socket._webSocketMessages.map((m) => m.data ?? m), [
      '{"type":"subscribe"}',
      '{"ok":true}',
      '{"password":"[masked:password]"}',
      '{"bye":1}',
      { _dropped: true },
      { _dropped: true },
      { _dropped: true },
    ]));
  check('from the start of its handshake to the end of its last segment', () => {
    assert.equal(socket.startedDateTime, at(100));
    assert.equal(socket.time, 14_900);
    assert.deepEqual(socket.timings, { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: 40, receive: 14_860 });
  });
  check("with its handshake's headers and status", () => {
    assert.deepEqual(socket.request.headers, [{ name: 'Sec-WebSocket-Key', value: 'k' }]);
    assert.deepEqual(socket.response.headers, [{ name: 'Upgrade', value: 'websocket' }]);
    assert.equal(socket.response.status, 101);
  });
  check("a segment's frame places count from the first frame of the channel; its other places are listed once", () =>
    assert.deepEqual(socket._masked, [{ at: 'url:otp', reason: 'one-time-code' }, { at: 'frame:2:$.password', reason: 'password' }]));
  check('it says how many entries it joined, and how many frames were dropped from them', () => {
    assert.equal(socket._segments, 3);
    assert.equal('_segment' in socket, false);
    assert.equal('_segmentsMissing' in socket, false);
    assert.equal(socket._webSocketMessagesDropped, 3);
  });
}

// --- a segment cut to fit an upload, with more after it ---------------------------
{
  // Twelve frames in segments of six, as the page exchanged them: frames 4
  // and 8 it sent, each with a password, masked where they are in their
  // segments. The first segment was cut to its first two frames after a
  // 413, and the frames it left out are counted; its _masked still names
  // frame 4, as capture.js leaves it.
  const frame = (i) => (i === 4 || i === 8 ? wsFrame('send', 1_000 + i, `{"i":${i},"password":"[masked:password]"}`) : wsFrame('receive', 1_000 + i, `{"i":${i}}`));
  const [cut] = normaliseEntries([
    piece(0, { start: 0, time: 5 }),
    piece(1, { start: 5, time: 1_000, frames: [0, 1].map(frame), masked: [{ at: 'frame:4:$.password', reason: 'password' }], dropped: 4 }),
    piece(2, { start: 1_005, time: 1_000, frames: [6, 7, 8, 9, 10, 11].map(frame), masked: [{ at: 'frame:2:$.password', reason: 'password' }] }),
  ]);
  const list = cut._webSocketMessages;
  check('frames a cut left out of a segment are placeholders in their places, so that frame i of the channel is frame i of the list', () => {
    assert.equal(list.length, 12);
    assert.deepEqual(list.slice(2, 6), [{ _dropped: true }, { _dropped: true }, { _dropped: true }, { _dropped: true }]);
    assert.deepEqual(list.map((m, i) => (m._dropped ? null : JSON.parse(m.data).i === i)), [true, true, null, null, null, null, true, true, true, true, true, true]);
    assert.equal(cut._webSocketMessagesDropped, 4);
  });
  check("each segment's masked places name the channel's frames they named, one a cut left out included", () => {
    assert.deepEqual(cut._masked, [{ at: 'frame:4:$.password', reason: 'password' }, { at: 'frame:8:$.password', reason: 'password' }]);
    assert.deepEqual(list[4], { _dropped: true });
    assert.equal(JSON.parse(list[8].data).password, '[masked:password]');
  });

  // The same, cut as the extension cuts a segment the server refused: by
  // fitEntry(), to the size of the segment with its first two frames.
  const whole = piece(1, { start: 5, time: 1_000, frames: [0, 1, 2, 3, 4, 5].map(frame), masked: [{ at: 'frame:4:$.password', reason: 'password' }] });
  const room = byteSize({ ...whole, _webSocketMessages: whole._webSocketMessages.slice(0, 2), _webSocketMessagesDropped: 4 });
  const fitted = fitEntry(whole, room);
  const [refitted] = normaliseEntries([piece(0, { start: 0, time: 5 }), fitted, piece(2, { start: 1_005, time: 1_000, frames: [6, 7, 8, 9, 10, 11].map(frame), masked: [{ at: 'frame:2:$.password', reason: 'password' }] })]);
  check('and so are the frames the extension cuts from a segment to fit, by fitEntry()', () => {
    assert.deepEqual([fitted._webSocketMessages.length, fitted._webSocketMessagesDropped], [2, 4]);
    assert.deepEqual(refitted, cut);
  });

  // A count of frames left out that no segment netcapture writes could
  // have: counted, and not filled in.
  const [made] = normaliseEntries([piece(1, { start: 5, time: 5, frames: [frame(0)], dropped: 1e12 }), piece(2, { start: 10, time: 5, frames: [frame(1)] })]);
  check('a count of left-out frames larger than any segment holds is added up, and not filled in', () => {
    assert.equal(made._webSocketMessagesDropped, 1e12);
    assert.deepEqual(made._webSocketMessages.map((m) => JSON.parse(m.data).i), [0, 1]);
  });
}

// --- order, gaps and keys --------------------------------------------------------
{
  const shuffled = normaliseEntries([
    piece(2, { start: 20, time: 10, frames: [wsFrame('receive', 25, 'c')] }),
    piece(0, { start: 0, time: 5 }),
    piece(1, { start: 5, time: 15, frames: [wsFrame('receive', 10, 'a'), wsFrame('receive', 12, 'b')] }),
  ]);
  check('segments are joined in the order of _segment, whatever the order of the entries, in the place of the first of them', () => {
    assert.equal(shuffled.length, 1);
    assert.deepEqual(shuffled[0]._webSocketMessages.map((m) => m.data), ['a', 'b', 'c']);
    assert.equal(shuffled[0].startedDateTime, at(0));
  });

  const gappy = normaliseEntries([piece(0, { start: 0, time: 5 }), piece(2, { start: 20, time: 10, frames: [wsFrame('receive', 25, 'c')] })]);
  const headless = normaliseEntries([piece(1, { start: 5, time: 15, frames: [wsFrame('receive', 10, 'a')] }), piece(2, { start: 20, time: 10, frames: [] })]);
  check('a channel with a segment missing says how many', () => assert.equal(gappy[0]._segmentsMissing, 1));
  check('without its handshake, a channel starts at its first segment, and says the handshake is missing', () => {
    assert.equal(headless.length, 1);
    assert.equal(headless[0].startedDateTime, at(5));
    assert.equal(headless[0].time, 25);
    assert.equal(headless[0]._segmentsMissing, 1);
    assert.deepEqual(headless[0].request.headers, []);
  });

  const tabs = normaliseEntries([piece(0, { tab: 3, start: 0, time: 5 }), piece(0, { tab: 4, start: 1, time: 5 }), piece(1, { tab: 4, start: 6, time: 5, frames: [] })]);
  check('two channels of one request id in two tabs stay apart', () => assert.deepEqual(tabs.map((e) => [e._tabId, e._segments]), [[3, 1], [4, 2]]));

  const twice = normaliseEntries([piece(0, { start: 0, time: 5 }), piece(1, { start: 5, time: 5, frames: [wsFrame('receive', 6, 'a')] }), piece(1, { start: 5, time: 5, frames: [wsFrame('receive', 6, 'a')] })]);
  check('a segment there twice is joined once', () => assert.deepEqual(twice[0]._webSocketMessages.map((m) => m.data), ['a']));

  const redirect = [request('https://shop.example.com/old', 0, { _requestId: 'r.1', _redirect: true }), request('https://shop.example.com/new', 5, { _requestId: 'r.1' })];
  const old = { ...piece(0, { start: 0, time: 3000, frames: [wsFrame('receive', 1, 'x')] }) };
  delete old._segment;
  check("a redirect's hops, which share their request id, are not a channel's segments", () => assert.deepEqual(normaliseEntries(redirect), redirect));
  check('a WebSocket recorded in one entry, as by release 1.0, is read as it is', () => assert.deepEqual(normaliseEntries([old]), [old]));
}

// --- an event stream ---------------------------------------------------------------
{
  const message = (time, eventId) => ({ time: (T + time) / 1000, eventName: 'tick', eventId, data: `{"i":${eventId}}` });
  const [stream] = normaliseEntries([
    piece(0, { kind: 'sse', id: 'sse.1', start: 0, time: 50 }),
    piece(1, { kind: 'sse', id: 'sse.1', start: 50, time: 950, frames: [message(100, '0'), message(600, '1')] }),
    piece(2, { kind: 'sse', id: 'sse.1', start: 1_000, time: 500, frames: [message(1_200, '2')], error: 'net::ERR_ABORTED', dropped: 1 }),
  ]);
  check("an event stream's messages are joined, and it ends as its last segment did", () => {
    assert.deepEqual(stream._eventSourceMessages.map((m) => m.eventId ?? m), ['0', '1', '2', { _dropped: true }]);
    assert.equal(stream._webSocketMessages, undefined);
    assert.equal(stream.time, 1_500);
    assert.equal(stream._error, 'net::ERR_ABORTED');
    assert.equal(stream._eventSourceMessagesDropped, 1);
    assert.equal(stream.response.content.mimeType, 'text/event-stream');
  });
}

// --- revalidated responses and types -------------------------------------------------
{
  const revalidated = frozen({
    startedDateTime: at(0),
    time: 5,
    request: { method: 'GET', url: 'https://cdn.example.com/site.css', headers: [{ name: 'If-None-Match', value: '"v1"' }] },
    response: { status: 304, statusText: 'Not Modified', headers: [{ name: 'ETag', value: '"v1"' }], content: { size: 20, mimeType: 'text/css', text: 'body { color: teal }' } },
  });
  const read = normaliseEntry(revalidated);
  check('a 304 with a stored body is read as a 200, and says it was revalidated', () => {
    assert.deepEqual([read.response.status, read.response.statusText, read._revalidated], [200, 'OK', true]);
    assert.equal(read.response.content.text, 'body { color: teal }');
  });
  check("its Content-Type, which Chrome does not report, is Chrome's mimeType, in UTF-8 as Chrome decoded it", () =>
    assert.deepEqual(read.response.headers, [{ name: 'ETag', value: '"v1"' }, { name: 'Content-Type', value: 'text/css; charset=utf-8' }]));
  check('and the entry it was read from is left as it was', () => assert.equal(revalidated.response.status, 304));

  const empty = { ...revalidated, response: { ...revalidated.response, content: { size: 0, mimeType: 'text/css' } } };
  const blank = { ...revalidated, response: { ...revalidated.response, content: { size: 0, mimeType: 'text/css', text: '' } } };
  check('a 304 without a body stays a 304', () => {
    assert.deepEqual(normaliseEntry(empty), empty);
    assert.deepEqual(normaliseEntry(blank), blank);
  });

  const untyped = (content, headers = []) => ({ startedDateTime: at(0), time: 1, request: { method: 'GET', url: 'https://cdn.example.com/x', headers: [] }, response: { status: 200, statusText: 'OK', headers, content } });
  check('an entry with a body and no Content-Type gets one from its mimeType', () => {
    assert.deepEqual(normaliseEntry(untyped({ size: 2, mimeType: 'application/json', text: '{}' })).response.headers, [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }]);
    assert.deepEqual(normaliseEntry(untyped({ size: 3, mimeType: 'image/png', text: 'AAA', encoding: 'base64' })).response.headers, [{ name: 'Content-Type', value: 'image/png' }]);
  });
  check('a Content-Type there, in any letter case, is kept as it is', () => {
    const typed = untyped({ size: 2, mimeType: 'application/json', text: '{}' }, [{ name: 'content-type', value: 'application/json; charset=iso-8859-1' }]);
    assert.deepEqual(normaliseEntry(typed), typed);
  });
  check('no type is made up for a body Chrome had no type for, nor for an entry without a body', () => {
    const unknown = untyped({ size: 2, mimeType: 'x-unknown', text: 'hi' });
    const bodiless = untyped({ size: 0, mimeType: 'application/json' });
    assert.deepEqual(normaliseEntry(unknown), unknown);
    assert.deepEqual(normaliseEntry(bodiless), bodiless);
  });
}

// --- a whole HAR, and input that is not what it should be ---------------------------
{
  const har = frozen({ log: { version: '1.2', creator: { name: 'netcapture', version: '1.1.0' }, pages: [{ id: 'page_a_1', title: 'Shop' }], entries: [piece(0, { start: 0, time: 5 }), piece(1, { start: 5, time: 5, frames: [] })], _events: [{ id: 'q.1' }] } });
  const read = normaliseHar(har);
  check('normaliseHar reads a HAR\'s entries, and leaves the rest of it as it was', () => {
    assert.equal(read.log.entries.length, 1);
    assert.deepEqual(read.log.pages, har.log.pages);
    assert.deepEqual(read.log._events, har.log._events);
    assert.equal(har.log.entries.length, 2);
  });
  check('a HAR without entries is given back as it is', () => {
    assert.deepEqual(normaliseHar({ log: {} }), { log: {} });
    assert.equal(normaliseHar(null), null);
  });

  const odd = [null, 7, 'x', { _segment: 'one', _requestId: 'a' }, { _segment: 1, _requestId: 5 }, { _segment: -1, _requestId: 'b' }, { _segment: 0, _requestId: 'c', _webSocketMessages: 'not a list', time: 'soon', startedDateTime: 'never' }, JSON.parse('{"_segment":1,"_requestId":"c","__proto__":{"polluted":true},"_webSocketMessages":[{"data":"a"}]}')];
  let out;
  check('entries that are not objects, or not segments as capture.js writes them, are read as they are, and nothing throws', () => {
    out = normaliseEntries(odd);
    assert.deepEqual(out.slice(0, 6), odd.slice(0, 6));
    assert.equal(out.length, 7);
    assert.deepEqual(out[6]._webSocketMessages, [{ data: 'a' }]);
    assert.equal({}.polluted, undefined);
  });
  // A segment far longer than capture.js writes, as in a HAR another tool
  // wrote: more frames than a call takes arguments.
  const many = Array.from({ length: 200_000 }, (_, i) => wsFrame('receive', i, String(i)));
  check('a segment of 200,000 frames is joined whole, and nothing throws', () => {
    const long = joinChannel([piece(0, { start: 0, time: 5 }), piece(1, { start: 5, time: 200_000, frames: many }), piece(2, { start: 200_005, time: 5, frames: [wsFrame('receive', 200_001, 'last')] })]);
    assert.equal(long._webSocketMessages.length, 200_001);
    assert.equal(long._webSocketMessages[199_999].data, '199999');
    assert.equal(long._webSocketMessages.at(-1).data, 'last');
  });
  check('joinChannel joins the entries of one channel it is given', () => {
    const one = joinChannel([piece(1, { start: 5, time: 5, frames: [wsFrame('receive', 6, 'b')] }), piece(0, { start: 0, time: 5 })]);
    assert.deepEqual([one._segments, one._webSocketMessages.map((m) => m.data)], [2, ['b']]);
  });
}

console.log('normalise');
console.log(results.join('\n'));
