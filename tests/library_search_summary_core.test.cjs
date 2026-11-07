'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const html=fs.readFileSync(path.join(__dirname,'..','library_semantic_search.html'),'utf8');
const code=[...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].find(m=>/root\.LibraryCore\s*=\s*api/.test(m[1]))?.[1];
assert.ok(code,'The app must contain the actual LibraryCore module.');
const context={module:{exports:{}}};vm.runInNewContext(code,context);
const C=context.module.exports;
const unit=i=>Array.from({length:C.MODEL.dimensions},(_,j)=>i===j?1:0);
const plain=value=>JSON.parse(JSON.stringify(value));
function book(id='b1'){
  return {id,title:'Ecological systems',author:'Author Example',isbn:'9780140328721',fields:Object.fromEntries(C.FIELDS.map(f=>[f.id,C.emptyField()])),chapters:[]};
}
function indexSummary(b,index=0){
  b.searchSummary={...C.emptySearchSummary(),text:'An account of ecosystems, climate, and biodiversity.',kind:'published',sources:[{label:'Publisher',url:'https://publisher.example/book'}],tokenCount:24,evidenceKey:C.summaryEvidenceKey(b),generationModel:'',modelKey:C.MODEL_KEY,vector:unit(index)};
  return b;
}
function oldField(text,index=0){return {...C.emptyField(),text,source:'Legacy source',vector:unit(index),chunks:[{text,vector:unit(index)}],modelKey:C.MODEL_KEY};}

test('old copied summaries remain usable while a local rewrite is required and generation proof survives restore',()=>{
  const b=indexSummary(book());assert.equal(C.summaryReady(b),true);assert.equal(C.summaryCurrent(b),false);
  Object.assign(b.searchSummary,{kind:'condensed',generationModel:'qwen3:4b',generationVersion:C.SUMMARY_GENERATION_VERSION,generationCalls:2,evidenceBlocks:3,warnings:['Evidence reduced in smaller sections.']});
  assert.equal(C.summaryCurrent(b),true);const saved={format:'personal-library-search',version:2,books:[b]};C.validateSnapshot(saved);
  assert.equal(C.summaryCurrent(saved.books[0]),true);assert.equal(saved.books[0].searchSummary.generationCalls,2);assert.equal(saved.books[0].searchSummary.evidenceBlocks,3);assert.deepEqual(plain(saved.books[0].searchSummary.warnings),['Evidence reduced in smaller sections.']);
  saved.books[0].searchSummary.generationCalls=0;assert.equal(C.summaryCurrent(saved.books[0]),false,'A version stamp alone must not claim a local model was called.');
});

test('book ranking uses a single canonical summary vector and ignores old field weights',()=>{
  const first=book(),second=book('b2');
  first.fields.title=oldField(first.title,0);second.fields.title=oldField(second.title,1);
  indexSummary(first,1);indexSummary(second,0);
  const rows=C.rank([first,second],unit(1),{title:5,summary:0});
  assert.deepEqual(plain(rows.map(r=>[r.id,r.score])),[['b1',1],['b2',0]]);
  assert.deepEqual(plain(rows[0].scores),{summary:1});
  assert.equal(rows[0].activeFields,1);
});

test('legacy embeddings do not silently become canonical book scores',()=>{
  const b=book();b.fields.summary=oldField('Old catalog description');
  assert.equal(C.scoreBook(b,unit(0),{}).score,null);
  indexSummary(b);assert.equal(C.summaryReady(b),true);
  b.fields.subjects.text='New evidence';
  assert.equal(C.summaryReady(b),false,'Changed source evidence requires a refreshed summary.');
  assert.equal(C.scoreBook(b,unit(0),{}).score,null);
});

test('chapter metadata remains nested and never gets a summary or a vector',()=>{
  const b=book();
  const raw={title:'Climate',author:'Chapter Author',doi:'10.1234/chapter',pageStart:13,pageEnd:27,summary:'A supplied chapter abstract',full_text:'Long chapter text',fields:{title:oldField('Climate'),summary:oldField('Existing chapter summary'),bibliography:oldField('A citation')}};
  C.mergeChapters(b,[raw]);
  const chapter=b.chapters[0];
  assert.equal(chapter.author,'Chapter Author');assert.equal(chapter.doi,raw.doi);
  assert.equal(chapter.pageStart,13);assert.equal(chapter.pageEnd,27);
  assert.equal(chapter.fields.title.text,'Climate');
  for(const field of Object.values(chapter.fields)){
    assert.equal(field.vector.length,0);assert.equal(field.chunks.length,0);assert.equal(field.modelKey,'');
  }
  assert.equal(chapter.fields.summary.text,'');assert.equal(chapter.fields.full_text.text,'');assert.equal(chapter.searchSummary,undefined);
  assert.deepEqual(plain(C.entries([b]).map(x=>x.id)),[b.id]);
  assert.deepEqual(plain(C.allEntries([b]).map(x=>x.id)),[b.id,chapter.id]);
  assert.equal(C.scoreBook(chapter,unit(0),{}).score,null);
  assert.equal(C.rank(C.allEntries([b]),unit(0),{}).length,1);
});

test('adding chapter dropdown metadata leaves the book summary cache valid',()=>{
  const b=indexSummary(book());const key=C.summaryEvidenceKey(b);
  C.mergeChapters(b,[{title:'A new chapter',author:'A new author'}]);
  assert.equal(C.summaryEvidenceKey(b),key);assert.equal(C.summaryReady(b),true);
  b.fields.title.vector=unit(1);assert.equal(C.summaryEvidenceKey(b),key,'Derived legacy vectors are not source evidence.');
});

test('restoring an old catalog keeps book metadata and removes chapter embeddings',()=>{
  const b=book();b.fields.summary=oldField('Original publisher description');
  b.chapters=[{id:'old-chapter',title:'Climate',author:'Chapter Author',pageStart:13,fields:{title:oldField('Climate'),summary:oldField('Generated chapter summary')}}];
  const saved={format:'personal-library-search',version:2,books:[b]};
  C.validateSnapshot(saved);
  assert.equal(saved.books[0].fields.summary.text,'Original publisher description');
  assert.equal(C.ready(saved.books[0].fields.summary),true,'Legacy raw source fields remain available.');
  assert.equal(C.summaryReady(saved.books[0]),false);
  assert.equal(saved.books[0].chapters[0].fields.summary.text,'');
  assert.equal(saved.books[0].chapters[0].fields.title.vector.length,0);
  assert.equal(saved.books[0].chapters[0].author,'Chapter Author');
  const first=JSON.stringify(saved);C.validateSnapshot(saved);assert.equal(JSON.stringify(saved),first);
});

test('canonical provenance and vector round trip, while stale or over-budget vectors are invalidated',()=>{
  const original=indexSummary(book());
  const saved={format:'personal-library-search',version:2,books:[plain(original)]};
  C.validateSnapshot(saved);assert.equal(C.summaryReady(saved.books[0]),true);
  assert.equal(saved.books[0].searchSummary.sources[0].label,'Publisher');
  assert.equal(saved.books[0].searchSummary.text,original.searchSummary.text);
  saved.books[0].searchSummary.tokenCount=481;C.validateSnapshot(saved);
  assert.equal(saved.books[0].searchSummary.vector.length,0);assert.equal(C.summaryReady(saved.books[0]),false);
  assert.equal(saved.books[0].searchSummary.text,original.searchSummary.text,'Keep reviewable summary text even if its vector is unusable.');
  const stale=indexSummary(book());stale.author='Different author';
  C.validateSnapshot({format:'personal-library-search',version:2,books:[stale]});
  assert.equal(stale.searchSummary.vector.length,0);
});

test('catalog reimport reuses a valid summary only when its source evidence remains unchanged',()=>{
  const old=indexSummary(book());old.fields.summary.text='Publisher description';old.searchSummary.evidenceKey=C.summaryEvidenceKey(old);
  const same=book();same.fields.summary.text='Publisher description';
  let merged=C.mergeBooks([old],[same]).books[0];assert.equal(C.summaryReady(merged),true);
  const changed=book();changed.fields.summary.text='An expanded account with new material.';
  merged=C.mergeBooks([merged],[changed]).books[0];
  assert.equal(C.summaryReady(merged),false);assert.equal(merged.searchSummary.vector.length,0);
});

test('a failed refresh keeps a ready summary and its reviewable error through backup restore',()=>{
  const b=indexSummary(book());
  Object.assign(b.searchSummary,{error:'The local model timed out.',errorEvidenceKey:C.summaryEvidenceKey(b),errorModel:'local-model:4b'});
  C.validateSnapshot({format:'personal-library-search',version:2,books:[b]});
  assert.equal(C.summaryReady(b),true,'A failed optional refresh does not remove a previously valid score.');
  assert.equal(b.searchSummary.error,'The local model timed out.');
  assert.equal(b.searchSummary.errorEvidenceKey,C.summaryEvidenceKey(b));
  assert.equal(b.searchSummary.errorModel,'local-model:4b');
  const empty=book('no-summary');empty.searchSummary={...C.emptySearchSummary(),error:'Insufficient evidence.',errorEvidenceKey:C.summaryEvidenceKey(empty),errorModel:'local-model:4b'};
  C.validateSnapshot({format:'personal-library-search',version:2,books:[empty]});
  assert.equal(C.summaryReady(empty),false);
  assert.equal(empty.searchSummary.error,'Insufficient evidence.');
});

test('old chapter source text survives backup as inert sanitized material without vectors',()=>{
  const b=book();
  b.chapters=[{id:'old',title:'Climate',author:'Chapter Author',pageStart:13,fields:{
    title:oldField('Climate'),
    summary:{...oldField('An imported description of climate evidence.'),source:'Publisher description',sourceURL:'https://publisher.example/chapter',provider:'Publisher',manual:true,nested:{vector:unit(0)}},
    full_text:{...oldField('Imported chapter body text.'),source:'chapter.pdf'},
    contents:oldField('Measurements; Models')
  },sourceMaterial:{bibliography:{text:'A previously imported citation.',source:'Crossref',vector:unit(0),chunks:[{text:'Hidden vector',vector:unit(0)}],modelKey:C.MODEL_KEY,extra:{vector:unit(0)}},unknown:{text:'Not a chapter evidence field',vector:unit(0)}},document:{text:'Do not retain arbitrary documents',vector:unit(0)},searchSummary:{text:'An old generated indexing summary',vector:unit(0)}}];
  const saved={format:'personal-library-search',version:2,books:[b]};
  C.validateSnapshot(saved);
  const chapter=saved.books[0].chapters[0];
  assert.equal(chapter.fields.summary.text,'');assert.equal(chapter.fields.full_text.text,'');
  assert.equal(chapter.sourceMaterial.summary.text,'An imported description of climate evidence.');
  assert.equal(chapter.sourceMaterial.summary.source,'Publisher description');
  assert.equal(chapter.sourceMaterial.summary.sourceURL,'https://publisher.example/chapter');
  assert.equal(chapter.sourceMaterial.summary.provider,'Publisher');
  assert.equal(chapter.sourceMaterial.summary.manual,true);
  assert.equal(chapter.sourceMaterial.full_text.text,'Imported chapter body text.');
  assert.equal(chapter.sourceMaterial.bibliography.text,'A previously imported citation.');
  assert.equal(chapter.sourceMaterial.contents.text,'Measurements; Models');
  assert.equal(chapter.sourceMaterial.unknown,undefined);
  assert.equal(chapter.searchSummary,undefined);assert.equal(chapter.document,undefined);
  const allowed=new Set(['text','source','sourceURL','provider','manual']);
  for(const field of Object.values(chapter.sourceMaterial))assert.ok(Object.keys(field).every(key=>allowed.has(key)),'Archival fields retain only inert source text and provenance.');
  assert.equal(C.summaryReady(chapter),false);assert.equal(C.entries([b]).length,1);
  const first=JSON.stringify(saved);C.validateSnapshot(saved);assert.equal(JSON.stringify(saved),first,'Backup restore must preserve archived material without duplicating it.');
});

test('chapter metadata refresh preserves archived source material and ignores title-only summary stubs',()=>{
  const b=book();
  C.mergeChapters(b,[{title:'Climate',summary:'An imported chapter abstract.',full_text:'The original chapter body.',source:'Original catalog'}]);
  const id=b.chapters[0].id;
  C.mergeChapters(b,[{title:'Climate',fields:{summary:{text:'Climate',source:'Later metadata / chapter title only'}},author:'Chapter Author'}]);
  assert.equal(b.chapters[0].id,id);
  assert.equal(b.chapters[0].sourceMaterial.summary.text,'An imported chapter abstract.');
  assert.equal(b.chapters[0].sourceMaterial.full_text.text,'The original chapter body.');
  assert.equal(b.chapters[0].fields.summary.text,'');
  C.mergeChapters(b,[{title:'Climate',summary:'A second supplied source description.',source:'New publisher'}]);
  assert.match(b.chapters[0].sourceMaterial.summary.text,/imported chapter abstract/);
  assert.match(b.chapters[0].sourceMaterial.summary.text,/second supplied source description/);
  const incoming=book();C.mergeChapters(incoming,[{title:'Climate',pageStart:13}]);
  const merged=C.mergeBooks([b],[incoming]).books[0];
  assert.equal(merged.chapters[0].sourceMaterial.full_text.text,'The original chapter body.');
  assert.equal(merged.chapters[0].fields.summary.vector.length,0);
});
