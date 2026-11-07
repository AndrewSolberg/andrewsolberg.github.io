'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const os=require('node:os');
const {pathToFileURL}=require('node:url');

const root=path.resolve(__dirname,'..');
const html=fs.readFileSync(path.join(root,'library_semantic_search.html'),'utf8');
const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].map(match=>({attributes:match[1],code:match[2]}));
function load(name){
  const fromWork=name==='LibrarySources'&&process.env.LIBRARY_TEST_MODULE_DIR;
  const code=fromWork?fs.readFileSync(path.join(root,process.env.LIBRARY_TEST_MODULE_DIR,'sources.js'),'utf8'):scripts.find(script=>new RegExp('root\\.'+name+'\\s*=\\s*api').test(script.code))?.code;
  assert.ok(code,'Missing '+name);
  const context={module:{exports:{}},URL,URLSearchParams,AbortController,setTimeout,clearTimeout,console};
  vm.runInNewContext(code,context,{filename:name+'.js',timeout:5000});return context.module.exports;
}
const I=load('LibraryISBN');
const ISBN='9780262621632';
const clone=value=>JSON.parse(JSON.stringify(value));
const json=data=>({ok:true,status:200,headers:new Map(),json:async()=>data});
function deferred(){let resolve,reject;const promise=new Promise((ok,no)=>{resolve=ok;reject=no;});return {promise,resolve,reject};}
async function waitFor(condition,message){for(let attempt=0;attempt<300;attempt++){if(condition())return;await new Promise(resolve=>setTimeout(resolve,2));}assert.fail(message);}
const googleData=()=>({items:[{id:'google-fixture',volumeInfo:{title:'Preferred Google title',description:'Google summary',industryIdentifiers:[{identifier:ISBN}]}}]});
const hathiData=()=>({records:{record:{recordURL:'https://catalog.hathitrust.org/Record/fixture',titles:['Hathi title'],isbns:[ISBN]}}});

test('different providers start together and emit usable results before a slower provider finishes',async t=>{
  const S=load('LibrarySources'),google=deferred(),hathi=deferred(),events=[],started=[],controller=new AbortController();
  t.after(()=>{controller.abort();google.resolve(json(googleData()));hathi.resolve(json(hathiData()));});
  const client=new S.Client({interval:0,fetchImpl:async url=>{const source=String(url).includes('googleapis')?'Google Books':'HathiTrust';started.push(source);return source==='Google Books'?google.promise:hathi.promise;}});
  let settled=false;
  const pending=client.lookup(ISBN,{I,archiveEnabled:false,googleEnabled:true,googleKey:'fixture-key',hathiEnabled:true,signal:controller.signal,onResult:(status,partial)=>events.push({status,partial})}).finally(()=>{settled=true;});
  await waitFor(()=>started.length===2,'Both providers must start while neither response is available.');
  assert.deepEqual([...started].sort(),['Google Books','HathiTrust']);
  hathi.resolve(json(hathiData()));
  await waitFor(()=>events.length===1,'The first source must be emitted before the slow source returns.');
  assert.equal(events[0].status.source,'HathiTrust');assert.equal(events[0].status.status,'matched');
  assert.equal(events[0].partial.fields.title.text,'Hathi title');assert.equal(settled,false);
  google.resolve(json(googleData()));
  const result=await pending;
  assert.deepEqual(events.map(event=>event.status.source),['HathiTrust','Google Books']);
  assert.equal(result.fields.title.text,'Preferred Google title','Configured provider precedence must not depend on network timing.');
  assert.deepEqual(clone(result.statuses.map(status=>status.source)),['Google Books','HathiTrust']);
  assert.equal(events[0].partial.statuses.length,1,'Earlier partial snapshots must not change after later replies.');
});

test('failure callbacks arrive promptly while successful providers continue independently',async t=>{
  const S=load('LibrarySources'),google=deferred(),hathi=deferred(),events=[],controller=new AbortController();
  t.after(()=>{controller.abort();google.resolve(json(googleData()));hathi.resolve(json(hathiData()));});
  const client=new S.Client({interval:0,fetchImpl:async url=>String(url).includes('googleapis')?google.promise:hathi.promise});
  const pending=client.lookup(ISBN,{I,archiveEnabled:false,googleEnabled:true,googleKey:'private-fixture-key',hathiEnabled:true,signal:controller.signal,onResult:(status,partial)=>events.push({status,partial})});
  google.reject(Error('Failure involving private-fixture-key'));
  await waitFor(()=>events.length===1,'A failed source should be reported without awaiting the remaining source.');
  assert.equal(events[0].status.status,'error');assert.doesNotMatch(JSON.stringify(events),/private-fixture-key/);
  hathi.resolve(json(hathiData()));
  const result=await pending;assert.equal(result.fields.title.text,'Hathi title');assert.equal(events.length,2);
});

test('one provider request stays active through response parsing while other hosts overlap',async t=>{
  const S=load('LibrarySources'),bodyA=deferred(),bodyB=deferred(),bodyOther=deferred(),controller=new AbortController(),started=[];
  t.after(()=>{controller.abort();bodyA.resolve({id:'a'});bodyB.resolve({id:'b'});bodyOther.resolve({id:'other'});});
  const client=new S.Client({interval:0,fetchImpl:async url=>{const name=new URL(url).searchParams.get('fixture');started.push(name);return {ok:true,status:200,headers:new Map(),json:()=>({a:bodyA,b:bodyB,other:bodyOther})[name].promise};}});
  const first=client.get('https://api.crossref.org/works?fixture=a',controller.signal);
  const second=client.get('https://api.crossref.org/works?fixture=b',controller.signal);
  const other=client.get('https://catalog.hathitrust.org/api/volumes/full/isbn/'+ISBN+'.json?fixture=other',controller.signal);
  await waitFor(()=>started.includes('a')&&started.includes('other'),'Different provider hosts must overlap.');
  assert.equal(started.includes('b'),false,'A second request to the same provider must wait for the first body.');
  bodyOther.resolve({id:'other'});assert.equal((await other).id,'other');
  assert.equal(started.includes('b'),false);
  bodyA.resolve({id:'a'});assert.equal((await first).id,'a');
  await waitFor(()=>started.includes('b'),'The second provider request must start after the first response has been consumed.');
  bodyB.resolve({id:'b'});assert.equal((await second).id,'b');
});

test('same-host rate spacing is preserved when requests are queued concurrently',async()=>{
  const S=load('LibrarySources'),starts=[],sleeps=[];let clock=1000;
  const client=new S.Client({interval:1100,now:()=>clock,sleep:async ms=>{sleeps.push(ms);clock+=ms;},fetchImpl:async()=>{starts.push(clock);return json({ok:true});}});
  await Promise.all([1,2,3].map(id=>client.get('https://api.crossref.org/works?fixture='+id)));
  assert.equal(starts.length,3);
  assert.ok(starts[1]-starts[0]>=1100,JSON.stringify({starts,sleeps}));
  assert.ok(starts[2]-starts[1]>=1100,JSON.stringify({starts,sleeps}));
});

test('queued cancellation prevents a same-host fetch from starting',async t=>{
  const S=load('LibrarySources'),firstBody=deferred(),firstController=new AbortController(),queuedController=new AbortController(),calls=[];
  t.after(()=>{firstController.abort();queuedController.abort();firstBody.resolve({done:true});});
  const client=new S.Client({interval:0,fetchImpl:async url=>{calls.push(String(url));return {ok:true,status:200,headers:new Map(),json:()=>firstBody.promise};}});
  const first=client.get('https://api.crossref.org/works?first=1',firstController.signal);
  const second=client.get('https://api.crossref.org/works?second=1',queuedController.signal);
  const secondRejected=assert.rejects(second,/stop|abort|cancel/i);
  await waitFor(()=>calls.length===1,'First request should start.');queuedController.abort();await secondRejected;
  firstBody.resolve({done:true});await first;
  assert.equal(calls.length,1,'The cancelled queued request must never reach fetch.');
});

test('stopping a parallel lookup returns completed metadata and suppresses late source callbacks',async t=>{
  const S=load('LibrarySources'),events=[],controller=new AbortController(),hathi=deferred(),started=[];
  t.after(()=>{controller.abort();hathi.resolve(json(hathiData()));});
  const client=new S.Client({interval:0,fetchImpl:async(url,{signal})=>{
    const name=String(url).includes('googleapis')?'Google Books':'HathiTrust';started.push(name);
    if(name==='Google Books')return json(googleData());
    return Promise.race([hathi.promise,new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{const error=Error('Aborted fixture');error.name='AbortError';reject(error);},{once:true}))]);
  }});
  const pending=client.lookup(ISBN,{I,archiveEnabled:false,googleEnabled:true,googleKey:'fixture-key',hathiEnabled:true,signal:controller.signal,onResult:(status,partial)=>events.push({status,partial})});
  let failure;const captured=pending.catch(error=>{failure=error;});
  await waitFor(()=>events.length===1&&started.length===2,'A successful provider and another active provider are required before stopping.');
  controller.abort();await captured;
  assert.match(failure?.message||'',/stop|abort|cancel/i);assert.ok(failure.partialResults,'Completed metadata must be available to the caller after Stop.');
  assert.equal(failure.partialResults.fields.title.text,'Preferred Google title');
  assert.deepEqual(clone(failure.partialResults.statuses.map(status=>status.source)),['Google Books']);
  hathi.resolve(json(hathiData()));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(events.length,1,'No source callback may be emitted after cancellation.');
});

async function uiHarness(t){
  if(process.env.LIBRARY_TEST_MODULE_DIR){t.skip('Interface checks use the assembled HTML.');return null;}
  const skill=process.env.LIBRARY_TEST_SKILL_DIR||path.join(os.homedir(),'.codex','skills','local-web-testing');
  const harnessFile=path.join(skill,'scripts','harness.mjs');
  if(!fs.existsSync(harnessFile)){t.skip('Install local-web-testing to exercise the interface.');return null;}
  const {createHarness}=await import(pathToFileURL(harnessFile).href);
  const h=await createHarness({target:path.join(root,'library_semantic_search.html')});
  t.after(()=>h.close());assert.deepEqual(h.errors,[]);
  h.window.LibrarySources.connection=async()=>({mode:'local',message:'Fixture local helper connected.'});
  return h;
}
function partialFixture(){return {fields:{title:{text:'Early Hathi title',source:'HathiTrust fixture'},summary:{text:'Early usable summary',source:'HathiTrust fixture'}},chapters:[],sources:[],warnings:[],statuses:[{source:'HathiTrust',status:'matched',fields:2,chapters:0,message:'2 fields available.'}]};}

test('metadata review displays early results read-only while another provider is pending',async t=>{
  const h=await uiHarness(t);if(!h)return;const remaining=deferred(),partial=partialFixture();
  h.window.LibrarySources.Client=class{async lookup(isbn,options){
    options.onResult(partial.statuses[0],partial);await remaining.promise;
    const final={...partial,statuses:[...partial.statuses,{source:'Crossref',status:'not_found',fields:0,chapters:0,message:'No edition match.'}]};
    options.onResult(final.statuses[1],final);return final;
  }};
  t.after(()=>remaining.resolve());
  h.click('#pdf-btn');h.$('#material-isbn').value=ISBN;h.click('#material-lookup');
  await waitFor(()=>h.$('#material-results .source-matched'),'The early source result should appear while lookup is active.');
  assert.equal(h.$('#material-stop').hidden,false);assert.equal(h.$('#material-apply').disabled,true);
  assert.match(h.$('#material-review').textContent,/Early Hathi title/);
  assert.ok([...h.$('#material-review').querySelectorAll('textarea')].every(input=>input.readOnly||input.disabled),'Provisional source text must remain uneditable until all providers finish.');
  remaining.resolve();
  await waitFor(()=>h.$('#material-stop').hidden,'Lookup should finish after the last provider responds.');
  assert.ok(h.$('#material-results .source-not_found'));assert.equal(h.$('#material-apply').disabled,false);
  assert.ok([...h.$('#material-review').querySelectorAll('textarea')].every(input=>!input.readOnly&&!input.disabled),'Final review text should be editable.');
  assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});

test('Stop keeps completed provider fields available for review without waiting for slow sources',async t=>{
  const h=await uiHarness(t);if(!h)return;const partial=partialFixture();
  h.window.LibrarySources.Client=class{async lookup(isbn,options){
    options.onResult(partial.statuses[0],partial);
    await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{const error=Error('Lookup stopped.');error.name='AbortError';error.partialResults=partial;reject(error);},{once:true}));
  }};
  h.click('#pdf-btn');h.$('#material-isbn').value=ISBN;h.click('#material-lookup');
  await waitFor(()=>h.$('#material-results .source-matched'),'A source should complete before Stop.');
  h.click('#material-stop');await waitFor(()=>h.$('#material-stop').hidden,'Stop should finish without a delayed provider response.');
  assert.equal(h.$('#material-apply').disabled,false);assert.match(h.$('#material-review').textContent,/Early usable summary/);
  assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});

test('bulk results stream before Open Library finishes and survive its later failure',async t=>{
  const h=await uiHarness(t);if(!h)return;const openLibrary=deferred(),extras=deferred(),partial=partialFixture(),started=[];
  t.after(()=>{openLibrary.reject(Error('Fixture Open Library failure'));extras.resolve();});
  h.window.LibraryISBN.LookupClient=class{async lookup(){started.push('Open Library');return openLibrary.promise;}};
  h.window.LibrarySources.Client=class{async lookup(isbn,options){started.push('Extra sources');options.onResult(partial.statuses[0],partial);await extras.promise;return partial;}};
  h.click('#isbn-btn');h.$('#isbn-input').value=ISBN;h.click('#isbn-fetch');
  await waitFor(()=>started.includes('Open Library')&&started.includes('Extra sources'),'Extra-source lookups must start without awaiting Open Library.');
  await waitFor(()=>/HathiTrust/.test(h.$('#isbn-report').textContent),'A completed provider should appear in the report before the Open Library batch settles.');
  assert.match(h.$('#isbn-report').textContent,/Matched/);assert.equal(h.$('#isbn-fetch').disabled,true);
  extras.resolve();openLibrary.reject(Error('Fixture Open Library failure'));
  await waitFor(()=>!h.$('#isbn-fetch').disabled,'The lookup should finish after Open Library fails.');
  assert.match(h.$('#isbn-report').textContent,/Early Hathi title/);assert.match(h.$('#isbn-report').textContent,/Found/);
  assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});

test('bulk supplementary lookups keep at most three ISBNs active and refill finished slots',async t=>{
  const h=await uiHarness(t);if(!h)return;const gates=new Map(),started=[];let active=0,peak=0;
  const isbns=Array.from({length:6},(_,i)=>{const body='978000000'+String(i).padStart(3,'0'),sum=[...body].reduce((n,c,index)=>n+Number(c)*(index%2?3:1),0);return body+(10-sum%10)%10;});
  for(const isbn of isbns)gates.set(isbn,deferred());
  h.window.LibraryISBN.LookupClient=class{async lookup(batch){return batch.map(isbn=>({isbn,status:'not_found'}));}};
  h.window.LibrarySources.Client=class{async lookup(isbn){started.push(isbn);active++;peak=Math.max(peak,active);try{await gates.get(isbn).promise;return {fields:{title:{text:'Fixture '+isbn,source:'Fixture provider'}},chapters:[],sources:[],warnings:[],statuses:[]};}finally{active--;}}};
  h.click('#isbn-btn');h.$('#isbn-input').value=isbns.join('\n');h.click('#isbn-fetch');
  try{
    await waitFor(()=>started.length===3,'The ISBN worker pool should start three lookups.');
    assert.equal(active,3);assert.equal(peak,3);
    gates.get(started[0]).resolve();
    await waitFor(()=>started.length===4,'A free lookup slot should immediately start another ISBN.');
    assert.equal(active,3);assert.equal(peak,3);
    for(const gate of gates.values())gate.resolve();
    await waitFor(()=>!h.$('#isbn-fetch').disabled,'All six ISBN lookups should finish.');
    assert.equal(peak,3);assert.equal(started.length,6);
    assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
  }finally{for(const gate of gates.values())gate.resolve();}
});

test('bulk Stop saves completed metadata and marks matched books incomplete in backups and audit exports',async t=>{
  const h=await uiHarness(t);if(!h)return;const partial=partialFixture();let sourceOptions;
  partial.chapters=[{title:'Completed source chapter',summary:'Chapter metadata already returned.'}];partial.statuses[0].chapters=1;
  h.window.LibraryISBN.LookupClient=class{async lookup(batch,{signal}){
    await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{const error=Error('Open Library stopped.');error.name='AbortError';reject(error);},{once:true}));
  }};
  h.window.LibrarySources.Client=class{async lookup(isbn,options){
    sourceOptions=options;options.onResult(partial.statuses[0],partial);
    await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{const error=Error('Sources stopped.');error.name='AbortError';error.partialResults=partial;reject(error);},{once:true}));
  }};
  h.click('#isbn-btn');h.$('#isbn-input').value=ISBN;h.click('#isbn-fetch');
  await waitFor(()=>/HathiTrust/.test(h.$('#isbn-report').textContent),'Completed provider metadata should stream before Stop.');
  h.click('#isbn-stop');await waitFor(()=>!h.$('#isbn-fetch').disabled,'The stopped batch should settle promptly.');
  assert.match(h.$('#isbn-report').textContent,/Early Hathi title/);assert.match(h.$('#isbn-report').textContent,/Found/);assert.match(h.$('#isbn-report').textContent,/incomplete/);
  sourceOptions.onResult({source:'Late provider',status:'not_found',fields:0,chapters:0,message:'Should be ignored.'},{fields:{},chapters:[],sources:[],warnings:[],statuses:[]});
  assert.doesNotMatch(h.$('#isbn-report').textContent,/Late provider/,'Late callbacks cannot change a stopped report.');
  const blobs=[];h.window.URL.createObjectURL=blob=>{blobs.push(blob);return 'blob:stopped-backup-'+blobs.length;};h.window.URL.revokeObjectURL=()=>{};
  h.click('#isbn-export-report');
  await waitFor(()=>!h.$('#export-file-controls').hidden&&blobs.length===1,'Source report should remain exportable after Stop.');
  const report=JSON.parse(h.$('#export-text').value);assert.equal(report.incomplete,1);assert.equal(report.sources.find(row=>row.source==='HathiTrust').matched,1);
  h.click('#export-backup');
  await waitFor(()=>!h.$('#export-file-controls').hidden&&blobs.length===2,'The saved partial catalog should be available as a full backup.');
  const backup=JSON.parse(await blobs.at(-1).text());
  assert.equal(backup.books[0].title,'Early Hathi title');assert.equal(backup.books[0].fields.summary.text,'Early usable summary');assert.equal(backup.books[0].chapters[0].title,'Completed source chapter');
  assert.equal(backup.isbnReport[0].status,'found');assert.equal(backup.isbnReport[0].incomplete,true);
  assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});

