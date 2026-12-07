import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { upload } from '@vercel/blob/client';
import { newJobId, rawPath, typeFor, MAX_FILES, LIMITS } from '../../api/lib/reels-core.js';

// The Reels tab (pilot). Holly picks her takes, they upload straight to
// private storage while she answers three questions, then "Send to Yeti".
// Yeti edits on the Mac and the finished reel comes back here to watch,
// approve, or ask for a fix. Phone-first: she will mostly do this from her
// camera roll.

const SERIF = "'Source Serif 4', Georgia, serif";
const INK = '#1c2b29', DEEP = '#1a554e', PINK = '#e64774', MUTED = '#66706e', LINE = '#eeddd8', BLUSH = '#fbeae6';
const inputStyle = { width: '100%', font: 'inherit', fontSize: '0.95rem', padding: '0.6rem 0.75rem', border: `1px solid ${LINE}`, borderRadius: '9px', color: INK, background: 'white', boxSizing: 'border-box' };
const BIG = 50 * 1024 * 1024; // above this, upload in parallel parts that retry on their own

async function api(path, { method = 'GET', body, session } = {}) {
  const r = await fetch(path, { method, headers: { 'Content-Type': 'application/json', ...(session ? { Authorization: `Bearer ${session}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status });
  return data;
}

// What Holly reads when an upload stops: the cause in plain words, never the SDK's text.
function plainUploadError(err) {
  const m = String((err && err.message) || '');
  if (/already sent/i.test(m)) return 'This reel was already sent. Start a new one.';
  if (/not accepted|content type/i.test(m)) return 'That kind of file is not accepted.';
  if (/too large|maximum size|size limit/i.test(m)) return 'That file is too big (over 4 GB).';
  if (/not signed in|401/i.test(m)) return 'You were signed out. Sign in again, then tap Retry.';
  if (/access denied|token|expired/i.test(m)) return 'The upload link ran out. Tap Retry.';
  if (/abort/i.test(m)) return 'Stopped.';
  if (/network|fetch|not available|offline|timed out|timeout/i.test(m)) return 'The connection dropped. Tap Retry.';
  return 'It stopped partway. Tap Retry.';
}

const mb = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1024 ** 2))} MB`);
const when = (iso) => new Date(iso).toLocaleString('en-US', { timeZone: 'America/Detroit', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const CHIP = {
  submitted: { bg: BLUSH, fg: INK },
  editing: { bg: 'rgba(167,198,195,0.35)', fg: DEEP },
  ready: { bg: PINK, fg: 'white' },
  fix: { bg: '#fff4d6', fg: '#8a5a00' },
  approved: { bg: '#237168', fg: 'white' },
};

function Note({ tone = 'info', children }) {
  const c = tone === 'error' ? ['#fee2e2', '#b91c1c'] : tone === 'ok' ? ['#e6f3f1', DEEP] : [BLUSH, INK];
  return <div style={{ background: c[0], color: c[1], fontSize: '0.85rem', lineHeight: 1.5, padding: '0.7rem 0.9rem', borderRadius: '10px' }}>{children}</div>;
}

function Field({ n, label, hint, children }) {
  return (
    <label style={{ display: 'block', marginTop: '1rem' }}>
      <div style={{ fontSize: '0.88rem', fontWeight: 700, color: INK }}>{n ? `${n}. ` : ''}{label}</div>
      {hint && <div style={{ fontSize: '0.78rem', color: MUTED, margin: '0.15rem 0 0.4rem', lineHeight: 1.45 }}>{hint}</div>}
      {children}
    </label>
  );
}

// Keep the phone screen awake while files upload; a locked phone stops them.
function useWakeLock(on) {
  useEffect(() => {
    if (!on || !navigator.wakeLock) return undefined;
    let lock = null;
    let done = false;
    const grab = () => navigator.wakeLock.request('screen').then((l) => { if (done) l.release(); else lock = l; }).catch(() => {});
    grab();
    const again = () => { if (document.visibilityState === 'visible') grab(); };
    document.addEventListener('visibilitychange', again);
    return () => { done = true; document.removeEventListener('visibilitychange', again); if (lock) lock.release().catch(() => {}); };
  }, [on]);
}

// ---- The draft lives outside React. The desk only renders the open tab, so
// if Holly taps Inbox mid-upload this component unmounts; keeping the files,
// the answers and the uploads out here means nothing stops or is lost. Only
// Cancel (or a page reload) ends a draft. ----
let draft = null; // { id, files, brief, nextN, busy, abort, session, error, sending }
let version = 0;
const listeners = new Set();
let unloadGuard = false;
const warnUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
const isActive = (d) => !!d && d.files.some((f) => f.state === 'waiting' || f.state === 'uploading');
function emit() {
  version++;
  const active = isActive(draft);
  if (active !== unloadGuard) { unloadGuard = active; window[active ? 'addEventListener' : 'removeEventListener']('beforeunload', warnUnload); }
  listeners.forEach((l) => l());
}
const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
function useDraft() { useSyncExternalStore(subscribe, () => version); return draft; }
const change = (id, fn) => { if (draft && draft.id === id) { draft = fn(draft); emit(); } };
const patchFile = (id, key, p) => change(id, (d) => ({ ...d, files: d.files.map((f) => (f.key === key ? { ...f, ...p } : f)) }));

function startDraft(session) {
  draft = { id: newJobId(), files: [], brief: { title: '', what: '', who: '', ask: '', extra: '' }, nextN: 0, busy: false, abort: new AbortController(), session, error: '', sending: false };
  emit();
}
function discardDraft() {
  if (draft) draft.abort.abort();
  draft = null;
  emit();
}

// The library hides the desk's reason when it turns a file down ("Failed to
// retrieve the client token"), so ask the desk directly before telling Holly
// to retry: a signed-out session or an already-sent reel would loop forever.
async function explain(err, id, session) {
  if (!/retrieve the client token/i.test(String(err && err.message))) return plainUploadError(err);
  try {
    const s = await api(`/api/reels?view=state&id=${encodeURIComponent(id)}`, { session });
    return s.status ? 'This reel was already sent. Start a new one.' : 'The desk turned this file down. Tap Retry, or tell Yeti.';
  } catch (e) {
    return e.status === 401 ? 'You were signed out. Sign in again, then start this reel again.' : 'The connection dropped. Tap Retry.';
  }
}

// One file at a time: gentler on a phone's upstream, and big files already
// go up in parallel parts.
function pump() {
  const d = draft;
  if (!d || d.busy) return;
  const f = d.files.find((x) => x.state === 'waiting');
  if (!f) return;
  const { id, session } = d;
  change(id, (x) => ({ ...x, busy: true }));
  patchFile(id, f.key, { state: 'uploading', pct: 0, error: '' });
  upload(f.pathname, f.file, {
    access: 'private',
    handleUploadUrl: '/api/reels?action=upload',
    headers: { Authorization: `Bearer ${session}` },
    contentType: typeFor(f.name),
    multipart: f.size > BIG,
    abortSignal: d.abort.signal,
    onUploadProgress: ({ percentage }) => patchFile(id, f.key, { pct: Math.round(percentage) }),
  })
    .then(() => patchFile(id, f.key, { state: 'done', pct: 100 }))
    .catch(async (err) => {
      if (!draft || draft.id !== id) return;
      console.warn('reel upload stopped', f.name, err);
      patchFile(id, f.key, { state: 'failed', error: await explain(err, id, session) });
    })
    .finally(() => { change(id, (x) => ({ ...x, busy: false })); pump(); });
}

function addFiles(list) {
  const d = draft;
  if (!d) return;
  const picked = [...list];
  const skipped = picked.filter((f) => !typeFor(f.name)).map((f) => f.name);
  const usable = picked.filter((f) => typeFor(f.name)).slice(0, Math.max(0, MAX_FILES - d.nextN));
  const error = skipped.length ? `Skipped ${skipped.join(', ')}: send videos, photos or voice memos.`
    : picked.length > usable.length ? `Up to ${MAX_FILES} files in one reel.` : '';
  const added = usable.map((file, i) => {
    const n = d.nextN + i;
    return { key: `${n}`, n, file, name: file.name, size: file.size, pathname: rawPath(d.id, n, file.name), state: 'waiting', pct: 0, error: '' };
  });
  change(d.id, (x) => ({ ...x, error, nextN: x.nextN + added.length, files: [...x.files, ...added] }));
  pump();
}

function NewReel({ session, onSent }) {
  const d = useDraft();
  const inputRef = useRef(null);
  if (!d) return null;
  d.session = session; // a fresh session after re-login is used for the next file
  const { id, files, brief, error, sending } = d;
  const active = isActive(d);
  const setError = (e) => change(id, (x) => ({ ...x, error: e }));
  const setSending = (v) => change(id, (x) => ({ ...x, sending: v }));
  const add = (list) => addFiles(list);
  const retry = (key) => { patchFile(id, key, { state: 'waiting', pct: 0 }); pump(); };
  const remove = (key) => change(id, (x) => ({ ...x, files: x.files.filter((f) => f.key !== key) }));

  const done = files.filter((f) => f.state === 'done');
  const failed = files.filter((f) => f.state === 'failed');
  const waitingOn = files.length - done.length - failed.length;
  const blocker = !files.length ? 'Add your takes first.'
    : waitingOn ? `Uploading: ${waitingOn} to go. You can fill in the questions meanwhile.`
    : failed.length ? 'Retry or remove the uploads that stopped.'
    : !brief.what.trim() ? 'Answer question 2: what this one is about.'
    : '';

  const send = async () => {
    setSending(true); setError('');
    try {
      await api('/api/reels?action=submit', { method: 'POST', session, body: { id, ...brief, files: done.map((f) => ({ pathname: f.pathname, name: f.name, size: f.size })) } });
      discardDraft();
      onSent();
    } catch (err) {
      setError(err.message);
      setSending(false);
    }
  };

  const set = (k) => (e) => { const v = e.target.value; change(id, (x) => ({ ...x, brief: { ...x.brief, [k]: v } })); };

  return (
    <div className="adm-card" style={{ marginBottom: '1rem' }}>
      <div style={{ fontFamily: SERIF, fontSize: '1.1rem', fontWeight: 700 }}>New reel</div>

      <Field n={1} label="Your takes" hint="Pick every clip you shot for this one, even the ones you're not sure about. Photos and voice memos are fine too.">
        <input ref={inputRef} type="file" multiple accept="video/*,image/*,audio/*,.mov,.heic" style={{ display: 'none' }} onChange={(e) => { add(e.target.files); e.target.value = ''; }} />
        <button type="button" className="adm-btn" onClick={() => inputRef.current?.click()}>{files.length ? 'Add more' : 'Choose videos'}</button>
      </Field>
      {files.length > 0 && (
        <div style={{ marginTop: '0.6rem', display: 'grid', gap: '0.45rem' }}>
          {files.map((f) => (
            <div key={f.key} style={{ border: `1px solid ${LINE}`, borderRadius: '9px', padding: '0.5rem 0.65rem', fontSize: '0.82rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</span>
                <span style={{ color: MUTED, flexShrink: 0 }}>{mb(f.size)}</span>
              </div>
              <div style={{ height: '6px', background: BLUSH, borderRadius: '3px', marginTop: '0.35rem', overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${f.pct}%`, background: f.state === 'failed' ? '#d97706' : f.state === 'done' ? DEEP : PINK, transition: 'width 0.3s' }} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.3rem', color: MUTED }}>
                <span>{f.state === 'done' ? 'Uploaded' : f.state === 'uploading' ? `${f.pct}%` : f.state === 'failed' ? `Stopped: ${f.error}` : 'Waiting'}</span>
                {f.state === 'failed' && (
                  <span style={{ display: 'flex', gap: '0.4rem' }}>
                    <button type="button" className="adm-btn" onClick={() => retry(f.key)}>Retry</button>
                    <button type="button" className="adm-btn" onClick={() => remove(f.key)}>Remove</button>
                  </span>
                )}
              </div>
            </div>
          ))}
          {active && <Note>Keep this page open until every bar is full. A big video can take a few minutes on Wi-Fi.</Note>}
        </div>
      )}

      <Field n={2} label="What happened, or what is this one about?" hint="Tell it like you'd tell a friend. Yeti builds the story from this.">
        <textarea rows={4} maxLength={LIMITS.what} style={inputStyle} value={brief.what} onChange={set('what')} placeholder="What the reel is about" />
      </Field>
      <Field n={3} label="Who is it for?">
        <input style={inputStyle} maxLength={LIMITS.who} value={brief.who} onChange={set('who')} placeholder="Who you want to watch it" />
      </Field>
      <Field n={4} label="What should they do after watching?">
        <input style={inputStyle} maxLength={LIMITS.ask} value={brief.ask} onChange={set('ask')} placeholder="The one thing they should do next" />
      </Field>
      <Field label="Name it (optional)">
        <input style={inputStyle} maxLength={LIMITS.title} value={brief.title} onChange={set('title')} placeholder="A short name so you can find it later" />
      </Field>
      <Field label="Anything else? (optional)" hint="A line that must stay in, the music feel, a deadline.">
        <textarea rows={2} maxLength={LIMITS.extra} style={inputStyle} value={brief.extra} onChange={set('extra')} placeholder="Anything Yeti should know" />
      </Field>

      {error && <div style={{ marginTop: '0.9rem' }}><Note tone="error">{error}</Note></div>}
      <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginTop: '1rem' }}>
        <button type="button" className="adm-btn pink" disabled={!!blocker || sending} style={{ opacity: blocker || sending ? 0.5 : 1 }} onClick={send}>{sending ? 'Sending…' : 'Send to Yeti'}</button>
        <button type="button" className="adm-btn" onClick={() => { if (!active || window.confirm('Uploads are still going. Stop and throw this reel away?')) discardDraft(); }}>Cancel</button>
        {blocker && <span style={{ fontSize: '0.8rem', color: MUTED }}>{blocker}</span>}
      </div>
    </div>
  );
}

const FIX_CHIPS = ['Use a different take', 'Music', 'Words on screen', 'Too long', 'Cut something out'];

function Verdict({ job, session, onDone }) {
  const [mode, setMode] = useState(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (verdict) => {
    setBusy(true); setError('');
    try {
      await api('/api/reels?action=verdict', { method: 'POST', session, body: { id: job.id, version: job.version, verdict, reason } });
      onDone();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ marginTop: '0.75rem' }}>
      {mode !== 'fix' ? (
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button type="button" className="adm-btn pink" disabled={busy} onClick={() => send('ok')}>Looks good</button>
          <button type="button" className="adm-btn" disabled={busy} onClick={() => setMode('fix')}>Needs a fix</button>
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.5rem' }}>
            {FIX_CHIPS.map((c) => <button key={c} type="button" className="adm-btn" style={{ padding: '0.35rem 0.6rem', fontWeight: 600 }} onClick={() => setReason((r) => (r ? `${r}\n${c}: ` : `${c}: `))}>{c}</button>)}
          </div>
          <textarea rows={3} maxLength={LIMITS.reason} style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Say what to change, and where in the reel" />
          <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.5rem' }}>
            <button type="button" className="adm-btn pink" disabled={busy || !reason.trim()} onClick={() => send('fix')}>Send the fix</button>
            <button type="button" className="adm-btn" disabled={busy} onClick={() => setMode(null)}>Back</button>
          </div>
        </>
      )}
      {error && <div style={{ marginTop: '0.5rem' }}><Note tone="error">{error}</Note></div>}
    </div>
  );
}

function JobCard({ job, session, onChange }) {
  const chip = CHIP[job.status] || CHIP.submitted;
  const lastFix = job.fixes[job.fixes.length - 1];
  return (
    <div className="adm-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.75rem' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: '0.95rem' }}>{job.brief.title}</div>
          <div style={{ fontSize: '0.78rem', color: MUTED, marginTop: '0.15rem' }}>Sent {when(job.sentAt)} · {job.fileCount} {job.fileCount === 1 ? 'file' : 'files'}, {mb(job.totalBytes)}</div>
        </div>
        <span style={{ background: chip.bg, color: chip.fg, fontSize: '0.72rem', fontWeight: 700, padding: '0.25rem 0.55rem', borderRadius: '999px', whiteSpace: 'nowrap' }}>{job.label}</span>
      </div>
      {job.status === 'submitted' && <p style={{ fontSize: '0.83rem', color: MUTED, margin: '0.6rem 0 0' }}>Yeti has your takes. You'll see it here when it's ready to watch.</p>}
      {job.status === 'editing' && <p style={{ fontSize: '0.83rem', color: MUTED, margin: '0.6rem 0 0' }}>{lastFix ? 'Yeti is making your fix.' : 'Yeti is cutting it now.'}</p>}
      {job.status === 'fix' && lastFix && <p style={{ fontSize: '0.83rem', color: MUTED, margin: '0.6rem 0 0', whiteSpace: 'pre-wrap' }}>You asked: {lastFix.reason}</p>}
      {job.videoUrl && (job.status === 'ready' || job.status === 'approved') && (
        <>
          {job.note && job.status === 'ready' && <p style={{ fontSize: '0.83rem', margin: '0.6rem 0 0', whiteSpace: 'pre-wrap' }}>{job.note}</p>}
          <video src={`${job.videoUrl}#t=0.1`} controls playsInline preload="metadata" style={{ display: 'block', width: '100%', maxWidth: '340px', aspectRatio: '9 / 16', background: '#000', borderRadius: '10px', marginTop: '0.75rem' }} />
          {job.version > 1 && <div style={{ fontSize: '0.75rem', color: MUTED, marginTop: '0.3rem' }}>Version {job.version}</div>}
          {job.status === 'ready' && <Verdict job={job} session={session} onDone={onChange} />}
          {job.status === 'approved' && <div style={{ marginTop: '0.6rem' }}><a className="adm-btn" href={job.videoUrl} target="_blank" rel="noreferrer">Open full size to save it</a></div>}
        </>
      )}
    </div>
  );
}

export default function ReelsDesk({ session }) {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState('');
  const d = useDraft();
  const making = !!d;
  const [sent, setSent] = useState(false);
  useWakeLock(isActive(d)); // a locked phone stops uploads

  const load = useCallback(async () => {
    try { setJobs((await api('/api/reels?view=list', { session })).jobs); setError(''); }
    catch (err) { setError(err.message); }
  }, [session]);
  useEffect(() => { load(); }, [load]);

  return (
    <>
      <div style={{ fontFamily: SERIF, fontSize: '1.3rem', fontWeight: 700 }}>Reels</div>
      <p style={{ fontSize: '0.82rem', color: MUTED, margin: '0.2rem 0 1rem', lineHeight: 1.5 }}>Send your takes and a few words about them. Yeti cuts them into a finished reel with music and words on screen, and it comes back here for you to watch.</p>

      {sent && !making && <div style={{ marginBottom: '1rem' }}><Note tone="ok">Sent. Yeti has your takes.</Note></div>}
      {making
        ? <NewReel session={session} onSent={() => { setSent(true); load(); }} />
        : <button type="button" className="adm-btn pink" style={{ marginBottom: '1rem' }} onClick={() => { setSent(false); startDraft(session); }}>New reel</button>}

      {error && <div style={{ marginBottom: '1rem' }}><Note tone="error">{error}</Note></div>}
      {jobs === null && !error && <div style={{ color: MUTED, fontSize: '0.85rem' }}>Loading…</div>}
      {jobs && jobs.length === 0 && !making && <div style={{ color: MUTED, fontSize: '0.85rem' }}>No reels yet.</div>}
      <div style={{ display: 'grid', gap: '0.75rem' }}>
        {(jobs || []).map((j) => <JobCard key={j.id} job={j} session={session} onChange={load} />)}
      </div>
    </>
  );
}
