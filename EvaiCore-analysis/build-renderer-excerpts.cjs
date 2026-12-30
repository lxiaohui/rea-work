const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = 'C:/Program Files/EvaiCore/resources/react/dist';
const selected = {
  'index.html': ['<title>', 'script'],
  'config.js': ['window.__RUNTIME_CONFIG__'],
  'assets/index-DQVIfDpa.js': ['BASE_API_URL=', 'CASE_API_BASE_URL=', 'TOKEN_STORAGE_KEY=', 'EVAI_OFFICIAL_LLM_CONFIG_URL=', 'normalizeOfficialLlmConfig=', 'fetchOfficialLlmConfig=', 'syncRuntimeConfigNow=', 'function inferProviderType', 'const CANVAS_INTENT_PROVIDER_KEY=', 'canvasProjectRepository=', 'canvasProjectList()', 'canvasProjectCreate(', 'canvasProjectRead(', 'canvasProjectSave(', 'function startCodexAgentThread', 'codexAgentStartThread', 'onCodexAgentEvent', 'CodexEventBatchQueue', 'router=createRouter', 'react-query-db', 'workflowPreprocessingImageUrl', 'createFileRoute("/tool")', 'createFileRoute("/infinite-canvas")', 'getEvaiSigningSecret='],
  'assets/login-BhfokxS7.js': ['usage:"login"', 'verifyCode:', 'source:2', '#EVAI_INVITE_CODE'],
  'assets/use-canvas-store-B7KQOhPa.js': ['CONFLICT', 'revision', '400'],
  'assets/agent_studio-B-WZsghV.js': ['agent-studio-graph'],
  'assets/tool-Dlxlw6uJ.js': ['fetch("/api/llm/chat"', 'fetch("/api/list_models"'],
  'assets/realtime-cjOij0_2.js': ['getDesktopSources', 'fetch("/api/llm/chat"', '_mixlab_share_screen', 'chromeMediaSourceId'],
  'assets/route-CumbZCWk.js': ['ANALYTICS_GA4_ID', 'ANALYTICS_BAIDU_ID'],
  'assets/collection-service-C-0fIkoc.js': ['collectAssetAsync', 'resolveDesktopBlobUrl']
};
const redactor = s => s.replace(/getEvaiSigningSecret=\(\)=>"[^"]*"/g,'getEvaiSigningSecret=()=>"[REDACTED STATIC SECRET]"');
const files = [];
for (const [file, needles] of Object.entries(selected)) {
  const full = path.join(root,file);
  const buf = fs.readFileSync(full);
  const s = buf.toString('utf8');
  const excerpts = [];
  for(const needle of needles){
    let pos = -1, count = 0;
    while ((pos = s.indexOf(needle,pos+1)) >= 0 && count++ < 3) {
      const start = Math.max(0,pos-180), end = Math.min(s.length,pos+needle.length+720);
      excerpts.push({needle,offset:pos,start,end,text:redactor(s.slice(start,end))});
    }
  }
  files.push({path:full,bytes:buf.length,sha256:crypto.createHash('sha256').update(buf).digest('hex'),excerpts});
}
fs.writeFileSync(path.join(__dirname,'renderer-source-excerpts.json'),JSON.stringify({scope:'Supplementary manual static source reading, not REA graph output; zero-based UTF-16 offsets. Static signing secret redacted.',files},null,2));
console.log(JSON.stringify({files:files.length,excerpts:files.reduce((n,f)=>n+f.excerpts.length,0)}));
