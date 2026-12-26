import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';
import {SKIP_NO_BIN, cliJson, startDaemon} from './support/v2-client.mjs';

test('the Rust dashboard requires its secret and serves read-only room views from SQLite', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t, {env: {AGENT_RELAY_DASHBOARD_SECRET: 'dashboard-secret'}});
  await d.rpc('register', {agentId: 'a', runner: 'test'});
  await d.rpc('send', {from: 'a', to: 'a', body: 'Question?', messageId: 'one'});
  await d.rpc('work_upsert', {id: 't1', kind: 'task', title: 'First task', owner: 'a'});
  const headers = {authorization: 'Bearer dashboard-secret'};
  const get = async pathname => {
    const response = await d.http(pathname, {headers});
    return {status: response.status, body: await response.json()};
  };
  // Missing/wrong bearer secret fails closed before touching the database.
  assert.equal((await d.http('/api/v1/projects')).status, 401);
  assert.equal((await d.http('/api/v1/projects', {headers: {authorization: 'Bearer wrong'}})).status, 401);
  assert.equal((await d.http('/api/v1/snapshot?project=' + encodeURIComponent(d.project))).status, 401);
  const projects = await get('/api/v1/projects');
  assert.equal(projects.status, 200);
  assert.ok(Array.isArray(projects.body.rooms));
  assert.ok(projects.body.rooms.some(room => room.project === d.project));
  assert.equal(projects.body.preferredProject, d.project);
  assert.ok(Array.isArray(projects.body.fleetNodes));

  const query = '?project=' + encodeURIComponent(d.project);
  const snapshot = await get('/api/v1/snapshot' + query);
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.project, d.project);
  assert.equal(snapshot.body.agents.length, 1);
  assert.equal(snapshot.body.messages.length, 1);
  assert.equal(snapshot.body.workItems.length, 1);
  assert.equal(snapshot.body.totalMessages, 1);
  assert.equal(snapshot.body.overview.agents.length, 1);
  assert.equal(snapshot.body.control, false, 'read-only daemons report Control Mode off');
  const overview = await get('/api/v1/overview' + query);
  assert.equal(overview.status, 200);
  assert.equal(overview.body.agents[0].agent_id, 'a');
  const agents = await get('/api/v1/agents' + query);
  assert.equal(agents.status, 200);
  assert.deepEqual(agents.body.agents.map(agent => agent.agent_id), ['a']);
  const messages = await get('/api/v1/messages' + query);
  assert.equal(messages.status, 200);
  assert.deepEqual(messages.body.messages.map(message => message.message_id), ['one']);
  const claims = await get('/api/v1/claims' + query);
  assert.equal(claims.status, 200);
  assert.deepEqual(claims.body.claims, []);
  const pairings = await get('/api/v1/pairings' + query);
  assert.equal(pairings.status, 200);
  assert.deepEqual(pairings.body.pairings, []);
  const history = await get('/api/v1/history' + query);
  assert.equal(history.status, 200);
  assert.equal(history.body.messages.length, 1);
  // Read-only routes reject writes.
  for (const path of ['/api/v1/projects', '/api/v1/snapshot' + query, '/api/v1/work' + query, '/api/v1/usage' + query]) {
    assert.equal((await d.http(path, {method: 'POST', headers})).status, 405, path);
  }
  // Feeding reads does not mutate stored rows.
  assert.equal((await d.rpc('usage')).messages, 1);
  assert.equal((await d.rpc('usage')).agents, 1);
});

test('the Rust dashboard serves embedded static views, assets, PWA metadata and fonts', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t);
  for (const pathname of ['/', '/roadmap/', '/branches/', '/agents/', '/messages/', '/claims/', '/pwa', '/manifest.webmanifest', '/sw.js']) {
    const response = await d.http(pathname);
    assert.equal(response.status, 200, pathname);
    assert.ok((await response.text()).length > 0, pathname);
  }
  for (const asset of ['dashboard.js', 'dashboard.css', 'pwa.js', 'pwa.css', 'voice.js', 'theme.js', 'model.js', 'logo.svg', 'favicon.svg', 'fonts/BubbledotICG-FinePos.woff2', 'fonts/GeistPixel-Circle.woff2', 'fonts/Inter-latin.woff2']) {
    const response = await d.http('/assets/' + asset);
    assert.equal(response.status, 200, asset);
    assert.ok((await response.arrayBuffer()).byteLength > 10, asset);
  }
  assert.equal((await d.http('/assets/does-not-exist.js')).status, 404);
  assert.equal((await d.http('/../relay.db')).status, 404);
  const shell = await (await d.http('/')).text();
  assert.match(shell, /agent-relay|Next Notes|dashboard/i);
  assert.doesNotMatch(shell, /https?:\/\//, 'embedded shell has no third-party URLs');
  // Access tokens and pairing lists stay behind dashboard authentication.
  const token = d.cliJson(['token-issue', '--role', 'observer']);
  const d2 = await startDaemon(t, {env: {AGENT_RELAY_DASHBOARD_SECRET: 's3cret'}});
  d2.cliJson(['token-issue', '--role', 'observer']);
  const tokens = await (await d2.http('/api/v1/tokens?project=' + encodeURIComponent(d2.project), {headers: {authorization: 'Bearer s3cret'}})).json();
  assert.equal(tokens.tokens.length, 1);
  assert.equal(JSON.stringify(tokens).includes(token.token), false);
  assert.equal((await d2.http('/api/v1/tokens?project=' + encodeURIComponent(d2.project))).status, 401);
});
test('the dashboard snapshot reports Control Mode when the daemon runs with --control', {skip: SKIP_NO_BIN}, async t => {
  const d = await startDaemon(t, {control: true});
  const response = await d.http('/api/v1/snapshot?project=' + encodeURIComponent(d.project));
  assert.equal(response.status, 200);
  const snapshot = await response.json();
  assert.equal(snapshot.control, true);
});

const dashboardSource=await readFile(new URL('../lib/dashboard/assets/dashboard.js',import.meta.url),'utf8');
const modelSource=await readFile(new URL('../lib/dashboard/assets/model.js',import.meta.url),'utf8');
const textOf=el=>(el.textContent??'')+(el.children??[]).map(textOf).join('');
const findAll=(root,pred)=>{const out=[];const walk=n=>{for(const child of n.children??[]){if(pred(child))out.push(child);walk(child);}};walk(root);return out;};
const findButton=(root,label)=>findAll(root,el=>el.tag==='button'&&el.textContent===label)[0];
const plain=value=>JSON.parse(JSON.stringify(value));
function boot({projects,snapshot,history,work,ownership,usage,path='/messages/'}={}){
 const elements=new Map();
 const make=tag=>{
  const el={tag,children:[],parent:null,dataset:{},listeners:{},textContent:'',className:'',type:'',value:'',checked:false,hidden:false,disabled:false,title:'',dateTime:'',open:false,scrollTop:0,scrolled:false,
   classList:{toggle(){},add(){},remove(){},contains:()=>false},style:{setProperty(){}},focus(){},
   addEventListener(event,callback){el.listeners[event]=callback;},
   setAttribute(name,value){(el.attributes??={})[name]=value;},
   append(...nodes){for(const n of nodes){const items=n&&n.isFragment?n.children.splice(0):[n];for(const item of items){item.parent=el;el.children.push(item);}}},
   replaceChildren(...nodes){el.children=[];el.append(...nodes);},
   querySelectorAll(selector){const found=[];const walk=n=>{for(const child of n.children){if(selector==='details[open]'&&child.tag==='details'&&child.open)found.push(child);walk(child);}};walk(el);return found;},
   scrollIntoView(){el.scrolled=true;}};
  Object.defineProperty(el,'options',{get(){return el.children.filter(c=>c.tag==='option');}});
  return el;
 };
 class Option{constructor(text,value=''){this.tag='option';this.text=text;this.value=value;this.children=[];this.dataset={};}}
 const document={hidden:false,activeElement:null,cookie:'',
  getElementById(id){if(!elements.has(id))elements.set(id,make('div'));return elements.get(id);},
  createElement:make,
  createDocumentFragment(){return {isFragment:true,children:[],append(...nodes){this.children.push(...nodes);}};},
  addEventListener(){}};
 const fetchLog=[];
 const response=(body,status=200)=>({status,ok:status<400,headers:{get:()=>null},json:async()=>body});
 const fetch=async url=>{
  fetchLog.push(url);
  if(url.startsWith('/api/v1/projects'))return response(projects??{rooms:[],preferredProject:''});
  if(url.startsWith('/api/v1/snapshot'))return response(typeof snapshot==='function'?snapshot(url):snapshot??{project:'',agents:[],claims:[],messages:[],totalMessages:0,pendingDeliveries:0,pendingByAgent:{},cursor:0});
  if(url.startsWith('/api/v1/history'))return response(typeof history==='function'?history(url):history??{available:false,messages:[],nextCursor:null,done:true});
  const feeds={work,ownership,usage};
  for(const key of Object.keys(feeds))if(url.startsWith('/api/v1/'+key)&&feeds[key]!==undefined)return response(typeof feeds[key]==='function'?feeds[key](url):feeds[key]);
  return response({error:'Not found.'},404);
 };
 const sandbox={document,location:{hash:'#dashboard-test-secret',pathname:path,search:''},URLSearchParams,history:{replaceState(){}},sessionStorage:{getItem:()=>null,setItem(){}},fetch,AbortSignal:{timeout:()=>({})},Option,setInterval:()=>0,queueMicrotask,setTimeout,clearTimeout};
 createContext(sandbox);runInContext(modelSource,sandbox);runInContext(dashboardSource,sandbox);
 const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));};
 return {elements,sandbox,fetchLog,flush,$:id=>elements.get(id)};
}
const agent={agentId:'a',runner:'test',status:'idle',frozen:false,task:null,updatedAt:'2026-10-05T01:00:00Z'};
const projectsOf=count=>({rooms:[{project:'/work/alpha',agentCount:1,messageCount:count,pendingDeliveries:0,lastActivityAt:null}],preferredProject:'/work/alpha'});
const windowMessages=(count,total,needles=[])=>Array.from({length:count},(_,i)=>{const cursor=total-i;return {messageId:`m${cursor}`,cursor,from:'a',to:'b',body:needles.includes(cursor)?'needle here':'hello world',createdAt:'2026-10-05T01:00:00Z',recipients:['b'],ackedBy:['b'],notified:[]};});
const windowSnapshot=(count,total,extra={})=>({project:'/work/alpha',agents:[agent],claims:[],messages:windowMessages(count,total,extra.needles),totalMessages:total,pendingDeliveries:0,pendingByAgent:{a:0},cursor:total});
test('search window label reports the full retained total alongside the searchable window',async()=>{
 const page=boot({projects:projectsOf(250),snapshot:windowSnapshot(100,250,{needles:[151,152,153]})});
 await page.flush();
 assert.equal(textOf(page.$('message-range')),'Showing 100 of 250 messages (window: latest 100) · search covers this window only');
 page.$('search').value='needle';page.$('search').listeners.input();
 assert.equal(textOf(page.$('message-range')),'Showing 3 of 250 messages (window: latest 100) · search covers this window only');
 page.$('search').value='zzz';page.$('search').listeners.input();
 assert.equal(textOf(page.$('message-range')),'Showing 0 of 250 messages (window: latest 100) · search covers this window only');
 assert.equal(page.sandbox.windowLabel(20,20,20),'Showing 20 of 20 messages (window: latest 20) · search covers the full retained history');
 assert.equal(page.sandbox.windowLabel(1,1,1),'Showing 1 of 1 message (window: latest 1) · search covers the full retained history');
 assert.equal(page.sandbox.windowLabel(0,0,0),'Showing 0 of 0 messages (window: empty)');
 assert.equal(page.sandbox.windowLabel(50,250,100,true),'Showing 50 of 250 messages (window: latest 100) · search covers this window only, older history can be loaded');
 assert.equal(page.sandbox.windowLabel(50,250,100,false),'Showing 50 of 250 messages (window: latest 100) · search covers this window only, older history is unreachable here');
});
test('load older pulls prior pages into the searchable window and falls back when the broker has no history',async()=>{
 const older=(from,count)=>Array.from({length:count},(_,i)=>{const cursor=from-i;return {messageId:`m${cursor}`,cursor,from:'b',to:'a',body:'older note',createdAt:'2026-10-05T00:00:00Z',recipients:['a'],ackedBy:[],notified:[]};});
 const page=boot({projects:projectsOf(250),snapshot:windowSnapshot(100,250),history:url=>{const before=Number(new URL(url,'http://localhost').searchParams.get('before'));return before===151?{available:true,messages:older(150,50),nextCursor:101,done:false}:{available:true,messages:older(100,100),nextCursor:1,done:true};}});
 await page.flush();
 const button=findButton(page.$('messages'),'Load older messages');assert.ok(button);assert.equal(button.parent.hidden,false);
 assert.equal(textOf(page.$('message-range')),'Showing 100 of 250 messages (window: latest 100) · search covers this window only');
 button.listeners.click();await page.flush();
 assert.ok(page.fetchLog.some(url=>url.startsWith('/api/v1/history')&&url.includes('before=151')));
 assert.equal(textOf(page.$('message-range')),'Showing 150 of 250 messages (window: latest 150) · search covers this window only, older history can be loaded');
 assert.equal(findButton(page.$('messages'),'Load older messages').parent.hidden,false);
 findButton(page.$('messages'),'Load older messages').listeners.click();await page.flush();
 assert.ok(page.fetchLog.some(url=>url.startsWith('/api/v1/history')&&url.includes('before=101')));
 assert.equal(textOf(page.$('message-range')),'Showing 250 of 250 messages (window: latest 250) · search covers the full retained history');
 assert.equal(findButton(page.$('messages'),'Load older messages').parent.hidden,true);
 const fallback=boot({projects:projectsOf(250),snapshot:windowSnapshot(100,250),history:{available:false,messages:[],nextCursor:null,done:true}});
 await fallback.flush();
 findButton(fallback.$('messages'),'Load older messages').listeners.click();await fallback.flush();
 assert.equal(textOf(fallback.$('message-range')),'Showing 100 of 250 messages (window: latest 100) · search covers this window only, older history is unreachable here');
 assert.equal(findButton(fallback.$('messages'),'Load older messages').parent.hidden,true);
});
const T=['2026-10-05T01:00:00Z','2026-10-05T01:01:00Z','2026-10-05T01:02:00Z','2026-10-05T01:03:00Z','2026-10-05T01:04:00Z','2026-10-05T01:05:00Z','2026-10-05T01:06:00Z'];
const oldShape={messageId:'old1',cursor:2,from:'a',to:'*',body:'Policy notice',createdAt:T[0],recipients:['b','c','d'],ackedBy:['b'],notified:[{agentId:'b',adapter:'codex',at:T[1]},{agentId:'c',adapter:'opencode-accepted',at:T[2]}]};
const newShape={messageId:'new1',cursor:1,from:'a',to:'b',body:'Status ping',createdAt:T[0],receipt:{recipients:[{agentId:'x',state:'acked',ackTs:T[5],notified:[{adapter:'codex',ts:T[4]}],accepted:[]},{agentId:'y',state:'attempted',notified:[{adapter:'opencode-attempted',ts:T[6]}],accepted:[]}]}};
test('receipts summarize every recipient from old snapshot markers and richer receipt shapes',async()=>{
 const page=boot({projects:projectsOf(2),snapshot:{project:'/work/alpha',agents:[agent],claims:[],messages:[newShape,oldShape],totalMessages:2,pendingDeliveries:3,pendingByAgent:{a:0},cursor:2}});
 await page.flush();
 assert.deepEqual(plain(page.sandbox.receiptSummary(oldShape)),{rows:[
  {agentId:'b',state:'acked',ts:T[1],adapters:['codex']},
  {agentId:'c',state:'accepted',ts:T[2],adapters:['opencode-accepted']},
  {agentId:'d',state:'stored',ts:T[0],adapters:[],reason:'no-transport-markers'}],counts:{recipients:3,acked:1,accepted:1,notified:0,attempted:0,missing:0,stored:1,pending:1}});
 assert.deepEqual(plain(page.sandbox.receiptSummary({...oldShape,ackedBy:[]})).rows[0],{agentId:'b',state:'notified',ts:T[1],adapters:['codex']});
 assert.deepEqual(plain(page.sandbox.receiptSummary({...oldShape,acks:[{agentId:'b',at:T[3]}]})).rows[0],{agentId:'b',state:'acked',ts:T[3],adapters:['codex']});
 assert.deepEqual(plain(page.sandbox.receiptSummary(newShape)),{rows:[
  {agentId:'x',state:'acked',ts:T[5],adapters:['codex']},
  {agentId:'y',state:'attempted',ts:T[6],adapters:['opencode-attempted']}],counts:{recipients:2,acked:1,accepted:0,notified:0,attempted:1,missing:0,stored:0,pending:0}});
 const summaries=findAll(page.$('messages'),el=>el.tag==='summary').map(textOf);
 assert.ok(summaries.includes('Delivery · 3 recipients · 1 acked · 1 accepted · 0 notified · 0 attempted · 0 missing · 1 stored'));
 assert.ok(summaries.includes('Delivery · 2 recipients · 1 acked · 0 accepted · 0 notified · 1 attempted · 0 missing · 0 stored'));
 const badges=findAll(page.$('messages'),el=>el.tag==='span'&&el.className.startsWith('tag')).map(textOf);
 for(const label of ['acked','accepted','stored','attempted'])assert.ok(badges.includes(label));
 assert.ok(!badges.includes('notified')||badges.includes('attempted'));
 assert.ok(findAll(page.$('messages'),el=>el.tag==='span'&&el.textContent==='2 unacked').length===1);
 const counts=page.sandbox.receiptSummary(oldShape).counts;
 assert.equal(counts.acked+counts.accepted+counts.notified+counts.attempted+counts.missing+counts.stored,counts.recipients);
});
test('attempted and notified stay distinct on legacy marker shapes',async()=>{
 const legacy={messageId:'legacy-attempted',cursor:3,from:'a',to:'*',body:'Attempted vs notified',createdAt:T[0],recipients:['n','t'],ackedBy:[],notified:[{agentId:'n',adapter:'codex',at:T[1]},{agentId:'t',adapter:'codex-attempted',at:T[2]}]};
 const page=boot({projects:projectsOf(1),snapshot:{project:'/work/alpha',agents:[agent],claims:[],messages:[legacy],totalMessages:1,pendingDeliveries:2,pendingByAgent:{a:0},cursor:3}});
 await page.flush();
 const summary=plain(page.sandbox.receiptSummary(legacy));
 assert.deepEqual(summary.rows.map(r=>({agentId:r.agentId,state:r.state})),[{agentId:'n',state:'notified'},{agentId:'t',state:'attempted'}]);
 assert.deepEqual(summary.counts,{recipients:2,acked:0,accepted:0,notified:1,attempted:1,missing:0,stored:0,pending:0});
 assert.equal(summary.counts.acked+summary.counts.accepted+summary.counts.notified+summary.counts.attempted+summary.counts.missing+summary.counts.stored,summary.counts.recipients);
 const badges=findAll(page.$('messages'),el=>el.tag==='span'&&el.className.startsWith('tag')).map(textOf);
 assert.ok(badges.includes('notified'));
 assert.ok(badges.includes('attempted'));
 const summaries=findAll(page.$('messages'),el=>el.tag==='summary').map(textOf);
 assert.ok(summaries.includes('Delivery · 2 recipients · 0 acked · 0 accepted · 1 notified · 1 attempted · 0 missing · 0 stored'));
});
test('missing renders as an explicitly negative badge and stays out of delivered counts',async()=>{
 const legacyMissing={messageId:'legacy-missing',cursor:4,from:'a',to:'b',body:'Lost delivery',createdAt:T[0],recipients:['m'],ackedBy:[],notified:[{agentId:'m',adapter:'codex-reconciled-missing',at:T[3]}]};
 const richMissing={messageId:'rich-missing',cursor:5,from:'a',to:'b',body:'Reconciled loss',createdAt:T[0],receipt:{recipients:[{agentId:'r',state:'missing',missing:[{adapter:'codex-reconciled-missing',ts:T[3]}],notified:[],accepted:[]}],pending:[{agentId:'r',reason:'operator-confirmed-missing',ts:T[3]}]}};
 const genericMissing={messageId:'generic-missing',cursor:6,from:'a',to:'b',body:'Failed push',createdAt:T[0],recipients:['g'],ackedBy:[],notified:[{agentId:'g',adapter:'push-failed',at:T[4]}]};
 const page=boot({projects:projectsOf(3),snapshot:{project:'/work/alpha',agents:[agent],claims:[],messages:[genericMissing,richMissing,legacyMissing],totalMessages:3,pendingDeliveries:3,pendingByAgent:{a:0},cursor:6}});
 await page.flush();
 const legacySummary=plain(page.sandbox.receiptSummary(legacyMissing));
 assert.equal(legacySummary.rows[0].state,'missing');
 assert.equal(legacySummary.rows[0].reason,'operator-confirmed-missing');
 assert.deepEqual(legacySummary.counts,{recipients:1,acked:0,accepted:0,notified:0,attempted:0,missing:1,stored:0,pending:1});
 const richSummary=plain(page.sandbox.receiptSummary(richMissing));
 assert.equal(richSummary.rows[0].state,'missing');
 assert.equal(richSummary.rows[0].reason,'operator-confirmed-missing');
 assert.equal(richSummary.counts.missing,1);
 assert.equal(richSummary.counts.notified,0);
 assert.equal(richSummary.counts.pending,1);
 const genericSummary=plain(page.sandbox.receiptSummary(genericMissing));
 assert.equal(genericSummary.rows[0].state,'missing');
 assert.equal(genericSummary.rows[0].reason,'negative-reconciliation');
 for(const summary of [legacySummary,richSummary,genericSummary]){
  assert.equal(summary.counts.acked+summary.counts.accepted+summary.counts.notified+summary.counts.attempted+summary.counts.missing+summary.counts.stored,summary.counts.recipients);
 }
 const badges=findAll(page.$('messages'),el=>el.tag==='span'&&el.className.startsWith('tag')).map(textOf);
 assert.ok(badges.includes('missing — confirmed not delivered'));
 assert.ok(!badges.includes('missing')||badges.includes('missing — confirmed not delivered'));
 const metas=findAll(page.$('messages'),el=>el.tag==='span'&&el.className==='meta').map(textOf);
 assert.ok(metas.some(text=>text.includes('operator-confirmed-missing')));
 assert.ok(metas.some(text=>text.includes('negative-reconciliation')));
 const summaries=findAll(page.$('messages'),el=>el.tag==='summary').map(textOf);
 assert.ok(summaries.some(text=>text.includes('1 missing')));
 assert.ok(findAll(page.$('messages'),el=>el.tag==='span'&&el.textContent==='1 unacked').length>=1);
});
test('legacy-only snapshots without richer receipt fields still render',async()=>{
 const minimal={messageId:'minimal',cursor:7,from:'a',to:'b',body:'Hello',createdAt:T[0],recipients:['b'],ackedBy:[],notified:[]};
 const bare={messageId:'bare',cursor:8,from:'a',to:'b',body:'Bare',createdAt:T[0],recipients:['b']};
 const page=boot({projects:projectsOf(2),snapshot:{project:'/work/alpha',agents:[agent],claims:[],messages:[bare,minimal],totalMessages:2,pendingDeliveries:2,pendingByAgent:{a:0},cursor:8}});
 await page.flush();
 for(const message of [minimal,bare]){
  const summary=plain(page.sandbox.receiptSummary(message));
  assert.equal(summary.rows[0].state,'stored');
  assert.equal(summary.rows[0].reason,'no-transport-markers');
  assert.equal(summary.counts.stored,1);
  assert.equal(summary.counts.acked+summary.counts.accepted+summary.counts.notified+summary.counts.attempted+summary.counts.missing+summary.counts.stored,summary.counts.recipients);
 }
 const summaries=findAll(page.$('messages'),el=>el.tag==='summary').map(textOf);
 assert.ok(summaries.includes('Delivery · 1 recipients · 0 acked · 0 accepted · 0 notified · 0 attempted · 0 missing · 1 stored'));
});
test('reply threads link parents and replies for navigation inside the loaded window',async()=>{
 const parent={messageId:'parent',cursor:2,from:'a',to:'b',body:'Root',createdAt:T[0],recipients:['b'],ackedBy:['b'],notified:[]};
 const child={messageId:'child',cursor:3,from:'b',to:'a',replyTo:'parent',body:'Reply',createdAt:T[1],recipients:['a'],ackedBy:[],notified:[]};
 const orphan={messageId:'orphan',cursor:4,from:'a',to:'b',replyTo:'gone',body:'Late',createdAt:T[2],recipients:['b'],ackedBy:['b'],notified:[]};
 const page=boot({projects:projectsOf(4),snapshot:{project:'/work/alpha',agents:[agent],claims:[],messages:[orphan,child,parent],totalMessages:4,pendingDeliveries:1,pendingByAgent:{a:0},cursor:4}});
 await page.flush();
 assert.deepEqual(plain(page.sandbox.threadView(child,[orphan,child,parent])),{parent:'parent',parentLoaded:true,replies:[]});
 assert.deepEqual(plain(page.sandbox.threadView(parent,[orphan,child,parent])),{parent:null,parentLoaded:false,replies:['child']});
 assert.deepEqual(plain(page.sandbox.threadView(orphan,[orphan,child,parent])),{parent:'gone',parentLoaded:false,replies:[]});
 assert.ok(findButton(page.$('messages'),'Reply to parent'));
 assert.ok(findButton(page.$('messages'),'child'));
 assert.ok(findAll(page.$('messages'),el=>el.tag==='span'&&el.textContent==='Reply to gone (not in this window)').length===1);
 assert.equal(findButton(page.$('messages'),'Reply to gone'),undefined);
 findButton(page.$('messages'),'child').listeners.click();
 const details=findAll(page.$('messages'),el=>el.tag==='details'&&el.dataset.message==='child')[0],row=findAll(page.$('messages'),el=>el.tag==='article'&&el.dataset.message==='child')[0];
 assert.equal(details.open,true);assert.equal(row.scrolled,true);
});
