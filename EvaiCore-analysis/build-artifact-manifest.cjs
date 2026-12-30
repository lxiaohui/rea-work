// Hash analysis deliverables only. Never loads or executes target application code.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
(async () => {
  const root = __dirname;
  const files = fs.readdirSync(root,{withFileTypes:true})
    .filter(e=>e.isFile() && e.name !== 'artifact-manifest.json')
    .map(e=>e.name).sort();
  const artifacts = [];
  for (const file of files) {
    const full = path.join(root,file);
    artifacts.push({file,bytes:fs.statSync(full).size,sha256:await hashFile(full)});
  }
  const manifest = {
    scope:'Final top-level analysis deliverables. Extracted source hashes are in static-index.json; bytecode hashes are in backend-evidence-index.json.',
    evidenceBundle:{file:'rea-evidence.json',records:208,directLinks:144,missingDirectLinks:0,unknownRevisions:0,source:'REA final export and reset checkpoint; static analysis only'},
    artifacts
  };
  fs.writeFileSync(path.join(root,'artifact-manifest.json'),JSON.stringify(manifest,null,2));
  console.log(JSON.stringify({files:artifacts.length,evidenceBundle:artifacts.find(a=>a.file==='rea-evidence.json')}));
})().catch(error=>{console.error(error.message);process.exitCode=1;});
