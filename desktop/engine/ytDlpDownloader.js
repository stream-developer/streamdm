const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { resolveFfmpegPath } = require('./ffmpeg');

function isYouTubeUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      return u.pathname.length > 1;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      return (
        u.pathname === '/watch' ||
        u.pathname.startsWith('/shorts/') ||
        u.pathname.startsWith('/live/') ||
        u.pathname.startsWith('/embed/')
      );
    }
    return false;
  } catch {
    return false;
  }
}

function getYtDlpBinaryName() {
  return process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
}

function resolveYtDlpPath(binDir) {
  const binName = getYtDlpBinaryName();
  const candidates = [];

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'bin', binName));
  }
  if (binDir) {
    candidates.push(path.join(binDir, binName));
  }
  if (process.platform === 'linux' || process.platform === 'darwin') {
    candidates.push('/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp');
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  try {
    execFileSync(binName, ['--version'], { stdio: 'ignore', windowsHide: true });
    return binName;
  } catch {
    return null;
  }
}

function downloadFileFollowRedirects(url, destPath, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    if (redirectsLeft <= 0) {
      reject(new Error('Demasiadas redirecciones al descargar yt-dlp'));
      return;
    }
    https
      .get(url, { headers: { 'User-Agent': 'StreamDM/1.0' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).href;
          downloadFileFollowRedirects(next, destPath, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} al descargar yt-dlp`));
          return;
        }
        const file = fs.createWriteStream(destPath);
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => resolve(destPath));
        });
        file.on('error', (err) => {
          fs.unlink(destPath, () => {});
          reject(err);
        });
      })
      .on('error', reject);
  });
}

async function ensureYtDlp(binDir, onStatus) {
  const existing = resolveYtDlpPath(binDir);
  if (existing) return existing;

  const targetDir = binDir || path.join(process.cwd(), 'bin');
  fs.mkdirSync(targetDir, { recursive: true });
  const binName = getYtDlpBinaryName();
  const destPath = path.join(targetDir, binName);
  const downloadUrl =
    process.platform === 'win32'
      ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
      : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

  if (onStatus) onStatus('Descargando motor yt-dlp...');
  await downloadFileFollowRedirects(downloadUrl, destPath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(destPath, 0o755);
    } catch {
      // ignore chmod errors
    }
  }
  return destPath;
}

class YtDlpDownloader extends EventEmitter {
  constructor(opts) {
    super();
    this.id = opts.id;
    this.url = opts.url;
    this.qualityHeight = Number(opts.qualityHeight) || 0;
    this.outputPath = opts.outputPath;
    this.tempDir = opts.tempDir;
    this.binDir = opts.binDir || path.join(path.dirname(opts.tempDir), 'bin');
    this.onBytes = opts.onBytes || (() => {});
    this._child = null;
    this._paused = false;
    this._cancelled = false;
    this._lastDownloaded = 0;
  }

  _emitProgress(partial) {
    this.emit('progress', {
      downloaded: partial.downloaded ?? this._lastDownloaded,
      totalSize: partial.totalSize ?? 0,
      speed: partial.speed ?? 0,
      eta: partial.eta ?? 0,
      resumeSupported: true,
      phase: partial.phase || '',
      segments: [],
    });
  }

  pause() {
    this._paused = true;
    if (this._child) {
      try {
        this._child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  cancel() {
    this._cancelled = true;
    if (this._child) {
      try {
        this._child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  async start() {
    this._paused = false;
    this._cancelled = false;

    const ytDlpBin = await ensureYtDlp(this.binDir, (phase) => {
      this._emitProgress({ phase });
    });

    if (this._paused) return { status: 'paused' };
    if (this._cancelled) return { status: 'cancelled' };

    const outDir = path.dirname(this.outputPath);
    fs.mkdirSync(outDir, { recursive: true });
    let finalPath = this.outputPath;
    if (!finalPath.toLowerCase().endsWith('.mp4')) {
      finalPath += '.mp4';
    }

    const formatSelector =
      this.qualityHeight > 0
        ? `bestvideo[height<=${this.qualityHeight}][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=${this.qualityHeight}]+bestaudio/best[height<=${this.qualityHeight}]/best`
        : 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best';

    const args = [
      '--no-playlist',
      '--newline',
      '--continue',
      '--progress-template',
      'SDM_PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress._percent_str)s',
      '-f',
      formatSelector,
      '--merge-output-format',
      'mp4',
      '-o',
      finalPath,
      this.url,
    ];

    const ffmpegPath = resolveFfmpegPath();
    if (ffmpegPath && fs.existsSync(ffmpegPath)) {
      args.unshift('--ffmpeg-location', path.dirname(ffmpegPath));
    }

    this._emitProgress({ phase: 'Analizando vídeo de YouTube...' });

    return new Promise((resolve, reject) => {
      const child = spawn(ytDlpBin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._child = child;

      let stderr = '';
      let buffer = '';

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (trimmed.startsWith('SDM_PROG|')) {
          const parts = trimmed.split('|');
          const downloaded = Number(parts[1]) || 0;
          const total = Number(parts[2]) || Number(parts[3]) || 0;
          const speed = Number(parts[4]) || 0;
          const eta = Number(parts[5]) || 0;
          const pct = (parts[6] || '').trim();
          if (downloaded > this._lastDownloaded) {
            this.onBytes(downloaded - this._lastDownloaded);
            this._lastDownloaded = downloaded;
          }
          this._emitProgress({
            downloaded,
            totalSize: total,
            speed,
            eta,
            phase: pct ? `Descargando ${pct}` : 'Descargando...',
          });
        } else if (/^\[Merger\]/i.test(trimmed)) {
          this._emitProgress({ phase: 'Uniendo vídeo y audio...' });
        }
      };

      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const l of lines) handleLine(l);
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 8192) stderr = stderr.slice(-8192);
      });

      child.on('error', (err) => {
        this._child = null;
        reject(new Error(`Error ejecutando yt-dlp: ${err.message}`));
      });

      child.on('close', (code) => {
        this._child = null;
        if (buffer) handleLine(buffer);
        if (this._paused) {
          resolve({ status: 'paused' });
          return;
        }
        if (this._cancelled) {
          resolve({ status: 'cancelled' });
          return;
        }
        if (code === 0) {
          let totalSize = this._lastDownloaded;
          try {
            if (fs.existsSync(finalPath)) {
              totalSize = fs.statSync(finalPath).size;
            }
          } catch {
            // ignore stat error
          }
          resolve({ status: 'completed', outputPath: finalPath, totalSize });
        } else {
          reject(new Error(`yt-dlp falló (código ${code}): ${stderr.trim().slice(-400)}`));
        }
      });
    });
  }
}

module.exports = {
  YtDlpDownloader,
  isYouTubeUrl,
  resolveYtDlpPath,
  ensureYtDlp,
};
