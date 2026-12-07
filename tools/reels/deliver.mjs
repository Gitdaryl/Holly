#!/usr/bin/env node
// Reels pilot, Mac side: send a finished reel back to Holly's desk.
//
//   node tools/reels/deliver.mjs r-20261206-abc123 ~/Previews/holly-reel.mp4 --checked --note "First cut"
//
// --checked is required: it means Yeti watched this exact file. Holly sees it
// in Desk > Reels as "Ready to watch" with Looks good / Needs a fix. Nothing
// texts her in the pilot; Yeti tells her.
import { createReadStream, existsSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { loadEnv } from './pull.mjs'

function probe(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', file]).toString()
    const j = JSON.parse(out)
    const v = j.streams.find((s) => s.codec_type === 'video')
    return { width: v?.width, height: v?.height, audio: j.streams.some((s) => s.codec_type === 'audio'), seconds: Number(j.format.duration) }
  } catch {
    return null
  }
}

async function main() {
  const args = process.argv.slice(2)
  const [id, file] = args
  const noteAt = args.indexOf('--note')
  const note = noteAt >= 0 ? args[noteAt + 1] || '' : ''
  if (!id || !file) throw new Error('Usage: node tools/reels/deliver.mjs JOB_ID FILE.mp4 --checked [--note "text"]')
  if (!args.includes('--checked')) throw new Error('Watch it first, then add --checked. Holly sees whatever this sends.')
  if (!existsSync(file)) throw new Error(`No file at ${file}`)
  if (!/\.mp4$/i.test(file)) throw new Error('Send an .mp4.')

  const p = probe(file)
  if (!p) throw new Error('ffprobe could not read that file.')
  const problems = []
  if (p.width !== 1080 || p.height !== 1920) problems.push(`size is ${p.width}x${p.height}, expected 1080x1920`)
  if (!p.audio) problems.push('no audio track')
  if (p.seconds > 180) problems.push(`${Math.round(p.seconds)} s long, over 3 minutes`)
  if (problems.length && !args.includes('--anyway')) throw new Error(`Not sent: ${problems.join('; ')}. Add --anyway if that is on purpose.`)

  loadEnv()
  const { put } = await import('@vercel/blob')
  const store = await import('../../api/lib/reels-store.js')
  const core = await import('../../api/lib/reels-core.js')
  const job = core.summarize(id, await store.events(id))
  if (!job) throw new Error(`No job ${id}`)
  if (!core.canMove(job.status, 'ready')) throw new Error(`Job is "${job.label}". Run pull.mjs first (a job must be Being edited to deliver).`)

  const version = job.version + 1
  const pathname = core.finalPath(id, version)
  const mb = Math.round(statSync(file).size / 1024 / 1024)
  console.log(`Uploading v${version} (${mb} MB, ${Math.round(p.seconds)} s) for "${job.brief.title}" ...`)
  await put(pathname, createReadStream(file), {
    access: 'private', token: store.token(), multipart: true, contentType: 'video/mp4', addRandomSuffix: false, allowOverwrite: false,
  })
  await store.addEvent(id, 'ready', { version, video: pathname, note })
  console.log(`Done. Holly will see v${version} under Desk > Reels as "Ready to watch". Text her.`)
}

main().catch((err) => { console.error(err.message); process.exit(1) })
