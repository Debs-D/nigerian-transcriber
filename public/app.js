(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const ALLOWED = ['mp3', 'wav', 'm4a', 'mp4', 'aac', 'ogg', 'oga', 'opus', 'flac', 'webm', 'mov', 'mkv', 'wma', 'amr', '3gp', 'avi'];
  const VIDEO = ['mp4', 'mov', 'mkv', 'webm', '3gp', 'avi'];
  const STORAGE_KEY = 'transcriber.activeJob';
  const HOME_KEY = 'transcriber.atHome'; // user went back to the home page from a transcript
  const CACHE_KEY = 'transcriber.lastResult';
  const HISTORY_KEY = 'transcriber.history'; // jobs made in this browser: [{ id, fileName, createdAt, status, ... }] // finished transcript, so a reload never loses it

  const state = {
    file: null,
    jobId: null,
    fileName: '',
    result: null,
    speakerNames: {},
    mediaUrl: null,
    media: null,
    pollTimer: null,
    startedAt: 0,
    activeSeg: -1,
    view: 'full', // 'full' | 'clean'
    clean: null, // { status, error, progress, result } from the server
    cleanAvailable: false,
    cleanTimer: null,
  };

  /** Segments of the version currently on screen. */
  function currentSegments() {
    if (state.view === 'clean') return state.clean?.result?.segments || [];
    return state.result?.segments || [];
  }
  function versionSuffix() {
    return state.view === 'clean' ? 'clean transcript' : 'transcript';
  }

  // ---------- helpers ----------
  const ext = (name) => (name.split('.').pop() || '').toLowerCase();
  // Recordings made here are audio-only .webm, so trust the file type before the extension.
  const isVideoFile = (f) => (f.type ? f.type.startsWith('video/') : VIDEO.includes(ext(f.name)));
  const baseName = (name) => name.replace(/\.[^.]+$/, '') || 'transcript';

  function formatTimestamp(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
  }
  function formatDuration(sec) {
    if (!Number.isFinite(sec)) return '';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    return h ? `${h} h ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
  }
  function formatBytes(b) {
    if (b >= 1024 ** 3) return (b / 1024 ** 3).toFixed(2) + ' GB';
    if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' MB';
    return Math.max(1, Math.round(b / 1024)) + ' KB';
  }
  function speakerLabel(sp) {
    if (!sp) return '';
    return (state.speakerNames[sp] || '').trim() || `Speaker ${sp}`;
  }
  function store(fn) { try { return fn(); } catch { return null; } }

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
  }

  function show(view) {
    for (const v of ['upload-view', 'progress-view', 'error-view', 'result-view', 'history-view']) $(v).hidden = v !== view;
    document.body.dataset.view = view;
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  // ---------- file selection ----------
  const dropzone = $('dropzone');
  const fileInput = $('file-input');

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
  });
  ['dragenter', 'dragover'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('drag'); }));
  dropzone.addEventListener('drop', (e) => { if (e.dataTransfer.files[0]) selectFile(e.dataTransfer.files[0]); });
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) selectFile(fileInput.files[0]); });
  $('file-clear').addEventListener('click', clearFile);

  function selectFile(file, opts = {}) {
    $('upload-error').hidden = true;
    if (!ALLOWED.includes(ext(file.name))) {
      showUploadError(`"${file.name}" isn't a supported audio or video file. Try MP3, WAV, M4A or MP4.`);
      return;
    }
    state.file = file;
    $('file-name').textContent = file.name;
    $('file-details').textContent = opts.durationSec
      ? `${formatBytes(file.size)} · ${formatDuration(opts.durationSec)} · recorded here`
      : formatBytes(file.size);
    state.fileRecorded = Boolean(opts.recorded);
    const save = $('file-save');
    if (state.saveUrl) URL.revokeObjectURL(state.saveUrl);
    state.saveUrl = opts.recorded ? URL.createObjectURL(file) : null;
    save.hidden = !opts.recorded;
    if (opts.recorded) { save.href = state.saveUrl; save.download = file.name; }
    // Let people listen back to a recording before sending it.
    const preview = $('file-preview');
    preview.replaceChildren();
    if (opts.recorded) {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'metadata';
      audio.src = state.saveUrl;
      audio.addEventListener('loadedmetadata', () => {
        if (audio.duration !== Infinity) return;
        audio.addEventListener('durationchange', () => { audio.currentTime = 0; }, { once: true });
        audio.currentTime = 1e101;
      });
      preview.append(audio);
    }
    preview.hidden = !opts.recorded;
    $('source-picker').hidden = true;
    $('file-card').hidden = false;
    $('start-btn').disabled = false;
    if (opts.recorded) return; // duration is already known

    // Read the duration locally (no upload needed).
    const probe = document.createElement(isVideoFile(file) ? 'video' : 'audio');
    const url = URL.createObjectURL(file);
    probe.preload = 'metadata';
    probe.onloadedmetadata = () => {
      const d = probe.duration;
      if (state.file === file && Number.isFinite(d)) {
        let text = `${formatBytes(file.size)} · ${formatDuration(d)}`;
        if (d > 2 * 3600 + 60) text += ' · longer than 2 hours, may take extra time';
        $('file-details').textContent = text;
      }
      URL.revokeObjectURL(url);
    };
    probe.onerror = () => URL.revokeObjectURL(url);
    probe.src = url;
  }

  function clearFile() {
    state.file = null;
    state.fileRecorded = false;
    fileInput.value = '';
    if (state.saveUrl) { URL.revokeObjectURL(state.saveUrl); state.saveUrl = null; }
    $('file-save').hidden = true;
    $('file-preview').hidden = true;
    $('file-preview').replaceChildren();
    $('source-picker').hidden = false;
    $('file-card').hidden = true;
    if (!$('record-pane').hidden) checkForUnfinishedRecording();
    $('start-btn').disabled = true;
  }

  function showUploadError(msg) {
    $('upload-error').textContent = msg;
    $('upload-error').hidden = false;
  }

  // ---------- upload or record ----------
  function setMode(mode) {
    $('mode-upload').setAttribute('aria-selected', String(mode === 'upload'));
    $('mode-record').setAttribute('aria-selected', String(mode === 'record'));
    $('upload-pane').hidden = mode !== 'upload';
    $('record-pane').hidden = mode !== 'record';
    if (mode === 'record') { checkForUnfinishedRecording(); listDevices(); }
  }
  $('mode-upload').addEventListener('click', () => (rec.recorder ? toast('Stop the recording first') : setMode('upload')));
  $('mode-record').addEventListener('click', () => setMode('record'));

  // ---------- recorder ----------
  // Chunks are written to IndexedDB every few seconds, so a closed tab, a crash or a flat
  // battery loses at most a few seconds; the page offers to recover them next time.
  const rec = {
    recorder: null, stream: null, ctx: null, raf: 0, timer: 0, wakeLock: null,
    chunks: [], mime: '', startedAt: 0, elapsed: 0, startDate: null, quietSince: 0, warnedQuiet: false,
  };
  const REC_STATUS = {
    idle: 'Press record and allow access to your microphone.',
    recording: 'Recording. Pause for a break, or stop when you\'re done.',
    paused: 'Paused. Press Resume to carry on with the same recording.',
  };

  function pickMime() {
    const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    return types.find((t) => window.MediaRecorder?.isTypeSupported?.(t)) || '';
  }
  const extForMime = (m) => (m.includes('mp4') ? 'm4a' : m.includes('ogg') ? 'ogg' : 'webm');
  const recElapsed = () => rec.elapsed + (rec.startedAt ? performance.now() - rec.startedAt : 0);
  const tickRec = () => { $('rec-time').textContent = formatTimestamp(recElapsed()); };
  function fileStamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} at ${p(d.getHours())}.${p(d.getMinutes())}`;
  }

  function setRecStatus(text, isError = false) {
    const el = $('rec-status');
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.classList.toggle('muted', !isError);
  }

  function updateRecUi(mode) {
    $('rec-start').hidden = mode !== 'idle';
    $('rec-pause').hidden = mode === 'idle';
    $('rec-stop').hidden = mode === 'idle';
    $('rec-pause').textContent = mode === 'paused' ? 'Resume' : 'Pause';
    $('rec-dot').className = `rec-dot ${mode}`;
    $('rec-device').disabled = mode !== 'idle';
    $('mode-upload').disabled = mode !== 'idle';
    if (mode === 'idle') { $('rec-time').textContent = '00:00:00'; $('rec-level').style.transform = 'scaleX(0)'; }
    setRecStatus(REC_STATUS[mode]);
  }

  async function startRecording() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      return setRecStatus('This browser can\'t record audio. Try the latest Chrome, Edge, Firefox or Safari.', true);
    }
    if (!window.isSecureContext) return setRecStatus('Recording only works on a secure (https) page.', true);
    const deviceId = $('rec-device').value;
    try {
      rec.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          channelCount: 1,
          echoCancellation: false, // nothing is played back while recording
          noiseSuppression: true,
          autoGainControl: true, // helps when the speaker is far from the microphone
        },
      });
    } catch (e) {
      const msg = e.name === 'NotAllowedError' || e.name === 'SecurityError'
        ? 'Microphone access was blocked. Allow it from the icon in your browser\'s address bar, then try again.'
        : e.name === 'NotFoundError' ? 'No microphone was found. Connect one and try again.'
        : `The microphone could not be started (${e.message || e.name}).`;
      return setRecStatus(msg, true);
    }
    await discardStoredChunks(); // a new recording replaces any earlier unfinished one
    $('rec-recover').hidden = true;

    const mime = pickMime();
    try {
      rec.recorder = new MediaRecorder(rec.stream, mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : undefined);
    } catch {
      rec.recorder = new MediaRecorder(rec.stream);
    }
    rec.mime = rec.recorder.mimeType || mime || 'audio/webm';
    Object.assign(rec, { chunks: [], elapsed: 0, startedAt: performance.now(), startDate: new Date(), warnedQuiet: false });
    rec.recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      rec.chunks.push(e.data);
      mediaTx('readwrite', (st) => st.add({ blob: e.data, mime: rec.mime, elapsed: recElapsed(), at: rec.startDate.getTime() }), 'chunks')
        .catch((err) => console.warn('Could not save part of the recording to this device:', err));
    };
    rec.recorder.onstop = finishRecording;
    rec.recorder.onerror = (e) => { setRecStatus(`Recording stopped unexpectedly (${e.error?.message || 'unknown error'}).`, true); stopRecording(); };
    rec.recorder.start(5000);
    rec.stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (rec.recorder) { toast('The microphone was disconnected'); stopRecording(); }
    });

    startMeter();
    listDevices();
    requestWakeLock();
    rec.timer = setInterval(tickRec, 250);
    tickRec();
    updateRecUi('recording');
  }

  function togglePause() {
    const r = rec.recorder;
    if (!r) return;
    if (r.state === 'recording') {
      r.pause();
      rec.elapsed = recElapsed();
      rec.startedAt = 0;
      r.requestData(); // save what we have now
      updateRecUi('paused');
    } else if (r.state === 'paused') {
      r.resume();
      rec.startedAt = performance.now();
      updateRecUi('recording');
    }
  }

  function stopRecording() {
    const r = rec.recorder;
    if (!r || r.state === 'inactive') return;
    rec.elapsed = recElapsed();
    rec.startedAt = 0;
    r.stop(); // fires a last dataavailable, then onstop -> finishRecording
  }

  function finishRecording() {
    const blob = new Blob(rec.chunks, { type: rec.mime.split(';')[0] });
    const { elapsed, startDate } = rec;
    cleanupRecorder();
    updateRecUi('idle');
    if (!blob.size) return setRecStatus('Nothing was recorded. Please try again.', true);
    useRecording(blob, elapsed, startDate);
  }

  function useRecording(blob, elapsedMs, startDate) {
    const type = (blob.type || 'audio/webm').split(';')[0];
    const file = new File([blob], `Recording ${fileStamp(startDate)}.${extForMime(type)}`, { type });
    selectFile(file, { recorded: true, durationSec: elapsedMs / 1000 });
  }

  function cleanupRecorder() {
    clearInterval(rec.timer);
    cancelAnimationFrame(rec.raf);
    rec.stream?.getTracks().forEach((t) => t.stop());
    rec.ctx?.close().catch(() => {});
    rec.wakeLock?.release().catch(() => {});
    Object.assign(rec, { recorder: null, stream: null, ctx: null, wakeLock: null, chunks: [] });
  }

  function startMeter() {
    try {
      rec.ctx = new (window.AudioContext || window.webkitAudioContext)();
      rec.ctx.resume().catch(() => {});
      const analyser = rec.ctx.createAnalyser();
      analyser.fftSize = 1024;
      rec.ctx.createMediaStreamSource(rec.stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      rec.quietSince = performance.now();
      const loop = () => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        const rms = Math.sqrt(sum / buf.length);
        $('rec-level').style.transform = `scaleX(${Math.min(1, Math.sqrt(rms) * 2.2)})`;
        if (rec.recorder?.state === 'recording') {
          if (rms > 0.004) {
            rec.quietSince = performance.now();
            if (rec.warnedQuiet) { rec.warnedQuiet = false; setRecStatus(REC_STATUS.recording); }
          } else if (!rec.warnedQuiet && performance.now() - rec.quietSince > 8000) {
            rec.warnedQuiet = true;
            setRecStatus('We can\'t hear anything. Check the microphone isn\'t muted, or choose another one below.', true);
          }
        }
        rec.raf = requestAnimationFrame(loop);
      };
      loop();
    } catch {
      // The level meter is a nice-to-have; recording works without it.
    }
  }

  async function requestWakeLock() {
    try { rec.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not supported or not allowed */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && rec.recorder && (!rec.wakeLock || rec.wakeLock.released)) requestWakeLock();
  });
  window.addEventListener('beforeunload', (e) => {
    if (rec.recorder) { e.preventDefault(); e.returnValue = ''; }
  });

  async function listDevices() {
    try {
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.label);
      const select = $('rec-device');
      const current = rec.stream?.getAudioTracks()[0]?.getSettings().deviceId || select.value;
      select.replaceChildren(...inputs.map((d) => new Option(d.label, d.deviceId, false, d.deviceId === current)));
      $('rec-device-field').hidden = inputs.length < 2;
    } catch {
      $('rec-device-field').hidden = true;
    }
  }

  async function readStoredChunks() {
    if (!window.indexedDB) return [];
    return (await mediaTx('readonly', (st) => st.getAll(), 'chunks')) || [];
  }
  async function discardStoredChunks() {
    if (!window.indexedDB) return;
    try { await mediaTx('readwrite', (st) => st.clear(), 'chunks'); } catch { /* ignore */ }
  }
  /** Shows the "recording found" banner if an earlier recording is saved on this device. */
  async function checkForUnfinishedRecording() {
    if (rec.recorder) return false;
    try {
      const chunks = await readStoredChunks();
      if (!chunks.length || rec.recorder) { $('rec-recover').hidden = true; return false; }
      const last = chunks[chunks.length - 1];
      const when = new Date(chunks[0].at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
      $('rec-recover-detail').textContent = `About ${formatDuration(last.elapsed / 1000)}, started ${when}.`;
      $('rec-recover').hidden = false;
      return true;
    } catch {
      return false;
    }
  }
  $('rec-recover-yes').addEventListener('click', async () => {
    const chunks = await readStoredChunks().catch(() => []);
    if (!chunks.length) { $('rec-recover').hidden = true; return; }
    const blob = new Blob(chunks.map((c) => c.blob), { type: (chunks[0].mime || 'audio/webm').split(';')[0] });
    useRecording(blob, chunks[chunks.length - 1].elapsed, new Date(chunks[0].at));
  });
  $('rec-recover-no').addEventListener('click', async () => {
    await discardStoredChunks();
    $('rec-recover').hidden = true;
  });

  $('rec-start').addEventListener('click', startRecording);
  $('rec-pause').addEventListener('click', togglePause);
  $('rec-stop').addEventListener('click', stopRecording);

  // ---------- upload + polling ----------
  $('start-btn').addEventListener('click', startUpload);

  function startUpload() {
    if (!state.file) return;
    const form = new FormData();
    form.append('speakers', $('speakers').value);
    form.append('verbatim', String($('verbatim').checked));
    form.append('keyterms', $('keyterms').value);
    form.append('file', state.file); // file last so text fields are parsed first

    closeCurrentJob();
    state.jobId = null;
    state.mediaFile = state.file;
    state.fileName = state.file.name;
    state.startedAt = Date.now();
    setProgress('Uploading your file…', '0%', 0);
    show('progress-view');
    startElapsedTimer();

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/transcribe');
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      const pct = Math.round((e.loaded / e.total) * 100);
      setProgress('Uploading your file…', `${pct}% of ${formatBytes(e.total)}`, pct);
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300 && data.jobId) {
        state.jobId = data.jobId;
        upsertHistory({ id: data.jobId, fileName: state.fileName, createdAt: Date.now(), status: 'working' });
        saveMedia(data.jobId, state.mediaFile);
        if (state.fileRecorded) discardStoredChunks();
        store(() => localStorage.setItem(STORAGE_KEY, JSON.stringify({ jobId: data.jobId, fileName: state.fileName, startedAt: state.startedAt })));
        setProgress('Preparing audio…', '', null);
        poll();
      } else {
        fail(data.error || `Upload failed (HTTP ${xhr.status}).`);
      }
    };
    xhr.onerror = () => fail('Upload failed. Check that the server is running and your connection is stable, then try again.');
    xhr.send(form);
  }

  const STAGES = {
    preparing: ['Preparing audio…', 'Making the file smaller so it uploads faster. A long recording can take a minute.'],
    uploading: ['Sending to the transcription service…', 'This depends on your internet speed.'],
    queued: ['Queued…', 'Waiting for a transcription slot.'],
    processing: ['Transcribing…', 'Recognising speech, speakers and timestamps.'],
  };

  async function poll() {
    clearTimeout(state.pollTimer);
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}`);
      const data = await res.json().catch(() => ({}));
      if (res.status === 404) {
        const cached = readCache(state.jobId);
        if (cached) return renderResult(cached);
        store(() => localStorage.removeItem(STORAGE_KEY));
        return fail(data.error || 'This transcription could not be found.', 'expired');
      }
      if (!res.ok) throw new Error(data.error || 'Status check failed');

      if (data.status === 'completed') return renderResult(data);
      if (data.status === 'error') {
        store(() => localStorage.removeItem(STORAGE_KEY));
        return fail(data.error || 'Transcription failed.');
      }
      const [title, detail] = STAGES[data.status] || ['Working…', ''];
      const up = data.uploadProgress;
      if (data.status === 'uploading' && up?.total) {
        const pct = Math.min(100, Math.round((up.sent / up.total) * 100));
        setProgress(title, `${pct}% of ${formatBytes(up.total)} sent. ${detail}`, pct);
      } else {
        setProgress(title, detail, null);
      }
    } catch {
      // network blip — keep polling
    }
    state.pollTimer = setTimeout(poll, 3000);
  }

  function setProgress(title, detail, pct) {
    $('progress-title').textContent = title;
    $('progress-detail').textContent = detail;
    const bar = $('progress-bar');
    if (pct == null) {
      bar.classList.add('indeterminate');
      bar.style.width = '';
    } else {
      bar.classList.remove('indeterminate');
      bar.style.width = pct + '%';
    }
  }

  let elapsedTimer;
  function startElapsedTimer() {
    clearInterval(elapsedTimer);
    const tick = () => { $('progress-elapsed').textContent = `Elapsed: ${formatTimestamp(Date.now() - state.startedAt)}`; };
    tick();
    elapsedTimer = setInterval(tick, 1000);
  }

  function fail(msg, historyStatus = 'failed') {
    clearInterval(elapsedTimer);
    clearTimeout(state.pollTimer);
    $('error-message').textContent = msg;
    state.failed = true;
    if (state.jobId) upsertHistory({ id: state.jobId, status: historyStatus, error: msg });
    if (state.atHome) updateResumeCard();
    else show('error-view');
  }

  // ---------- result ----------
  function renderResult(data) {
    clearInterval(elapsedTimer);
    const r = data.result;
    state.result = r;
    state.jobId = data.id || state.jobId;
    state.fileName = data.fileName || state.fileName;
    state.warnings = data.warnings || [];
    upsertHistory({
      id: state.jobId, fileName: state.fileName, status: 'done', createdAt: data.createdAt,
      durationSec: r.durationSec ?? null, wordCount: r.wordCount ?? null, speakers: r.speakers?.length ?? null,
    });
    state.speakerNames = store(() => JSON.parse(localStorage.getItem(`transcriber.names.${data.id}`))) || {};

    state.cleanAvailable = Boolean(data.cleanAvailable);
    state.clean = data.clean || null;
    state.view = 'full';

    $('result-name').textContent = state.fileName;

    const warn = $('result-warning');
    const warnings = [...(data.warnings || [])];
    if (!r.segments.length) warnings.push('No speech was detected in this recording.');
    warn.textContent = warnings.join(' ');
    warn.hidden = !warnings.length;

    renderPlayer();
    renderSpeakerInputs();
    if (state.atHome) {
      const wasWorking = state.cardMode === 'working';
      updateResumeCard();
      if (wasWorking) toast('Your transcript is ready');
    } else {
      show('result-view');
    }
    setView('full');
    saveCache();
    if (state.clean?.status === 'processing') pollClean();
    if (!state.mediaFile) restoreMedia(state.jobId);
  }

  // ---------- recording kept in this browser (IndexedDB), so playback survives a reload ----------
  function openMediaDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('transcriber', 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('media')) db.createObjectStore('media');
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function mediaTx(mode, fn, storeName = 'media') {
    const db = await openMediaDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const out = fn(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(out?.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  async function saveMedia(jobId, file) {
    if (!jobId || !file || !window.indexedDB) return;
    try {
      // Keep only the latest recording, to stay well within the browser's storage.
      await mediaTx('readwrite', (st) => { st.clear(); st.put({ file, name: file.name, type: file.type }, jobId); });
    } catch (e) {
      console.warn('Could not keep the recording in this browser:', e);
    }
  }
  async function restoreMedia(jobId) {
    if (!jobId || !window.indexedDB) return;
    try {
      const rec = await mediaTx('readonly', (st) => st.get(jobId));
      if (!rec?.file || jobId !== state.jobId || state.mediaFile) return;
      state.mediaFile = rec.file instanceof File ? rec.file : new File([rec.file], rec.name, { type: rec.type });
      renderPlayer();
      if (!$('transcript').hidden) renderTranscript();
    } catch (e) {
      console.warn('Could not load the saved recording:', e);
    }
  }
  function forgetMedia() {
    if (window.indexedDB) mediaTx('readwrite', (st) => st.clear()).catch(() => {});
  }

  // ---------- editing ----------
  const pendingEdits = new Map(); // "version:index" -> text
  let editTimer;
  function onEdit(seg, index, el) {
    seg.text = el.innerText.replace(/\n+$/, '');
    pendingEdits.set(`${state.view}:${index}`, seg.text);
    setSaveStatus('Saving…');
    clearTimeout(editTimer);
    editTimer = setTimeout(flushEdits, 700);
  }
  async function flushEdits() {
    clearTimeout(editTimer);
    saveCache();
    const jobId = state.jobId;
    const edits = [...pendingEdits].map(([key, text]) => {
      const [version, index] = key.split(':');
      return { version, index: Number(index), text };
    });
    pendingEdits.clear();
    if (!edits.length) return;
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/edits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ edits }),
      });
      // A missing job on the server is fine: the copy in this browser has the edits.
      if (!res.ok && res.status !== 404) throw new Error();
      setSaveStatus('All changes saved');
    } catch {
      setSaveStatus('Saved in this browser');
    }
  }
  function setSaveStatus(text) { $('save-status').textContent = text; }
  window.addEventListener('beforeunload', () => { if (pendingEdits.size) flushEdits(); });

  // Esc pauses and plays the recording, from anywhere (including while typing a correction).
  // Resuming goes back 2 seconds so you hear the words again.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.media || $('result-view').hidden) return;
    e.preventDefault();
    const m = state.media;
    if (m.paused) {
      m.currentTime = Math.max(0, m.currentTime - 2);
      m.play().catch(() => {});
    } else {
      m.pause();
    }
  });

  // ---------- browser copy of the finished transcript ----------
  function saveCache() {
    if (!state.result || !state.jobId) return;
    const clean = state.clean?.status === 'completed' ? state.clean : null;
    store(() => localStorage.setItem(CACHE_KEY, JSON.stringify({
      id: state.jobId,
      fileName: state.fileName,
      warnings: state.warnings,
      cleanAvailable: state.cleanAvailable,
      result: state.result,
      clean,
    })));
  }
  function readCache(jobId) {
    const c = store(() => JSON.parse(localStorage.getItem(CACHE_KEY)));
    return c && c.id === jobId && c.result ? c : null;
  }

  /** After showing the browser copy, quietly pick up anything newer from the server (e.g. a finished clean version). */
  async function syncWithServer() {
    const jobId = state.jobId;
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
      if (!res.ok || jobId !== state.jobId) return;
      const data = await res.json();
      if (data.status !== 'completed') return;
      state.cleanAvailable = Boolean(data.cleanAvailable);
      if (data.clean && state.clean?.status !== 'completed') state.clean = data.clean;
      setView(state.view);
      saveCache();
      if (state.clean?.status === 'processing') pollClean();
    } catch {
      // offline or server down: the browser copy is enough
    }
  }

  function renderMeta() {
    const r = state.result;
    const meta = [];
    if (r.durationSec) meta.push(formatDuration(r.durationSec));
    if (state.view === 'clean' && state.clean?.result) {
      const pct = r.wordCount ? Math.round((state.clean.result.wordCount / r.wordCount) * 100) : 0;
      meta.push(`${state.clean.result.wordCount.toLocaleString()} words (${pct}% of the full ${r.wordCount.toLocaleString()})`);
    } else {
      meta.push(`${r.wordCount.toLocaleString()} words`);
    }
    if (r.speakers.length) meta.push(`${r.speakers.length} speaker${r.speakers.length > 1 ? 's' : ''}`);
    $('result-meta').textContent = meta.join(' · ');
  }

  // ---------- full vs clean version ----------
  function setView(view) {
    state.view = view;
    $('tab-full').setAttribute('aria-selected', String(view === 'full'));
    $('tab-clean').setAttribute('aria-selected', String(view === 'clean'));
    const ready = view === 'full' || state.clean?.status === 'completed';
    $('clean-panel').hidden = ready;
    $('transcript').hidden = !ready;
    for (const id of ['copy-btn', 'txt-btn', 'docx-btn']) $(id).disabled = !ready;
    renderMeta();
    if (ready) renderTranscript();
    else renderCleanPanel();
  }

  function renderCleanPanel() {
    const c = state.clean;
    const working = c?.status === 'processing';
    $('clean-intro').hidden = working;
    $('clean-working').hidden = !working;
    const err = !state.cleanAvailable
      ? 'The clean version is not available on this server.'
      : c?.status === 'error' ? c.error : '';
    $('clean-error').textContent = err;
    $('clean-error').hidden = !err;
    $('clean-start').disabled = !state.cleanAvailable;
    $('clean-start').textContent = c?.status === 'error' ? 'Try again' : 'Create clean version';
    if (working) {
      const p = c.progress || {};
      $('clean-progress').textContent = p.total > 1
        ? `Part ${Math.min(p.done + 1, p.total)} of ${p.total} is being cleaned… A long recording can take a few minutes.`
        : 'This usually takes a minute or two.';
    }
  }

  $('tab-full').addEventListener('click', () => setView('full'));
  $('tab-clean').addEventListener('click', () => setView('clean'));

  $('clean-start').addEventListener('click', async () => {
    $('clean-start').disabled = true;
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}/clean`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not start the clean version.');
      state.clean = data.clean;
    } catch (e) {
      state.clean = { status: 'error', error: e.message };
    }
    if (state.view === 'clean') setView('clean');
    if (state.clean?.status === 'processing') pollClean();
  });

  async function pollClean() {
    clearTimeout(state.cleanTimer);
    const jobId = state.jobId;
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/clean`);
      const data = await res.json().catch(() => ({}));
      if (jobId !== state.jobId) return; // user started over
      if (res.status === 404) {
        state.clean = { status: 'error', error: data.error || 'This transcription has expired.' };
      } else if (res.ok) {
        state.clean = data.clean;
      }
    } catch {
      // network blip — keep polling
    }
    if (state.view === 'clean') setView('clean');
    if (state.clean?.status === 'processing') state.cleanTimer = setTimeout(pollClean, 3000);
    else if (state.clean?.status === 'completed') {
      saveCache();
      if (state.view !== 'clean') toast('Clean version is ready');
    }
  }

  function renderPlayer() {
    const wrap = $('player-wrap');
    wrap.replaceChildren();
    state.media = null;
    if (!state.mediaFile) {
      // After a reload the browser no longer has the file; let the user pick it again to play along.
      const row = document.createElement('div');
      row.className = 'reattach';
      const note = document.createElement('span');
      note.className = 'muted small';
      note.textContent = 'To play the recording here and click timestamps, add the file again. It stays on your device.';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn small-btn';
      btn.textContent = 'Add recording';
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = fileInput.accept;
      input.hidden = true;
      btn.addEventListener('click', () => input.click());
      input.addEventListener('change', () => {
        const f = input.files[0];
        if (!f) return;
        if (!ALLOWED.includes(ext(f.name))) return toast('That isn\'t a supported audio or video file');
        state.mediaFile = f;
        saveMedia(state.jobId, f);
        renderPlayer();
        if (!$('transcript').hidden) renderTranscript();
      });
      row.append(note, btn, input);
      wrap.append(row);
      wrap.hidden = false;
      return;
    }
    if (!state.mediaUrl) state.mediaUrl = URL.createObjectURL(state.mediaFile);
    const el = document.createElement(isVideoFile(state.mediaFile) ? 'video' : 'audio');
    el.controls = true;
    el.preload = 'metadata';
    el.src = state.mediaUrl;
    el.addEventListener('timeupdate', () => highlightAt(el.currentTime * 1000));
    el.addEventListener('loadedmetadata', () => {
      if (el.duration !== Infinity) return;
      // Browser-made recordings don't store their length; jumping far ahead makes the browser work it out.
      el.addEventListener('durationchange', () => { el.currentTime = 0; }, { once: true });
      el.currentTime = 1e101;
    });
    wrap.append(el);
    wrap.hidden = false;
    state.media = el;
  }

  function renderSpeakerInputs() {
    const box = $('speaker-inputs');
    box.replaceChildren();
    const speakers = state.result.speakers;
    $('speaker-names').hidden = speakers.length === 0;
    for (const sp of speakers) {
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = `Speaker ${sp}`;
      input.value = state.speakerNames[sp] || '';
      input.setAttribute('aria-label', `Name for Speaker ${sp}`);
      input.addEventListener('input', () => {
        state.speakerNames[sp] = input.value;
        store(() => localStorage.setItem(`transcriber.names.${state.jobId}`, JSON.stringify(state.speakerNames)));
        document.querySelectorAll(`[data-speaker="${sp}"]`).forEach((n) => { n.textContent = speakerLabel(sp); });
      });
      box.append(input);
    }
  }

  function renderTranscript() {
    const root = $('transcript');
    const frag = document.createDocumentFragment();
    let prevSpeaker;
    state.activeSeg = -1;
    currentSegments().forEach((seg, i) => {
      const row = document.createElement('div');
      row.className = 'seg';
      row.dataset.index = i;

      const ts = document.createElement('button');
      ts.type = 'button';
      ts.className = 'ts';
      ts.textContent = formatTimestamp(seg.start);
      if (state.media) {
        ts.title = 'Play from here';
        ts.addEventListener('click', () => {
          state.media.currentTime = seg.start / 1000;
          state.media.play().catch(() => {});
        });
      } else {
        ts.disabled = true;
      }
      row.append(ts);

      if (seg.speaker && seg.speaker !== prevSpeaker) {
        row.classList.add('has-speaker');
        const sp = document.createElement('div');
        sp.className = 'speaker';
        sp.dataset.speaker = seg.speaker;
        sp.textContent = speakerLabel(seg.speaker);
        row.append(sp);
      }
      prevSpeaker = seg.speaker;

      const p = document.createElement('p');
      p.className = 'text';
      p.textContent = seg.text;
      try { p.contentEditable = 'plaintext-only'; } catch { p.contentEditable = 'true'; }
      p.spellcheck = true;
      p.addEventListener('input', () => onEdit(seg, i, p));
      p.addEventListener('blur', () => { if (pendingEdits.size) flushEdits(); });
      p.addEventListener('paste', (e) => {
        if (p.contentEditable === 'plaintext-only') return;
        e.preventDefault();
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
      });
      row.append(p);
      frag.append(row);
    });
    root.replaceChildren(frag);
  }

  function highlightAt(ms) {
    const segs = currentSegments();
    if (!segs.length || $('transcript').hidden) return;
    // binary search for last segment starting at or before ms
    let lo = 0, hi = segs.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (segs[mid].start <= ms) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (idx === state.activeSeg) return;
    const root = $('transcript');
    root.querySelector('.seg.active')?.classList.remove('active');
    state.activeSeg = idx;
    if (idx >= 0) {
      const row = root.querySelector(`.seg[data-index="${idx}"]`);
      row?.classList.add('active');
      const typing = root.contains(document.activeElement);
      if (state.media && !state.media.paused && !typing) row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  // ---------- export ----------
  function buildTxt() {
    const lines = [];
    for (const seg of currentSegments()) {
      const label = speakerLabel(seg.speaker);
      lines.push(`[${formatTimestamp(seg.start)}] ${label ? label + ': ' : ''}${seg.text}`);
    }
    return lines.join('\n\n') + '\n';
  }

  function download(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  $('copy-btn').addEventListener('click', async () => {
    const text = buildTxt();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(state.view === 'clean' ? 'Clean version copied' : 'Transcript copied');
  });

  $('txt-btn').addEventListener('click', () => {
    download(new Blob([buildTxt()], { type: 'text/plain;charset=utf-8' }), `${baseName(state.fileName)} - ${versionSuffix()}.txt`);
  });

  $('docx-btn').addEventListener('click', async () => {
    const btn = $('docx-btn');
    btn.disabled = true;
    btn.textContent = 'Preparing…';
    try {
      const res = await fetch('/api/export/docx', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: baseName(state.fileName),
          subtitle: $('result-meta').textContent,
          segments: currentSegments(),
          speakerNames: state.speakerNames,
        }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Export failed');
      download(await res.blob(), `${baseName(state.fileName)} - ${versionSuffix()}.docx`);
    } catch (e) {
      toast(e.message || 'Could not create the DOCX file');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Download Word';
    }
  });

  // ---------- home page <-> current transcript ----------
  function goHome() {
    if (document.body.dataset.view === 'upload-view') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    state.media?.pause();
    if (pendingEdits.size) flushEdits();
    state.atHome = true;
    store(() => localStorage.setItem(HOME_KEY, '1'));
    clearFile();
    updateResumeCard();
    show('upload-view');
  }

  function openCurrent() {
    state.atHome = false;
    store(() => localStorage.removeItem(HOME_KEY));
    $('resume-card').hidden = true;
    state.cardMode = null;
    if (state.result) show('result-view');
    else if (state.failed) show('error-view');
    else show('progress-view');
  }

  /** On the home page, a card linking back to the transcript that's open (or still being made). */
  function updateResumeCard() {
    const card = $('resume-card');
    if (!state.atHome || !state.jobId) { card.hidden = true; state.cardMode = null; return; }
    state.cardMode = state.result ? 'done' : state.failed ? 'failed' : 'working';
    const [title, button] = {
      done: ['Your last transcript', 'Open transcript'],
      failed: ['Transcription failed', 'See details'],
      working: ['Transcription in progress', 'View progress'],
    }[state.cardMode];
    $('resume-title').textContent = title;
    $('resume-detail').textContent = state.fileName || '';
    $('resume-btn').textContent = button;
    card.dataset.mode = state.cardMode;
    card.hidden = false;
  }

  /** Stops everything tied to the open transcript before another one starts. Saved copies are replaced later. */
  function closeCurrentJob() {
    if (pendingEdits.size) flushEdits();
    clearTimeout(state.pollTimer);
    clearTimeout(state.cleanTimer);
    clearInterval(elapsedTimer);
    state.media?.pause();
    if (state.mediaUrl) URL.revokeObjectURL(state.mediaUrl);
    Object.assign(state, {
      result: null, clean: null, media: null, mediaUrl: null, mediaFile: null, speakerNames: {},
      activeSeg: -1, view: 'full', failed: false, atHome: false, cardMode: null,
    });
    store(() => localStorage.removeItem(HOME_KEY));
    $('resume-card').hidden = true;
    $('transcript').replaceChildren();
    $('player-wrap').replaceChildren();
  }

  $('brand-link').addEventListener('click', (e) => { e.preventDefault(); goHome(); });
  $('resume-btn').addEventListener('click', openCurrent);

  // ---------- history ----------
  // Kept per browser: without accounts, the server never lists everyone's transcripts.
  function readHistory() {
    const list = store(() => JSON.parse(localStorage.getItem(HISTORY_KEY)));
    return Array.isArray(list) ? list.filter((e) => e && typeof e.id === 'string') : [];
  }
  function writeHistory(list) {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    store(() => localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 300))));
  }
  function upsertHistory(entry) {
    if (!entry.id) return;
    const list = readHistory();
    const i = list.findIndex((e) => e.id === entry.id);
    const clean = Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined));
    if (i >= 0) list[i] = { ...list[i], ...clean, createdAt: list[i].createdAt || clean.createdAt || Date.now() };
    else list.push({ createdAt: Date.now(), ...clean });
    writeHistory(list);
  }
  function removeHistory(id) {
    writeHistory(readHistory().filter((e) => e.id !== id));
  }

  let historyServer = null; // { retentionDays, byId } from the last summary request
  async function openHistory() {
    state.media?.pause();
    if (pendingEdits.size) flushEdits();
    if (state.jobId) { state.atHome = true; store(() => localStorage.setItem(HOME_KEY, '1')); }
    $('history-search').value = '';
    show('history-view');
    renderHistory();
    const ids = readHistory().map((e) => e.id);
    if (!ids.length) return;
    try {
      const res = await fetch('/api/jobs/summary', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!res.ok) throw new Error();
      const data = await res.json();
      historyServer = { retentionDays: data.retentionDays, byId: new Map(data.jobs.map((j) => [j.id, j])) };
      // Bring the local list up to date with the server.
      const list = readHistory().map((e) => {
        const j = historyServer.byId.get(e.id);
        if (!j) return { ...e, status: readCache(e.id) ? 'local' : 'expired' };
        const status = j.status === 'completed' ? 'done' : j.status === 'error' ? 'failed' : 'working';
        return { ...e, status, fileName: j.fileName, createdAt: j.createdAt, expiresAt: j.expiresAt,
          durationSec: j.durationSec ?? e.durationSec, wordCount: j.wordCount ?? e.wordCount, speakers: j.speakers ?? e.speakers };
      });
      writeHistory(list);
    } catch {
      historyServer = null; // offline: show what this browser knows
    }
    if (!$('history-view').hidden) renderHistory();
  }

  const STATUS_LABEL = {
    done: 'Ready', working: 'In progress', failed: 'Failed', expired: 'Expired', local: 'On this device',
  };
  function renderHistory() {
    const all = readHistory();
    const q = $('history-search').value.trim().toLowerCase();
    const list = q ? all.filter((e) => (e.fileName || '').toLowerCase().includes(q)) : all;
    $('history-empty').hidden = all.length > 0;
    $('history-tools').hidden = all.length < 4;
    const days = historyServer?.retentionDays;
    $('history-note').textContent = `${all.length} saved in this browser.${days ? ` Transcripts are kept for ${days} days, so download any you want to keep longer.` : ''}`;

    const ul = $('history-list');
    ul.replaceChildren(...list.map((e) => {
      const li = document.createElement('li');
      li.className = 'history-item';
      li.dataset.status = e.status || 'working';
      const openable = e.status !== 'expired';

      const main = document.createElement(openable ? 'button' : 'div');
      main.className = 'history-main';
      if (openable) { main.type = 'button'; main.addEventListener('click', () => openHistoryEntry(e)); }

      const icon = document.createElement('span');
      icon.className = 'history-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<svg viewBox="0 0 24 24"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6Zm0 0v6h6M8 13h8M8 17h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

      const text = document.createElement('span');
      text.className = 'history-text';
      const name = document.createElement('span');
      name.className = 'history-name';
      name.textContent = e.fileName || 'Untitled recording';
      const meta = document.createElement('span');
      meta.className = 'history-meta muted small';
      const d = new Date(e.createdAt || Date.now());
      const bits = [
        d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) + ', ' +
          d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
      ];
      if (e.durationSec) bits.push(formatDuration(e.durationSec));
      if (e.wordCount) bits.push(`${e.wordCount.toLocaleString()} words`);
      if (e.speakers) bits.push(`${e.speakers} speaker${e.speakers > 1 ? 's' : ''}`);
      meta.textContent = bits.join(' · ');
      text.append(name, meta);

      const badge = document.createElement('span');
      badge.className = 'history-badge';
      badge.textContent = STATUS_LABEL[e.status] || 'In progress';
      if (e.status === 'local') badge.title = 'No longer on the server, but a copy is saved in this browser.';
      if (e.status === 'expired') badge.title = 'Removed from the server after the storage period.';

      main.append(icon, text, badge);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn history-delete';
      del.setAttribute('aria-label', `Delete ${e.fileName || 'transcription'}`);
      del.title = e.status === 'expired' ? 'Remove from history' : 'Delete';
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      del.addEventListener('click', () => deleteHistoryEntry(e));

      li.append(main, del);
      return li;
    }));
    if (all.length && !list.length) {
      const li = document.createElement('li');
      li.className = 'history-none muted';
      li.textContent = 'No transcriptions match your search.';
      ul.append(li);
    }
  }

  function openHistoryEntry(e) {
    if (e.id === state.jobId && (state.result || !state.failed)) return openCurrent();
    closeCurrentJob();
    state.jobId = e.id;
    state.fileName = e.fileName || '';
    state.failed = false;
    state.startedAt = Date.now();
    store(() => localStorage.setItem(STORAGE_KEY, JSON.stringify({ jobId: e.id, fileName: state.fileName, startedAt: e.createdAt })));
    const cached = readCache(e.id);
    if (cached) {
      renderResult(cached);
      syncWithServer();
      return;
    }
    setProgress(e.status === 'working' ? 'Checking your transcription…' : 'Opening transcript…', '', null);
    show('progress-view');
    startElapsedTimer();
    poll();
  }

  async function deleteHistoryEntry(e) {
    const expired = e.status === 'expired';
    const question = expired
      ? `Remove "${e.fileName}" from your history?`
      : `Delete "${e.fileName}"? The transcript will be removed for good and can't be recovered.`;
    if (!confirm(question)) return;
    if (!expired) {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error();
      } catch {
        toast('Could not delete it. Check your connection and try again.');
        return;
      }
    }
    removeHistory(e.id);
    if (readCache(e.id)) store(() => localStorage.removeItem(CACHE_KEY));
    store(() => localStorage.removeItem(`transcriber.names.${e.id}`));
    if (e.id === state.jobId) {
      closeCurrentJob();
      state.jobId = null;
      store(() => localStorage.removeItem(STORAGE_KEY));
      forgetMedia();
    }
    renderHistory();
    toast(expired ? 'Removed from history' : 'Transcript deleted');
  }

  $('history-link').addEventListener('click', (e) => { e.preventDefault(); openHistory(); });
  $('history-search').addEventListener('input', renderHistory);
  const historyToHome = () => { goHome(); setTimeout(() => dropzone.focus({ preventScroll: true }), 300); };
  $('history-new').addEventListener('click', historyToHome);
  $('history-empty-btn').addEventListener('click', historyToHome);

  // Add transcripts made before history existed.
  (() => {
    const cached = store(() => JSON.parse(localStorage.getItem(CACHE_KEY)));
    if (cached?.id && !readHistory().some((e) => e.id === cached.id)) {
      upsertHistory({
        id: cached.id, fileName: cached.fileName, status: 'done', createdAt: cached.createdAt,
        durationSec: cached.result?.durationSec, wordCount: cached.result?.wordCount, speakers: cached.result?.speakers?.length,
      });
    }
  })();

  // ---------- reset ----------
  function reset() {
    clearTimeout(state.pollTimer);
    clearTimeout(state.cleanTimer);
    clearInterval(elapsedTimer);
    store(() => localStorage.removeItem(STORAGE_KEY));
    store(() => localStorage.removeItem(CACHE_KEY));
    forgetMedia();
    pendingEdits.clear();
    clearTimeout(editTimer);
    closeCurrentJob();
    state.jobId = null;
    clearFile();
    show('upload-view');
  }
  $('new-btn').addEventListener('click', reset);
  $('retry-btn').addEventListener('click', reset);

  // ---------- page chrome ----------
  const topbar = document.querySelector('.topbar');
  const onScroll = () => topbar.classList.toggle('scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  document.querySelectorAll('[data-focus-tool]').forEach((a) => a.addEventListener('click', () => {
    setTimeout(() => (state.file ? $('start-btn') : dropzone).focus({ preventScroll: true }), 400);
  }));
  $('year').textContent = new Date().getFullYear();

  // ---------- resume after refresh ----------
  const saved = store(() => JSON.parse(localStorage.getItem(STORAGE_KEY)));
  if (saved?.jobId) {
    state.jobId = saved.jobId;
    state.fileName = saved.fileName || '';
    state.startedAt = saved.startedAt || Date.now();
    state.atHome = store(() => localStorage.getItem(HOME_KEY)) === '1';
    const cached = readCache(saved.jobId);
    if (cached) {
      renderResult(cached);
      syncWithServer();
    } else {
      setProgress('Checking your transcription…', '', null);
      if (state.atHome) updateResumeCard();
      else show('progress-view');
      startElapsedTimer();
      poll();
    }
  } else {
    checkForUnfinishedRecording().then((found) => { if (found) setMode('record'); });
  }
  if (location.hash === '#history') openHistory();
})();
