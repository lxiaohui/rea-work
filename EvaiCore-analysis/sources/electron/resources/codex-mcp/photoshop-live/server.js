#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');

let buffer = Buffer.alloc(0);
let outputFraming = 'content-length';
let activeRequests = 0;
let inputEnded = false;

function maybeExit() {
  if (inputEnded && activeRequests === 0) process.exit(0);
}

function send(message) {
  const json = JSON.stringify(message);
  if (outputFraming === 'line') {
    process.stdout.write(`${json}\n`);
    return;
  }
  const body = Buffer.from(json, 'utf8');
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n${json}`);
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function readablePowerShellError(value) {
  const text = String(value || '').trim();
  if (/80040154|NoCOMClassIdentified|Photoshop\.Application/i.test(text)) {
    return 'Photoshop COM 不可用：请确认本机已安装 Adobe Photoshop，并先启动一次 Photoshop。';
  }
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function runPowerShell(script, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded
    ], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`PowerShell timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(readablePowerShellError(stderr.trim() || stdout.trim() || `PowerShell exited with ${code}`)));
    });
  });
}

function psString(value) {
  return String(value ?? '').replace(/`/g, '``').replace(/'/g, "''");
}

function comScriptForJsx(jsx) {
  const b64 = Buffer.from(jsx, 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
$app = New-Object -ComObject Photoshop.Application
$app.Visible = $true
$bytes = [Convert]::FromBase64String('${b64}')
$jsx = [Text.Encoding]::UTF8.GetString($bytes)
$result = $app.DoJavaScript($jsx)
if ($null -ne $result) { Write-Output $result }
`;
}

async function runJsx(jsx, timeoutMs) {
  return runPowerShell(comScriptForJsx(jsx), timeoutMs);
}

const tools = [
  {
    name: 'photoshop_live_get_session_info',
    description: 'Attach to local Photoshop through COM, make it visible, and return basic session information.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'photoshop_live_run_jsx',
    description: 'Run custom Photoshop ExtendScript/JSX visibly through local Photoshop COM. Use for local Photoshop automation only.',
    inputSchema: {
      type: 'object',
      properties: {
        jsx: { type: 'string', description: 'ExtendScript code to execute in Photoshop.' },
        timeoutMs: { type: 'number', description: 'Optional timeout in milliseconds.' }
      },
      required: ['jsx'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_draw_polyline',
    description: 'Draw a visible stroked polyline on a new Photoshop layer using a Photoshop path and brush stroke.',
    inputSchema: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          items: {
            type: 'array',
            minItems: 2,
            maxItems: 2,
            items: { type: 'number' }
          },
          minItems: 2
        },
        layerName: { type: 'string' },
        color: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number', minimum: 0, maximum: 255 }
        },
        opacity: { type: 'number', minimum: 1, maximum: 100 },
        delayMs: { type: 'number', minimum: 0, maximum: 5000 }
      },
      required: ['points'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_draw_watercolor_scene',
    description: 'Create a visible, step-by-step layered watercolor mountain landscape in Photoshop and optionally save PSD/PNG outputs.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', minimum: 256, maximum: 8000 },
        height: { type: 'number', minimum: 256, maximum: 8000 },
        name: { type: 'string' },
        outputPsd: { type: 'string' },
        outputPng: { type: 'string' },
        delayMs: { type: 'number', minimum: 0, maximum: 5000 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_save_active_document',
    description: 'Save the active Photoshop document as PSD, PNG, or JPG through JSX.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        format: { type: 'string', enum: ['psd', 'png', 'jpg'] }
      },
      required: ['filePath', 'format'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_open_document',
    description: 'Open a local image/PSD document in visible Photoshop.',
    inputSchema: {
      type: 'object',
      properties: { filePath: { type: 'string' } },
      required: ['filePath'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_create_document',
    description: 'Create a new visible RGB Photoshop document.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', minimum: 1, maximum: 30000 },
        height: { type: 'number', minimum: 1, maximum: 30000 },
        resolution: { type: 'number', minimum: 1, maximum: 1200 },
        name: { type: 'string' },
        backgroundColor: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number', minimum: 0, maximum: 255 }
        }
      },
      required: ['width', 'height'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_get_active_document_info',
    description: 'Return active Photoshop document size, mode, active layer, and layer count.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'photoshop_live_duplicate_active_layer',
    description: 'Duplicate the active layer and optionally rename it.',
    inputSchema: {
      type: 'object',
      properties: { layerName: { type: 'string' } },
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_select_rectangle',
    description: 'Create a rectangular selection, optionally feathered.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        feather: { type: 'number', minimum: 0, maximum: 500 }
      },
      required: ['x', 'y', 'width', 'height'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_content_aware_fill_selection',
    description: 'Run Photoshop content-aware fill on the current selection.',
    inputSchema: {
      type: 'object',
      properties: {
        opacity: { type: 'number', minimum: 1, maximum: 100 },
        deselect: { type: 'boolean' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_create_solid_color_layer',
    description: 'Create a solid-color pixel layer, either full-canvas or inside rectangle bounds.',
    inputSchema: {
      type: 'object',
      properties: {
        layerName: { type: 'string' },
        color: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number', minimum: 0, maximum: 255 }
        },
        opacity: { type: 'number', minimum: 1, maximum: 100 },
        bounds: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number' },
          description: '[x, y, width, height]. Omit to fill the whole canvas.'
        }
      },
      required: ['color'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_create_text_layer',
    description: 'Create an editable Photoshop text layer for posters, labels, and UI mockups.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        size: { type: 'number', minimum: 1, maximum: 1000 },
        color: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number', minimum: 0, maximum: 255 }
        },
        layerName: { type: 'string' },
        font: { type: 'string' },
        justification: { type: 'string', enum: ['left', 'center', 'right'] },
        width: { type: 'number', minimum: 1 }
      },
      required: ['text', 'x', 'y'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_copy_patch_as_layer',
    description: 'Copy a rectangular source patch from the composite image, paste as a new layer, move it, and optionally feather its edges.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceBounds: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number' },
          description: '[x, y, width, height] source rectangle.'
        },
        targetX: { type: 'number' },
        targetY: { type: 'number' },
        layerName: { type: 'string' },
        opacity: { type: 'number', minimum: 1, maximum: 100 },
        feather: { type: 'number', minimum: 0, maximum: 500 }
      },
      required: ['sourceBounds', 'targetX', 'targetY'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_brush_stroke',
    description: 'Draw a visible brush stroke/path on a new layer with configurable color, size, and opacity.',
    inputSchema: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          items: {
            type: 'array',
            minItems: 2,
            maxItems: 2,
            items: { type: 'number' }
          },
          minItems: 2
        },
        layerName: { type: 'string' },
        color: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number', minimum: 0, maximum: 255 }
        },
        size: { type: 'number', minimum: 1, maximum: 500 },
        opacity: { type: 'number', minimum: 1, maximum: 100 }
      },
      required: ['points'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_place_image',
    description: 'Place a local image as a new Photoshop layer and optionally scale/move it.',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        scalePercent: { type: 'number', minimum: 1, maximum: 1000 },
        layerName: { type: 'string' }
      },
      required: ['filePath'],
      additionalProperties: false
    }
  },
  {
    name: 'photoshop_live_create_poster_layout',
    description: 'Create a simple editable poster layout with background, title, subtitle, call-to-action, and optional saves.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', minimum: 256, maximum: 12000 },
        height: { type: 'number', minimum: 256, maximum: 12000 },
        title: { type: 'string' },
        subtitle: { type: 'string' },
        cta: { type: 'string' },
        theme: { type: 'string', enum: ['light', 'dark', 'warm', 'clean'] },
        outputPsd: { type: 'string' },
        outputPng: { type: 'string' }
      },
      required: ['width', 'height', 'title'],
      additionalProperties: false
    }
  }
];

function watercolorSceneJsx(args) {
  const width = Math.round(args.width || 1600);
  const height = Math.round(args.height || 1000);
  const name = psString(args.name || 'live_watercolor_landscape');
  const delay = Math.round(args.delayMs ?? 350);
  const outputPsd = args.outputPsd ? psString(args.outputPsd.replace(/\\/g, '/')) : '';
  const outputPng = args.outputPng ? psString(args.outputPng.replace(/\\/g, '/')) : '';

  return `
#target photoshop
app.displayDialogs = DialogModes.NO;
app.visible = true;
var W = ${width}, H = ${height}, D = ${delay};
function pause(){ if (D > 0) $.sleep(D); }
function rgb(r,g,b){ var c = new SolidColor(); c.rgb.red=r; c.rgb.green=g; c.rgb.blue=b; return c; }
function fillAll(name, color, opacity){
  var l = app.activeDocument.artLayers.add(); l.name = name; l.opacity = opacity;
  app.activeDocument.selection.select([[0,0],[W,0],[W,H],[0,H]]);
  app.activeDocument.selection.fill(color, ColorBlendMode.NORMAL, 100, false);
  app.activeDocument.selection.deselect(); pause(); return l;
}
function fillPoly(name, pts, color, opacity){
  var l = app.activeDocument.artLayers.add(); l.name = name; l.opacity = opacity;
  app.activeDocument.selection.select(pts);
  app.activeDocument.selection.fill(color, ColorBlendMode.NORMAL, 100, false);
  app.activeDocument.selection.deselect(); pause(); return l;
}
function strokePath(name, pts, color, opacity){
  var l = app.activeDocument.artLayers.add(); l.name = name; l.opacity = opacity;
  app.foregroundColor = color;
  var spi = new SubPathInfo(); spi.closed = false; spi.operation = ShapeOperation.SHAPEXOR;
  var arr = [];
  for (var i=0; i<pts.length; i++) {
    var p = new PathPointInfo();
    p.kind = PointKind.CORNERPOINT;
    p.anchor = pts[i]; p.leftDirection = pts[i]; p.rightDirection = pts[i];
    arr.push(p);
  }
  spi.entireSubPath = arr;
  var path = app.activeDocument.pathItems.add(name + ' path', [spi]);
  path.strokePath(ToolType.BRUSH);
  path.remove(); pause(); return l;
}
function savePsd(path){
  var f = new File(path);
  var o = new PhotoshopSaveOptions(); o.layers = true; o.embedColorProfile = true;
  app.activeDocument.saveAs(f, o, true, Extension.LOWERCASE);
}
function savePng(path){
  var f = new File(path);
  var o = new PNGSaveOptions();
  app.activeDocument.saveAs(f, o, true, Extension.LOWERCASE);
}
var doc = app.documents.add(W, H, 72, '${name}', NewDocumentMode.RGB, DocumentFill.WHITE);
fillAll('cold press paper base', rgb(246,244,236), 100);
fillPoly('wet pale sky wash', [[0,0],[W,0],[W,H*0.55],[0,H*0.55]], rgb(211,226,236), 42);
fillPoly('warm horizon glow', [[0,H*0.38],[W,H*0.36],[W,H*0.58],[0,H*0.58]], rgb(245,220,190), 28);
fillPoly('left dark alpine peak wash', [[0,H*0.35],[W*0.09,H*0.24],[W*0.16,H*0.34],[W*0.23,H*0.29],[W*0.35,H*0.52],[0,H*0.68]], rgb(41,54,66), 72);
fillPoly('central distant ridge wash', [[W*0.25,H*0.52],[W*0.45,H*0.36],[W*0.58,H*0.56],[W*0.45,H*0.68]], rgb(90,105,116), 36);
fillPoly('right snowy mountain wash', [[W*0.54,H*0.50],[W*0.72,H*0.35],[W,H*0.46],[W,H*0.62],[W*0.58,H*0.62]], rgb(91,105,119), 44);
fillPoly('valley mist reserve', [[0,H*0.58],[W,H*0.50],[W,H*0.75],[0,H*0.78]], rgb(222,231,221), 52);
fillPoly('rainbow red yellow veil', [[0,H*0.47],[W,H*0.43],[W,H*0.50],[0,H*0.55]], rgb(244,174,141), 34);
fillPoly('rainbow gold green veil', [[0,H*0.50],[W,H*0.46],[W,H*0.54],[0,H*0.58]], rgb(190,224,149), 34);
fillPoly('rainbow blue violet veil', [[0,H*0.54],[W,H*0.50],[W,H*0.58],[0,H*0.62]], rgb(126,177,210), 30);
fillPoly('middle forested hill', [[W*0.34,H*0.76],[W*0.50,H*0.48],[W*0.66,H*0.78]], rgb(82,119,84), 64);
fillPoly('right foreground forest slope', [[W*0.63,H],[W,H*0.52],[W,H],[W*0.63,H]], rgb(55,93,61), 78);
fillPoly('left foreground shadow slope', [[0,H],[0,H*0.62],[W*0.18,H],[0,H]], rgb(28,55,48), 80);
fillPoly('bottom forest wash', [[0,H*0.76],[W,H*0.70],[W,H],[0,H]], rgb(70,103,62), 58);
for (var i=0; i<46; i++) {
  var x = (i * 37) % W;
  var base = H*0.72 + ((i * 23) % (H*0.22));
  var h = 34 + ((i * 17) % 95);
  strokePath('dry brush pine ' + (i+1), [[x,base],[x+6,base-h*0.45],[x+1,base-h]], rgb(31,70,49), 62);
}
strokePath('left peak ink ridge accents', [[W*0.03,H*0.35],[W*0.09,H*0.25],[W*0.14,H*0.42],[W*0.21,H*0.31],[W*0.30,H*0.52]], rgb(24,33,43), 72);
strokePath('central snow edge accents', [[W*0.42,H*0.39],[W*0.47,H*0.36],[W*0.52,H*0.45],[W*0.56,H*0.55]], rgb(245,247,244), 92);
strokePath('right snow edge accents', [[W*0.70,H*0.38],[W*0.77,H*0.45],[W*0.88,H*0.41],[W*0.96,H*0.45]], rgb(247,248,245), 90);
fillAll('subtle paper grain glaze', rgb(238,232,216), 10);
${outputPsd ? `savePsd('${outputPsd}');` : ''}
${outputPng ? `savePng('${outputPng}');` : ''}
'watercolor scene complete: ' + W + 'x' + H;
`;
}

function saveJsx(args) {
  const path = psString(args.filePath.replace(/\\/g, '/'));
  if (args.format === 'psd') {
    return `#target photoshop
var f = new File('${path}');
var o = new PhotoshopSaveOptions(); o.layers = true; o.embedColorProfile = true;
app.activeDocument.saveAs(f, o, true, Extension.LOWERCASE);
'saved psd: ${path}';`;
  }
  if (args.format === 'png') {
    return `#target photoshop
var f = new File('${path}');
var o = new PNGSaveOptions();
app.activeDocument.saveAs(f, o, true, Extension.LOWERCASE);
'saved png: ${path}';`;
  }
  return `#target photoshop
var f = new File('${path}');
var o = new JPEGSaveOptions(); o.quality = 12;
app.activeDocument.saveAs(f, o, true, Extension.LOWERCASE);
'saved jpg: ${path}';`;
}

function polylineJsx(args) {
  const pts = JSON.stringify(args.points);
  const name = psString(args.layerName || 'live polyline stroke');
  const color = args.color || [30, 70, 55];
  const opacity = Math.round(args.opacity ?? 100);
  const delay = Math.round(args.delayMs ?? 150);
  return `
#target photoshop
app.displayDialogs = DialogModes.NO;
app.visible = true;
var pts = ${pts};
var color = new SolidColor(); color.rgb.red=${color[0]}; color.rgb.green=${color[1]}; color.rgb.blue=${color[2]};
var layer = app.activeDocument.artLayers.add(); layer.name='${name}'; layer.opacity=${opacity};
app.foregroundColor = color;
var spi = new SubPathInfo(); spi.closed = false; spi.operation = ShapeOperation.SHAPEXOR;
var arr = [];
for (var i=0; i<pts.length; i++) {
  var p = new PathPointInfo();
  p.kind = PointKind.CORNERPOINT;
  p.anchor = [pts[i][0], pts[i][1]];
  p.leftDirection = p.anchor;
  p.rightDirection = p.anchor;
  arr.push(p);
}
spi.entireSubPath = arr;
var path = app.activeDocument.pathItems.add('${name} path', [spi]);
path.strokePath(ToolType.BRUSH);
path.remove();
if (${delay} > 0) $.sleep(${delay});
'drawn polyline: ' + pts.length + ' points';
`;
}

function openDocumentJsx(args) {
  const path = psString(args.filePath.replace(/\\/g, '/'));
  return `#target photoshop
app.displayDialogs = DialogModes.NO;
app.visible = true;
var f = new File('${path}');
if (!f.exists) throw new Error('File not found: ${path}');
var doc = app.open(f);
'opened=' + doc.name + ';width=' + doc.width.as('px') + ';height=' + doc.height.as('px') + ';layers=' + doc.layers.length;`;
}

function createDocumentJsx(args) {
  const width = Math.round(args.width);
  const height = Math.round(args.height);
  const resolution = Math.round(args.resolution || 72);
  const name = psString(args.name || 'photoshop_live_document');
  const bg = args.backgroundColor || [255, 255, 255];
  return `#target photoshop
app.displayDialogs = DialogModes.NO;
app.visible = true;
var doc = app.documents.add(${width}, ${height}, ${resolution}, '${name}', NewDocumentMode.RGB, DocumentFill.WHITE);
var c = new SolidColor(); c.rgb.red=${bg[0]}; c.rgb.green=${bg[1]}; c.rgb.blue=${bg[2]};
doc.selection.select([[0,0],[${width},0],[${width},${height}],[0,${height}]]);
doc.selection.fill(c, ColorBlendMode.NORMAL, 100, false);
doc.selection.deselect();
'created=' + doc.name + ';width=' + doc.width.as('px') + ';height=' + doc.height.as('px') + ';resolution=${resolution}';`;
}

function activeDocumentInfoJsx() {
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var doc = app.activeDocument;
var active = '';
try { active = doc.activeLayer.name; } catch(e) { active = ''; }
'name=' + doc.name + ';width=' + doc.width.as('px') + ';height=' + doc.height.as('px') + ';resolution=' + doc.resolution + ';mode=' + doc.mode + ';layers=' + doc.layers.length + ';activeLayer=' + active;`;
}

function duplicateActiveLayerJsx(args) {
  const name = args.layerName ? psString(args.layerName) : '';
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var layer = app.activeDocument.activeLayer.duplicate();
${name ? `layer.name='${name}';` : ''}
'duplicated=' + layer.name;`;
}

function selectRectangleJsx(args) {
  const x = Number(args.x);
  const y = Number(args.y);
  const w = Number(args.width);
  const h = Number(args.height);
  const feather = Number(args.feather || 0);
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var doc = app.activeDocument;
doc.selection.select([[${x},${y}],[${x + w},${y}],[${x + w},${y + h}],[${x},${y + h}]]);
${feather > 0 ? `doc.selection.feather(${feather});` : ''}
'selected rectangle x=${x};y=${y};width=${w};height=${h};feather=${feather}';`;
}

function contentAwareFillSelectionJsx(args) {
  const opacity = Math.round(args.opacity ?? 100);
  const deselect = args.deselect !== false;
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var desc = new ActionDescriptor();
desc.putEnumerated(charIDToTypeID('Usng'), charIDToTypeID('FlCn'), stringIDToTypeID('contentAware'));
desc.putUnitDouble(charIDToTypeID('Opct'), charIDToTypeID('#Prc'), ${opacity});
desc.putEnumerated(charIDToTypeID('Md  '), charIDToTypeID('BlnM'), charIDToTypeID('Nrml'));
executeAction(charIDToTypeID('Fl  '), desc, DialogModes.NO);
${deselect ? 'app.activeDocument.selection.deselect();' : ''}
'content-aware fill complete;opacity=${opacity};deselect=${deselect}';`;
}

function solidColorLayerJsx(args) {
  const name = psString(args.layerName || 'solid color layer');
  const color = args.color || [255, 255, 255];
  const opacity = Math.round(args.opacity ?? 100);
  const b = args.bounds;
  let selection = 'doc.selection.select([[0,0],[doc.width.as("px"),0],[doc.width.as("px"),doc.height.as("px")],[0,doc.height.as("px")]]);';
  if (Array.isArray(b)) {
    const x = Number(b[0]), y = Number(b[1]), w = Number(b[2]), h = Number(b[3]);
    selection = `doc.selection.select([[${x},${y}],[${x + w},${y}],[${x + w},${y + h}],[${x},${y + h}]]);`;
  }
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var doc = app.activeDocument;
var layer = doc.artLayers.add(); layer.name='${name}'; layer.opacity=${opacity};
var c = new SolidColor(); c.rgb.red=${color[0]}; c.rgb.green=${color[1]}; c.rgb.blue=${color[2]};
${selection}
doc.selection.fill(c, ColorBlendMode.NORMAL, 100, false);
doc.selection.deselect();
'solid color layer=' + layer.name;`;
}

function textLayerJsx(args) {
  const text = psString(args.text);
  const x = Number(args.x);
  const y = Number(args.y);
  const size = Math.round(args.size || 72);
  const color = args.color || [20, 20, 20];
  const name = psString(args.layerName || 'text layer');
  const font = args.font ? psString(args.font) : '';
  const justification = args.justification || 'left';
  const width = args.width ? Number(args.width) : 0;
  const justMap = { left: 'Justification.LEFT', center: 'Justification.CENTER', right: 'Justification.RIGHT' };
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var doc = app.activeDocument;
var layer = doc.artLayers.add(); layer.kind = LayerKind.TEXT; layer.name='${name}';
var ti = layer.textItem; ti.contents='${text}'; ti.position=[${x},${y}]; ti.size=${size};
${font ? `try { ti.font='${font}'; } catch(e) {}` : ''}
${width > 0 ? `try { ti.kind = TextType.PARAGRAPHTEXT; ti.width = new UnitValue(${width}, 'px'); } catch(e) {}` : ''}
try { ti.justification = ${justMap[justification] || 'Justification.LEFT'}; } catch(e) {}
var c = new SolidColor(); c.rgb.red=${color[0]}; c.rgb.green=${color[1]}; c.rgb.blue=${color[2]}; ti.color = c;
'text layer=' + layer.name;`;
}

function copyPatchAsLayerJsx(args) {
  const b = args.sourceBounds;
  const sx = Number(b[0]), sy = Number(b[1]), sw = Number(b[2]), sh = Number(b[3]);
  const tx = Number(args.targetX), ty = Number(args.targetY);
  const name = psString(args.layerName || 'copied patch');
  const opacity = Math.round(args.opacity ?? 100);
  const feather = Number(args.feather || 0);
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var doc = app.activeDocument;
doc.selection.select([[${sx},${sy}],[${sx + sw},${sy}],[${sx + sw},${sy + sh}],[${sx},${sy + sh}]]);
${feather > 0 ? `doc.selection.feather(${feather});` : ''}
doc.selection.copy(true);
var layer = doc.paste();
layer.name='${name}'; layer.opacity=${opacity};
layer.translate(${tx - sx}, ${ty - sy});
doc.selection.deselect();
'patch layer=' + layer.name + ';source=${sx},${sy},${sw},${sh};target=${tx},${ty}';`;
}

function brushStrokeJsx(args) {
  const pts = JSON.stringify(args.points);
  const name = psString(args.layerName || 'brush stroke');
  const color = args.color || [30, 30, 30];
  const size = Math.round(args.size || 12);
  const opacity = Math.round(args.opacity ?? 100);
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
app.visible = true;
var pts = ${pts};
var doc = app.activeDocument;
var layer = doc.artLayers.add(); layer.name='${name}'; layer.opacity=${opacity};
var c = new SolidColor(); c.rgb.red=${color[0]}; c.rgb.green=${color[1]}; c.rgb.blue=${color[2]}; app.foregroundColor = c;
try {
  var bd = new ActionDescriptor();
  var br = new ActionReference();
  br.putClass(charIDToTypeID('Brsh'));
  bd.putReference(charIDToTypeID('null'), br);
  var d2 = new ActionDescriptor();
  d2.putUnitDouble(charIDToTypeID('Dmtr'), charIDToTypeID('#Pxl'), ${size});
  bd.putObject(charIDToTypeID('Usng'), charIDToTypeID('Brsh'), d2);
  executeAction(charIDToTypeID('Mk  '), bd, DialogModes.NO);
} catch(e) {}
var spi = new SubPathInfo(); spi.closed = false; spi.operation = ShapeOperation.SHAPEXOR;
var arr = [];
for (var i=0; i<pts.length; i++) {
  var p = new PathPointInfo(); p.kind = PointKind.CORNERPOINT;
  p.anchor = [pts[i][0], pts[i][1]]; p.leftDirection = p.anchor; p.rightDirection = p.anchor; arr.push(p);
}
spi.entireSubPath = arr;
var path = doc.pathItems.add('${name} path', [spi]);
path.strokePath(ToolType.BRUSH);
path.remove();
'brush stroke=' + layer.name + ';points=' + pts.length + ';size=${size}';`;
}

function placeImageJsx(args) {
  const path = psString(args.filePath.replace(/\\/g, '/'));
  const x = Number(args.x || 0);
  const y = Number(args.y || 0);
  const scale = Number(args.scalePercent || 100);
  const name = args.layerName ? psString(args.layerName) : '';
  return `#target photoshop
if (app.documents.length < 1) throw new Error('No active Photoshop document.');
var f = new File('${path}');
if (!f.exists) throw new Error('File not found: ${path}');
var desc = new ActionDescriptor();
desc.putPath(charIDToTypeID('null'), f);
desc.putEnumerated(charIDToTypeID('FTcs'), charIDToTypeID('QCSt'), charIDToTypeID('Qcsa'));
executeAction(charIDToTypeID('Plc '), desc, DialogModes.NO);
var layer = app.activeDocument.activeLayer;
${name ? `layer.name='${name}';` : ''}
if (${scale} != 100) layer.resize(${scale}, ${scale}, AnchorPosition.TOPLEFT);
layer.translate(${x}, ${y});
'placed image=' + layer.name + ';path=${path}';`;
}

function posterLayoutJsx(args) {
  const width = Math.round(args.width);
  const height = Math.round(args.height);
  const title = psString(args.title);
  const subtitle = psString(args.subtitle || '');
  const cta = psString(args.cta || '');
  const theme = args.theme || 'clean';
  const outputPsd = args.outputPsd ? psString(args.outputPsd.replace(/\\/g, '/')) : '';
  const outputPng = args.outputPng ? psString(args.outputPng.replace(/\\/g, '/')) : '';
  const palettes = {
    light: { bg: [246, 247, 242], ink: [28, 34, 36], accent: [26, 114, 124] },
    dark: { bg: [22, 24, 27], ink: [244, 241, 232], accent: [232, 174, 84] },
    warm: { bg: [243, 231, 212], ink: [45, 35, 29], accent: [176, 72, 52] },
    clean: { bg: [242, 244, 246], ink: [24, 29, 33], accent: [54, 103, 178] }
  };
  const p = palettes[theme] || palettes.clean;
  return `#target photoshop
app.displayDialogs = DialogModes.NO;
app.visible = true;
function color(r,g,b){ var c = new SolidColor(); c.rgb.red=r; c.rgb.green=g; c.rgb.blue=b; return c; }
function fillRect(name, x,y,w,h,c, opacity){
  var l=app.activeDocument.artLayers.add(); l.name=name; l.opacity=opacity;
  app.activeDocument.selection.select([[x,y],[x+w,y],[x+w,y+h],[x,y+h]]);
  app.activeDocument.selection.fill(c, ColorBlendMode.NORMAL, 100, false);
  app.activeDocument.selection.deselect(); return l;
}
function text(name, body, x,y,size,c,width,just){
  var l=app.activeDocument.artLayers.add(); l.kind=LayerKind.TEXT; l.name=name;
  var t=l.textItem; t.contents=body; t.position=[x,y]; t.size=size; t.color=c;
  if(width>0){ try{ t.kind=TextType.PARAGRAPHTEXT; t.width=new UnitValue(width,'px'); }catch(e){} }
  try{ t.justification=just; }catch(e){}
  return l;
}
function savePsd(path){ var f=new File(path); var o=new PhotoshopSaveOptions(); o.layers=true; app.activeDocument.saveAs(f,o,true,Extension.LOWERCASE); }
function savePng(path){ var f=new File(path); var o=new PNGSaveOptions(); app.activeDocument.saveAs(f,o,true,Extension.LOWERCASE); }
var doc = app.documents.add(${width}, ${height}, 144, 'editable_poster_layout', NewDocumentMode.RGB, DocumentFill.WHITE);
fillRect('background',0,0,${width},${height},color(${p.bg.join(',')}),100);
fillRect('accent band',0,Math.round(${height}*0.68),${width},Math.round(${height}*0.32),color(${p.accent.join(',')}),100);
fillRect('image/content placeholder',Math.round(${width}*0.08),Math.round(${height}*0.10),Math.round(${width}*0.84),Math.round(${height}*0.42),color(218,224,226),100);
text('title','${title}',Math.round(${width}*0.08),Math.round(${height}*0.60),Math.round(${height}*0.065),color(${p.ink.join(',')}),Math.round(${width}*0.84),Justification.LEFT);
${subtitle ? `text('subtitle','${subtitle}',Math.round(${width}*0.08),Math.round(${height}*0.70),Math.round(${height}*0.026),color(${p.bg.join(',')}),Math.round(${width}*0.62),Justification.LEFT);` : ''}
${cta ? `fillRect('cta background',Math.round(${width}*0.08),Math.round(${height}*0.84),Math.round(${width}*0.34),Math.round(${height}*0.07),color(${p.bg.join(',')}),100); text('cta','${cta}',Math.round(${width}*0.105),Math.round(${height}*0.885),Math.round(${height}*0.023),color(${p.accent.join(',')}),Math.round(${width}*0.28),Justification.CENTER);` : ''}
${outputPsd ? `savePsd('${outputPsd}');` : ''}
${outputPng ? `savePng('${outputPng}');` : ''}
'poster layout created=${width}x${height};theme=${theme}';`;
}

async function callTool(name, args) {
  if (name === 'photoshop_live_get_session_info') {
    const out = await runPowerShell(`
$ErrorActionPreference = 'Stop'
$app = New-Object -ComObject Photoshop.Application
$app.Visible = $true
$count = $app.Documents.Count
Write-Output (@{ success = $true; version = $app.Version; documents = $count } | ConvertTo-Json -Compress)
`, 30000);
    return textResult(out);
  }
  if (name === 'photoshop_live_run_jsx') {
    const out = await runJsx(args.jsx, args.timeoutMs || 120000);
    return textResult(out || 'JSX executed');
  }
  if (name === 'photoshop_live_draw_polyline') {
    const out = await runJsx(polylineJsx(args), 120000);
    return textResult(out || 'Polyline drawn');
  }
  if (name === 'photoshop_live_draw_watercolor_scene') {
    const out = await runJsx(watercolorSceneJsx(args), 300000);
    return textResult(out || 'Watercolor scene complete');
  }
  if (name === 'photoshop_live_save_active_document') {
    const out = await runJsx(saveJsx(args), 120000);
    return textResult(out || 'Document saved');
  }
  if (name === 'photoshop_live_open_document') {
    const out = await runJsx(openDocumentJsx(args), 120000);
    return textResult(out || 'Document opened');
  }
  if (name === 'photoshop_live_create_document') {
    const out = await runJsx(createDocumentJsx(args), 120000);
    return textResult(out || 'Document created');
  }
  if (name === 'photoshop_live_get_active_document_info') {
    const out = await runJsx(activeDocumentInfoJsx(), 30000);
    return textResult(out || 'Document inspected');
  }
  if (name === 'photoshop_live_duplicate_active_layer') {
    const out = await runJsx(duplicateActiveLayerJsx(args), 60000);
    return textResult(out || 'Layer duplicated');
  }
  if (name === 'photoshop_live_select_rectangle') {
    const out = await runJsx(selectRectangleJsx(args), 60000);
    return textResult(out || 'Rectangle selected');
  }
  if (name === 'photoshop_live_content_aware_fill_selection') {
    const out = await runJsx(contentAwareFillSelectionJsx(args), 120000);
    return textResult(out || 'Content-aware fill complete');
  }
  if (name === 'photoshop_live_create_solid_color_layer') {
    const out = await runJsx(solidColorLayerJsx(args), 60000);
    return textResult(out || 'Solid color layer created');
  }
  if (name === 'photoshop_live_create_text_layer') {
    const out = await runJsx(textLayerJsx(args), 60000);
    return textResult(out || 'Text layer created');
  }
  if (name === 'photoshop_live_copy_patch_as_layer') {
    const out = await runJsx(copyPatchAsLayerJsx(args), 120000);
    return textResult(out || 'Patch copied');
  }
  if (name === 'photoshop_live_brush_stroke') {
    const out = await runJsx(brushStrokeJsx(args), 120000);
    return textResult(out || 'Brush stroke drawn');
  }
  if (name === 'photoshop_live_place_image') {
    const out = await runJsx(placeImageJsx(args), 120000);
    return textResult(out || 'Image placed');
  }
  if (name === 'photoshop_live_create_poster_layout') {
    const out = await runJsx(posterLayoutJsx(args), 180000);
    return textResult(out || 'Poster layout created');
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handle(message) {
  activeRequests += 1;
  const { id, method, params } = message;
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'photoshop-live', version: '0.1.0' }
        }
      });
      return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    if (method === 'tools/call') {
      const result = await callTool(params.name, params.arguments || {});
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: toolError(err.message || String(err)) });
  } finally {
    activeRequests -= 1;
    maybeExit();
  }
}

function parseFrames() {
  while (true) {
    if (buffer.length === 0) return;
    const prefix = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
    if (!/^\s*content-length:/i.test(prefix)) {
      const lineEnd = buffer.indexOf('\n');
      if (lineEnd < 0) return;
      const line = buffer.subarray(0, lineEnd).toString('utf8').trim();
      buffer = buffer.subarray(lineEnd + 1);
      if (!line) continue;
      outputFraming = 'line';
      handle(JSON.parse(line));
      continue;
    }

    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const header = buffer.slice(0, headerEnd).toString('utf8');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) {
      buffer = Buffer.alloc(0);
      return;
    }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + length;
    if (buffer.length < bodyEnd) return;
    const raw = buffer.slice(bodyStart, bodyEnd).toString('utf8');
    buffer = buffer.slice(bodyEnd);
    outputFraming = 'content-length';
    handle(JSON.parse(raw));
  }
}

process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  parseFrames();
});

process.stdin.on('end', () => { inputEnded = true; maybeExit(); });
