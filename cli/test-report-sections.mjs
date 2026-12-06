// Report sections (security-controller/reports.mjs): a job's own part of the pooled mail.
import assert from 'node:assert/strict';
import worker,{sweep,CHECKS,sanitize} from './src/templates/security-controller/worker-core.mjs';
import {sanitizeReport,mergeReport,reportsOf} from './src/templates/security-controller/reports.mjs';
import {mergeOpen,digestDocument,digestSubject} from './src/templates/security-controller/digest-pool.mjs';

const tuesday=Date.parse('2026-11-17T22:00:00Z'),sunday=Date.parse('2026-11-22T22:00:00Z');
const day=86400000;
const report=(extra={},ms=tuesday)=>({schema:1,title:'Dependencies',generatedAt:new Date(ms-60000).toISOString(),...extra});

// The stored post keeps only the fields the mail shows, on one line each.
const clean=sanitizeReport(report({needs:[{what:'app-a: update held\nby the review',detail:'Decide in the app.',secret:'MUST_NOT_STAY'}],info:['Landed: app-b',' ',7]}),tuesday);
assert.deepEqual(clean.needs,[{what:'app-a: update held by the review',detail:'Decide in the app.'}]);
assert.deepEqual(clean.info,['Landed: app-b']);
assert(!JSON.stringify(clean).includes('MUST_NOT_STAY'));
assert.throws(()=>sanitizeReport(report({title:' '}),tuesday),/invalid title/);
assert.throws(()=>sanitizeReport({...report(),schema:2},tuesday),/invalid report/);
assert.throws(()=>sanitizeReport(report({needs:[{detail:'no what'}]}),tuesday),/invalid item/);
assert.throws(()=>sanitizeReport(report({info:Array(51).fill('x')}),tuesday),/invalid list/);
assert.throws(()=>sanitizeReport(report({},tuesday+day),tuesday),/invalid time/);
assert.deepEqual(reportsOf({}),{});
assert.throws(()=>reportsOf({REPORT_KEYS:'{"Deps":"KEY"}'}),/not valid/);
assert.throws(()=>reportsOf({REPORT_KEYS:'{"deps":"lower"}'}),/not valid/);

// Needs are a state, info lines a queue: old lines age out, the queue is bounded.
let kept=mergeReport(null,clean,tuesday);
kept=mergeReport(kept,sanitizeReport(report({info:['Landed: app-c']},tuesday+day),tuesday+day),tuesday+day);
assert.deepEqual(kept.needs,[]);
assert.deepEqual(kept.pending.flatMap(b=>b.lines),['Landed: app-b','Landed: app-c']);
assert.deepEqual(mergeReport(kept,sanitizeReport(report({},tuesday+14.5*day),tuesday+14.5*day),tuesday+14.5*day).pending.flatMap(b=>b.lines),['Landed: app-c']);
let full=null;for(let n=0;n<6;n++)full=mergeReport(full,{...clean,info:Array(50).fill('line '+n)},tuesday+n);
assert.equal(full.pending.flatMap(b=>b.lines).length,200);assert.equal(full.pending[0].lines[0],'line 2');

// In the mail: needs join "Needs you" under the title; info is its own block and is never a reason to mail.
const stored=mergeReport(null,clean,tuesday);
const merged=await mergeOpen({},[],tuesday,{dependencies:stored});
assert.equal(merged.sections.needs[0].what,'[Dependencies] app-a: update held by the review');
assert.match(merged.sections.needs[0].id,/^[0-9a-f]{12}$/);
const daily=digestDocument(merged,false,tuesday);
assert.deepEqual(daily.reports,[{title:'Dependencies',lines:['Landed: app-b']}]);
assert.equal(digestSubject(daily),'[Hatchkit] Daily digest: 1 needs you');
const onlyInfo=await mergeOpen({},[],tuesday,{dependencies:{...stored,needs:[]}});
assert.equal(digestDocument(onlyInfo,false,tuesday),null,'info alone sends no daily mail');
const weekly=digestDocument(onlyInfo,true,sunday);
assert.equal(digestSubject(weekly),'[Hatchkit] Weekly review: Dependencies');
assert.equal(digestDocument(await mergeOpen({},[],tuesday,{dependencies:{...stored,needs:[],pending:[]}}),true,sunday),null);

// The Worker end to end.
const healthy=sanitize({schema:1,checks:Object.fromEntries(Object.keys(CHECKS).map(k=>[k,{checkedAt:new Date(tuesday).toISOString(),ok:true,complete:true,findings:0}]))},tuesday);
const data=new Map();const mails=[];
const env={POOL_MAIL:'1',PING_KEYS:JSON.stringify({'app-vps':'APP_KEY'}),APP_KEY:'a'.repeat(43),
  REPORT_KEYS:JSON.stringify({dependencies:'DEPENDENCIES_REPORT_KEY',builds:'BUILDS_REPORT_KEY'}),DEPENDENCIES_REPORT_KEY:'d'.repeat(43),BUILDS_REPORT_KEY:'b'.repeat(43),
  READER_KEY:'q'.repeat(43),RESOLVER_KEY:'r'.repeat(43),MAIL_FROM:'alerts@example.com',MAIL_TO:'owner@example.com',
  STATE:{get:async k=>data.has(k)?{json:async()=>structuredClone(data.get(k))}:null,put:async(k,v)=>data.set(k,JSON.parse(v))},
  EMAIL:{send:async m=>{mails.push(m);return{messageId:'m'+mails.length};}}};
const request=(path,key,body,method='POST')=>new Request('https://monitor.example.com'+path,{method,headers:{Authorization:'Bearer '+key},body:body===undefined?undefined:JSON.stringify(body)});
const at=async(ms,fn)=>{const real=Date.now;Date.now=()=>ms;try{return await fn();}finally{Date.now=real;}};
const heartbeat=ms=>data.set('hosts/app-vps.json',{receivedAt:new Date(ms).toISOString(),checks:Object.fromEntries(Object.entries(healthy.checks).map(([k,v])=>[k,{...v,checkedAt:new Date(ms).toISOString()}]))});
const send=(ms,body,name='dependencies',key='d'.repeat(43))=>at(ms,()=>worker.fetch(request(`/report/${name}`,key,body),env));

// Each key writes its own report only; a host key, the reader key and an unknown name are refused.
assert.equal((await send(tuesday,report(),'dependencies','b'.repeat(43))).status,403);
assert.equal((await send(tuesday,report(),'dependencies','a'.repeat(43))).status,403);
assert.equal((await send(tuesday,report(),'dependencies','q'.repeat(43))).status,403);
assert.equal((await send(tuesday,report(),'other','d'.repeat(43))).status,403);
assert.equal((await send(tuesday,{schema:1},'dependencies')).status,400);
assert.equal((await worker.fetch(request('/report/dependencies','d'.repeat(43),report()),{...env,REPORT_KEYS:'nope'})).status,503);
assert.equal((await worker.fetch(request('/report/dependencies','d'.repeat(43),report()),{...env,REPORT_KEYS:undefined})).status,403);
assert.equal((await at(tuesday,()=>worker.fetch(request('/report/dependencies','d'.repeat(43),undefined,'GET'),env))).status,404);
assert.equal((await at(tuesday,()=>worker.fetch(request('/ping/dependencies','d'.repeat(43),{schema:1,checks:{}}),env))).status,404);
assert.equal(data.size,0);

// A day with only landed updates: stored, shown by /open, no mail.
const monday=tuesday-day;
assert.deepEqual(await (await send(monday-3600000,report({info:['Landed: app-b, app-c']},monday-3600000))).json(),{accepted:true,needs:0,info:1});
heartbeat(monday);await sweep(env,monday);
assert.equal(mails.length,0,'info alone sends no mail');
const open=await (await at(monday,()=>worker.fetch(request('/open','q'.repeat(43),undefined,'GET'),env))).json();
assert.deepEqual(open.reports.map(r=>[r.name,r.title,r.lines]),[['dependencies','Dependencies',['Landed: app-b, app-c']]]);

// A held update: the daily mail goes out with the item and the lines that waited.
await send(tuesday-3600000,report({needs:[{what:'app-a: update held by the review',detail:'Decide in the app.'}],info:['Landed: app-d']},tuesday-3600000));
heartbeat(tuesday);await sweep(env,tuesday);
assert.equal(mails.length,1);
assert.equal(mails[0].subject,'[Hatchkit] Daily digest: 1 needs you');
assert.match(mails[0].text,/Needs you\n-+\n1\. \[Dependencies\] app-a: update held by the review\n   Decide in the app\.\n   ID [0-9a-f]{12}\n/);
assert.match(mails[0].text,/\nDependencies\n-{12}\nLanded: app-b, app-c\nLanded: app-d\n/);
assert(mails[0].html.includes('Landed: app-b, app-c<br>Landed: app-d'));

// Mailed lines are gone; the open item repeats daily until a post clears it.
heartbeat(tuesday+day);await sweep(env,tuesday+day);
assert.equal(mails.length,2);assert(!mails[1].text.includes('Landed'));assert(mails[1].text.includes('app-a: update held'));
await send(tuesday+day+3600000,report({needs:[]},tuesday+day+3600000));
heartbeat(tuesday+2*day);await sweep(env,tuesday+2*day);
assert.equal(mails.length,2,'cleared: nothing to act on, no mail');

// Lines that only waited reach the weekly review; a report taken out of REPORT_KEYS disappears.
await send(sunday-3600000,report({info:['Failed: app-e']},sunday-3600000));
await send(sunday-3600000,{...report({info:['12 builds ran']},sunday-3600000),title:'Builds'},'builds','b'.repeat(43));
heartbeat(sunday);await sweep({...env,REPORT_KEYS:JSON.stringify({dependencies:'DEPENDENCIES_REPORT_KEY'})},sunday);
assert.equal(mails.length,3);assert.equal(mails[2].subject,'[Hatchkit] Weekly review: Dependencies');
assert(mails[2].text.includes('Failed: app-e'));assert(!mails[2].text.includes('builds ran'));
assert.deepEqual(data.get('reports/dependencies.json').pending,[]);
assert.equal(data.get('reports/builds.json').pending.length,1);
console.log('Report sections: per-report keys, needs as state, info rides along, weekly fallback passed.');
