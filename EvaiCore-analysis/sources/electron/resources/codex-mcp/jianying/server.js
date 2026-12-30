#!/usr/bin/env node
'use strict'

// JianYing/CapCut MCP runs the vendored capcut-cli package with the same
// Electron-as-Node runtime as this bridge. It never discovers or downloads a
// system Node/npm/npx runtime.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const presetDir = __dirname
const bundledCapcutCliPath = path.join(presetDir, 'vendor', 'capcut-cli', 'dist', 'index.js')
const bundledCapcutPackagePath = path.join(presetDir, 'vendor', 'capcut-cli', 'package.json')
let inputBuffer = Buffer.alloc(0)
let outputFraming = 'content-length'
let activeRequests = 0
let inputEnded = false

function maybeExit() { if (inputEnded && activeRequests === 0) process.exit(0) }

function send(message) {
  const json = JSON.stringify(message)
  if (outputFraming === 'line') { process.stdout.write(`${json}\n`); return }
  const body = Buffer.from(json, 'utf8')
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n${json}`)
}

function textResult(value) { return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] } }
function toolError(message) { return { isError: true, content: [{ type: 'text', text: String(message || 'JianYing MCP tool failed') }] } }

function pathExecutable(candidate) {
  if (!candidate) return ''
  try { return fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : '' } catch { return '' }
}

function resolveCapcutCommand() {
  const cliPath = pathExecutable(bundledCapcutCliPath)
  const packagePath = pathExecutable(bundledCapcutPackagePath)
  if (!cliPath || !packagePath) return null

  let version = ''
  try { version = String(JSON.parse(fs.readFileSync(packagePath, 'utf8')).version || '') } catch {}
  return {
    command: process.execPath,
    args: [cliPath],
    source: 'bundled',
    version,
  }
}

function withJianyingNamespace(args) {
  const values = [...args]
  if (values.some((value) => value === '--help' || value === '-h' || value === '--version')) return values
  return values.includes('--jianying') ? values : [...values, '--jianying']
}

function runCommand(spec, args, cwd) {
  return new Promise((resolve, reject) => {
    const command = spec.command
    const commandArgs = [...(spec.args || []), ...withJianyingNamespace(args)]
    const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const shellArgs = [command, ...commandArgs].map((value) => {
      const text = String(value)
      return /^[A-Za-z0-9_./:=+-]+$/.test(text) ? text : `"${text.replace(/"/g, '""')}"`
    })
    const child = spawn(isCmdShim ? (process.env.ComSpec || 'cmd.exe') : command, isCmdShim ? ['/d', '/c', shellArgs.join(' ')] : commandArgs, {
      cwd: cwd || presetDir,
      env: { ...process.env },
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: isCmdShim,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (code) => resolve({ command: [command, ...commandArgs], cwd: cwd || process.cwd(), returncode: code ?? 1, stdout, stderr }))
  })
}

function parseSpec(spec) {
  if (typeof spec === 'string') {
    try { return JSON.parse(spec) } catch (error) { throw new Error(`spec must be valid JSON: ${error.message}`) }
  }
  if (!spec || typeof spec !== 'object') throw new Error('spec must be an object or JSON string')
  return spec
}

function withJianyingSpecDefaults(spec) {
  if (!Array.isArray(spec.operations)) return spec
  return {
    ...spec,
    operations: spec.operations.map((operation) => {
      if (!operation || typeof operation !== 'object') return operation
      if (!['transition', 'filter', 'effect'].includes(operation.op)) return operation
      if (Object.prototype.hasOwnProperty.call(operation, 'jianying')) return operation
      return { ...operation, jianying: true }
    }),
  }
}

async function capcutDoctor() {
  const spec = resolveCapcutCommand()
  if (!spec) return { ok: false, error: '内置 capcut-cli 运行时缺失，请重新安装 Evai。' }
  try {
    const result = await runCommand(spec, ['--help'])
    return { ok: result.returncode === 0, command: spec, help_output: result.stdout.slice(0, 4000), error_output: result.stderr.slice(0, 2000) }
  } catch (error) {
    return { ok: false, command: spec, error: error.message }
  }
}

async function buildDraftFromSpec(args) {
  const projectSpec = withJianyingSpecDefaults(parseSpec(args.spec))
  const rawOutputDir = String(args.output_dir || '').trim()
  if (!rawOutputDir) throw new Error('output_dir is required')
  const outputDir = path.resolve(rawOutputDir)
  if (outputDir === path.parse(outputDir).root) throw new Error('output_dir cannot be a filesystem root')
  if (fs.existsSync(outputDir)) throw new Error('output_dir already exists; choose a new draft directory')
  fs.mkdirSync(path.dirname(outputDir), { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jianying-mcp-'))
  const specPath = path.join(tempDir, 'project.json')
  try {
    fs.writeFileSync(specPath, JSON.stringify(projectSpec, null, 2), 'utf8')
    const spec = resolveCapcutCommand()
    if (!spec) return { ok: false, error: '内置 capcut-cli 运行时缺失，请重新安装 Evai。', output_dir: outputDir }
    const result = await runCommand(spec, ['compile', specPath, '--out', outputDir], args.working_dir)
    return { ...result, ok: result.returncode === 0, output_dir: outputDir }
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

async function runProjectCommand(command, args) {
  const spec = resolveCapcutCommand()
  if (!spec) return { ok: false, error: '内置 capcut-cli 运行时缺失，请重新安装 Evai。' }
  const result = await runCommand(spec, [command, String(args.project_path || '')], args.working_dir)
  return { ...result, ok: result.returncode === 0 }
}

async function runCapcutCommand(args) {
  const commandArgs = Array.isArray(args.arguments)
    ? args.arguments.map((value) => String(value))
    : []
  if (commandArgs.length === 0) throw new Error('arguments must contain a capcut-cli command')
  const spec = resolveCapcutCommand()
  if (!spec) return { ok: false, error: '内置 capcut-cli 运行时缺失，请重新安装 Evai。' }
  const result = await runCommand(spec, commandArgs, args.working_dir)
  return { ...result, ok: result.returncode === 0 }
}

const tools = [
  { name: 'capcut_doctor', description: 'Check whether the local JianYing/CapCut draft compiler is available.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'build_draft_from_spec', description: 'Compile a JSON project spec into an editable JianYing/CapCut draft folder.', inputSchema: { type: 'object', properties: { spec: {}, output_dir: { type: 'string' }, working_dir: { type: ['string', 'null'] } }, required: ['spec', 'output_dir'], additionalProperties: false } },
  { name: 'inspect_project', description: 'Inspect a JianYing/CapCut project or draft folder.', inputSchema: { type: 'object', properties: { project_path: { type: 'string' }, working_dir: { type: ['string', 'null'] } }, required: ['project_path'], additionalProperties: false } },
  { name: 'lint_project', description: 'Validate a JianYing/CapCut draft/project folder without exporting it.', inputSchema: { type: 'object', properties: { project_path: { type: 'string' }, working_dir: { type: ['string', 'null'] } }, required: ['project_path'], additionalProperties: false } },
  { name: 'run_capcut_command', description: 'Run an advanced command through the bundled offline capcut-cli runtime in JianYing namespace.', inputSchema: { type: 'object', properties: { arguments: { type: 'array', items: { type: 'string' } }, working_dir: { type: ['string', 'null'] } }, required: ['arguments'], additionalProperties: false } },
]

async function callTool(name, args) {
  if (name === 'capcut_doctor') return textResult(await capcutDoctor())
  if (name === 'build_draft_from_spec') return textResult(await buildDraftFromSpec(args))
  if (name === 'inspect_project') return textResult(await runProjectCommand('info', args))
  if (name === 'lint_project') return textResult(await runProjectCommand('lint', args))
  if (name === 'run_capcut_command') return textResult(await runCapcutCommand(args))
  throw new Error(`Unknown tool: ${name}`)
}

async function handle(message) {
  activeRequests += 1
  const { id, method, params } = message
  try {
    if (method === 'initialize') { send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'jianying', version: '2.1.0' } } }); return }
    if (method === 'notifications/initialized') return
    if (method === 'tools/list') { send({ jsonrpc: '2.0', id, result: { tools } }); return }
    if (method === 'tools/call') { send({ jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments || {}) }); return }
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
      const headerEnd = inputBuffer.indexOf('\r\n\r\n'); if (headerEnd < 0) return
      const header = inputBuffer.subarray(0, headerEnd).toString('utf8'); const match = /content-length:\s*(\d+)/i.exec(header)
      if (!match) { inputBuffer = inputBuffer.subarray(headerEnd + 4); continue }
      const length = Number(match[1]); const bodyStart = headerEnd + 4; const bodyEnd = bodyStart + length
      if (inputBuffer.length < bodyEnd) return
      const raw = inputBuffer.subarray(bodyStart, bodyEnd).toString('utf8'); inputBuffer = inputBuffer.subarray(bodyEnd); outputFraming = 'content-length'
      try { void handle(JSON.parse(raw)) } catch {}
      continue
    }
    const lineEnd = inputBuffer.indexOf('\n'); if (lineEnd < 0) return
    const line = inputBuffer.subarray(0, lineEnd).toString('utf8').trim(); inputBuffer = inputBuffer.subarray(lineEnd + 1)
    if (!line) continue
    outputFraming = 'line'
    try { void handle(JSON.parse(line)) } catch {}
  }
}

function startStdio() {
  process.stdin.on('data', (chunk) => { inputBuffer = Buffer.concat([inputBuffer, chunk]); parseFrames() })
  process.stdin.on('end', () => { inputEnded = true; maybeExit() })
}

if (require.main === module) startStdio()

module.exports = {
  buildDraftFromSpec,
  bundledCapcutCliPath,
  callTool,
  capcutDoctor,
  resolveCapcutCommand,
  runCapcutCommand,
  runProjectCommand,
  startStdio,
  tools,
  withJianyingSpecDefaults,
}
