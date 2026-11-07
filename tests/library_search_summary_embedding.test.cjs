'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const html=fs.readFileSync(path.join(__dirname,'..','library_semantic_search.html'),'utf8');
const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)].map(match=>({attributes:match[1],code:match[2]}));
const main=scripts.find(script=>!script.attributes.includes('embedding-worker')&&script.code.includes('class LibraryEmbeddingEngine'));
const worker=scripts.find(script=>script.attributes.includes('id="embedding-worker"'));
const config={id:'fixture/e5',revision:'test',dtype:'q8',dimensions:384,maxTokens:480,queryPrefix:'query: ',passagePrefix:'passage: '};
function fixture(code){
  const context={module:{exports:{}},setTimeout,clearTimeout};
  vm.runInNewContext(code.split(/\r?\nconst engine=new LibraryEmbeddingEngine/)[0],context,{timeout:1000});
  const calls=[],encoded=[];
  const extractor=async(texts,options)=>{
    calls.push({texts:Array.from(texts),options});
    return {tolist:()=>texts.map(()=>Array.from({length:384},(_,index)=>index===0?1:0))};
  };
  // Deliberately unlike a word count: each character is a token, plus BOS/EOS.
  // This verifies that the engine uses the actual runtime tokenizer and prefix.
  extractor.tokenizer={encode:text=>{encoded.push(text);return [101,...Array.from(text,character=>character.codePointAt(0)),102];}};
  const engine=new context.module.exports({loadRuntime:async()=>({env:{backends:{onnx:{wasm:{}}}},pipeline:async()=>extractor})});
  return {engine,calls,encoded};
}

for(const [name,source]of [['page fallback',main],['browser worker',worker]]){
  test(name+' counts tokenizer tokens including prefix and special tokens without embedding',async()=>{
    assert.ok(source,'Missing '+name+' source');const {engine,calls,encoded}=fixture(source.code);
    const text='Book title\nA concise whole-book summary.';
    const result=await engine.request('count',[{key:'book',text}],'passage',config);
    assert.equal(result[0].key,'book');assert.equal(result[0].tokens,config.passagePrefix.length+text.length+2);assert.equal(calls.length,0);assert.equal(encoded[0],config.passagePrefix+text);
  });
  test(name+' returns one complete passage vector at the limit and requests normalization',async()=>{
    const {engine,calls}=fixture(source.code),text='x'.repeat(480-config.passagePrefix.length-2);
    const result=await engine.request('single',[{key:'book',text}],'passage',config);
    assert.equal(result.length,1);assert.equal(result[0].key,'book');assert.equal(result[0].text,text);assert.equal(result[0].tokens,480);
    assert.equal(calls.length,1);assert.deepEqual(calls[0].texts,[config.passagePrefix+text]);assert.equal(calls[0].options.normalize,true);assert.equal(calls[0].options.truncation,false);assert.equal(calls[0].options.pooling,'mean');
    assert.equal(result[0].vector.length,384);assert.equal(Math.hypot(...result[0].vector),1);
  });
  test(name+' rejects an overflowing summary instead of splitting or truncating it',async()=>{
    const {engine,calls}=fixture(source.code),text='x'.repeat(481-config.passagePrefix.length-2);
    await assert.rejects(engine.request('single',[{key:'book',text}],'passage',config),/exceeds.*token.*limit/i);
    assert.equal(calls.length,0,'Rejected summaries never reach inference.');
  });
}
