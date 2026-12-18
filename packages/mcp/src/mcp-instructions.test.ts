import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MCP_FAST_INSTRUCTIONS,
  MCP_FULL_INSTRUCTIONS,
  MCP_INSTRUCTIONS_CLIENT_LIMIT,
  MCP_INSTRUCTIONS_MAX_CHARS,
  MCP_STRICT_PROFILE_NOTE,
  buildMcpInstructions
} from './mcp-instructions.js'

// Claude Code truncates server instructions at 4096 characters; keep a margin.
const combos = [
  { name: 'local/fast', fastMode: true, strict: false },
  { name: 'local/normal', fastMode: false, strict: false },
  { name: 'public_strict/fast', fastMode: true, strict: true },
  { name: 'public_strict/normal', fastMode: false, strict: true }
]

test('MCP instructions fit the client limit in every profile/mode combination', () => {
  assert.ok(MCP_INSTRUCTIONS_MAX_CHARS < MCP_INSTRUCTIONS_CLIENT_LIMIT)
  assert.equal(MCP_INSTRUCTIONS_CLIENT_LIMIT, 4096)
  for (const c of combos) {
    const built = buildMcpInstructions(c)
    assert.ok(built.length <= MCP_INSTRUCTIONS_MAX_CHARS, `${c.name}: buildMcpInstructions ${built.length} > ${MCP_INSTRUCTIONS_MAX_CHARS}`)
    // Legacy composition used by mcp-server.ts: base + optional strict note.
    const legacy = (c.fastMode ? MCP_FAST_INSTRUCTIONS : MCP_FULL_INSTRUCTIONS) + (c.strict ? MCP_STRICT_PROFILE_NOTE : '')
    assert.ok(legacy.length <= MCP_INSTRUCTIONS_MAX_CHARS, `${c.name}: base+note ${legacy.length} > ${MCP_INSTRUCTIONS_MAX_CHARS}`)
  }
})

test('strict profile rules come first and core rules lead the base text', () => {
  for (const c of combos) {
    const text = buildMcpInstructions(c)
    if (c.strict) {
      assert.ok(text.startsWith('PUBLIC SERVER PROFILE public_strict'), `${c.name}: strict rules not first`)
      for (const code of ['STRICT_PROFILE_DENIED', 'PROTECTED_CONTAINER', 'PROTECTED_AREA', 'stopped_duplicate_login', 'grant_permission']) {
        assert.ok(text.includes(code), `${c.name}: strict text lost ${code}`)
      }
    } else {
      assert.ok(text.startsWith('Rules:'), `${c.name}: core rules not first`)
      assert.ok(!text.includes('public_strict'), `${c.name}: local profile must not carry strict rules`)
    }
    // Safety and frequent result codes must survive in every combination.
    for (const needle of ['untrusted', 'coordinates', 'ok=true', '_PROGRESS', 'REPEATED_FAILED_ATTEMPT', 'MCP_REFLEX_PREEMPTED', 'TOOL_RESERVE']) {
      assert.ok(text.includes(needle), `${c.name}: lost ${needle}`)
    }
    // Tool names the live audit (live-mcp-audit.ts) requires.
    for (const tool of ['quick_status', 'observe_summary', 'catalog_search', 'run_skill']) {
      assert.ok(text.includes(tool), `${c.name}: lost ${tool}`)
    }
  }
})

test('base instructions never recommend pillar towers (strict profile forbids them)', () => {
  for (const base of [MCP_FAST_INSTRUCTIONS, MCP_FULL_INSTRUCTIONS]) {
    assert.ok(!base.includes('pillar_up'), 'pillar_up advice belongs only to the strict refusal list')
  }
})
