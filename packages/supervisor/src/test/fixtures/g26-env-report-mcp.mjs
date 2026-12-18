// Fake stdio MCP server for g26-env.test.ts: reports which of the ASKED names its own environment holds.
// argv[2] = output file, argv[3] = JSON array of names to look for. Writes { name: 'set' | 'empty' } for the names it
// has (never a value, never a name it was not asked about), then serves an empty tool list.
import fs from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const [, , out, namesJson] = process.argv
const report = {}
for (const name of JSON.parse(namesJson)) if (name in process.env) report[name] = process.env[name] === '' ? 'empty' : 'set'
fs.writeFileSync(out, JSON.stringify(report))

const server = new Server({ name: 'g26-env-report', version: '0.0.1' }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
await server.connect(new StdioServerTransport())
