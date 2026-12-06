// Heartbeats carry fixed health metadata only. Pooled hosts also post their digest
// items (digest-pool.mjs): finding text, no app logs, records or secrets.
import {renderMail,summaryLine} from './mail-core.mjs';
import {storageWatch} from './storage-watch.mjs';
import {DIGEST_LIMIT,poolSweep,sanitizeDigest,openItems,resolveItems} from './digest-pool.mjs';
import {handleReport} from './reports.mjs';
// The monitored hosts come from the Worker's PING_KEYS variable: a JSON object
// from host name to the name of that host's ping-secret binding, for example
// {"web-1":"WEB_1_PING_KEY","ops-1":"OPS_1_PING_KEY"}. Without it every ping
// answers 503 and every sweep fails, so a missing setting cannot look healthy.
//
// A host that runs only some checks (a hardened box with no containers and no
// backups runs only the file check) is an object instead:
// {"box-1":{"key":"BOX_1_PING_KEY","checks":["files"]}}. The Worker, not the
// host, decides which checks a host owes: a full host that posts fewer is
// refused, so a host cannot lower its own coverage.
export const CHECKS = {process: 15*60, full: 28*3600, advisory: 8*3600,
  images: 36*3600, files: 28*3600, backups: 36*3600, restore: 9*86400};
function hostEntries(env) {
  let keys = null;
  try { keys = JSON.parse(env.PING_KEYS ?? ''); } catch {}
  const binding = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value);
  const entry = value => binding(value) ? {key: value, checks: Object.keys(CHECKS)}
    : value && typeof value === 'object' && !Array.isArray(value) && binding(value.key) &&
      Object.keys(value).every(field => field === 'key' || field === 'checks') &&
      Array.isArray(value.checks) && value.checks.length > 0 && new Set(value.checks).size === value.checks.length &&
      value.checks.every(name => Object.hasOwn(CHECKS, name))
      ? {key: value.key, checks: Object.keys(CHECKS).filter(name => value.checks.includes(name))} : null;
  const valid = keys && typeof keys === 'object' && !Array.isArray(keys) && Object.keys(keys).length > 0 &&
    Object.entries(keys).every(([host, value]) => /^[a-z0-9-]{1,63}$/.test(host) && entry(value));
  if (!valid) throw new Error('PING_KEYS is not configured');
  return Object.fromEntries(Object.entries(keys).map(([host, value]) => [host, entry(value)]));
}
/** host -> name of its ping-secret binding. */
export function hostsOf(env) {
  return Object.fromEntries(Object.entries(hostEntries(env)).map(([host, entry]) => [host, entry.key]));
}
/** host -> the checks it owes, in CHECKS order. */
export function checksOf(env) {
  return Object.fromEntries(Object.entries(hostEntries(env)).map(([host, entry]) => [host, entry.checks]));
}
// Coverage that is only incomplete waits for this UTC hour; a dark check does
// not wait. Set DIGEST_UTC_HOUR on the Worker to move it near the hosts' own
// digests.
export const DIGEST_UTC_HOUR = 22;
export function digestHour(env) {
  const hour = Number(env.DIGEST_UTC_HOUR ?? DIGEST_UTC_HOUR);
  return Number.isInteger(hour) && hour >= 0 && hour < 24 ? hour : DIGEST_UTC_HOUR;
}
const iso = ms => new Date(ms).toISOString();
export function sanitize(body, now=Date.now(), names=Object.keys(CHECKS)) {
  if (!body || typeof body !== 'object' || !body.checks || body.schema !== 1) throw new Error('invalid heartbeat');
  const checks = {};
  for (const name of names) {
    const row = body.checks[name];
    if (!row || typeof row.ok !== 'boolean' || typeof row.complete !== 'boolean') throw new Error('invalid check');
    const time = Date.parse(row.checkedAt);
    if (Number.isFinite(time) && time > now+300000) throw new Error('future check');
    checks[name] = {checkedAt: Number.isFinite(time) ? iso(time) : null,
      ok: row.ok, complete: row.complete,
      findings: Number.isSafeInteger(row.findings) && row.findings >= 0 ? Math.min(row.findings, 100000) : 0};
    if (name === 'images' && row.phase !== undefined) {
      if (!['complete','refreshing','initializing','failed'].includes(row.phase)) throw new Error('invalid image phase');
      const safe = checks[name];safe.phase = row.phase;
      for (const field of ['progressAt','startedAt']) {
        const value = Date.parse(row[field]);
        if (Number.isFinite(value) && value > now+300000) throw new Error('future progress');
        safe[field] = Number.isFinite(value) ? iso(value) : null;
      }
    }
  }
  return {receivedAt: iso(now), checks};
}
function freshProgress(check, now) {
  const started = Date.parse(check.startedAt), last = Date.parse(check.progressAt);
  return Number.isFinite(started) && Number.isFinite(last) &&
    now-started <= 2*3600000 && now-last <= 20*60000 && started <= now+300000 && last <= now+300000;
}
export function pendingFor(host, heartbeat, now=Date.now()) {
  const c = heartbeat?.checks?.images;
  return c?.phase === 'initializing' && freshProgress(c,now) ? [`${host}: initial image inventory in progress`] : [];
}
export function issuesFor(host, heartbeat, now=Date.now(), names=Object.keys(CHECKS)) {
  if (!heartbeat || now-Date.parse(heartbeat.receivedAt) > 20*60000) return [`${host}: publisher missing for more than 20 minutes`];
  const issues = [];
  for (const name of names) {
    const maximum = CHECKS[name], c = heartbeat.checks[name];
    if (name === 'images' && c?.phase === 'initializing' && freshProgress(c,now)) continue;
    if (name === 'images' && (c?.phase === 'failed' || (['initializing','refreshing'].includes(c?.phase) && !freshProgress(c,now)))) issues.push(`${host}: images scan failed or stalled`);
    else if (!c || !c.checkedAt || now-Date.parse(c.checkedAt) > maximum*1000) issues.push(`${host}: ${name} check missing or overdue`);
    else if (!c.complete) issues.push(`${host}: ${name} check incomplete`);
    else if (!c.ok && !c.findings) issues.push(name === 'files'
      ? `${host}: file integrity reported changes or failed; inspect its local status`
      : `${host}: ${name} check unsuccessful; inspect its local status`);
    else if (name === 'advisory' && !c.ok) issues.push(`${host}: alert mail or the daily digest failed; inspect its local status`);
    else if (!c.ok) issues.push(`${host}: ${name} needs attention (${c.findings} finding(s))`);
  }
  return issues;
}
/** dark: a check stopped reporting. alert: mail now, the host digest repeats it. digest: can wait a day. */
export function issueKind(issue) {
  if (/ incomplete$|file integrity reported changes|: files needs attention/.test(issue)) return 'digest';
  if (/publisher missing|missing or overdue|failed or stalled|unsuccessful|daily digest failed/.test(issue)) return 'dark';
  return 'alert';
}
const MONITOR_FOOTER='The monitor runs outside the VPSs and receives only timestamps and counts. No application records or logs are included.';
function issueCommand(issue) {
  const host=issue.split(':')[0];
  if(/publisher missing/.test(issue))return `tailscale ssh ${host} systemctl status hatchkit-health-publisher.timer`;
  if(/backups|restore/.test(issue))return `hatchkit backup status --host ${host} --json`;
  if(/file integrity|: files /.test(issue))return `tailscale ssh ${host} sudo cat /var/lib/hatchkit-backups/file-integrity-status.json`;
  if(/process|full/.test(issue))return `hatchkit host integrity --host ${host} --json`;
  if(/advisory|images|digest/.test(issue))return `hatchkit host updates --host ${host} --json`;
  return 'hatchkit doctor --json';
}
export function monitorDocument(urgent,quiet,recovered) {
  const item=issue=>({what:issue,command:issueCommand(issue)});
  const needs=[...urgent,...quiet.filter(issue=>!issue.endsWith(' incomplete'))].map(item);
  const unchecked=quiet.filter(issue=>issue.endsWith(' incomplete')).map(item);
  if(recovered&&!needs.length&&!unchecked.length)return {title:'VPS checks recovered',intro:'Monitoring coverage recovered on both VPSs. Vulnerability findings remain in the separate patch ledger.',footer:[MONITOR_FOOTER]};
  return {title:'VPS monitor',sections:{needs,unchecked},footer:[MONITOR_FOOTER,'Use Tailscale to investigate.']};
}
export function monitorSubject(urgent,quiet) {
  if(!urgent.length&&!quiet.length)return '[Hatchkit] VPS monitor: checks recovered';
  return `[Hatchkit] VPS monitor: ${summaryLine(monitorDocument(urgent,quiet,false))}`;
}
async function authorized(actual, expected) {
  if (!actual || !expected || actual.length > 200) return false;
  const hash = s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  const [a,b] = await Promise.all([hash(actual),hash(expected)]);
  let difference=0;const aa=new Uint8Array(a),bb=new Uint8Array(b);
  for(let n=0;n<aa.length;n++) difference |= aa[n]^bb[n];
  return difference===0;
}
async function jsonObject(bucket,key) { const value=await bucket.get(key);return value ? value.json() : null; }
async function readSmall(request,limit=8192) {
  const reader=request.body?.getReader();if(!reader)throw new Error('missing body');
  let length=0;const chunks=[];
  for(;;){const {done,value}=await reader.read();if(done)break;length+=value.length;
    if(length>limit){await reader.cancel();throw new Error('oversized body');}chunks.push(value);}
  const all=new Uint8Array(length);let at=0;for(const c of chunks){all.set(c,at);at+=c.length;}
  return JSON.parse(new TextDecoder().decode(all));
}
/** Every monitor issue now (dark, failing, incomplete). */
export async function monitorIssues(env, now=Date.now()) {
  const issues=[];
  for(const [host,names] of Object.entries(checksOf(env))) issues.push(...issuesFor(host,await jsonObject(env.STATE,`hosts/${host}.json`),now,names));
  return issues;
}
/** POOL_MAIL=1: no mail of its own; the monitor's issues go into the one daily digest. */
const pooledMail=env=>env.POOL_MAIL==='1';
export async function sweep(env, now=Date.now()) {
  const issues=[],pending=[];
  for(const [host,names] of Object.entries(checksOf(env))) {
    const heartbeat=await jsonObject(env.STATE,`hosts/${host}.json`);
    issues.push(...issuesFor(host,heartbeat,now,names));pending.push(...pendingFor(host,heartbeat,now));
  }
  const previous=await jsonObject(env.STATE,'sweep.json') || {};
  const urgent=issues.filter(issue=>issueKind(issue)!=='digest'),quiet=issues.filter(issue=>issueKind(issue)==='digest');
  const added=urgent.some(issue=>!(previous.issues || []).includes(issue));
  const unacknowledged=urgent.some(issue=>!(previous.notifiedIssues || []).includes(issue));
  const reminder=urgent.some(issue=>issueKind(issue)==='dark') && (!previous.lastMailedAt || now-Date.parse(previous.lastMailedAt)>=86400000);
  const digestDue=quiet.length>0 && new Date(now).getUTCHours()===digestHour(env) &&
    (!previous.lastDigestAt || now-Date.parse(previous.lastDigestAt)>=20*3600000);
  const recovered=!urgent.length && !pending.length && previous.notifiedIssues?.length>0;
  if(pooledMail(env)) {
    const state={checkedAt:iso(now),ok:!issues.length&&!pending.length,issues,pending,pooled:true};
    await env.STATE.put('sweep.json',JSON.stringify(state));
    state.pool=await poolSweep(env,Object.keys(hostsOf(env)),issues,digestHour(env),now);
    return state;
  }
  const state={checkedAt:iso(now),ok:!issues.length&&!pending.length,issues,pending,lastMailedAt:previous.lastMailedAt || null,lastDigestAt:previous.lastDigestAt || null,notifiedIssues:previous.notifiedIssues || []};
  const shouldDeliver=!!(added || unacknowledged || reminder || digestDue || recovered || (issues.length && previous.deliveryPending));
  state.deliveryPending=shouldDeliver;
  // Save the attempted sweep before delivery; a failed delivery must remain retryable.
  await env.STATE.put('sweep.json',JSON.stringify(state));
  if(shouldDeliver) {
    const doc=monitorDocument(urgent,quiet,recovered);
    const sent=await env.EMAIL.send({from:env.MAIL_FROM,to:env.MAIL_TO,subject:monitorSubject(urgent,quiet),...renderMail(doc)});
    state.lastMailedAt=iso(now);state.notifiedIssues=urgent;state.messageId=sent?.messageId || null;
    if(quiet.length)state.lastDigestAt=iso(now);
    state.deliveryPending=false;
  }
  await env.STATE.put('sweep.json',JSON.stringify(state));
  return state;
}
export default {
  async fetch(request,env) {
    const url=new URL(request.url);const bearer=request.headers.get('Authorization')?.replace(/^Bearer /,'');
    const digestHost=url.pathname.match(/^\/digest\/([a-z0-9-]+)$/)?.[1];
    if(request.method==='POST' && digestHost) {
      let hosts;try {hosts=hostsOf(env);} catch {return new Response('Not configured',{status:503});}
      if(!Object.hasOwn(hosts,digestHost) || !await authorized(bearer,env[hosts[digestHost]]))return new Response('Forbidden',{status:403});
      try {const safe=sanitizeDigest(await readSmall(request,DIGEST_LIMIT),digestHost);await env.STATE.put(`digests/${digestHost}.json`,JSON.stringify(safe));return Response.json({accepted:true});}
      catch {return new Response('Invalid digest',{status:400});}
    }
    // A job's report section (reports.mjs): its own key, write only.
    const reported=await handleReport(request,env,bearer,authorized,readSmall);
    if(reported)return reported;
    if((url.pathname==='/open'&&request.method==='GET')||(url.pathname==='/resolve'&&request.method==='POST')) {
      // Only the operator's machine holds RESOLVER_KEY; READER_KEY may read the open list.
      const resolver=await authorized(bearer,env.RESOLVER_KEY);
      if(!resolver && !(url.pathname==='/open' && await authorized(bearer,env.READER_KEY)))return new Response('Forbidden',{status:403});
      let hosts;try {hosts=Object.keys(hostsOf(env));} catch {return new Response('Not configured',{status:503});}
      const issues=await monitorIssues(env);
      if(url.pathname==='/open') {
        const open=await openItems(env,hosts,issues);
        // A host that owes no advisory check has no digest to post; do not list it as waiting.
        for(const [host,names] of Object.entries(checksOf(env))) if(!names.includes('advisory')&&!open.received[host])delete open.received[host];
        return Response.json(open);
      }
      let body;try {body=await readSmall(request);} catch {return new Response('Invalid body',{status:400});}
      const result=await resolveItems(env,hosts,issues,body);
      return Response.json(result.body,{status:result.status});
    }
    const name=url.pathname.match(/^\/ping\/([a-z0-9-]+)$/)?.[1];
    let keys={};
    if(request.method==='POST' && name) {
      try {keys=hostsOf(env);} catch {return new Response('Not configured',{status:503});}
    }
    const host=Object.hasOwn(keys,name)?name:undefined;
    if(request.method==='POST' && host) {
      if(!await authorized(bearer,env[keys[host]]))return new Response('Forbidden',{status:403});
      const old=await jsonObject(env.STATE,`hosts/${host}.json`);
      if(old && Date.now()-Date.parse(old.receivedAt)<30000)return new Response('Rate limited',{status:429});
      try {const safe=sanitize(await readSmall(request),Date.now(),checksOf(env)[host]);await env.STATE.put(`hosts/${host}.json`,JSON.stringify(safe));return Response.json({accepted:true});}
      catch {return new Response('Invalid heartbeat',{status:400});}
    }
    if(url.pathname==='/test' && request.method==='POST' && await authorized(bearer,env.READER_KEY)) {
      const last=await jsonObject(env.STATE,'mail-test.json');
      if(last && Date.now()-Date.parse(last.sentAt)<3600000)return new Response('Rate limited',{status:429});
      await env.EMAIL.send({from:env.MAIL_FROM,to:env.MAIL_TO,subject:'[Hatchkit] VPS monitor: test mail',...renderMail({title:'Test mail',host:'VPS monitor',intro:'The independent VPS monitor can send alerts. Nothing failed.',footer:[MONITOR_FOOTER]})});
      await env.STATE.put('mail-test.json',JSON.stringify({sentAt:iso(Date.now())}));
      return Response.json({sent:true});
    }
    if(url.pathname==='/status' && request.method==='GET' && await authorized(bearer,env.READER_KEY)) {
      const state=await jsonObject(env.STATE,'sweep.json');const storage=await jsonObject(env.STATE,'storage.json');
      const pool=await jsonObject(env.STATE,'pool.json');
      return Response.json({...(state || {ok:false,issue:'No sweep yet'}),pool:pool || null,storage:storage || {configured:!!(env.CF_ACCOUNT_ID||env.CF_USAGE_TOKEN),ok:false}});
    }
    return new Response('Not found',{status:404});
  },
  // Two independent jobs: a failing storage read must not stop the VPS sweep.
  async scheduled(_controller,env,ctx){ctx.waitUntil(sweep(env));ctx.waitUntil(storageWatch(env));},
};
