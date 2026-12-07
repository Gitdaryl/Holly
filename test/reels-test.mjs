// Reels pilot: the rules in api/lib/reels-core.js and the real api/reels.js
// handler, run against an in-memory store (no Blob, no network).
// Run: node --import ./test/register.mjs test/reels-test.mjs
import assert from 'node:assert/strict'
import * as core from '../api/lib/reels-core.js'

process.env.ADMIN_SECRET = 'test-admin-secret'
const { makeHandler } = await import('../api/reels.js')

let passed = 0
const failures = []
async function check(name, fn) {
  try { await fn(); passed++ } catch (err) { failures.push(`${name}: ${err.message}`) }
}

// ---------- a store that behaves like reels-store.js, in memory ----------
function memStore() {
  const blobs = new Map() // pathname -> { body, size }
  let clock = 1_765_000_000_000
  return {
    blobs,
    tick: () => (clock += 1000),
    async events(id) {
      return [...blobs.keys()].map(core.parseEventPath).filter((e) => e && (!id || e.id === id))
        .map((e) => ({ ...e, data: JSON.parse(blobs.get(core.eventPath(e.id, e.kind, e.ts)).body) }))
    },
    async addEvent(id, kind, data, ts = (clock += 1000)) {
      const p = core.eventPath(id, kind, ts)
      if (blobs.has(p)) throw new Error('exists')
      blobs.set(p, { body: JSON.stringify({ kind, ...data }) })
      return p
    },
    async exists(p) { return blobs.has(p) ? { size: blobs.get(p).size || 1 } : null },
    async videoUrl(p) { return `https://signed.test/${p}` },
    async upload({ body, gate }) {
      const opts = await gate(body.payload.pathname, body.payload.clientPayload ?? null, !!body.payload.multipart)
      return { type: 'blob.generate-client-token', clientToken: 'tok', opts }
    },
    putRaw(p, size = 1000) { blobs.set(p, { body: '', size }) },
  }
}

function call(handler, { method = 'GET', query = {}, body, auth = 'test-admin-secret' } = {}) {
  const req = { method, query, body, headers: auth ? { authorization: `Bearer ${auth}` } : {} }
  return new Promise((resolve) => {
    const res = {
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      status(code) { this.code = code; return this },
      json(data) { resolve({ code: this.code, data }) },
    }
    handler(req, res)
  })
}

const ID = 'r-20261206-abc123'
const raw = (n, name) => core.rawPath(ID, n, name)
const brief = (files, extra = {}) => ({ id: ID, title: 'Lake walk', what: 'Walk-through of the Devils Lake listing', who: 'Buyers from Ann Arbor', ask: 'Book a showing', files, ...extra })

// ---------- core rules ----------
await check('job ids look like r-YYYYMMDD-xxxxxx in Detroit time', () => {
  const id = core.newJobId(new Date('2026-12-07T03:00:00Z'), () => 0)
  assert.equal(id, 'r-20261206-aaaaaa') // 10 PM on the 6th in Michigan
  assert.ok(core.isJobId(id))
  assert.ok(!core.isJobId('r-2026126-abc123'))
})

await check('file names are made safe and keep their type', () => {
  assert.equal(core.safeName('IMG_4012.MOV'), 'img-4012.mov')
  assert.equal(core.safeName('../../etc/passwd'), 'etc-passwd')
  assert.equal(core.safeName('My Take #2 (final).mp4'), 'my-take-2-final.mp4')
  assert.equal(core.typeFor('IMG_4012.MOV'), 'video/quicktime')
  assert.equal(core.typeFor('photo.HEIC'), 'image/heic')
  assert.equal(core.typeFor('notes.pdf'), null)
})

await check('upload gate accepts only our raw paths', () => {
  assert.deepEqual(core.checkRawPath(raw(0, 'IMG_1.MOV')), { id: ID, contentType: 'video/quicktime' })
  for (const bad of [
    `jobs/${ID}/events/0000000000001-approved.json`,
    `jobs/${ID}/raw/00-../x.mp4`,
    `jobs/${ID}/raw/00-x.exe`,
    `jobs/${ID}/raw/30-x.mp4`,
    `jobs/${ID}/final/v1.mp4`,
    `people/x/raw/00-x.mp4`,
    `jobs/${ID}/raw/00-X.MP4`,
  ]) assert.throws(() => core.checkRawPath(bad), undefined, bad)
  assert.throws(() => core.rawPath(ID, 30, 'a.mp4'))
})

await check('the brief needs "what" and at least one file of this reel', () => {
  assert.throws(() => core.checkSubmission(brief([{ pathname: raw(0, 'a.mp4') }], { what: '  ' })), /what the reel is about/)
  assert.throws(() => core.checkSubmission(brief([])), /at least one take/)
  assert.throws(() => core.checkSubmission(brief([{ pathname: 'jobs/r-20261206-zzzzzz/raw/00-a.mp4' }])), /different reel/)
  assert.throws(() => core.checkSubmission(brief([{ pathname: raw(0, 'a.mp4') }, { pathname: raw(0, 'a.mp4') }])), /twice/)
  const ok = core.checkSubmission(brief([{ pathname: raw(0, 'a.mp4'), name: 'A.mp4', size: 5 }], { title: '' }))
  assert.equal(ok.brief.title, 'Walk-through of the Devils Lake listing')
})

await check('moves follow the pilot flow only', () => {
  assert.ok(core.canMove(null, 'submitted'))
  assert.ok(!core.canMove('submitted', 'submitted'))
  assert.ok(!core.canMove('submitted', 'ready'))
  assert.ok(core.canMove('ready', 'fix'))
  assert.ok(core.canMove('fix', 'editing'))
  assert.ok(!core.canMove('approved', 'fix'))
})

// ---------- the real handler ----------
await check('every call needs the desk session or admin secret', async () => {
  const h = makeHandler(async () => memStore())
  const r = await call(h, { query: { view: 'list' }, auth: '' })
  assert.equal(r.code, 401)
  const r2 = await call(h, { query: { view: 'list' }, auth: 'wrong' })
  assert.equal(r2.code, 401)
})

await check('upload handshake: our path gets a token limited to its own type', async () => {
  const s = memStore(); const h = makeHandler(async () => s)
  const r = await call(h, { method: 'POST', query: { action: 'upload' }, body: { type: 'blob.generate-client-token', payload: { pathname: raw(0, 'IMG_1.MOV'), multipart: true } } })
  assert.equal(r.code, 200, JSON.stringify(r.data))
  assert.deepEqual(r.data.opts.allowedContentTypes, ['video/quicktime'])
  assert.equal(r.data.opts.addRandomSuffix, false)
  assert.equal(r.data.opts.maximumSizeInBytes, core.MAX_FILE_BYTES)
  const bad = await call(h, { method: 'POST', query: { action: 'upload' }, body: { type: 'blob.generate-client-token', payload: { pathname: `jobs/${ID}/events/0000000000001-approved.json` } } })
  assert.equal(bad.code, 400)
  assert.match(bad.data.error, /not allowed/)
  const cb = await call(h, { method: 'POST', query: { action: 'upload' }, body: { type: 'blob.upload-completed', payload: {} } })
  assert.equal(cb.code, 400)
})

await check('submit: refuses files that never arrived, then records the job once', async () => {
  const s = memStore(); const h = makeHandler(async () => s)
  const files = [{ pathname: raw(0, 'IMG_1.MOV'), name: 'IMG_1.MOV', size: 10 }, { pathname: raw(1, 'IMG_2.MOV'), name: 'IMG_2.MOV', size: 10 }]
  s.putRaw(files[0].pathname, 900_000_000)
  const r1 = await call(h, { method: 'POST', query: { action: 'submit' }, body: brief(files) })
  assert.equal(r1.code, 400)
  assert.match(r1.data.error, /IMG_2\.MOV/)
  s.putRaw(files[1].pathname, 400_000_000)
  const r2 = await call(h, { method: 'POST', query: { action: 'submit' }, body: brief(files) })
  assert.equal(r2.code, 200, JSON.stringify(r2.data))
  const r3 = await call(h, { method: 'POST', query: { action: 'submit' }, body: brief(files) })
  assert.equal(r3.code, 409)
  // once sent, no more uploads into that reel
  const up = await call(h, { method: 'POST', query: { action: 'upload' }, body: { type: 'blob.generate-client-token', payload: { pathname: raw(2, 'late.mp4') } } })
  assert.equal(up.code, 400)
  assert.match(up.data.error, /already sent/)
  const list = await call(h, { query: { view: 'list' } })
  assert.equal(list.data.jobs.length, 1)
  const j = list.data.jobs[0]
  assert.equal(j.status, 'submitted')
  assert.equal(j.fileCount, 2)
  assert.equal(j.totalBytes, 1_300_000_000) // sizes come from storage, not from the browser
  assert.equal(j.videoUrl, null)
})

await check('verdict: only on a ready version, fix needs a reason, a newer version wins', async () => {
  const s = memStore(); const h = makeHandler(async () => s)
  const files = [{ pathname: raw(0, 'a.mp4') }]
  s.putRaw(files[0].pathname)
  await call(h, { method: 'POST', query: { action: 'submit' }, body: brief(files) })
  const early = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 1, verdict: 'ok' } })
  assert.equal(early.code, 409)
  await s.addEvent(ID, 'editing', {})
  await s.addEvent(ID, 'ready', { version: 1, video: core.finalPath(ID, 1), note: 'First cut' })
  const noReason = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 1, verdict: 'fix', reason: ' ' } })
  assert.equal(noReason.code, 400)
  const fix = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 1, verdict: 'fix', reason: 'Use the second take for the dock' } })
  assert.equal(fix.code, 200)
  await s.addEvent(ID, 'editing', {})
  await s.addEvent(ID, 'ready', { version: 2, video: core.finalPath(ID, 2) })
  const stale = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 1, verdict: 'ok' } })
  assert.equal(stale.code, 409)
  const ok = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 2, verdict: 'ok' } })
  assert.equal(ok.code, 200)
  const j = (await call(h, { query: { view: 'list' } })).data.jobs[0]
  assert.equal(j.status, 'approved')
  assert.equal(j.version, 2)
  assert.equal(j.videoUrl, `https://signed.test/jobs/${ID}/final/v2.mp4`)
  assert.equal(j.fixes.length, 1)
  assert.equal(j.fixes[0].reason, 'Use the second take for the dock')
  const again = await call(h, { method: 'POST', query: { action: 'verdict' }, body: { id: ID, version: 2, verdict: 'fix', reason: 'x' } })
  assert.equal(again.code, 409)
})

await check('state: tells the tab whether a reel was already sent, and needs sign-in', async () => {
  const s = memStore(); const h = makeHandler(async () => s)
  assert.deepEqual((await call(h, { query: { view: 'state', id: ID } })).data, { status: null })
  s.putRaw(raw(0, 'a.mp4'))
  await call(h, { method: 'POST', query: { action: 'submit' }, body: brief([{ pathname: raw(0, 'a.mp4') }]) })
  assert.deepEqual((await call(h, { query: { view: 'state', id: ID } })).data, { status: 'submitted' })
  assert.equal((await call(h, { query: { view: 'state', id: '../x' } })).code, 400)
  assert.equal((await call(h, { query: { view: 'state', id: ID }, auth: '' })).code, 401)
})

await check('a storage failure says so plainly and leaks nothing', async () => {
  const h = makeHandler(async () => ({ events: async () => { throw new Error('token abc123 rejected') } }))
  const r = await call(h, { query: { view: 'list' } })
  assert.equal(r.code, 500)
  assert.doesNotMatch(r.data.error, /abc123/)
})

console.log(`${passed} reels checks passed`)
if (failures.length) {
  console.log(failures.map((f) => `FAIL ${f}`).join('\n'))
  process.exit(1)
}
