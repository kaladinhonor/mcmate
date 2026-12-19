// Gorev 21 zod 3 -> 4: the JSON Schemas sent to MCP (tools/list, skill paramsSchema) stay equivalent to the
// zod 3 + zod-to-json-schema output, and the changed validation error texts are pinned here.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { keepObjectAdditionalProperties, skillParamsJsonSchema } from './mcp/json-schema.js'
import { toolOutputSchemas } from './mcp/output-schemas.js'
import { createSkillSetup } from './mcp/skill-setup.js'
import { SkillRegistry, SkillRunner, createCoreSkills } from './skills.js'
import { MockBody } from './core-fixtures.js'
import { WorldModel } from './world-model.js'
import { runMcpServer } from './mcp-server.js'
import { clampNumericParams, schemaNumberDefault } from './skill-compat.js'

// One schema with every construct the tool and skill schemas use.
const representative = () => z.object({
  name: z.string().min(1).max(64).describe('Player name'),
  count: z.number().int().min(1).max(64).default(1),
  radius: z.number().min(0).max(128).optional(),
  mode: z.enum(['fast', 'safe']).default('safe').describe('Movement mode'),
  choice: z.literal([0, 1, 2]).default(0),
  flag: z.boolean().default(false),
  tags: z.array(z.string()).min(1).max(8).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  pos: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  extra: z.object({ a: z.string() }).loose().optional(),
  steps: z.array(z.object({ skillId: z.string(), params: z.record(z.string(), z.unknown()).default({}) })).max(4).optional()
})

// Captured from the zod 3.25.76 pipeline for the same schema (zod/v3 + zod-to-json-schema 3.25.2): identical for
// the skill path ({ $refStrategy: 'none' }) and the MCP SDK 1.32.2 tools/list path ({ strictUnions, pipeStrategy: 'input' }).
const ZOD3_JSON_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 64, description: 'Player name' },
    count: { type: 'integer', minimum: 1, maximum: 64, default: 1 },
    radius: { type: 'number', minimum: 0, maximum: 128 },
    mode: { type: 'string', enum: ['fast', 'safe'], default: 'safe', description: 'Movement mode' },
    choice: { type: 'number', enum: [0, 1, 2], default: 0 },
    flag: { type: 'boolean', default: false },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 },
    meta: { type: 'object', additionalProperties: {} },
    pos: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'y', 'z'], additionalProperties: false },
    extra: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: true },
    steps: {
      type: 'array',
      items: { type: 'object', properties: { skillId: { type: 'string' }, params: { type: 'object', additionalProperties: {}, default: {} } }, required: ['skillId'], additionalProperties: false },
      maxItems: 4
    }
  },
  required: ['name', 'pos'],
  additionalProperties: false,
  $schema: 'http://json-schema.org/draft-07/schema#'
}

// The only representational difference: zod 4 writes propertyNames {type:'string'} for z.record(z.string(), ...)
// (equivalent: JSON object keys are always strings).
function dropStringPropertyNames(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(dropStringPropertyNames)
  if (!node || typeof node !== 'object') return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'propertyNames' && JSON.stringify(value) === '{"type":"string"}') continue
    out[key] = dropStringPropertyNames(value)
  }
  return out
}

async function listedInputSchema(schema: z.ZodType): Promise<unknown> {
  const server = new McpServer({ name: 'zod4-compat', version: '1.0.0' })
  keepObjectAdditionalProperties(schema)
  server.registerTool('probe', { inputSchema: schema as any }, async () => ({ content: [] }))
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: 'zod4-compat', version: '1.0.0' })
  await client.connect(clientTransport)
  try {
    return (await client.listTools()).tools[0]!.inputSchema
  } finally {
    await client.close()
    await server.close()
  }
}

test('zod 4 skill paramsSchema equals the zod 3 + zod-to-json-schema output (required/optional/default/description/enum)', () => {
  assert.deepEqual(dropStringPropertyNames(skillParamsJsonSchema(representative())), ZOD3_JSON_SCHEMA)
})

test('zod 4 MCP SDK tools/list inputSchema equals the zod 3 output', async () => {
  assert.deepEqual(dropStringPropertyNames(await listedInputSchema(representative())), ZOD3_JSON_SCHEMA)
})

test('keepObjectAdditionalProperties changes only JSON Schema, not parsing (strip stays strip, loose stays loose)', () => {
  const schema = keepObjectAdditionalProperties(z.object({ a: z.number(), inner: z.object({ b: z.number() }).loose() }))
  assert.deepEqual(schema.parse({ a: 1, junk: true, inner: { b: 2, kept: 3 } }), { a: 1, inner: { b: 2, kept: 3 } })
})

test('zod 4 documented difference: a bare z.unknown() key is required, so object keys that may be absent say .optional()', () => {
  assert.equal(z.object({ a: z.unknown() }).safeParse({}).success, false) // zod 3: true
  assert.equal(z.object({ a: z.unknown().optional() }).safeParse({}).success, true)
  // Every tool output schema: a JSON required key is exactly a key the parser requires (the SDK validates
  // structuredContent with the zod schema and clients may validate it with the JSON one).
  for (const [name, schema] of Object.entries(toolOutputSchemas)) {
    const shape = (schema as unknown as { shape?: Record<string, z.ZodType> }).shape
    if (!shape) continue
    const json = z.toJSONSchema(schema, { target: 'draft-07', io: 'output' }) as { required?: string[] }
    const runtimeRequired = Object.keys(shape).filter((key) => !z.object({ [key]: shape[key]! }).safeParse({}).success)
    assert.deepEqual([...(json.required ?? [])].sort(), runtimeRequired.sort(), name)
  }
})

test('every skill paramsSchema: required equals the keys the parser requires, objects keep additionalProperties', () => {
  const ctx = {
    serverProfile: { name: 'local', strict: false },
    memory: { listLearnedSkills: () => [], listCompositeSkills: () => [], listGeneratedSkills: () => [] }
  }
  const { registry } = createSkillSetup(ctx as any)
  let checked = 0
  for (const { id } of registry.list()) {
    const params = registry.get(id).params as unknown as { shape?: Record<string, z.ZodType> }
    const json = skillParamsJsonSchema(registry.get(id).params) as { required?: string[]; additionalProperties?: unknown; $ref?: unknown }
    assert.equal(JSON.stringify(json).includes('"$ref"'), false, id)
    if (!params.shape) continue
    const runtimeRequired = Object.keys(params.shape).filter((key) => !z.object({ [key]: params.shape![key]! }).safeParse({}).success)
    assert.deepEqual([...(json.required ?? [])].sort(), runtimeRequired.sort(), id)
    assert.equal(typeof json.additionalProperties, 'boolean', id)
    checked++
  }
  assert.ok(checked > 50, `checked ${checked} skills`)
})

// zod 4 error texts reach the model: INVALID_SKILL_INPUT message (ZodError.message = JSON issue list) and the
// SDK's "Input validation error" text. zod 3 said "Expected number, received string" (+ received field) and
// "Required"; zod 4 says "Invalid input: expected number, received string|undefined". Same JSON list shape.
test('zod 4 error text: INVALID_SKILL_INPUT keeps the JSON issue list, with zod 4 messages', async () => {
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const runner = new SkillRunner(registry, { body: new MockBody(), world: new WorldModel() })
  const wrongType = await runner.run('movement.goto', { x: 'wrong', y: 64, z: 0 })
  assert.equal(wrongType.code, 'INVALID_SKILL_INPUT')
  const issues = JSON.parse(wrongType.message)
  assert.deepEqual(issues, [{ expected: 'number', code: 'invalid_type', path: ['x'], message: 'Invalid input: expected number, received string' }])
  const missing = JSON.parse((await runner.run('movement.goto', { y: 64, z: 0 })).message)
  assert.equal(missing[0].message, 'Invalid input: expected number, received undefined')
  const tooBig = JSON.parse((await runner.run('gui.click_slot', { slot: 0, mouseButton: 0, mode: 99 })).message)
  assert.equal(tooBig[0].code, 'too_big')
  assert.equal(tooBig[0].message, 'Too big: expected number to be <=6')
  assert.equal((await runner.run('gui.click_slot', { slot: 0, mouseButton: 3 })).code, 'INVALID_SKILL_INPUT')
})

test('zod 4 over MCP: tools/list keeps additionalProperties, SDK error text, guid ids accept any hex uuid like zod 3', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-zod4-'))
  const saved = { ...process.env }
  for (const key of Object.keys(process.env)) if (key.startsWith('MCMATE_') || key.startsWith('MCAI_')) delete process.env[key]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'Zod4Probe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0', MCMATE_MCP_NO_CONNECT: '1'
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: false, fileLog: false })
  const client = new Client({ name: 'zod4-test', version: '1.0.0' })
  await client.connect(clientTransport)
  try {
    const tools = (await client.listTools()).tools
    const objectNodes = (node: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
      if (Array.isArray(node)) node.forEach((child) => objectNodes(child, out))
      else if (node && typeof node === 'object') {
        const record = node as Record<string, unknown>
        if (record.type === 'object' && record.properties) out.push(record)
        Object.values(record).forEach((child) => objectNodes(child, out))
      }
      return out
    }
    for (const tool of tools) {
      for (const node of objectNodes([tool.inputSchema, tool.outputSchema])) {
        assert.equal(typeof node.additionalProperties, 'boolean', `${tool.name}: ${JSON.stringify(node).slice(0, 120)}`)
        const properties = node.properties as Record<string, Record<string, unknown>>
        for (const key of (node.required as string[] | undefined) ?? []) assert.equal('default' in (properties[key] ?? {}), false, `${tool.name}.${key}`)
      }
    }
    const errorText = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result: any = await client.callTool({ name, arguments: args })
      assert.equal(result.isError, true, name)
      return String(result.content?.[0]?.text)
    }
    // zod 3: "...for tool find_location: Required at query"
    assert.equal(await errorText('find_location', {}),
      'MCP error -32602: Input validation error: Invalid arguments for tool find_location: Invalid input: expected string, received undefined at query')
    // A hex id that is not an RFC 9562 uuid: zod 3 .uuid() and zod 4 z.guid() accept it (the tool then needs the game).
    const promoted: any = await client.callTool({ name: 'learning_promote_composite', arguments: { candidateId: '12345678-1234-1234-1234-123456789012' } })
    assert.equal(JSON.parse(promoted.content[0].text).code, 'NOT_CONNECTED')
    assert.match(await errorText('learning_promote_composite', { candidateId: 'not-a-uuid' }), /Input validation error/)
  } finally {
    await client.close().catch(() => undefined)
    await running.shutdown()
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
})

test('skill-compat reads zod 4 schemas: numeric clamp through optional/default, schema defaults, refined objects', () => {
  const schema = z.object({
    tolerance: z.number().min(0.5).max(4).default(1.25),
    budget: z.number().int().min(3000).max(16500).optional(),
    count: z.number().int().min(1).max(64).default(8).optional(),
    name: z.string().default('x')
  }).refine(() => true)
  const params: Record<string, unknown> = { tolerance: 9, budget: 2000.6, count: 3.4 }
  const changes: string[] = []
  clampNumericParams(schema, params, changes)
  assert.deepEqual(params, { tolerance: 4, budget: 3000, count: 3 })
  assert.equal(changes.length, 3)
  assert.equal(schemaNumberDefault(schema, 'tolerance'), 1.25)
  assert.equal(schemaNumberDefault(schema, 'count'), 8)
  assert.equal(schemaNumberDefault(schema, 'budget'), undefined)
  assert.equal(schemaNumberDefault(schema, 'name'), undefined)
  assert.equal(schemaNumberDefault(z.string(), 'x'), undefined)
})
