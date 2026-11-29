(function () {
  'use strict';

  var parts = location.pathname.split('/');
  var base = '/s/' + parts[2] + '/' + parts[3] + '/';
  var cid = sessionStorage.getItem('fh-cid') || randomId();
  sessionStorage.setItem('fh-cid', cid);

  var $ = function (id) { return document.getElementById(id); };
  var meta = null;        // what the page currently shows
  var latest = null;      // newest metadata from the computer
  var clockSkew = 0;      // computer clock minus phone clock
  var online = false;
  var expired = false;
  var es = null;
  var pollTimer = null;
  var transfer = null;    // { id, state, data }
  var startTimer = null;

  var ICONS = {
    wifiOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8.8a15 15 0 0 1 4.2-2.6M9.8 5.2A15 15 0 0 1 22 8.8M5 12.5a10 10 0 0 1 4-2.2M15.5 10.6A10 10 0 0 1 19 12.5M8.5 16a5 5 0 0 1 7 0"/><circle cx="12" cy="19.5" r="1"/><path d="M3 3l18 18"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 15l6-6"/><path d="M11 6l.5-.5a4.2 4.2 0 0 1 6 6L17 12M13 18l-.5.5a4.2 4.2 0 0 1-6-6L7 12"/><path d="M4 4l2 2M20 20l-2-2"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>',
    missing: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M12 11v4M12 18h.01"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.6-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5L20 16M20 20v-4h-4"/></svg>'
  };

  // ---- helpers ----------------------------------------------------------------------------------
  function randomId() {
    var b = new Uint8Array(12);
    crypto.getRandomValues(b); // randomUUID needs HTTPS; this works on plain http
    return Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
  }

  function bytes(n) {
    if (n < 1024) return n + ' B';
    var u = ['KB', 'MB', 'GB', 'TB'], i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return (n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
  }

  function ago(t) {
    var s = Math.max(0, (Date.now() + clockSkew - t) / 1000);
    if (s < 45) return 'just now';
    if (s < 90) return '1 min ago';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 5400) return '1 hour ago';
    if (s < 86400) return Math.round(s / 3600) + ' hours ago';
    var d = Math.round(s / 86400);
    return d === 1 ? 'yesterday' : d + ' days ago';
  }

  function duration(sec) {
    if (!isFinite(sec) || sec < 0) return '';
    if (sec < 60) return Math.max(1, Math.round(sec)) + ' s left';
    if (sec < 3600) return Math.round(sec / 60) + ' min left';
    return (sec / 3600).toFixed(1) + ' h left';
  }

  function ext(name) {
    var i = name.lastIndexOf('.');
    return i > 0 ? name.slice(i + 1).toUpperCase().slice(0, 4) : '';
  }

  function typeLabel(m) {
    var e = ext(m.name);
    if (m.mime === 'application/pdf') return 'PDF document';
    if (m.mime === 'application/vnd.android.package-archive') return 'Android app (APK)';
    if (e === 'EXE' || e === 'MSI' || e === 'MSIX') return 'Windows program (' + e + ')';
    if (m.preview === 'image') return (e || 'Image') + ' image';
    if (m.preview === 'video') return (e || 'Video') + ' video';
    if (m.preview === 'audio') return (e || 'Audio') + ' audio';
    if (m.preview === 'text') return e ? e + ' text' : 'Text';
    if (/zip|7z|rar|tar|gzip/.test(m.mime)) return (e || 'Archive') + ' archive';
    return e ? e + ' file' : 'File';
  }

  function fileIcon(m) {
    var e = ext(m.name) || 'FILE';
    return '<svg viewBox="0 0 96 116" aria-hidden="true">' +
      '<path d="M14 2h46l34 34v66a12 12 0 0 1-12 12H14A12 12 0 0 1 2 102V14A12 12 0 0 1 14 2z" fill="var(--card)" stroke="var(--line)" stroke-width="2.5"/>' +
      '<path d="M60 2v22a12 12 0 0 0 12 12h22" fill="none" stroke="var(--line)" stroke-width="2.5"/>' +
      '<rect x="14" y="66" width="68" height="28" rx="8" fill="currentColor"/>' +
      '<text x="48" y="86" text-anchor="middle" font-size="' + (e.length > 3 ? 15 : 17) + '" font-weight="700" fill="var(--on-accent)" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">' + e.replace(/[<&>]/g, '') + '</text></svg>';
  }

  function fetchTimeout(url, opts, ms) {
    var ctrl = new AbortController();
    var t = setTimeout(function () { ctrl.abort(); }, ms || 6000);
    opts = opts || {};
    opts.signal = ctrl.signal;
    opts.cache = 'no-store';
    return fetch(url, opts).finally(function () { clearTimeout(t); });
  }

  // ---- screens ----------------------------------------------------------------------------------
  function showState(icon, title, text, button) {
    $('file').hidden = true;
    $('bar').hidden = true;
    $('banner').hidden = true;
    $('state').hidden = false;
    $('state-icon').innerHTML = icon || '<span class="spinner" aria-hidden="true"></span>';
    $('state-title').textContent = title;
    $('state-text').textContent = text;
    $('state-btn').hidden = !button;
    if (button) $('state-btn').textContent = button;
    document.title = 'FileHop';
  }

  function showExpired() {
    expired = true;
    stopPolling();
    if (es) { es.close(); es = null; }
    closeViewer();
    showState(ICONS.link, 'This link has expired', 'Ask the person sharing the file for a new QR code.', null);
  }

  function showUnreachable() {
    if (meta) return render(); // keep the file on screen; the notice explains
    showState(ICONS.wifiOff, 'Can’t reach the computer',
      'Make sure this phone is on the same Wi-Fi as the computer, and that FileHop is still open.', 'Retry');
  }

  function render() {
    if (!meta || expired) return;
    var m = meta;
    $('state').hidden = true;
    $('file').hidden = false;
    $('bar').hidden = false;
    document.title = m.name + ' · FileHop';
    $('file-icon').innerHTML = fileIcon(m);
    $('file-name').textContent = m.name;
    $('file-size').textContent = bytes(m.size);
    $('file-type').textContent = typeLabel(m);
    $('file-version').textContent = 'Version ' + m.version;
    $('file-updated').textContent = 'updated ' + ago(m.updatedAt);
    $('banner').hidden = !(latest && latest.version > m.version);

    var status = latest ? latest.status : m.status;
    var usable = online && status === 'available';
    var n = $('notice');
    n.className = 'notice';
    $('notice-btn').hidden = true;
    if (!online) {
      notice(ICONS.wifiOff, 'Lost connection to the computer', 'Check that this phone is on the same Wi-Fi. Reconnecting…', 'Retry now', 'warn');
    } else if (status === 'paused') {
      notice(ICONS.pause, 'Sharing is paused', 'The person sharing this file paused it. This page will update when it’s back.');
    } else if (status === 'missing') {
      notice(ICONS.missing, 'File temporarily unavailable', 'It was moved, renamed or deleted on the computer. This page will update if it comes back.', null, 'warn');
    } else {
      n.hidden = true;
    }

    $('btn-download').disabled = !usable;
    $('btn-view').hidden = !m.preview;
    $('btn-view').disabled = !usable;
    renderTransfer();
  }

  function notice(icon, title, text, button, tone) {
    var n = $('notice');
    n.hidden = false;
    if (tone) n.classList.add(tone);
    $('notice-icon').innerHTML = icon;
    $('notice-title').textContent = title;
    $('notice-text').textContent = text;
    if (button) { $('notice-btn').hidden = false; $('notice-btn').textContent = button; }
  }

  // ---- metadata & live updates ------------------------------------------------------------------
  function onMeta(m) {
    if (typeof m.now === 'number') clockSkew = m.now - Date.now();
    latest = m;
    var first = !meta;
    // Status changes apply right away; a new version waits for a tap on the banner.
    if (first || m.version === meta.version) meta = m;
    if (!first && m.version > meta.version && transfer && transfer.state === 'active') {
      transfer.state = 'aborted';
    }
    render();
  }

  function applyUpdate() {
    if (!latest) return;
    meta = latest;
    if (transfer && transfer.state !== 'active') transfer = null;
    var b = $('file-version');
    b.classList.add('flash');
    setTimeout(function () { b.classList.remove('flash'); }, 900);
    render();
    if (!$('viewer').hidden) openViewer();
  }

  function setOnline(v) {
    if (online === v) return;
    online = v;
    if (meta) render();
  }

  function load() {
    if (!meta) showState(null, 'Connecting…', 'Reaching the computer that shared this file.', null);
    return fetchTimeout(base + 'meta').then(function (r) {
      if (r.status === 404) return showExpired();
      if (!r.ok) throw new Error('bad status');
      return r.json().then(function (m) {
        setOnline(true);
        onMeta(m);
        connect();
      });
    }).catch(function () {
      setOnline(false);
      showUnreachable();
      startPolling();
    });
  }

  function connect() {
    if (es || expired || typeof EventSource === 'undefined') {
      if (typeof EventSource === 'undefined') startPolling();
      return;
    }
    stopPolling();
    es = new EventSource(base + 'events?c=' + cid);
    es.addEventListener('meta', function (e) { setOnline(true); onMeta(JSON.parse(e.data)); });
    es.addEventListener('transfer', function (e) { onTransfer(JSON.parse(e.data)); });
    es.addEventListener('expired', showExpired);
    es.onerror = function () {
      // The stream dropped. Fall back to light polling; polling re-opens the stream when it can.
      if (es) es.close();
      es = null;
      startPolling();
    };
  }

  function startPolling() {
    if (pollTimer || expired) return;
    pollTimer = setInterval(poll, 4000);
    poll();
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function poll() {
    fetchTimeout(base + 'meta', null, 3500).then(function (r) {
      if (r.status === 404) return showExpired();
      if (!r.ok) throw new Error('bad status');
      return r.json().then(function (m) {
        setOnline(true);
        onMeta(m);
        connect();
      });
    }).catch(function () {
      setOnline(false);
      if (!meta) showUnreachable();
    });
  }

  // ---- downloads ----------------------------------------------------------------------------------
  function versionedFileUrl(selected) {
    return base + 'file?v=' + selected.version + '&h=' + encodeURIComponent(selected.sha256);
  }

  function download() {
    if (!meta) return;
    if (latest && latest.version > meta.version) applyUpdate();
    var id = randomId();
    transfer = { id: id, state: 'starting', data: null, version: meta.version };
    var a = document.createElement('a');
    a.href = versionedFileUrl(meta) + '&dl=1&c=' + cid + '&x=' + id;
    a.download = meta.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    clearTimeout(startTimer);
    startTimer = setTimeout(function () {
      if (transfer && transfer.id === id && transfer.state === 'starting') {
        transfer.state = 'unknown';
        renderTransfer();
      }
    }, 12000);
    renderTransfer();
  }

  function onTransfer(t) {
    if (!transfer || t.id !== transfer.id) {
      // A reconnecting page catching up: only adopt transfers this page started.
      if (transfer || t.status !== 'active') return;
      transfer = { id: t.id, version: t.version };
    }
    transfer.data = t;
    transfer.state = t.status;
    renderTransfer();
  }

  function renderTransfer() {
    var box = $('transfer');
    if (!transfer) { box.hidden = true; return; }
    var t = transfer.data;
    var pct = t && t.total ? Math.min(100, Math.floor((t.bytes / t.total) * 100)) : 0;
    var title, detail = '', button = null;
    box.hidden = false;
    box.className = 'transfer';
    $('transfer-fill').parentNode.className = 'track';

    switch (transfer.state) {
      case 'starting':
        title = 'Starting download…';
        detail = 'Your browser may ask where to save it.';
        $('transfer-fill').parentNode.className = 'track indeterminate';
        break;
      case 'unknown':
        title = 'Downloading in your browser';
        detail = 'Check your browser’s downloads. If nothing started, tap Download again.';
        $('transfer-fill').parentNode.className = 'track indeterminate';
        break;
      case 'active':
        title = 'Downloading…';
        detail = bytes(t.bytes) + ' of ' + bytes(t.total) +
          (t.speed > 0 ? ' · ' + bytes(t.speed) + '/s · ' + duration((t.total - t.bytes) / t.speed) : '');
        break;
      case 'done':
        title = 'Transfer sent';
        pct = 100;
        box.classList.add('done');
        detail = bytes(t.total) + ' sent by FileHop. Check your browser’s Downloads for the saved file.';
        break;
      case 'aborted':
        box.classList.add('failed');
        if (latest && latest.version > transfer.version) {
          title = 'The file changed during download';
          detail = 'This copy was stopped so you don’t get a mix of two versions.';
          button = 'Download the new version';
        } else if (latest && latest.status === 'available') {
          title = 'The file changed during download';
          detail = 'This copy was stopped so you don’t get a mix of two versions. The new version will be ready in a moment.';
        } else {
          title = 'Download stopped';
          detail = 'The computer stopped sharing this file for now.';
        }
        break;
      default: // interrupted
        box.classList.add('failed');
        title = 'Download interrupted';
        detail = 'The connection dropped' + (t ? ' at ' + pct + '%' : '') + '. Your browser may offer to resume it in its downloads, or you can start again here.';
        button = 'Download again';
    }
    $('transfer-title').textContent = title;
    $('transfer-pct').textContent = t && transfer.state !== 'starting' && transfer.state !== 'unknown' ? pct + '%' : '';
    $('transfer-fill').style.width = (transfer.state === 'starting' || transfer.state === 'unknown') ? '' : pct + '%';
    $('transfer-detail').textContent = detail;
    $('transfer-btn').hidden = !button;
    if (button) $('transfer-btn').textContent = button;
  }

  // ---- viewer -------------------------------------------------------------------------------------
  function openViewer() {
    if (!meta || !meta.preview) return;
    var url = versionedFileUrl(meta);
    if (meta.preview === 'pdf') { location.href = url; return; } // the browser's own PDF viewer
    var v = $('viewer'), body = $('viewer-body');
    body.innerHTML = '';
    body.className = 'viewer-body';
    v.className = 'viewer' + (meta.preview === 'image' || meta.preview === 'video' ? ' dark' : '');
    $('viewer-title').textContent = meta.name;
    v.hidden = false;
    document.body.style.overflow = 'hidden';
    $('viewer-close').focus();

    if (meta.preview === 'image') {
      var img = new Image();
      img.alt = meta.name;
      img.src = url;
      img.onerror = function () { viewerMessage('This image can’t be shown here. Download it instead.'); };
      body.appendChild(img);
    } else if (meta.preview === 'video' || meta.preview === 'audio') {
      var media = document.createElement(meta.preview);
      media.controls = true;
      media.setAttribute('playsinline', '');
      media.preload = 'metadata';
      media.src = url;
      media.onerror = function () { viewerMessage('This format can’t be played in your browser. Download it instead.'); };
      body.appendChild(media);
    } else {
      body.classList.add('text');
      var limit = 256 * 1024;
      viewerMessage('Loading…');
      fetchTimeout(url, { headers: { Range: 'bytes=0-' + (limit - 1) } }, 15000).then(function (r) {
        if (!r.ok) throw new Error();
        return r.arrayBuffer();
      }).then(function (buf) {
        body.innerHTML = '';
        var pre = document.createElement('pre');
        pre.textContent = new TextDecoder('utf-8').decode(buf);
        body.appendChild(pre);
        if (meta.size > limit) {
          var note = document.createElement('p');
          note.className = 'viewer-note';
          note.textContent = 'Showing the first 256 KB. Download the file to see all of it.';
          body.appendChild(note);
        }
      }).catch(function () { viewerMessage('Couldn’t load the text. Check the connection and try again.'); });
    }
  }

  function viewerMessage(text) {
    var body = $('viewer-body');
    body.innerHTML = '';
    var p = document.createElement('p');
    p.className = 'viewer-msg';
    p.textContent = text;
    body.appendChild(p);
  }

  function closeViewer() {
    var v = $('viewer');
    if (v.hidden) return;
    v.hidden = true;
    $('viewer-body').innerHTML = ''; // stops media playback
    document.body.style.overflow = '';
    $('btn-view').focus();
  }

  // ---- wiring -------------------------------------------------------------------------------------
  $('btn-download').addEventListener('click', download);
  $('btn-view').addEventListener('click', openViewer);
  $('viewer-close').addEventListener('click', closeViewer);
  $('banner-update').addEventListener('click', applyUpdate);
  $('state-btn').addEventListener('click', load);
  $('notice-btn').addEventListener('click', poll);
  $('transfer-btn').addEventListener('click', download);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeViewer(); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && !es && !expired && meta) poll();
  });
  setInterval(function () { if (meta) $('file-updated').textContent = 'updated ' + ago(meta.updatedAt); }, 30000);

  load();
})();
