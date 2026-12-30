// Inert checks of analysis artifacts; does not load or execute target code.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = __dirname;
const report = fs.readFileSync(path.join(root, 'analysis.md'), 'utf8');
const evidence = JSON.parse(fs.readFileSync(path.join(root, 'evidence-index.json'), 'utf8'));
const retained = new Set(evidence.records.map(r => r.evidence_id));
const ids = [...new Set(report.match(/ev_[0-9a-f]{64}/g) || [])];
const narrativeFiles = fs.readdirSync(root).filter(file => file.endsWith('.md'));
const narrativeText = narrativeFiles.map(file => fs.readFileSync(path.join(root,file),'utf8')).join('\n');
const narrativeIds = [...new Set(narrativeText.match(/ev_[0-9a-f]{64}/g) || [])];
// This ID appears only in the explicitly labelled failed-retention diagnostic,
// never as support for a finding. Preserve that diagnostic without claiming retention.
const diagnosticOnlyIds = new Set(['ev_848fa46fba9b885c82dadf9213c4bf8895e352775ab48ac4a1f90ccc8911a701']);
const aliases = [...new Set(report.match(/\bE-[A-Z][A-Z-]*\b/g) || [])];
const definitions = new Set([...report.matchAll(/^\| (E-[A-Z-]+) \|/gm)].map(m => m[1]));
const missingIds = ids.filter(id => !retained.has(id));
const missingNarrativeIds = narrativeIds.filter(id => !retained.has(id) && !diagnosticOnlyIds.has(id));
const missingAliases = aliases.filter(alias => !definitions.has(alias));
const placeholders = [...report.matchAll(/<!--\s*[A-Z_]+\s*-->/g)].map(m => m[0]);
const diagrams = [...report.matchAll(/```mermaid\r?\n([\s\S]*?)\r?\n```/g)];
if (diagrams.length === 1) fs.writeFileSync(path.join(root, 'architecture.mmd'), diagrams[0][1] + '\n');
const expectedFiles = ['agent-storage-notes.md','renderer-notes.md','backend-notes.md','backend-evidence-index.json','renderer-evidence-index.json','renderer-source-excerpts.json','static-index.json','ipc-literal-index.json','rea-evidence.json','evidence-reuse.md','architecture.mmd'];
const missingFiles = expectedFiles.filter(p => !fs.existsSync(path.join(root, p)));
const rawPackage = JSON.parse(fs.readFileSync(path.join(root, 'sources/package.json'), 'utf8'));
const shippedSecrets = [];
function collect(value, key='') {
  if (value && typeof value === 'object') for (const [k,v] of Object.entries(value)) collect(v,k);
  else if (typeof value === 'string' && /(?:secret|password|token|evsign|value)/i.test(key) && value.length >= 12 && value !== '[REDACTED]') shippedSecrets.push(value);
}
collect(rawPackage);
for (const file of ['sources/common/evaiClientHeader.json','sources/electron/comfyui/tunnel.local.json']) {
  if (fs.existsSync(path.join(root,file))) {
    const value = JSON.parse(fs.readFileSync(path.join(root,file),'utf8')); collect(value);
    for (const s of Object.values(value).filter(v=>typeof v==='string')) {
      try {const url=new URL(s); if(url.password) shippedSecrets.push(decodeURIComponent(url.password)); if(url.username) shippedSecrets.push(decodeURIComponent(url.username));} catch {}
    }
  }
}
const rendererMain = 'C:/Program Files/EvaiCore/resources/react/dist/assets/index-DQVIfDpa.js';
if (fs.existsSync(rendererMain)) {
  const rendererText = fs.readFileSync(rendererMain,'utf8');
  const secret = rendererText.match(/getEvaiSigningSecret=\(\)=>"([^"]*)"/);
  if (secret) shippedSecrets.push(secret[1]);
}
const reviewedFiles = [...narrativeFiles,'renderer-source-excerpts.json','static-index.json','ipc-literal-index.json','backend-evidence-index.json','renderer-evidence-index.json'];
const reviewedText = reviewedFiles.map(file=>fs.readFileSync(path.join(root,file),'utf8')).join('\n');
const exposedSecrets = [...new Set(shippedSecrets)].filter(s => s.length >= 8 && reviewedText.includes(s)).length;
const result = {method:'Artifact consistency checks only; not behavior tests',reportBytes:Buffer.byteLength(report),reportSha256:crypto.createHash('sha256').update(report).digest('hex'),citedEvidenceIds:ids.length,retainedNarrativeEvidenceIds:narrativeIds.filter(id=>retained.has(id)).length,nonRetainedDiagnosticOnlyIds:narrativeIds.filter(id=>diagnosticOnlyIds.has(id)),missingEvidenceIds:missingIds,missingNarrativeEvidenceIds:missingNarrativeIds,missingEvidenceAliases:missingAliases,placeholders,mermaidDiagrams:diagrams.length,missingFiles,knownShippedSecretMatches:exposedSecrets,reviewedFiles};
fs.writeFileSync(path.join(root,'report-validation.json'),JSON.stringify(result,null,2));
console.log(JSON.stringify(result,null,2));
if(missingIds.length || missingNarrativeIds.length || missingAliases.length || placeholders.length || diagrams.length!==1 || missingFiles.length || exposedSecrets) process.exitCode=1;
