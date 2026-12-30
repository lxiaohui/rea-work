const fs = require('fs');
const root = 'C:/Program Files/EvaiCore/resources/react/dist/';
const [file, ...needles] = process.argv.slice(2);
const s = fs.readFileSync(root + file, 'utf8');
const radius = Number(process.env.RENDERER_SCAN_RADIUS || 500);
const redact = value => value.replace(/getEvaiSigningSecret=\(\)=>"[^"]*"/g, 'getEvaiSigningSecret=()=>"[REDACTED STATIC SECRET]"');
let output=[];
for (const needle of needles) {
  let at = -1, count=0;
  while ((at = s.indexOf(needle, at+1)) >= 0 && count++ < 8) {
    output.push({file,needle,offset:at,start:Math.max(0,at-radius),text:redact(s.slice(Math.max(0,at-radius),at+needle.length+radius))});
  }
  if (!count) output.push({file,needle,offset:null});
}
console.log(JSON.stringify(output,null,2));
