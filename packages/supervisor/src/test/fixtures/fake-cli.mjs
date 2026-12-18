// Fake official CLI for cli-subprocess tests. argv[2] = mode; the rest are the args the adapter added.
// Reads stdin fully, then answers in the format of the mode. No network, no tokens.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const [mode, ...rest] = process.argv.slice(2)
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', main)

function envKeys() {
  return Object.keys(process.env).sort()
}

function main() {
  const echo = { args: rest, stdin: input, envKeys: envKeys() }
  switch (mode) {
    case 'claude-json':
      process.stdout.write(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: JSON.stringify(echo),
          total_cost_usd: 0.0042,
          usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
          modelUsage: { 'claude-sonnet-test': {} },
        }) + '\n',
      )
      break
    case 'claude-error':
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', api_error_status: 401 }) + '\n')
      process.exitCode = 1
      break
    case 'codex-jsonl':
      for (const e of [
        { type: 'thread.started', thread_id: 't1' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'thinking' } },
        { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'first draft' } },
        { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: JSON.stringify(echo) } },
        { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 9 } },
      ])
        process.stdout.write(JSON.stringify(e) + '\n')
      break
    case 'codex-failed':
      process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: "You've hit your usage limit." } }) + '\n')
      process.exitCode = 1
      break
    case 'text':
      process.stdout.write(`  plain answer: ${input.length} chars  \n`)
      break
    case 'not-logged-in':
      process.stderr.write('Error: Not logged in. Please run login first.\n')
      process.exitCode = 1
      break
    case 'models':
      process.stdout.write('model-a   Model A\nmodel-b\n\n# comment line\n')
      break
    case 'sleep':
      setInterval(() => {}, 1000)
      break
    case 'tree': {
      // Grandchild that would outlive a naive kill; its pid goes to the file named by rest[0].
      const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
      writeFileSync(rest[0], String(g.pid))
      setInterval(() => {}, 1000)
      break
    }
    default:
      process.stderr.write(`unknown mode ${mode}\n`)
      process.exitCode = 2
  }
}
