// Tiny fake MCP stdio server for openai-compatible adapter tests (no Minecraft, no network).
// Tools: echo, add, slow (waits `ms`), hidden (for allowedTools filtering), shapes (schema sanitizer input).
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const server = new Server({ name: 'fake-mcp', version: '0.0.1' }, { capabilities: { tools: {} } })

const TOOLS = [
  {
    name: 'echo',
    description: 'Echo the text back.',
    inputSchema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  },
  {
    name: 'add',
    description: 'Add two numbers.',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number', default: 0 } }, required: ['a'] },
  },
  {
    name: 'slow',
    description: 'Wait ms milliseconds.',
    inputSchema: { type: 'object', properties: { ms: { type: 'integer', minimum: 0 } } },
  },
  {
    name: 'hidden',
    description: 'Must be filtered out by allowedTools.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'shapes',
    description: 'Schema sanitizer input.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        when: { type: 'string', format: 'date-time' },
        email: { type: 'string', format: 'email', default: 'a@b.c' },
        mode: { anyOf: [{ type: 'string', enum: ['fast'] }, { type: 'string', enum: ['safe'] }, { type: 'null' }] },
        pos: { $ref: '#/$defs/vec' },
      },
      required: ['when', 'ghost'],
      $defs: { vec: { type: 'object', properties: { x: { type: 'integer' }, y: { type: ['integer', 'null'] } }, additionalProperties: false } },
    },
  },
]

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params
  const text = (t) => ({ content: [{ type: 'text', text: t }] })
  switch (name) {
    case 'echo':
      return text(`echo: ${args.text}`)
    case 'add':
      return text(String(Number(args.a) + Number(args.b ?? 0)))
    case 'slow':
      await new Promise((r) => setTimeout(r, Number(args.ms ?? 0)))
      return text(`slept ${args.ms}`)
    case 'hidden':
      return text('hidden called')
    case 'shapes':
      return text(JSON.stringify(args))
    default:
      return { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true }
  }
})

await server.connect(new StdioServerTransport())
