#!/usr/bin/env node
// The completion gate (owner 2026-12-25, guidelines/CHANGE-CONTRACT.md «منع الترقيع واكتمال الميزة في وثيق»; task
// tasks/2026-12-18-execution-evidence.md). One file for every Wathic project: its parent is in developer, under the stamp.
// It decides, for ONE pull request head, whether the merge is refused, and says why in Arabic. It never trusts the request:
//   - the rules (.wathic/gate.json) and this script are read from the BASE branch, the code under test from the head;
//   - what must run is chosen by the changed files (impact rules), not by what the request says about itself;
//   - a required test that failed, was skipped, did not appear, or whose environment is absent refuses the merge,
//     even when the suite's exit code is 0;
//   - a fix must show its proof test FAILING on the base code and passing on the head;
//   - a containment is never accepted as the final fix; a removed test or a changed rule file is the owner's decision.
// Stated limits: it cannot know a completion condition nobody wrote (the independent reviewer compares the list with the
// request), and code that forges its own test report on purpose is outside what a script can see.
//   node scripts/claude-completion-gate.mjs ci --pr-dir <head checkout> --base <sha> --head <sha> --body-file <f> [--title <t>]
//   node scripts/claude-completion-gate.mjs audit --repo <owner/repo> --branch <default branch>
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const CHECK_NAME = 'completion-gate'
export const KINDS = ['feature', 'fix', 'containment', 'chore', 'docs']

// ---------- small pure helpers ----------
export function globToRe (g) {
  let s = ''
  for (let i = 0; i < g.length; i++) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') { s += g[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += g[i + 2] === '/' ? 2 : 1 } else s += '[^/]*'
    } else if (c === '?') s += '[^/]'
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + s + '$')
}
export const matchAny = (file, globs = []) => globs.some((g) => globToRe(g).test(file))
const block = (code, text, items = []) => ({ code, text, items })

// ---------- the declaration (the CHANGE-CONTRACT card's machine part, in the pull request description) ----------
// ```wathic-change
// { "kind": "fix", "criteria": [{ "id": "A1", "text": "…", "paths": ["…"], "roles": ["…"], "settings": ["…"],
//     "tests": [{ "id": "tests/x.test.ts::name", "covers": ["path:…", "role:…", "setting:…"] }] }],
//   "fix": { "proof_tests": ["tests/x.test.ts::name"] },
//   "containment": { "root_cause_task": "#992", "stopped": "…", "returns": "…" } }
// ```
export function parseDeclaration (body) {
  const m = String(body || '').match(/```wathic-change\s*\n([\s\S]*?)\n```/)
  if (!m) return { decl: null, error: null }
  try { return { decl: JSON.parse(m[1]), error: null } } catch (e) { return { decl: null, error: 'بطاقة wathic-change ليست JSON صالحًا: ' + e.message } }
}
const FIX_WORDS = /\b(hot)?fix(e[sd])?\b|\bbug\b|إصلاح|اصلاح|أصلح|عطل|ترقيع/i
const CLOSE_WORDS = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s*:?\s+(\S*#\d+|GH-\d+|https?:\/\/\S+\/(issues|pull)\/\d+)|إصلاح نهائي|اصلاح نهائي|أُغلق العيب|حُلّ نهائيًا/i
const real = (v) => typeof v === 'string' && v.trim() && !/^none:/i.test(v.trim())
const filled = (a) => Array.isArray(a) && a.length > 0 && a.every((v) => typeof v === 'string' && v.trim().length > 0 && (!/^none:/i.test(v.trim()) || v.trim().length > 12))

export function validateDeclaration ({ decl, error, docsOnly, title = '', body = '' }) {
  const out = []
  if (error) return [block('DECLARATION_INVALID', error)]
  if (!decl) {
    if (docsOnly) return out
    return [block('NO_DECLARATION', 'الطلب يغيّر ملفات لها سلوك ولا يحمل بطاقة wathic-change في وصفه: لا تُعرف شروط الاكتمال، فلا يُعرف ما يجب أن ينجح.')]
  }
  if (!KINDS.includes(decl.kind)) return [block('DECLARATION_INVALID', `النوع «${decl.kind}» غير معروف. المقبول: ${KINDS.join('، ')}.`)]
  if (decl.kind === 'docs') {
    if (!docsOnly) out.push(block('NOT_DOCS', 'الطلب يصف نفسه توثيقًا وهو يغيّر ملفات لها سلوك. الوصف لا يكفي: الملفات المتغيرة هي الحكم.'))
    return out
  }
  const text = title + '\n' + String(body).replace(/```wathic-change[\s\S]*?```/, '')
  if (!['fix', 'containment'].includes(decl.kind) && FIX_WORDS.test(title)) {
    out.push(block('MISLABELED', `عنوان الطلب يتحدث عن إصلاح أو عطل ونوعه «${decl.kind}». الإصلاح نوعه fix (بدليل فشل قبله ونجاح بعده) أو containment (احتواء مؤقت).`))
  }
  if (decl.kind === 'chore') return out // no behaviour change claimed: every required suite still has to pass
  const crit = (Array.isArray(decl.criteria) ? decl.criteria : []).filter((c) => c && typeof c === 'object')
  if (!crit.length) out.push(block('NO_CRITERIA', 'لا شروط اكتمال (criteria) في البطاقة: النتيجة المطلوبة لم تُحوَّل إلى شروط قابلة للاختبار.'))
  for (const c of crit) {
    const id = c?.id || '?'
    for (const dim of ['paths', 'roles', 'settings']) {
      if (!filled(c?.[dim])) out.push(block('CRITERION_DIMENSION_EMPTY', `الشرط ${id}: «${dim}» فارغ. اذكر كل ما يتأثر (المسارات، الأدوار، الإعدادات)، أو «none: السبب» بسبب مكتوب.`))
    }
    const tests = Array.isArray(c?.tests) ? c.tests : []
    if (!tests.length || tests.some((t) => !t?.id)) out.push(block('CRITERION_UNTESTED', `الشرط ${id}: لا اختبار مربوط به.`))
    const covered = new Set(tests.flatMap((t) => t?.covers || []))
    const need = [['paths', 'path'], ['roles', 'role'], ['settings', 'setting']].flatMap(([dim, k]) => (c?.[dim] || []).filter(real).map((v) => `${k}:${v}`))
    const missing = need.filter((n) => !covered.has(n))
    if (missing.length) out.push(block('CRITERION_PATH_UNTESTED', `الشرط ${id}: مسار أو دور أو إعداد مذكور بلا اختبار يغطيه.`, missing))
  }
  if (decl.kind === 'fix') {
    const proof = decl.fix?.proof_tests
    if (!Array.isArray(proof) || !proof.length || proof.some((t) => typeof t !== 'string' || !/^[^:]+::.+/.test(t))) out.push(block('NO_RED_PROOF', 'إصلاح بلا اختبار إثبات (fix.proof_tests): يجب أن يفشل الاختبار نفسه بسبب العيب قبل الإصلاح وينجح بعده.'))
  }
  if (decl.kind === 'containment') {
    const k = decl.containment || {}
    for (const f of ['root_cause_task', 'stopped', 'returns']) if (!real(k[f])) out.push(block('CONTAINMENT_INCOMPLETE', `احتواء مؤقت بلا «${f}»: اذكر مهمة أصل العيب المفتوحة، وما توقف، ومتى وكيف يعود.`))
    if (CLOSE_WORDS.test(text)) out.push(block('CONTAINMENT_AS_FIX', 'الطلب احتواء مؤقت ونصّه يعلنه إصلاحًا نهائيًا أو يغلق مهمة. الاحتواء لا يغلق أصل العيب.'))
  }
  return out
}
export const declaredTests = (decl) => [...new Set([...(Array.isArray(decl?.criteria) ? decl.criteria : []).flatMap((c) => (Array.isArray(c?.tests) ? c.tests : []).map((t) => t?.id)), ...(Array.isArray(decl?.fix?.proof_tests) ? decl.fix.proof_tests : [])].filter((x) => typeof x === 'string' && x))]

// ---------- what the changed files require ----------
// changed: [{ status: 'A'|'M'|'D'|'R', path, from? }]
export function requiredSuites (manifest, changed) {
  const suites = new Set(manifest.always || [])
  const unmatched = []
  let docsOnly = true
  for (const c of changed) {
    const paths = [c.path, c.from].filter(Boolean)
    const isProtected = paths.some((p) => matchAny(p, manifest.protected))
    // a rule decides the suites; unless it says «behaviour: false», the files it names are code even when a documents glob also names them
    let hit = false; let code = false
    for (const rule of manifest.impact || []) if (paths.some((p) => matchAny(p, rule.paths))) { hit = true; if (rule.behaviour !== false) code = true; for (const s of rule.suites) suites.add(s) }
    const isDoc = !code && !isProtected && paths.every((p) => matchAny(p, manifest.docs))
    if (!isDoc) docsOnly = false
    if (!hit && !isDoc && !isProtected) unmatched.push(c.path)
  }
  return { suites: [...suites], unmatched, docsOnly }
}
export const protectedChanged = (manifest, changed) => changed.filter((c) => [c.path, c.from].filter(Boolean).some((p) => matchAny(p, manifest.protected))).map((c) => c.path)

// ---------- tests named in the files (no execution): a test present on the base may not disappear ----------
export function staticTests (src, file) {
  const names = []
  src = String(src).replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '') // a test commented out is not a test
  if (/\.kt$/.test(file)) for (const m of src.matchAll(/@Test\b[\s\S]{0,200}?\bfun\s+(`[^`]+`|\w+)/g)) names.push(m[1].replace(/`/g, ''))
  else for (const m of src.matchAll(/(?:^|[^\w.])(?:test|it)(?:\.(?:only|skip|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) names.push(m[2])
  return names
}
// the names that must show in the results. Stricter than staticTests so that it never blocks by mistake: the call opens its line (a test
// written inside a string or an expression is not one), the name is one whole literal followed by a comma (a name joined with + or built
// with ${…} is known only at run time), and escapes are read as the runner reads them.
export function runnableTests (src, file) {
  if (/\.kt$/.test(file)) return staticTests(src, file)
  const names = []
  src = String(src).replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(/^[ \t]*\/\/.*$/gm, '')
  for (const m of src.matchAll(/^[ \t]*(?:await\s+)?(?:test|it)(?:\.only)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/gm)) {
    if (m[1] === '`' && m[2].includes('${')) continue
    if (/\\(?![\\'"`])/.test(m[2])) continue // \n, \u…: not compared
    names.push(m[2].replace(/\\([\\'"`])/g, '$1'))
  }
  return names
}
// base, head: Map(file -> [names]); renames: Map(oldFile -> newFile); waived: ['file::name']
export function removedTests (base, head, renames = new Map(), waived = []) {
  const gone = []
  for (const [file, names] of base) {
    const now = new Set(head.get(renames.get(file) || file) || [])
    for (const n of names) if (!now.has(n) && !waived.includes(`${file}::${n}`)) gone.push(`${file}::${n}`)
  }
  return gone
}

// ---------- reports ----------
export function parseJsonl (text) {
  return String(text || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
const unx = (s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
export function parseJunit (xml) {
  const out = []
  for (const m of String(xml || '').matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attr = (k) => { const a = m[1].match(new RegExp(`\\b${k}="([^"]*)"`)); return a ? unx(a[1]) : '' }
    const inner = m[3] || ''
    const status = /<(failure|error)\b/.test(inner) ? 'fail' : /<skipped\b/.test(inner) ? 'skip' : 'pass'
    out.push({ file: attr('classname'), name: attr('name'), status, suite: false, why: '' })
  }
  return out
}
const stem = (f) => String(f).split('/').pop().replace(/\.[^.]+$/, '')
// a JUnit class name (a.b.FooTest) is the file …/a/b/FooTest.kt: the package must match too, not the bare class name
const sameFile = (resultFile, wanted) => resultFile === wanted || (!String(resultFile).includes('/') && String(wanted).replace(/\.[^.]+$/, '').endsWith('/' + String(resultFile).replace(/\./g, '/')))
// an id «file::name» matches a result when the file matches and the name is the result's full name or its last part
export function findResults (results, id) {
  const i = id.indexOf('::'); const file = id.slice(0, i); const name = id.slice(i + 2)
  return results.filter((r) => !r.suite && sameFile(r.file, file) && (r.name === name || r.name.split(' > ').pop() === name))
}

// ---------- the verdict of one suite, from what really ran ----------
// allowedSkips and knownFailures come from the BASE rules only (the owner's list of what is not held yet, each with its reason):
// they are counted and shown on every run, never silent, and a test named in the request's card is held even when listed.
export function evaluateSuite ({ name, results, testFiles, allowedSkips = [], knownFailures = [], exitCode = 0, declared = [], staticNames = new Map() }) {
  const out = []
  const tests = results.filter((r) => !r.suite || r.status !== 'pass') // a describe block that failed or was skipped counts: its inner tests never ran
  const listed = (list, r) => list.some((a) => matchAny(r.file, [a.file]) && (!a.name || a.name === r.name))
  const failedAll = tests.filter((r) => r.status === 'fail')
  const failed = failedAll.filter((r) => !listed(knownFailures, r))
  const known = failedAll.length - failed.length
  const skipped = tests.filter((r) => (r.status === 'skip' || r.status === 'todo') && !allowedSkips.some((a) => matchAny(r.file, [a.file]) && (!a.name || a.name === r.name)))
  const allowed = tests.filter((r) => (r.status === 'skip' || r.status === 'todo')).length - skipped.length
  const passed = tests.filter((r) => r.status === 'pass')
  const ran = new Set(tests.filter((r) => r.status === 'pass' || r.status === 'fail').map((r) => r.file))
  const missingFiles = testFiles.filter((f) => ![...ran].some((r) => sameFile(r, f)) && !allowedSkips.some((a) => matchAny(f, [a.file]) && !a.name))
  const say = (r) => `${r.file}::${r.name}` + (r.why ? ` (${r.why})` : '')
  if (!tests.length) out.push(block('SUITE_EMPTY', `المجموعة «${name}»: لا نتيجة اختبار واحدة. غياب التقرير أو البيئة ليس نجاحًا.`))
  if (failed.length) out.push(block('TEST_FAILED', `المجموعة «${name}»: ${failed.length} اختبار فشل.`, failed.map(say)))
  if (skipped.length) out.push(block('TEST_SKIPPED', `المجموعة «${name}»: ${skipped.length} اختبار مطلوب تُخطّي ولم يُنفَّذ. التخطّي داخل مجموعة ناجحة ليس نجاحًا.`, skipped.map(say)))
  if (missingFiles.length) out.push(block('TEST_MISSING', `المجموعة «${name}»: ${missingFiles.length} ملف اختبار موجود في النسخة ولم يظهر في النتائج.`, missingFiles))
  if (exitCode !== 0 && !failedAll.length) out.push(block('SUITE_CRASHED', `المجموعة «${name}»: انتهى التشغيل برمز ${exitCode} بلا اختبار فاشل مسجّل (تعطّل أو إلغاء).`))
  // every test written in the head's files must be among the results and have passed: this is what sees a describe.skip, a file that
  // exits before its tests, and a suite cut short. Names built at run time (a ${…} in the name) cannot be compared and are left out.
  const notRun = []
  for (const [file, names] of staticNames) {
    if (allowedSkips.some((a) => matchAny(file, [a.file]) && !a.name)) continue
    for (const n of new Set(names)) {
      if (n.includes('${')) continue
      const hit = findResults(tests, `${file}::${n}`)
      if (hit.some((r) => r.status === 'pass') || hit.some((r) => r.status === 'fail') || hit.some((r) => (r.status === 'skip' || r.status === 'todo'))) continue
      if (listed(knownFailures, { file, name: n })) continue
      notRun.push(`${file}::${n}`)
    }
  }
  if (notRun.length) out.push(block('TEST_NOT_RUN', `المجموعة «${name}»: ${notRun.length} اختبار مكتوب في الملفات ولا نتيجة له (مجموعة متخطّاة، أو ملف خرج قبل اختباراته، أو تشغيل ناقص).`, notRun))
  for (const id of declared) {
    const hit = findResults(tests, id)
    if (!hit.length) out.push(block('DECLARED_TEST_MISSING', `اختبار مذكور في البطاقة لم يُنفَّذ: ${id}`))
    else if (hit.some((r) => r.status !== 'pass')) out.push(block('DECLARED_TEST_NOT_PASSED', `اختبار مذكور في البطاقة لم ينجح (${hit.map((r) => r.status).join('، ')}): ${id}`))
  }
  return { blocks: out, counts: { passed: passed.length, failed: failed.length, knownFailures: known, skipped: skipped.length, allowedSkips: allowed, missingFiles: missingFiles.length } }
}
// the proof tests, run on the BASE code with the head's test files: each must be there and fail
export function evaluateRed (results, proofIds) {
  const out = []
  for (const id of proofIds) {
    const hit = findResults(results, id)
    if (!hit.length) out.push(block('RED_NOT_PROVEN', `اختبار الإثبات لم يُنفَّذ على الكود قبل الإصلاح، فلم يثبت أنه يفشل بسبب العيب: ${id}`))
    else if (hit.some((r) => r.status !== 'fail')) out.push(block('RED_NOT_PROVEN', `اختبار الإثبات ${hit[0].status === 'pass' ? 'ينجح' : 'لا يُنفَّذ'} على الكود قبل الإصلاح: لا يكشف العيب، فنجاحه بعده لا يثبت شيئًا: ${id}`))
  }
  return out
}

export function render ({ head, kind, suites, blocks, notes = [] }) {
  const L = [`## بوابة الاكتمال: ${blocks.length ? '⛔ الدمج ممنوع' : '✅ لا مانع من هذه البوابة'}`, '', `النسخة المفحوصة: \`${head}\` · النوع: ${kind || 'بلا بطاقة'}`, '']
  if (suites.length) {
    L.push('| المجموعة | نجح | فشل | تُخطّي | ملفات لم تظهر | غير مفروض بعد: فشل معروف في القواعد | غير مفروض بعد: تخطٍّ مسموح في القواعد |', '|---|---|---|---|---|---|---|')
    for (const s of suites) L.push(`| ${s.name} | ${s.counts.passed} | ${s.counts.failed} | ${s.counts.skipped} | ${s.counts.missingFiles} | ${s.counts.knownFailures || 0} | ${s.counts.allowedSkips} |`)
    L.push('')
  }
  if (blocks.length) {
    L.push('### أسباب المنع')
    for (const b of blocks) { L.push(`- **${b.code}** — ${b.text}`); for (const i of (b.items || []).slice(0, 40)) L.push(`  - \`${i}\``); if ((b.items || []).length > 40) L.push(`  - … و${b.items.length - 40} غيرها`) }
  }
  for (const n of notes) L.push('', '> ' + n)
  return L.join('\n') + '\n'
}

// ---------- the run (CI) ----------
const sh = (cmd, cwd, env) => spawnSync('bash', ['-lc', cmd], { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], timeout: 40 * 60 * 1000 })
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
const tryGit = (cwd, args) => { try { return git(cwd, args) } catch { return null } }
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`
function readReports (suite, dir, out) {
  if ((suite.report || 'jsonl') === 'jsonl') return existsSync(out) ? parseJsonl(readFileSync(out, 'utf8')) : []
  const all = []
  const walk = (d) => { for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (matchAny(p.slice(dir.length + 1), [suite.report_glob])) all.push(...parseJunit(readFileSync(p, 'utf8'))) } }
  walk(dir)
  return all
}
function runSuite (name, suite, root, files, outDir, tag, reporter, env) {
  const out = join(outDir, `${name}-${tag}.jsonl`)
  // a suite may run from a folder of the repository (cwd): its files are given to it without that prefix, and come back with it
  const pre = suite.cwd ? suite.cwd.replace(/\/+$/, '') + '/' : ''
  const dir = pre ? join(root, pre) : root
  if (suite.report === 'junit' && suite.report_clean) rmSync(join(dir, suite.report_clean), { recursive: true, force: true }) // an earlier run's reports are never read as this run's
  rmSync(out, { force: true })
  const cmd = suite.run.replaceAll('{reporter}', q(reporter)).replaceAll('{out}', q(out)).replaceAll('{files}', files.map((f) => q(f.startsWith(pre) ? f.slice(pre.length) : f)).join(' '))
  const r = sh(cmd, dir, env)
  return { exitCode: r.status ?? 1, results: readReports(suite, dir, out).map((x) => ((suite.report || 'jsonl') === 'jsonl' ? { ...x, file: pre + x.file } : x)) }
}

function ci (opt) {
  const here = resolve(dirname(fileURLToPath(import.meta.url)), '..') // the trusted (base) checkout
  const pr = resolve(opt['pr-dir'])
  const outDir = resolve(opt.out || 'gate-out'); mkdirSync(outDir, { recursive: true })
  const reporter = join(here, 'scripts/claude-gate-reporter.mjs')
  const blocks = []; const suitesOut = []; const notes = []
  const env = { ...process.env }; for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']) delete env[k]
  const finish = (kind) => {
    const md = render({ head: opt.head, kind, suites: suitesOut, blocks, notes })
    writeFileSync(join(outDir, 'summary.md'), md)
    writeFileSync(join(outDir, 'result.json'), JSON.stringify({ head: opt.head, base: opt.base, ok: !blocks.length, kind, suites: suitesOut, blocks }, null, 2))
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
    process.stdout.write(md)
    process.exit(blocks.length ? 1 : 0)
  }
  let manifest
  try { manifest = JSON.parse(readFileSync(join(here, '.wathic/gate.json'), 'utf8')) } catch { blocks.push(block('NO_MANIFEST', 'لا ملف قواعد .wathic/gate.json في الفرع المستهدف: الفحوص المطلوبة غير معرّفة، فلا يثبت شيء.')); return finish(null) }
  const actualHead = git(pr, ['rev-parse', 'HEAD']).trim()
  if (actualHead !== opt.head) { blocks.push(block('STALE_HEAD', `النسخة المسحوبة ${actualHead.slice(0, 7)} ليست رأس الطلب ${String(opt.head).slice(0, 7)}.`)); return finish(null) }
  const mb = (tryGit(pr, ['merge-base', opt.base, opt.head]) || '').trim()
  if (!mb) { blocks.push(block('NO_BASE', 'تعذّر إيجاد أصل مشترك مع الفرع المستهدف: لا يُعرف ما تغيّر.')); return finish(null) }
  const changed = git(pr, ['diff', '--name-status', '-M', mb, opt.head]).split('\n').filter(Boolean).map((l) => { const [s, a, b] = l.split('\t'); return s[0] === 'R' ? { status: 'R', from: a, path: b } : { status: s[0], path: a } })
  // the description and title as GitHub has them now (--pr-json), so a re-run reads the present card, not the one of the first event
  const live = opt['pr-json'] ? JSON.parse(readFileSync(opt['pr-json'], 'utf8')) : null
  if (live && live.head?.sha !== opt.head) { blocks.push(block('STALE_HEAD', `رأس الطلب الآن ${String(live.head?.sha).slice(0, 7)} وهذا التشغيل لـ${String(opt.head).slice(0, 7)}: نتيجة نسخة أقدم لا تُقبل.`)); return finish(null) }
  if (live && live.head?.repo?.full_name !== live.base?.repo?.full_name) { blocks.push(block('FORK', 'الطلب من نسخة خارجية (fork): لا يُشغَّل كوده هنا، ويدمجه المالك بنفسه.')); return finish(null) }
  if (live) opt.title = live.title || ''
  const body = live ? String(live.body || '') : (opt['body-file'] && existsSync(opt['body-file']) ? readFileSync(opt['body-file'], 'utf8') : '')
  const { decl, error } = parseDeclaration(body)
  const req = requiredSuites(manifest, changed)
  const prot = protectedChanged(manifest, changed)
  if (prot.length) blocks.push(block('OWNER_ONLY', 'الطلب يغيّر ملفات البوابة أو قائمة الفحوص المطلوبة. هذا قرار المالك وحده: لا يمرّ من هذه البوابة، ويدمجه المالك بنفسه بعد قراءته.', prot))
  // a test file that arrives (new or renamed) under a path the rules excuse from running or from passing would be excused at once
  const excused = [...(manifest.allowed_skips || []), ...(manifest.known_failures || [])].map((x) => x.file).filter(Boolean)
  const intoExcused = changed.filter((c) => ['A', 'R', 'C'].includes(String(c.status)[0]) && matchAny(c.path, excused)).map((c) => c.path)
  if (intoExcused.length) blocks.push(block('EXCUSED_PATH', 'ملف جديد أو منقول إلى مسار تعفيه القواعد من التشغيل أو من النجاح (allowed_skips / known_failures): لا يُعفى اختبار بنقله. هذا قرار المالك وحده.', intoExcused))
  if (req.unmatched.length) blocks.push(block('NO_COVERAGE_RULE', 'ملفات متغيرة لا تعرف القواعد أي فحص يغطيها: تعذّر تحديد التغطية، فيتوقف الدمج حتى تُضاف قاعدتها (قرار المالك).', req.unmatched))
  blocks.push(...validateDeclaration({ decl, error, docsOnly: req.docsOnly, title: opt.title || '', body }))
  const declared = declaredTests(decl)
  const proof = decl?.kind === 'fix' ? (decl.fix?.proof_tests || []) : []
  // tests that existed on the base may not disappear
  const lsAt = (ref) => (tryGit(pr, ['ls-tree', '-r', '--name-only', ref]) || '').split('\n').filter(Boolean)
  const baseFiles = lsAt(mb); const headFiles = lsAt(opt.head)
  const renames = new Map(changed.filter((c) => c.status === 'R').map((c) => [c.from, c.path]))
  const allTestGlobs = Object.values(manifest.suites || {}).flatMap((s) => s.tests || [])
  const namesAt = (ref, files) => new Map(files.filter((f) => matchAny(f, allTestGlobs)).map((f) => [f, staticTests(tryGit(pr, ['show', `${ref}:${f}`]) || '', f)]))
  const touched = new Set(changed.flatMap((c) => [c.path, c.from].filter(Boolean)))
  const gone = removedTests(namesAt(mb, baseFiles.filter((f) => touched.has(f))), namesAt(opt.head, headFiles.filter((f) => touched.has(f))), renames, manifest.waivers?.removed_tests || [])
  if (gone.length) blocks.push(block('TEST_REMOVED', 'اختبارات كانت في الفرع المستهدف واختفت أو تغيّر اسمها في هذا الطلب. الحذف قرار المالك: يُضاف استثناؤه إلى القواعد في طلب يدمجه هو أولًا.', gone))
  // every declared test must belong to a suite that runs
  const suiteOf = (id) => Object.entries(manifest.suites || {}).find(([, s]) => matchAny(id.split('::')[0], s.tests || []))?.[0]
  for (const id of declared) { const s = suiteOf(id); if (!s) blocks.push(block('DECLARED_TEST_MISSING', `اختبار مذكور في البطاقة ليس في أي مجموعة معرّفة: ${id}`)); else if (!req.suites.includes(s)) req.suites.push(s) }
  // run what the change requires, on the head
  for (const name of req.suites) {
    const suite = manifest.suites?.[name]
    if (!suite) { blocks.push(block('SUITE_UNDEFINED', `القواعد تطلب المجموعة «${name}» وهي غير معرّفة.`)); continue }
    const lacking = (suite.needs_env || []).filter((k) => !process.env[k])
    if (lacking.length) { blocks.push(block('ENV_MISSING', `المجموعة «${name}»: بيئة التشغيل غائبة، فالاختبارات لن تُنفَّذ فعليًا.`, lacking)); suitesOut.push({ name, counts: { passed: 0, failed: 0, knownFailures: 0, skipped: 0, allowedSkips: 0, missingFiles: 0 } }); continue }
    const files = headFiles.filter((f) => matchAny(f, suite.tests || []))
    const at = suite.cwd ? join(pr, suite.cwd) : pr
    if (suite.setup && sh(suite.setup, at, env).status !== 0) { blocks.push(block('COMMAND_FAILED', `المجموعة «${name}»: فشل تجهيزها (${suite.setup}).`)); continue }
    for (const c of suite.commands || []) if (sh(c.run, at, env).status !== 0) blocks.push(block('COMMAND_FAILED', `المجموعة «${name}»: فشل الفحص «${c.name}».`))
    const r = runSuite(name, suite, pr, files, outDir, 'head', reporter, env)
    const staticNames = new Map(files.map((f) => [f, runnableTests(tryGit(pr, ['show', `${opt.head}:${f}`]) || '', f)]))
    const ev = evaluateSuite({ name, results: r.results, testFiles: files, staticNames, allowedSkips: manifest.allowed_skips || [], knownFailures: manifest.known_failures || [], exitCode: r.exitCode, declared: declared.filter((id) => suiteOf(id) === name) })
    blocks.push(...ev.blocks); suitesOut.push({ name, counts: ev.counts })
  }
  // a fix: the same proof tests must fail on the base code (the head's test files laid over the base)
  if (proof.length && !blocks.some((b) => ['NO_MANIFEST', 'STALE_HEAD'].includes(b.code))) {
    const wt = join(outDir, 'base-wt'); rmSync(wt, { recursive: true, force: true }); tryGit(pr, ['worktree', 'prune'])
    git(pr, ['worktree', 'add', '--detach', '--force', wt, mb])
    const bySuite = new Map(); for (const id of proof) { const s = suiteOf(id); if (s) bySuite.set(s, [...(bySuite.get(s) || []), id]) }
    for (const [name, ids] of bySuite) {
      const suite = manifest.suites[name]
      const overlay = changed.filter((c) => c.status !== 'D' && matchAny(c.path, [...(suite.tests || []), ...(suite.overlay || [])])).map((c) => c.path)
      for (const f of overlay) { mkdirSync(dirname(join(wt, f)), { recursive: true }); copyFileSync(join(pr, f), join(wt, f)) }
      const sameLock = ['package-lock.json'].every((f) => (tryGit(pr, ['rev-parse', `${mb}:${f}`]) || 'x') === (tryGit(pr, ['rev-parse', `${opt.head}:${f}`]) || 'y'))
      if (sameLock && existsSync(join(pr, 'node_modules')) && !existsSync(join(wt, 'node_modules'))) symlinkSync(join(pr, 'node_modules'), join(wt, 'node_modules'))
      else if (suite.setup) sh(suite.setup, suite.cwd ? join(wt, suite.cwd) : wt, env)
      const files = [...new Set(ids.map((id) => id.split('::')[0]))].filter((f) => existsSync(join(wt, f)))
      const r = runSuite(name, suite, wt, files, outDir, 'base', reporter, env)
      blocks.push(...evaluateRed(r.results, ids))
    }
    tryGit(pr, ['worktree', 'remove', '--force', wt])
    notes.push('اختبارات الإثبات شُغّلت على كود الفرع المستهدف (قبل الإصلاح) بملفات اختبار هذا الطلب، ثم على رأس الطلب.')
  }
  if (decl?.kind === 'containment') notes.push('هذا احتواء مؤقت: أصل العيب يبقى مفتوحًا في ' + (decl.containment?.root_cause_task || '؟') + '، ولا يُعدّ إصلاحًا نهائيًا.')
  const modifiedTests = changed.filter((c) => c.status === 'M' && matchAny(c.path, allTestGlobs)).map((c) => c.path)
  if (modifiedTests.length) notes.push('ملفات اختبار قائمة عُدّلت في هذا الطلب (على المراجع المستقل أن يتحقق أنها لم تُضعَف): ' + modifiedTests.join('، '))
  finish(decl?.kind || (req.docsOnly ? 'docs' : null))
}

// ---------- audit: what reached the default branch without this gate (GitHub cannot refuse it on a private free repository) ----------
function audit (opt) {
  const api = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))
  const repo = opt.repo; const branch = opt.branch
  let manifest = {}; try { manifest = JSON.parse(readFileSync('.wathic/gate.json', 'utf8')) } catch { /* visible-ok: no rules file yet means nothing to audit against; the gate itself refuses with NO_MANIFEST */ }
  const first = api(`repos/${repo}/commits?sha=${encodeURIComponent(branch)}&path=.wathic/gate.json&per_page=100`).pop()
  if (!first) { console.log('audit: the gate is not on the branch yet'); return }
  const commits = api(`repos/${repo}/commits?sha=${encodeURIComponent(branch)}&since=${first.commit.committer.date}&per_page=30`).filter((c) => c.sha !== first.sha)
  const bad = []
  for (const c of commits) {
    // a direct push is excused only when the rules name its author AND every file it touches is under the paths they name
    const rule = (manifest.direct_push_allow || []).find((a) => a.author === c.commit.author.name && Array.isArray(a.paths) && a.paths.length)
    if (rule && (api(`repos/${repo}/commits/${c.sha}`).files || []).every((f) => matchAny(f.filename, rule.paths))) continue
    const prs = api(`repos/${repo}/commits/${c.sha}/pulls`).filter((p) => p.merged_at && p.base.ref === branch)
    if (!prs.length) { bad.push(`${c.sha.slice(0, 7)} دُفع مباشرة بلا طلب: ${c.commit.message.split('\n')[0]}`); continue }
    const runs = api(`repos/${repo}/commits/${prs[0].head.sha}/check-runs?check_name=${CHECK_NAME}`).check_runs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
    if (runs[0]?.conclusion !== 'success') bad.push(`${c.sha.slice(0, 7)} دُمج الطلب #${prs[0].number} وبوابته عند رأسه ${prs[0].head.sha.slice(0, 7)}: ${runs[0]?.conclusion || 'غائبة'}`)
  }
  writeFileSync(opt.out || 'audit.md', bad.length ? '## دمج بلا بوابة الاكتمال في ' + branch + '\n\n' + bad.map((b) => '- ' + b).join('\n') + '\n' : '')
  console.log(bad.length ? bad.join('\n') : 'audit: every commit since the gate came through a pull request whose gate passed')
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const [cmd, ...rest] = process.argv.slice(2)
  const opt = {}; for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, '')] = rest[i + 1]
  if (cmd === 'ci') ci(opt)
  else if (cmd === 'audit') audit(opt)
  else { console.error('usage: claude-completion-gate.mjs ci|audit …'); process.exit(2) }
}
