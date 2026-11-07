'use strict';

// Exercises the distributable HTML. DOM checks use the local-web-testing skill.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const {pathToFileURL}=require('node:url');

const root=path.resolve(__dirname,'..');
const html=fs.readFileSync(path.join(root,'library_semantic_search.html'),'utf8');
const inline=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].map(match=>({attributes:match[1],code:match[2]}));
function load(name){
  const script=inline.find(item=>new RegExp('root\\.'+name+'\\s*=\\s*api').test(item.code));
  assert.ok(script,'Missing inline '+name+' module.');
  const context={module:{exports:{}},Date,console};
  vm.runInNewContext(script.code,context,{filename:name+'.js',timeout:5000});
  return context.module.exports;
}
const plain=value=>JSON.parse(JSON.stringify(value));
const ISBN='9780262621632';
function stateFixture(){
  return {
    format:'personal-library-search',version:2,appId:'library-search-public-v1',starterCatalog:false,
    books:[{
      id:'export-parent',title:'An edited research volume',author:'Editor',isbn:ISBN,
      fields:{title:{text:'An edited research volume'},summary:{text:'PRIVATE_FULL_TEXT_MARKER'},full_text:{text:'PRIVATE_CHAPTER_BODY_MARKER'}},
      lookup:{isbn:ISBN,status:'not_found',provider:'Open Library',checkedAt:'2026-11-06T10:00:00Z'},
      chapters:[{id:'export-parent:chapter:1',parentId:'export-parent',title:'Research chapter',fields:{summary:{text:'Chapter summary',vector:[1,0],chunks:[{text:'Chunk',vector:[1,0]}]},bibliography:{text:'Cited source'}}}]
    }],
    isbnReport:[
      {isbn:ISBN,status:'found',title:'An edited research volume',filled:0,lookups:[
        {source:'HathiTrust',status:'matched',fields:2,chapters:1,message:'Metadata already present'},
        {source:'Crossref',status:'not_found',fields:0,chapters:0,message:'No edition'},
        {source:'OAPEN',status:'error',fields:0,chapters:0,message:'HTTP 403'},
        {source:'DOAB',status:'error',fields:0,chapters:0,message:'HTTP 403'}
      ]},
      {isbn:'9780140328721',status:'found',filled:0,lookups:[
        {source:'HathiTrust',status:'not_found',fields:0,chapters:0},
        {source:'Crossref',status:'matched',fields:0,chapters:2},
        {source:'OAPEN',status:'error',fields:0,chapters:0,message:'HTTP 403'}
      ]}
    ],
    isbnCache:{[ISBN]:{savedAt:0,record:{isbn:ISBN,status:'not_found',checkedAt:'2026-11-06T10:00:00Z',fields:{summary:{text:'CACHED_PRIVATE_TEXT'}}}}},
    queryCache:{example:{query:'Research',vector:[1,0]}},categories:[],weights:{}
  };
}

test('source report counts valid matches independently of whether new fields were added',()=>{
  const E=load('LibraryExport'),report=plain(E.sourceReport(stateFixture()));
  assert.equal(report.format,'personal-library-source-report');
  assert.equal(report.version,1);
  assert.deepEqual(report.catalog,{books:1,chapters:1});
  assert.equal(report.isbnCount,2);
  const bySource=new Map(report.sources.map(source=>[source.source,source]));
  assert.equal(bySource.get('HathiTrust').attempted,2);
  assert.equal(bySource.get('HathiTrust').matched,1,'Valid metadata counts even when filled=0.');
  assert.equal(bySource.get('HathiTrust').not_found,1);
  assert.equal(bySource.get('Crossref').matched,1,'Chapter-only results are valid.');
  assert.equal(bySource.get('OAPEN').matched,0);
  assert.equal(bySource.get('OAPEN').error,2);
  assert.equal(bySource.get('DOAB').matched,0,'Historical results from removed sources remain in the audit.');
  assert.equal(bySource.get('DOAB').error,1);
  assert.ok(bySource.get('OAPEN').errorExamples.length<=3);
  assert.equal(bySource.has('WorldCat'),false,'Never-queried providers must not be presented as zero-result providers.');
});
test('source report contains audit evidence without book text, embeddings, or fabricated Open Library success',()=>{
  const E=load('LibraryExport'),state=stateFixture(),report=plain(E.sourceReport(state));
  const serialized=JSON.stringify(report);
  for(const marker of ['PRIVATE_FULL_TEXT_MARKER','PRIVATE_CHAPTER_BODY_MARKER','CACHED_PRIVATE_TEXT','"vector"','"chunks"'])assert.ok(!serialized.includes(marker),marker);
  assert.equal(report.books,undefined);
  assert.ok(report.openLibrary&&Array.isArray(report.openLibrary.cache)&&Array.isArray(report.openLibrary.bookLookups));
  assert.ok(report.openLibrary.cache.some(record=>record.isbn===ISBN&&record.status==='not_found'));
  assert.ok(!report.openLibrary.cache.some(record=>record.isbn===ISBN&&record.status==='found'),'Other providers must not turn an Open Library miss into a success.');
  const encoded=JSON.stringify(state);E.sourceReport(state);assert.equal(JSON.stringify(state),encoded,'Export must not mutate the working catalog.');
});
test('incremental backup preserves a 750-book library, chapters, caches and embeddings',()=>{
  const E=load('LibraryExport'),snapshot=stateFixture();
  snapshot.books=Array.from({length:750},(_,index)=>({id:'book-'+index,title:'Book '+index,fields:{summary:{text:'x'.repeat(1000),vector:Array(384).fill(index/750)}},chapters:[{id:'chapter-'+index,title:'Chapter '+index,fields:{bibliography:{text:'A cited source '+index,vector:[1,0]}}}]}));
  const parts=[...E.backupParts(snapshot)];
  assert.ok(parts.every(part=>typeof part==='string'));
  const joined=parts.join('');
  assert.deepEqual(JSON.parse(joined),snapshot);
  assert.ok(parts.length>snapshot.books.length,'Large collections must be emitted in separate pieces.');
  assert.ok(Math.max(...parts.map(part=>part.length))<joined.length/10,'Export must avoid constructing one string containing the whole library.');
});

async function harness(t){
  const skill=process.env.LIBRARY_TEST_SKILL_DIR||path.join(os.homedir(),'.codex','skills','local-web-testing');
  const file=path.join(skill,'scripts','harness.mjs');
  if(!fs.existsSync(file)){t.skip('Install local-web-testing or set LIBRARY_TEST_SKILL_DIR to run DOM checks.');return null;}
  const {createHarness}=await import(pathToFileURL(file).href);
  const seed=JSON.parse(inline.find(script=>/id="initial-data"/.test(script.attributes)).code);
  const fixture={...seed,...stateFixture()};
  // A fully valid seed is required by the app state validator.
  const core=load('LibraryCore');
  for(const book of fixture.books){book.fields=Object.fromEntries(core.FIELDS.map(field=>[field.id,{...core.emptyField(),...book.fields[field.id]}]));for(const chapter of book.chapters)chapter.fields=Object.fromEntries(core.FIELDS.map(field=>[field.id,{...core.emptyField(),...chapter.fields[field.id]}]));}
  const fixtureHTML=html.replace(/(<script id="initial-data" type="application\/json">)[\s\S]*?(<\/script>)/,(_,open,close)=>open+JSON.stringify(fixture).replace(/</g,'\\u003c')+close);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'library-export-regression-'));
  const target=path.join(temp,'fixture.html');fs.writeFileSync(target,fixtureHTML,'utf8');
  let h;
  t.after(async()=>{if(h)await h.close();const temporaryRoot=path.resolve(os.tmpdir())+path.sep;assert.ok(path.resolve(temp).startsWith(temporaryRoot));fs.rmSync(temp,{recursive:true,force:true});});
  h=await createHarness({target});
  assert.deepEqual(h.errors,[]);
  const blobs=[];
  h.window.URL.createObjectURL=blob=>{blobs.push(blob);return 'blob:export-fixture-'+blobs.length;};
  h.window.URL.revokeObjectURL=()=>{};
  return {...h,blobs};
}
async function waitFor(predicate,message){for(let attempt=0;attempt<300;attempt++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail(message);}

test('ISBN dialog exports its source report through a connected download and manual copy fallback',async t=>{
  const h=await harness(t);if(!h)return;
  const secret='fixture-export-session-credential';
  for(const id of ['material-key','material-worldcat-token','material-dpla-key','material-europeana-key'])h.$('#'+id).value=secret;
  h.click('#isbn-btn');assert.equal(h.$('#isbn-dialog').open,true);
  assert.equal(h.$('#isbn-export-report').disabled,false,'A completed ISBN report must be exportable inside its modal dialog.');
  h.click('#isbn-export-report');
  assert.equal(h.$('#isbn-dialog').open,false,'Close the ISBN modal before opening the export dialog.');
  assert.equal(h.$('#export-dialog').open,true);
  await waitFor(()=>!h.$('#export-file-controls').hidden&&h.blobs.length,'Source report did not become ready.');
  const link=h.$('#export-download');assert.equal(link.isConnected,true);assert.equal(link.download,'library_search_source_report.json');
  const reportText=await h.blobs.at(-1).text(),report=JSON.parse(reportText);assert.equal(report.isbnCount,2);assert.equal(report.catalog.books,1);assert.ok(!reportText.includes(secret));
  let clicked=null;h.window.HTMLAnchorElement.prototype.click=function(){clicked={connected:this.isConnected,name:this.download,href:this.href};};
  h.click('#export-download');assert.deepEqual(clicked,{connected:true,name:'library_search_source_report.json',href:link.href});
  assert.equal(h.$('#export-text').readOnly,true);assert.match(h.$('#export-text').value,/personal-library-source-report/);
  Object.defineProperty(h.window.navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('Clipboard blocked');}}});
  h.click('#export-copy');
  await waitFor(()=>h.document.activeElement===h.$('#export-text'),'Report text must be selected when the clipboard API is unavailable.');
  assert.equal(h.$('#export-text').selectionStart,0);assert.equal(h.$('#export-text').selectionEnd,h.$('#export-text').value.length);
  assert.match(h.$('#export-status').textContent,/copy|select|ctrl|control/i);
  assert.deepEqual(h.errors,[]);assert.equal(h.blockedRequests.length,0);
});
test('backup generation errors are visible and leave the lightweight report usable',async t=>{
  const h=await harness(t);if(!h)return;
  const generate=h.window.LibraryExport.backupParts;
  h.window.LibraryExport.backupParts=function*(){throw Error('Fixture serialization failure');};
  h.click('#backup-btn');h.click('#export-backup');
  await waitFor(()=>/Fixture serialization failure/.test(h.$('#export-status').textContent),'Backup error must be displayed.');
  assert.equal(h.$('#export-dialog').open,true);assert.equal(h.$('#export-source-report').disabled,false);
  assert.equal(h.$('#export-file-controls').hidden,true);
  h.window.LibraryExport.backupParts=generate;h.click('#export-source-report');
  await waitFor(()=>!h.$('#export-file-controls').hidden,'Source report must still work after a full-backup failure.');
  assert.deepEqual(h.errors,[]);
});
test('native save writes the prepared file and cancellation leaves its download available',async t=>{
  const h=await harness(t);if(!h)return;
  const written=[];let closed=false,pickerOptions;
  h.window.showSaveFilePicker=async options=>{pickerOptions=options;return {createWritable:async()=>({write:async value=>written.push(value),close:async()=>{closed=true;}})};};
  h.click('#backup-btn');h.click('#export-backup');
  await waitFor(()=>!h.$('#export-file-controls').hidden&&h.blobs.length,'Backup did not become ready.');
  assert.equal(h.$('#export-save-as').hidden,false);h.click('#export-save-as');
  await waitFor(()=>closed,'Native writable did not close.');
  assert.equal(pickerOptions.suggestedName,'library_search_backup.json');
  assert.equal(JSON.parse(await written[0].text()).books.length,1);
  h.window.showSaveFilePicker=async()=>{const error=Error('Cancelled');error.name='AbortError';throw error;};
  h.click('#export-save-as');
  await waitFor(()=>/cancel|ready|choose|download/i.test(h.$('#export-status').textContent),'Cancellation feedback missing.');
  assert.equal(h.$('#export-file-controls').hidden,false);assert.ok(h.$('#export-download').href.startsWith('blob:'));
  assert.deepEqual(h.errors,[]);
});
