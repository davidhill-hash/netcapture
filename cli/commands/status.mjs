// `netcapture status`, which says where the server is and what it offers,
// and `netcapture verify`, which runs the conformance suite (cli/verify.mjs)
// against it.

import { fail, fetchIdle } from '../lib/client.mjs';
import { fmtBytes } from '../lib/format.mjs';
// Where the reports keep what they read.
import { cacheLine } from './reports.mjs';

export async function status({ client }) {
  console.log(`server    ${client.base}`);
  // What it offers, which decides what it keeps: page activity needs the
  // events feature.
  const caps = await client.capabilities();
  if (caps) {
    const about = [caps.server, Number(caps.protocol) ? `protocol ${caps.protocol}` : null, caps.storage].filter((v) => typeof v === 'string' && v);
    if (about.length) console.log(`about     ${about.join(' · ')}`);
    const features = Array.isArray(caps.features) ? caps.features.filter((f) => typeof f === 'string') : [];
    console.log(`features  ${features.length ? features.join(', ') : 'none'}${features.includes('events') ? '' : ' (page activity is not stored)'}`);
    if (Array.isArray(caps.views)) console.log(`views     ${caps.views.join(', ')}`);
    if (Number(caps.maxChunkBytes) > 0) console.log(`limits    request ${fmtBytes(Number(caps.maxChunkBytes))}`);
  } else {
    console.log('features  unknown (the server did not say what it offers)');
  }
  console.log(await cacheLine(client));
  console.log(`secret    ${client.secret ? 'set' : 'MISSING'}`);
  if (!client.secret) return;
  const res = await fetchIdle(`${client.base}/api/captures?limit=1`, { headers: client.auth }, { what: '/api/captures?limit=1' });
  console.log(`reach     ${res.status} ${res.statusText}`);
}

/** Run the conformance suite against `url`, or the configured server. */
export async function verify({ client, argv }, url) {
  const { assumeArg, conformanceLine, parseAssume, verify: run } = await import('../verify.mjs');
  const target = (url || client.base).replace(/\/+$/, '');
  let assume;
  try {
    // An optional section to run even though the server does not advertise
    // it, for a server whose feature is still being built. A flag without a
    // value is refused, as verify.mjs refuses it, rather than taken for none.
    assume = parseAssume(assumeArg(argv));
  } catch (err) {
    fail(err.message);
  }
  console.log(`verifying ${target}`);
  const { checks, failures, exercised } = await run({ base: target, secret: client.secret, assume });
  if (failures.length) {
    console.log(`\n${failures.length} of ${checks} checks failed:`);
    for (const name of failures) console.log(`  · ${name}`);
    console.log('\nSee docs/protocol.md for the requirement behind each check.');
    process.exit(1);
  }
  console.log(`\nAll ${checks} checks passed. ${conformanceLine(target, exercised)}.`);
}
