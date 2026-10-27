// The HTML tag tokenizer (cli/inventory/html.mjs) on documents a page can
// write: a title, <meta> tags and hidden fields, quoted and unquoted
// attributes, character references, comments and script text that hold
// tags, unclosed quotes and tags, __proto__ as an attribute's name, input
// shaped to make a backtracking matcher slow, and the cap on tags.
//
//   node cli/tests/inventory/html.test.mjs

import assert from 'node:assert/strict';

import { LIMITS, decodeEntities, htmlFacts, scanTags } from '../../inventory/html.mjs';

const results = [];
const check = (name, fn) => {
  try {
    const out = fn();
    if (typeof out?.then === 'function') throw new Error('check bodies must be synchronous');
    results.push(`  ok   ${name}`);
  } catch (err) {
    results.push(`  FAIL ${name}\n       ${err.message}`);
    process.exitCode = 1;
  }
};

check('a document\'s title, meta tags and hidden fields', () => {
  const facts = htmlFacts(`<!doctype html><html><head><title>
      Order 1001 &ndash; Shop &amp; more</title>
    <META NAME="csrf-token" CONTENT="abc&#x2d;123"><meta property=og:title content='Shop'><meta charset="utf-8"></head>
    <body><form><input type=hidden name=_csrf value="t&quot;1"><input type="text" name="q" value="x"><INPUT TYPE="HIDDEN" NAME="step" VALUE="2"></form></body></html>`);
  assert.equal(facts.title, 'Order 1001 \u2013 Shop & more');
  assert.deepEqual(facts.metas, [{ name: 'csrf-token', content: 'abc-123' }, { name: 'og:title', content: 'Shop' }]);
  assert.deepEqual(facts.inputs, [{ name: '_csrf', value: 't"1' }, { name: 'step', value: '2' }]);
});

check('tags inside comments, scripts, styles and textareas are text', () => {
  const facts = htmlFacts(`<!-- <meta name="a" content="1"> --><script>document.write('<meta name="b" content="2">')</script>
    <style>/* <input type=hidden name=c value=3> */</style><textarea><meta name="d" content="4"></textarea><meta name="e" content="5">`);
  assert.deepEqual(facts.metas, [{ name: 'e', content: '5' }]);
  assert.deepEqual(facts.inputs, []);
});

check('what a hostile page writes is read as data, and ends where the text does', () => {
  assert.deepEqual(htmlFacts('<meta name="x" content="never closed').metas, [{ name: 'x', content: 'never closed' }]);
  assert.deepEqual(htmlFacts('<meta name=x content=1').metas, [{ name: 'x', content: '1' }]);
  assert.deepEqual(htmlFacts('<<<>>><<meta name=y content=2>').metas, [{ name: 'y', content: '2' }]);
  const names = [];
  scanTags('<input __proto__="1" constructor="2" name="n">', (name, attrs) => names.push([name, Object.keys(attrs), attrs.__proto__]));
  assert.deepEqual(names, [['input', ['__proto__', 'constructor', 'name'], '1']]);
  assert.equal({}.constructor, Object, 'nothing is polluted');
  assert.equal(htmlFacts('<title>a').title, 'a');
  assert.deepEqual(htmlFacts(''), { title: null, metas: [], inputs: [] });
});

check('input shaped for a backtracking matcher is read in one pass', () => {
  // Many attributes that never close, and tags that never end: each
  // character is looked at a bounded number of times.
  const hostile = `<a ${'b="'.repeat(20_000)}` + `<${'a '.repeat(50_000)}` + '<meta name="z" content="9">';
  let tags = 0;
  scanTags(hostile, () => (tags += 1));
  assert.ok(tags >= 1 && tags <= 3, `${tags} tags`);
});

check('at most LIMITS.tags tags are read', () => {
  const many = '<p>'.repeat(LIMITS.tags + 10) + '<meta name="late" content="1">';
  let tags = 0;
  assert.equal(scanTags(many, () => (tags += 1)), LIMITS.tags);
  assert.equal(tags, LIMITS.tags);
  assert.deepEqual(htmlFacts(many).metas, []);
});

check('character references: named, decimal and hex, and what is not one', () => {
  assert.equal(decodeEntities('a&amp;b&lt;&gt;&quot;&apos;&#65;&#x42;&nope;&#xZZ;&'), 'a&b<>"\'AB&nope;&#xZZ;&');
});

console.log('html');
console.log(results.join('\n'));
