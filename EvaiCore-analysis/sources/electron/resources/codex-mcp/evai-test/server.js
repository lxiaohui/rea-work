#!/usr/bin/env node

const readline = require('readline')

const SERVER_INFO = {
  name: 'evai-test-mcp',
  version: '1.0.0',
}

const TOOLS = [
  {
    name: 'evai_ping',
    title: 'Evai Ping',
    description: 'Return a simple health check response from the built-in Evai test MCP.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Optional message to include in the response.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'evai_echo',
    title: 'Evai Echo',
    description: 'Echo text back from the built-in Evai test MCP.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Text to echo.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'evai_get_time',
    title: 'Evai Get Time',
    description: 'Return the current local and UTC time from the MCP process.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'evai_add',
    title: 'Evai Add',
    description: 'Add two numbers and return the result.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'number', description: 'First number.' },
        b: { type: 'number', description: 'Second number.' },
      },
      required: ['a', 'b'],
      additionalProperties: false,
    },
  },
]

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value })
}

function error(id, code, message, data) {
  send({
    jsonrpc: '2.0',
    id,
    error: data ? { code, message, data } : { code, message },
  })
}

function textResult(text) {
  return {
    content: [
      {
        type: 'text',
        text,
      },
    ],
  }
}

function toolArguments(params) {
  return params && typeof params.arguments === 'object' && params.arguments
    ? params.arguments
    : {}
}

function callTool(name, args) {
  if (name === 'evai_ping') {
    const message = typeof args.message === 'string' && args.message.trim()
      ? ` ${args.message.trim()}`
      : ''
    return textResult(`pong${message}`)
  }

  if (name === 'evai_echo') {
    if (typeof args.text !== 'string') {
      throw new Error('evai_echo requires a string "text" argument.')
    }
    return textResult(args.text)
  }

  if (name === 'evai_get_time') {
    const now = new Date()
    return textResult(JSON.stringify({
      localTime: now.toString(),
      isoTime: now.toISOString(),
      timezoneOffsetMinutes: now.getTimezoneOffset(),
    }, null, 2))
  }

  if (name === 'evai_add') {
    const a = Number(args.a)
    const b = Number(args.b)
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      throw new Error('evai_add requires finite numeric "a" and "b" arguments.')
    }
    return textResult(`${a + b}`)
  }

  throw new Error(`Unknown tool: ${name}`)
}

function handleRequest(message) {
  const id = message.id
  const method = String(message.method || '')

  if (method === 'initialize') {
    result(id, {
      protocolVersion: message.params?.protocolVersion || '2025-03-26',
      capabilities: {
        tools: {},
        prompts: {},
        resources: {},
      },
      serverInfo: SERVER_INFO,
    })
    return
  }

  if (method === 'ping') {
    result(id, {})
    return
  }

  if (method === 'tools/list') {
    result(id, { tools: TOOLS })
    return
  }

  if (method === 'tools/call') {
    const name = String(message.params?.name || '')
    try {
      result(id, callTool(name, toolArguments(message.params)))
    } catch (toolError) {
      result(id, {
        ...textResult(toolError.message || String(toolError)),
        isError: true,
      })
    }
    return
  }

  if (method === 'prompts/list') {
    result(id, { prompts: [] })
    return
  }

  if (method === 'resources/list') {
    result(id, { resources: [] })
    return
  }

  error(id, -32601, `Method not found: ${method}`)
}

function handleLine(line) {
  if (!line.trim()) return
  let message
  try {
    message = JSON.parse(line)
  } catch (parseError) {
    error(null, -32700, 'Parse error', parseError.message)
    return
  }

  if (message.id === undefined) {
    return
  }

  handleRequest(message)
}

const input = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

input.on('line', handleLine)
