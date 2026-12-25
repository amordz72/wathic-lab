// A node:test reporter for the completion gate (owner 2026-12-25): one JSON line per test with its FILE, full name and status,
// which the built-in junit reporter does not give (no file). Used by scripts/claude-completion-gate.mjs from the trusted copy:
//   node --test --test-reporter=<this file> --test-reporter-destination=<out.jsonl> <files>
// status: pass | fail | skip | todo. A file that cannot be loaded is one «fail» line named after the file.
import { relative } from 'node:path'

export default async function * gateReporter (source) {
  const stacks = new Map() // file -> names of the open ancestors, by nesting
  const rel = (f) => (f ? relative(process.cwd(), String(f).replace(/^file:\/\//, '')).split('\\').join('/') : '')
  for await (const ev of source) {
    const d = ev.data || {}
    const file = rel(d.file)
    if (ev.type === 'test:start') {
      const st = stacks.get(file) || []
      st.length = d.nesting
      st[d.nesting] = d.name
      stacks.set(file, st)
      continue
    }
    if (ev.type !== 'test:pass' && ev.type !== 'test:fail') continue
    const st = stacks.get(file) || []
    const name = [...st.slice(0, d.nesting), d.name].join(' > ')
    const suite = d.details?.type === 'suite'
    let status = ev.type === 'test:pass' ? 'pass' : 'fail'
    if (d.skip !== undefined && d.skip !== false) status = 'skip'
    else if (d.todo !== undefined && d.todo !== false) status = 'todo'
    if (suite && status === 'pass') continue // a describe block that passed is not a test
    if (!suite && status === 'pass' && d.nesting === 0 && (d.name === file || String(d.name).endsWith('/' + file) || file.endsWith('/' + d.name))) continue // the line node writes for a FILE that defined no test (it exited early): not a test, so not a pass
    yield JSON.stringify({ file, name, status, suite, why: status === 'fail' ? String(d.details?.error?.failureType || '') : (typeof d.skip === 'string' ? d.skip : '') }) + '\n'
  }
}
