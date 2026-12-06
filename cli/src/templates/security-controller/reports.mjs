// Report sections: a job on a host adds its own named part to the pooled mail.
//
// `POST /report/<name>` with that report's own key (REPORT_KEYS maps the name to
// a secret binding, e.g. {"dependencies":"DEPENDENCIES_REPORT_KEY"}). The key
// writes this one report and reads nothing, so the job that holds it cannot
// touch a host's health or another report.
//
// A post carries two kinds of lines:
//   needs: items someone has to act on. They are the report's whole open list:
//          each post replaces the last, and an empty list clears it. They go
//          under "Needs you" with the report's title in front.
//   info:  plain lines about what happened. They never cause a mail. They wait
//          here and ride along with the next mail under the report's title,
//          at the latest in the weekly review, then they are dropped.
//
// Lines are text the job wrote. No application records, logs or secrets.
export const REPORT_LIMIT = 64*1024;
const NAME = /^[a-z0-9-]{1,40}$/;
const BINDING = /^[A-Z][A-Z0-9_]{0,63}$/;
const MAX_NEEDS = 100, MAX_INFO = 50, MAX_PENDING = 200, INFO_KEPT = 14*86400000;
const LIMITS = {title: 60, what: 2000, detail: 2000, command: 500, deadline: 120, flag: 80, info: 400};
const iso = ms => new Date(ms).toISOString();
const oneLine = (value, limit) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, limit) : '';

/** report name -> name of its key binding. {} when REPORT_KEYS is unset; throws when it is malformed. */
export function reportsOf(env) {
  if (env.REPORT_KEYS === undefined || env.REPORT_KEYS === '') return {};
  let keys = null;
  try { keys = JSON.parse(env.REPORT_KEYS); } catch {}
  const valid = keys && typeof keys === 'object' && !Array.isArray(keys) &&
    Object.entries(keys).every(([name, binding]) => NAME.test(name) && typeof binding === 'string' && BINDING.test(binding));
  if (!valid) throw new Error('REPORT_KEYS is not valid');
  return keys;
}

function cleanItem(item) {
  const what = oneLine(item?.what, LIMITS.what);
  if (!what) throw new Error('invalid item');
  const out = {what};
  for (const field of ['detail','command','deadline']) {
    const value = oneLine(item[field], LIMITS[field]);
    if (value) out[field] = value;
  }
  if (Array.isArray(item.flags)) {
    const flags = item.flags.map(flag => oneLine(flag, LIMITS.flag)).filter(Boolean).slice(0, 5);
    if (flags.length) out.flags = flags;
  }
  return out;
}

/** A report post -> {title, generatedAt, needs, info}. Throws on anything that is not the expected shape. */
export function sanitizeReport(body, now=Date.now()) {
  if (!body || typeof body !== 'object' || body.schema !== 1) throw new Error('invalid report');
  const title = oneLine(body.title, LIMITS.title);
  if (!title) throw new Error('invalid title');
  const generated = Date.parse(body.generatedAt);
  if (!Number.isFinite(generated) || generated > now+300000) throw new Error('invalid time');
  const list = (value, max) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > max) throw new Error('invalid list');
    return value;
  };
  const needs = list(body.needs, MAX_NEEDS).map(cleanItem);
  const info = list(body.info, MAX_INFO).map(line => oneLine(line, LIMITS.info)).filter(Boolean);
  return {title, generatedAt: iso(generated), needs, info};
}

/** Store a post: needs replace the last list, info lines join the ones still waiting for a mail. */
export function mergeReport(previous, post, now=Date.now()) {
  let pending = (previous?.pending || []).filter(batch => now-Date.parse(batch.at) < INFO_KEPT);
  if (post.info.length) pending.push({at: iso(now), lines: post.info});
  let count = pending.reduce((sum, batch) => sum + batch.lines.length, 0);
  while (count > MAX_PENDING) count -= pending.shift().lines.length;
  return {title: post.title, receivedAt: iso(now), generatedAt: post.generatedAt, needs: post.needs, pending};
}

/** Every stored report whose name REPORT_KEYS still lists. A removed report disappears from the mail. */
export async function readReports(env) {
  let names = [];
  try { names = Object.keys(reportsOf(env)); } catch {}
  const out = {};
  for (const name of names) {
    const value = await env.STATE.get(`reports/${name}.json`);
    if (value) out[name] = await value.json();
  }
  return out;
}

/** Drop the info lines a mail just carried. Lines posted after `readAt` stay for the next mail. */
export async function clearMailed(env, reports, readAt) {
  for (const name of Object.keys(reports)) {
    const value = await env.STATE.get(`reports/${name}.json`);
    if (!value) continue;
    const current = await value.json();
    const pending = (current.pending || []).filter(batch => Date.parse(batch.at) > readAt);
    if (pending.length !== (current.pending || []).length)
      await env.STATE.put(`reports/${name}.json`, JSON.stringify({...current, pending}));
  }
}

/** `POST /report/<name>`; null when the path is not a report path. */
export async function handleReport(request, env, bearer, authorized, readBody) {
  const name = new URL(request.url).pathname.match(/^\/report\/([a-z0-9-]+)$/)?.[1];
  if (request.method !== 'POST' || !name) return null;
  let keys;
  try { keys = reportsOf(env); } catch { return new Response('Not configured', {status: 503}); }
  if (!Object.hasOwn(keys, name) || !await authorized(bearer, env[keys[name]])) return new Response('Forbidden', {status: 403});
  try {
    const post = sanitizeReport(await readBody(request, REPORT_LIMIT));
    const previous = await env.STATE.get(`reports/${name}.json`);
    const stored = mergeReport(previous ? await previous.json() : null, post);
    await env.STATE.put(`reports/${name}.json`, JSON.stringify(stored));
    return Response.json({accepted: true, needs: stored.needs.length, info: post.info.length});
  } catch { return new Response('Invalid report', {status: 400}); }
}
