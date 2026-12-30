#!/usr/bin/env node
'use strict'

// AutoCAD Live is intentionally implemented without a hidden Python venv.  The
// desktop app already ships Node/Electron, while AutoCAD exposes a stable COM
// automation API on Windows.  Each tool call runs a short PowerShell COM
// transaction, so a failed call cannot take down the MCP process.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

let inputBuffer = Buffer.alloc(0)
let outputFraming = 'content-length'
let activeRequests = 0
let inputEnded = false

function maybeExit() {
  if (inputEnded && activeRequests === 0) process.exit(0)
}

function send(message) {
  const json = JSON.stringify(message)
  if (outputFraming === 'line') {
    process.stdout.write(`${json}\n`)
    return
  }
  const body = Buffer.from(json, 'utf8')
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n${json}`)
}

function textResult(text) {
  return { content: [{ type: 'text', text: String(text ?? '') }] }
}

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: String(message || 'AutoCAD MCP tool failed') }] }
}

function readablePowerShellError(value) {
  const text = String(value || '').trim()
  if (/80040154|NoCOMClassIdentified|AutoCAD\.Application/i.test(text)) {
    return 'AutoCAD COM 不可用：请确认本机已安装 AutoCAD，并先启动一次 AutoCAD。'
  }
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

function runPowerShell(script, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    // Passing the full script through -EncodedCommand exceeds Windows' command
    // line limit for the drawing-plan tools.  A per-call temp script keeps the
    // command line small and is removed on every exit path.
    const scriptPath = path.join(os.tmpdir(), `evai-autocad-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.ps1`)
    try {
      // PowerShell 5 needs a BOM to recognize a UTF-8 script reliably.
      fs.writeFileSync(scriptPath, `\uFEFF${script}`, 'utf8')
    } catch (error) {
      reject(error)
      return
    }
    const cleanup = () => { try { fs.unlinkSync(scriptPath) } catch {} }
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })

    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      cleanup()
      reject(new Error(`PowerShell timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearTimeout(timer)
      cleanup()
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      cleanup()
      const output = stdout.trim()
      if (code === 0 && !output && stderr.trim()) reject(new Error(readablePowerShellError(stderr)))
      else if (code === 0) resolve(output)
      else reject(new Error(readablePowerShellError(stderr.trim() || output || `PowerShell exited with ${code}`)))
    })
  })
}

function cadScript(payload) {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  return `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$payload = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPayload}')) | ConvertFrom-Json

function Get-Point($value) {
  if ($value -is [System.Array]) {
    if ($value.Count -lt 2) { throw 'A point needs at least x and y.' }
    return @([double]$value[0], [double]$value[1], [double](if ($value.Count -gt 2) { $value[2] } else { 0 }))
  }
  if ($null -eq $value.x -or $null -eq $value.y) { throw 'A point needs x and y.' }
  return @([double]$value.x, [double]$value.y, [double](if ($null -ne $value.z) { $value.z } else { 0 }))
}

function Get-ExistingAutoCad() {
  try { return [Runtime.InteropServices.Marshal]::GetActiveObject('AutoCAD.Application') } catch { return $null }
}

function Get-AutoCad([bool]$start, [bool]$visible) {
  $app = Get-ExistingAutoCad
  if ($null -eq $app -and $start) {
    try { $app = New-Object -ComObject AutoCAD.Application } catch {
      $acadExe = $null
      if ($env:AUTOCAD_INSTALL_DIR) {
        $candidate = Join-Path $env:AUTOCAD_INSTALL_DIR 'acad.exe'
        if (Test-Path -LiteralPath $candidate) { $acadExe = $candidate }
      }
      if ($acadExe) {
        Start-Process -FilePath $acadExe | Out-Null
        Start-Sleep -Seconds 3
        $app = Get-ExistingAutoCad
      }
      if ($null -eq $app) { throw ('Unable to connect to AutoCAD through COM. Install AutoCAD and set AUTOCAD_INSTALL_DIR if it is not on PATH. ' + $_.Exception.Message) }
    }
  }
  if ($null -eq $app) { return $null }
  if ($visible) { $app.Visible = $true }
  return $app
}

function Get-Document($app, [bool]$create) {
  if ($null -eq $app) { return $null }
  $doc = $null
  try { $doc = $app.ActiveDocument } catch {}
  if ($null -eq $doc -and $create) { $doc = $app.Documents.Add() }
  return $doc
}

function Ensure-Layer($doc, $name, $color, $linetype, $lineweight, [bool]$makeCurrent) {
  if ([string]::IsNullOrWhiteSpace([string]$name)) { return $null }
  try { $layer = $doc.Layers.Item([string]$name) } catch { $layer = $doc.Layers.Add([string]$name) }
  if ($null -ne $color) { $layer.Color = [int]$color }
  if (-not [string]::IsNullOrWhiteSpace([string]$linetype)) { try { $layer.Linetype = [string]$linetype } catch {} }
  if ($null -ne $lineweight) { try { $layer.Lineweight = [int]$lineweight } catch {} }
  if ($makeCurrent) { $doc.ActiveLayer = $layer }
  return $layer
}

function Apply-EntityStyle($entity, $layer, $color) {
  if ($null -ne $layer) { $entity.Layer = [string]$layer.Name }
  if ($null -ne $color) { $entity.Color = [int]$color }
  return $entity
}

function Add-Line($doc, $start, $end, $layer, $color) {
  $entity = $doc.ModelSpace.AddLine((Get-Point $start), (Get-Point $end))
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Add-Polyline($doc, $points, [bool]$closed, $layer, $color) {
  if ($null -eq $points -or $points.Count -lt 2) { throw 'A polyline needs at least two points.' }
  $coords = New-Object System.Collections.Generic.List[double]
  foreach ($point in $points) { $p = Get-Point $point; [void]$coords.Add($p[0]); [void]$coords.Add($p[1]) }
  $entity = $doc.ModelSpace.AddLightWeightPolyline([double[]]$coords.ToArray())
  $entity.Closed = $closed
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Add-Rectangle($doc, $corner1, $corner2, $layer, $color) {
  $a = Get-Point $corner1; $b = Get-Point $corner2
  return Add-Polyline $doc @(@($a[0], $a[1]), @($b[0], $a[1]), @($b[0], $b[1]), @($a[0], $b[1])) $true $layer $color
}

function Add-Circle($doc, $center, [double]$radius, $layer, $color) {
  if ($radius -le 0) { throw 'Circle radius must be greater than zero.' }
  $entity = $doc.ModelSpace.AddCircle((Get-Point $center), $radius)
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Add-Arc($doc, $center, [double]$radius, [double]$startDegrees, [double]$endDegrees, $layer, $color) {
  if ($radius -le 0) { throw 'Arc radius must be greater than zero.' }
  $entity = $doc.ModelSpace.AddArc((Get-Point $center), $radius, $startDegrees * [Math]::PI / 180, $endDegrees * [Math]::PI / 180)
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Add-Text($doc, $text, $insert, [double]$height, [double]$rotation, $layer, $color) {
  if ($height -le 0) { throw 'Text height must be greater than zero.' }
  $entity = $doc.ModelSpace.AddText([string]$text, (Get-Point $insert), $height)
  $entity.Rotation = $rotation * [Math]::PI / 180
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Add-MText($doc, $text, $insert, [double]$width, [double]$height, $layer, $color) {
  if ($width -le 0 -or $height -le 0) { throw 'MText width and height must be greater than zero.' }
  $entity = $doc.ModelSpace.AddMText((Get-Point $insert), $width, [string]$text)
  $entity.Height = $height
  Apply-EntityStyle $entity (Ensure-Layer $doc $layer $null $null $null $false) $color | Out-Null
  return $entity
}

function Invoke-DrawingOperation($doc, $operation) {
  $name = [string]($operation.name)
  if ([string]::IsNullOrWhiteSpace($name)) { $name = [string]($operation.type) }
  switch ($name) {
    'draw_line' { Add-Line $doc $operation.start $operation.end $operation.layer $operation.color | Out-Null; return 'line' }
    'draw_polyline' { Add-Polyline $doc $operation.points ([bool]$operation.closed) $operation.layer $operation.color | Out-Null; return 'polyline' }
    'draw_rectangle' { Add-Rectangle $doc $operation.corner1 $operation.corner2 $operation.layer $operation.color | Out-Null; return 'rectangle' }
    'draw_circle' { Add-Circle $doc $operation.center ([double]$operation.radius) $operation.layer $operation.color | Out-Null; return 'circle' }
    'draw_arc' { Add-Arc $doc $operation.center ([double]$operation.radius) ([double]$operation.start_angle_degrees) ([double]$operation.end_angle_degrees) $operation.layer $operation.color | Out-Null; return 'arc' }
    'add_text' { Add-Text $doc $operation.text $operation.insert ([double]$operation.height) ([double]$operation.rotation_degrees) $operation.layer $operation.color | Out-Null; return 'text' }
    'add_mtext' { Add-MText $doc $operation.text $operation.insert ([double]$operation.width) ([double]$operation.height) $operation.layer $operation.color | Out-Null; return 'mtext' }
    default { throw ('Unsupported drawing operation: ' + $name) }
  }
}

$action = [string]$payload.action
$args = $payload.args
$needsCad = $action -notin @('cad_status')
$app = Get-AutoCad $needsCad ([bool]$args.visible)
if ($action -eq 'cad_status' -and $null -eq $app -and [bool]$args.open_if_missing) { $app = Get-AutoCad $true $true }

switch ($action) {
  'cad_status' {
    if ($null -eq $app) { @{ ok = $false; connected = $false; error = 'AutoCAD is not running.' } | ConvertTo-Json -Compress; break }
    $doc = Get-Document $app $false
    @{ ok = $true; connected = $true; version = [string]$app.Version; documents = [int]$app.Documents.Count; activeDocument = if ($null -ne $doc) { [string]$doc.Name } else { $null }; modelSpaceEntities = if ($null -ne $doc) { [int]$doc.ModelSpace.Count } else { 0 } } | ConvertTo-Json -Compress; break
  }
  'open_autocad' {
    $doc = if ([bool]$args.new_document) { $app.Documents.Add() } else { Get-Document $app $true }
    if ($null -eq $doc) { throw 'AutoCAD did not return an active drawing.' }
    @{ ok = $true; connected = $true; document = [string]$doc.Name; visible = [bool]$app.Visible } | ConvertTo-Json -Compress; break
  }
  'new_drawing' {
    $doc = $app.Documents.Add()
    if ([bool]$args.visible) { $app.Visible = $true }
    @{ ok = $true; document = [string]$doc.Name } | ConvertTo-Json -Compress; break
  }
  default {
    $doc = Get-Document $app $true
    if ($null -eq $doc) { throw 'AutoCAD did not return an active drawing.' }
    switch ($action) {
      'set_units' {
        $units = @{ unitless = 0; inches = 1; feet = 2; miles = 3; mm = 4; cm = 5; m = 6; km = 7; microinches = 8; mils = 9; yards = 10; angstroms = 11; nanometers = 12; microns = 13; decimeters = 14; decameters = 15; hectometers = 16; gigameters = 17; astronomical = 18; lightyears = 19; parsecs = 20 }
        $key = ([string]$args.unit).ToLowerInvariant()
        if (-not $units.ContainsKey($key)) { throw ('Unsupported drawing unit: ' + $args.unit) }
        $doc.SetVariable('INSUNITS', [int]$units[$key])
        if ($null -ne $args.precision) { $doc.SetVariable('LUPREC', [int]$args.precision) }
        @{ ok = $true; unit = $key; precision = $args.precision } | ConvertTo-Json -Compress; break
      }
      'create_layer' { $layer = Ensure-Layer $doc $args.name $args.color $args.linetype $args.lineweight ([bool]$args.make_current); @{ ok = $true; layer = [string]$layer.Name; color = [int]$layer.Color } | ConvertTo-Json -Compress; break }
      'set_current_layer' { $layer = Ensure-Layer $doc $args.name $args.color $null $null $true; @{ ok = $true; layer = [string]$layer.Name } | ConvertTo-Json -Compress; break }
      'draw_line' { Add-Line $doc $args.start $args.end $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'draw_line'; entities = 1 } | ConvertTo-Json -Compress; break }
      'draw_polyline' { Add-Polyline $doc $args.points ([bool]$args.closed) $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'draw_polyline'; entities = 1 } | ConvertTo-Json -Compress; break }
      'draw_rectangle' { Add-Rectangle $doc $args.corner1 $args.corner2 $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'draw_rectangle'; entities = 1 } | ConvertTo-Json -Compress; break }
      'draw_circle' { Add-Circle $doc $args.center ([double]$args.radius) $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'draw_circle'; entities = 1 } | ConvertTo-Json -Compress; break }
      'draw_arc' { Add-Arc $doc $args.center ([double]$args.radius) ([double]$args.start_angle_degrees) ([double]$args.end_angle_degrees) $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'draw_arc'; entities = 1 } | ConvertTo-Json -Compress; break }
      'add_text' { $textHeight = if ($null -ne $args.height) { [double]$args.height } else { 100 }; $textRotation = if ($null -ne $args.rotation_degrees) { [double]$args.rotation_degrees } else { 0 }; Add-Text $doc $args.text $args.insert $textHeight $textRotation $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'add_text'; entities = 1 } | ConvertTo-Json -Compress; break }
      'add_mtext' { $mtextWidth = if ($null -ne $args.width) { [double]$args.width } else { 1000 }; $mtextHeight = if ($null -ne $args.height) { [double]$args.height } else { 100 }; Add-MText $doc $args.text $args.insert $mtextWidth $mtextHeight $args.layer $args.color | Out-Null; @{ ok = $true; operation = 'add_mtext'; entities = 1 } | ConvertTo-Json -Compress; break }
      'draw_wall' {
        $a = Get-Point $args.start; $b = Get-Point $args.end; $thickness = [double]$args.thickness
        if ($thickness -le 0) { throw 'Wall thickness must be greater than zero.' }
        $dx = $b[0] - $a[0]; $dy = $b[1] - $a[1]; $length = [Math]::Sqrt($dx * $dx + $dy * $dy)
        if ($length -le 0) { throw 'Wall start and end must differ.' }
        $nx = -$dy / $length * $thickness / 2; $ny = $dx / $length * $thickness / 2
        Add-Polyline $doc @(@($a[0] + $nx, $a[1] + $ny), @($b[0] + $nx, $b[1] + $ny), @($b[0] - $nx, $b[1] - $ny), @($a[0] - $nx, $a[1] - $ny)) $true $args.layer $args.color | Out-Null
        @{ ok = $true; operation = 'draw_wall'; entities = 1 } | ConvertTo-Json -Compress; break
      }
      'draw_door' {
        $hinge = Get-Point $args.hinge; $width = [double]$args.width; $angle = [double]$args.angle_degrees; $swing = [double]$args.swing_degrees
        if ($width -le 0) { throw 'Door width must be greater than zero.' }
        $r = $angle * [Math]::PI / 180; $end = @($hinge[0] + $width * [Math]::Cos($r), $hinge[1] + $width * [Math]::Sin($r), 0)
        Add-Line $doc $hinge $end $args.door_layer $null | Out-Null
        Add-Arc $doc $hinge $width $angle ($angle + $swing) $args.swing_layer $null | Out-Null
        @{ ok = $true; operation = 'draw_door'; entities = 2 } | ConvertTo-Json -Compress; break
      }
      'draw_window' {
        $a = Get-Point $args.start; $b = Get-Point $args.end; $spacing = if ($null -ne $args.frame_spacing) { [double]$args.frame_spacing } else { 40 }
        $dx = $b[0] - $a[0]; $dy = $b[1] - $a[1]; $length = [Math]::Sqrt($dx * $dx + $dy * $dy)
        if ($length -le 0) { throw 'Window start and end must differ.' }
        $nx = -$dy / $length; $ny = $dx / $length; Add-Line $doc $a $b $args.layer $args.color | Out-Null
        Add-Line $doc @($a[0] + $nx * $spacing, $a[1] + $ny * $spacing) @($b[0] + $nx * $spacing, $b[1] + $ny * $spacing) $args.layer $args.color | Out-Null
        Add-Line $doc @($a[0] - $nx * $spacing, $a[1] - $ny * $spacing) @($b[0] - $nx * $spacing, $b[1] - $ny * $spacing) $args.layer $args.color | Out-Null
        @{ ok = $true; operation = 'draw_window'; entities = 3 } | ConvertTo-Json -Compress; break
      }
      'execute_drawing_plan' {
        $results = @(); foreach ($operation in @($args.operations)) { $results += Invoke-DrawingOperation $doc $operation }
        if ([bool]$args.regen_after) { try { $doc.Regen(1) } catch {} }
        if ([bool]$args.zoom_after) { try { $app.ZoomExtents() } catch {} }
        @{ ok = $true; operation = 'execute_drawing_plan'; completed = $results.Count; operations = $results } | ConvertTo-Json -Compress -Depth 8; break
      }
      'zoom_extents' { $app.ZoomExtents(); @{ ok = $true; operation = 'zoom_extents' } | ConvertTo-Json -Compress; break }
      'save_as' { $target = [IO.Path]::GetFullPath([string]$args.path); $parent = Split-Path -Parent $target; if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }; $doc.SaveAs($target); @{ ok = $true; operation = 'save_as'; path = $target } | ConvertTo-Json -Compress; break }
      'send_command' { $doc.SendCommand(([string]$args.command).TrimEnd() + [Environment]::NewLine); @{ ok = $true; operation = 'send_command' } | ConvertTo-Json -Compress; break }
      default { throw ('Unknown AutoCAD tool: ' + $action) }
    }
  }
}
`
}

const pointSchema = () => ({
  anyOf: [
    { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 3 },
    { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'y'], additionalProperties: false },
  ],
})

const tool = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
})

const tools = [
  tool('open_autocad', 'Open or attach to AutoCAD and make sure an active drawing exists.', { visible: { type: 'boolean' }, new_document: { type: 'boolean' } }),
  tool('cad_status', 'Return AutoCAD connection and active drawing status.', { open_if_missing: { type: 'boolean' } }),
  tool('new_drawing', 'Create a new AutoCAD drawing.', { visible: { type: 'boolean' } }),
  tool('set_units', 'Set drawing insertion units.', { unit: { type: 'string' }, precision: { type: 'integer' } }, ['unit']),
  tool('create_layer', 'Create or update a layer.', { name: { type: 'string' }, color: { type: 'integer' }, linetype: { type: 'string' }, lineweight: { type: ['integer', 'null'] }, make_current: { type: 'boolean' } }, ['name']),
  tool('set_current_layer', 'Create a layer if needed and set it as active.', { name: { type: 'string' }, color: { type: 'integer' } }, ['name']),
  tool('draw_line', 'Draw a line.', { start: pointSchema(), end: pointSchema(), layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['start', 'end']),
  tool('draw_polyline', 'Draw a lightweight 2D polyline.', { points: { type: 'array', items: pointSchema(), minItems: 2 }, closed: { type: 'boolean' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['points']),
  tool('draw_rectangle', 'Draw an axis-aligned rectangle.', { corner1: pointSchema(), corner2: pointSchema(), layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['corner1', 'corner2']),
  tool('draw_circle', 'Draw a circle.', { center: pointSchema(), radius: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['center', 'radius']),
  tool('draw_arc', 'Draw an arc using degrees.', { center: pointSchema(), radius: { type: 'number' }, start_angle_degrees: { type: 'number' }, end_angle_degrees: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['center', 'radius', 'start_angle_degrees', 'end_angle_degrees']),
  tool('add_text', 'Add single-line text.', { text: { type: 'string' }, insert: pointSchema(), height: { type: 'number' }, rotation_degrees: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['text', 'insert']),
  tool('add_mtext', 'Add multiline text.', { text: { type: 'string' }, insert: pointSchema(), width: { type: 'number' }, height: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['text', 'insert']),
  tool('draw_wall', 'Draw a closed rectangular wall centered on start-end.', { start: pointSchema(), end: pointSchema(), thickness: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['start', 'end', 'thickness']),
  tool('draw_door', 'Draw a door leaf and swing arc.', { hinge: pointSchema(), width: { type: 'number' }, angle_degrees: { type: 'number' }, swing_degrees: { type: 'number' }, door_layer: { type: 'string' }, swing_layer: { type: 'string' } }, ['hinge', 'width', 'angle_degrees', 'swing_degrees']),
  tool('draw_window', 'Draw a three-line window symbol.', { start: pointSchema(), end: pointSchema(), frame_spacing: { type: 'number' }, layer: { type: 'string' }, color: { type: ['integer', 'null'] } }, ['start', 'end']),
  tool('execute_drawing_plan', 'Execute a batch of drawing operations.', { operations: { type: 'array', items: { type: 'object', additionalProperties: true }, minItems: 1 }, zoom_after: { type: 'boolean' }, regen_after: { type: 'boolean' }, stop_on_error: { type: 'boolean' } }, ['operations']),
  tool('zoom_extents', 'Zoom AutoCAD to drawing extents.'),
  tool('save_as', 'Save the active drawing to a DWG/DXF path.', { path: { type: 'string' } }, ['path']),
  tool('send_command', 'Send a raw AutoCAD command string.', { command: { type: 'string' } }, ['command']),
]

async function callTool(name, args) {
  const timeout = name === 'execute_drawing_plan' ? 300000 : 120000
  return textResult(await runPowerShell(cadScript({ action: name, args }), timeout))
}

async function handle(message) {
  activeRequests += 1
  const { id, method, params } = message
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'autocad-live', version: '2.0.0' } } })
      return
    }
    if (method === 'notifications/initialized') return
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools } }); return }
    if (method === 'tools/call') {
      const result = await callTool(params?.name, params?.arguments || {})
      send({ jsonrpc: '2.0', id, result })
      return
    }
    if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  } catch (error) {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: toolError(error.message || String(error)) })
  } finally {
    activeRequests -= 1
    maybeExit()
  }
}

function parseFrames() {
  while (inputBuffer.length > 0) {
    const prefix = inputBuffer.subarray(0, Math.min(inputBuffer.length, 64)).toString('utf8')
    if (/^\s*content-length:/i.test(prefix)) {
      const headerEnd = inputBuffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const header = inputBuffer.subarray(0, headerEnd).toString('utf8')
      const match = /content-length:\s*(\d+)/i.exec(header)
      if (!match) { inputBuffer = inputBuffer.subarray(headerEnd + 4); continue }
      const length = Number(match[1]); const bodyStart = headerEnd + 4; const bodyEnd = bodyStart + length
      if (inputBuffer.length < bodyEnd) return
      const raw = inputBuffer.subarray(bodyStart, bodyEnd).toString('utf8'); inputBuffer = inputBuffer.subarray(bodyEnd); outputFraming = 'content-length'
      try { void handle(JSON.parse(raw)) } catch {}
      continue
    }
    const lineEnd = inputBuffer.indexOf('\n')
    if (lineEnd < 0) return
    const line = inputBuffer.subarray(0, lineEnd).toString('utf8').trim(); inputBuffer = inputBuffer.subarray(lineEnd + 1)
    if (!line) continue
    outputFraming = 'line'
    try { void handle(JSON.parse(line)) } catch {}
  }
}

process.stdin.on('data', (chunk) => { inputBuffer = Buffer.concat([inputBuffer, chunk]); parseFrames() })
process.stdin.on('end', () => { inputEnded = true; maybeExit() })
