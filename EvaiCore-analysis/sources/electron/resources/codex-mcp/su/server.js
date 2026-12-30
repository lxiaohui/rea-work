#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const BRIDGE_URL = process.env.SKETCHUP_BRIDGE_URL || 'http://127.0.0.1:8765';
const BRIDGE_TOKEN = process.env.SKETCHUP_BRIDGE_TOKEN || '78112407225641429cc8f0125d8ab57e';
const DEFAULT_TIMEOUT_MS = Number(process.env.SKETCHUP_BRIDGE_TIMEOUT_MS || 30000);
const BRIDGE_MODE = process.env.SKETCHUP_BRIDGE_MODE || 'file';
const APP_DATA_DIR = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const BRIDGE_DIR = process.env.SKETCHUP_BRIDGE_DIR || path.join(APP_DATA_DIR, 'Evai', 'SketchUpLiveMCP', 'bridge');

const serverInfo = {
  name: 'codex-sketchup-mcp',
  version: '0.1.0',
};

const tools = [
  {
    name: 'sketchup_ping',
    description: 'Check whether the SketchUp Ruby bridge is running and return basic SketchUp/model information.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_run_ruby',
    description: 'Execute arbitrary Ruby code inside the active SketchUp process. This is intentionally powerful.',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'Ruby code to execute in SketchUp.' },
        timeout_ms: { type: 'number', description: 'Optional bridge wait timeout in milliseconds.' },
      },
      required: ['code'],
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_run_ruby_file',
    description: 'Read a local Ruby file and execute it inside SketchUp.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative path to a Ruby file.' },
        timeout_ms: { type: 'number', description: 'Optional bridge wait timeout in milliseconds.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_create_box',
    description: 'Create a grouped rectangular box in SketchUp using millimeter dimensions.',
    inputSchema: {
      type: 'object',
      properties: {
        width_mm: { type: 'number' },
        depth_mm: { type: 'number' },
        height_mm: { type: 'number' },
        origin_mm: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'Optional [x, y, z] origin in millimeters.',
        },
        name: { type: 'string', description: 'Optional group name.' },
        material: { type: 'string', description: 'Optional material name/color string.' },
      },
      required: ['width_mm', 'depth_mm', 'height_mm'],
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_get_model_summary',
    description: 'Return counts and metadata for the active SketchUp model.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_clear_model',
    description: 'Erase all entities in the active SketchUp model.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_save_model',
    description: 'Save the active SketchUp model, optionally to a specific path.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional .skp output path.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_open_model',
    description: 'Open a local .skp file in SketchUp.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a .skp file.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'sketchup_bridge_command',
    description: 'Send a raw command payload to the SketchUp bridge for advanced operations.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        args: { type: 'object', additionalProperties: true },
        timeout_ms: { type: 'number' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

let outputFraming = 'line';
let activeRequests = 0;
let inputEnded = false;

function maybeExit() {
  if (inputEnded && activeRequests === 0) process.exit(0);
}

function sendMessage(message) {
  const json = JSON.stringify(message);

  if (outputFraming === 'content-length') {
    const body = Buffer.from(json, 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
    return;
  }

  process.stdout.write(`${json}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: '2.0', id, error });
}

async function callBridge(command, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (BRIDGE_MODE === 'file') {
    return callBridgeFile(command, args, timeoutMs);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${BRIDGE_URL}/command`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-codex-sketchup-token': BRIDGE_TOKEN,
      },
      body: JSON.stringify({ command, args, timeout_ms: timeoutMs }),
      signal: controller.signal,
    });

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }

    if (!response.ok) {
      const detail = typeof payload === 'object' ? JSON.stringify(payload, null, 2) : String(payload);
      throw new Error(`SketchUp bridge returned HTTP ${response.status}: ${detail}`);
    }

    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function callBridgeFile(command, args = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const requestsDir = path.join(BRIDGE_DIR, 'requests');
  const responsesDir = path.join(BRIDGE_DIR, 'responses');
  const requestPath = path.join(requestsDir, `${id}.json`);
  const tempPath = path.join(requestsDir, `${id}.tmp`);
  const responsePath = path.join(responsesDir, `${id}.json`);
  const payload = {
    id,
    token: BRIDGE_TOKEN,
    command,
    args,
    timeout_ms: timeoutMs,
    created_at: new Date().toISOString(),
  };

  await fs.mkdir(requestsDir, { recursive: true });
  await fs.mkdir(responsesDir, { recursive: true });
  await fs.writeFile(tempPath, JSON.stringify(payload), 'utf8');
  await fs.rename(tempPath, requestPath);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = JSON.parse(await fs.readFile(responsePath, 'utf8'));
      await fs.rm(responsePath, { force: true });
      if (!response.ok) {
        throw new Error(response.error || JSON.stringify(response));
      }
      return response;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for SketchUp file bridge response`);
}

function asToolContent(value) {
  return {
    content: [
      {
        type: 'text',
        text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

async function handleToolCall(name, input = {}) {
  switch (name) {
    case 'sketchup_ping':
      return asToolContent(await callBridge('ping'));

    case 'sketchup_run_ruby':
      return asToolContent(await callBridge('run_ruby', { code: input.code }, input.timeout_ms || DEFAULT_TIMEOUT_MS));

    case 'sketchup_run_ruby_file': {
      const filePath = path.resolve(process.cwd(), input.path);
      const code = await fs.readFile(filePath, 'utf8');
      return asToolContent(await callBridge('run_ruby', { code, file: filePath }, input.timeout_ms || DEFAULT_TIMEOUT_MS));
    }

    case 'sketchup_create_box':
      return asToolContent(await callBridge('create_box', input));

    case 'sketchup_get_model_summary':
      return asToolContent(await callBridge('get_model_summary'));

    case 'sketchup_clear_model':
      return asToolContent(await callBridge('clear_model'));

    case 'sketchup_save_model':
      return asToolContent(await callBridge('save_model', input));

    case 'sketchup_open_model':
      return asToolContent(await callBridge('open_model', input));

    case 'sketchup_bridge_command':
      return asToolContent(await callBridge(input.command, input.args || {}, input.timeout_ms || DEFAULT_TIMEOUT_MS));

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleRequest(message) {
  if (!message || message.jsonrpc !== '2.0') return;

  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      if (!isNotification) {
        sendResult(id, {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo,
        });
      }
      return;
    }

    if (method === 'notifications/initialized') return;

    if (method === 'tools/list') {
      if (!isNotification) sendResult(id, { tools });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      if (!isNotification) sendResult(id, result);
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'resources/list') {
      if (!isNotification) sendResult(id, { resources: [] });
      return;
    }

    if (method === 'prompts/list') {
      if (!isNotification) sendResult(id, { prompts: [] });
      return;
    }

    if (!isNotification) sendError(id, -32601, `Method not found: ${method}`);
  } catch (error) {
    if (!isNotification) {
      sendError(id, -32000, error.message, { stack: error.stack });
    } else {
      console.error(error);
    }
  }
}

function dispatchRequest(message) {
  activeRequests += 1;
  Promise.resolve(handleRequest(message))
    .catch((error) => console.error(error))
    .finally(() => {
      activeRequests -= 1;
      maybeExit();
    });
}

let inputBuffer = Buffer.alloc(0);

function parseMessages() {
  while (true) {
    if (inputBuffer.length === 0) return;

    const prefix = inputBuffer.subarray(0, Math.min(inputBuffer.length, 64)).toString('utf8');
    if (!/^\s*content-length:/i.test(prefix)) {
      const lineEnd = inputBuffer.indexOf('\n');
      if (lineEnd === -1) return;

      const line = inputBuffer.subarray(0, lineEnd).toString('utf8').trim();
      inputBuffer = inputBuffer.subarray(lineEnd + 1);
      if (!line) continue;

      outputFraming = 'line';

      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        console.error(`Invalid JSON-RPC line message: ${error.message}`);
        continue;
      }

      dispatchRequest(message);
      continue;
    }

    const headerEnd = inputBuffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;

    const headerText = inputBuffer.subarray(0, headerEnd).toString('utf8');
    const lengthMatch = headerText.match(/content-length:\s*(\d+)/i);
    if (!lengthMatch) {
      inputBuffer = inputBuffer.subarray(headerEnd + 4);
      continue;
    }

    const contentLength = Number(lengthMatch[1]);
    const messageStart = headerEnd + 4;
    const messageEnd = messageStart + contentLength;
    if (inputBuffer.length < messageEnd) return;

    const body = inputBuffer.subarray(messageStart, messageEnd).toString('utf8');
    inputBuffer = inputBuffer.subarray(messageEnd);
    outputFraming = 'content-length';

    let message;
    try {
      message = JSON.parse(body);
    } catch (error) {
      console.error(`Invalid JSON-RPC message: ${error.message}`);
      continue;
    }

    dispatchRequest(message);
  }
}

process.stdin.on('data', (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  parseMessages();
});

process.stdin.on('end', () => {
  inputEnded = true;
  maybeExit();
});

process.on('uncaughtException', (error) => {
  console.error(error);
});

process.on('unhandledRejection', (error) => {
  console.error(error);
});
