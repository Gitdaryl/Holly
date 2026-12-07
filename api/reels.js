import { authorize } from './lib/admin-auth.js'
import * as core from './lib/reels-core.js'

// Reels pilot (Holly only). Every call needs the desk session or ADMIN_SECRET.
//   POST ?action=upload   Blob client-upload handshake (the browser's upload() calls this)
//   POST ?action=submit   {id, title, what, who, ask, extra, files:[{pathname,size,name}]}
//   GET  ?view=list       her reels, newest first, with a playable link when one is ready
//   GET  ?view=state&id=  {status} of one reel (null if not sent); the tab asks this
//                         when an upload is turned down, because the Blob library hides our reason
//   POST ?action=verdict  {id, version, verdict:'ok'|'fix', reason}
// The Mac (tools/reels/) pulls new jobs, marks them editing, and delivers
// finished versions. Nothing here texts anyone; Yeti tells Holly in the pilot.

export function makeHandler(loadStore) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    if (!authorize(req)) return res.status(401).json({ error: 'Not signed in.' })
    const action = req.query.action
    try {
      const store = await loadStore()
      if (req.method === 'POST' && action === 'upload') return await uploadToken(req, res, store)
      if (req.method === 'POST' && action === 'submit') return await submit(req, res, store)
      if (req.method === 'POST' && action === 'verdict') return await verdict(req, res, store)
      if (req.method === 'GET' && req.query.view === 'state') {
        if (!core.isJobId(req.query.id)) throw userError('Bad job id.')
        return res.status(200).json({ status: await statusOf(store, req.query.id) })
      }
      if (req.method === 'GET' && req.query.view === 'list') return res.status(200).json({ jobs: await jobs(store) })
      return res.status(400).json({ error: 'Unknown request.' })
    } catch (err) {
      const status = err.status || (err.expose ? 400 : 500)
      if (status >= 500) console.error('reels', action || req.query.view, err)
      return res.status(status).json({ error: status >= 500 ? 'Something went wrong on our side. Try again in a minute.' : err.message })
    }
  }
}

const userError = (message, status = 400) => Object.assign(new Error(message), { status, expose: true })
const asUser = (fn) => { try { return fn() } catch (e) { throw userError(e.message) } }

async function statusOf(store, id) {
  const evs = await store.events(id)
  if (!evs.length) return null
  return evs.sort((a, b) => a.ts - b.ts)[evs.length - 1].kind
}

async function uploadToken(req, res, store) {
  const body = req.body || {}
  if (body.type !== 'blob.generate-client-token') throw userError('Unexpected upload message.')
  const gate = async (pathname) => {
    const { id, contentType } = asUser(() => core.checkRawPath(pathname))
    if (await statusOf(store, id)) throw userError('That reel was already sent. Start a new one.')
    return {
      allowedContentTypes: [contentType],
      maximumSizeInBytes: core.MAX_FILE_BYTES,
      validUntil: Date.now() + core.UPLOAD_WINDOW_MS,
      addRandomSuffix: false,
      allowOverwrite: true,
    }
  }
  return res.status(200).json(await store.upload({ body, request: req, gate }))
}

async function submit(req, res, store) {
  const job = asUser(() => core.checkSubmission(req.body))
  if (!core.canMove(await statusOf(store, job.id), 'submitted')) throw userError('That reel was already sent.', 409)
  const found = await Promise.all(job.files.map((f) => store.exists(f.pathname)))
  const missing = job.files.filter((f, i) => !found[i]).map((f) => f.name)
  if (missing.length) throw userError(`These did not finish uploading: ${missing.join(', ')}. Send them again.`)
  job.files.forEach((f, i) => { f.size = found[i].size })
  await store.addEvent(job.id, 'submitted', { brief: job.brief, files: job.files })
  return res.status(200).json({ ok: true, id: job.id })
}

async function verdict(req, res, store) {
  const v = asUser(() => core.checkVerdict(req.body))
  const job = core.summarize(v.id, await store.events(v.id))
  if (!job) throw userError('No such reel.', 404)
  if (job.status !== 'ready') throw userError('That reel is not waiting for your answer.', 409)
  if (job.version !== v.version) throw userError('A newer version is ready. Reload and watch that one.', 409)
  const kind = v.verdict === 'ok' ? 'approved' : 'fix'
  await store.addEvent(v.id, kind, { version: v.version, reason: v.reason })
  return res.status(200).json({ ok: true, status: kind })
}

async function jobs(store) {
  const byId = new Map()
  for (const e of await store.events()) {
    if (!byId.has(e.id)) byId.set(e.id, [])
    byId.get(e.id).push(e)
  }
  const out = [...byId].map(([id, evs]) => core.summarize(id, evs)).filter(Boolean)
  out.sort((a, b) => b.sentAt.localeCompare(a.sentAt))
  await Promise.all(out.map(async (j) => { j.videoUrl = j.video ? await store.videoUrl(j.video) : null }))
  return out
}

export default makeHandler(() => import('./lib/reels-store.js'))
