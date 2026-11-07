'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {pathToFileURL}=require('node:url');
const html=fs.readFileSync(path.join(__dirname,'..','library_semantic_search.html'),'utf8');
const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].map(match=>match[2]);
function load(name,extra={}){
  const code=scripts.find(code=>new RegExp('root\\.'+name+'\\s*=\\s*api').test(code));assert.ok(code,'Missing '+name);
  const context={module:{exports:{}},URL,URLSearchParams,AbortController,setTimeout,clearTimeout,...extra};vm.runInNewContext(code,context);return context.module.exports;
}
const C=load('LibraryCore'),I=load('LibraryISBN',{LibraryCore:C}),S=load('LibrarySources',{LibraryCore:C,LibraryISBN:I}),M=load('LibrarySummary');
const prose='This book examines the relationship between human memory and the stories people tell about their lives. It describes experimental studies of recall, explains how social contexts shape remembered experience, and considers how people revise their accounts as circumstances change. The author connects psychological research with examples from everyday conversation, showing how personal identity emerges through repeated acts of interpretation and reconstruction.';
const rewritten='Memory and Stories explains how remembering and storytelling shape personal identity. Drawing on recall experiments and everyday conversations, the book examines how social settings influence memories and how people reinterpret their past as their circumstances change. Its focus is the ongoing reconstruction of lived experience through narrative.';
const longProse=Array.from({length:4},()=>prose).join('\n\n');
function book(overrides={}){return {id:'b1',title:'Memory and Stories',author:'A. Author',isbn:'9780140328721',fields:Object.fromEntries(C.FIELDS.map(field=>[field.id,{...C.emptyField(),text:field.id==='title'?'Memory and Stories':''}])),chapters:[],...overrides};}
function setup({get=async()=>({}),fetch=async()=>json({text:rewritten,model:'local-model'}),extra={}}={}){
  const requests=[],Fake=class {async get(url,signal,text){requests.push({url,text});if(signal?.aborted){const error=Error('stopped');error.name='AbortError';throw error;}return get(url,signal,text);}};
  const summary=load('LibrarySummary',extra).create({C,I,S:{...S,Client:Fake},fetchImpl:fetch});return {summary,requests};
}
function json(data,status=200){return {ok:status>=200&&status<300,status,json:async()=>data};}

test('descriptive prose is isolated from contents, references, and promotional lines',()=>{
  assert.equal(M.description(prose+'\n\nTable of contents:\n1. Memory\n2. Narrative\n\nReferences:\nCitation'),prose);
  assert.equal(M.description('Winner of the Example Award\n'+prose),prose);
  assert.equal(M.description('Book description\n'+prose+'\nContents: 1. Memory 2. Narrative'),prose);
});
test('a short attributed description is rewritten by the local model rather than copied',async()=>{
  const b=book();b.fields.summary={text:prose+'\n\nTable of contents:\nMemory\nStories',provider:'Library of Congress',sourceURL:'https://catalog.loc.gov/record/1'};
  const calls=[],{summary,requests}=setup({fetch:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return json({text:rewritten,model:'local-model'});}});const result=await summary.prepare(b,{model:'local-model'});
  assert.equal(result.text,rewritten);assert.notEqual(result.text,prose);assert.equal(result.kind,'condensed');assert.equal(result.sources[0].url,'https://catalog.loc.gov/record/1');assert.equal(result.evidenceKey,C.summaryEvidenceKey(b));assert.equal(requests.length,0);assert.equal(result.vector.length,0);
  assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/library-generate');assert.equal(calls[0].body.mode,'condense');assert.equal(calls[0].body.evidence,prose);assert.equal(result.generationVersion,2);assert.equal(result.generationCalls,1);assert.equal(result.evidenceBlocks,1);
});
test('descriptions from a different ISBN cannot become the book summary',async()=>{
  const {summary}=setup({get:async url=>url.includes('googleapis')?{items:[{id:'wrong',volumeInfo:{description:prose,industryIdentifiers:[{identifier:'9780262621632'}]}}]}:{}});
  await assert.rejects(summary.prepare(book()),error=>error.code==='EVIDENCE_SPARSE');
});
test('publisher provenance remains usable when a provider label is missing',async()=>{
  const b=book();b.fields.summary={text:prose,sourceURL:'https://press.princeton.edu/books/book'};
  const {summary,requests}=setup();const result=await summary.prepare(b,{model:'local-model'});assert.equal(result.kind,'condensed');assert.equal(result.text,rewritten);assert.equal(requests.length,0);assert.equal(result.sources[0].url,'https://press.princeton.edu/books/book');
});
test('a verified online Google Books description retains its source URL',async()=>{
  const {summary,requests}=setup({get:async url=>url.includes('googleapis')?{items:[{id:'matched',volumeInfo:{title:'Memory and Stories',description:prose,industryIdentifiers:[{identifier:'0140328726'}]}}]}:{}});
  const result=await summary.prepare(book(),{model:'local-model'});assert.equal(result.text,rewritten);assert.equal(result.kind,'condensed');assert.match(result.sources[0].url,/books.google.com\/books\?id=matched/);assert.equal(requests.length,2);
});
test('long published descriptions are condensed only through the local helper',async()=>{
  const calls=[],b=book();b.fields.summary={text:longProse,provider:'Google Books',sourceURL:'https://books.google.com/books?id=long'};
  const {summary}=setup({fetch:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return json({text:prose,model:'local-model'});}});
  const result=await summary.prepare(b,{model:'local-model'});
  assert.equal(result.kind,'condensed');assert.equal(result.generationModel,'local-model');assert.equal(calls.length,1);assert.equal(calls[0].url,'/api/library-generate');assert.equal(calls[0].body.mode,'condense');assert.equal(calls[0].body.evidence,longProse);
});
test('fallback generation uses book evidence and excludes chapter and reference text',async()=>{
  const calls=[],b=book({isbn:'',chapters:[{title:'Secret chapter',fields:{summary:{text:'CHAPTER_ONLY_EVIDENCE'}}}]});
  b.fields.full_text={text:longProse,source:'Local PDF'};b.fields.bibliography={text:'BIBLIOGRAPHY_ONLY_EVIDENCE'};
  const {summary}=setup({fetch:async(url,options)=>{calls.push({url,body:JSON.parse(options.body)});return json({text:prose,model:'local-model'});}});
  const result=await summary.prepare(b,{model:'local-model'});assert.equal(result.kind,'synthesized');assert.equal(calls[0].body.mode,'synthesize');assert.match(calls[0].body.evidence,/Extract from this book/);assert.doesNotMatch(calls[0].body.evidence,/CHAPTER_ONLY_EVIDENCE|BIBLIOGRAPHY_ONLY_EVIDENCE/);
});
test('missing model and insufficient evidence have actionable outcomes',async()=>{
  const b=book({isbn:''});b.fields.summary={text:longProse,provider:'Library of Congress'};
  const {summary}=setup();await assert.rejects(summary.prepare(b),/Select an installed local model/);
  const sparse=book({isbn:''});sparse.fields.subjects={text:'Psychology; memory'};await assert.rejects(summary.prepare(sparse,{model:'local-model'}),error=>error.code==='EVIDENCE_SPARSE');
  const {summary:abstaining}=setup({fetch:async()=>json({text:'',model:'local-model',insufficient:true})});await assert.rejects(abstaining.prepare(b,{model:'local-model'}),error=>error.code==='EVIDENCE_SPARSE');
  const {summary:flagged}=setup({fetch:async()=>json({text:prose,model:'local-model',insufficient:true})});await assert.rejects(flagged.prepare(b,{model:'local-model'}),error=>error.code==='EVIDENCE_SPARSE');
});
test('chapters and cancelled requests never reach a generation service',async()=>{
  const {summary,requests}=setup();await assert.rejects(summary.prepare(book({parentId:'parent'})),/informational only/);
  const controller=new AbortController();controller.abort();await assert.rejects(summary.prepare(book(),{signal:controller.signal}),error=>error.name==='AbortError');assert.equal(requests.length,0);
});
test('local model discovery preserves runtime status and normalizes model names',async()=>{
  const {summary}=setup({fetch:async url=>{assert.equal(url,'/api/library-models');return json({models:['model-a',{name:'model-b',size:100}],runtime:'Ollama',local:true});}});
  const result=await summary.models();assert.equal(result.local,true);assert.deepEqual(Array.from(result.models,model=>model.name),['model-a','model-b']);
});
test('publisher HTML requires the correct ISBN and book heading before using a description',async()=>{
  const {Window}=await import(pathToFileURL('C:/Users/andre/.codex/skills/local-web-testing/runtime/node_modules/happy-dom/lib/index.js').href),window=new Window();
  try{const module=load('LibrarySummary',{DOMParser:window.DOMParser}),page='<html><body><h1>Memory and Stories</h1><p>ISBN: 9780140328721</p><div id="description">'+prose+'</div></body></html>';
    assert.equal(module.publisherDescription(page,'9780140328721','Memory and Stories',I),prose);
    assert.equal(module.publisherDescription(page,'9780262621632','Memory and Stories',I),null);
    assert.equal(module.publisherDescription(page,'9780140328721','Unrelated Book',I),null);
  }finally{await window.happyDOM.abort();}
});
test('MIT Press discovery tries the title URL and retains verified publisher provenance',async()=>{
  const {Window}=await import(pathToFileURL('C:/Users/andre/.codex/skills/local-web-testing/runtime/node_modules/happy-dom/lib/index.js').href),window=new Window();
  try{
    const b=book({title:'Memory and Stories: A Study',isbn:'9780262621632'});b.fields.summary={text:prose,provider:'Library of Congress'};
    const {summary,requests}=setup({extra:{DOMParser:window.DOMParser},get:async url=>{if(url==='https://mitpress.mit.edu/9780262621632/')throw Error('HTTP 404');return '<html><body><h1>Memory and Stories</h1><p>ISBN: 9780262621632</p><div id="description">'+prose+'</div></body></html>';}});
    const result=await summary.prepare(b,{model:'local-model'});assert.equal(result.kind,'condensed');assert.equal(result.text,rewritten);assert.match(result.sources[0].label,/MIT Press/);assert.equal(result.sources[0].url,'https://mitpress.mit.edu/9780262621632/memory-and-stories/');assert.equal(requests.length,2);
  }finally{await window.happyDOM.abort();}
});

test('long book evidence is condensed in bounded blocks including evidence beyond the old cutoff',async()=>{
  const calls=[],b=book({isbn:''});b.fields.full_text={text:'BEGINNING_SCOPE\n\n'+Array.from({length:70},(_,i)=>'Evidence section '+i+'. '+prose).join('\n\n')+'\n\nLATE_DISTINCTIVE_APPROACH. '+prose,source:'Local book PDF'};
  const {summary}=setup({fetch:async(url,options)=>{const body=JSON.parse(options.body);calls.push(body);return json({text:rewritten,model:'local-model'});}});
  const result=await summary.prepare(b,{model:'local-model'});
  assert.equal(result.kind,'synthesized');assert.ok(calls.length>2);assert.ok(calls.every(body=>body.evidence.length<=6000));
  assert.ok(calls.some(body=>body.evidence.includes('LATE_DISTINCTIVE_APPROACH')),'Late evidence must reach a local generation request.');
  assert.ok(calls.some(body=>body.evidence.includes('BEGINNING_SCOPE')));assert.match(calls.at(-1).evidence,/Book evidence/);assert.equal(result.generationCalls,calls.length);assert.ok(result.evidenceBlocks>1);assert.equal(result.text,rewritten);
});

test('very long book text uses distributed excerpts with a visible coverage warning',async()=>{
  const calls=[],b=book({isbn:''});b.fields.full_text={text:'BEGINNING_SCOPE\n\n'+Array.from({length:400},(_,i)=>'Evidence section '+i+'. '+prose).join('\n\n')+'\n\nFINAL_SCOPE. '+prose,source:'Large book PDF'};
  const {summary}=setup({fetch:async(url,options)=>{calls.push(JSON.parse(options.body));return json({text:rewritten,model:'local-model'});}});
  const result=await summary.prepare(b,{model:'local-model'});
  assert.ok(calls.some(body=>body.evidence.includes('BEGINNING_SCOPE')));assert.ok(calls.some(body=>body.evidence.includes('FINAL_SCOPE')));assert.equal(result.evidenceBlocks,12);assert.ok(result.warnings.some(warning=>/sampled across the document/.test(warning)));assert.ok(calls.every(body=>body.evidence.length<=6000));assert.ok(calls.length<=16,'A very long book must not trigger hundreds of model calls.');
});

test('a context-capacity failure is recovered by reducing smaller evidence blocks',async()=>{
  const calls=[],b=book({isbn:''});b.fields.summary={text:Array.from({length:8},()=>prose).join('\n\n'),provider:'Publisher'};
  const {summary}=setup({fetch:async(url,options)=>{const body=JSON.parse(options.body);calls.push(body);return calls.length===1?json({error:'Context window exceeded',code:'MODEL_CONTEXT_LIMIT',details:{stage:'generation'}},422):json({text:rewritten,model:'local-model'});}});
  const result=await summary.prepare(b,{model:'local-model'});
  assert.ok(calls.length>=4);assert.ok(calls[0].evidence.length>3000);assert.ok(calls.slice(1).every(body=>body.evidence.length<=3000));assert.equal(result.text,rewritten);assert.equal(result.generationCalls,calls.length);assert.ok(result.warnings.some(warning=>/retried automatically/.test(warning)));
});

test('model failures retain stage diagnostics and do not masquerade as missing book evidence',async()=>{
  const b=book({isbn:''});b.fields.summary={text:prose,provider:'Publisher'};let calls=0;
  const {summary}=setup({fetch:async()=>{calls++;return json({error:'Ollama is unavailable',code:'MODEL_UNAVAILABLE',details:{stage:'generation',attempts:1}},503);}});
  await assert.rejects(summary.prepare(b,{model:'local-model'}),error=>error.code==='MODEL_UNAVAILABLE'&&error.stage==='generation'&&error.details.attempts===1&&error.generationCalls===1);assert.equal(calls,1);
});

test('concise valid generated summaries need not exceed an arbitrary thirty-word minimum',async()=>{
  const b=book({isbn:''});b.fields.summary={text:prose,provider:'Publisher'};
  const concise='The book examines how remembering, storytelling, and changing social contexts shape personal identity, drawing on recall experiments and everyday conversation.';
  const {summary}=setup({fetch:async()=>json({text:concise,model:'local-model'})});const result=await summary.prepare(b,{model:'local-model'});assert.equal(result.text,concise);assert.equal(result.generationCalls,1);
});

test('generation telemetry counts model attempts inside the local helper',async()=>{
  const b=book({isbn:''});b.fields.summary={text:prose,provider:'Publisher'};
  const {summary}=setup({fetch:async()=>json({text:rewritten,model:'local-model',generation:{attempts:2}})});const result=await summary.prepare(b,{model:'local-model'});assert.equal(result.generationCalls,2);
  const {summary:failed}=setup({fetch:async()=>json({error:'No local model was loaded',code:'MODEL_UNAVAILABLE',details:{stage:'generation',attempts:0}},503)});
  await assert.rejects(failed.prepare(b,{model:'local-model'}),error=>error.generationCalls===0&&error.code==='MODEL_UNAVAILABLE');
});
