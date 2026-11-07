'use strict';
// These tests exercise the assembled app's controls and persistence boundary.
// The summary source/model service and embedding runtime are replaced at their public seams.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'library_semantic_search.html'),'utf8');
const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].map(match=>({attributes:match[1],code:match[2]}));
const coreCode=scripts.find(script=>/root\.LibraryCore\s*=\s*api/.test(script.code)).code,context={module:{exports:{}},URL};vm.runInNewContext(coreCode,context);const C=context.module.exports;
const plain=value=>JSON.parse(JSON.stringify(value));
const unit=axis=>Array.from({length:384},(_,index)=>index===axis?1:0);
function book(id,title=id){return {id,title,author:'Author Example',isbn:'',fields:Object.fromEntries(C.FIELDS.map(field=>[field.id,{...C.emptyField(),text:field.id==='title'?title:''}])),chapters:[],searchSummary:C.emptySearchSummary()};}
function draft(b,text='A whole-book account of the evidence, methods, central argument, and distinctive concepts covered by this book.',kind='condensed'){
  return {...C.emptySearchSummary(),text,kind,sources:[{label:'Verified publisher',url:'https://publisher.example/'+b.id}],evidenceKey:C.summaryEvidenceKey(b),generationModel:kind==='published'?'':'fixture-local',generationVersion:C.SUMMARY_GENERATION_VERSION,generationCalls:1,evidenceBlocks:1};
}
function ready(b,text='The previous reliable canonical summary.'){
  b.searchSummary={...draft(b,text),vector:unit(1),modelKey:C.MODEL_KEY,tokenCount:60};return b;
}
function deferred(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
async function waitFor(predicate,message){for(let attempt=0;attempt<300;attempt++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail(message);}
async function harness(t,books,{limit=40,generationModel='fixture-local'}={}){
  if(process.env.LIBRARY_TEST_MODULE_DIR){t.skip('Interface tests use the assembled HTML.');return null;}
  const skill=process.env.LIBRARY_TEST_SKILL_DIR||path.join(os.homedir(),'.codex','skills','local-web-testing'),file=path.join(skill,'scripts','harness.mjs');
  if(!fs.existsSync(file)){t.skip('Install local-web-testing to exercise the interface.');return null;}
  const {createHarness}=await import(pathToFileURL(file).href),seed=JSON.parse(scripts.find(script=>/id="initial-data"/.test(script.attributes)).code);
  const snapshot={...seed,starterCatalog:false,books,generationModel,summaryLimit:limit};
  const mock='<script>LibrarySummary.create=function(){return {models:async function(){return typeof window.__summaryModels==="function"?window.__summaryModels():{models:[{name:"fixture-local"}],local:true,runtime:"Ollama",generationVersion:2};},prepare:function(book,options){return window.__summaryPrepare(book,options);},condense:function(book,text,options){return window.__summaryCondense(book,text,options);}};};</script>\n';
  const main=/<script>\(function\(\)\{\s*'use strict';\s*const C=LibraryCore/;
  assert.match(html,main,'The actual application script must be identified before inserting public-service mocks.');
  const fixture=html.replace(/(<script id="initial-data" type="application\/json">)[\s\S]*?(<\/script>)/,(_,open,close)=>open+JSON.stringify(snapshot).replace(/</g,'\\u003c')+close).replace(main,match=>mock+match);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'library-summary-ui-')),target=path.join(temp,'fixture.html');fs.writeFileSync(target,fixture,'utf8');let h;
  t.after(async()=>{if(h)await h.close();assert.equal(path.dirname(temp),os.tmpdir());assert.ok(path.basename(temp).startsWith('library-summary-ui-'));fs.rmSync(temp,{recursive:true,force:true});});
  h=await createHarness({target});assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
  const source=scripts.find(script=>/id="embedding-worker"/.test(script.attributes)),inert=h.document.createElement('script');inert.id='embedding-worker';inert.type='text/plain';inert.textContent=source.code;h.document.body.append(inert);
  h.window.__summaryPrepare=async b=>draft(b);h.window.__summaryCondense=async()=>{throw Error('Unexpected condensation');};
  const workerCalls=[];h.window.LibraryEmbeddingClient=class{async request(task,items,kind){workerCalls.push({task,items:plain(items),kind});return task==='count'?items.map(item=>({...item,tokens:120})):items.map(item=>({...item,vector:unit(0)}));}};
  const downloads=[];h.window.URL.createObjectURL=blob=>{downloads.push(blob);return 'blob:summary-ui-'+downloads.length;};h.window.URL.revokeObjectURL=()=>{};h.window.HTMLAnchorElement.prototype.click=()=>{};
  async function backup(){const before=downloads.length;h.click('#backup-btn');h.click('#export-backup');await waitFor(()=>downloads.length>before,'A full backup should be prepared. '+h.$('#export-status').textContent);h.$('#export-dialog').close();return JSON.parse(await downloads.at(-1).text());}
  async function build(){h.click('#build-btn');await waitFor(()=>h.$('#pause-btn').hidden,'The book batch should finish. '+h.$('#summary-run-report').textContent);}
  return Object.assign(h,{workerCalls,backup,build});
}

test('book batches embed each canonical summary once and never index chapters or legacy fields',async t=>{
  const a=book('first','First Book'),b=book('second','Second Book');a.fields.summary={text:'LEGACY_SUMMARY_MARKER',vector:unit(2),chunks:[{text:'LEGACY_SUMMARY_MARKER',vector:unit(2)}],modelKey:C.MODEL_KEY};a.fields.bibliography={text:'BIBLIOGRAPHY_MARKER'};
  a.chapters=[{id:'first:chapter:1',parentId:'first',title:'CHAPTER_TITLE_MARKER',fields:{summary:{text:'CHAPTER_SUMMARY_MARKER',vector:unit(3),chunks:[],modelKey:C.MODEL_KEY}}}];
  const h=await harness(t,[a,b],{limit:1});if(!h)return;const prepared=[];h.window.__summaryPrepare=async item=>{prepared.push(item.id);return draft(item,'Canonical summary for '+item.title);};
  await h.build();assert.deepEqual(prepared,['first']);let saved=await h.backup();assert.equal(C.summaryReady(saved.books[0]),true);assert.equal(C.summaryReady(saved.books[1]),false);
  await h.build();assert.deepEqual(prepared,['first','second']);saved=await h.backup();assert.ok(saved.books.every(C.summaryReady));
  assert.deepEqual(h.workerCalls.map(call=>call.task),['count','single','count','single']);
  assert.deepEqual(h.workerCalls.filter(call=>call.task==='single').map(call=>call.items[0].text),['First Book\nCanonical summary for First Book','Second Book\nCanonical summary for Second Book']);
  assert.doesNotMatch(JSON.stringify(h.workerCalls),/LEGACY_SUMMARY_MARKER|BIBLIOGRAPHY_MARKER|CHAPTER_TITLE_MARKER|CHAPTER_SUMMARY_MARKER/);
  assert.equal(saved.books[0].chapters.length,1);assert.equal(saved.books[0].chapters[0].fields.summary.text,'');assert.equal(h.$('#build-btn').disabled,true);assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});

test('an oversized summary is condensed before one embedding and retains synthesis provenance',async t=>{
  const b=book('oversized','Long Scientific Book'),h=await harness(t,[b]);if(!h)return;const source={label:'Book PDF evidence',url:'https://publisher.example/source'};const condensations=[];
  h.window.__summaryPrepare=async item=>({...draft(item,'OVERSIZED canonical synthesis','synthesized'),sources:[source]});
  h.window.__summaryCondense=async(item,text,options)=>{condensations.push({kind:item.searchSummary.kind,text,sources:plain(options.sources),target:options.targetTokens});return {...draft(item,'Concise canonical synthesis',item.searchSummary.kind),sources:options.sources};};
  h.window.LibraryEmbeddingClient=class{async request(task,items){h.workerCalls.push({task,items:plain(items)});return items.map(item=>task==='count'?{...item,tokens:item.text.includes('OVERSIZED')?701:240}:{...item,vector:unit(0)});}};
  await h.build();const saved=(await h.backup()).books[0];assert.equal(condensations.length,1);assert.equal(condensations[0].kind,'synthesized');assert.deepEqual(condensations[0].sources,[source]);assert.ok(condensations[0].target<C.MODEL.maxTokens);
  assert.equal(saved.searchSummary.kind,'synthesized');assert.deepEqual(saved.searchSummary.sources,[source]);assert.equal(saved.searchSummary.tokenCount,240);assert.deepEqual(h.workerCalls.map(call=>call.task),['count','count','single']);assert.equal(h.workerCalls.at(-1).items[0].text,'Long Scientific Book\nConcise canonical synthesis');assert.deepEqual(h.errors,[]);
});

test('a failed explicit rebuild preserves the previous usable summary and vector',async t=>{
  const b=ready(book('prior','Previously Indexed Book')),before=plain(b.searchSummary),h=await harness(t,[b]);if(!h)return;h.window.__summaryPrepare=async()=>{throw Error('Fixture local model unavailable');};
  h.click('#details [data-rebuild-summary]');await waitFor(()=>h.$('#pause-btn').hidden,'The failed explicit rebuild should settle.');const saved=(await h.backup()).books[0];
  assert.equal(saved.searchSummary.text,before.text);assert.deepEqual(saved.searchSummary.vector,before.vector);assert.equal(saved.searchSummary.modelKey,before.modelKey);assert.equal(C.summaryReady(saved),true);assert.match(saved.searchSummary.error,/Fixture local model unavailable/);assert.equal(h.workerCalls.length,0);assert.deepEqual(h.errors,[]);
});

test('Pause keeps the prepared book draft without committing a later embedding response',async t=>{
  const b=book('paused','Paused Book'),h=await harness(t,[b]);if(!h)return;const gate=deferred();t.after(()=>gate.resolve());let singleStarted=false;
  h.window.LibraryEmbeddingClient=class{async request(task,items){h.workerCalls.push({task,items:plain(items)});if(task==='count')return items.map(item=>({...item,tokens:120}));singleStarted=true;await gate.promise;return items.map(item=>({...item,vector:unit(0)}));}};
  h.click('#build-btn');await waitFor(()=>singleStarted,'The single-passage embedding should start.');h.click('#pause-btn');gate.resolve();await waitFor(()=>h.$('#pause-btn').hidden,'The paused worker response should settle.');
  const saved=(await h.backup()).books[0];assert.ok(saved.searchSummary.text,'The prepared draft remains available for resume.');assert.equal(saved.searchSummary.vector.length,0,'A response received after Pause must not become a completed embedding.');assert.equal(C.summaryReady(saved),false);assert.match(h.$('#summary-run-report').textContent,/Paused/);assert.deepEqual(h.errors,[]);
});

test('Pause during explicit regeneration keeps the prior usable summary intact',async t=>{
  const b=ready(book('paused-rebuild','Previously Indexed Book')),before=plain(b.searchSummary),h=await harness(t,[b]);if(!h)return;const gate=deferred();t.after(()=>gate.resolve());let preparing=false,capturedSignal;
  h.window.__summaryPrepare=async(item,options)=>{preparing=true;capturedSignal=options.signal;await gate.promise;return draft(item,'A late replacement description.');};
  h.click('#details [data-rebuild-summary]');await waitFor(()=>preparing,'The explicit regeneration should start.');h.click('#pause-btn');assert.equal(capturedSignal.aborted,true);gate.resolve();await waitFor(()=>h.$('#pause-btn').hidden,'The cancelled generation should settle.');
  const saved=(await h.backup()).books[0];assert.equal(saved.searchSummary.text,before.text);assert.deepEqual(saved.searchSummary.vector,before.vector);assert.equal(C.summaryReady(saved),true);assert.equal(h.workerCalls.length,0);assert.deepEqual(h.errors,[]);
});

test('continuing a batch advances past an unchanged failed book',async t=>{
  const a=book('missing','Sparse Evidence Book'),b=book('usable','Useful Book'),h=await harness(t,[a,b],{limit:1});if(!h)return;const prepared=[];
  h.window.__summaryPrepare=async item=>{prepared.push(item.id);if(item.id==='missing')throw Error('Evidence is too sparse');return draft(item);};
  await h.build();let saved=await h.backup();assert.match(saved.books[0].searchSummary.error,/sparse/);assert.equal(C.summaryReady(saved.books[1]),false);
  await h.build();saved=await h.backup();assert.deepEqual(prepared,['missing','usable'],'A failed first book must not occupy every subsequent batch.');assert.equal(C.summaryReady(saved.books[1]),true);assert.match(saved.books[0].searchSummary.error,/sparse/);
  assert.equal(h.$('#summary-retry').disabled,false);h.window.__summaryPrepare=async item=>{prepared.push(item.id);return draft(item);};h.click('#summary-retry');await waitFor(()=>h.$('#pause-btn').hidden,'The requested retry should settle.');saved=await h.backup();assert.ok(saved.books.every(C.summaryReady));assert.deepEqual(prepared,['missing','usable','missing']);assert.equal(saved.books[0].searchSummary.error,'');assert.equal(h.$('#summary-retry').disabled,true);assert.deepEqual(h.errors,[]);
});

test('batch progress counts attempted books even when earlier books fail',async t=>{
  const books=[book('fail-one','First failing book'),book('fail-two','Second failing book'),book('success','Third useful book')],h=await harness(t,books);if(!h)return;const progress=[];
  h.window.__summaryPrepare=async item=>{progress.push(h.$('#status-title').textContent);if(item.id!=='success')throw Error('Fixture output budget reached');return draft(item);};
  await h.build();
  assert.match(progress[0],/1\s*\/\s*3/);assert.match(progress[1],/2\s*\/\s*3/);assert.match(progress[2],/3\s*\/\s*3/);
  const saved=await h.backup();assert.equal(saved.books.filter(C.summaryReady).length,1);assert.equal(saved.books.filter(b=>b.searchSummary.error).length,2);assert.deepEqual(h.errors,[]);
});

test('refreshing available models immediately enables books failed with a previous model',async t=>{
  const b=book('model-switch','Retry with Installed Model');b.searchSummary={...C.emptySearchSummary(),error:'Old model unavailable',errorEvidenceKey:C.summaryEvidenceKey(b),errorModel:'removed-model',errorGenerationVersion:C.SUMMARY_GENERATION_VERSION};
  const h=await harness(t,[b],{generationModel:'removed-model'});if(!h)return;
  assert.equal(h.$('#build-btn').disabled,true,'The unchanged failed model is initially skipped.');
  h.click('#model-refresh');await waitFor(()=>/connected/i.test(h.$('#model-connection').textContent),'The installed local model list should refresh.');
  assert.equal(h.$('#generation-model').value,'fixture-local');assert.equal(h.$('#build-btn').disabled,false,'Changing to an installed model must refresh pending eligibility immediately.');
  await h.build();const saved=(await h.backup()).books[0];assert.equal(C.summaryReady(saved),true);assert.equal(saved.searchSummary.error,'');assert.deepEqual(h.errors,[]);
});

test('the generation upgrade revisits legacy published copies and failed books in one batch',async t=>{
  const published=ready(book('published-copy','Legacy Published Copy'),'An unchanged copied publisher description.');
  Object.assign(published.searchSummary,{kind:'published',generationVersion:1,generationModel:'',generationCalls:0});
  const failed=book('old-failure','Previously Failed Long Book');failed.searchSummary={...C.emptySearchSummary(),error:'Too much data for the old generation path',errorEvidenceKey:C.summaryEvidenceKey(failed),errorModel:'fixture-local',errorGenerationVersion:1};
  const current=ready(book('current-summary','Current Generated Summary'));
  const h=await harness(t,[published,failed,current]);if(!h)return;const prepared=[];
  h.window.__summaryPrepare=async item=>{prepared.push(item.id);return draft(item,'Locally rewritten canonical summary for '+item.title);};
  assert.equal(h.$('#build-btn').disabled,false,'The recipe upgrade must make old copies and old failures eligible automatically.');
  await h.build();const saved=await h.backup();assert.deepEqual(prepared,['published-copy','old-failure']);assert.ok(saved.books.every(C.summaryCurrent));
  assert.equal(saved.books[0].searchSummary.kind,'condensed');assert.equal(saved.books[0].searchSummary.generationCalls,1);assert.notEqual(saved.books[0].searchSummary.text,published.searchSummary.text);
  assert.equal(saved.books[1].searchSummary.error,'');assert.equal(saved.books[2].searchSummary.text,current.searchSummary.text);
  assert.deepEqual(saved.summaryReport.map(item=>item.bookId),['published-copy','old-failure']);assert.ok(saved.summaryReport.every(item=>item.status==='indexed'&&item.generationCalls===1));assert.deepEqual(h.errors,[]);
});

test('an old copied draft is regenerated before its first vector is embedded',async t=>{
  const b=book('old-draft','Old Prepared Draft');b.searchSummary={...draft(b,'COPY_ONLY_DRAFT_MARKER','published'),generationVersion:1,generationCalls:0};
  const h=await harness(t,[b]);if(!h)return;let calls=0;h.window.__summaryPrepare=async item=>{calls++;return draft(item,'A new local model summary written from the source evidence.');};
  await h.build();const saved=(await h.backup()).books[0];assert.equal(calls,1,'A cached old copy cannot bypass the mandatory local generation step.');assert.equal(C.summaryCurrent(saved),true);assert.doesNotMatch(JSON.stringify(h.workerCalls),/COPY_ONLY_DRAFT_MARKER/);assert.deepEqual(h.errors,[]);
});

test('every batch result and structured failure remains visible and copyable',async t=>{
  const books=Array.from({length:7},(_,index)=>book('diagnostic-'+index,'Diagnostic Book '+index));books[0].fields.full_text={text:'FULLTEXT_DO_NOT_COPY_IN_DIAGNOSTICS'};const h=await harness(t,books);if(!h)return;
  h.window.__summaryPrepare=async item=>{if(item.id==='diagnostic-6')return draft(item);const error=Error('Local output reached its limit for '+item.title);error.code='OUTPUT_LIMIT';error.stage='generation';throw error;};
  await h.build();const saved=await h.backup();assert.equal(saved.summaryReport.length,7,'All failures must be retained, beyond the old four-message preview.');
  assert.equal(saved.summaryReport.filter(item=>item.status==='error').length,6);assert.equal(saved.summaryReport.filter(item=>item.status==='indexed').length,1);
  for(const result of saved.summaryReport.filter(item=>item.status==='error')){assert.equal(result.code,'OUTPUT_LIMIT');assert.equal(result.stage,'generation');assert.ok(result.finishedAt);assert.match(result.message,/Local output reached/);}
  assert.equal(h.document.querySelectorAll('#summary-report-results tr').length,7);assert.match(h.$('#summary-report-results').textContent,/Diagnostic Book 5/);
  h.click('#summary-copy-report');await waitFor(()=>h.$('#summary-report-text').value.includes('diagnostic-5'),'The full diagnostics should be copied or selected for manual copy.');
  const copied=JSON.parse(h.$('#summary-report-text').value),serialized=JSON.stringify(copied);for(const b of books)assert.ok(serialized.includes(b.id));assert.match(serialized,/OUTPUT_LIMIT/);assert.doesNotMatch(serialized,/FULLTEXT_DO_NOT_COPY_IN_DIAGNOSTICS/);assert.deepEqual(h.errors,[]);
});

test('an old running helper blocks generation until the refreshed helper advertises the current version',async t=>{
  const b=book('old-helper','Old Helper Compatibility Check');b.searchSummary={...C.emptySearchSummary(),error:'A previous generation attempt failed',errorEvidenceKey:C.summaryEvidenceKey(b),errorModel:'fixture-local',errorGenerationVersion:1};
  const h=await harness(t,[b]);if(!h)return;let prepared=0;h.window.__summaryPrepare=async item=>{prepared++;return draft(item);};
  h.window.__summaryModels=async()=>({models:[{name:'fixture-local'}],local:true,runtime:'Ollama'});
  h.click('#model-refresh');await waitFor(()=>/old generation code/i.test(h.$('#model-connection').textContent),'A helper without a generation version must be identified as stale.');
  assert.match(h.$('#model-connection').textContent,/Ctrl\+C/);assert.match(h.$('#model-connection').textContent,/Start Library Search\.cmd/);assert.equal(h.$('#build-btn').disabled,true);assert.equal(h.$('#summary-retry').disabled,true);
  h.click('#details [data-rebuild-summary]');await new Promise(resolve=>setTimeout(resolve,0));assert.equal(prepared,0,'A per-book rebuild must not bypass the helper compatibility guard.');assert.match(h.$('#notice').textContent,/Restart/);
  h.window.__summaryModels=async()=>({models:[{name:'fixture-local'}],local:true,runtime:'Ollama',generationVersion:C.SUMMARY_GENERATION_VERSION});
  h.click('#model-refresh');await waitFor(()=>/Ollama connected/i.test(h.$('#model-connection').textContent),'Restarted helper support should be detected.');
  assert.equal(h.$('#build-btn').disabled,false);assert.equal(h.$('#summary-retry').disabled,false);await h.build();assert.equal(prepared,1);assert.equal(C.summaryCurrent((await h.backup()).books[0]),true);assert.deepEqual(h.errors,[]);
});
