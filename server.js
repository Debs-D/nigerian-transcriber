import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { uploadFile, submitTranscript, getTranscript } from './lib/assemblyai.js';
import { buildSegments } from './lib/format.js';
import { buildDocx } from './lib/docx.js';
import { prepareMedia } from './lib/media.js';
import { buildCleanVersion, cleanVersionAvailable } from './lib/condense.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ASSEMBLYAI_API_KEY?.trim();

if (!API_KEY) {
  console.error('\n  Missing ASSEMBLYAI_API_KEY.\n  Copy .env.example to .env and paste your key from https://www.assemblyai.com/app/api-keys\n');
  process.exit(1);
}

const UPLOAD_DIR = path.join(os.tmpdir(), 'transcriber-uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_EXTS = new Set([
  '.mp3', '.wav', '.m4a', '.mp4', '.aac', '.ogg', '.oga', '.opus', '.flac',
  '.webm', '.mov', '.mkv', '.wma', '.amr', '.3gp', '.avi',
]);
const MAX_UPLOAD_BYTES = 6 * 1024 ** 3; // 6 GB — enough for a 2-hour HD video
// How long finished transcripts are kept on the server (and so stay in users' history).
const RETENTION_DAYS = Number(process.env.JOB_RETENTION_DAYS) || 30;
const JOB_TTL_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;
// On a host, point DATA_DIR at a persistent disk so transcripts survive restarts and redeploys.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
fs.mkdirSync(JOBS_DIR, { recursive: true });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase()),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTS.has(ext)) return cb(null, true);
    cb(new HttpError(400, `Unsupported file type "${ext || 'unknown'}". Please upload MP3, WAV, M4A, MP4 or another common audio/video format.`));
  },
});

/** @type {Map<string, any>} */
const jobs = new Map();

// ---------- job persistence ----------
// Jobs are saved to data/jobs/<id>.json so a server restart (or a deploy, or
// `npm run dev` reloading after a code change) doesn't lose anyone's transcript.
const jobFile = (id) => path.join(JOBS_DIR, `${id}.json`);
const ID_RE = /^[0-9a-f-]{36}$/;

function saveJob(job) {
  if (job.deleted) return Promise.resolve();
  const { id, fileName, status, error, warnings, transcriptId, result, createdAt, clean } = job;
  const data = {
    id, fileName, status, error, warnings, transcriptId, result, createdAt,
    clean: clean ? { status: clean.status, error: clean.error, result: clean.result } : null,
  };
  // Serialise writes per job, writing to a temp file first so a crash never leaves half a file.
  job.saving = (job.saving || Promise.resolve()).then(async () => {
    const tmp = `${jobFile(id)}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(data));
    await fsp.rename(tmp, jobFile(id));
  }).catch((err) => console.error(`[job ${id}] could not be saved:`, err.message));
  return job.saving;
}

function loadJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const name of fs.readdirSync(JOBS_DIR)) {
    const full = path.join(JOBS_DIR, name);
    if (!name.endsWith('.json')) { fs.rmSync(full, { force: true }); continue; } // stale temp files
    try {
      const job = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (!ID_RE.test(job.id) || job.createdAt < cutoff) { fs.rmSync(full, { force: true }); continue; }
      let changed = false;
      // Interrupted before the audio reached the transcription service: the upload is gone.
      if (!job.transcriptId && !['completed', 'error'].includes(job.status)) {
        Object.assign(job, { status: 'error', error: 'The server restarted while your file was being uploaded. Please upload it again.' });
        changed = true;
      }
      // An unfinished clean version can't resume; let the user start it again.
      if (job.clean?.status === 'processing') {
        job.clean = { status: 'error', error: 'Making the clean version was interrupted. Please try again.', result: null };
        changed = true;
      }
      if (job.clean) job.clean.progress = { done: 0, total: 0 };
      jobs.set(job.id, job);
      if (changed) saveJob(job);
    } catch (err) {
      console.warn(`Skipping unreadable job file ${name}: ${err.message}`);
    }
  }
  if (jobs.size) console.log(`  Restored ${jobs.size} saved transcription${jobs.size === 1 ? '' : 's'}.`);
}
loadJobs();

function parseKeyterms(raw) {
  if (!raw) return [];
  const seen = new Set();
  const terms = [];
  for (const t of String(raw).split(/[\n,;]+/)) {
    const term = t.trim().replace(/\s+/g, ' ');
    if (!term || term.split(' ').length > 6 || term.length > 100) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= 200) break;
  }
  return terms;
}

function parseSpeakers(raw) {
  if (!raw || raw === 'auto') return 'auto';
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 'auto';
}

async function removeQuietly(paths) {
  await Promise.all(paths.map((p) => fsp.rm(p, { force: true }).catch(() => {})));
}

async function processJob(job, file, options) {
  const toDelete = [file.path];
  try {
    job.status = 'preparing';
    const media = await prepareMedia(file.path);
    toDelete.push(...media.generated);

    job.status = 'uploading';
    const audioUrl = await uploadFile(API_KEY, media.path, (sent, total) => {
      job.uploadProgress = { sent, total };
    });
    job.uploadProgress = null;
    await removeQuietly(toDelete); // free disk as soon as the service has the audio

    job.status = 'queued';
    const { transcript, warnings } = await submitTranscript(API_KEY, { audioUrl, ...options });
    job.transcriptId = transcript.id;
    job.warnings.push(...warnings);
    saveJob(job);
    console.log(`[job ${job.id}] submitted transcript ${transcript.id} for "${job.fileName}"`);
  } catch (err) {
    console.error(`[job ${job.id}] failed:`, err);
    job.status = 'error';
    job.error = err.userFacing || err.status ? err.message : 'Something went wrong while preparing your file. Please try again.';
    saveJob(job);
  } finally {
    await removeQuietly(toDelete);
  }
}

async function refreshJob(job) {
  if (!job.transcriptId || job.status === 'completed' || job.status === 'error') return;
  if (job.refreshing) return job.refreshing;
  job.refreshing = (async () => {
    try {
      const t = await getTranscript(API_KEY, job.transcriptId);
      if (t.status === 'completed') {
        job.result = buildSegments(t);
        job.status = 'completed';
        saveJob(job);
        console.log(`[job ${job.id}] completed (${job.result.wordCount} words, model: ${job.result.model ?? 'n/a'})`);
      } else if (t.status === 'error') {
        job.status = 'error';
        job.error = t.error || 'The transcription service could not process this file.';
        saveJob(job);
      } else {
        job.status = t.status; // queued | processing
      }
    } catch (err) {
      // Transient network/API hiccup: keep the current status and try again on the next poll.
      console.warn(`[job ${job.id}] status check failed: ${err.message}`);
    } finally {
      job.refreshing = null;
    }
  })();
  return job.refreshing;
}

const app = express();
app.disable('x-powered-by');
// Lets the host check the app is up (Render restarts it if this stops answering).
app.get('/healthz', (_req, res) => res.json({ ok: true, jobs: jobs.size }));

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/transcribe', upload.single('file'), (req, res) => {
  if (!req.file) throw new HttpError(400, 'Please choose an audio or video file.');
  const job = {
    id: crypto.randomUUID(),
    fileName: req.file.originalname,
    status: 'preparing',
    error: null,
    warnings: [],
    transcriptId: null,
    result: null,
    createdAt: Date.now(),
  };
  jobs.set(job.id, job);
  saveJob(job);
  processJob(job, req.file, {
    speakers: parseSpeakers(req.body.speakers),
    keyterms: parseKeyterms(req.body.keyterms),
    verbatim: req.body.verbatim !== 'false',
  });
  res.status(202).json({ jobId: job.id });
});

app.get('/api/jobs/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'This transcription was not found. It may have expired.');
  await refreshJob(job);
  res.json({
    id: job.id,
    fileName: job.fileName,
    status: job.status,
    error: job.error,
    warnings: job.warnings,
    uploadProgress: job.status === 'uploading' ? job.uploadProgress ?? null : null,
    createdAt: job.createdAt,
    result: job.status === 'completed' ? job.result : null,
    cleanAvailable: cleanVersionAvailable(),
    clean: publicClean(job.clean),
  });
});

function publicClean(clean) {
  if (!clean) return null;
  const { status, error, progress, result } = clean;
  return { status, error, progress, result: status === 'completed' ? result : null };
}

// History: a short summary of the jobs this browser knows about. There is no "list all"
// endpoint on purpose; without accounts, a job id is what proves a transcript is yours.
app.post('/api/jobs/summary', express.json({ limit: '64kb' }), async (req, res) => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length > 500) throw new HttpError(400, 'Invalid request.');
  const found = [...new Set(ids)].filter((id) => typeof id === 'string' && jobs.has(id)).map((id) => jobs.get(id));
  // Check unfinished jobs, but don't keep the history page waiting on a slow service.
  const refreshing = Promise.all(found.map((job) => refreshJob(job)));
  await Promise.race([refreshing, new Promise((r) => setTimeout(r, 1500))]);
  res.json({
    retentionDays: RETENTION_DAYS,
    jobs: found.map((job) => ({
      id: job.id,
      fileName: job.fileName,
      status: job.status,
      error: job.error,
      createdAt: job.createdAt,
      expiresAt: job.createdAt + JOB_TTL_MS,
      durationSec: job.result?.durationSec ?? null,
      wordCount: job.result?.wordCount ?? null,
      speakers: job.result?.speakers?.length ?? null,
      hasClean: job.clean?.status === 'completed',
    })),
  });
});

// Delete a transcript from the server for good.
app.delete('/api/jobs/:id', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(204).end();
  jobs.delete(job.id);
  job.deleted = true; // a transcription still running must not save itself back
  await job.saving?.catch(() => {});
  await fsp.rm(jobFile(job.id), { force: true });
  console.log(`[job ${job.id}] deleted by user`);
  res.status(204).end();
});

app.get('/api/jobs/:id/clean', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'This transcription was not found. It may have expired.');
  res.json({ clean: publicClean(job.clean) });
});

// Start (or restart after an error) the shorter, cleaned-up version of a finished transcript.
app.post('/api/jobs/:id/clean', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'This transcription was not found. It may have expired.');
  if (job.status !== 'completed') throw new HttpError(409, 'The transcript is not ready yet.');
  if (!cleanVersionAvailable()) {
    throw new HttpError(503, 'The clean version is not available on this server.');
  }
  if (!job.clean || job.clean.status === 'error') {
    const clean = { status: 'processing', error: null, progress: { done: 0, total: 0 }, result: null };
    job.clean = clean;
    buildCleanVersion(job.result.segments, (done, total) => { clean.progress = { done, total }; })
      .then((result) => {
        clean.result = result;
        clean.status = 'completed';
        saveJob(job);
        console.log(`[job ${job.id}] clean version ready (${result.wordCount} words, from ${job.result.wordCount})`);
      })
      .catch((err) => {
        console.error(`[job ${job.id}] clean version failed:`, err);
        clean.status = 'error';
        clean.error = err.userFacing ? err.message : 'Something went wrong while making the clean version. Please try again.';
        saveJob(job);
      });
  }
  res.status(202).json({ clean: publicClean(job.clean) });
});

// Save corrections the user typed into the transcript (full or clean version).
app.post('/api/jobs/:id/edits', express.json({ limit: '2mb' }), (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) throw new HttpError(404, 'This transcription was not found. It may have expired.');
  const edits = req.body?.edits;
  if (!Array.isArray(edits) || edits.length > 5000) throw new HttpError(400, 'Invalid edits.');
  let applied = 0;
  for (const e of edits) {
    const segments = e?.version === 'clean' ? job.clean?.result?.segments : job.result?.segments;
    const seg = Number.isInteger(e?.index) && e.index >= 0 ? segments?.[e.index] : null;
    if (!seg || typeof e.text !== 'string' || e.text.length > 100_000) continue;
    seg.text = e.text;
    applied++;
  }
  if (applied) saveJob(job);
  res.json({ applied });
});

app.post('/api/export/docx', express.json({ limit: '20mb' }), async (req, res) => {
  const { title, subtitle, segments, speakerNames, timestamps } = req.body || {};
  if (!Array.isArray(segments)) throw new HttpError(400, 'No transcript to export.');
  const buffer = await buildDocx({ title, subtitle, segments, speakerNames, timestamps: timestamps !== false });
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Content-Disposition': 'attachment; filename="transcript.docx"',
  });
  res.send(buffer);
});

app.use((err, _req, res, _next) => {
  let status = err.status || 500;
  let message = err.message || 'Unexpected server error.';
  if (err instanceof multer.MulterError) {
    status = 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (max 6 GB).' : message;
  } else if (status >= 500) {
    console.error(err);
    message = 'Unexpected server error.';
  }
  res.status(status).json({ error: message });
});

// Forget old jobs (the transcript itself stays in your AssemblyAI account).
setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.createdAt < cutoff) {
      jobs.delete(id);
      fsp.rm(jobFile(id), { force: true }).catch(() => {});
    }
  }
}, 60 * 60 * 1000).unref();

const server = app.listen(PORT, () => {
  console.log(`\n  Transcriber running at http://localhost:${PORT}\n`);
});
// Large uploads can take a long time on slow connections — don't cut them off.
server.requestTimeout = 0;
server.headersTimeout = 120_000;
