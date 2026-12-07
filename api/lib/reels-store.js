import { put, list, get, head, issueSignedToken, presignUrl } from '@vercel/blob'
import { handleUpload } from '@vercel/blob/client'
import { eventPath, parseEventPath } from './reels-core.js'

// The reels pilot's storage: its OWN private Blob store, token
// REELS_READ_WRITE_TOKEN, passed on every call so nothing here can fall back
// to BLOB_READ_WRITE_TOKEN (the public store) or reach the people store.
// api/reels.js imports this file lazily, so tests never load real Blob code.

const LINK_LIFE_MS = 6 * 60 * 60 * 1000

export function token() {
  const t = process.env.REELS_READ_WRITE_TOKEN
  if (!t) throw new Error('REELS_READ_WRITE_TOKEN is not set.')
  return t
}

async function listAll(prefix) {
  const out = []
  let cursor
  do {
    const r = await list({ prefix, cursor, limit: 1000, token: token() })
    out.push(...r.blobs)
    cursor = r.hasMore ? r.cursor : undefined
  } while (cursor)
  return out
}

async function readJson(pathname) {
  const r = await get(pathname, { access: 'private', token: token(), useCache: false })
  if (!r) return null
  return JSON.parse(await new Response(r.stream).text())
}

// Every event of one job, or of all jobs: [{ id, ts, kind, data }]
export async function events(id) {
  const blobs = await listAll(id ? `jobs/${id}/events/` : 'jobs/')
  const parsed = blobs.map((b) => parseEventPath(b.pathname)).filter(Boolean)
  return Promise.all(parsed.map(async (e) => ({ ...e, data: await readJson(eventPath(e.id, e.kind, e.ts)) })))
}

export async function addEvent(id, kind, data, ts = Date.now()) {
  const pathname = eventPath(id, kind, ts)
  await put(pathname, JSON.stringify({ kind, at: new Date(ts).toISOString(), ...data }), {
    access: 'private', token: token(), addRandomSuffix: false, allowOverwrite: false, contentType: 'application/json',
  })
  return pathname
}

export async function exists(pathname) {
  try {
    const b = await head(pathname, { token: token() })
    return { size: b.size, contentType: b.contentType }
  } catch {
    return null
  }
}

// A link the <video> tag can play for a few hours (range requests work).
export async function videoUrl(pathname) {
  const grant = await issueSignedToken({ pathname, operations: ['get'], validUntil: Date.now() + LINK_LIFE_MS, token: token() })
  const r = await presignUrl(grant, { operation: 'get', pathname, access: 'private' })
  return r.presignedUrl
}

// Client upload: the browser asks for a short-lived token, then sends the
// file straight to Blob (multipart for big takes). No completion callback is
// set, so Blob never calls back into this route; the desk submits the job
// itself once every file is up.
export function upload({ body, request, gate }) {
  return handleUpload({ body, request, token: token(), onBeforeGenerateToken: gate })
}
