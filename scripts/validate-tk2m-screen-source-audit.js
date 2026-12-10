'use strict';
// Adapt the earlier PR276 source-audit proposal to the current exact tree.
// Compile and inventory every template, including partials. Never claim a
// compile-only pass as functional or browser acceptance.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),ejs=require('ejs');
const root=path.resolve(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p),'utf8');
function walk(dir,extension){const result=[];for(const e of fs.readdirSync(path.join(root,dir),{withFileTypes:true})){const p=dir+'/'+e.name;if(e.isDirectory())result.push(...walk(p,extension));else if(p.endsWith(extension))result.push(p);}return result;}
const views=walk('views','.ejs').sort();
const ledger=JSON.parse(read('docs/tk2m-os-screen-audit.json'));
assert.deepEqual(ledger.entries.map(e=>e.template).sort(),views,'Every template needs a tracked screen disposition; partials are not counted as screens.');
let assetRefs=0,renderRefs=0;const missingAssets=[],missingTemplates=[];
for(const file of views){
 const source=read(file);ejs.compile(source,{filename:path.join(root,file)});
 for(const match of source.matchAll(/<%=\s*basePath\s*%>\/public\/([A-Za-z0-9._/-]+)/g)){
  assetRefs++;if(!fs.existsSync(path.join(root,'public',match[1])))missingAssets.push(file+' -> '+match[1]);
 }
}
for(const file of [...walk('src/routes','.js'),'server.js']){
 for(const match of read(file).matchAll(/\bres\.render\(\s*['"]([A-Za-z0-9/_-]+)['"]/g)){
  renderRefs++;if(!fs.existsSync(path.join(root,'views',match[1]+'.ejs')))missingTemplates.push(file+' -> '+match[1]);
 }
}
assert.deepEqual(missingTemplates,[],'Literal render templates must exist');
assert.deepEqual(missingAssets,[],'Static view assets must exist');
console.log('TK2M_SCREEN_SOURCE_AUDIT_PASS views='+views.length+' asset_refs='+assetRefs+' render_refs='+renderRefs+'; not functional acceptance');
