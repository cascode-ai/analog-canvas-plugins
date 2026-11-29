// Fails unless the registry exposed the pinned Canvas artifacts to this isolated build.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

for (const name of ['CANVAS_MCP', 'ANALOG_CANVAS_HEADLESS']) {
  if (!existsSync(process.env[name] ?? '')) throw new Error(`${name} does not name a file`)
}
const output = execFileSync(process.execPath, [process.env.CANVAS_MCP], { encoding: 'utf8' })
if (!output.includes('fake Canvas MCP')) throw new Error(`unexpected output from CANVAS_MCP: ${output}`)
