// Reels pilot: the rules, with no storage and no network, so they can be
// tested on their own. Holly sends her takes and a short brief from the desk;
// Yeti edits them into a finished reel and sends it back to the same tab.
//
// Layout in the PRIVATE reels store (token REELS_READ_WRITE_TOKEN):
//   jobs/<id>/raw/<nn>-<name>          her takes, uploaded straight from the browser
//   jobs/<id>/events/<ts>-<kind>.json  append-only history; the newest one is the status
//   jobs/<id>/final/v<n>.mp4           each finished version, uploaded from the Mac
//
// Nothing is ever read-modify-written: every change is a new event file.

export const KINDS = ['submitted', 'editing', 'ready', 'approved', 'fix']

export const STATUS_LABEL = {
  submitted: 'Sent to Yeti',
  editing: 'Being edited',
  ready: 'Ready to watch',
  approved: 'Done',
  fix: 'Fix asked',
}

// Extension -> content type. The browser sends the type from this table, not
// from File.type, because phones report .mov and .heic inconsistently.
export const TYPES = {
  mov: 'video/quicktime',
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  '3gp': 'video/3gpp',
  webm: 'video/webm',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
  m4a: 'audio/x-m4a',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
}

export const MAX_FILE_BYTES = 4 * 1024 ** 3 // a long 4K phone take is ~1 GB
export const MAX_FILES = 30
export const UPLOAD_WINDOW_MS = 2 * 60 * 60 * 1000 // slow upstream on a big take
export const LIMITS = { title: 80, what: 1500, who: 500, ask: 500, extra: 1500, reason: 1000 }

const ID_RE = /^r-\d{8}-[a-z0-9]{6}$/
const RAW_RE = /^jobs\/(r-\d{8}-[a-z0-9]{6})\/raw\/(\d{2})-([a-z0-9][a-z0-9._-]{0,79})$/
const EVENT_RE = /^jobs\/(r-\d{8}-[a-z0-9]{6})\/events\/(\d{13})-([a-z]+)\.json$/

export const isJobId = (id) => typeof id === 'string' && ID_RE.test(id)

export function newJobId(now = new Date(), rand = Math.random) {
  const d = now.toLocaleDateString('en-CA', { timeZone: 'America/Detroit' }).replaceAll('-', '')
  let s = ''
  for (let i = 0; i < 6; i++) s += 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(rand() * 36)]
  return `r-${d}-${s}`
}

export function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''))
  return m ? m[1].toLowerCase() : ''
}

export const typeFor = (name) => TYPES[extOf(name)] || null

// A file name that is safe in a path and still readable on the Mac.
export function safeName(name) {
  const ext = extOf(name)
  const base = String(name || '')
  const stem = (ext ? base.slice(0, -(ext.length + 1)) : base).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'take'
  return ext ? `${stem}.${ext}` : stem
}

export function rawPath(id, n, name) {
  if (!isJobId(id)) throw new Error('Bad job id.')
  if (!Number.isInteger(n) || n < 0 || n >= MAX_FILES) throw new Error('Too many files in one reel.')
  return `jobs/${id}/raw/${String(n).padStart(2, '0')}-${safeName(name)}`
}

// The upload route's gate: the path must be one of OUR raw paths, with a
// type we accept. Returns { id, contentType } or throws a plain-English error.
export function checkRawPath(pathname) {
  const m = RAW_RE.exec(String(pathname || ''))
  if (!m) throw new Error('That upload path is not allowed.')
  if (Number(m[2]) >= MAX_FILES) throw new Error('Too many files in one reel.')
  const contentType = TYPES[extOf(m[3])]
  if (!contentType) throw new Error('That kind of file is not accepted. Send videos, photos or voice memos.')
  return { id: m[1], contentType }
}

export function eventPath(id, kind, ts) {
  if (!isJobId(id)) throw new Error('Bad job id.')
  if (!KINDS.includes(kind)) throw new Error(`Unknown event ${kind}.`)
  return `jobs/${id}/events/${String(ts).padStart(13, '0')}-${kind}.json`
}

export function parseEventPath(pathname) {
  const m = EVENT_RE.exec(String(pathname || ''))
  if (!m || !KINDS.includes(m[3])) return null
  return { id: m[1], ts: Number(m[2]), kind: m[3] }
}

export const finalPath = (id, version) => {
  if (!isJobId(id)) throw new Error('Bad job id.')
  if (!Number.isInteger(version) || version < 1) throw new Error('Bad version.')
  return `jobs/${id}/final/v${version}.mp4`
}

const clean = (v, max) => String(v ?? '').replace(/\r\n/g, '\n').trim().slice(0, max)

// The brief Holly writes. "what" is the only required answer.
export function checkSubmission(body) {
  const b = body || {}
  if (!isJobId(b.id)) throw new Error('Bad job id.')
  const brief = {
    title: clean(b.title, LIMITS.title),
    what: clean(b.what, LIMITS.what),
    who: clean(b.who, LIMITS.who),
    ask: clean(b.ask, LIMITS.ask),
    extra: clean(b.extra, LIMITS.extra),
  }
  if (!brief.what) throw new Error('Tell Yeti what the reel is about first.')
  const files = Array.isArray(b.files) ? b.files : []
  if (!files.length) throw new Error('Add at least one take.')
  if (files.length > MAX_FILES) throw new Error(`Up to ${MAX_FILES} files in one reel.`)
  const seen = new Set()
  const list = files.map((f) => {
    const { id } = checkRawPath(f && f.pathname)
    if (id !== b.id) throw new Error('A file belongs to a different reel.')
    if (seen.has(f.pathname)) throw new Error('The same file is listed twice.')
    seen.add(f.pathname)
    const size = Number(f.size)
    return { pathname: f.pathname, name: clean(f.name, 120) || f.pathname.split('/').pop(), size: Number.isFinite(size) && size > 0 ? size : 0 }
  })
  if (!brief.title) brief.title = brief.what.split('\n')[0].slice(0, 60)
  return { id: b.id, brief, files: list }
}

export function checkVerdict(body) {
  const b = body || {}
  if (!isJobId(b.id)) throw new Error('Bad job id.')
  if (b.verdict !== 'ok' && b.verdict !== 'fix') throw new Error('Pick Looks good or Needs a fix.')
  const reason = clean(b.reason, LIMITS.reason)
  if (b.verdict === 'fix' && !reason) throw new Error('Say what needs fixing.')
  const version = Number(b.version)
  if (!Number.isInteger(version) || version < 1) throw new Error('Bad version.')
  return { id: b.id, verdict: b.verdict, reason, version }
}

// Fold a job's events (any order) into what the tab shows.
// events: [{ kind, ts, data }]
export function summarize(id, events) {
  const evs = [...events].sort((a, b) => a.ts - b.ts)
  const sent = evs.find((e) => e.kind === 'submitted')
  if (!sent) return null
  const last = evs[evs.length - 1]
  const readies = evs.filter((e) => e.kind === 'ready')
  const latest = readies[readies.length - 1]
  const fixes = evs.filter((e) => e.kind === 'fix')
  const files = (sent.data && sent.data.files) || []
  return {
    id,
    status: last.kind,
    label: STATUS_LABEL[last.kind],
    sentAt: new Date(sent.ts).toISOString(),
    updatedAt: new Date(last.ts).toISOString(),
    brief: (sent.data && sent.data.brief) || {},
    fileCount: files.length,
    totalBytes: files.reduce((n, f) => n + (f.size || 0), 0),
    version: latest ? latest.data.version : 0,
    video: latest ? latest.data.video : null,
    note: latest ? latest.data.note || '' : '',
    fixes: fixes.map((e) => ({ at: new Date(e.ts).toISOString(), version: e.data.version, reason: e.data.reason })),
  }
}

// Which moves are allowed from which status. The desk can only submit once
// and only judge a version that is ready; the Mac moves the rest.
export function canMove(status, kind) {
  const ok = {
    null: ['submitted'],
    submitted: ['editing'],
    editing: ['ready'],
    ready: ['approved', 'fix'],
    fix: ['editing'],
    approved: [],
  }
  return (ok[status ?? 'null'] || []).includes(kind)
}
