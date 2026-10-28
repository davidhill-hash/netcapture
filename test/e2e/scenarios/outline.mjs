// Outlines in real Chrome (extension/page/outline.js): what the outline of a
// page holds, checked node by node in the agent's own world, on the fixture
// site's /outline/cases, a checkout page with every kind of field and
// structure an outline keeps or leaves out.
//
//   node test/e2e/scenarios/outline.mjs
//
// The agent's files are put into the page by the extension, as the page
// agent is, without a capture: outline() is called there with the masking
// the agent passes it, and with budgets cut down to see each reached. What
// an outline holds is checked on outlines whose time budget never runs out,
// as a slow machine can take the whole page past its 30 ms and cut it short;
// the time budget itself is checked with a clock that jumps, and what the
// page costs on Chrome's own clock is a note (outline-cost.mjs measures it).
// The Standard walkthrough (standard-outlines.mjs) records outlines through
// the agent and the worker.

import * as h from '../lib/index.mjs';

const FILES = ['mask.js', 'page/describe.js', 'page/outline.js'];

await h.scenario('outline', async (t) => {
  const site = await h.startFixtureSite();
  const { browser, ext } = await h.launchChrome();
  const token = h.token('ol');
  const page = await h.openPage(browser, site.url(`/outline/cases?token=${token}`));
  await page.waitForFunction(() => document.body?.dataset.ready === 'yes', { polling: 50, timeout: 15_000 });
  const tabId = await ext.tabIdOf(page);
  await ext.evaluate((id, files) => chrome.scripting.executeScript({ target: { tabId: id, allFrames: true }, files }), tabId, FILES);

  /**
   * outline() in the agent's world of each frame asked for: with Settings'
   * .account never described and Mask credentials on, unless `options` say
   * otherwise; `limits` replaces some of LIMITS, and the clock the time
   * budget reads stands still, unless `jump` makes it advance that many
   * milliseconds a reading or `real` makes it Chrome's own.
   */
  const outlineIn = (options = {}, { allFrames = false } = {}) =>
    ext.evaluate(
      async (id, opts, all) => {
        const results = await chrome.scripting.executeScript({
          target: { tabId: id, allFrames: all },
          args: [opts],
          func: ({ mask = true, ignore = ['.account'], limits = null, jump = null, real = false } = {}) => {
            const O = globalThis.netcaptureOutline;
            const D = globalThis.netcaptureDescribe;
            let now = 0;
            try {
              return O.outline({
                ignore: D.ignoreSelectors(ignore),
                maskUrl: mask ? globalThis.netcaptureMask.maskUrl : null,
                mask,
                limits: limits ? { ...O.LIMITS, ...limits } : O.LIMITS,
                ...(jump ? { clock: () => (now += jump) } : real ? {} : { clock: () => 0 }),
              });
            } catch (err) {
              return { error: String(err?.stack ?? err) };
            }
          },
        });
        return all ? results.map((r) => ({ frameId: r.frameId, ...r.result })) : results[0].result;
      },
      tabId,
      options,
      allFrames,
    );

  t.section('structure');
  const out = await outlineIn();
  if (out.error) throw new Error(out.error);
  const nodes = out.nodes;
  const json = JSON.stringify(out);
  const same = (a, b) => h.canonical(a) === h.canonical(b);
  const find = (match) => nodes.find((n) => Object.entries(match).every(([k, v]) => same(n[k], v)));
  const all = (match) => nodes.filter((n) => Object.entries(match).every(([k, v]) => same(n[k], v)));
  const after = (node) => nodes.slice(nodes.indexOf(node) + 1);
  /** The nodes under `node`, until the depth is back to its own. */
  const under = (node) => {
    const rest = after(node);
    const end = rest.findIndex((n) => n.d <= node.d);
    return end === -1 ? rest : rest.slice(0, end);
  };
  t.note(`${nodes.length} nodes of ${out.total} elements, ${out.walked} walked`);

  const main = find({ role: 'main' });
  const nav = find({ role: 'navigation', name: 'Primary' });
  t.check(
    'landmarks, named, with what is in them deeper: a banner holding the named navigation, main, the footer',
    find({ d: 0, role: 'banner' }) && nav?.d === 1 && main?.d === 0 && find({ d: 0, role: 'contentinfo' }) && under(nav).some((n) => n.role === 'link' && n.name === 'Home'),
    JSON.stringify(nodes.filter((n) => n.d === 0)),
  );
  t.check(
    "headings with their level, one of a shadow root's included",
    find({ role: 'heading', name: 'Checkout', level: 1 }) && find({ role: 'heading', name: 'Card', level: 2 }),
    JSON.stringify(all({ role: 'heading' })),
  );
  t.check(
    "text is kept in main, once for an element and what is in it, and not in the footer",
    find({ text: 'Review your order before you pay.' }) && !json.includes('Footer text outside main') && all({ text: 'Review your order before you pay.' }).length === 1,
    JSON.stringify(nodes.filter((n) => n.text)),
  );
  t.check(
    "what CSS hides inside text, a row's name and a button's is left out of them: display none, and visibility hidden but what it shows again",
    find({ text: 'Visible words Seen' }) && find({ role: 'row', name: 'Card ending 5556' }) && find({ role: 'button', name: 'Pay' }) &&
      !['Hidden words', 'Invisible words', '4000056655665556', 'behind-the-label'].some((said) => json.includes(said)),
    JSON.stringify(nodes.filter((n) => /Visible|Card ending|Pay|Hidden|Invisible|4000|behind/.test(`${n.name} ${n.text}`))),
  );
  t.check(
    'an element never described is a node that says so, with nothing of what it says',
    find({ ignored: true }) && !json.includes('4412') && !json.includes('belongs to Jane'),
    JSON.stringify(all({ ignored: true })),
  );
  t.check(
    'a live region with its text; an empty one is left out',
    find({ role: 'status', name: 'Shipping options updated' }) && all({ role: 'status' }).length === 1,
    JSON.stringify(all({ role: 'status' })),
  );

  t.section('forms');
  const form = find({ role: 'form', name: 'Shipping' });
  t.check(
    'a named form with its method and action, its path and query masked as URLs are, its fields under it',
    form?.method === 'POST' && form.action === `/api/cart/shipping?token=${token}` && under(form).length > 10,
    JSON.stringify(form),
  );
  const field = (name) => find({ name });
  t.check(
    'a field by its label, with its name attribute, value and states; an invalid one with its message',
    same(field('Full name'), { d: form.d + 1, role: 'textbox', name: 'Full name', field: 'fullName', value: 'Jane Doe', state: ['required'], rect: field('Full name')?.rect }) &&
      field('Postcode')?.state?.includes('invalid') && field('Postcode').message === 'Enter a postcode',
    JSON.stringify([field('Full name'), field('Postcode')]),
  );
  t.check(
    'with Mask credentials on, a password, a PIN by its name, a card number by its value and split boxes of one digit are masked, with no length',
    same([field('Password')?.value, field('Password')?.type, field('PIN')?.value, field('Note')?.value], [{ masked: 'password' }, 'password', { masked: 'pin' }, { masked: 'card' }]) &&
      [1, 2, 3, 4, 5, 6].every((i) => same(field(`Digit ${i}`)?.value, { masked: 'one-time-code' })) &&
      !json.includes('Tr0ub4dor') && !json.includes('4321') && !json.includes('4111'),
    JSON.stringify(['Password', 'PIN', 'Note', 'Digit 1'].map(field)),
  );
  const delivery = find({ role: 'group', name: 'Delivery' });
  t.check(
    'a select by what is chosen, a checkbox and radios by their state, in a fieldset named by its legend',
    field('Country')?.role === 'combobox' && field('Country').value === 'Norway' &&
      same(field('Gift wrap')?.state, ['checked']) && !('value' in field('Gift wrap')) &&
      under(delivery).map((n) => [n.name, n.state ?? null]).join() === [['Standard', ['checked']], ['Express', null]].join(),
    JSON.stringify([field('Country'), field('Gift wrap'), delivery, ...under(delivery ?? {})]),
  );
  t.check('a long value is clipped to 200 characters', field('Instructions')?.value?.length === 200, JSON.stringify(field('Instructions')));
  t.check(
    'what is hidden is left out: a hidden input, visibility hidden, display none, aria-hidden, inert, a closed details',
    ['hidden-token', 'csrf', 'Ghost', 'Not displayed', 'Aria hidden', 'Inert button', 'Inside details'].every((s) => !json.includes(s)) &&
      find({ role: 'button', name: 'Shown in hidden' }) && find({ role: 'button', name: 'More options' }),
    ['hidden-token', 'csrf', 'Ghost', 'Not displayed', 'Aria hidden', 'Inert button', 'Inside details'].filter((s) => json.includes(s)).join(', ') || 'none shown',
  );
  t.check(
    'a button with its type, and a link to # and an element with onclick as implicit buttons',
    find({ role: 'button', name: 'Continue', type: 'submit' }) && find({ role: 'button', name: 'Undo', implicit: true }) && find({ role: 'button', name: 'Clear all', implicit: true }),
    JSON.stringify(nodes.filter((n) => n.implicit || n.name === 'Continue')),
  );
  const notes = find({ role: 'region', name: 'Notes' });
  t.check(
    'an element with onclick around headings, text and controls is no button: what it holds is kept as it is',
    notes && !nodes.some((n) => n.implicit && /Notes/.test(n.name ?? '')) && under(notes).some((n) => n.text === 'Text inside a clickable wrapper') &&
      under(notes).some((n) => n.role === 'heading' && n.name === 'Notes') && under(notes).some((n) => n.role === 'button' && n.name === 'Inner'),
    JSON.stringify(nodes.filter((n) => n.implicit || /Notes|wrapper|Inner/.test(`${n.name} ${n.text}`))),
  );
  t.check(
    "a link with its path, a one-time code in its query masked",
    find({ role: 'link', name: 'Admin' })?.href === '/admin?otp=%5Bmasked%3Aone-time-code%5D' && find({ role: 'link', name: 'Home' })?.href === `/outline/cases?token=${token}&page=home`,
    JSON.stringify(all({ role: 'link' })),
  );
  t.check(
    'only what a person acts on has a box',
    nodes.filter((n) => n.rect).every((n) => n.implicit || ['link', 'button', 'textbox', 'combobox', 'checkbox', 'radio', 'option', 'iframe'].includes(n.role)) &&
      !main.rect && !form.rect,
    JSON.stringify(nodes.filter((n) => n.rect).map((n) => n.role)),
  );

  t.section('tables and lists');
  const table = find({ role: 'table', name: 'Orders' });
  const rows = under(table ?? {});
  t.check(
    'a table: its header row and its first 20 rows, by their text, and how many more',
    rows.length === 22 && rows[0].name === 'Order Total' && rows[1].name === 'Order 1 $1.00' && rows[20].name === 'Order 20 $20.00' && same(rows[21], { d: table.d + 1, role: 'row', more: 10 }),
    JSON.stringify(rows.map((r) => r.name ?? r.more)),
  );
  const invoices = find({ role: 'table', name: 'Invoices' });
  const invoiceRows = under(invoices ?? {});
  t.check(
    'one whose rows begin with a row header, and whose header row is in no thead, the same: its header row and first 20 rows',
    invoiceRows.length === 22 && invoiceRows[0].name === 'Invoice Total' && invoiceRows[1].name === 'Invoice 1 $1.00' && invoiceRows[20].name === 'Invoice 20 $20.00' && same(invoiceRows[21], { d: invoices.d + 1, role: 'row', more: 10 }),
    JSON.stringify(invoiceRows.map((r) => r.name ?? r.more)),
  );
  const list = find({ role: 'list', name: 'Items' });
  const items = under(list ?? {});
  t.check(
    'a list: its first 50 items, with their text where text is kept, and how many more',
    items.length === 51 && items[0].text === 'Item 1' && items[49].text === 'Item 50' && same(items[50], { d: list.d + 1, role: 'listitem', more: 10 }),
    JSON.stringify(items.slice(-3)),
  );
  const dialog = find({ role: 'dialog', name: 'Coupon' });
  t.check(
    'a dialog, named, with its text and its button',
    dialog && under(dialog).some((n) => n.text === 'Enter a coupon code') && under(dialog).some((n) => n.role === 'button' && n.name === 'Apply'),
    JSON.stringify([dialog, ...under(dialog ?? {})]),
  );

  t.section('shadow DOM and custom elements');
  t.check(
    "an open shadow root's controls, what a slot shows, and a closed root's field with its label",
    find({ role: 'button', name: 'Open card' }) && find({ role: 'button', name: 'Slotted buy' }) && field('Secret note')?.value === 'hello' && field('Secret note').field === 'secret',
    JSON.stringify(['Open card', 'Slotted buy', 'Secret note'].map(field)),
  );
  t.check('a form-associated custom element as a textbox', field('Rating')?.role === 'textbox', JSON.stringify(field('Rating')));
  const fruits = find({ role: 'listbox', name: 'Fruits' });
  const words = nodes[nodes.indexOf(field('Memorable word')) + 1];
  t.check(
    'a custom combobox by its text, and its listbox with its options by name and state',
    field('Fruit')?.value === 'Banana' && same(under(fruits ?? {}).map((n) => [n.role, n.name, n.state ?? null]), [['option', 'Banana', ['selected']], ['option', 'Cherry', null]]),
    JSON.stringify([field('Fruit'), fruits, ...under(fruits ?? {})]),
  );
  t.check(
    'a combobox whose choices are credentials has its value masked, and its options named by their role only',
    same(field('Memorable word')?.value, { masked: 'credential' }) &&
      words?.role === 'listbox' && under(words).length === 2 && under(words).every((n) => n.role === 'option' && !('name' in n)) &&
      !json.includes('Pebble') && !json.includes('Harbour'),
    JSON.stringify([field('Memorable word'), words, ...under(words ?? {})]),
  );
  t.check('an editable region as a textbox, its text the value', field('Message')?.role === 'textbox' && field('Message').value === 'Hello there', JSON.stringify(field('Message')));
  t.check(
    "a frame by its title and URL",
    find({ role: 'iframe', name: 'Preview' })?.frame === site.url('/blank?frame=1'),
    JSON.stringify(all({ role: 'iframe' })),
  );
  t.check('the title and the viewport', out.title === `Checkout ${token}` && out.viewport.w > 0 && out.viewport.h > 0 && out.viewport.dpr > 0, JSON.stringify({ title: out.title, viewport: out.viewport }));

  t.section('the same page, the same outline');
  const again = await outlineIn();
  t.check('an outline taken again of a page that did not change is the same', same(again.nodes, nodes), `${again.nodes.length} nodes`);
  await page.click('#email');
  await page.keyboard.type('x');
  await page.keyboard.press('Tab');
  const typed = await outlineIn();
  const email = typed.nodes.find((n) => n.name === 'Email');
  t.check(
    'a field a person left invalid is invalid, with the browser\'s message, and the outline differs',
    email?.state?.includes('invalid') && typeof email.message === 'string' && email.message.length > 5 && email.value === 'x' && !same(typed.nodes, nodes),
    JSON.stringify(email),
  );
  const clear = await outlineIn({ mask: false });
  const clearField = (name) => clear.nodes.find((n) => n.name === name);
  t.check(
    'with Mask credentials off, values are as they are',
    clearField('Password')?.value === 'Tr0ub4dor&3' && clearField('Note')?.value === '4111 1111 1111 1111' && clearField('Digit 3')?.value === '3' && clearField('Memorable word')?.value === 'Pebble',
    JSON.stringify(['Password', 'Note', 'Digit 3', 'Memorable word'].map(clearField)),
  );
  const frames = await outlineIn({}, { allFrames: true });
  const inFrame = frames.find((f) => f.frameId !== 0);
  t.check("a frame's own document has an outline of its own", inFrame?.url === site.url('/blank?frame=1') && Array.isArray(inFrame.nodes), JSON.stringify(frames.map((f) => [f.frameId, f.url, f.nodes?.length])));

  t.section('budgets');
  const walked = await outlineIn({ limits: { elements: 40 } });
  const kept = await outlineIn({ limits: { nodes: 10 } });
  const sized = await outlineIn({ limits: { bytes: 600 } });
  const timed = await outlineIn({ jump: 40 });
  t.check(
    'a walk stops where a budget is reached, and says which: elements, nodes, bytes, time',
    walked.truncated === 'elements' && walked.walked === 41 &&
      kept.truncated === 'nodes' && kept.nodes.length === 10 &&
      sized.truncated === 'bytes' && JSON.stringify(sized.nodes).length <= 600 &&
      timed.truncated === 'time' && timed.nodes.length < nodes.length,
    JSON.stringify([walked, kept, sized, timed].map((o) => [o.truncated, o.walked, o.nodes?.length])),
  );
  t.check('an outline that reached none says nothing of it', !('truncated' in out), String(out.truncated));
  const timedReal = await outlineIn({ real: true });
  t.note(`the whole page, on Chrome's own clock: ${timedReal.ms} ms${timedReal.truncated ? `, cut at ${timedReal.truncated}` : ''}`);
});
