/* global chrome, browser */
const api = typeof browser !== 'undefined' ? browser : chrome;
const $ = (id) => document.getElementById(id);

function isYouTubeVideoUrl(rawUrl = '') {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') return u.pathname.length > 1;
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      return (
        u.pathname === '/watch' ||
        u.pathname.startsWith('/shorts/') ||
        u.pathname.startsWith('/live/')
      );
    }
    return false;
  } catch {
    return false;
  }
}

function formatMeta(item) {
  const parts = [item.type.toUpperCase()];
  if (item.size > 0) {
    parts.push(`${(item.size / (1024 * 1024)).toFixed(1)} MB`);
  } else if (item.bandwidth > 0) {
    parts.push(`${Math.round(item.bandwidth / 1000)} kbps`);
  }
  if (item.frameId && item.frameId !== 0) {
    parts.push('iframe');
  }
  return parts.join(' · ');
}

async function init() {
  const settings = await api.storage.local.get({
    bridgePort: 45821,
    showFloatingButton: true,
    interceptDownloads: false,
  });

  $('opt-floating').checked = Boolean(settings.showFloatingButton);
  $('opt-intercept').checked = Boolean(settings.interceptDownloads);
  $('opt-port').value = settings.bridgePort || 45821;

  $('opt-floating').addEventListener('change', () => {
    api.storage.local.set({ showFloatingButton: $('opt-floating').checked });
  });
  $('opt-intercept').addEventListener('change', () => {
    api.storage.local.set({ interceptDownloads: $('opt-intercept').checked });
  });
  $('btn-save-port').addEventListener('click', async () => {
    const port = Math.max(1024, Math.min(65535, Number($('opt-port').value) || 45821));
    await api.storage.local.set({ bridgePort: port });
    await checkApp(port);
  });

  await checkApp(settings.bridgePort);

  const [activeTab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!activeTab) return;

  const resp = await api.runtime.sendMessage({ type: 'GET_FRAME_MEDIA', tabId: activeTab.id });
  const detectedItems = (resp && resp.items) || [];
  const items = isYouTubeVideoUrl(activeTab.url || '')
    ? [
        {
          url: activeTab.url,
          label: 'Mejor calidad (MP4)',
          qualityHeight: 0,
          type: 'ytdlp',
          pageTitle: (activeTab.title || 'youtube_video').replace(/\s*-\s*YouTube$/i, ''),
          size: 0,
          bandwidth: 0,
        },
        {
          url: activeTab.url,
          label: '1080p Full HD',
          qualityHeight: 1080,
          type: 'ytdlp',
          pageTitle: (activeTab.title || 'youtube_video').replace(/\s*-\s*YouTube$/i, ''),
          size: 0,
          bandwidth: 0,
        },
        {
          url: activeTab.url,
          label: '720p HD',
          qualityHeight: 720,
          type: 'ytdlp',
          pageTitle: (activeTab.title || 'youtube_video').replace(/\s*-\s*YouTube$/i, ''),
          size: 0,
          bandwidth: 0,
        },
        {
          url: activeTab.url,
          label: '480p SD',
          qualityHeight: 480,
          type: 'ytdlp',
          pageTitle: (activeTab.title || 'youtube_video').replace(/\s*-\s*YouTube$/i, ''),
          size: 0,
          bandwidth: 0,
        },
      ]
    : detectedItems;
  const container = $('media-list');

  if (items.length === 0) return;

  container.innerHTML = '';
  if (items.length > 1) {
    $('btn-download-all').hidden = false;
    $('btn-download-all').addEventListener('click', async () => {
      const payloadItems = items.map((it) => ({
        url: it.url,
        audioUrl: it.audioUrl,
        qualityHeight: it.qualityHeight,
        quality: it.label,
        type: it.type,
        title: it.pageTitle || activeTab.title || 'video',
        headers: it.headers,
        pageUrl: activeTab.url || '',
      }));
      const res = await api.runtime.sendMessage({ type: 'SEND_BATCH_TO_APP', items: payloadItems });
      if (res && res.ok) window.close();
    });
  }

  for (const it of items) {
    const card = document.createElement('div');
    card.className = 'media-card';

    const info = document.createElement('div');
    info.className = 'media-info';
    info.innerHTML = `
      <div class="media-label">${it.label}</div>
      <div class="media-sub" title="${it.url}">${formatMeta(it)} · ${it.url}</div>
    `;

    const btn = document.createElement('button');
    btn.className = 'btn-dl';
    btn.textContent = 'Descargar';
    btn.addEventListener('click', async () => {
      const title = (it.pageTitle || activeTab.title || 'video').replace(/[\\/:*?"<>|]/g, '_');
      const filename = `${title}_${it.label.replace(/\s+/g, '_')}.mp4`;
      const res = await api.runtime.sendMessage({
        type: 'SEND_TO_APP',
        payload: {
          url: it.url,
          audioUrl: it.audioUrl,
          qualityHeight: it.qualityHeight,
          quality: it.label,
          type: it.type,
          filename,
          title,
          headers: it.headers,
          pageUrl: activeTab.url || '',
        },
      });
      if (res && res.ok) {
        btn.textContent = 'Enviado ✓';
      } else if (it.type === 'direct') {
        api.runtime.sendMessage({ type: 'DIRECT_BROWSER_DOWNLOAD', url: it.url, filename });
        btn.textContent = 'Navegador ↓';
      } else {
        btn.textContent = 'Abre App';
      }
    });

    const btnCopy = document.createElement('button');
    btnCopy.className = 'btn-mini';
    btnCopy.title = 'Copiar enlace limpio';
    btnCopy.textContent = '📋 Copiar';
    btnCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(it.url);
        btnCopy.textContent = 'Copiado ✓';
        setTimeout(() => { btnCopy.textContent = '📋 Copiar'; }, 1500);
      } catch {
        btnCopy.textContent = 'Error';
      }
    });

    card.appendChild(info);
    card.appendChild(btnCopy);
    card.appendChild(btn);
    container.appendChild(card);
  }
}

async function checkApp(port) {
  const pill = $('app-status');
  const ping = await api.runtime.sendMessage({ type: 'PING_APP', port });
  if (ping && ping.ok) {
    pill.textContent = `Conectado :${port}`;
    pill.className = 'badge online';
  } else {
    pill.textContent = 'App desconectada';
    pill.className = 'badge offline';
  }
}

init();
