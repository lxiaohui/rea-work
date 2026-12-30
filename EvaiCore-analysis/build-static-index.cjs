// Analysis helper: reads text and bytes only. Never imports or executes target code.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const out = __dirname;
const install = 'C:\\Program Files\\EvaiCore';
const sourceRoot = path.join(out, 'sources');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function walk(root) {
  return fs.readdirSync(root, {withFileTypes:true}).flatMap(d => {
    const p = path.join(root,d.name);
    return d.isDirectory() ? walk(p) : d.isFile() ? [p] : [];
  });
}
const sources = walk(sourceRoot).map(p => {
  const b=fs.readFileSync(p);
  return {path:path.relative(sourceRoot,p).replaceAll('\\','/'),bytes:b.length,sha256:digest(b)};
});
const ipc=[];
for(const f of sources.filter(f=>f.path.endsWith('.js'))){
  const text=fs.readFileSync(path.join(sourceRoot,f.path),'utf8');
  const patterns=[
    ['renderer-transmission',/ipcRenderer\.(invoke|send)\(\s*['"]([^'"]+)['"]/g],
    ['renderer-listener',/ipcRenderer\.(on|once)\(\s*['"]([^'"]+)['"]/g],
    ['main-registration',/ipcMain\.(handle|on|once)\(\s*['"]([^'"]+)['"]/g],
    ['main-event',/webContents\.(send)\(\s*['"]([^'"]+)['"]/g],
    ['object-handler-candidate',/^\s*['"]([^'"]+)['"]\s*:\s*(?:async\s*)?\(/gm]
  ];
  for(const [kind,re] of patterns) for(const m of text.matchAll(re)){
    ipc.push({file:f.path,line:text.slice(0,m.index).split('\n').length,kind,operation:kind==='object-handler-candidate'?'object-key':m[1],channel:kind==='object-handler-candidate'?m[1]:m[2]});
  }
}
const binaries=walk(path.join(install,'resources','app.asar.unpacked')).filter(p=>/\.(node|dll|exe)$/i.test(p)).map(p=>{
  const b=fs.readFileSync(p);return {path:path.relative(install,p).replaceAll('\\','/'),bytes:b.length,sha256:digest(b)};
});
const top=fs.readdirSync(install,{withFileTypes:true}).map(d=>({name:d.name,kind:d.isDirectory()?'directory':'file',bytes:d.isFile()?fs.statSync(path.join(install,d.name)).size:null}));
const header=JSON.parse(fs.readFileSync(path.join(sourceRoot,'common','evaiClientHeader.json'),'utf8'));
const identityHeader={hostname:header.hostname,header:header.header,value:'[REDACTED]'};
const manifest=JSON.parse(fs.readFileSync(path.join(sourceRoot,'package.json'),'utf8'));
const packageSummary={name:manifest.name,version:manifest.version,main:manifest.main,description:manifest.description,dependencies:manifest.dependencies};
function save(name,value){fs.writeFileSync(path.join(out,name),JSON.stringify(value,null,2)+'\n');}
save('static-index.json',{method:'Inert filesystem/text inspection; literal IPC regex candidates are navigational, not a complete call graph.',target:install,asarSha256:'f84f6e0f5d871acca702261f2eaec1337f86635f6a282239f8a52d6f446000a3',extractionEvidence:'ev_f70bbb7006ff4e3e0d7cd66f86a496a555b7844892ee245c0cc639fe462cf70b',top,packageSummary,identityHeader,sources,unpackedNativeBinaries:binaries});
save('ipc-literal-index.json',{coverage:'Selected extracted own-code only; object handler candidates may include unrelated object keys. Constants, spreads and dynamic registration require manual resolution.',references:['ev_faa8b81949c1c788b142e6ef42b3f2515dea80b8a5f37a9b5f650854e4337133','ev_f70bbb7006ff4e3e0d7cd66f86a496a555b7844892ee245c0cc639fe462cf70b'],items:ipc});
console.log(JSON.stringify({sources:sources.length,ipcLiteralOccurrences:ipc.length,unpackedNativeBinaries:binaries.length,identityHeader,packageSummary},null,2));
