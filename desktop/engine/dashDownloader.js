const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { fetchText, fetchBuffer } = require('./httpClient');
const { parseDash } = require('./dashParser');
const { DirectDownloader, uniqueOutputPath } = require('./directDownloader');
const { remuxToMp4 } = require('./ffmpeg');

function isHttp404(err) {
  return Boolean(err && /\bHTTP 404\b/i.test(err.message || ''));
}

function isRetryableError(err) {
  const msg = String((err && err.message) || '');
  if (/Aborted/i.test(msg)) return false;
  if (/\bHTTP (401|403|404)\b/i.test(msg)) return false;
  return true; // retry 408, 429, 5xx, timeouts, ECONNRESET, socket hang up, etc.
}

function sleepAbortable(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Aborted'));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchSegmentWithRetry(url, headers, { signal, maxRetries = 5 } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await fetchBuffer(url, headers, { signal });
    } catch (err) {
      if (signal && signal.aborted) throw err;
      attempt += 1;
      if (!isRetryableError(err) || attempt >= maxRetries) {
        throw err;
      }
      const delayMs = Math.min(8000, 500 * Math.pow(2, attempt - 1));
      await sleepAbortable(delayMs, signal);
    }
  }
}

async function writeAtomicFile(filePath, buffer) {
  const tmp = `${filePath}.tmp`;
  await fsp.writeFile(tmp, buffer);
  await fsp.rename(tmp, filePath);
}

class DashDownloader extends EventEmitter {
  constructor(options) {
    super();
    this.id = options.id;
    this.url = options.url;
    this.audioUrl = options.audioUrl || null;
    this.qualityHeight = Number(options.qualityHeight || 0);
    this.headers = options.headers || {};
    this.outputPath = options.outputPath;
    this.tempDir = path.join(options.tempDir, `dash_${this.id}`);
    this.connections = Math.max(1, Math.min(16, Number(options.connections || 8)));
    this.maxRetries = Math.max(1, Number(options.maxRetries || 5));
    this.globalLimiter = options.globalLimiter || null;
    this.itemLimiter = options.itemLimiter || null;
    this.onBytes = options.onBytes || null;

    this.abortController = null;
    this.activeChild = null;
    this.paused = false;
    this.cancelled = false;
  }

  async _downloadSegmentedStream(stream, destFile, label, signal) {
    const segDir = path.join(this.tempDir, label);
    fs.mkdirSync(segDir, { recursive: true });

    const totalSegs = stream.segments.length;
    const segPaths = new Array(totalSegs);
    const skippedIndices = new Set();

    let downloadedBytes = 0;
    let completedCount = 0;
    let speedBytes = 0;
    let speedWindowStart = Date.now();
    let currentSpeed = 0;
    let lastEmit = 0;

    // 1. Download or reuse initialization segment
    const initFile = stream.initialization ? path.join(segDir, 'init.m4s') : null;
    if (initFile) {
      if (fs.existsSync(initFile) && fs.statSync(initFile).size > 0) {
        downloadedBytes += fs.statSync(initFile).size;
      } else {
        const { buffer } = await fetchSegmentWithRetry(stream.initialization, this.headers, {
          signal,
          maxRetries: this.maxRetries,
        });
        await writeAtomicFile(initFile, buffer);
        downloadedBytes += buffer.length;
        if (this.onBytes) this.onBytes(buffer.length);
      }
    }

    // 2. Check which segments are already cached on disk (real pause/resume!)
    let nextIdx = 0;
    const workerCount = Math.min(this.connections, Math.max(1, totalSegs));
    const laneProgress = Array.from({ length: workerCount }, (_, i) => ({
      id: i + 1,
      size: Math.max(1, Math.ceil(totalSegs / workerCount)),
      downloaded: 0,
      status: 'En espera',
    }));

    const preExisting = new Set();
    for (let i = 0; i < totalSegs; i++) {
      const segFile = path.join(segDir, `seg_${String(i).padStart(6, '0')}.m4s`);
      segPaths[i] = segFile;
      if (fs.existsSync(segFile)) {
        const st = fs.statSync(segFile);
        if (st.size > 0) {
          preExisting.add(i);
          downloadedBytes += st.size;
          completedCount += 1;
        }
      }
    }

    const emitProgress = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 150) return;
      lastEmit = now;

      const elapsed = (now - speedWindowStart) / 1000;
      if (elapsed >= 0.4) {
        currentSpeed = Math.round(speedBytes / elapsed);
        speedBytes = 0;
        speedWindowStart = now;
      }

      const avgSegBytes = completedCount > 0 ? downloadedBytes / completedCount : 0;
      const estimatedTotal = avgSegBytes > 0 ? Math.round(avgSegBytes * totalSegs) : 0;
      const remBytes = estimatedTotal > downloadedBytes ? estimatedTotal - downloadedBytes : 0;
      const eta = currentSpeed > 0 && remBytes > 0 ? Math.ceil(remBytes / currentSpeed) : 0;

      this.emit('progress', {
        downloaded: downloadedBytes,
        totalSize: Math.max(downloadedBytes, estimatedTotal),
        speed: currentSpeed,
        eta,
        resumeSupported: true,
        phase: `${label} ${completedCount}/${totalSegs}`,
        segments: laneProgress.map((l) => ({ ...l })),
      });
    };

    emitProgress(true);

    // Tolerate trailing phantom 404 on the last 1-3 segments (common MPD duration rounding bug)
    const tailToleranceStart = Math.max(1, totalSegs - 3);

    const runWorker = async (workerIdx) => {
      const lane = laneProgress[workerIdx];
      lane.status = 'Descargando...';

      while (!signal.aborted && !this.paused && !this.cancelled) {
        const idx = nextIdx++;
        if (idx >= totalSegs) break;
        if (preExisting.has(idx)) {
          lane.downloaded += 1;
          continue;
        }

        const seg = stream.segments[idx];
        const segFile = segPaths[idx];

        try {
          const { buffer } = await fetchSegmentWithRetry(seg.url, this.headers, {
            signal,
            maxRetries: this.maxRetries,
          });
          if (this.itemLimiter) await this.itemLimiter.consume(buffer.length, signal);
          if (this.globalLimiter) await this.globalLimiter.consume(buffer.length, signal);

          await writeAtomicFile(segFile, buffer);
          downloadedBytes += buffer.length;
          speedBytes += buffer.length;
          completedCount += 1;
          lane.downloaded += 1;
          if (this.onBytes) this.onBytes(buffer.length);
          emitProgress(false);
        } catch (err) {
          if (signal.aborted || this.paused || this.cancelled) return;
          // Skip missing trailing phantom segments (e.g. 556-a1-x3.m4s HTTP 404 from Math.ceil rounding)
          if (isHttp404(err) && totalSegs >= 5 && idx >= tailToleranceStart) {
            skippedIndices.add(idx);
            completedCount += 1;
            lane.downloaded += 1;
            emitProgress(true);
            continue;
          }
          throw err;
        }
      }

      lane.status = this.paused ? 'Pausado' : 'Completado';
    };

    await Promise.all(Array.from({ length: workerCount }, (_, i) => runWorker(i)));
    if (this.paused || this.cancelled || signal.aborted) return null;

    // 3. Stream-concatenate segments from disk into final track file (low RAM usage)
    const ws = fs.createWriteStream(destFile);
    const appendFile = (src) =>
      new Promise((resolve, reject) => {
        const rs = fs.createReadStream(src);
        rs.on('error', reject);
        ws.once('error', reject);
        rs.on('end', resolve);
        rs.pipe(ws, { end: false });
      });

    try {
      if (initFile && fs.existsSync(initFile)) {
        await appendFile(initFile);
      }
      for (let i = 0; i < totalSegs; i++) {
        if (skippedIndices.has(i)) continue;
        const segFile = segPaths[i];
        if (segFile && fs.existsSync(segFile)) {
          await appendFile(segFile);
        }
      }
      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(resolve);
      });
    } catch (err) {
      try { ws.destroy(); } catch {}
      throw err;
    }

    emitProgress(true);
    this._lastBytes = (this._lastBytes || 0) + downloadedBytes;
    return destFile;
  }

  async start() {
    this.paused = false;
    this.cancelled = false;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    fs.mkdirSync(this.tempDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.outputPath), { recursive: true });

    let videoStream = null;
    let audioStream = null;

    if (this.url.toLowerCase().includes('.mpd')) {
      const { text, finalUrl } = await fetchText(this.url, this.headers, { signal });
      const parsed = parseDash(text, finalUrl);
      if (parsed.qualities.length === 0) {
        throw new Error('DASH manifest contains no video streams');
      }
      videoStream =
        (this.qualityHeight
          ? parsed.qualities.find((q) => q.height === this.qualityHeight)
          : null) || parsed.qualities[0];
      audioStream = videoStream.audio || parsed.audioStreams[0] || null;
    } else {
      videoStream = { baseUrl: this.url, segments: [] };
      if (this.audioUrl) {
        audioStream = { baseUrl: this.audioUrl, segments: [] };
      }
    }

    const videoFile = path.join(this.tempDir, 'video_track.mp4');
    const audioFile = audioStream ? path.join(this.tempDir, 'audio_track.m4a') : null;

    let finalVideoPath = videoFile;
    if (videoStream.baseUrl && (!videoStream.segments || videoStream.segments.length === 0)) {
      const dl = new DirectDownloader({
        id: `${this.id}_v`,
        url: videoStream.baseUrl,
        headers: this.headers,
        outputPath: videoFile,
        tempDir: this.tempDir,
        connections: this.connections,
        maxRetries: this.maxRetries,
        globalLimiter: this.globalLimiter,
        itemLimiter: this.itemLimiter,
        onBytes: this.onBytes,
      });
      this.activeChild = dl;
      dl.on('progress', (p) => this.emit('progress', { ...p, phase: 'Descargando vídeo DASH' }));
      const res = await dl.start();
      if (res.status !== 'completed') {
        return { status: res.status, outputPath: this.outputPath };
      }
      finalVideoPath = res.outputPath;
    } else {
      finalVideoPath = await this._downloadSegmentedStream(videoStream, videoFile, 'video', signal);
      if (!finalVideoPath) {
        return { status: this.cancelled ? 'cancelled' : 'paused', outputPath: this.outputPath };
      }
    }

    let finalAudioPath = null;
    if (audioStream) {
      if (audioStream.baseUrl && (!audioStream.segments || audioStream.segments.length === 0)) {
        const dlA = new DirectDownloader({
          id: `${this.id}_a`,
          url: audioStream.baseUrl,
          headers: this.headers,
          outputPath: audioFile,
          tempDir: this.tempDir,
          connections: Math.min(4, this.connections),
          maxRetries: this.maxRetries,
          globalLimiter: this.globalLimiter,
          itemLimiter: this.itemLimiter,
          onBytes: this.onBytes,
        });
        this.activeChild = dlA;
        dlA.on('progress', (p) => this.emit('progress', { ...p, phase: 'Descargando audio DASH' }));
        const resA = await dlA.start();
        if (resA.status !== 'completed') {
          return { status: resA.status, outputPath: this.outputPath };
        }
        finalAudioPath = resA.outputPath;
      } else {
        finalAudioPath = await this._downloadSegmentedStream(audioStream, audioFile, 'audio', signal);
        if (!finalAudioPath) {
          return { status: this.cancelled ? 'cancelled' : 'paused', outputPath: this.outputPath };
        }
      }
    }

    this.activeChild = null;
    let finalOut = this.outputPath;
    if (!finalOut.toLowerCase().endsWith('.mp4')) {
      finalOut = `${finalOut.replace(/\.[^.]+$/, '')}.mp4`;
    }
    finalOut = await uniqueOutputPath(finalOut);

    this.emit('progress', {
      downloaded: this._lastBytes || 0,
      totalSize: this._lastBytes || 0,
      speed: 0,
      eta: 0,
      resumeSupported: true,
      phase: 'Uniendo vídeo y audio (FFmpeg)...',
      segments: [],
    });

    await remuxToMp4({
      inputPath: finalVideoPath,
      audioPath: finalAudioPath,
      outputPath: finalOut,
      isTs: false,
      signal,
    });

    const st = fs.statSync(finalOut);
    await fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});

    return {
      status: 'completed',
      outputPath: finalOut,
      totalSize: st.size,
    };
  }

  pause() {
    this.paused = true;
    if (this.activeChild) this.activeChild.pause();
    if (this.abortController) this.abortController.abort();
  }

  cancel() {
    this.cancelled = true;
    if (this.activeChild) this.activeChild.cancel();
    if (this.abortController) this.abortController.abort();
    fsp.rm(this.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = DashDownloader;
