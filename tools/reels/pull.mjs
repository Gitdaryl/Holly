#!/usr/bin/env node
// Reels pilot, Mac side: fetch what Holly sent from the desk.
//
//   node tools/reels/pull.mjs          download new jobs, mark them "Being edited", text Yeti
//   node tools/reels/pull.mjs --dry    only say what it would do
//   node tools/reels/pull.mjs --watch  the scheduled run: same as the first, plus a text if it breaks
// Manual runs never text about their own errors; they print them.
//
// New job -> ~/Clients/holly-griewahn/reels/<id>/raw/* plus brief.md.
// Fix asked -> fix-v<n>.md beside it. Either way the desk then shows
// "Being edited" and Yeti gets one text. The edit itself happens in a Claude
// session; send the result back with tools/reels/deliver.mjs.
//
// The token lives OUTSIDE this public repo, in ~/Clients/holly-griewahn/reels/.env:
//   REELS_READ_WRITE_TOKEN=...
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'

export const HOME_DIR = process.env.REELS_HOME || path.join(homedir(), 'Clients/holly-griewahn/reels')
const NOTIFY = path.join(homedir(), '.claude/tools/inbox-watch/notify.sh')

export function loadEnv() {
  if (process.env.REELS_READ_WRITE_TOKEN) return
  const file = path.join(HOME_DIR, '.env')
  if (!existsSync(file)) throw new Error(`Missing ${file} (one line: REELS_READ_WRITE_TOKEN=...)`)
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const WATCH = process.argv.includes('--watch')
const DRY = process.argv.includes('--dry')
const QUIET = process.argv.includes('--no-text') // tests: do everything except text Yeti

export function text(title, msg) {
  if (DRY || QUIET) return
  try { execFileSync(NOTIFY, ['p1', title, msg], { stdio: 'ignore' }) } catch { console.log(`(text to Yeti failed: ${title})`) }
}

async function download(get, token, pathname, dest) {
  const r = await get(pathname, { access: 'private', token, useCache: false })
  if (!r) throw new Error(`not found: ${pathname}`)
  const tmp = `${dest}.part`
  await pipeline(Readable.fromWeb(r.stream), createWriteStream(tmp))
  const want = r.blob?.size
  const got = statSync(tmp).size
  if (want && got !== want) throw new Error(`${pathname}: got ${got} bytes, expected ${want}`)
  const { renameSync } = await import('node:fs')
  renameSync(tmp, dest)
}

function briefMd(job, files) {
  const b = job.brief
  return [
    `# ${b.title}`,
    '',
    `Job ${job.id}, sent ${job.sentAt}. ${files.length} files.`,
    '',
    `**What it's about:** ${b.what}`,
    `**Who it's for:** ${b.who || '(not said)'}`,
    `**What they should do next:** ${b.ask || '(not said)'}`,
    b.extra ? `**Anything else:** ${b.extra}` : '',
    '',
    '## Files',
    ...files.map((f) => `- raw/${path.basename(f.pathname)} (${f.name}, ${Math.round(f.size / 1024 / 1024)} MB)`),
    '',
  ].join('\n')
}

async function main() {
  const dry = DRY
  loadEnv()
  const { get } = await import('@vercel/blob')
  const store = await import('../../api/lib/reels-store.js')
  const core = await import('../../api/lib/reels-core.js')
  const token = store.token()

  const byId = new Map()
  for (const e of await store.events()) {
    if (!byId.has(e.id)) byId.set(e.id, [])
    byId.get(e.id).push(e)
  }
  let did = 0
  for (const [id, evs] of byId) {
    const job = core.summarize(id, evs)
    if (!job || (job.status !== 'submitted' && job.status !== 'fix')) continue
    const dir = path.join(HOME_DIR, id)
    if (job.status === 'submitted') {
      const files = evs.find((e) => e.kind === 'submitted').data.files
      console.log(`NEW  ${id}  "${job.brief.title}"  ${files.length} files, ${Math.round(job.totalBytes / 1024 / 1024)} MB`)
      if (dry) continue
      mkdirSync(path.join(dir, 'raw'), { recursive: true })
      for (const f of files) {
        const dest = path.join(dir, 'raw', path.basename(f.pathname))
        if (existsSync(dest) && statSync(dest).size === f.size) continue
        process.stdout.write(`     ${path.basename(f.pathname)} ... `)
        await download(get, token, f.pathname, dest)
        console.log('ok')
      }
      writeFileSync(path.join(dir, 'brief.md'), briefMd(job, files))
      await store.addEvent(id, 'editing', {})
      text('Holly sent a reel', `"${job.brief.title}", ${files.length} files. Folder: ~/Clients/holly-griewahn/reels/${id}`)
    } else {
      const fix = job.fixes[job.fixes.length - 1]
      console.log(`FIX  ${id}  "${job.brief.title}"  v${fix.version}: ${fix.reason.replace(/\n/g, ' / ')}`)
      if (dry) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, `fix-v${fix.version}.md`), `# Fix asked on v${fix.version}\n\n${fix.at}\n\n${fix.reason}\n`)
      await store.addEvent(id, 'editing', { fixOf: fix.version })
      text('Holly asked for a reel fix', `"${job.brief.title}" v${fix.version}: ${fix.reason.slice(0, 120)}`)
    }
    did++
  }
  if (!did) console.log(dry ? 'Dry run done.' : 'Nothing new.')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message)
    if (WATCH) text('Reels pull broke', err.message.slice(0, 140))
    process.exit(1)
  })
}
