/* Azure Storage Performance Analyzer - single-page application */
(function () {
  'use strict';
  const h = PL.h;
  const R = PLR;
  const ico = PLI.img;
  const TOKEN = (document.querySelector('meta[name="perflab-token"]') || {}).content || '';
  const view = document.getElementById('view');

  // =================================================================== API
  async function api(method, path, body) {
    const res = await fetch(path, {
      method: method, cache: 'no-store',
      headers: { 'X-PerfLab-Token': TOKEN, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { raw: text }; }
    if (!res.ok) {
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }
  async function apiText(method, path, body) {
    const res = await fetch(path, { method: method, cache: 'no-store', headers: { 'X-PerfLab-Token': TOKEN, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) { let m = text; try { m = JSON.parse(text).error; } catch (e) { } throw new Error(m || 'HTTP ' + res.status); }
    return text;
  }
  async function waitJob(jobId, onTick) {
    for (;;) {
      const j = await api('GET', '/api/jobs/' + jobId);
      if (onTick) onTick(j);
      if (j.status === 'done') return j.result;
      if (j.status === 'failed') throw new Error(j.error || 'Job failed');
      await sleep(400);
    }
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // =================================================================== state
  const S = {
    settings: {}, host: {}, engine: {}, targets: {}, azure: null, runs: [],
    sel: { files: new Map(), blobs: new Map() },
    fb: { path: '', data: null, bucket: 'all', recursive: false, search: '' },
    bb: { prefix: 'perflab/', blobs: [], loaded: false, bucket: 'all', search: '', truncated: false },
    dataTab: 'blobs', shell: 'cli-ps', probe: { azure: null, fs: null }, inspect: null,
    rf: null, live: null, rec: null, recAttempt: 1, page: '', timers: [],
    ready: {}, evAck: {}, collect: [], restoreY: 0
  };
  const RUN_DEFAULTS = {
    type: 'TC2', target: 'azure', concurrency: 4, iterations: 1, pauseSec: 0, align: true, warmup: true, verify: true,
    retries: 3, timeoutSec: 300, rangeThresholdMiB: 0, rangeMiB: 8, rangeParallel: 4, singleFile: '',
    objectKiB: 4, opsCount: 200, durationSec: 30, iopsConcurrency: 16, name: '', notes: '',
    scaleLevels: '1, 2, 4, 8, 16, 32', iopsLevels: '1, 4, 16, 32, 64',
    vus: [{ role: 'download', concurrency: 1 }, { role: 'download', concurrency: 1 }, { role: 'large', concurrency: 1 }]
  };
  // Read-only edition: every test reads blobs (or on-premises files) that already exist; nothing is written.
  const TYPES = [
    { id: 'TC2', tc: 'TC2', title: 'Bulk retrieval', text: 'Download a batch of documents that are already in the container (for example 10-20 files).' },
    { id: 'TC3', tc: 'TC3', title: 'Concurrent users', text: '2-3 users download at the same time, one of them a large document.' },
    { id: 'SINGLE', tc: 'SINGLE', title: 'Single file, repeated', text: 'One file read several times to show the spread of one operation.' },
    { id: 'THR', tc: 'THR', title: 'Throughput', text: 'Large files with high parallelism: sustained read throughput.' },
    { id: 'LAT', tc: 'LAT', title: 'Latency', text: 'One request at a time: property reads and small reads of the chosen files (p50/p95/p99).' },
    { id: 'IOPS', tc: 'IOPS', title: 'IOPS', text: 'Many parallel workers reading small ranges of the chosen files: read operations per second.' },
    { id: 'SCALE', tc: 'SCALE', adv: true, title: 'Parallelism sweep', text: 'The same files at 1, 2, 4, 8 ... parallel downloads: finds the setting that reads data fastest.' },
    { id: 'IOPSCALE', tc: 'IOPSCALE', adv: true, title: 'IOPS scaling', text: 'Small reads at 1 to 64 parallel workers: shows how far read operations per second scale.' }
  ];
  const SWEEPS = {
    SCALE: { key: 'scaleLevels', sweep: 'concurrency', lo: 1, hi: 256, int: true, unit: 'parallel transfers' },
    IOPSCALE: { key: 'iopsLevels', sweep: 'concurrency', lo: 1, hi: 512, int: true, unit: 'parallel workers' }
  };
  // "1, 2, 4 8;16" -> [1, 2, 4, 8, 16]: positive, clamped, unique, sorted, at most 12 (the engine applies the same rules).
  function parseLevels(text, sw) {
    const out = [];
    String(text || '').split(/[\s,;]+/).forEach(function (t) {
      let v = Number(t);
      if (!t || !(v > 0) || !isFinite(v)) return;
      v = Math.max(sw.lo, Math.min(sw.hi, sw.int ? Math.round(v) : v));
      if (out.indexOf(v) < 0) out.push(v);
    });
    return out.sort(function (a, b) { return a - b; }).slice(0, 12);
  }
  // Link speed, data volume and acceptance targets from Settings travel with every plan, so each report can rate and estimate.
  function planExtras() {
    const s = S.settings, n = function (v) { const x = Number(v); return x > 0 && isFinite(x) ? x : 0; };
    const planning = { linkMbps: n(s.linkMbps), migrateTB: n(s.migrateTB) };
    const targets = { downloadMiBps: n(s.targetDownloadMiBps), latencyP95Ms: n(s.targetLatencyP95Ms), iopsMin: n(s.targetIops) };
    const o = {};
    if (planning.linkMbps || planning.migrateTB) o.planning = planning;
    if (targets.downloadMiBps || targets.latencyP95Ms || targets.iopsMin) o.targets = targets;
    return o;
  }
  function targetsText() {
    const t = planExtras().targets;
    if (!t) return '';
    return [t.downloadMiBps ? 'download \u2265 ' + PL.mibps(t.downloadMiBps) : '',
      t.latencyP95Ms ? 'p95 \u2264 ' + PL.ms(t.latencyP95Ms) : '', t.iopsMin ? '\u2265 ' + PL.int(t.iopsMin) + ' ops/s' : ''].filter(Boolean).join(' \u00b7 ');
  }

  // =================================================================== UI helpers
  const ICONS = {
    folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l1.8 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18.5 19h-14A1.5 1.5 0 0 1 3 17.5z" fill="currentColor" opacity=".9"/>',
    up: '<path d="M12 19V6m0 0-5 5m5-5 5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/>',
    refresh: '<path d="M19 12a7 7 0 1 1-2.05-4.95M19 5v4h-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    upload: '<path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    trash: '<path d="M5 7h14M10 11v6m4-6v6M7 7l1 12h8l1-12M9.5 7V5h5v2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    ext: '<path d="M14 5h5v5m0-5-8 8M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    print: '<path d="M7 9V4h10v5M7 17H5.5A1.5 1.5 0 0 1 4 15.5v-5A1.5 1.5 0 0 1 5.5 9h13a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H17M7 14h10v6H7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    search: '<circle cx="11" cy="11" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-4.5-4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    cloud: '<path d="M7.5 18.5a4 4 0 0 1-.5-7.97A5.5 5.5 0 0 1 17.6 9.1 4.5 4.5 0 0 1 17 18.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    spark: '<path d="M12 3.5 13.9 9l5.6 1.9-5.6 1.9L12 18.3l-1.9-5.5L4.5 10.9 10.1 9z" fill="currentColor"/><path d="m18.6 15.2.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" fill="currentColor" opacity=".75"/>',
    // GitHub mark (GitHub, Inc.), used only to link to the developer's GitHub profile on the About page.
    github: '<path transform="translate(2 2) scale(1.25)" fill="currentColor" fill-rule="evenodd" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/>'
  };
  function icon(name) {
    const span = document.createElement('span');
    span.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' + (ICONS[name] || '') + '</svg>';
    return span.firstChild;
  }
  function btn(label, opts) {
    opts = opts || {};
    const b = h('button', { type: 'button', class: 'btn ' + (opts.cls || ''), title: opts.title || null, disabled: opts.disabled || null }, opts.icon ? icon(opts.icon) : null, label);
    if (opts.onclick) b.addEventListener('click', function (ev) { runBusy(b, opts.onclick, ev); });
    return b;
  }
  async function runBusy(b, fn, ev) {
    if (b.dataset.busy) return;
    b.dataset.busy = '1';
    const old = b.disabled;
    b.disabled = true;
    try { await fn(ev); }
    catch (e) { toast(e.message || String(e), 'bad'); }
    finally { delete b.dataset.busy; if (b.isConnected) b.disabled = old; }
  }
  function toast(msg, tone, ms) {
    const t = h('div', { class: 'toast ' + (tone || '') }, msg);
    document.getElementById('toasts').appendChild(t);
    setTimeout(function () { t.remove(); }, ms || (tone === 'bad' ? 9000 : 4500));
  }
  function tag(text, tone) { return h('span', { class: 'tag ' + (tone || '') }, text); }
  function itag(iconName, text, tone) { return h('span', { class: 'tag itag ' + (tone || '') }, ico(iconName, 13), text); }
  // Azure evidence of a run: attached (green), being collected (blue) or not attached (dashed).
  function evChip(r, kind) {
    const has = kind === 'metrics' ? r.hasMetrics : r.hasLogs;
    const x = collectItem(r.summary.runId);
    const busy = !has && x && !(kind === 'metrics' ? x.mDone : x.lDone);
    const el = itag(kind === 'metrics' ? 'metrics' : 'log-analytics', kind, has ? 'ok' : busy ? 'info' : 'miss');
    el.title = has ? (kind === 'metrics' ? 'Azure Monitor metrics attached' : 'Request logs (StorageBlobLogs) attached') : busy ? collectText(x) : 'Not attached yet: open the run to fetch it';
    return el;
  }
  function field(label, control, hint, cls) {
    return h('div', { class: 'field ' + (cls || '') }, label ? h('label', null, label) : null, control, hint ? h('div', { class: 'hint' }, hint) : null);
  }
  function inp(value, onchange, attrs) {
    const el = h('input', Object.assign({ type: 'text', value: value === undefined || value === null ? '' : value }, attrs || {}));
    el.addEventListener('input', function () { onchange(el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value); });
    return el;
  }
  function num(value, onchange, min, max, step) { return inp(value, onchange, { type: 'number', min: min, max: max, step: step || 1 }); }
  function sel(options, value, onchange) {
    const el = h('select', null, options.map(function (o) { return h('option', { value: o[0], selected: String(o[0]) === String(value) ? true : null }, o[1]); }));
    el.addEventListener('change', function () { onchange(el.value); });
    return el;
  }
  function chk(label, checked, onchange, hint) {
    const box = h('input', { type: 'checkbox', checked: checked ? true : null });
    box.addEventListener('change', function () { onchange(box.checked); });
    return h('label', { class: 'check' }, box, h('span', null, label, hint ? h('div', { class: 'hint small muted' }, hint) : null));
  }
  function codeBox(text, label) {
    const pre = h('pre', null, h('code', null, String(text).split('\n').map(function (l) { return h('span', { class: 'ln' }, l); })));
    const copy = h('button', { type: 'button', class: 'copy' }, 'Copy');
    copy.addEventListener('click', async function () {
      try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; }
      catch (e) {
        const r = document.createRange(); r.selectNodeContents(pre); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        copy.textContent = 'Press Ctrl+C';
      }
      setTimeout(function () { copy.textContent = 'Copy'; }, 1600);
    });
    return h('div', { class: 'codebox' }, h('div', { class: 'codebox-h' }, h('span', null, label || ''), copy), pre);
  }
  function modal(build, onClose) {
    const back = document.getElementById('modal');
    const box = back.querySelector('.modal');
    PL.clear(box);
    const close = function () {
      back.hidden = true; PL.clear(box); document.removeEventListener('keydown', esc);
      if (onClose) { const f = onClose; onClose = null; f(); }
    };
    const esc = function (e) { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    back.onclick = function (e) { if (e.target === back) close(); };
    build(box, close);
    back.hidden = false;
    return close;
  }
  function confirmBox(title, text, okLabel, tone) {
    return new Promise(function (resolve) {
      modal(function (box, close) {
        box.appendChild(h('h2', null, title));
        box.appendChild(h('p', { class: 'muted' }, text));
        box.appendChild(h('div', { class: 'foot' },
          h('button', { type: 'button', class: 'btn', onclick: function () { resolve(false); close(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn ' + (tone || 'primary'), onclick: function () { resolve(true); close(); } }, okLabel || 'OK')));
      }, function () { resolve(false); });
    });
  }
  function pageHead(eyebrow, title, text, actions, iconName) {
    const main = h('div', null, eyebrow ? h('div', { class: 'eyebrow' }, eyebrow) : null, h('h1', null, title), text ? h('p', null, text) : null);
    return h('div', { class: 'page-h' }, iconName ? h('div', { class: 'page-h-main' }, h('span', { class: 'page-ico' }, ico(iconName, 30)), main) : main, actions ? h('div', { class: 'actions' }, actions) : null);
  }
  function short(name) { const s = String(name || ''); const i = s.lastIndexOf('/'); return i >= 0 ? s.substring(i + 1) : s; }
  function settingsSave(patch) {
    Object.assign(S.settings, patch);
    clearTimeout(S._saveT);
    S._saveT = setTimeout(function () { api('POST', '/api/settings', S.settings).catch(function (e) { toast('Settings not saved: ' + e.message, 'bad'); }); }, 400);
  }
  function resourceId(account) {
    const s = S.settings;
    const acct = account || s.account || (S.targets.azure && S.targets.azure.accountName);
    if (!s.subscriptionId || !s.resourceGroup || !acct) return '';
    return '/subscriptions/' + s.subscriptionId.trim() + '/resourceGroups/' + s.resourceGroup.trim() + '/providers/Microsoft.Storage/storageAccounts/' + acct.trim();
  }
  function clearTimers() { S.timers.forEach(function (t) { clearInterval(t); }); S.timers = []; }

  // =================================================================== shell
  function appName() { return String(S.settings.appName || '').trim(); }
  function recorderTitle() { return appName() ? appName() + ' recorder' : 'Application recorder'; }
  function applyBranding() {
    const pill = document.getElementById('customer-pill');
    const txt = [S.settings.customer, S.settings.project].map(function (x) { return String(x || '').trim(); }).filter(Boolean).join(' \u00b7 ');
    PL.clear(pill);
    pill.appendChild(h('span', { class: 'pill-k' }, txt ? 'Engagement' : 'Set up'));
    pill.appendChild(h('span', { class: 'pill-v' }, txt || 'Customer and project'));
    pill.classList.toggle('ghost', !txt);
    const tt = targetsText();
    pill.title = (txt ? txt + (appName() ? ' \u00b7 application: ' + appName() : '') : 'No customer or project set yet') + (tt ? '\nAcceptance targets: ' + tt : '') + '\nClick to edit';
    document.getElementById('nav-recorder').textContent = recorderTitle();
    PL.timeZone = S.settings.timeZone || PL.browserTimeZone();
    renderNavStatus();
  }
  function renderNavStatus() {
    const box = document.getElementById('nav-status');
    PL.clear(box);
    const az = S.targets.azure, fs = S.targets.fs, a = S.azure;
    const row = function (tone, text, iconName) { return h('div', { class: 'row', title: text }, h('i', { class: 'dot ' + tone }), ico(iconName, 14), h('span', null, text)); };
    box.appendChild(row(az ? 'ok' : '', az ? az.accountName + '/' + az.container : 'Azure target not set', 'storage-account'));
    box.appendChild(row(fs ? 'ok' : '', fs ? 'On-prem: ' + fs.fsPath : 'On-prem target not set', 'file-share'));
    box.appendChild(row(a && a.cliSignedIn ? (a.tokenError ? 'warn' : 'ok') : (a ? 'warn' : ''), a ? (a.cliSignedIn ? (a.tokenError ? 'Azure: sign-in needed (' + a.user + ')' : 'Azure: ' + a.user) : (a.cliInstalled ? 'Azure CLI not signed in' : 'Azure CLI not installed')) : 'Checking Azure sign-in...', 'entra-users'));
    const busy = S.collect.filter(function (x) { return !(x.mDone && x.lDone); });
    if (busy.length) {
      const link = h('a', { class: 'row', href: '#/results/' + encodeURIComponent(busy[busy.length - 1].id), title: collectText(busy[busy.length - 1]) }, h('i', { class: 'dot info' }), ico('monitor', 14), h('span', null, 'Collecting Azure evidence for ' + busy.length + ' run' + (busy.length > 1 ? 's' : '')));
      box.appendChild(link);
    }
    box.appendChild(row('', (S.host.powershell || '') + ' \u00b7 ' + (S.engine.runtime || ''), 'computer'));
  }
  async function loadTargets() { S.targets = await api('GET', '/api/targets'); renderNavStatus(); }
  async function loadRuns() { S.runs = await api('GET', '/api/runs'); return S.runs; }
  async function refreshAzureStatus(force) {
    try { S.azure = await api('GET', '/api/azure/status' + (force ? '?refresh=1' : '')); }
    catch (e) { S.azure = { cliInstalled: false, error: e.message }; }
    renderNavStatus();
    return S.azure;
  }

  async function headerPoll() {
    try {
      const st = await api('GET', '/api/run/status?files=999999&samples=999999&log=999999');
      const rec = await api('GET', '/api/recorder/status?blobs=999999');
      const box = document.getElementById('hdr-status');
      PL.clear(box);
      if (st.active) {
        const tx = st.testCase === 'UPLOAD' || st.testCase === 'DOWNLOAD';
        const pct = st.bytesTotal > 0 ? Math.round(100 * Math.min(st.bytesTotal, Math.max(st.bytesDone, tx ? (st.testCase === 'UPLOAD' ? st.wireUp : st.wireDown) : 0)) / st.bytesTotal) : null;
        box.appendChild(h('a', { class: 'live', href: tx ? '#/transfer' : '#/run', style: { textDecoration: 'none' } }, (tx ? (st.testCase === 'UPLOAD' ? 'Uploading' : 'Downloading') : 'Test running: ' + st.testCase) + ' \u00b7 ' + st.phase + (pct !== null && st.phase === 'measure' ? ' ' + pct + '%' : '')));
      } else if (rec.active) {
        box.appendChild(h('a', { class: 'live', href: '#/recorder', style: { textDecoration: 'none' } }, 'Recording ' + (appName() || 'application') + ' session ' + (rec.testCase || '')));
      } else box.textContent = S.host.computerName ? 'Client: ' + S.host.computerName : '';
    } catch (e) { }
  }

  // Browser default first, then UTC and a few common zones; the saved choice is kept even if not listed.
  function tzOptions(current) {
    const zones = [['', 'This computer (' + PL.browserTimeZone() + ')'], ['UTC', 'UTC'], ['Europe/London', 'Europe/London'], ['Europe/Berlin', 'Europe/Berlin'], ['Asia/Dubai', 'Asia/Dubai'],
      ['Asia/Kolkata', 'Asia/Kolkata'], ['Asia/Singapore', 'Asia/Singapore'], ['Australia/Sydney', 'Australia/Sydney'], ['America/New_York', 'America/New_York'], ['America/Los_Angeles', 'America/Los_Angeles']];
    if (current && !zones.some(function (z) { return z[0] === current; })) zones.splice(1, 0, [current, current]);
    return zones;
  }

  const SETTINGS_TABS = [['engagement', 'Engagement'], ['planning', 'Planning & targets'], ['general', 'Display & sign-in']];
  function openSettings(tab) {
    modal(function (box, close) {
      const s = Object.assign({}, S.settings);
      let cur = SETTINGS_TABS.some(function (t) { return t[0] === tab; }) ? tab : 'engagement';
      const tabsEl = h('div', { class: 'tabs', role: 'tablist' });
      const pane = h('div', { class: 'settings-pane' });
      const numIn = function (key, min, max, step, ph, after) {
        return inp(s[key], function (v) { s[key] = v; if (after) after(); }, { type: 'number', min: min, max: max, step: step, placeholder: ph || '' });
      };
      const pv = h('div', { class: 'settings-preview' });
      const preview = function () {
        const link = Number(s.linkMbps) > 0 ? Number(s.linkMbps) : 0, tb = Number(s.migrateTB) > 0 ? Number(s.migrateTB) : 0;
        PL.clear(pv);
        pv.appendChild(h('b', null, 'Estimate preview  '));
        if (!link && !tb) { pv.appendChild(document.createTextNode('Example: with a 1,000 Mbit/s link and 25 TB to move, the report shows that 80% of the link would move the data in about 2.9 days, next to the time at the measured speed.')); return; }
        const parts = [];
        if (link) {
          const max = link * 1e6 / 8 / PL.MiB, at80 = max * 0.8;
          parts.push('A ' + PL.int(link) + ' Mbit/s link carries at most about ' + PL.mibps(max) + ' of data.');
          parts.push('At 80% of it, ' + (tb ? 'your ' + R.tbText(tb) : '1 TB') + ' would take about ' + R.longDur(R.secondsFor(tb || 1, at80)) + '.');
        } else parts.push('Reports will estimate how long moving ' + R.tbText(tb) + ' takes at the measured speed. Add the link speed to rate throughput without a target.');
        pv.appendChild(document.createTextNode(parts.join(' ')));
      };
      const draw = function () {
        PL.clear(tabsEl); PL.clear(pane);
        SETTINGS_TABS.forEach(function (t) { tabsEl.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': cur === t[0] ? 'true' : 'false', class: 'tab' + (cur === t[0] ? ' active' : ''), onclick: function () { cur = t[0]; draw(); } }, t[1])); });
        if (cur === 'engagement') {
          pane.appendChild(h('p', { class: 'muted small' }, 'Who the assessment is for. The names appear in the header, on the Overview and recorder pages, and on the cover of every report.'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Customer name', inp(s.customer, function (v) { s.customer = v; }, { placeholder: 'e.g. Contoso' }), 'Shown in the header and on reports'),
            field('Application name', inp(s.appName, function (v) { s.appName = v; }, { placeholder: 'e.g. the document management system' }), 'Names the recorder (step 5) and its reports; leave empty for a generic label'),
            field('Project title', inp(s.project, function (v) { s.project = v; }, { placeholder: 'e.g. Storage migration assessment' }), 'Shown in the header and on the Overview page'),
            field('Default operator', inp(s.operator, function (v) { s.operator = v; }), 'Who runs the tests'),
            field('Default client location', inp(s.clientLocation, function (v) { s.clientLocation = v; }, { placeholder: 'e.g. Data centre 1 - application server' }), 'Where this computer is', 'full')));
        } else if (cur === 'planning') {
          pane.appendChild(h('p', { class: 'muted small' }, 'Used to rate every result (Excellent, Good, Fair, Poor), to mark each acceptance target Pass or Fail, and to estimate how long moving your data takes. Leave a field empty to skip it. Applies to tests started after saving.'));
          pane.appendChild(h('h3', { class: 'settings-h' }, 'Network and data volume'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Network link to Azure (Mbit/s)', numIn('linkMbps', 1, 1000000, 1, 'e.g. 1000', preview), 'Bandwidth between this site and Azure, e.g. 1000 for a 1 Gbit/s ExpressRoute circuit'),
            field('Data to move (TB)', numIn('migrateTB', 0.001, 1000000, 0.1, 'e.g. 25', preview), 'Total volume the migration has to copy')));
          preview();
          pane.appendChild(pv);
          pane.appendChild(h('h3', { class: 'settings-h' }, 'Acceptance targets'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Download throughput, at least (MiB/s)', numIn('targetDownloadMiBps', 0.01, 1000000, 0.1, 'e.g. 50'), 'Azure to on-premises (reads for the on-premises baseline)'),
            field('Request latency p95, at most (ms)', numIn('targetLatencyP95Ms', 0.1, 600000, 1, 'e.g. 50'), 'Latency and IOPS tests: 19 of 20 small requests faster than this'),
            field('Operations per second, at least', numIn('targetIops', 1, 10000000, 1, 'e.g. 500'), 'IOPS tests')));
        } else {
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Display time zone', sel(tzOptions(s.timeZone), s.timeZone || '', function (v) { s.timeZone = v; }), 'Times on screen and in reports; Azure always works in UTC'),
            field('Microsoft Entra tenant ID (optional)', inp(s.tenantId, function (v) { s.tenantId = v; }), 'Used for az login and tokens when the account is in another tenant')));
          pane.appendChild(h('div', { class: 'settings-server' },
            h('div', null, h('b', null, 'Data folder'), h('div', { class: 'small muted mono' }, S.host.dataPath || 'data'), h('div', { class: 'small muted' }, 'Runs, reports and settings.json: the only files this tool writes (no secrets: account keys stay in memory).')),
            h('button', { type: 'button', class: 'btn danger', onclick: async function () {
              if (!(await confirmBox('Stop the server?', 'The PowerShell window will exit. Unsaved recorder sessions are lost.', 'Stop server', 'danger'))) return;
              await api('POST', '/api/shutdown');
              document.body.innerHTML = '<div style="padding:60px;font-family:Segoe UI,sans-serif;color:#33425c"><h2>Azure Storage Performance Analyzer stopped</h2><p>Start it again with Start-StoragePerformanceAnalyzer.cmd</p></div>';
            } }, 'Stop server')));
        }
      };
      box.appendChild(h('div', { class: 'settings-head' }, h('h2', null, 'Settings'), h('span', { class: 'small muted' }, 'Saved in settings.json')));
      box.appendChild(tabsEl);
      box.appendChild(pane);
      draw();
      box.appendChild(h('div', { class: 'foot' },
        h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'btn primary', onclick: async function () { Object.assign(S.settings, s); await api('POST', '/api/settings', S.settings); applyBranding(); close(); route(); toast('Settings saved', 'ok'); } }, 'Save')));
    });
  }

  // =================================================================== routing
  const PAGES = {};
  function route() {
    clearTimers();
    const m = (location.hash || '#/transfer').match(/^#\/([^/?]+)\/?([^?]*)/);
    const page = m ? m[1] : 'transfer';
    const arg = m ? decodeURIComponent(m[2] || '') : '';
    S.page = page;
    document.querySelectorAll('#nav a').forEach(function (a) { a.classList.toggle('active', a.dataset.route === page); });
    PL.clear(view);
    const fn = PAGES[page] || PAGES.transfer;
    Promise.resolve(fn(arg)).catch(function (e) { view.appendChild(h('div', { class: 'card' }, h('h2', null, 'Something went wrong'), h('p', { class: 'muted' }, e.message))); });
    view.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);

  // =================================================================== Transfer: download test
  // Blobs picked in the container are read into memory and discarded (nothing is saved), and every request is
  // measured. Each download is a normal run (test case DOWNLOAD); earlier UPLOAD runs still open from the history.
  const TX_DEFAULTS = { concurrency: 4, rangeThresholdMiB: 0, rangeMiB: 8, rangeParallel: 4, retries: 3, timeoutSec: 600, verify: true, warmup: true, align: false };
  const TX_CASES = { UPLOAD: true, DOWNLOAD: true };

  function leafOf(p) { const s = String(p || '').replace(/[\\/]+$/, ''); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i >= 0 ? s.substring(i + 1) : s; }
  function shortDate(iso) { const d = PL.parseDate(iso); return d ? PL.local(d.toISOString(), false) : ''; }

  function txState() {
    if (S.tx) return S.tx;
    const s = S.settings;
    S.tx = {
      remote: new Map(), remoteFolders: new Set(),
      opts: Object.assign({}, TX_DEFAULTS, s.txOpts || {}),
      az: { prefix: '', folders: [], blobs: [], loaded: false, truncated: false, search: '' },
      conn: { accountName: '', container: '', accountKey: '' }, editConn: false, guideTab: '', live: null
    };
    try {
      const v = JSON.parse(sessionStorage.getItem('perflab.tx') || 'null');
      if (v) {
        (v.remote || []).forEach(function (b) { S.tx.remote.set(b.name, b); });
        (v.remoteFolders || []).forEach(function (f) { S.tx.remoteFolders.add(f); });
        if (v.account && S.targets.azure && v.account !== S.targets.azure.accountName + '/' + S.targets.azure.container) { S.tx.remote.clear(); S.tx.remoteFolders.clear(); }
        else if (v.prefix) S.tx.az.prefix = v.prefix;
      }
    } catch (e) { }
    return S.tx;
  }
  function txPersist() {
    const T = S.tx, az = S.targets.azure;
    try {
      sessionStorage.setItem('perflab.tx', JSON.stringify({ remote: Array.from(T.remote.values()), remoteFolders: Array.from(T.remoteFolders),
        prefix: T.az.prefix, account: az ? az.accountName + '/' + az.container : '' }));
    } catch (e) { }
  }

  PAGES.transfer = async function (arg) {
    txState();
    const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
    if (st.active && TX_CASES[st.testCase]) { renderTxLive(st); return; }
    if (arg) return renderTxResult(arg);
    renderTransfer(st);
  };

  function renderTransfer(st) {
    const busy = !!(st && st.active);
    PL.clear(view);
    view.appendChild(pageHead('Download test', 'Read files from Azure', 'Pick blobs in the container and measure how fast they come to this computer (cloud to on-premises). The data is read into memory and discarded, never saved, so nothing changes on this computer or in Azure. Each download is saved with its own report, and Azure\'s own record of the same requests can be attached to it.', null, 'transfer'));
    if (busy) view.appendChild(R.note(h('span', null, 'A test is running (' + (st.testCase || '') + '). ', h('a', { href: '#/run' }, 'Open it'), ' or wait until it has finished before starting a download.'), 'warn'));
    view.appendChild(connCard());
    if (S.targets.azure && !S.tx.editConn) view.appendChild(evidenceCard(S.targets.azure.accountName, { compact: true, cls: 'mt' }));
    view.appendChild(h('div', { class: 'mt' }, remotePane(busy)));
    view.appendChild(optionsCard());
    const recent = h('div', { class: 'card mt' }, h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Recent transfers'), h('p', { class: 'sub' }, 'Open a transfer for its results, the Azure-side evidence and the full report.')), h('a', { class: 'btn sm', href: '#/results' }, 'All results')));
    view.appendChild(recent);
    recentTransfers(recent).catch(function (e) { recent.appendChild(R.note(e.message, 'warn')); });
    view.appendChild(azureSideIntro());
  }

  function connCard() {
    const T = S.tx, az = S.targets.azure;
    const card = h('div', { class: 'card' });
    if (az && !T.editConn) {
      const auth = { sharedkey: 'account key', sas: 'SAS token', bearer: 'Microsoft Entra ID' }[az.authMode] || az.authMode;
      card.appendChild(h('div', { class: 'tx-conn' },
        h('div', { class: 'tx-conn-id' }, h('span', { class: 'tx-ico cloud' }, ico('storage-account', 24, 'Azure Storage account')), h('div', null, h('b', null, az.accountName + ' / ' + az.container), h('div', { class: 'small muted' }, 'Connected with the ' + auth + ' \u00b7 ' + (az.endpoint || '')))),
        h('div', { class: 'actions' },
          btn('Test connection', { cls: 'sm', icon: 'refresh', onclick: async function () {
            const r = await api('POST', '/api/targets/test', { kind: 'azure' });
            const res = await waitJob(r.jobId);
            const http = PL.dist(res.httpMs || []);
            const good = res.httpStatus > 0 && res.httpStatus < 400;
            toast(good ? 'Reachable: HTTP ' + res.httpStatus + (http ? ', round trip ' + PL.ms(http.p50) + ' (median of ' + http.n + ')' : '') : 'No successful answer from ' + az.accountName + (res.httpStatus ? ' (HTTP ' + res.httpStatus + ')' : '') + (res.error ? ': ' + res.error : ''), good ? 'ok' : 'warn', 8000);
          } }),
          btn('Change', { cls: 'sm ghost', onclick: function () { T.editConn = true; T.conn.accountName = az.accountName; T.conn.container = az.container; route(); } }))));
      return card;
    }
    const c = T.conn;
    card.appendChild(h('h2', null, 'Connect to the storage account'));
    card.appendChild(h('p', { class: 'sub' }, 'The storage account name, the container and one of its access keys (Azure portal > Storage account > Security + networking > Access keys). The key stays in the memory of this PowerShell window and is never saved.'));
    card.appendChild(h('div', { class: 'form cols3' },
      field('Storage account', inp(c.accountName, function (v) { c.accountName = v.trim().toLowerCase(); }, { placeholder: 'mystorageaccount', autocomplete: 'off', spellcheck: 'false' })),
      field('Container', inp(c.container, function (v) { c.container = v.trim().toLowerCase(); }, { placeholder: 'documents', autocomplete: 'off', spellcheck: 'false' })),
      field('Access key', inp('', function (v) { c.accountKey = v.trim(); }, { type: 'password', autocomplete: 'off', placeholder: 'key1 or key2' }))));
    card.appendChild(h('div', { class: 'actions mt' },
      btn('Connect', { cls: 'primary', icon: 'check', onclick: async function () {
        if (!c.accountName || !c.container || !c.accountKey) throw new Error('Enter the storage account, the container and an access key.');
        S.targets = await api('POST', '/api/targets/azure', { accountName: c.accountName, container: c.container, authMode: 'sharedkey', accountKey: c.accountKey });
        c.accountKey = '';
        T.editConn = false;
        T.az = { prefix: '', folders: [], blobs: [], loaded: false, truncated: false, search: '' };
        T.remote.clear(); T.remoteFolders.clear();
        txPersist();
        settingsSave({ account: S.targets.azure.accountName, container: S.targets.azure.container });
        renderNavStatus();
        toast('Connected to ' + S.targets.azure.accountName + ' / ' + S.targets.azure.container, 'ok');
        route();
      } }),
      az ? btn('Cancel', { cls: 'ghost', onclick: function () { T.editConn = false; route(); } }) : null,
      h('a', { class: 'btn ghost', href: '#/targets' }, 'Use a SAS token or Microsoft Entra ID instead')));
    return card;
  }

  function remotePane(busy) {
    const T = S.tx, az = S.targets.azure, A = T.az;
    const card = h('div', { class: 'card tx-pane' });
    card.appendChild(h('div', { class: 'tx-pane-h' }, h('span', { class: 'tx-ico cloud' }, ico('container', 24, 'Blob container')), h('div', null, h('h2', null, az ? az.accountName + ' / ' + az.container : 'Azure Blob container'), h('p', { class: 'sub' }, 'Blobs to read. Open folders and tick blobs, or tick a folder to take everything in it.'))));
    if (!az) { card.appendChild(R.note('Connect to a storage account above to see its blobs.', 'info')); return card; }
    const top = h('div'), listBox = h('div'), selBox = h('div');
    card.appendChild(top); card.appendChild(listBox); card.appendChild(selBox);
    const blobRec = function (b, rel) { return { name: b.name, size: b.size, lastModified: b.lastModified, sha256: b.sha256 || null, rel: rel }; };
    const load = async function () {
      A.loading = true; A.err = null; renderList();
      try {
        const r = await api('POST', '/api/blobs/list', { prefix: A.prefix, delimiter: true, max: 5000 });
        const res = await waitJob(r.jobId);
        A.folders = res.prefixes || [];
        A.blobs = (res.blobs || []).filter(function (b) { return !/\/$/.test(b.name); });
        A.truncated = !!res.truncated; A.loaded = true;
      } catch (e) { A.err = e.message; A.loaded = false; }
      A.loading = false;
      renderList();
    };
    const open = function (prefix) { A.prefix = prefix; A.search = ''; A.loaded = false; txPersist(); renderTop(); load(); };
    const renderTop = function () {
      PL.clear(top);
      const segs = A.prefix.split('/').filter(Boolean);
      const crumbs = h('div', { class: 'crumbs' }, h('button', { type: 'button', title: 'Container root', onclick: function () { open(''); } }, az.container));
      segs.forEach(function (sg, i) { crumbs.appendChild(h('span', { class: 'sep' }, '/')); crumbs.appendChild(h('button', { type: 'button', onclick: function () { open(segs.slice(0, i + 1).join('/') + '/'); } }, sg)); });
      const search = inp(A.search, function (v) { A.search = v; clearTimeout(A._t); A._t = setTimeout(renderList, 200); }, { type: 'search', placeholder: 'Filter this folder' });
      top.appendChild(h('div', { class: 'tx-bar' }, crumbs, h('div', { class: 'tx-inline' }, h('div', { style: { width: '170px' } }, search), btn('', { cls: 'sm', icon: 'refresh', title: 'Refresh', onclick: load }))));
    };
    const toggleFolder = async function (prefix, on, cb) {
      if (!on) {
        T.remoteFolders.delete(prefix);
        Array.from(T.remote.keys()).forEach(function (k) { if (k.indexOf(prefix) === 0) T.remote.delete(k); });
        txPersist(); renderList(); renderSel();
        return;
      }
      cb.disabled = true;
      try {
        const parent = A.prefix;
        const r = await api('POST', '/api/blobs/list', { prefix: prefix, max: 50000 });
        const res = await waitJob(r.jobId);
        (res.blobs || []).filter(function (b) { return !/\/$/.test(b.name); }).forEach(function (b) { T.remote.set(b.name, blobRec(b, b.name.substring(parent.length))); });
        T.remoteFolders.add(prefix);
        if (res.truncated) toast('The folder holds more than 50,000 blobs; the first 50,000 were selected.', 'warn');
      } catch (e) { toast(e.message, 'bad'); }
      txPersist(); renderList(); renderSel();
    };
    const renderList = function () {
      PL.clear(listBox);
      if (A.loading && !A.loaded) { listBox.appendChild(h('div', { class: 'progress indet' }, h('div'))); return; }
      if (A.err) { listBox.appendChild(R.note('Could not list the container: ' + A.err, 'bad')); return; }
      if (!A.loaded) return;
      const q = (A.search || '').toLowerCase();
      const nm = function (full) { return full.substring(A.prefix.length); };
      const folders = A.folders.filter(function (f) { return !q || nm(f).toLowerCase().indexOf(q) >= 0; });
      const blobs = A.blobs.filter(function (b) { return !q || nm(b.name).toLowerCase().indexOf(q) >= 0; });
      const tb = h('tbody');
      if (A.prefix) {
        tb.appendChild(h('tr', null, h('td'), h('td', { colspan: 3 }, h('button', { type: 'button', class: 'tx-link', onclick: function () { const sg = A.prefix.split('/').filter(Boolean); sg.pop(); open(sg.length ? sg.join('/') + '/' : ''); } }, icon('up'), 'Up one level'))));
      }
      folders.forEach(function (f) {
        const cb = h('input', { type: 'checkbox', checked: T.remoteFolders.has(f) ? true : null, title: 'Download everything in this folder' });
        cb.addEventListener('change', function () { toggleFolder(f, cb.checked, cb); });
        tb.appendChild(h('tr', null, h('td', null, cb),
          h('td', { class: 'ell' }, h('button', { type: 'button', class: 'tx-link', title: 'Open ' + f, onclick: function () { open(f); } }, icon('folder'), nm(f).replace(/\/$/, ''))),
          h('td', { class: 'num small muted' }, 'folder'), h('td')));
      });
      blobs.slice(0, 2000).forEach(function (b) {
        const cb = h('input', { type: 'checkbox', checked: T.remote.has(b.name) ? true : null });
        cb.addEventListener('change', function () { if (cb.checked) T.remote.set(b.name, blobRec(b, leafOf(b.name))); else T.remote.delete(b.name); txPersist(); renderSel(); });
        tb.appendChild(h('tr', null, h('td', null, cb), h('td', { class: 'ell', title: b.name }, nm(b.name)), h('td', { class: 'num nowrap' }, PL.bytes(b.size)), h('td', { class: 'small muted nowrap' }, shortDate(b.lastModified))));
      });
      if (!folders.length && !blobs.length) tb.appendChild(h('tr', null, h('td', { colspan: 4, class: 'empty' }, q ? 'Nothing here matches the filter.' : 'This folder is empty.')));
      const all = h('input', { type: 'checkbox', title: 'Tick all blobs shown', checked: blobs.length && blobs.every(function (b) { return T.remote.has(b.name); }) ? true : null });
      all.addEventListener('change', function () { blobs.forEach(function (b) { if (all.checked) T.remote.set(b.name, blobRec(b, leafOf(b.name))); else T.remote.delete(b.name); }); txPersist(); renderList(); renderSel(); });
      listBox.appendChild(h('div', { class: 'tbl-wrap', style: { maxHeight: '300px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, all), h('th', null, 'Name'), h('th', { class: 'num' }, 'Size'), h('th', null, 'Modified'))), tb)));
      listBox.appendChild(h('p', { class: 'small muted' }, PL.int(folders.length) + ' folder(s) and ' + PL.int(blobs.length) + ' blob(s) here' + (A.truncated ? ' (listing stopped at 5,000 entries)' : '') + (blobs.length > 2000 ? ' \u00b7 first 2,000 shown' : '')));
    };
    const renderSel = function () {
      PL.clear(selBox);
      const list = Array.from(T.remote.values());
      const total = PL.sum(list, function (x) { return x.size || 0; });
      selBox.appendChild(h('div', { class: 'tx-sel' }, h('b', null, PL.int(list.length) + ' blob' + (list.length === 1 ? '' : 's') + ' ticked'), ' \u00b7 ' + PL.bytes(total),
        list.length ? h('button', { type: 'button', class: 'btn ghost sm', onclick: function () { T.remote.clear(); T.remoteFolders.clear(); txPersist(); renderList(); renderSel(); } }, 'Clear') : null));
      selBox.appendChild(h('div', { class: 'tx-go' },
        btn('Download ' + PL.int(list.length) + ' blob' + (list.length === 1 ? '' : 's') + ' and measure', { cls: 'success lg', icon: 'download', disabled: busy || !list.length, onclick: startTxDownload }),
        h('span', { class: 'small muted' }, az.accountName + ' / ' + az.container + ' \u2192 memory of this computer (nothing is saved)')));
    };
    renderTop();
    renderList();
    renderSel();
    if (!A.loaded && !A.loading) load();
    return card;
  }

  function optionsCard() {
    const o = S.tx.opts;
    const save = function () { settingsSave({ txOpts: o }); };
    const n = function (k, min, max, step) { return num(o[k], function (v) { o[k] = v === '' ? TX_DEFAULTS[k] : v; save(); }, min, max, step); };
    const c = function (label, k, hint) { return chk(label, o[k], function (v) { o[k] = v; save(); }, hint); };
    return h('details', { class: 'card adv mt' }, h('summary', null, 'Download settings'),
      h('div', { class: 'form cols3 mt' },
        field('Files in parallel', n('concurrency', 1, 64), 'How many files are read at the same time'),
        field('Retries per request', n('retries', 0, 10), 'Exponential back-off; 0 shows raw failures'),
        field('Request timeout (s)', n('timeoutSec', 5, 7200)),
        field('Ranged download above (MiB)', n('rangeThresholdMiB', 0, 100000), '0 = one Get Blob stream per file'),
        field('Range size (MiB)', n('rangeMiB', 1, 1024)),
        field('Ranges in parallel per file', n('rangeParallel', 1, 64))),
      h('div', { class: 'grid g3 mt' },
        c('Verify integrity', 'verify', 'Every download is hashed with SHA-256 and compared with the sha256 metadata of the blob, when it has one'),
        c('Warm up connections first', 'warmup', 'TCP and TLS set-up happen before the timed transfer, as in a running application'),
        c('Start on a whole UTC minute', 'align', 'Waits up to 60 s so the transfer sits in its own minutes of Azure Monitor data')));
  }

  async function recentTransfers(box) {
    const runs = await loadRuns().catch(function () { return []; });
    const tx = runs.filter(function (r) { return TX_CASES[r.summary.testCase]; }).slice(0, 12);
    if (!tx.length) { box.appendChild(h('p', { class: 'small muted' }, 'No transfers yet.')); return; }
    const tb = h('tbody');
    tx.forEach(function (r) {
      const x = r.summary, up = x.testCase === 'UPLOAD';
      const good = x.status === 'completed' && !x.filesFailed;
      tb.appendChild(h('tr', null,
        h('td', { class: 'nowrap small' }, PL.local(x.startUtc)),
        h('td', null, up ? tag('\u2191 upload', 'info') : tag('\u2193 download', 'ok')),
        h('td', { class: 'ell', title: x.name }, h('a', { href: '#/transfer/' + encodeURIComponent(x.runId) }, x.name)),
        h('td', { class: 'num' }, PL.int(x.filesOk || 0) + ' / ' + PL.int(x.files || 0)),
        h('td', { class: 'num nowrap' }, PL.bytes(x.bytes || 0)),
        h('td', { class: 'num nowrap' }, x.mibps ? PL.mibps(x.mibps) : '-'),
        h('td', null, good ? tag('completed', 'ok') : tag(x.status + (x.filesFailed ? ', ' + x.filesFailed + ' failed' : ''), x.status === 'completed' ? 'warn' : 'bad')),
        h('td', { class: 'nowrap' }, evChip(r, 'metrics'), ' ', evChip(r, 'logs'), r.hasClassicLogs ? [' ', itag('container', 'storage logs', 'ok')] : null)));
    });
    box.appendChild(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Started'), h('th', null, 'Direction'), h('th', null, 'Transfer'), h('th', { class: 'num' }, 'Files'), h('th', { class: 'num' }, 'Size'), h('th', { class: 'num' }, 'Throughput'), h('th', null, 'Result'), h('th', null, 'Azure evidence'))), tb)));
  }

  function txPlan(items) {
    const o = S.tx.opts, az = S.targets.azure;
    const total = PL.sum(items, function (x) { return x.size || 0; });
    return Object.assign({
      name: 'Download ' + items.length + ' file' + (items.length === 1 ? '' : 's') + ' (' + PL.bytes(total) + ') from ' + az.accountName + '/' + az.container,
      testCase: 'DOWNLOAD', description: 'Blobs chosen in the container read into the memory of this computer (cloud to on-premises); nothing was saved.',
      target: 'azure', mode: 'files', layout: 'flat', vus: [{ name: 'Download', concurrency: o.concurrency, items: items }],
      iterations: 1, pauseSec: 0, align: o.align, warmup: o.warmup,
      rangeThresholdMiB: o.rangeThresholdMiB, rangeMiB: o.rangeMiB, rangeParallel: o.rangeParallel, retries: o.retries, timeoutSec: o.timeoutSec,
      verify: o.verify, sink: 'memory', prefix: '',
      operator: S.settings.operator || '', clientLocation: S.settings.clientLocation || '', notes: '', customer: S.settings.customer || '',
      azureResourceId: resourceId(az.accountName), workspaceId: S.settings.workspaceCustomerId || ''
    }, planExtras());
  }

  async function txStart(plan) {
    const az = S.targets.azure;
    if (az && !(await evidenceGate(az.accountName))) return;
    plan.azureResourceId = resourceId(az.accountName);
    plan.workspaceId = S.settings.workspaceCustomerId || '';
    settingsSave({ txOpts: S.tx.opts });
    const r = await api('POST', '/api/run/start', plan);
    collectQueue(r.runId, az.accountName);
    S.tx.live = { runId: r.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [] };
    toast('Download started', 'ok');
    route();
  }

  async function startTxDownload() {
    const list = Array.from(S.tx.remote.values());
    if (!list.length) throw new Error('Tick the blobs (or folders) to download first.');
    await txStart(txPlan(list.map(function (b) { return { op: 'download', blob: b.name, size: b.size, name: leafOf(b.name) }; })));
  }

  // The path drawn as a banner: this computer and the account, with the direction of the data.
  function flowBanner(up, live, run) {
    const az = (run && run.target) || S.targets.azure || {};
    const env = (run && run.environment) || {}, p = (run && run.probe) || {};
    const left = h('div', { class: 'tx-node' }, h('span', { class: 'tx-ico onprem' }, ico(env.azureVm && env.azureVm.isAzureVm ? 'virtual-machine' : 'computer', 24)), h('div', null, h('b', null, 'This computer (on-premises)'), h('div', { class: 'small muted' }, [env.computerName || S.host.computerName || '', p.localAddress || ''].filter(Boolean).join(' \u00b7 '))));
    const right = h('div', { class: 'tx-node' }, h('span', { class: 'tx-ico cloud' }, ico('storage-account', 24, 'Azure Storage account')), h('div', null, h('b', null, 'Azure Blob Storage'), h('div', { class: 'small muted' }, [(az.accountName || '') + ' / ' + (az.container || ''), (p.addresses || []).slice(0, 1).join('') + (p.addressClass ? ' (' + p.addressClass + ')' : '')].filter(Boolean).join(' \u00b7 '))));
    const arrow = h('div', { class: 'tx-arrow' + (up ? '' : ' down') + (live ? ' live' : '') }, h('span', null, up ? 'upload \u2192' : '\u2190 download'));
    return h('div', { class: 'tx-flow' }, left, arrow, right);
  }

  function renderTxLive(first) {
    PL.clear(view);
    const T = S.tx;
    if (!T.live || T.live.runId !== first.runId) T.live = { runId: first.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [] };
    const L = T.live, up = first.testCase === 'UPLOAD', key = up ? 'up' : 'down';
    const phase = h('span', { class: 'phase' });
    const msg = h('p', { class: 'muted', style: { margin: '6px 0 0' } });
    const acts = h('div', { class: 'actions' });
    view.appendChild(h('div', { class: 'page-h' }, h('div', null, h('div', { class: 'eyebrow' }, up ? 'Uploading \u00b7 on-premises \u2192 Azure' : 'Downloading \u00b7 Azure \u2192 on-premises'), h('h1', null, first.name), h('div', { style: { marginTop: '8px' } }, phase), msg), acts));
    view.appendChild(flowBanner(up, true, null));
    const bar = h('div', { class: 'progress' }, h('div'));
    const barTxt = h('div', { class: 'small muted' });
    view.appendChild(h('div', { class: 'card mt' }, bar, barTxt));
    const tiles = h('div', { class: 'rpt-kpis mt' });
    view.appendChild(h('div', { class: 'rpt' }, tiles));
    const chartBox = h('div', { class: 'rpt-chart' });
    const filesBody = h('tbody');
    view.appendChild(h('div', { class: 'grid g2 mt' },
      h('div', { class: 'card' }, h('h3', null, 'Throughput (MiB/s, 1-second window)'), h('div', { class: 'rpt' }, chartBox)),
      h('div', { class: 'card' }, h('h3', null, 'Files done'), h('div', { class: 'tbl-wrap', style: { maxHeight: '260px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'File'), h('th', { class: 'num' }, 'Size'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'MiB/s'), h('th', null, ''))), filesBody)))));
    const phases = { prepare: 'preparing', probe: 'checking the network path', warmup: 'warming up connections', align: 'waiting for the next UTC minute', measure: up ? 'uploading' : 'downloading', verify: 'verifying', cleanup: 'cleaning up', done: 'finishing' };
    let lastChart = 0;
    const update = function (st) {
      (st.files || []).forEach(function (f) { L.files.push(f); });
      (st.samples || []).forEach(function (x) { if (!L.samples.length || x.t > L.samples[L.samples.length - 1].t) L.samples.push(x); });
      L.nextFiles = st.nextFiles || L.nextFiles; L.nextSamples = st.nextSamples || L.nextSamples;
      phase.textContent = st.finished ? st.status : (phases[st.phase] || st.phase);
      phase.className = 'phase' + (st.finished ? (st.status === 'completed' ? ' done' : ' fail') : '');
      msg.textContent = st.error || (/^Iteration 1 of 1/.test(st.message || '') ? '' : st.message) || '';
      // Bytes handed to / read from the network so far: completed-file bytes would lag while large files are in flight.
      const wire = Math.min(st.bytesTotal, up ? st.wireUp : st.wireDown);
      const moved = st.finished ? st.bytesDone : Math.max(st.bytesDone, wire);
      const pct = st.bytesTotal > 0 ? 100 * moved / st.bytesTotal : null;
      bar.classList.toggle('indet', !st.finished && st.phase !== 'measure');
      bar.firstChild.style.width = (st.finished ? 100 : (pct || 0)) + '%';
      const smp = L.samples;
      const recent = smp.length > 4 ? R.rateSeries(smp.slice(-12), [key], 1000) : [];
      const now = recent.length ? recent[recent.length - 1][1] : 0;
      let i0 = smp.findIndex(function (x) { return (x[key] || 0) > 0; });
      let avg = NaN;
      if (i0 >= 0) { const base = smp[Math.max(0, i0 - 1)], last = smp[smp.length - 1]; if (last.t > base.t) avg = (last[key] - base[key]) / PL.MiB / ((last.t - base.t) / 1000); }
      const left = st.bytesTotal - moved;
      const eta = !st.finished && st.phase === 'measure' && avg > 0 ? left / PL.MiB / avg * 1000 : NaN;
      barTxt.textContent = PL.int(st.filesDone) + ' of ' + PL.int(st.filesTotal) + ' files done \u00b7 ' + PL.bytes(moved) + ' of ' + PL.bytes(st.bytesTotal) + (up ? ' sent' : ' received') + (pct !== null ? ' (' + PL.num(pct, 0) + '%)' : '');
      PL.clear(tiles);
      tiles.appendChild(R.kpi(st.finished ? 'Result' : 'Throughput now', st.finished ? st.status : PL.mibps(now), st.finished ? '' : PL.mbps(PL.toMbps(now)) + ' \u00b7 last second', 'accent'));
      tiles.appendChild(R.kpi('Average so far', isNaN(avg) ? '-' : PL.mibps(avg), isNaN(avg) ? 'starts with the first byte' : PL.mbps(PL.toMbps(avg))));
      tiles.appendChild(R.kpi('Elapsed', PL.dur(st.elapsedMs), isNaN(eta) ? '' : 'about ' + PL.dur(eta) + ' left'));
      tiles.appendChild(R.kpi('Files', PL.int(st.filesDone) + ' / ' + PL.int(st.filesTotal), st.filesFailed ? st.filesFailed + ' failed' : 'no failures', st.filesFailed ? 'bad' : 'ok'));
      tiles.appendChild(R.kpi('Requests in flight', PL.int(st.inflight), PL.int(st.opsDone) + ' requests done'));
      tiles.appendChild(R.kpi('Errors / retries', PL.int(st.errors) + ' / ' + PL.int(st.retries), st.throttled ? st.throttled + ' throttled' : '', st.errors || st.throttled ? 'warn' : ''));
      R.balance(tiles, 6);
      const t = Date.now();
      if (t - lastChart > 1400 || st.finished) {
        lastChart = t;
        PLC.line(chartBox, { series: [{ name: up ? 'Upload' : 'Download', color: up ? '#0f6cbd' : '#12805a', points: R.rateSeries(smp, [key], 1000), area: true }], height: 220, y: { format: R.fmtAuto }, empty: 'Waiting for the first bytes...' });
      }
      PL.clear(filesBody);
      L.files.slice(-14).reverse().forEach(function (f) {
        filesBody.appendChild(h('tr', null, h('td', { class: 'ell', title: f.dest || f.name }, f.name), h('td', { class: 'num' }, PL.bytes(f.bytes)), h('td', { class: 'num' }, PL.ms(f.ms)), h('td', { class: 'num' }, f.ok ? PL.num(f.mibps, 2) : ''), h('td', null, f.ok ? tag('ok', 'ok') : tag('failed', 'bad'))));
      });
      if (!L.files.length) filesBody.appendChild(h('tr', null, h('td', { colspan: 5, class: 'empty' }, 'No file finished yet.')));
      PL.clear(acts);
      if (st.active) acts.appendChild(btn('Cancel', { cls: 'danger', icon: 'stop', onclick: async function () { if (await confirmBox('Cancel the transfer?', 'Files in progress are abandoned; finished files stay where they are and the results so far are saved.', 'Cancel transfer', 'danger')) await api('POST', '/api/run/cancel'); } }));
    };
    update(first);
    let polling = false;
    const poll = async function () {
      if (S.page !== 'transfer' || polling) return;
      polling = true;
      try {
        const st = await api('GET', '/api/run/status?files=' + L.nextFiles + '&samples=' + L.nextSamples + '&log=0');
        if (st.runId !== L.runId) { route(); return; }
        update(st);
        if (st.finished) {
          clearTimers();
          toast((up ? 'Upload ' : 'Download ') + st.status, st.status === 'completed' && !st.filesFailed ? 'ok' : 'warn');
          setTimeout(function () { if (S.page === 'transfer') location.hash = '#/transfer/' + encodeURIComponent(st.runId); }, 700);
        }
      } catch (e) { }
      finally { polling = false; }
    };
    S.timers.push(setInterval(poll, 700));
  }

  function txWindow(run) {
    const w = run.windows || [];
    const a = Date.parse((w[0] && w[0].startUtc) || run.startUtc), b = Date.parse((w.length && w[w.length - 1].endUtc) || run.endUtc || run.startUtc);
    const iso = function (ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); };
    return { from: iso(Math.floor(a / 60000) * 60000 - 120000), to: iso(Math.floor(b / 60000) * 60000 + 180000) };
  }
  function cmdInput(run) {
    const w = txWindow(run);
    return Object.assign({}, S.settings, { account: run.target.accountName, container: run.target.container, runId: run.runId, from: w.from, to: w.to, blobId: (run.azure && run.azure.resourceId ? run.azure.resourceId + '/blobServices/default' : '') });
  }

  async function renderTxResult(id) {
    const host = h('div');
    view.appendChild(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    const bundle = await api('GET', '/api/runs/' + encodeURIComponent(id));
    const run = bundle.run, st = run.stats || {}, up = run.testCase === 'UPLOAD';
    const d0 = (st.directions || [])[0] || {};
    PL.clear(host);
    const good = run.status === 'completed' && !st.filesFailed;
    host.appendChild(pageHead((up ? 'Upload \u00b7 on-premises \u2192 Azure' : 'Download \u00b7 Azure \u2192 on-premises') + ' \u00b7 ' + PL.local(run.startUtc), run.name, (good ? 'Completed: ' : 'Finished with status ' + run.status + ': ') + PL.int(st.filesOk || 0) + ' of ' + PL.int(st.files || 0) + ' files' + (run.error ? ' - ' + run.error : '') + '.', [
      btn('Full report', { cls: 'primary', icon: 'ext', onclick: function () { location.hash = '#/results/' + encodeURIComponent(id); } }),
      btn('Export HTML report', { icon: 'download', onclick: async function () { const html = await apiText('GET', '/api/runs/' + encodeURIComponent(id) + '/report'); PL.download('Azure-Storage-Performance-Report-' + id + '.html', html, 'text/html'); toast('Report saved to Downloads and to the run folder', 'ok'); } }),
      btn('AI analysis pack', { icon: 'spark', title: AIPACK_TIP, onclick: function () { aiPackDialog(id, bundle); } }),
      !up && run.plan && run.plan.downloadDir ? btn('Open folder', { icon: 'folder', onclick: function () { return api('POST', '/api/open-folder', { path: run.plan.downloadDir }); } }) : null,
      h('a', { class: 'btn', href: '#/transfer' }, 'New transfer')
    ]));
    host.appendChild(flowBanner(up, false, run));
    host.appendChild(h('div', { class: 'rpt' }, R.summaryBlock(R.assess(bundle), { compact: true })));
    const tiles = h('div', { class: 'rpt-kpis mt' });
    const p = run.probe || {};
    const http = PL.dist(p.httpMs || []), tcp = PL.dist(p.tcpMs || []);
    tiles.appendChild(R.kpi('Throughput', st.mibps ? PL.mibps(st.mibps) : '-', st.windowMs ? PL.mbps(st.mbps) + ' \u00b7 ' + PL.bytes(st.bytes) + ' in ' + PL.dur(st.windowMs) : '', 'accent'));
    tiles.appendChild(R.kpi('Files', PL.int(st.filesOk || 0) + ' / ' + PL.int(st.files || 0), st.filesFailed ? st.filesFailed + ' failed' : 'all transferred', st.filesFailed ? 'bad' : 'ok'));
    tiles.appendChild(R.kpi('Time per file', d0.fileMs ? PL.ms(d0.fileMs.p50) + ' median' : '-', d0.fileMs ? 'p95 ' + PL.ms(d0.fileMs.p95) + ' \u00b7 max ' + PL.ms(d0.fileMs.max) : ''));
    tiles.appendChild(R.kpi('Peak (1 second)', st.peakMiBps1s ? PL.mibps(st.peakMiBps1s) : '-', d0.fileMiBps ? 'median per file ' + PL.mibps(d0.fileMiBps.p50) : ''));
    tiles.appendChild(R.kpi('Network round trip', http ? PL.ms(http.p50) : '-', (tcp ? 'TCP connect ' + PL.ms(tcp.p50) : '') + (p.tlsProtocol ? ' \u00b7 ' + R.tlsLabel(p.tlsProtocol) : '') + ' (before the transfer)'));
    tiles.appendChild(R.kpi('Requests', PL.int(st.requests || 0), PL.int(st.requestErrors || 0) + ' failed \u00b7 ' + PL.int(st.retries || 0) + ' retried' + (st.throttled ? ' \u00b7 ' + st.throttled + ' throttled' : ''), st.requestErrors ? 'warn' : ''));
    tiles.appendChild(R.kpi('Integrity', PL.int(st.integrityVerified || 0) + ' verified', st.integrityMismatch ? st.integrityMismatch + ' mismatch' : (run.plan && run.plan.verifyIntegrity === false ? 'verification was off' : 'no mismatch'), st.integrityMismatch ? 'bad' : 'ok'));
    tiles.appendChild(R.kpi('CPU on this computer', st.cpuAvg ? PL.num(st.cpuAvg, 0) + '% average' : '-', st.cpuMax ? 'max ' + PL.num(st.cpuMax, 0) + '% \u00b7 this tool ' + PL.num(st.procCpuAvg || 0, 0) + '%' : ''));
    host.appendChild(h('div', { class: 'rpt' }, R.balance(tiles, 4)));
    const chartEl = h('div', { class: 'rpt-chart' });
    host.appendChild(h('div', { class: 'card mt' }, h('h3', null, 'Throughput during the transfer (MiB/s, 1-second window)'), h('div', { class: 'rpt' }, chartEl)));
    PLC.line(chartEl, { series: [{ name: up ? 'Upload' : 'Download', color: up ? '#0f6cbd' : '#12805a', points: R.rateSeries(run.samples || [], [up ? 'up' : 'down'], 1000), area: true }],
      bands: (run.windows || []).map(function (w) { return { x0: w.t0, x1: w.t1, label: 'timed transfer' }; }), height: 220, y: { format: R.fmtAuto }, empty: 'No samples recorded.' });
    const saveRoot = (!up && run.plan && run.plan.downloadDir ? String(run.plan.downloadDir).replace(/[\\/]+$/, '') + '\\' : '').toLowerCase();
    const shownDest = function (f) { const d = String(f.dest || ''); return saveRoot && d.toLowerCase().indexOf(saveRoot) === 0 ? d.substring(saveRoot.length) : d; };
    host.appendChild(h('div', { class: 'card mt' }, h('h3', null, 'Files'), up ? null : h('p', { class: 'small muted' }, run.plan && run.plan.downloadDir ? 'Saved in ' + run.plan.downloadDir : 'Read into memory and discarded: nothing was saved on this computer.'), h('div', { class: 'rpt' }, R.table([
      { label: 'File', value: function (f) { return f.name; }, cls: 'wrap' },
      { label: up ? 'Blob' : (run.plan && run.plan.downloadDir ? 'Saved as' : 'Read into'), value: shownDest, cls: 'mono small wrap' },
      { label: 'Size', value: function (f) { return PL.bytes(f.bytes); }, sort: function (f) { return f.bytes; }, num: true, cls: 'nowrap' },
      { label: 'Time', value: function (f) { return PL.ms(f.ms); }, sort: function (f) { return f.ms; }, num: true, cls: 'nowrap' },
      { label: 'MiB/s', value: function (f) { return f.ok ? PL.num(f.mibps, 2) : ''; }, sort: function (f) { return f.mibps; }, num: true, cls: 'nowrap' },
      { label: 'Requests', value: function (f) { return f.requests + (f.retries ? ' (' + f.retries + ' retried)' : ''); }, sort: function (f) { return f.requests; }, num: true, cls: 'nowrap' },
      { label: 'Integrity', value: function (f) { return f.integrity; }, cls: 'small wrap' },
      { label: 'Result', value: function (f) { return f.ok ? 'ok' : 'failed'; }, render: function (f) { return f.ok ? tag('ok', 'ok') : h('span', null, tag('failed', 'bad'), ' ', h('span', { class: 'small' }, f.error || '')); } }
    ], run.files || [], { limit: 100 }))));
    host.appendChild(azureSideCard(bundle));
    restoreScroll();
  }

  // ---------------------------------------------------------------- Azure-side evidence for a transfer
  function shellBox(code) {
    const ids = PLCMD.shells.map(function (s) { return s.id; }).filter(function (k) { return code[k]; });
    const tabs = h('div', { class: 'tabs' }), box = h('div');
    const label = function (k) { return (PLCMD.shells.find(function (s) { return s.id === k; }) || {}).label || k; };
    const show = function (k) {
      S.shell = k;
      Array.from(tabs.children).forEach(function (b, i) { b.classList.toggle('active', ids[i] === k); });
      PL.clear(box);
      box.appendChild(codeBox(code[k], label(k)));
    };
    ids.forEach(function (k) { tabs.appendChild(h('button', { type: 'button', class: 'tab', onclick: function () { show(k); } }, label(k))); });
    show(ids.indexOf(S.shell) >= 0 ? S.shell : ids[0]);
    return h('div', { class: 'mt' }, tabs, box);
  }

  // Storage Analytics (classic) logging of the connected account: the setting is read, never changed.
  function classicStatus(acct) {
    const box = h('div', { class: 'tx-status' });
    const az = S.targets.azure;
    if (!az || az.accountName !== acct) { box.appendChild(R.note('Connect to ' + acct + ' (top of the Download test page) to read its Storage Analytics logging setting.', 'info')); return box; }
    const refresh = async function () {
      PL.clear(box);
      box.appendChild(h('span', { class: 'small muted' }, 'Reading the logging setting of ' + acct + '\u2026'));
      let s;
      try {
        const r = await api('GET', '/api/azure/classic-logging');
        s = await waitJob(r.jobId);
      } catch (e) { PL.clear(box); box.appendChild(R.note('Could not read the logging setting: ' + e.message, 'warn')); return; }
      PL.clear(box);
      const ops = ['read', 'write', 'delete'].filter(function (k) { return s[k]; });
      box.appendChild(h('div', { class: 'tx-status-row' },
        s.enabled ? tag('logging on', 'ok') : tag('logging off', 'warn'),
        h('span', { class: 'small' }, s.enabled ? 'Storage Analytics logs ' + ops.join(', ') + ' requests of the blob service (format ' + (s.version || '?') + ', ' + (s.retentionEnabled ? 'kept ' + s.retentionDays + ' days' : 'kept until deleted') + ').' : 'Storage Analytics logging is off for the blob service of ' + acct + ', so Azure keeps no request log that the access key can read. This tool does not change the setting: your Azure team can turn it on with the commands shown on each download\'s result page.'),
        btn('', { cls: 'sm ghost', icon: 'refresh', title: 'Read the setting again', onclick: refresh })));
    };
    refresh();
    return box;
  }

  function azureSideIntro() {
    const az = S.targets.azure;
    const card = h('details', { class: 'card adv mt' }, h('summary', null, 'Seeing transfers from the Azure side'));
    card.appendChild(h('div', { class: 'grid g3 mt' },
      h('div', null, h('h3', { class: 'h-ico' }, ico('access-key', 18), 'With the access key'), h('p', { class: 'small muted' }, 'Storage Analytics logging writes one line per request to the $logs container of the account (end-to-end and server latency, caller IP, client request ID). The access key can read it when your Azure team has turned it on before the test.')),
      h('div', null, h('h3', { class: 'h-ico' }, ico('entra-users', 18), 'With Microsoft Entra ID sign-in'), h('p', { class: 'small muted' }, 'Azure Monitor metrics (per minute) and the StorageBlobLogs resource logs in Log Analytics. They need a sign-in with Monitoring Reader / Log Analytics Reader; the access key cannot read them.')),
      h('div', null, h('h3', { class: 'h-ico' }, ico('azure', 18), 'In the Azure portal'), h('p', { class: 'small muted' }, 'Storage account > Monitoring > Metrics and Insights; Diagnostic settings and Logs for KQL. Each transfer\'s result page lists the exact steps, queries and commands for its time window.'))));
    if (az) card.appendChild(h('div', { class: 'mt' }, h('h3', null, 'Storage Analytics logging on ' + az.accountName), classicStatus(az.accountName)));
    return card;
  }

  function azureSideCard(bundle) {
    const run = bundle.run, T = S.tx;
    const card = h('div', { class: 'card mt' });
    card.appendChild(h('h2', null, 'Azure-side view of this transfer'));
    card.appendChild(h('p', { class: 'sub' }, 'What Azure Storage itself recorded for these requests. Every request of this transfer carries an x-ms-client-request-id starting with plab-' + run.runId + ', so the storage logs can be matched to it one by one.'));
    const TABS = [['key', 'With the access key', 'access-key'], ['entra', 'With Microsoft Entra ID sign-in', 'entra-users'], ['portal', 'In the Azure portal', 'azure']];
    const tabs = h('div', { class: 'tabs' }), body = h('div');
    const show = function (k) {
      T.guideTab = k;
      Array.from(tabs.children).forEach(function (b, i) { b.classList.toggle('active', TABS[i][0] === k); });
      PL.clear(body);
      if (k === 'key') keyTab(body, bundle);
      else if (k === 'entra') entraTab(body, bundle);
      else portalTab(body, run);
    };
    TABS.forEach(function (t) { tabs.appendChild(h('button', { type: 'button', class: 'tab', onclick: function () { show(t[0]); } }, ico(t[2], 16), t[1])); });
    card.appendChild(tabs);
    card.appendChild(body);
    show(T.guideTab || (bundle.azureMetrics || bundle.azureLogs || collectItem(run.runId) || signedIn() ? 'entra' : 'key'));
    return card;
  }

  function keyTab(body, bundle) {
    const run = bundle.run, id = run.runId, acct = run.target.accountName;
    body.appendChild(h('p', { class: 'small' }, 'An access key authorizes data requests only; it cannot read Azure Monitor metrics or Log Analytics. It can read the account\'s own request log: when ', h('b', null, 'Storage Analytics logging'), ' (also called classic logging) is on, Azure Storage writes one line per request to the $logs container of the same account, with the end-to-end and server latency, the HTTP status, the caller IP and the client request ID.'));
    const result = h('div');
    const fetchBtn = btn('Fetch the log entries of this transfer', { cls: 'primary', icon: 'download', onclick: async function () {
      const r = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/classic-logs');
      const res = await waitJob(r.jobId);
      const b2 = await api('GET', '/api/runs/' + encodeURIComponent(id));
      bundle.classicLogs = b2.classicLogs;
      renderClassic(result, bundle);
      toast(res.rows ? 'Found ' + res.rows + ' log entries of this transfer' : 'No log entries of this transfer yet', res.rows ? 'ok' : 'warn');
    } });
    body.appendChild(classicStatus(acct));
    body.appendChild(h('div', { class: 'actions mt' }, fetchBtn, bundle.classicLogs ? btn('Remove', { cls: 'ghost sm', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-clear', { kind: 'classic' }); bundle.classicLogs = null; renderClassic(result, bundle); } }) : null));
    body.appendChild(result);
    renderClassic(result, bundle);
    body.appendChild(h('details', { class: 'adv mt' }, h('summary', null, 'The same with Azure CLI or Az PowerShell (the "turn on" line is for your Azure team; this tool never runs it)'), shellBox(PLCMD.classicLogs(cmdInput(run)))));
  }

  // One-to-one join of the tool's requests with the log entries Azure wrote for them.
  function renderClassic(box, bundle) {
    PL.clear(box);
    const doc = bundle.classicLogs;
    if (!doc) return;
    const run = bundle.run;
    const rows = PL.logRows(doc);
    const read = 'Read ' + PL.int(doc.logLines || 0) + ' log lines from ' + PL.int(doc.logBlobsRead || 0) + ' log blob(s) at ' + PL.local(doc.fetchedUtc) + '.';
    if (!rows.length) {
      box.appendChild(R.note(doc.containerMissing ? 'The $logs container does not exist yet, so this account has not logged any request. Turn logging on and transfer again.' :
        'No log entries of this transfer yet. ' + read + ' Azure writes Storage Analytics logs in batches: entries usually appear within minutes but can take up to an hour. Requests made while logging was off are never logged.', 'warn'));
      return;
    }
    const by = {};
    rows.forEach(function (r) { if (r.ClientRequestId) by[r.ClientRequestId] = r; });
    const ops = (run.ops || []).filter(function (o) { return o.crid; });
    const matched = ops.filter(function (o) { return by[o.crid]; }).map(function (o) { return { o: o, r: by[o.crid] }; });
    const meas = matched.filter(function (m) { return m.o.phase === 'measure' && m.o.status >= 200 && m.o.status < 300; });
    const byOp = PL.groupBy(meas, function (m) { return m.o.op; });
    const opRows = Object.keys(byOp).map(function (op) {
      const l = byOp[op];
      return { op: op, n: l.length, client: PL.dist(l.map(function (m) { return m.o.ms; })), e2e: PL.dist(l.map(function (m) { return Number(m.r.DurationMs); })), srv: PL.dist(l.map(function (m) { return Number(m.r.ServerLatencyMs); })) };
    });
    const ips = Array.from(new Set(rows.map(function (r) { return String(r.CallerIpAddress || '').split(':')[0]; }).filter(Boolean))).slice(0, 3).join(', ');
    const netFailed = ops.filter(function (o) { return !by[o.crid] && !(o.status > 0); }).length;
    box.appendChild(h('div', { class: 'rpt mt' }, R.balance(h('div', { class: 'rpt-kpis' },
      R.kpi('Requests found in the log', PL.int(matched.length) + ' / ' + PL.int(ops.length), matched.length === ops.length ? 'every request of this transfer' : (netFailed ? PL.int(netFailed) + ' attempt(s) failed on the network and never reached storage; ' : '') + 'entries still being written appear later', matched.length + netFailed >= ops.length ? 'ok' : 'warn'),
      R.kpi('Caller IP seen by Azure', ips || '-', 'public (NAT) or private address of this computer'),
      R.kpi('Fetched', PL.local(doc.fetchedUtc), read)), 3)));
    box.appendChild(h('div', { class: 'rpt mt' }, R.table([
      { label: 'Operation', value: function (x) { return R.OPS[x.op] || x.op; } },
      { label: 'Requests', value: function (x) { return x.n; }, num: true },
      { label: 'Measured here p50', value: function (x) { return PL.ms(x.client.p50); }, sort: function (x) { return x.client.p50; }, num: true },
      { label: 'Azure end-to-end p50', value: function (x) { return PL.ms(x.e2e.p50); }, sort: function (x) { return x.e2e.p50; }, num: true },
      { label: 'Azure server p50', value: function (x) { return PL.ms(x.srv.p50); }, sort: function (x) { return x.srv.p50; }, num: true },
      { label: 'Outside Azure Storage', value: function (x) { return PL.pct(x.client.mean ? 100 * Math.max(0, x.client.mean - x.srv.mean) / x.client.mean : NaN); }, num: true }
    ], opRows, { compact: true })));
    box.appendChild(R.note('Measured here: on this computer, from sending the request to the last byte. Azure end-to-end (log field end-to-end-latency): from the first byte of the request reaching Azure Storage to the last byte of the response leaving it, so it includes reading and writing the data on the network. Azure server (server-latency): time Azure Storage spent processing, without the network transfer. "Outside Azure Storage" is the share of the time spent on the network and on this computer. The full report lists every request.', 'info'));
  }

  function entraTab(body, bundle) {
    const run = bundle.run, id = run.runId;
    const a = S.azure;
    const signed = signedIn();
    body.appendChild(h('p', { class: 'small' }, 'Azure Monitor metrics (per minute: transactions, ingress and egress, success server and end-to-end latency, availability) and the resource logs in Log Analytics (table StorageBlobLogs) are read with a Microsoft Entra ID sign-in, not with the access key. Roles: Monitoring Reader on the storage account for metrics, Log Analytics Reader on the workspace for logs. Resource logs also need a diagnostic setting on the blob service (see "In the Azure portal").'));
    body.appendChild(h('div', { class: 'tx-status-row' }, signed ? tag('signed in', 'ok') : tag('not signed in', 'warn'),
      h('span', { class: 'small' }, a && a.cliSignedIn ? (a.user || '') + (a.tokenError ? ' - the last token request failed; sign in again' : '') : a && a.azPsSignedIn ? 'Signed in with Az PowerShell' : 'Sign in with Azure CLI on this computer.'),
      btn('Sign in (az login)', { cls: 'sm', disabled: !(a && a.cliInstalled), onclick: async function () { await api('POST', '/api/azure/login'); toast('A sign-in window opened. Complete it, then press Refresh.', 'info', 8000); } }),
      btn('Refresh', { cls: 'sm ghost', icon: 'refresh', onclick: async function () { await refreshAzureStatus(true); route(); } })));
    body.appendChild(azureActions('metrics', id, bundle));
    body.appendChild(azureActions('logs', id, bundle, { noClassic: true }));
    const has = [bundle.azureMetrics ? 'Azure Monitor metrics' : null, bundle.azureLogs ? 'Log Analytics logs' : null].filter(Boolean);
    const cx = collectItem(id);
    body.appendChild(R.note(has.length ? has.join(' and ') + ' attached. The full report compares them with this transfer minute by minute and request by request.' + (cx && !(cx.mDone && cx.lDone) ? ' ' + collectText(cx) : '') : cx && !(cx.mDone && cx.lDone) ? collectText(cx) + ' This page updates when they arrive.' : 'Nothing attached yet. Metrics are available about 1-3 minutes after the transfer, resource logs usually after 2-15 minutes. Without a sign-in, run the commands below on a computer that has one and import the JSON files in the full report.', has.length ? 'ok' : 'info'));
    const input = cmdInput(run);
    const logs = PLCMD.logsExport(input);
    body.appendChild(h('details', { class: 'adv mt' }, h('summary', null, 'Azure CLI / PowerShell commands for the same data'),
      h('h3', { class: 'mt' }, 'Azure Monitor metrics, 1-minute grain'), shellBox(PLCMD.metricsExport(input)),
      h('h3', { class: 'mt' }, 'StorageBlobLogs from Log Analytics'), shellBox({ 'cli-ps': logs['cli-ps'], 'cli-bash': logs['cli-bash'], 'azps': logs.azps })));
  }

  function portalTab(body, run) {
    const input = cmdInput(run);
    PLCMD.portalGuide(input).forEach(function (g, i) {
      body.appendChild(h('div', { class: 'guide-step' }, h('div', { class: 'gn' }, String(i + 1)), h('div', null, h('h3', null, g.title), h('ol', { class: 'small tx-steps' }, g.steps.map(function (s) { return h('li', null, s); })))));
    });
    body.appendChild(h('h3', { class: 'mt' }, 'KQL: the requests of this transfer'));
    body.appendChild(codeBox(PLCMD.logsExport(input).kql, 'StorageBlobLogs (Logs blade of the storage account or the workspace)'));
    body.appendChild(h('details', { class: 'adv mt' }, h('summary', null, 'More queries: per minute, failures, callers'), codeBox(PLCMD.kqlLibrary(input), 'KQL')));
  }

  // =================================================================== Overview
  PAGES.overview = async function () {
    const s = S.settings;
    const runs = await loadRuns().catch(function () { return []; });
    const az = S.targets.azure, fs = S.targets.fs;
    const synthetic = runs.filter(function (r) { return r.summary.kind !== 'recorder'; });
    const recs = runs.filter(function (r) { return r.summary.kind === 'recorder'; });
    const withEvidence = runs.filter(function (r) { return r.hasMetrics || r.hasLogs || r.hasClassicLogs; }).length;
    const byTc = PL.groupBy(synthetic, function (r) { return r.summary.testCase; });
    view.appendChild(h('div', { class: 'hero' },
      h('div', { class: 'eyebrow' }, 'Storage performance proof of concept'),
      h('h1', null, s.project || 'Azure Blob Storage performance evaluation'),
      h('p', null, 'Measure how fast data comes from Azure Blob Storage to the on-premises network, read what Azure Monitor recorded for the same test windows, and compare with the existing on-premises storage - with evidence a third party can verify. Read-only: the tool never creates, changes or deletes anything in Azure or on-premises.'),
      h('div', { class: 'hero-chips' },
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (az ? 'ok' : '') }), ico('storage-account', 16), az ? 'Azure: ' + az.accountName + ' / ' + az.container : 'Azure target not configured'),
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (fs ? 'ok' : '') }), ico('file-share', 16), fs ? 'On-prem: ' + fs.fsPath : 'On-prem target optional'),
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (S.azure && S.azure.cliSignedIn && !S.azure.tokenError ? 'ok' : 'warn') }), ico('entra-users', 16), S.azure && S.azure.cliSignedIn ? (S.azure.tokenError ? 'Azure sign-in expired: ' + S.azure.user : 'Signed in: ' + S.azure.user) : 'Azure sign-in optional (needed to fetch evidence)'),
        h('span', { class: 'hero-chip' }, ico('report', 16), runs.length + ' saved run(s)'))));
    const step = function (n, href, title, text, status, iconName) {
      return h('a', { class: 'step', href: href }, h('span', { class: 'sn sni' }, ico(iconName, 20), h('b', null, n)), status ? h('span', { class: 'st' }, status) : null, h('h3', null, title), h('p', null, text));
    };
    view.appendChild(h('div', { class: 'steps' },
      step('1', '#/setup', 'Check Azure monitoring', 'See what Azure records for the account, and get the commands your Azure team runs to turn on request logs.', s.workspaceCustomerId ? tag('workspace set', 'ok') : tag('to do', 'warn'), 'monitor'),
      step('2', '#/targets', 'Connect storage targets', 'Azure Blob container (key, SAS or Entra ID, read access is enough) and optionally an on-premises path for a baseline.', az ? tag('Azure ready', 'ok') : tag('to do', 'warn'), 'storage-account'),
      step('3', '#/data', 'Choose what to read', 'Pick blobs that are already in the container, and files on the on-premises share for the baseline.', S.sel.files.size || S.sel.blobs.size ? tag((S.sel.files.size + S.sel.blobs.size) + ' selected', 'ok') : tag('none selected'), 'files'),
      step('4', '#/run', 'Run TC2, TC3 and more', 'Bulk retrieval, concurrent users, throughput, latency and IOPS, plus sweeps that find the best parallelism.', tag((byTc.TC2 || []).length + ' / ' + (byTc.TC3 || []).length + ' runs', (byTc.TC2 && byTc.TC3) ? 'ok' : ''), 'run'),
      step('5', '#/recorder', appName() ? 'Record ' + appName() + ' tests' : 'Record application tests', 'Time user action, acknowledgement and asynchronous blob writes while testers use ' + (appName() || 'the application') + '.', tag(recs.length + ' session(s)', recs.length ? 'ok' : ''), 'recorder'),
      step('6', '#/results', 'Evidence, reports, comparison', 'Attach Azure Monitor and log evidence, export HTML/PDF reports and AI analysis packs, compare with on-premises storage.', tag(withEvidence + ' with Azure evidence', withEvidence ? 'ok' : ''), 'report')));
    const trace = [
      ['Test start/end times, file count, total size, concurrent users', 'Every run: UTC windows to the millisecond, minute-aligned; files, bytes and virtual users in the test record', 'Report: Test record'],
      ['Duration from user action to application acknowledgement or completed download', recorderTitle() + ': Start / Acknowledged / Download completed clicks per attempt; synthetic runs: per-file time to HTTP 201 or last byte', 'Recorder report: Attempts'],
      ['Time until the asynchronous buffer/job finishes writing to Azure Blob', 'Recorder container watcher: blob Creation-Time from Azure (corrected by measured clock offset) and first-seen time', 'Recorder report: Attempts'],
      ['Application errors or retries; repeat tests', 'Recorder Error/Retry events; synthetic runs log every retry as a separate request; iterations with CV', 'Report: Repeatability; Errors, retries and throttling'],
      ['Ingress and Egress (MiB/s per minute)', 'Azure Monitor metrics fetched with your sign-in or imported from generated az commands', 'Report: Azure Storage evidence'],
      ['Transactions by API operation; failed or throttled requests', 'Transactions split by ApiName and ResponseType; client 503/500 counters; reconciliation of every request with the tool ledger', 'Report: Azure Storage evidence; Errors'],
      ['Success Server Latency and Success E2E Latency', 'Azure Monitor per minute, plus StorageBlobLogs ServerLatencyMs / DurationMs joined to each request', 'Report: Azure Storage evidence; Request-level correlation'],
      ['Comparison with on-premises storage (read throughput, latency, IOPS)', 'Same read tests against files on a local path, mapped drive or UNC share; comparison report with like-for-like checks', 'Comparison report'],
      ['Best settings for the migration tool', 'Parallelism sweep and IOPS scaling: one iteration per setting, curve analysis and a recommended setting', 'Report: Scaling results'],
      ['Pass / fail against agreed targets; time to migrate', 'Acceptance targets and data volume from Settings, copied into each run', 'Report: Executive summary; Conclusion']
    ];
    view.appendChild(h('div', { class: 'grid g-side mt' },
      h('div', { class: 'card' }, h('h2', null, 'What is measured, and where it is captured'), h('p', { class: 'sub' }, 'Typical requirements of a storage performance evaluation and the part of the tool that records each one.'),
        h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Requested'), h('th', null, 'How the tool captures it'), h('th', null, 'Where'))),
          h('tbody', null, trace.map(function (r) { return h('tr', null, h('td', null, h('b', null, r[0])), h('td', { class: 'muted' }, r[1]), h('td', { class: 'nowrap' }, r[2])); }))))),
      h('div', { class: 'card' }, h('h2', null, 'Recent runs'), runs.length ? h('div', { class: 'stack' }, runs.slice(0, 6).map(function (r) {
        const x = r.summary;
        return h('a', { href: '#/results/' + encodeURIComponent(x.runId), style: { display: 'block', textDecoration: 'none', color: 'inherit', padding: '10px 0', borderTop: '1px solid var(--line)' } },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' } }, h('b', null, x.name), x.kind === 'recorder' ? tag('App session', 'info') : tag(x.testCase || '', 'info')),
          h('div', { class: 'small muted' }, PL.local(x.startUtc) + ' \u00b7 ' + (x.kind === 'recorder' ? (x.events || 0) + ' events' : (x.mibps !== undefined ? PL.mibps(x.mibps) + ' \u00b7 ' + PL.bytes(x.bytes) : ''))));
      })) : h('p', { class: 'muted' }, 'No runs yet. Start with steps 1-3, then run TC2.'))));
  };

  // =================================================================== Azure set-up
  const GUIDE_ICONS = { signin: 'subscription', confirm: 'storage-account', workspace: 'log-analytics', diag: 'diagnostic-settings', verify: 'metrics', access: 'entra-roles', network: 'round-trip', export: 'monitor', kql: 'log-analytics', cleanup: 'resource-group' };
  PAGES.setup = async function () {
    const s = S.settings;
    view.appendChild(pageHead('Step 1', 'Azure monitoring set-up', 'Check what Azure records for every test window. Platform metrics (Ingress, Egress, Transactions, latency, availability) are collected by Azure Monitor automatically at 1-minute grain and kept 93 days; a diagnostic setting adds one log record per request in Log Analytics. This tool only reads them: the commands below are for your Azure team, who run them once before testing. The tool never runs them.', null, 'monitor'));
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    const left = h('div', { class: 'stack' }), right = h('div', { class: 'stack' });
    grid.appendChild(left); grid.appendChild(right);
    const guideHost = h('div');
    const renderGuide = function () {
      PL.clear(guideHost);
      const tabs = h('div', { class: 'tabs' }, PLCMD.shells.map(function (sh) {
        return h('button', { type: 'button', class: 'tab' + (S.shell === sh.id ? ' active' : ''), onclick: function () { S.shell = sh.id; renderGuide(); } }, sh.label);
      }));
      guideHost.appendChild(tabs);
      PLCMD.setup(Object.assign({}, s, { container: s.container || (S.targets.azure && S.targets.azure.container) })).forEach(function (sec, i) {
        const code = sec.code[S.shell] || sec.code.kql;
        const shellLabel = sec.code[S.shell] ? (PLCMD.shells.find(function (x) { return x.id === S.shell; }) || {}).label : 'KQL';
        guideHost.appendChild(h('div', { class: 'guide-step' }, h('div', { class: 'gn gni' }, ico(GUIDE_ICONS[sec.id] || 'monitor', 20), h('b', null, String(i + 1))),
          h('div', null, h('h3', null, sec.title), h('p', null, sec.why), code ? codeBox(code, shellLabel) : null)));
      });
    };
    const upd = function (k) { return function (v) { const p = {}; p[k] = v; settingsSave(p); renderGuide(); }; };
    left.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Parameters'), h('p', { class: 'sub' }, 'Fill these once; every command below and every per-run evidence command is generated from them.')),
        h('div', { class: 'actions' },
          btn('Find account', { cls: 'sm', icon: 'search', title: 'Look the account up with Azure Resource Graph (needs Azure sign-in)', onclick: async function () {
            const acct = s.account || (S.targets.azure && S.targets.azure.accountName);
            if (!acct) throw new Error('Enter the storage account name first.');
            const r = await api('POST', '/api/azure/locate', { accountName: acct });
            const res = await waitJob(r.jobId);
            const hit = (res.data || [])[0];
            if (!hit) throw new Error('No storage account named ' + acct + ' is visible to the signed-in identity.');
            settingsSave({ account: hit.name, subscriptionId: hit.subscriptionId, resourceGroup: hit.resourceGroup, location: hit.location });
            toast('Found ' + hit.name + ' (' + hit.sku + ', ' + hit.location + ')', 'ok');
            route();
          } }),
          btn('Check configuration', { cls: 'sm primary', icon: 'check', onclick: async function () { await inspectAzure(); route(); } }))),
      h('div', { class: 'form cols3' },
        field('Storage account', inp(s.account, upd('account'), { placeholder: 'e.g. mystorageaccount' })),
        field('Resource group', inp(s.resourceGroup, upd('resourceGroup'))),
        field('Subscription ID', inp(s.subscriptionId, upd('subscriptionId'), { placeholder: '00000000-0000-...' })),
        field('Region', inp(s.location, upd('location'), { placeholder: 'e.g. westeurope (Find account fills it)' })),
        field('Container', inp(s.container || (S.targets.azure && S.targets.azure.container), upd('container'))),
        field('Tenant ID (optional)', inp(s.tenantId, upd('tenantId'))),
        field('Log Analytics workspace', inp(s.workspace || 'law-blob-perf', upd('workspace'))),
        field('Workspace resource group', inp(s.workspaceResourceGroup, upd('workspaceResourceGroup'), { placeholder: 'same as account' })),
        field('Diagnostic setting name', inp(s.diagName || 'blob-perf-diagnostics', upd('diagName'))),
        field('Workspace ID (GUID)', inp(s.workspaceCustomerId, upd('workspaceCustomerId'), { placeholder: 'filled by Check configuration' }), 'Needed to fetch logs'),
        field('Principal object ID for RBAC (optional)', inp(s.principal, upd('principal')), 'User/group that runs the tool with Entra ID', 'span2'))));
    left.appendChild(h('div', { class: 'card' }, h('h2', null, 'Commands for your Azure team'), h('p', { class: 'sub' }, 'This tool never runs these commands; it only reads the result. Your Azure team copies each block in order: the ones that change settings (the diagnostic setting, the workspace, role assignments) need their permissions. The Azure CLI blocks work in Windows PowerShell / PowerShell 7 or in Bash (Azure Cloud Shell); Az PowerShell needs Az.Accounts, Az.Storage, Az.Monitor and Az.OperationalInsights.'), guideHost));
    renderGuide();

    const a = S.azure || await refreshAzureStatus();
    right.appendChild(h('div', { class: 'card' }, h('h2', { class: 'h-ico' }, ico('entra-users', 22), 'Azure sign-in on this machine'),
      h('p', { class: 'sub' }, 'Optional. With a sign-in the tool reads metrics and logs itself; without one, the infrastructure team runs the generated commands and you import the JSON files.'),
      R.kv([
        ['Azure CLI', a.cliInstalled ? 'installed' : 'not installed'],
        ['Signed in', a.cliSignedIn ? a.user : 'no'],
        ['Tenant', a.tenantId || '-'],
        ['Subscription', a.subscriptionName ? a.subscriptionName + ' (' + a.subscriptionId + ')' + (a.subscriptionSource === 'settings' ? ' - from the fields on this page' : '') : '-'],
        ['Az PowerShell', a.azModule ? 'available (used if the CLI is not signed in)' : 'not installed']
      ]),
      a.tokenError ? R.note('The last Azure token request failed (' + PL.local(a.tokenError.utc) + '): ' + a.tokenError.message + ' Sign in again' + (a.tenantId ? ' with az login --tenant ' + a.tenantId : ' with az login') + ', then press Refresh.', 'warn') : null,
      h('div', { class: 'actions mt' },
        btn('Sign in (az login)', { cls: 'sm', disabled: !a.cliInstalled, onclick: async function () { await api('POST', '/api/azure/login'); toast('A sign-in window was opened. Complete it, then press Refresh.', 'info', 8000); } }),
        btn('Refresh', { cls: 'sm', icon: 'refresh', onclick: async function () { await refreshAzureStatus(true); route(); } }))));
    const evAcct = s.account || (S.targets.azure && S.targets.azure.accountName);
    if (evAcct) right.appendChild(evidenceCard(evAcct));
    right.appendChild(inspectCard());
    right.appendChild(h('div', { class: 'card' }, h('h2', null, 'What is collected'),
      h('ul', { class: 'small', style: { paddingLeft: '18px', margin: '6px 0 0' } },
        h('li', null, h('b', null, 'Ingress / Egress'), ' (bytes, Total, per minute) split by ApiName - shown as MiB/s = bytes / 60 s.'),
        h('li', null, h('b', null, 'Transactions'), ' split by ApiName and ResponseType - failed and throttled requests (ServerBusyError, ServerTimeoutError, Client*ThrottlingError).'),
        h('li', null, h('b', null, 'Success Server Latency'), ' (storage processing) and ', h('b', null, 'Success E2E Latency'), ' (includes network to the client) - average, minimum and maximum per minute.'),
        h('li', null, h('b', null, 'StorageBlobLogs'), ' - one row per request with DurationMs, ServerLatencyMs, sizes, caller IP and the client request ID the tool sends, so every tool request is matched one-to-one.'),
        h('li', null, 'Metrics appear in 1-3 minutes. Azure stamps storage minutes after aggregating them, so traffic can show up a minute later than it happened; the report measures and aligns this delay. Logs (with exact request times) arrive in about 5-10 minutes.'))));
  };

  async function inspectAzure(runId) {
    const rid = resourceId();
    if (!rid) throw new Error('Fill storage account, resource group and subscription ID (or use Find account).');
    const r = await api('POST', '/api/azure/inspect', { resourceId: rid, runId: runId || null });
    const res = await waitJob(r.jobId);
    S.inspect = res;
    const ws = (res.workspaces || []).find(function (w) { return w.workspace && w.workspace.properties; });
    if (ws && ws.workspace.properties.customerId && ws.workspace.properties.customerId !== S.settings.workspaceCustomerId) {
      settingsSave({ workspaceCustomerId: ws.workspace.properties.customerId });
      toast('Workspace ID set from the diagnostic setting', 'ok');
    }
    return res;
  }

  function inspectCard() {
    const res = S.inspect;
    const card = h('div', { class: 'card' }, h('h2', null, 'Configuration check'));
    if (!res) { card.appendChild(h('p', { class: 'sub' }, 'Press "Check configuration" to read the account and its diagnostic settings from Azure (read-only).')); return card; }
    const acct = res.account || {}, p = acct.properties || {};
    const premium = acct.kind === 'BlockBlobStorage' && /^Premium/.test((acct.sku || {}).name || '');
    const diags = ((res.diagnosticSettings || {}).value || []);
    const enabled = function (d, c) { return ((d.properties || {}).logs || []).some(function (l) { return l.enabled && (l.category === c || l.categoryGroup === 'allLogs'); }); };
    const goodDiag = diags.find(function (d) { return (d.properties || {}).workspaceId && enabled(d, 'StorageRead') && enabled(d, 'StorageWrite'); });
    const checks = [
      [premium ? 'ok' : 'warn', 'Account type', acct.kind + ' / ' + ((acct.sku || {}).name || '?') + (premium ? ' (Premium block blob)' : ' - not a Premium block blob account'), 'storage-account'],
      ['info', 'Region', acct.location, 'azure'],
      [goodDiag ? 'ok' : 'bad', 'Resource logs', goodDiag ? goodDiag.name + ' \u2192 ' + short(goodDiag.properties.workspaceId) : 'No diagnostic setting sends StorageRead/StorageWrite to Log Analytics (ask your Azure team to run step 4 below)', 'diagnostic-settings'],
      ['info', 'Network', 'public network ' + (p.publicNetworkAccess || 'Enabled (default)') + ', default action ' + ((p.networkAcls || {}).defaultAction || '-') + ', ' + (p.privateEndpointConnections || []).length + ' private endpoint(s)', 'private-endpoint'],
      ['info', 'TLS / keys', 'minimum ' + (p.minimumTlsVersion || '-') + ', shared key ' + (p.allowSharedKeyAccess === false ? 'disabled' : 'allowed'), 'lock'],
      ['info', 'Blob endpoint', (p.primaryEndpoints || {}).blob || '-', 'blob']
    ];
    card.appendChild(h('div', { class: 'stack' }, checks.map(function (c) {
      return h('div', { class: 'check-row' }, h('i', { class: 'dot ' + c[0] }), ico(c[3], 20), h('div', null, h('b', null, c[1]), h('div', { class: 'small muted' }, c[2])));
    })));
    card.appendChild(h('p', { class: 'small muted mt' }, 'Read ' + PL.local(res.fetchedUtc)));
    return card;
  }

  // =================================================================== Azure-side evidence
  // What Azure records for a test (metrics, request logs): a read-only readiness check, the set-up commands for the
  // Azure team when request logs are off, and a collector that attaches metrics and logs to each run once Azure has
  // published them. Nothing here changes Azure.
  const READY_TTL = 5 * 60 * 1000;
  function signedIn() { const a = S.azure; return !!(a && ((a.cliSignedIn && !a.tokenError) || a.azPsSignedIn)); }
  // Az PowerShell gives a token only when asked, so with Az.Accounts present the check is worth trying.
  function mayTryAzure() { return signedIn() || !!(S.azure && S.azure.azModule && !S.azure.cliSignedIn); }
  function settingsWorkspaceId() {
    const s = S.settings;
    const sub = String(s.subscriptionId || '').trim(), rg = String(s.workspaceResourceGroup || s.resourceGroup || '').trim(), ws = String(s.workspace || '').trim();
    return sub && rg && ws ? '/subscriptions/' + sub + '/resourceGroups/' + rg + '/providers/Microsoft.OperationalInsights/workspaces/' + ws : '';
  }
  function freshReadiness(acct) { const c = S.ready[acct]; return c && Date.now() - c.at < READY_TTL ? c.res : null; }
  async function readiness(acct, force) {
    const cached = freshReadiness(acct);
    if (cached && !force) return cached;
    const r = await api('POST', '/api/azure/readiness', { accountName: acct, resourceId: resourceId(acct), workspaceResourceId: settingsWorkspaceId() });
    const res = await waitJob(r.jobId);
    S.ready[acct] = { at: Date.now(), res: res };
    adoptReadiness(acct, res);
    if (!signedIn()) refreshAzureStatus(true);
    return res;
  }
  // Keep the resource IDs the check found, so commands, new runs and the collector use the real ones.
  function adoptReadiness(acct, res) {
    const a = res.account || {}, s = S.settings, patch = {};
    if (a.ok && (!s.account || s.account === acct)) {
      if (s.account !== acct) patch.account = acct;
      if (s.subscriptionId !== a.subscriptionId) patch.subscriptionId = a.subscriptionId;
      if (s.resourceGroup !== a.resourceGroup) patch.resourceGroup = a.resourceGroup;
      if (a.location && s.location !== a.location) patch.location = a.location;
    }
    const w = res.workspace;
    if (w && w.receivesLogs && w.customerId) {
      const m = /\/resourceGroups\/([^/]+)\//i.exec(w.id);
      if (s.workspaceCustomerId !== w.customerId) patch.workspaceCustomerId = w.customerId;
      if (w.name && s.workspace !== w.name) patch.workspace = w.name;
      if (m && s.workspaceResourceGroup !== m[1]) patch.workspaceResourceGroup = m[1];
    }
    if (Object.keys(patch).length) settingsSave(patch);
  }
  function catText(cats) {
    const c = (cats || []).slice();
    if (c.some(function (x) { return /^allLogs$/i.test(x); })) return 'all blob logs';
    return c.length > 1 ? c.slice(0, -1).join(', ') + ' and ' + c[c.length - 1] : (c[0] || 'no log categories');
  }
  function destText(x) {
    if (x.workspaceId) return 'Log Analytics ' + short(x.workspaceId) + (x.complete ? '' : ' (' + catText(x.categories) + ')');
    if (x.storageAccountId) return 'storage account ' + short(x.storageAccountId) + ', which this tool does not read';
    if (x.eventHub) return 'an event hub, which this tool does not read';
    return 'no destination';
  }
  function ago(iso) {
    const t = Date.parse(iso || '');
    if (!t) return 'at an unknown time';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 90 ? s + ' seconds ago' : s < 5400 ? Math.round(s / 60) + ' minutes ago' : s < 129600 ? Math.round(s / 3600) + ' hours ago' : PL.local(iso);
  }

  // Rows for the evidence card, and the gaps a pre-test prompt names.
  function evidenceModel(acct, res, err) {
    const rows = [], problems = [];
    const a = S.azure || {};
    const out = function () { return { rows: rows, problems: problems }; };
    if (!signedIn() && !res) {
      rows.push({ tone: 'warn', icon: 'entra-users', title: 'Azure sign-in', short: 'Not signed in', act: 'signin',
        text: (a.cliSignedIn ? 'The Azure sign-in of ' + a.user + ' has expired.' : a.cliInstalled ? 'Not signed in to Azure on this computer.' : 'Azure CLI is not installed, and Az PowerShell gave no token.') + ' Without a sign-in the tool cannot read Azure Monitor metrics or request logs. With only the access key, the Storage Analytics logs of the account can still be read on the Download test page, if your Azure team has turned them on.' + (err && !/token|sign in|login/i.test(err) ? ' (' + err + ')' : '') });
      problems.push('You are not signed in to Azure on this computer, so no Azure Monitor metrics or request logs can be attached to the report.');
      return out();
    }
    rows.push({ tone: 'ok', icon: 'entra-users', title: 'Azure sign-in', short: 'Signed in', text: a.cliSignedIn && a.user ? 'Signed in as ' + a.user + '.' : 'Signed in with Az PowerShell.' });
    if (err) {
      rows.push({ tone: 'bad', icon: 'monitor', title: 'Check failed', short: 'Check failed', text: err, act: /token|sign in|login/i.test(err) ? 'signin' : 'setup' });
      problems.push('The Azure side could not be checked: ' + err);
      return out();
    }
    if (!res) {
      rows.push({ tone: '', icon: 'monitor', title: 'Checking', short: 'Checking\u2026', text: 'Reading the storage account, its diagnostic settings and the Log Analytics workspace from Azure (read-only)\u2026' });
      return out();
    }
    const ac = res.account || {};
    if (!ac.ok) {
      rows.push({ tone: 'bad', icon: 'storage-account', title: 'Storage account', short: 'Account not found', text: ac.error || 'Not found with this sign-in.', act: 'setup' });
      problems.push('The storage account ' + acct + ' was not found with your sign-in, so its Azure Monitor data cannot be read.');
      return out();
    }
    rows.push({ tone: 'ok', icon: 'storage-account', title: 'Storage account', short: acct, text: [ac.kind, ac.sku, ac.location].filter(Boolean).join(' \u00b7 ') + ' \u00b7 resource group ' + ac.resourceGroup + (ac.resolved ? ' (found with Azure Resource Graph)' : '') + '.' });
    const m = res.metrics || {};
    if (m.ok) rows.push({ tone: 'ok', icon: 'metrics', title: 'Azure Monitor metrics', short: 'Metrics', text: 'Azure collects them for every storage account without any set-up (1-minute grain, kept 93 days), and your sign-in can read them' + (m.transactionsLastHour ? ': ' + PL.int(m.transactionsLastHour) + ' transactions in the last hour.' : '.') });
    else {
      rows.push({ tone: 'bad', icon: 'metrics', title: 'Azure Monitor metrics', short: 'Metrics', text: (m.status === 403 ? 'Your sign-in may not read them: it needs Monitoring Reader (or Reader) on the storage account. ' : '') + (m.error || '') });
      problems.push('Azure Monitor metrics cannot be read with your sign-in' + (m.status === 403 ? ' (it needs Monitoring Reader on the storage account).' : ': ' + (m.error || '')));
    }
    const d = res.diagnostics || {}, list = d.settings || [];
    const good = list.find(function (x) { return x.name === d.good; });
    if (good) {
      const w = res.workspace || {};
      rows.push({ tone: 'ok', icon: 'diagnostic-settings', title: 'Request logs', short: 'Request logs on', setting: good,
        text: 'Diagnostic setting "' + good.name + '" sends ' + catText(good.categories) + ' to Log Analytics workspace ' + (w.name || short(good.workspaceId)) + (good.createdBy ? ', created by ' + good.createdBy + (good.createdAt ? ' ' + PL.local(good.createdAt) : '') : '') + '.' });
      const l = res.logs;
      if (!l) rows.push({ tone: 'warn', icon: 'log-analytics', title: 'Log Analytics', short: 'Workspace', text: 'The workspace could not be read: ' + (w.error || 'unknown error') + '.' });
      else if (l.ok && l.records24h > 0) rows.push({ tone: 'ok', icon: 'log-analytics', title: 'Log Analytics', short: 'Records arriving', text: PL.int(l.records24h) + ' request records of ' + acct + ' in the last 24 hours; the latest arrived ' + ago(l.lastRecordUtc) + '.' });
      else if (l.ok) rows.push({ tone: 'warn', icon: 'log-analytics', title: 'Log Analytics', short: 'No records yet', text: 'No request records of ' + acct + ' in the last 24 hours yet. After a diagnostic setting is created Azure starts sending within minutes (documented: up to 90 minutes); requests made before that are not logged.' });
      else {
        rows.push({ tone: 'bad', icon: 'log-analytics', title: 'Log Analytics', short: 'Logs not readable', text: (l.status === 403 ? 'Your sign-in may not query ' + (w.name || 'the workspace') + ': it needs Log Analytics Reader on the workspace. ' : '') + (l.error || '') });
        problems.push('The request logs in ' + (w.name || 'the workspace') + ' cannot be read with your sign-in' + (l.status === 403 ? ' (it needs Log Analytics Reader on the workspace).' : '.'));
      }
    } else {
      const other = list.length ? ' Existing setting' + (list.length > 1 ? 's' : '') + ': ' + list.map(function (x) { return '"' + x.name + '" \u2192 ' + destText(x); }).join('; ') + '.' : '';
      rows.push({ tone: 'bad', icon: 'diagnostic-settings', title: 'Request logs', short: 'Request logs off', act: 'setup',
        text: 'Off: no diagnostic setting sends the blob service\'s StorageRead and StorageWrite logs to Log Analytics, so Azure keeps no per-request record of the test.' + other + ' This tool does not change Azure settings: your Azure team can turn them on with step 4 of the Azure monitoring set-up (it needs Monitoring Contributor, Contributor or Owner on the storage account).' });
      problems.push('Request logs are off: the report will have Azure Monitor metrics, but no per-request record from Azure.');
    }
    return out();
  }

  function rowActions(acct, r, res, reload) {
    const acts = [];
    if (r.act === 'signin') {
      acts.push(btn('Sign in (az login)', { cls: 'sm', disabled: !(S.azure && S.azure.cliInstalled), onclick: async function () { await api('POST', '/api/azure/login'); toast('A sign-in window opened. Complete it, then press Refresh.', 'info', 8000); } }));
      acts.push(btn('Refresh', { cls: 'sm ghost', icon: 'refresh', onclick: async function () { await refreshAzureStatus(true); reload(); } }));
    }
    if (r.act === 'setup' && S.page !== 'setup') acts.push(h('a', { class: 'btn sm ghost', href: '#/setup' }, 'Show the set-up commands'));
    return acts;
  }

  function evidenceCard(acct, opts) {
    opts = opts || {};
    const card = h('div', { class: 'card ev-card' + (opts.compact ? ' compact' : '') + (opts.cls ? ' ' + opts.cls : '') });
    const body = h('div');
    let open = !opts.compact;
    const load = async function (force) {
      if (!S.azure) await refreshAzureStatus();
      if (!mayTryAzure()) { draw(evidenceModel(acct, null, null), null); return; }
      const cached = freshReadiness(acct);
      if (cached && !force) { draw(evidenceModel(acct, cached, null), cached); return; }
      draw(evidenceModel(acct, null, null), null);
      try { const res = await readiness(acct, force); if (card.isConnected) draw(evidenceModel(acct, res, null), res); }
      catch (e) { if (card.isConnected) draw(evidenceModel(acct, null, e.message), null); }
    };
    const reload = function () { load(true); };
    const draw = function (model, res) {
      PL.clear(card);
      card.appendChild(h('div', { class: 'card-h' },
        h('div', null, h('h2', { class: 'h-ico' }, ico('monitor', 22), 'Azure-side evidence'),
          h('p', { class: 'sub' }, opts.compact ? 'What Azure itself records about each transfer, attached to its report.' : 'What Azure itself records about the test: Azure Monitor metrics and one log record per request. The tool reads them with your Azure sign-in and attaches them to the report. It only reads: it changes nothing in Azure.')),
        h('div', { class: 'actions' }, opts.compact ? btn(open ? 'Less' : 'Details', { cls: 'sm ghost', onclick: function () { open = !open; draw(model, res); } }) : null,
          btn('Check again', { cls: 'sm', icon: 'refresh', onclick: function () { return load(true); } }))));
      card.appendChild(body);
      PL.clear(body);
      if (!open) {
        const acts = [];
        model.rows.forEach(function (r) { if (r.act === 'setup' || r.act === 'signin') rowActions(acct, r, res, reload).forEach(function (b) { acts.push(b); }); });
        body.appendChild(h('div', { class: 'ev-strip' }, model.rows.map(function (r) { return h('span', { class: 'ev-chip ' + (r.tone || ''), title: r.text }, ico(r.icon, 14), r.short || r.title); }), acts));
        return;
      }
      body.appendChild(h('div', { class: 'stack ev-rows' }, model.rows.map(function (r) {
        const acts = rowActions(acct, r, res, reload);
        return h('div', { class: 'check-row ev-row' }, h('i', { class: 'dot ' + (r.tone || '') }), ico(r.icon, 20),
          h('div', { class: 'ev-txt' }, h('b', null, r.title), h('div', { class: 'small muted' }, r.text), acts.length ? h('div', { class: 'actions' }, acts) : null));
      })));
      body.appendChild(h('div', { class: 'ev-foot' },
        chk('Attach Azure Monitor metrics and request logs to every test automatically', S.settings.autoEvidence !== false, function (v) { settingsSave({ autoEvidence: v }); }, 'Metrics about 3 minutes after the test, request logs 5 to 25 minutes after, while this tool is open'),
        res && res.checkedUtc ? h('span', { class: 'small muted' }, 'Checked ' + PL.local(res.checkedUtc)) : null));
    };
    draw(evidenceModel(acct, freshReadiness(acct), null), freshReadiness(acct));
    load(false);
    return card;
  }

  // Before a test on Azure: say which Azure-side evidence will be missing (once per account and session).
  async function evidenceGate(acct) {
    if (!acct || S.evAck[acct]) return true;
    if (!S.azure) await refreshAzureStatus();
    let res = null, err = null;
    if (mayTryAzure()) { try { res = await readiness(acct); } catch (e) { err = e.message; } }
    const model = evidenceModel(acct, res, err);
    if (!model.problems.length) return true;
    const needsSetup = model.rows.some(function (r) { return r.act === 'setup'; });
    return new Promise(function (resolve) {
      modal(function (box, close) {
        const end = function (v) { resolve(v); close(); };
        box.appendChild(h('h2', null, 'Azure-side evidence is incomplete'));
        box.appendChild(h('p', { class: 'muted' }, 'The test runs and is measured on this computer either way. Without the items below, its report cannot show Azure\'s own record of the same requests. This tool does not change Azure settings; your Azure team can fix the set-up with the commands on the Azure monitoring set-up page.'));
        box.appendChild(h('ul', { class: 'small about-ul' }, model.problems.map(function (p) { return h('li', null, p); })));
        box.appendChild(h('div', { class: 'foot' },
          h('button', { type: 'button', class: 'btn', onclick: function () { end(false); } }, 'Cancel'),
          needsSetup ? h('button', { type: 'button', class: 'btn', onclick: function () { end(false); location.hash = '#/setup'; } }, 'Show the set-up commands') : null,
          !signedIn() && S.azure && S.azure.cliInstalled ? h('button', { type: 'button', class: 'btn', onclick: function () { end(false); api('POST', '/api/azure/login').then(function () { toast('A sign-in window opened. Complete it, then start the test again.', 'info', 9000); }); } }, 'Sign in first') : null,
          h('button', { type: 'button', class: 'btn primary', onclick: function () { S.evAck[acct] = true; end(true); } }, 'Start anyway')));
      }, function () { resolve(false); });
    });
  }

  // ---------------------------------------------------------------- collector
  // Seconds after the end of the measurement window. Azure Monitor publishes 1-minute metrics within about 3 minutes;
  // StorageBlobLogs usually arrive within 5-15 minutes. The second metrics pass picks up late minutes.
  const M_DUE = [150, 420], L_DUE = [300, 600, 960, 1500];
  const COLLECT_KEY = 'perflab.collect';
  function collectSave() { try { sessionStorage.setItem(COLLECT_KEY, JSON.stringify(S.collect)); } catch (e) { } }
  function collectRestore() { try { S.collect = JSON.parse(sessionStorage.getItem(COLLECT_KEY) || '[]') || []; } catch (e) { S.collect = []; } }
  function collectItem(id) { return S.collect.find(function (x) { return x.id === id; }) || null; }
  function collectQueue(runId, acct) {
    if (!runId || !acct || S.settings.autoEvidence === false) return;
    S.collect = S.collect.filter(function (x) { return x.id !== runId; });
    S.collect.push({ id: runId, acct: acct, added: Date.now(), end: 0, m: 0, l: 0, mDone: false, lDone: false, rows: 0 });
    collectSave();
    renderNavStatus();
  }
  function dueIn(ms) {
    const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
    return s < 5 ? 'now' : 'in ' + (s >= 60 ? Math.floor(s / 60) + ' min' + (s % 60 ? ' ' + (s % 60) + ' s' : '') : s + ' s');
  }
  function collectText(x) {
    if (!x) return '';
    if (!x.end) return 'Collected automatically when the test has finished.';
    if (!(x.mDone && x.lDone) && !signedIn()) return 'Waiting for an Azure sign-in to collect the Azure evidence.';
    const mt = x.mDone ? (x.mErr ? 'metrics: ' + x.mErr : 'metrics attached') : (x.mGot ? 'metrics attached, final pass ' : 'metrics ') + dueIn(x.end + M_DUE[x.m] * 1000);
    const lt = x.lDone ? (x.lErr ? 'request logs: ' + x.lErr : 'request logs attached (' + PL.int(x.rows) + ' records)') : 'request logs ' + dueIn(x.end + L_DUE[x.l] * 1000) + (x.l ? ' (' + PL.int(x.rows) + ' records so far)' : '');
    return 'Azure evidence is collected automatically: ' + mt + ' \u00b7 ' + lt + '.';
  }
  function collectReady(acct) { const r = freshReadiness(acct) || (S.ready[acct] && S.ready[acct].res); return r && r.account && r.account.ok ? r : null; }
  let collectBusy = false;
  async function collectTick() {
    if (collectBusy || !S.collect.length) return;
    collectBusy = true;
    try {
      const now = Date.now();
      S.collect = S.collect.filter(function (x) { return !(x.mDone && x.lDone) || now - (x.doneAt || now) < 30 * 60000; });
      if (S.collect.some(function (x) { return !x.end; })) {
        const runs = await loadRuns();
        S.collect.forEach(function (x) {
          if (x.end) return;
          const r = runs.find(function (y) { return y.summary.runId === x.id; });
          if (!r) { if (now - x.added > 6 * 3600000) { x.mDone = x.lDone = true; x.doneAt = now; } return; }
          const sm = r.summary, ref = sm.azure || {}, ready = collectReady(x.acct);
          x.end = Date.parse(sm.windowEndUtc || sm.endUtc) || now;
          x.need = sm.requests || 0;
          x.rid = (ready && ready.account.id) || ref.resourceId || resourceId(x.acct);
          x.ws = (ready && ready.workspace && ready.workspace.receivesLogs && ready.workspace.customerId) || ref.workspaceId || S.settings.workspaceCustomerId || '';
          if (sm.target && sm.target.kind && sm.target.kind !== 'azure') { x.mDone = x.lDone = true; x.doneAt = now; }
        });
      }
      if (signedIn()) {
        for (const x of S.collect) {
          if (!x.end) continue;
          if (!x.mDone && Date.now() >= x.end + M_DUE[x.m] * 1000) await collectMetrics(x);
          if (!x.lDone && Date.now() >= x.end + L_DUE[x.l] * 1000) await collectLogs(x);
          if (x.mDone && x.lDone && !x.doneAt) x.doneAt = Date.now();
        }
      }
    } catch (e) { }
    finally { collectBusy = false; collectSave(); renderNavStatus(); }
  }
  async function collectMetrics(x) {
    if (!x.rid) { x.mDone = true; x.mErr = 'the storage account resource ID is unknown (Azure monitoring set-up > Find account)'; return; }
    x.m++;
    try {
      const r = await api('POST', '/api/runs/' + encodeURIComponent(x.id) + '/azure-metrics', { resourceId: x.rid });
      await waitJob(r.jobId);
      const first = !x.mGot;
      x.mGot = true;
      if (x.m >= M_DUE.length) x.mDone = true;
      evidenceArrived(x, first ? 'Azure Monitor metrics attached to ' + x.id : '');
    } catch (e) {
      if (x.m >= M_DUE.length || /AuthorizationFailed|\b40[13]\b|Forbidden/i.test(e.message)) { x.mDone = true; if (!x.mGot) x.mErr = e.message.length > 160 ? e.message.substring(0, 160) + '\u2026' : e.message; }
    }
  }
  async function collectLogs(x) {
    if (!x.ws) { x.lDone = true; x.lErr = 'no Log Analytics workspace (request logs are not set up)'; return; }
    x.l++;
    try {
      const r = await api('POST', '/api/runs/' + encodeURIComponent(x.id) + '/azure-logs', { workspaceId: x.ws, accountName: x.acct });
      const res = await waitJob(r.jobId);
      const before = x.rows;
      x.rows = res.rows || 0;
      if ((x.need && x.rows >= x.need) || x.l >= L_DUE.length) x.lDone = true;
      if (x.rows > before) evidenceArrived(x, x.lDone ? PL.int(x.rows) + ' request records from Azure attached to ' + x.id : '');
    } catch (e) {
      const missing = /Failed to resolve table/i.test(e.message);
      if (x.l >= L_DUE.length || (!missing && /\b40[13]\b|Forbidden|InsufficientAccess/i.test(e.message))) { x.lDone = true; x.lErr = missing ? 'no StorageBlobLogs records in the workspace yet' : (e.message.length > 160 ? e.message.substring(0, 160) + '\u2026' : e.message); }
    }
  }
  // Re-draw the run's page if it is open, keeping the reader's place.
  function evidenceArrived(x, message) {
    if (message) toast(message, 'ok', 6000);
    const id = encodeURIComponent(x.id);
    if (location.hash === '#/results/' + id || location.hash === '#/transfer/' + id) { S.restoreY = window.scrollY; route(); }
  }
  function restoreScroll() { if (S.restoreY) { const y = S.restoreY; S.restoreY = 0; window.scrollTo(0, y); } }

  // =================================================================== Targets
  PAGES.targets = async function () {
    await loadTargets();
    view.appendChild(pageHead('Step 2', 'Storage targets', 'Connect the Azure Blob container under test and, for a like-for-like baseline, the existing on-premises storage through a local path, mapped drive or UNC share. Read access is enough: the tool never writes to either. Secrets stay in the memory of the PowerShell process and are never written to disk or reports.', null, 'storage-account'));
    const grid = h('div', { class: 'grid g2' });
    view.appendChild(grid);
    grid.appendChild(azureTargetCard());
    grid.appendChild(fsTargetCard());
  };

  function azureTargetCard() {
    const s = S.settings, cur = S.targets.azure;
    const f = { label: (cur && cur.label) || s.targetLabel || 'Azure Blob Storage', accountName: (cur && cur.accountName) || s.account || '', container: (cur && cur.container) || s.container || '', endpoint: (cur && cur.endpoint && cur.endpoint !== 'https://' + cur.accountName + '.blob.core.windows.net') ? cur.endpoint : (s.targetEndpoint || ''), authMode: (cur && cur.authMode) || s.targetAuth || 'sharedkey', accountKey: '', sasToken: '', bypassProxy: !!(cur && cur.bypassProxy) };
    const card = h('div', { class: 'card' });
    const secretHost = h('div');
    const probeHost = h('div', { class: 'mt' });
    const renderSecret = function () {
      PL.clear(secretHost);
      if (f.authMode === 'sharedkey') secretHost.appendChild(field('Account key', inp('', function (v) { f.accountKey = v; }, { type: 'password', autocomplete: 'off', placeholder: cur && cur.authMode === 'sharedkey' ? 'configured - enter again to change' : 'key1 or key2' }), 'Kept in the memory of the PowerShell process only.'));
      else if (f.authMode === 'sas') secretHost.appendChild(field('SAS token or container SAS URL', inp('', function (v) { f.sasToken = v; }, { type: 'password', autocomplete: 'off', placeholder: 'sv=...&sp=rl&sig=...' }), 'Needs read and list (rl) on the container. Write permissions are not needed: the tool only reads.'));
      else secretHost.appendChild(h('p', { class: 'small muted' }, 'Uses the Azure CLI / Az PowerShell sign-in on this machine (token for https://storage.azure.com). The identity needs Storage Blob Data Reader on the container: the tool only reads. Tokens are refreshed automatically during long runs.'));
    };
    const authCard = function (value, title, text, iconName) {
      const r = h('input', { type: 'radio', name: 'auth', value: value, checked: f.authMode === value ? true : null });
      r.addEventListener('change', function () { f.authMode = value; renderSecret(); });
      return h('label', { class: 'radio-card' }, r, ico(iconName, 22), h('div', null, h('b', null, title), h('span', null, text)));
    };
    card.appendChild(h('div', { class: 'card-h' }, h('div', { class: 'card-h-ico' }, h('span', { class: 'tx-ico cloud' }, ico('storage-account', 24, 'Azure Storage account')), h('div', null, h('h2', null, 'Azure Blob Storage'), h('p', { class: 'sub' }, 'The storage account and container to evaluate.'))), cur ? tag('configured', 'ok') : tag('not configured')));
    card.appendChild(h('div', { class: 'form cols2' },
      field('Storage account', inp(f.accountName, function (v) { f.accountName = v.trim().toLowerCase(); })),
      field('Container', inp(f.container, function (v) { f.container = v.trim().toLowerCase(); })),
      field('Blob endpoint (optional)', inp(f.endpoint, function (v) { f.endpoint = v.trim(); }, { placeholder: 'https://<account>.blob.core.windows.net' }), 'Leave empty for the public endpoint name; private endpoints use the same name with private DNS.', 'span2'),
      field('Label', inp(f.label, function (v) { f.label = v; }), null, 'span2')));
    card.appendChild(h('div', { class: 'lbl mt' }, 'Authorization'));
    card.appendChild(h('div', { class: 'radio-row mt' }, authCard('sharedkey', 'Account key', 'Shared Key (access key)', 'access-key'), authCard('sas', 'SAS token', 'scoped and time-limited', 'sas'), authCard('bearer', 'Microsoft Entra ID', 'az login / Connect-AzAccount', 'entra-users')));
    card.appendChild(h('div', { class: 'mt' }, secretHost));
    renderSecret();
    card.appendChild(h('div', { class: 'mt' }, chk('Bypass the system proxy', f.bypassProxy, function (v) { f.bypassProxy = v; }, 'Use only if the application also connects directly; the report records which path was used.')));
    card.appendChild(h('div', { class: 'actions mt' },
      btn('Save and test connection', { cls: 'primary', icon: 'check', onclick: async function () {
        const body = Object.assign({}, f);
        if (cur && f.authMode === cur.authMode && f.authMode !== 'bearer' && !f.accountKey && !f.sasToken) throw new Error('Enter the ' + (f.authMode === 'sas' ? 'SAS token' : 'account key') + ' again (secrets are not kept in the browser).');
        S.targets = await api('POST', '/api/targets/azure', body);
        settingsSave({ account: f.accountName, container: f.container, targetEndpoint: f.endpoint, targetAuth: f.authMode, targetLabel: f.label });
        renderNavStatus();
        await testTarget('azure', probeHost);
      } }),
      cur ? btn('Test again', { icon: 'refresh', onclick: function () { return testTarget('azure', probeHost); } }) : null,
      cur ? btn('Clear', { cls: 'ghost', onclick: async function () { S.targets = await api('POST', '/api/targets/clear', { kind: 'azure' }); S.probe.azure = null; route(); } }) : null));
    if (S.probe.azure) probeHost.appendChild(probeView(S.probe.azure));
    card.appendChild(probeHost);
    return card;
  }

  function fsTargetCard() {
    const s = S.settings, cur = S.targets.fs;
    const f = { label: (cur && cur.label) || s.fsLabel || 'On-premises storage', fsPath: (cur && cur.fsPath) || s.fsPath || '' };
    const card = h('div', { class: 'card' });
    const probeHost = h('div', { class: 'mt' });
    const pathInput = inp(f.fsPath, function (v) { f.fsPath = v; }, { placeholder: '\\\\fileserver\\share\\perftest  or  E:\\PerfTest' });
    card.appendChild(h('div', { class: 'card-h' }, h('div', { class: 'card-h-ico' }, h('span', { class: 'tx-ico onprem' }, ico('file-share', 24)), h('div', null, h('h2', null, 'On-premises storage (baseline)'), h('p', { class: 'sub' }, 'A folder on the volume or share your servers use today. The tool only reads files there: it never writes, changes or deletes anything.'))), cur ? tag('configured', 'ok') : tag('optional')));
    card.appendChild(h('div', { class: 'form' },
      field('Folder path', h('div', { style: { display: 'flex', gap: '8px' } }, pathInput, btn('Browse', { icon: 'folder', onclick: function () { return pickFolder(f.fsPath, function (p) { f.fsPath = p; pathInput.value = p; }); } })), 'Choose the files to read on the Test files page (Local / on-premises files). Nothing is created or deleted here.'),
      field('Label', inp(f.label, function (v) { f.label = v; }))));
    card.appendChild(h('div', { class: 'actions mt' },
      btn('Save and test access', { cls: 'primary', icon: 'check', onclick: async function () {
        S.targets = await api('POST', '/api/targets/fs', f);
        settingsSave({ fsPath: f.fsPath, fsLabel: f.label });
        renderNavStatus();
        await testTarget('fs', probeHost);
      } }),
      cur ? btn('Clear', { cls: 'ghost', onclick: async function () { S.targets = await api('POST', '/api/targets/clear', { kind: 'fs' }); S.probe.fs = null; route(); } }) : null));
    card.appendChild(R.note('Shared storage caveat: arrays and file servers usually serve other workloads at the same time, so results are indicative of what this client experiences during the test window. Files read moments earlier can be served from cache; the first iteration of a run is the closest to a cold read.', 'info'));
    if (S.probe.fs) probeHost.appendChild(probeView(S.probe.fs));
    card.appendChild(probeHost);
    return card;
  }

  async function testTarget(kind, host) {
    PL.clear(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    host.appendChild(h('p', { class: 'small muted' }, 'Probing DNS, TCP, TLS, HTTP round trips, clock offset and read access (nothing is written)...'));
    try {
      const r = await api('POST', '/api/targets/test', { kind: kind });
      const res = await waitJob(r.jobId);
      S.probe[kind] = res;
      PL.clear(host);
      host.appendChild(probeView(res));
      const bad = (res.permissions || []).filter(function (p) { return !p.ok; });
      toast(bad.length ? bad.length + ' permission check(s) failed' : 'Connection verified', bad.length ? 'warn' : 'ok');
    } catch (e) { PL.clear(host); host.appendChild(R.note(e.message, 'bad')); throw e; }
  }

  function probeView(p) {
    const tcp = PL.dist(p.tcpMs || []), http = PL.dist(p.httpMs || []);
    const box = h('div', { class: 'stack' });
    box.appendChild(R.kv([
      ['Target', p.target],
      p.addresses && p.addresses.length ? ['Resolves to', p.addresses.join(', ') + (p.addressClass ? ' (' + p.addressClass + ')' : '')] : null,
      p.proxy ? ['Proxy', p.proxy] : null,
      p.fsKind ? ['Volume', p.fsKind + (p.fsFreeBytes >= 0 ? ' \u00b7 ' + PL.bytes(p.fsFreeBytes) + ' free' : '')] : null,
      tcp ? ['TCP connect', PL.ms(tcp.min) + ' best \u00b7 ' + PL.ms(tcp.p50) + ' median (port ' + p.port + ')'] : null,
      p.tlsMs >= 0 ? ['TLS', PL.ms(p.tlsMs) + ' \u00b7 ' + R.tlsLabel(p.tlsProtocol) + ' \u00b7 ' + (p.tlsCipher || '')] : null,
      http ? ['HTTP round trip', PL.ms(http.min) + ' best \u00b7 ' + PL.ms(http.p50) + ' median \u00b7 ' + PL.ms(http.p95) + ' p95'] : null,
      p.clockUncertaintyMs >= 0 || p.ntpError ? ['Clock vs UTC', R.clockText(p)] : null,
      p.nicName ? ['Adapter', p.nicName + (p.nicSpeedBps ? ' (' + PL.num(p.nicSpeedBps / 1e6, 0) + ' Mbit/s)' : '')] : null
    ].filter(Boolean)));
    if ((p.permissions || []).length) box.appendChild(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Check'), h('th', null, 'Result'), h('th', { class: 'num' }, 'Time'), h('th', null, 'Detail'))),
      h('tbody', null, p.permissions.map(function (c) { return h('tr', null, h('td', null, c.check), h('td', null, c.ok ? tag('pass', 'ok') : tag('fail', 'bad')), h('td', { class: 'num' }, PL.ms(c.ms)), h('td', { class: 'small muted' }, c.detail || '')); })))));
    (p.notes || []).forEach(function (n) { box.appendChild(R.note(n, /fail|timed out|not /i.test(n) ? 'warn' : 'info')); });
    return box;
  }

  function pickFolder(start, done) {
    return new Promise(function (resolve) {
      modal(function (box, close) {
        let path = start || '';
        const list = h('div');
        const pathEl = h('div', { class: 'mono small muted' });
        const load = async function (p) {
          try {
            const r = await api('POST', '/api/files/list', { path: p, max: 1 });
            path = r.path || '';
            pathEl.textContent = path || 'This computer';
            PL.clear(list);
            if (r.parent !== undefined && path) list.appendChild(h('button', { type: 'button', class: 'dir', onclick: function () { load(r.parent); } }, icon('up'), h('span', null, '.. (up)')));
            (r.dirs || []).forEach(function (d) { list.appendChild(h('button', { type: 'button', class: 'dir', title: d.path, onclick: function () { load(d.path); } }, icon('folder'), h('span', null, d.name))); });
            if (!(r.dirs || []).length) list.appendChild(h('p', { class: 'small muted' }, 'No sub-folders.'));
          } catch (e) { toast(e.message, 'bad'); }
        };
        const manual = inp(start || '', function () { });
        box.appendChild(h('h2', null, 'Choose a folder'));
        box.appendChild(h('div', { style: { display: 'flex', gap: '8px' } }, manual, btn('Go', { onclick: function () { return load(manual.value); } })));
        box.appendChild(h('div', { class: 'mt' }, pathEl));
        box.appendChild(h('div', { class: 'dirlist', style: { maxHeight: '320px', overflow: 'auto' } }, list));
        box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: function () { close(); resolve(); } }, 'Cancel'),
          h('button', { type: 'button', class: 'btn primary', onclick: function () { if (path) done(path); close(); resolve(); } }, 'Use this folder')));
        load(start || '');
      });
    });
  }

  // =================================================================== Test files
  PAGES.data = async function () {
    view.appendChild(pageHead('Step 3', 'Test files', 'Choose what the tests read: blobs that are already in the Azure container and, for the on-premises baseline, files on the share. The tool only reads them; nothing is uploaded, created or deleted.', null, 'files'));
    const tabs = h('div', { class: 'tabs' });
    [['blobs', 'Blobs in Azure', 'blob'], ['local', 'On-premises files (baseline)', 'computer']].forEach(function (t) {
      tabs.appendChild(h('button', { type: 'button', class: 'tab' + (S.dataTab === t[0] ? ' active' : ''), onclick: function () { S.dataTab = t[0]; route(); } }, ico(t[2], 16), t[1]));
    });
    view.appendChild(tabs);
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    const main = h('div');
    grid.appendChild(main);
    grid.appendChild(basketCard());
    if (S.dataTab === 'local') main.appendChild(await localCard());
    else main.appendChild(await blobsCard());
  };

  function sizeChips(items, state, onchange) {
    const counts = { all: items.length };
    items.forEach(function (it) { const b = PL.bucketOf(it.size).id; counts[b] = (counts[b] || 0) + 1; });
    return h('div', { class: 'chips' }, [['all', 'All sizes']].concat(PL.buckets.map(function (b) { return [b.id, b.label]; })).map(function (c) {
      return h('button', { type: 'button', class: 'chip' + (state.bucket === c[0] ? ' active' : ''), onclick: function () { state.bucket = c[0]; onchange(); } }, c[1], h('b', null, String(counts[c[0]] || 0)));
    }));
  }

  async function localCard() {
    const fb = S.fb;
    const card = h('div', { class: 'card' });
    const body = h('div');
    const pathInput = inp(fb.path, function (v) { fb.pathDraft = v; }, { placeholder: 'D:\\Samples  or  \\\\server\\share\\folder' });
    const load = async function (p) {
      try {
        fb.data = await api('POST', '/api/files/list', { path: p, recursive: fb.recursive, max: 5000 });
        fb.path = fb.data.path || '';
        pathInput.value = fb.path;
        render();
      } catch (e) { toast(e.message, 'bad'); }
    };
    const render = function () {
      PL.clear(body);
      const d = fb.data || { dirs: [], files: [] };
      const crumbs = h('div', { class: 'crumbs' }, h('button', { type: 'button', onclick: function () { load(''); } }, 'This computer'));
      if (fb.path) {
        const parts = fb.path.replace(/\\+$/, '').split('\\');
        let acc = '';
        parts.forEach(function (p, i) {
          acc = i === 0 ? (p.length === 0 ? '\\\\' : p + '\\') : acc + (acc.slice(-1) === '\\' ? '' : '\\') + p;
          if (p === '') return;
          const target = acc;
          crumbs.appendChild(h('span', { class: 'sep' }, '\u203a'));
          crumbs.appendChild(h('button', { type: 'button', onclick: function () { load(target); } }, p));
        });
      }
      body.appendChild(crumbs);
      if (d.dirs && d.dirs.length) body.appendChild(h('div', { class: 'dirlist' }, d.dirs.slice(0, 300).map(function (x) {
        return h('button', { type: 'button', class: 'dir', title: x.path, onclick: function () { load(x.path); } }, icon('folder'), h('span', null, x.name + (x.free !== undefined ? ' \u00b7 ' + PL.bytes(x.free) + ' free' : '')));
      })));
      const files = (d.files || []).filter(function (f) { return (fb.bucket === 'all' || PL.bucketOf(f.size).id === fb.bucket) && (!fb.search || f.name.toLowerCase().indexOf(fb.search.toLowerCase()) >= 0); });
      if (!(d.files || []).length) { body.appendChild(h('p', { class: 'empty' }, fb.path ? 'No files in this folder' + (fb.recursive ? ' or its sub-folders.' : '. Tick "Include sub-folders" to search deeper.') : 'Choose a drive or type a folder path.')); return; }
      const search = inp(fb.search, function (v) { fb.search = v; clearTimeout(fb._t); fb._t = setTimeout(render, 250); }, { type: 'search', placeholder: 'Filter by name' });
      body.appendChild(h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', margin: '10px 0' } }, sizeChips(d.files, fb, render), h('div', { style: { flex: '1', minWidth: '180px' } }, search)));
      const allSel = files.length && files.every(function (f) { return S.sel.files.has(f.path); });
      const head = h('input', { type: 'checkbox', checked: allSel ? true : null, title: 'Select all shown' });
      head.addEventListener('change', function () { files.forEach(function (f) { if (head.checked) S.sel.files.set(f.path, f); else S.sel.files.delete(f.path); }); render(); refreshBasket(); });
      const rows = files.slice(0, 1500).map(function (f) {
        const cb = h('input', { type: 'checkbox', checked: S.sel.files.has(f.path) ? true : null });
        const tr = h('tr', { class: S.sel.files.has(f.path) ? 'sel' : '' }, h('td', null, cb), h('td', { class: 'ell', title: f.path }, fb.recursive ? f.rel : f.name), h('td', { class: 'num' }, PL.bytes(f.size)), h('td', null, PL.bucketOf(f.size).label), h('td', { class: 'small muted' }, PL.local(f.modified, false)));
        cb.addEventListener('change', function () { if (cb.checked) S.sel.files.set(f.path, f); else S.sel.files.delete(f.path); tr.className = cb.checked ? 'sel' : ''; refreshBasket(); });
        return tr;
      });
      body.appendChild(h('div', { class: 'tbl-wrap', style: { maxHeight: '520px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, head), h('th', null, 'File'), h('th', { class: 'num' }, 'Size'), h('th', null, 'Size band'), h('th', null, 'Modified'))), h('tbody', null, rows))));
      body.appendChild(h('p', { class: 'small muted' }, files.length + ' shown of ' + (d.fileCount || d.files.length) + ' file(s), ' + PL.bytes(d.totalBytes) + ' in this ' + (fb.recursive ? 'tree' : 'folder') + (d.truncated ? ' (listing truncated at 5,000 files)' : '') + (files.length > 1500 ? '; first 1,500 rows displayed' : '')));
    };
    card.appendChild(h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
      h('div', { style: { flex: '1', minWidth: '260px' } }, pathInput),
      btn('Open', { cls: 'primary', onclick: function () { return load(fb.pathDraft !== undefined ? fb.pathDraft : pathInput.value); } }),
      btn('Up', { icon: 'up', onclick: function () { return load(fb.data && fb.data.parent !== undefined ? fb.data.parent : ''); } })));
    card.appendChild(h('div', { class: 'mt' }, chk('Include sub-folders', fb.recursive, function (v) { fb.recursive = v; load(fb.path); })));
    card.appendChild(body);
    if (!fb.data) await load(fb.path || S.settings.lastFolder || ''); else render();
    return card;
  }

  async function blobsCard() {
    const bb = S.bb;
    const card = h('div', { class: 'card' });
    if (!S.targets.azure) { card.appendChild(R.note('Configure the Azure target first (step 2).', 'warn')); return card; }
    const body = h('div');
    const prefixInput = inp(bb.prefix, function (v) { bb.prefix = v; }, { placeholder: 'perflab/  (or any folder prefix)' });
    const load = async function () {
      const r = await api('POST', '/api/blobs/list', { prefix: bb.prefix, max: 20000 });
      const res = await waitJob(r.jobId);
      bb.blobs = res.blobs || []; bb.loaded = true; bb.truncated = res.truncated;
      render();
    };
    const render = function () {
      PL.clear(body);
      if (!bb.loaded) { body.appendChild(h('p', { class: 'empty' }, 'List the container to choose the blobs the tests read.')); return; }
      const runs = {};
      bb.blobs.forEach(function (b) { const m = b.name.match(/^[^/]+\/(\d{8}-\d{6}-[a-z0-9]+-[0-9a-f]{4})\//); if (m) runs[m[1]] = (runs[m[1]] || 0) + 1; });
      const runKeys = Object.keys(runs).sort().reverse();
      if (runKeys.length) body.appendChild(h('div', { class: 'mt' }, h('div', { class: 'lbl' }, 'Blob sets of earlier runs'), h('div', { class: 'chips mt' }, runKeys.slice(0, 12).map(function (k) {
        return h('button', { type: 'button', class: 'chip', title: 'Select every blob of run ' + k, onclick: function () { bb.blobs.forEach(function (b) { if (b.name.indexOf('/' + k + '/') > 0 && b.name.indexOf('/pool/') < 0 && b.name.indexOf('/small/') < 0) S.sel.blobs.set(b.name, b); }); render(); refreshBasket(); } }, k, h('b', null, String(runs[k])));
      }))));
      const list = bb.blobs.filter(function (b) { return (bb.bucket === 'all' || PL.bucketOf(b.size).id === bb.bucket) && (!bb.search || b.name.toLowerCase().indexOf(bb.search.toLowerCase()) >= 0); });
      const search = inp(bb.search, function (v) { bb.search = v; clearTimeout(bb._t); bb._t = setTimeout(render, 250); }, { type: 'search', placeholder: 'Filter by name' });
      body.appendChild(h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', margin: '12px 0' } }, sizeChips(bb.blobs, bb, render), h('div', { style: { flex: '1', minWidth: '180px' } }, search)));
      const allSel = list.length && list.every(function (b) { return S.sel.blobs.has(b.name); });
      const head = h('input', { type: 'checkbox', checked: allSel ? true : null });
      head.addEventListener('change', function () { list.forEach(function (b) { if (head.checked) S.sel.blobs.set(b.name, b); else S.sel.blobs.delete(b.name); }); render(); refreshBasket(); });
      body.appendChild(h('div', { class: 'tbl-wrap', style: { maxHeight: '520px' } }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, h('th', null, head), h('th', null, 'Blob'), h('th', { class: 'num' }, 'Size'), h('th', null, 'Last modified'), h('th', null, 'SHA-256'))),
        h('tbody', null, list.slice(0, 1500).map(function (b) {
          const cb = h('input', { type: 'checkbox', checked: S.sel.blobs.has(b.name) ? true : null });
          cb.addEventListener('change', function () { if (cb.checked) S.sel.blobs.set(b.name, b); else S.sel.blobs.delete(b.name); refreshBasket(); });
          return h('tr', null, h('td', null, cb), h('td', { class: 'ell mono', title: b.name }, b.name), h('td', { class: 'num' }, PL.bytes(b.size)), h('td', { class: 'small muted' }, b.lastModified || ''), h('td', null, b.sha256 ? tag('reference', 'ok') : tag('none')));
        })))));
      body.appendChild(h('p', { class: 'small muted' }, list.length + ' shown of ' + bb.blobs.length + ' blob(s)' + (bb.truncated ? ' (listing stopped at 20,000)' : '') + '. Blobs with a SHA-256 reference (sha256 metadata) are verified end to end when they are read; the others are timed without a content check.'));
    };
    card.appendChild(h('h2', null, 'Blobs in ' + S.targets.azure.accountName + ' / ' + S.targets.azure.container));
    card.appendChild(h('div', { style: { display: 'flex', gap: '8px', marginTop: '10px' } }, h('div', { style: { flex: 1 } }, prefixInput), btn('List blobs', { cls: 'primary', icon: 'refresh', onclick: load })));
    card.appendChild(body);
    render();
    return card;
  }

  let basketEl = null;
  function persistSel() {
    try {
      sessionStorage.setItem('perflab.sel', JSON.stringify({ files: Array.from(S.sel.files.values()), blobs: Array.from(S.sel.blobs.values()) }));
    } catch (e) { }
  }
  function restoreSel() {
    try {
      const v = JSON.parse(sessionStorage.getItem('perflab.sel') || 'null');
      if (!v) return;
      (v.files || []).forEach(function (f) { S.sel.files.set(f.path, f); });
      (v.blobs || []).forEach(function (b) { S.sel.blobs.set(b.name, b); });
    } catch (e) { }
  }
  function basketCard() {
    basketEl = h('div', { class: 'card basket' });
    renderBasket();
    return basketEl;
  }
  function refreshBasket() {
    persistSel();
    if (!basketEl || !basketEl.isConnected) return;
    renderBasket();
  }
  function renderBasket() {
    PL.clear(basketEl);
    const part = function (title, items, clear, note) {
      const total = PL.sum(items, function (x) { return x.size || 0; });
      const byB = PL.groupBy(items, function (x) { return PL.bucketOf(x.size || 0).id; });
      const max = Math.max.apply(null, PL.buckets.map(function (b) { return (byB[b.id] || []).length; }).concat([1]));
      return h('div', null, h('div', { class: 'lbl' }, title), h('div', { class: 'big' }, items.length + ' ', h('span', { class: 'muted', style: { fontSize: '14px', fontWeight: 500 } }, 'files \u00b7 ' + PL.bytes(total))),
        items.length ? h('div', { class: 'bar-list' }, PL.buckets.map(function (b) {
          const n = (byB[b.id] || []).length;
          return h('div', { class: 'bar-row' }, h('span', { class: 'muted' }, b.label), h('div', { class: 'track' }, h('div', { class: 'fill', style: { width: (100 * n / max) + '%' } })), h('span', { class: 'right' }, String(n)));
        })) : h('p', { class: 'small muted' }, note),
        items.length ? h('button', { type: 'button', class: 'btn ghost sm mt', onclick: function () { clear(); route(); } }, 'Clear selection') : null);
    };
    basketEl.appendChild(h('h2', null, 'Selected for testing'));
    basketEl.appendChild(part('On-premises files (read for the baseline)', Array.from(S.sel.files.values()), function () { S.sel.files.clear(); }, 'Tick files under "On-premises files" to compare with the on-premises storage.'));
    basketEl.appendChild(h('hr', { class: 'sep' }));
    basketEl.appendChild(part('Blobs in Azure (read by the tests)', Array.from(S.sel.blobs.values()), function () { S.sel.blobs.clear(); }, 'List the container in "Blobs in Azure".'));
    basketEl.appendChild(h('a', { class: 'btn primary mt', href: '#/run', style: { width: '100%' } }, icon('play'), 'Configure a test'));
  }

  // =================================================================== Run a test
  PAGES.run = async function () {
    if (!S.rf) S.rf = Object.assign({}, RUN_DEFAULTS, { operator: S.settings.operator || '', clientLocation: S.settings.clientLocation || '' });
    const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
    if (st.active || (st.finished && S.live && S.live.runId === st.runId && !S.live.dismissed)) { renderLive(st); return; }
    renderRunForm();
  };

  // Every field a test type changes is reset first, so no setting leaks from the type selected before.
  const TYPE_FIELDS = ['concurrency', 'iterations', 'rangeThresholdMiB', 'rangeParallel', 'align', 'durationSec'];
  function applyTypeDefaults(type) {
    const rf = S.rf;
    rf.type = type;
    rf.name = '';
    TYPE_FIELDS.forEach(function (k) { rf[k] = RUN_DEFAULTS[k]; });
    // Sweeps run one iteration per setting; waiting for each minute boundary would add up to a minute per setting.
    rf.align = type !== 'SINGLE' && !SWEEPS[type];
    if (type === 'TC3') rf.concurrency = 1;
    else if (type === 'SINGLE') { rf.concurrency = 1; rf.iterations = 5; }
    else if (type === 'THR') { rf.concurrency = 8; rf.rangeThresholdMiB = 64; rf.rangeParallel = 8; }
    else if (type === 'IOPSCALE') rf.durationSec = 15;
  }

  // Read-only: every test reads the selected blobs (or, for the on-premises baseline, the selected files on the share).
  function buildPlan() {
    const rf = S.rf;
    const isFs = rf.target === 'fs';
    const src = isFs ? Array.from(S.sel.files.values()) : Array.from(S.sel.blobs.values());
    const down = function (b) { return isFs ? { op: 'download', path: b.path, size: b.size, name: b.name } : { op: 'download', blob: b.name, size: b.size, name: short(b.name) }; };
    const total = function (list) { return PL.bytes(PL.sum(list, function (f) { return f.size || 0; })); };
    let vus = [], mode = 'files', err = null, label = '';
    if (!src.length) err = isFs ? 'Select the files on the on-premises share to read (Test files > On-premises files).' : 'Select the blobs to read (Test files > Blobs in Azure).';
    if (rf.type === 'TC2' || rf.type === 'THR' || rf.type === 'SCALE') {
      vus = [{ name: 'User 1', concurrency: rf.concurrency, items: src.map(down) }];
      label = src.length + ' files, ' + total(src);
    } else if (rf.type === 'TC3') {
      const readers = rf.vus.filter(function (v) { return v.role !== 'large'; }).length || 1;
      const largest = src.slice().sort(function (a, b) { return (b.size || 0) - (a.size || 0); })[0];
      let k = 0;
      vus = rf.vus.map(function (v, i) {
        let items = [];
        if (v.role === 'large') { if (largest) items = [down(largest)]; }
        else { const mine = k++; items = src.filter(function (f, j) { return j % readers === mine; }).map(down); }
        return { name: 'User ' + (i + 1) + ' (' + (v.role === 'large' ? 'large document' : 'downloads') + ')', concurrency: v.concurrency || 1, items: items };
      }).filter(function (v) { return v.items.length; });
      if (!err && vus.length < 2) err = 'TC3 needs at least two users with work: select two or more ' + (isFs ? 'files' : 'blobs') + ', or add a "Large document" user.';
      label = vus.length + ' users';
    } else if (rf.type === 'SINGLE') {
      const pick = src.find(function (f) { return (f.path || f.name) === rf.singleFile; }) || src[0];
      if (pick) vus = [{ name: 'User 1', concurrency: 1, items: [down(pick)] }];
      label = pick ? short(pick.name || pick.path) + ' x ' + rf.iterations : '';
    } else if (rf.type === 'LAT') {
      mode = 'latency';
      vus = [{ name: 'Read set', concurrency: 1, items: src.map(down) }];
      label = rf.opsCount + ' x ' + rf.objectKiB + ' KiB';
    } else if (rf.type === 'IOPS' || rf.type === 'IOPSCALE') {
      mode = 'iops';
      vus = [{ name: 'Read set', concurrency: 1, items: src.map(down) }];
      label = rf.type === 'IOPS' ? rf.durationSec + ' s, ' + rf.iopsConcurrency + ' workers, ' + rf.objectKiB + ' KiB' : rf.durationSec + ' s per setting, ' + rf.objectKiB + ' KiB';
    }
    const swd = SWEEPS[rf.type], levels = swd ? parseLevels(rf[swd.key], swd) : [];
    if (swd && levels.length < 2) err = err || 'Enter at least two different settings to compare, separated by commas (for example 1, 2, 4, 8).';
    const t = TYPES.find(function (x) { return x.id === rf.type; }) || TYPES[0];
    const plan = {
      name: rf.name || (t.tc + ' - ' + t.title + (isFs ? ' (on-prem)' : '') + (swd && levels.length ? ' - ' + levels.join(', ') + ' ' + swd.unit : '') + (label ? ' - ' + label : '')), testCase: t.tc, description: t.text, target: rf.target, mode: mode,
      vus: vus, iterations: swd ? levels.length : rf.iterations, pauseSec: rf.pauseSec, align: rf.align, warmup: rf.warmup,
      rangeThresholdMiB: rf.rangeThresholdMiB, rangeMiB: rf.rangeMiB, rangeParallel: rf.rangeParallel, retries: rf.retries,
      timeoutSec: rf.timeoutSec, verify: rf.verify, durationSec: rf.durationSec, objectKiB: rf.objectKiB, concurrency: rf.iopsConcurrency,
      opsCount: rf.opsCount, operator: rf.operator, clientLocation: rf.clientLocation, notes: rf.notes, customer: S.settings.customer || '',
      azureResourceId: isFs ? '' : resourceId(S.targets.azure && S.targets.azure.accountName), workspaceId: isFs ? '' : (S.settings.workspaceCustomerId || '')
    };
    if (swd) { plan.sweep = swd.sweep; plan.sweepValues = levels; }
    Object.assign(plan, planExtras());
    return { plan: plan, err: err, levels: levels, sweep: swd };
  }

  function renderRunForm() {
    const rf = S.rf;
    PL.clear(view);
    view.appendChild(pageHead('Step 4', 'Run a test', 'Pick a test, a target and the parameters. Every test only reads: blobs already in the container, or files on the on-premises share, into memory. Every request is timed and logged with its own client request ID; each iteration starts on a UTC minute boundary so it is easy to find in Azure Monitor\'s 1-minute data, and the report reconciles every request with Azure Monitor and the storage logs.', null, 'run'));
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    const left = h('div', { class: 'stack' }), right = h('div', { class: 'stack' });
    grid.appendChild(left); grid.appendChild(right);
    const rerender = function () { renderRunForm(); };
    const typeButton = function (t) {
      return h('button', { type: 'button', class: 'type' + (rf.type === t.id ? ' active' : ''), onclick: function () { applyTypeDefaults(t.id); rerender(); } },
        h('span', { class: 'tc' }, tag(t.tc, rf.type === t.id ? 'info' : '')), h('b', null, t.title), h('span', null, t.text));
    };

    left.appendChild(h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Test type'), h('p', { class: 'sub' }, 'TC2 and TC3 cover the usual document workloads; the others give the throughput, latency and IOPS figures to compare with on-premises storage. Advanced tests repeat one read workload at several settings and recommend the best one.')),
      h('div', { class: 'seg' }, [['azure', 'Azure Blob', 'storage-account'], ['fs', 'On-premises (file share)', 'file-share']].map(function (o) {
        return h('button', { type: 'button', class: rf.target === o[0] ? 'active' : '', onclick: function () { rf.target = o[0]; rerender(); } }, ico(o[2], 16), o[1]);
      }))),
      h('div', { class: 'types-h' }, h('b', null, 'Standard tests'), h('span', null, 'one read workload, measured as it runs')),
      h('div', { class: 'types' }, TYPES.filter(function (t) { return !t.adv; }).map(typeButton)),
      h('div', { class: 'types-h' }, h('b', null, 'Advanced tests'), h('span', null, 'one read workload at several settings: the report charts the scaling and recommends a setting')),
      h('div', { class: 'types adv' }, TYPES.filter(function (t) { return t.adv; }).map(typeButton))));

    const scope = h('div', { class: 'card' }, h('h2', null, 'Scope'));
    const isFs = rf.target === 'fs';
    const src = isFs ? Array.from(S.sel.files.values()) : Array.from(S.sel.blobs.values());
    const tgt = isFs ? S.targets.fs : S.targets.azure;
    if (!tgt) scope.appendChild(R.note('The ' + (isFs ? 'on-premises' : 'Azure') + ' target is not configured. Go to Storage targets (step 2).', 'warn'));
    else scope.appendChild(h('p', { class: 'small muted' }, 'Target: ', h('b', null, isFs ? tgt.fsPath : tgt.accountName + ' / ' + tgt.container), isFs ? '' : ' (' + tgt.authMode + ')'));
    scope.appendChild(h('div', { class: 'mt' }, h('b', null, src.length + ' ' + (isFs ? 'file(s)' : 'blob(s)') + ' selected to read'), ' \u00b7 ' + PL.bytes(PL.sum(src, function (x) { return x.size || 0; })), ' \u00b7 ', h('a', { href: '#/data' }, 'change selection')));
    if (isFs) scope.appendChild(h('p', { class: 'small muted' }, 'For the on-premises baseline, select files that already exist on the share (Test files > On-premises files). They are only read.'));
    if (rf.type === 'SINGLE' && src.length) scope.appendChild(field('File', sel(src.map(function (x) { return [x.path || x.name, x.name ? short(x.name) + ' (' + PL.bytes(x.size) + ')' : x.path]; }), rf.singleFile, function (v) { rf.singleFile = v; }), null, 'mt'));
    if (rf.type === 'TC3') {
      scope.appendChild(h('p', { class: 'small muted' }, 'Each user works through its own list one download at a time (like a person), and all users run at the same time. The selected ' + (isFs ? 'files' : 'blobs') + ' are shared out between the "Downloads" users; a "Large document" user reads the largest selected one.'));
      const tbl = h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'User'), h('th', null, 'Role'), h('th', null, 'Parallel transfers'), h('th', null, ''))));
      const tb = h('tbody');
      rf.vus.forEach(function (v, i) {
        if (v.role !== 'large') v.role = 'download';
        tb.appendChild(h('tr', null, h('td', null, 'User ' + (i + 1)),
          h('td', null, sel([['download', 'Downloads'], ['large', 'Large document (the largest selected)']], v.role, function (x) { v.role = x; })),
          h('td', { style: { width: '150px' } }, num(v.concurrency, function (x) { v.concurrency = x; }, 1, 16)),
          h('td', null, rf.vus.length > 2 ? h('button', { type: 'button', class: 'btn ghost sm', onclick: function () { rf.vus.splice(i, 1); rerender(); } }, 'Remove') : null)));
      });
      tbl.appendChild(tb);
      scope.appendChild(h('div', { class: 'tbl-wrap mt' }, tbl));
      if (rf.vus.length < 8) scope.appendChild(h('button', { type: 'button', class: 'btn sm mt', onclick: function () { rf.vus.push({ role: 'download', concurrency: 1 }); rerender(); } }, '+ Add user'));
    } else if (rf.type === 'LAT') {
      scope.appendChild(h('div', { class: 'form cols2 mt' },
        field('Read size (KiB)', num(rf.objectKiB, function (v) { rf.objectKiB = v; }, 1, 65536), 'Each small read takes this many bytes (or the whole file, if smaller) at a random 4 KiB-aligned offset'),
        field('Operations of each kind', num(rf.opsCount, function (v) { rf.opsCount = v; }, 10, 100000), 'Property reads first, then the same number of small reads, one at a time')));
    } else if (rf.type === 'IOPS') {
      scope.appendChild(h('div', { class: 'form cols3 mt' },
        field('Read size (KiB)', num(rf.objectKiB, function (v) { rf.objectKiB = v; }, 1, 65536), 'From a random 4 KiB-aligned offset of a selected file'),
        field('Duration (seconds)', num(rf.durationSec, function (v) { rf.durationSec = v; }, 5, 3600)),
        field('Parallel workers', num(rf.iopsConcurrency, function (v) { rf.iopsConcurrency = v; }, 1, 512))));
    } else if (SWEEPS[rf.type]) {
      const swd = SWEEPS[rf.type];
      if (rf.type === 'IOPSCALE') scope.appendChild(h('div', { class: 'form cols2 mt' },
        field('Read size (KiB)', num(rf.objectKiB, function (v) { rf.objectKiB = v; }, 1, 65536), 'From a random 4 KiB-aligned offset of a selected file'),
        field('Duration per setting (seconds)', num(rf.durationSec, function (v) { rf.durationSec = v; }, 5, 3600))));
      const chips = h('div', { class: 'levels-preview' });
      const warnBox = h('div');
      const showLevels = function () {
        const lv = parseLevels(rf[swd.key], swd);
        PL.clear(chips); PL.clear(warnBox);
        lv.forEach(function (v) { chips.appendChild(h('span', { class: 'lv' }, PL.int(v))); });
        chips.appendChild(h('span', { class: 'small muted' }, lv.length < 2 ? 'Enter at least two values' : lv.length + ' iterations, one per setting' + (rf.type === 'IOPSCALE' ? ', about ' + PL.dur(lv.length * (Number(rf.durationSec) || 0) * 1000) + ' of measurement' : '')));
        const top = lv.length ? lv[lv.length - 1] : 0;
        if (rf.type === 'SCALE' && src.length && src.length < top) warnBox.appendChild(R.note('Only ' + src.length + ' ' + (isFs ? 'file(s) are' : 'blob(s) are') + ' selected, so the settings above ' + src.length + ' still run ' + src.length + ' transfers at once. Select at least ' + top + ' ' + (isFs ? 'files' : 'blobs') + ' on the Test files page.', 'warn'));
      };
      const lvIn = inp(rf[swd.key], function (v) { rf[swd.key] = v; showLevels(); }, { placeholder: RUN_DEFAULTS[swd.key] });
      lvIn.addEventListener('change', rerender);
      scope.appendChild(field('Settings to test (' + swd.unit + ')', lvIn, 'Comma-separated, 2 to 12 values; the test runs one iteration per value, from the smallest to the largest', 'mt'));
      scope.appendChild(chips);
      scope.appendChild(warnBox);
      showLevels();
    }
    left.appendChild(scope);

    const params = h('div', { class: 'card' }, h('h2', null, 'Parameters'));
    const showFilesParams = ['TC2', 'THR', 'SINGLE'].indexOf(rf.type) >= 0;
    const isSweep = !!SWEEPS[rf.type];
    params.appendChild(h('div', { class: 'form cols3' },
      showFilesParams ? field('Parallel transfers', num(rf.concurrency, function (v) { rf.concurrency = v; }, 1, 256), 'Files read at once (batch behaviour of the application)') : null,
      isSweep ? null : field('Iterations', num(rf.iterations, function (v) { rf.iterations = v; }, 1, 50), 'Repeat the same workload'),
      field(isSweep ? 'Pause between settings (s)' : 'Pause between iterations (s)', num(rf.pauseSec, function (v) { rf.pauseSec = v; }, 0, 3600)),
      field('Retries per request', num(rf.retries, function (v) { rf.retries = v; }, 0, 10), 'Exponential back-off; 0 = raw'),
      field('Request timeout (s)', num(rf.timeoutSec, function (v) { rf.timeoutSec = v; }, 5, 7200))));
    params.appendChild(R.note(isFs ? 'Read-only: files are read into memory and discarded. Nothing is written, changed or deleted on the share or on this computer.' : 'Read-only: blobs are downloaded into memory, hashed and discarded. Nothing is saved on this computer, and nothing is written, changed or deleted in Azure.', 'info'));
    params.appendChild(h('div', { class: 'grid g2 mt' },
      chk('Align each iteration to a UTC minute boundary', rf.align, function (v) { rf.align = v; }, isSweep ? 'Off by default for sweeps: each setting would wait for the next minute (up to 60 s each)' : 'Starts at hh:mm:00 UTC so iterations are easy to separate in 1-minute metrics (waits up to 60 s)'),
      chk('Warm up connections before measuring', rf.warmup, function (v) { rf.warmup = v; }, 'TCP/TLS set-up happens before the window, like a running application server'),
      chk('Verify integrity (SHA-256)', rf.verify, function (v) { rf.verify = v; }, 'Every download is hashed and compared with the blob\'s sha256 metadata, when it has one')));
    if (!isFs) params.appendChild(h('details', { class: 'adv mt' }, h('summary', null, 'Advanced download settings'),
      h('div', { class: 'form cols3' },
        field('Ranged download above (MiB)', num(rf.rangeThresholdMiB, function (v) { rf.rangeThresholdMiB = v; }, 0, 100000), '0 = one stream per file'),
        field('Range size (MiB)', num(rf.rangeMiB, function (v) { rf.rangeMiB = v; }, 1, 1024)),
        field('Ranges in parallel per file', num(rf.rangeParallel, function (v) { rf.rangeParallel = v; }, 1, 64)))));
    left.appendChild(params);

    right.appendChild(h('div', { class: 'card' }, h('h2', null, 'Run details'),
      h('div', { class: 'form' },
        field('Run name', inp(rf.name, function (v) { rf.name = v; }, { placeholder: buildPlan().plan.name })),
        field('Operator', inp(rf.operator, function (v) { rf.operator = v; })),
        field('Client location', inp(rf.clientLocation, function (v) { rf.clientLocation = v; }, { placeholder: 'e.g. Data centre 1 - application server' })),
        field('Notes', h('textarea', { oninput: function (e) { rf.notes = e.target.value; } }, rf.notes)))));
    const startCard = h('div', { class: 'card' });
    const res = buildPlan();
    if (res.err) startCard.appendChild(R.note(res.err, 'warn'));
    const vus = res.plan.vus || [];
    const tt = targetsText();
    startCard.appendChild(R.kv([
      ['Test', res.plan.testCase + ' \u00b7 ' + res.plan.mode + (res.sweep ? ' \u00b7 sweep' : '')],
      ['Settings tested', res.sweep ? (res.levels.length ? res.levels.join(', ') + ' ' + res.sweep.unit : '-') : null],
      ['Transfers', res.plan.mode === 'files' ? PL.int(PL.sum(vus, function (v) { return v.items.length; }) * res.plan.iterations) : '-'],
      ['Users', vus.length ? vus.map(function (v) { return v.name + ': ' + v.items.length + (res.sweep && res.sweep.sweep === 'concurrency' ? ' files' : ' x ' + v.concurrency + ' parallel'); }).join('; ') : '-'],
      ['Iterations', res.plan.iterations + (res.plan.align ? ', minute-aligned' : '')],
      ['Measurement', res.plan.mode === 'iops' ? 'about ' + PL.dur(res.plan.iterations * (Number(res.plan.durationSec) || 0) * 1000) + ' plus set-up' : null]
    ]));
    startCard.appendChild(h('div', { class: 'target-box' + (tt ? '' : ' empty') },
      h('div', { class: 'target-box-h' }, h('b', null, 'Acceptance targets'), h('button', { type: 'button', class: 'btn ghost sm', onclick: function () { openSettings('planning'); } }, tt ? 'Edit' : 'Add')),
      h('div', { class: 'small' + (tt ? '' : ' muted') }, tt || 'None set. Add them to get Pass / Fail in the report.')));
    startCard.appendChild(btn('Start test', { cls: 'primary lg mt', icon: 'play', disabled: !!res.err || !tgt, onclick: startRun }));
    if (!isFs && tgt) right.appendChild(evidenceCard(tgt.accountName));
    right.appendChild(startCard);
  }

  async function startRun() {
    const pre = buildPlan();
    if (pre.err) throw new Error(pre.err);
    const az = S.rf.target === 'azure' ? S.targets.azure : null;
    if (az && !(await evidenceGate(az.accountName))) return;
    // Built again: the check may have corrected the resource IDs the run records.
    const res = buildPlan();
    settingsSave({ operator: S.rf.operator, clientLocation: S.rf.clientLocation });
    const r = await api('POST', '/api/run/start', res.plan);
    if (az) collectQueue(r.runId, az.accountName);
    S.live = { runId: r.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [], dismissed: false };
    toast('Test ' + r.runId + ' started', 'ok');
    route();
  }

  function renderLive(first) {
    PL.clear(view);
    if (!S.live || S.live.runId !== first.runId) S.live = { runId: first.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [], dismissed: false };
    const L = S.live;
    const head = h('div', { class: 'page-h' });
    const phase = h('span', { class: 'phase' }, '');
    const msg = h('p', { class: 'muted', style: { margin: '6px 0 0' } }, '');
    const title = h('h1', null, first.name);
    const acts = h('div', { class: 'actions' });
    head.appendChild(h('div', null, h('div', { class: 'eyebrow' }, 'Live test \u00b7 ' + first.runId), title, h('div', { style: { marginTop: '8px' } }, phase), msg));
    head.appendChild(acts);
    view.appendChild(head);
    const bar = h('div', { class: 'progress' }, h('div'));
    const barTxt = h('div', { class: 'small muted' });
    view.appendChild(h('div', { class: 'card' }, bar, barTxt));
    const tiles = h('div', { class: 'rpt-kpis mt' });
    view.appendChild(h('div', { class: 'rpt' }, tiles));
    const chartBox = h('div', { class: 'rpt-chart' });
    const inflightBox = h('div', { class: 'rpt-chart' });
    view.appendChild(h('div', { class: 'grid g2 mt' }, h('div', { class: 'card' }, h('h3', null, 'Throughput (MiB/s, 1-second window)'), h('div', { class: 'rpt' }, chartBox)), h('div', { class: 'card' }, h('h3', null, 'Requests in flight'), h('div', { class: 'rpt' }, inflightBox))));
    const filesBody = h('tbody');
    const consoleEl = h('div', { class: 'console' });
    view.appendChild(h('div', { class: 'grid g2 mt' },
      h('div', { class: 'card' }, h('h3', null, 'Latest transfers'), h('div', { class: 'tbl-wrap', style: { maxHeight: '330px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'File'), h('th', null, 'Dir.'), h('th', { class: 'num' }, 'Size'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'MiB/s'), h('th', null, ''))), filesBody))),
      h('div', { class: 'card' }, h('h3', null, 'Run log'), consoleEl)));
    let lastChart = 0;
    const update = function (st) {
      L.status = st;
      (st.files || []).forEach(function (f) { L.files.push(f); });
      (st.samples || []).forEach(function (x) { L.samples.push(x); });
      (st.log || []).forEach(function (x) { L.log.push(x); });
      L.nextFiles = st.nextFiles || L.nextFiles; L.nextSamples = st.nextSamples || L.nextSamples; L.nextLog = st.nextLog || L.nextLog;
      phase.textContent = st.finished ? st.status : st.phase;
      phase.className = 'phase' + (st.finished ? (st.status === 'completed' ? ' done' : ' fail') : '');
      msg.textContent = st.error ? st.error : st.message || '';
      let pct = null, txt = '';
      if (st.mode === 'files' && st.bytesTotal > 0) { pct = 100 * st.bytesDone / st.bytesTotal; txt = PL.int(st.filesDone) + ' of ' + PL.int(st.filesTotal) + ' transfers \u00b7 ' + PL.bytes(st.bytesDone) + ' of ' + PL.bytes(st.bytesTotal); }
      else if (st.mode === 'iops') { const w = (st.windows || []).length; txt = PL.int(st.opsDone) + ' operations' + (st.phase === 'measure' ? ' \u00b7 iteration ' + st.iter : ''); pct = st.phase === 'measure' ? null : (w ? 100 * w / st.iterations : 0); }
      else txt = PL.int(st.opsDone) + ' operations';
      bar.classList.toggle('indet', pct === null && !st.finished);
      bar.firstChild.style.width = (st.finished ? 100 : (pct || 0)) + '%';
      barTxt.textContent = txt + (st.iterations > 1 ? ' \u00b7 iteration ' + Math.max(1, st.iter) + ' of ' + st.iterations : '');
      const smp = L.samples;
      const recent = smp.length > 4 ? R.rateSeries(smp.slice(-12), ['up', 'down'], 1000) : [];
      const now = recent.length ? recent[recent.length - 1][1] : 0;
      const measuredMs = (st.windows || []).reduce(function (a, w) { return a + (w.t1 - w.t0); }, 0) + (st.phase === 'measure' && st.windows ? Math.max(0, st.elapsedMs - (st.windows.length ? st.windows[st.windows.length - 1].t1 : 0)) : 0);
      PL.clear(tiles);
      tiles.appendChild(R.kpi('Elapsed', PL.dur(st.elapsedMs), st.startUtc ? 'started ' + PL.local(st.startUtc) : ''));
      if (st.finished) {
        const wins = st.windows || [];
        const wb = wins.reduce(function (a, w) { return a + (w.bytes || 0); }, 0), wm = wins.reduce(function (a, w) { return a + (w.t1 - w.t0); }, 0);
        const wo = wins.reduce(function (a, w) { return a + (w.ops || 0); }, 0);
        if (st.mode === 'files') {
          const avg = wm > 0 ? wb / PL.MiB / (wm / 1000) : NaN;
          tiles.appendChild(R.kpi('Aggregate throughput', isNaN(avg) ? '-' : PL.mibps(avg), wm > 0 ? PL.bytes(wb) + ' in ' + PL.dur(wm) + ' (measurement window)' : 'no measurement window', 'accent'));
        } else tiles.appendChild(R.kpi('Operations per second', wm > 0 ? PL.num(wo / (wm / 1000), 0) + ' ops/s' : '-', PL.int(wo) + ' measured operations in ' + PL.dur(wm), 'accent'));
      } else tiles.appendChild(R.kpi('Throughput now', PL.mibps(now), PL.mbps(PL.toMbps(now)) + ' \u00b7 last second', 'accent'));
      tiles.appendChild(R.kpi('Completed', st.mode === 'files' ? PL.int(st.filesDone) + ' / ' + PL.int(st.filesTotal) : PL.int(st.opsDone) + ' ops', st.filesFailed ? st.filesFailed + ' failed' : 'no failures', st.filesFailed ? 'bad' : 'ok'));
      tiles.appendChild(R.kpi('In flight', PL.int(st.inflight), 'requests right now'));
      tiles.appendChild(R.kpi('Data moved', PL.bytes(st.wireUp + st.wireDown), 'up ' + PL.bytes(st.wireUp) + ' \u00b7 down ' + PL.bytes(st.wireDown)));
      tiles.appendChild(R.kpi('Errors / retries', PL.int(st.errors) + ' / ' + PL.int(st.retries), st.throttled ? st.throttled + ' throttled' : '', st.errors || st.throttled ? 'warn' : ''));
      R.balance(tiles, 6);
      const t = Date.now();
      if (t - lastChart > 1400 || st.finished) {
        lastChart = t;
        const bands = (st.windows || []).map(function (w) { return { x0: w.t0, x1: w.t1, label: 'It. ' + w.iter }; });
        PLC.line(chartBox, { series: [
          { name: 'Upload / write', color: '#0f6cbd', points: R.rateSeries(smp, ['up'], 1000), area: true },
          { name: 'Download / read', color: '#12805a', points: R.rateSeries(smp, ['down'], 1000), area: true }
        ].filter(function (s) { return s.points.some(function (p) { return p[1] > 0.0001; }); }), bands: bands, height: 220, y: { format: R.fmtAuto }, empty: 'Waiting for data...' });
        PLC.line(inflightBox, { series: [{ name: 'In flight', color: '#5b4bb7', points: smp.map(function (x) { return [x.t, x.inflight]; }), area: true }], bands: bands, height: 220, y: { integer: true, format: function (v) { return PL.int(v); } }, empty: 'Waiting for data...' });
      }
      PL.clear(filesBody);
      L.files.slice(-14).reverse().forEach(function (f) {
        filesBody.appendChild(h('tr', null, h('td', { class: 'ell', title: f.name }, f.name), h('td', null, f.direction), h('td', { class: 'num' }, PL.bytes(f.bytes)), h('td', { class: 'num' }, PL.ms(f.ms)), h('td', { class: 'num' }, f.ok ? PL.num(f.mibps, 2) : ''), h('td', null, f.ok ? tag('ok', 'ok') : tag('failed', 'bad'))));
      });
      if (!L.files.length) filesBody.appendChild(h('tr', null, h('td', { colspan: 6, class: 'empty' }, st.mode === 'files' ? 'No transfers completed yet.' : 'Small-object modes record requests, not files.')));
      PL.clear(consoleEl);
      L.log.slice(-60).forEach(function (l) { consoleEl.appendChild(h('div', { class: l.level }, h('span', { class: 't' }, (l.utc || '').substring(11, 19)), l.msg)); });
      consoleEl.scrollTop = consoleEl.scrollHeight;
      PL.clear(acts);
      if (st.active) acts.appendChild(btn('Cancel test', { cls: 'danger', icon: 'stop', onclick: async function () { if (await confirmBox('Cancel the running test?', 'Transfers in progress are abandoned. Results so far are saved.', 'Cancel test', 'danger')) await api('POST', '/api/run/cancel'); } }));
      else {
        acts.appendChild(btn('Open report', { cls: 'primary', icon: 'ext', onclick: function () { L.dismissed = true; location.hash = '#/results/' + encodeURIComponent(st.runId); } }));
        acts.appendChild(btn('AI analysis pack', { icon: 'spark', title: AIPACK_TIP, onclick: function () { aiPackDialog(st.runId); } }));
        acts.appendChild(btn('New test', { onclick: function () { L.dismissed = true; route(); } }));
      }
    };
    update(first);
    L.nextFiles = first.nextFiles; L.nextSamples = first.nextSamples; L.nextLog = first.nextLog;
    let polling = false;
    const poll = async function () {
      if (S.page !== 'run' || polling) return;
      polling = true;
      try {
        const st = await api('GET', '/api/run/status?files=' + L.nextFiles + '&samples=' + L.nextSamples + '&log=' + L.nextLog);
        if (st.runId !== L.runId) { route(); return; }
        update(st);
        if (st.finished) { clearTimers(); toast('Test ' + st.status + ': ' + st.runId, st.status === 'completed' ? 'ok' : 'warn'); loadRuns().catch(function () { }); }
      } catch (e) { }
      finally { polling = false; }
    };
    S.timers.push(setInterval(poll, 800));
  }

  // =================================================================== Application recorder
  PAGES.recorder = async function () {
    const st = await api('GET', '/api/recorder/status?blobs=0');
    if (st.active) { renderRecorderActive(st); return; }
    const f = S.recForm = S.recForm || { name: '', testCase: 'TC1', users: 1, operator: S.settings.operator || '', clientLocation: S.settings.clientLocation || '', notes: '', watch: !!S.targets.azure, prefix: '', intervalSec: 2 };
    const app = appName() || 'the application';
    view.appendChild(pageHead('Step 5', recorderTitle(), 'For tests that testers run through ' + app + ' itself. They press a button at each moment (user action, acknowledgement, download complete, error, retry) and the tool watches the Azure container to see when an asynchronous job really writes each blob.' + (appName() ? '' : ' Enter the application name in Settings to label the recorder and its reports.'), null, 'recorder'));
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    grid.appendChild(h('div', { class: 'card' }, h('h2', null, 'New session'),
      h('div', { class: 'form cols2' },
        field('Session name', inp(f.name, function (v) { f.name = v; }, { placeholder: 'e.g. TC1 bulk upload through ' + app + ' - 50 documents' }), null, 'span2'),
        field('Test case', sel([['TC1', 'TC1 - Bulk upload'], ['TC2', 'TC2 - Bulk retrieval'], ['TC3', 'TC3 - Concurrent operations'], ['OTHER', 'Other']], f.testCase, function (v) { f.testCase = v; })),
        field('Concurrent users', num(f.users, function (v) { f.users = v; }, 1, 50)),
        field('Operator', inp(f.operator, function (v) { f.operator = v; })),
        field('Client location', inp(f.clientLocation, function (v) { f.clientLocation = v; })),
        field('Notes', h('textarea', { oninput: function (e) { f.notes = e.target.value; } }, f.notes), null, 'span2')),
      h('hr', { class: 'sep' }),
      S.targets.azure ? h('div', { class: 'stack' },
        chk('Watch the Azure container for new blobs', f.watch, function (v) { f.watch = v; }, 'Lists ' + S.targets.azure.accountName + '/' + S.targets.azure.container + ' every few seconds; the List Blobs calls appear in Azure Monitor'),
        h('div', { class: 'form cols2' }, field('Blob prefix to watch (optional)', inp(f.prefix, function (v) { f.prefix = v; }, { placeholder: 'the folder the application writes to' })), field('Poll interval (seconds)', num(f.intervalSec, function (v) { f.intervalSec = v; }, 1, 60)))) :
        R.note('Configure the Azure target (step 2) with the container the application writes to, to measure when an asynchronous job completes in Azure.', 'warn'),
      h('div', { class: 'actions mt' }, btn('Start session', { cls: 'primary lg', icon: 'play', onclick: async function () {
        if (S.targets.azure && !(await evidenceGate(S.targets.azure.accountName))) return;
        const st2 = await api('POST', '/api/recorder/start', { name: f.name || (f.testCase + ' through ' + app), application: appName(), testCase: f.testCase, users: f.users, operator: f.operator, clientLocation: f.clientLocation, notes: f.notes, customer: S.settings.customer || '', watch: f.watch, prefix: f.prefix, intervalSec: f.intervalSec, azureResourceId: resourceId(S.targets.azure && S.targets.azure.accountName), workspaceId: S.settings.workspaceCustomerId || '' });
        S.recAttempt = 1;
        S.rec = { blobs: [], nextBlobs: 0 };
        toast('Recording started', 'ok');
        renderRecorderActive(st2);
      } }))));
    grid.appendChild(h('div', { class: 'card' }, h('h2', null, 'How it measures'),
      h('ol', { class: 'small', style: { paddingLeft: '18px', margin: '8px 0 0', display: 'grid', gap: '6px' } },
        h('li', null, 'Before each attempt, set the number of files and their total size if known.'),
        h('li', null, 'Press ', h('b', null, 'S'), ' at the moment the user starts the action in the application (upload or download).'),
        h('li', null, 'Press ', h('b', null, 'A'), ' when the application shows the acknowledgement, or ', h('b', null, 'D'), ' when the download has completed.'),
        h('li', null, 'The watcher records each new blob with its Azure Creation-Time; the report computes action-to-commit time for the asynchronous job.'),
        h('li', null, 'Press ', h('b', null, 'E'), ' for an application error and ', h('b', null, 'R'), ' for a retry; add a short note. Move to the next attempt with ', h('b', null, 'N'), '.'),
        h('li', null, 'Stop and save - the session becomes a run with its own report and Azure evidence.')),
      R.note('Times are taken on this machine (millisecond resolution). Azure Creation-Time has 1-second resolution and is corrected by the client-vs-Azure clock offset measured when the session starts.', 'info')));
  };

  function renderRecorderActive(first) {
    PL.clear(view);
    S.rec = S.rec || { blobs: [], nextBlobs: 0 };
    const RC = S.rec;
    RC.status = first;
    const attemptNum = h('div', { class: 'num' }, String(S.recAttempt));
    const timer = h('div', { class: 'rec-timer' }, '0.0 s');
    const attemptMeta = S.recMeta = S.recMeta || { fileCount: '', totalMiB: '', users: first.users || 1, text: '' };
    const textInput = inp(attemptMeta.text, function (v) { attemptMeta.text = v; }, { placeholder: 'Error message / note (optional)' });
    const evList = h('div');
    const blobList = h('tbody');
    const watchInfo = h('div', { class: 'small muted' });
    const send = async function (type, label) {
      const body = { type: type, label: label, attempt: S.recAttempt, testCase: RC.status.testCase, clientUtc: new Date().toISOString(), users: Number(attemptMeta.users) || 1, fileCount: Number(attemptMeta.fileCount) || 0, totalBytes: Math.round((Number(attemptMeta.totalMiB) || 0) * PL.MiB), text: attemptMeta.text || null };
      await api('POST', '/api/recorder/event', body);
      if (type === 'error' || type === 'note' || type === 'retry') { attemptMeta.text = ''; textInput.value = ''; }
      await refresh();
    };
    const nextAttempt = function () { S.recAttempt++; attemptNum.textContent = String(S.recAttempt); renderEvents(); };
    view.appendChild(pageHead('Recording', RC.status.name, 'Session ' + first.runId + ' \u00b7 ' + first.testCase + ' \u00b7 started ' + PL.local(first.startUtc), [
      btn('Stop and save', { cls: 'success', icon: 'check', onclick: async function () {
        const r = await api('POST', '/api/recorder/stop');
        if (S.targets.azure) collectQueue(r.runId, S.targets.azure.accountName);
        S.rec = null; S.recMeta = null; S.recForm = null;
        toast('Session saved', 'ok');
        location.hash = '#/results/' + encodeURIComponent(r.runId);
      } }),
      btn('Discard', { cls: 'ghost', onclick: async function () { if (await confirmBox('Discard this session?', 'All recorded events are deleted.', 'Discard', 'danger')) { await api('POST', '/api/recorder/discard'); S.rec = null; route(); } } })
    ]));
    const pad = [
      ['start', 'start', 'S', 'User action started', 'User clicks upload / download in the application'],
      ['ack', 'ack', 'A', 'Application acknowledged', 'The application confirms the upload'],
      ['dl', 'downloaded', 'D', 'Download completed', 'File fully received by the user'],
      ['wr', 'written', 'W', 'Async write done (manual)', 'If the application shows job completion'],
      ['err', 'error', 'E', 'Application error', 'Uses the note text'],
      ['retry', 'retry', 'R', 'Retry', 'User or application retried'],
      ['note', 'note', 'T', 'Note', 'Free text marker'],
      ['', 'next', 'N', 'Next attempt', 'Start numbering the next attempt']
    ];
    const keyMap = {};
    const padEl = h('div', { class: 'rec-pad' }, pad.map(function (p) {
      const b = h('button', { type: 'button', class: 'rec-btn ' + (p[0] === 'start' ? 'start' : p[0]) }, h('kbd', null, p[2]), h('b', null, p[3]), h('span', null, p[4]));
      const act = function () { if (p[1] === 'next') nextAttempt(); else send(p[1], p[3]).catch(function (e) { toast(e.message, 'bad'); }); };
      b.addEventListener('click', act);
      keyMap[p[2].toLowerCase()] = act;
      return b;
    }));
    view.appendChild(h('div', { class: 'grid g-side' },
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('div', { class: 'attempt-box' }, h('span', { class: 'lbl' }, 'Attempt'), h('button', { type: 'button', class: 'btn sm', onclick: function () { if (S.recAttempt > 1) { S.recAttempt--; attemptNum.textContent = String(S.recAttempt); renderEvents(); } } }, '-'), attemptNum, h('button', { type: 'button', class: 'btn sm', onclick: nextAttempt }, '+')),
          h('div', { class: 'right' }, h('div', { class: 'small muted' }, 'since "User action started"'), timer)),
          h('div', { class: 'form cols3' },
            field('Files in this attempt', num(attemptMeta.fileCount, function (v) { attemptMeta.fileCount = v; }, 0, 100000)),
            field('Total size (MiB)', num(attemptMeta.totalMiB, function (v) { attemptMeta.totalMiB = v; }, 0, 10000000, 0.01)),
            field('Concurrent users', num(attemptMeta.users, function (v) { attemptMeta.users = v; }, 1, 100)),
            field('Note / error text', textInput, null, 'full')),
          h('div', { class: 'mt' }, padEl),
          h('p', { class: 'small muted mt' }, 'Keyboard shortcuts work when the cursor is not in a text box.')),
        h('div', { class: 'card' }, h('h3', null, 'Events in attempt ', h('span', { class: 'attempt-ref' })), evList)),
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('h3', null, 'Container watcher'), watchInfo, h('div', { class: 'tbl-wrap mt', style: { maxHeight: '420px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Seen (UTC)'), h('th', null, 'Blob'), h('th', { class: 'num' }, 'Size'))), blobList))))));
    function renderEvents() {
      const evs = (RC.status.events || []).filter(function (e) { return e.attempt === S.recAttempt; });
      const ref = view.querySelector('.attempt-ref'); if (ref) ref.textContent = String(S.recAttempt);
      PL.clear(evList);
      if (!evs.length) evList.appendChild(h('p', { class: 'small muted' }, 'No events yet for this attempt.'));
      const start = evs.find(function (e) { return e.type === 'start'; });
      evs.slice().reverse().forEach(function (e) {
        evList.appendChild(h('div', { class: 'evt' }, h('span', { class: 'when' }, (e.utc || '').substring(11, 23)), h('span', null, start && e !== start ? '+' + PL.ms(e.t - start.t) : ''), h('span', null, h('b', null, e.label || e.type), e.text ? ' - ' + e.text : '',
          h('button', { type: 'button', class: 'btn ghost sm', style: { marginLeft: '8px', height: '22px' }, onclick: async function () { await api('POST', '/api/recorder/event', { type: 'remove', seq: e.seq }); await refresh(); } }, 'remove'))));
      });
    }
    async function refresh() {
      const st = await api('GET', '/api/recorder/status?blobs=' + RC.nextBlobs);
      if (!st.active) { route(); return; }
      RC.status = st;
      (st.blobEvents || []).forEach(function (b) { RC.blobs.push(b); });
      RC.nextBlobs = st.nextBlobs || RC.nextBlobs;
      renderEvents();
      watchInfo.textContent = st.watching ? 'Polling every ' + (st.intervalMs / 1000) + ' s \u00b7 ' + st.polls + ' polls \u00b7 last poll ' + PL.ms(st.lastPollMs) + ' \u00b7 baseline ' + st.baseline + ' existing blob(s)' + (st.lastError ? ' \u00b7 error: ' + st.lastError : '') : 'Watcher off (no Azure target).';
      PL.clear(blobList);
      if (!RC.blobs.length) blobList.appendChild(h('tr', null, h('td', { colspan: 3, class: 'empty' }, 'No new blobs yet.')));
      RC.blobs.slice(-60).reverse().forEach(function (b) { blobList.appendChild(h('tr', null, h('td', { class: 'mono' }, (b.firstSeenUtc || '').substring(11, 19)), h('td', { class: 'ell', title: b.name }, (b.kind !== 'new' ? b.kind + ': ' : '') + b.name), h('td', { class: 'num' }, PL.bytes(b.size)))); });
    }
    const tick = function () {
      const evs = (RC.status.events || []).filter(function (e) { return e.attempt === S.recAttempt && e.type === 'start'; });
      if (!evs.length) { timer.textContent = '-'; return; }
      const startUtc = Date.parse(evs[evs.length - 1].utc);
      timer.textContent = PL.num((Date.now() - startUtc) / 1000, 1) + ' s';
    };
    const onKey = function (e) {
      if (S.page !== 'recorder') { document.removeEventListener('keydown', onKey); return; }
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      const fn = keyMap[(e.key || '').toLowerCase()];
      if (fn) { e.preventDefault(); fn(); }
    };
    document.addEventListener('keydown', onKey);
    renderEvents();
    refresh().catch(function () { });
    S.timers.push(setInterval(tick, 100));
    S.timers.push(setInterval(function () { refresh().catch(function () { }); }, 2000));
  }

  // =================================================================== Results
  PAGES.results = async function (arg) {
    if (arg && arg.indexOf('compare:') === 0) return renderCompare(arg.substring(8).split(','));
    if (arg) return renderRunDetail(arg);
    const runs = await loadRuns();
    const chosen = S.compareSel = S.compareSel || new Set();
    view.appendChild(pageHead('Step 6', 'Results and reports', 'Every saved run, with its Azure evidence status. Open a run for the full report, attach Azure Monitor metrics and logs, export a self-contained HTML report or an AI analysis pack (for GitHub Copilot or Microsoft 365 Copilot), or compare runs (for example Azure vs. on-premises storage).', [
      btn('Compare selected', { cls: 'primary', disabled: chosen.size < 2, onclick: function () { location.hash = '#/results/compare:' + Array.from(chosen).join(','); } }),
      btn('Refresh', { icon: 'refresh', onclick: function () { route(); } })
    ], 'report'));
    if (!runs.length) { view.appendChild(h('div', { class: 'card empty' }, 'No runs yet. Transfer files, run a test (step 4) or record an application session (step 5).')); return; }
    const tb = h('tbody');
    runs.forEach(function (r) {
      const x = r.summary;
      const cb = h('input', { type: 'checkbox', checked: chosen.has(x.runId) ? true : null, disabled: x.kind === 'recorder' ? true : null });
      cb.addEventListener('change', function () { if (cb.checked) chosen.add(x.runId); else chosen.delete(x.runId); route(); });
      const fsT = x.target && x.target.kind === 'fs';
      const target = x.target ? (fsT ? 'On-prem: ' + (x.target.fsPath || '') : (x.target.accountName || '') + '/' + (x.target.container || '')) : '-';
      const tput = x.kind === 'recorder' ? (x.events || 0) + ' events, ' + (x.blobEvents || 0) + ' blobs'
        : x.testCase === 'LAT' && (x.operations || []).length ? x.operations.map(function (o) { return (R.OPS[o.op] || o.op) + ' p50 ' + PL.ms(o.p50); }).join(' \u00b7 ')
        : (x.directions || []).map(function (d) { return d.direction + ' ' + PL.mibps(d.mibps); }).join(' \u00b7 ') || (x.opsPerSec ? PL.num(x.opsPerSec, 0) + ' ops/s' : '-');
      tb.appendChild(h('tr', null, h('td', null, cb),
        h('td', { class: 'nowrap small' }, PL.local(x.startUtc)),
        h('td', null, h('a', { href: '#/results/' + encodeURIComponent(x.runId) }, h('b', null, x.name)), h('div', { class: 'small muted mono' }, x.runId)),
        h('td', null, x.kind === 'recorder' ? tag('App session', 'info') : tag(x.testCase || '-', 'info')),
        h('td', { class: 'ell small', title: target }, x.target ? [ico(fsT ? 'file-share' : 'storage-account', 16), ' ', target] : target),
        h('td', null, x.status === 'completed' && !x.filesFailed && !x.requestErrors ? tag('completed', 'ok') : tag(x.status + (x.filesFailed ? ', ' + x.filesFailed + ' failed' : ''), x.status === 'completed' ? 'warn' : 'bad')),
        h('td', { class: 'small' }, tput),
        h('td', { class: 'nowrap' }, fsT ? h('span', { class: 'small muted' }, 'not applicable') : [evChip(r, 'metrics'), ' ', evChip(r, 'logs')], r.hasClassicLogs ? ' ' : null, r.hasClassicLogs ? itag('container', 'storage logs', 'ok') : null),
        h('td', { class: 'right nowrap' }, h('a', { class: 'btn sm', href: '#/results/' + encodeURIComponent(x.runId) }, 'Open'), ' ',
          btn('', { cls: 'sm ghost', icon: 'trash', title: 'Delete run', onclick: async function () { if (!(await confirmBox('Delete run ' + x.runId + '?', 'Removes run.json, the report and any attached Azure evidence from ' + r.dir + '. This cannot be undone.', 'Delete', 'danger'))) return; await api('POST', '/api/runs/' + encodeURIComponent(x.runId) + '/delete'); chosen.delete(x.runId); toast('Run deleted', 'ok'); route(); } }))));
    });
    view.appendChild(h('div', { class: 'card' }, h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, ''), h('th', null, 'Started'), h('th', null, 'Run'), h('th', null, 'Type'), h('th', null, 'Target'), h('th', null, 'Result'), h('th', null, 'Measured'), h('th', null, 'Azure evidence'), h('th', null, ''))), tb))));
  };

  async function renderRunDetail(id) {
    const host = h('div', { class: 'report-host' });
    view.appendChild(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    const bundle = await api('GET', '/api/runs/' + encodeURIComponent(id));
    const run = bundle.run;
    const toolbar = h('div', { class: 'rpt-toolbar' },
      h('a', { class: 'btn sm', href: '#/results' }, '\u2190 All results'),
      h('span', { class: 'grow' }),
      btn('Export HTML report', { cls: 'sm primary', icon: 'download', onclick: async function () { const html = await apiText('GET', '/api/runs/' + encodeURIComponent(id) + '/report'); PL.download('Azure-Storage-Performance-Report-' + id + '.html', html, 'text/html'); toast('Report saved to Downloads and to the run folder', 'ok'); } }),
      btn('AI analysis pack', { cls: 'sm', icon: 'spark', title: AIPACK_TIP, onclick: function () { aiPackDialog(id, bundle); } }),
      btn('Open report', { cls: 'sm', icon: 'ext', onclick: function () { window.open('/report/' + encodeURIComponent(id) + '?t=' + TOKEN, '_blank', 'noopener'); } }),
      btn('Print / PDF', { cls: 'sm', icon: 'print', onclick: function () { window.print(); } }),
      btn('Notes & verdict', { cls: 'sm', onclick: function () { editNotes(id, bundle.notes); } }));
    const ctx = {
      toolbar: toolbar, settings: Object.assign({}, S.settings, { account: run.target && run.target.accountName }),
      generatedUtc: new Date().toISOString(), data: { toolVersion: S.engine.version },
      downloads: R.downloadBar(bundle),
      azureActions: function (kind) { return azureActions(kind, id, bundle); }
    };
    PL.clear(host);
    R.renderRun(host, bundle, ctx);
    restoreScroll();
    let tmr = null;
    const onResize = function () { clearTimeout(tmr); tmr = setTimeout(function () { if (S.page === 'results') R.redraw(); else window.removeEventListener('resize', onResize); }, 200); };
    window.addEventListener('resize', onResize);
  }

  function azureActions(kind, id, bundle, opts) {
    const run = bundle.run;
    const box = h('div', { class: 'az-actions no-print' });
    const cx = collectItem(id);
    if (cx && !(kind === 'metrics' ? cx.mDone : cx.lDone)) box.appendChild(h('span', { class: 'small az-collect' }, ico('hourglass', 14), collectText(cx)));
    const reload = function () { route(); };
    const importBtn = h('label', { class: 'btn sm' }, icon('upload'), 'Import JSON file(s)');
    const fileInput = h('input', { type: 'file', accept: '.json,application/json', multiple: true, style: { display: 'none' } });
    importBtn.appendChild(fileInput);
    fileInput.addEventListener('change', async function () {
      try {
        for (const file of Array.from(fileInput.files)) {
          const text = await file.text();
          await api('POST', '/api/runs/' + encodeURIComponent(id) + '/import', { kind: kind, fileName: file.name, text: text.replace(/^\ufeff/, '') });
        }
        toast('Imported ' + fileInput.files.length + ' file(s)', 'ok');
        reload();
      } catch (e) { toast(e.message, 'bad'); }
    });
    if (kind === 'metrics') {
      const rid = { v: resourceId(run.target && run.target.accountName) };
      box.appendChild(h('span', { class: 'lbl' }, 'Azure Monitor'));
      box.appendChild(h('div', { style: { flex: '1', minWidth: '300px' } }, inp(rid.v, function (v) { rid.v = v; }, { placeholder: '/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.Storage/storageAccounts/' + ((run.target && run.target.accountName) || '<name>') })));
      box.appendChild(btn('Fetch metrics', { cls: 'sm primary', icon: 'download', onclick: async function () {
        if (!rid.v) throw new Error('Enter the storage account resource ID (or fill subscription and resource group on the Azure set-up page).');
        const r = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-metrics', { resourceId: rid.v });
        const res = await waitJob(r.jobId);
        toast('Azure Monitor: ' + res.ok + ' of ' + res.queries + ' queries returned data', res.ok === res.queries ? 'ok' : 'warn');
        reload();
      } }));
      box.appendChild(importBtn);
      if (bundle.azureMetrics) box.appendChild(btn('Remove', { cls: 'sm ghost', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-clear', { kind: 'metrics' }); reload(); } }));
    } else {
      const ws = { v: S.settings.workspaceCustomerId || '' };
      box.appendChild(h('span', { class: 'lbl' }, 'Log Analytics'));
      box.appendChild(h('div', { style: { width: '330px' } }, inp(ws.v, function (v) { ws.v = v; }, { placeholder: 'Workspace ID (GUID)' })));
      box.appendChild(btn('Fetch logs', { cls: 'sm primary', icon: 'download', onclick: async function () {
        if (!ws.v) throw new Error('Enter the Log Analytics workspace ID (Azure set-up > Check configuration fills it).');
        settingsSave({ workspaceCustomerId: ws.v });
        const r = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-logs', { workspaceId: ws.v, accountName: run.target && run.target.accountName });
        const res = await waitJob(r.jobId);
        toast('Log Analytics returned ' + res.rows + ' row(s)' + (res.rows ? '' : ' - logs may not have arrived yet; try again in a few minutes'), res.rows ? 'ok' : 'warn');
        reload();
      } }));
      box.appendChild(importBtn);
      if (bundle.azureLogs) box.appendChild(btn('Remove', { cls: 'sm ghost', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-clear', { kind: 'logs' }); reload(); } }));
      const az = S.targets.azure;
      if (!(opts && opts.noClassic) && run.target && run.target.kind === 'azure') {
        const same = az && az.accountName === run.target.accountName;
        box.appendChild(h('span', { class: 'lbl', style: { marginLeft: '10px' } }, 'or with the account key'));
        box.appendChild(btn('Fetch Storage Analytics logs', { cls: 'sm', icon: 'download', disabled: !same, title: same ? 'Reads the $logs container of ' + run.target.accountName : 'Connect to ' + run.target.accountName + ' first (Transfer page or Storage targets)', onclick: async function () {
          const r = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/classic-logs');
          const res = await waitJob(r.jobId);
          toast(res.rows ? 'Storage Analytics logs: ' + res.rows + ' entries of this run' : 'Storage Analytics logs: no entries of this run yet' + (res.containerMissing ? ' ($logs does not exist: logging has never written anything)' : ' - they can take up to an hour'), res.rows ? 'ok' : 'warn', 8000);
          reload();
        } }));
        if (bundle.classicLogs) box.appendChild(btn('Remove', { cls: 'sm ghost', title: 'Remove the attached Storage Analytics logs', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-clear', { kind: 'classic' }); reload(); } }));
      }
    }
    return box;
  }

  // =================================================================== AI analysis pack
  // One zip with everything about a run, for further analysis with an AI assistant. The text files (prompt, analysis
  // context, README, CSV tables) are built here by aipack.js; the engine adds the report (HTML and PDF), the run's
  // original files and a manifest, and keeps a copy in the run folder.
  const AIPACK_TIP = 'One zip with the report (PDF and HTML), the full context of the test, every measurement as CSV and a ready-made prompt, for further analysis with GitHub Copilot or Microsoft 365 Copilot';
  function aiPackDialog(id, bundleIn) {
    const o = { pdf: true };
    modal(function (box, close) {
      box.appendChild(h('h2', null, 'AI analysis pack'));
      box.appendChild(h('p', { class: 'muted' }, 'One zip file with everything about this test, ready for further analysis with an AI assistant such as GitHub Copilot or Microsoft 365 Copilot: a second opinion, a deeper look at the raw data, or answers to your own questions.'));
      box.appendChild(h('ul', { class: 'small aipack-list' },
        h('li', null, h('b', null, 'AI-ANALYSIS-PROMPT.txt'), ' - a ready-made prompt for an expert analysis'),
        h('li', null, h('b', null, 'ANALYSIS-CONTEXT.md'), ' - the whole test in one document: configuration, computer and network path, results, Azure-side evidence, assumptions and the tool\'s own assessment'),
        h('li', null, h('b', null, 'report/'), ' - the full report as PDF and HTML'),
        h('li', null, h('b', null, 'data/'), ' - the raw run record, the Azure files and every measurement as CSV tables'),
        h('li', null, h('b', null, 'README.txt'), ' - how to use it with GitHub Copilot in VS Code or Microsoft 365 Copilot')));
      box.appendChild(R.note('The pack has no access keys, SAS tokens or passwords. It does have computer, user, account, container and blob names, IP addresses and the tester\'s notes: share it only with AI services your organisation approves, for example Microsoft 365 Copilot with enterprise data protection.', 'warn'));
      const pdfBox = chk('Include the report as PDF', true, function (v) { o.pdf = v; }, 'Printed by Microsoft Edge in the background, which takes a few seconds. The HTML report is always included.');
      box.appendChild(pdfBox);
      const bar = h('div');
      const prog = h('div', { class: 'progress', hidden: true }, bar);
      const status = h('div', { class: 'small muted' });
      const result = h('div');
      box.appendChild(prog);
      box.appendChild(status);
      box.appendChild(result);
      const cancel = h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel');
      const step = function (text, frac) { status.textContent = text; prog.hidden = false; bar.style.width = Math.round(100 * Math.max(0.03, Math.min(1, frac))) + '%'; };
      const go = btn('Create and download', { cls: 'primary', icon: 'download', onclick: async function () {
        PL.clear(result);
        pdfBox.querySelector('input').disabled = true;
        try {
          step('Preparing the analysis files', 0.03);
          const bundle = bundleIn || await api('GET', '/api/runs/' + encodeURIComponent(id));
          const files = PLA.build(bundle, { toolVersion: S.engine.version });
          step('Sending ' + files.length + ' files to the engine', 0.06);
          const job = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/ai-pack', { pdf: o.pdf, files: files });
          const res = await waitJob(job.jobId, function (j) { step((j.message || 'Working') + '...', j.progress || 0.1); });
          step('Downloading the pack', 0.95);
          const r = await fetch('/api/runs/' + encodeURIComponent(id) + '/ai-pack', { cache: 'no-store', headers: { 'X-PerfLab-Token': TOKEN } });
          if (!r.ok) { let m = 'HTTP ' + r.status; try { m = (await r.json()).error || m; } catch (e) { } throw new Error(m); }
          PL.download(res.file, await r.blob());
          step('Done', 1);
          result.appendChild(R.note(h('span', null, h('b', null, 'Saved: '), res.file + ' (' + PL.bytes(res.bytes) + ', ' + res.entries + ' files) in your Downloads folder. A copy is kept in the run folder.'), 'ok'));
          if (!res.pdf && res.pdfNote) result.appendChild(R.note(res.pdfNote, 'warn'));
          result.appendChild(h('h3', null, 'Next steps'));
          result.appendChild(h('ol', { class: 'small' },
            h('li', null, 'Unzip it and look through the files before you share them.'),
            h('li', null, h('b', null, 'GitHub Copilot in VS Code: '), 'open the unzipped folder, choose Agent mode in the Chat view and paste the prompt from AI-ANALYSIS-PROMPT.txt.'),
            h('li', null, h('b', null, 'Microsoft 365 Copilot: '), 'attach ANALYSIS-CONTEXT.md and report/report.pdf (and the CSV files you need), then paste the prompt.')));
          const dir = String(res.path || '').replace(/[\\/][^\\/]+$/, '');
          go.replaceWith(btn('Open run folder', { icon: 'folder', onclick: function () { return api('POST', '/api/open-folder', { path: dir }); } }));
          cancel.textContent = 'Close';
        } catch (e) {
          prog.hidden = true;
          status.textContent = '';
          result.appendChild(R.note('The pack could not be created: ' + (e.message || e), 'bad'));
          pdfBox.querySelector('input').disabled = false;
        }
      } });
      box.appendChild(h('div', { class: 'foot' }, cancel, go));
    });
  }

  function editNotes(id, notes) {
    notes = notes || {};
    modal(function (box, close) {
      const n = { text: notes.text || '', verdict: notes.verdict || '', author: notes.author || S.settings.operator || '' };
      box.appendChild(h('h2', null, 'Notes and verdict'));
      box.appendChild(h('p', { class: 'muted small' }, 'Saved next to the run (notes.json) and shown in the report; the measurement data itself is never changed.'));
      box.appendChild(h('div', { class: 'form' },
        field('Verdict', sel([['', '(none)'], ['Meets expectations', 'Meets expectations'], ['Meets expectations with notes', 'Meets expectations with notes'], ['Does not meet expectations', 'Does not meet expectations'], ['Inconclusive - repeat', 'Inconclusive - repeat']], n.verdict, function (v) { n.verdict = v; })),
        field('Analyst', inp(n.author, function (v) { n.author = v; })),
        field('Notes', h('textarea', { rows: 6, oninput: function (e) { n.text = e.target.value; } }, n.text))));
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        h('button', { type: 'button', class: 'btn primary', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/notes', n); close(); route(); toast('Notes saved', 'ok'); } }, 'Save')));
    });
  }

  async function renderCompare(ids) {
    const host = h('div', { class: 'report-host' });
    view.appendChild(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    const bundles = [];
    for (const id of ids) bundles.push(await api('GET', '/api/runs/' + encodeURIComponent(id)));
    const toolbar = h('div', { class: 'rpt-toolbar' },
      h('a', { class: 'btn sm', href: '#/results' }, '\u2190 All results'), h('span', { class: 'grow' }),
      btn('Export HTML report', { cls: 'sm primary', icon: 'download', onclick: async function () { const html = await apiText('POST', '/api/compare/report', { ids: ids }); PL.download('Azure-Storage-Performance-Comparison.html', html, 'text/html'); } }),
      btn('Print / PDF', { cls: 'sm', icon: 'print', onclick: function () { window.print(); } }));
    PL.clear(host);
    R.renderCompare(host, bundles, { toolbar: toolbar, generatedUtc: new Date().toISOString(), data: { toolVersion: S.engine.version } });
  }

  // =================================================================== About
  const TAGLINE = 'Measure it. Prove it. Move it.';
  const GITHUB = 'https://github.com/zhshah';
  PAGES.about = async function () {
    const ext = function (href, cls, children) { return h('a', { href: href, target: '_blank', rel: 'noopener noreferrer', class: cls }, children); };
    const code = function (t) { return h('code', null, t); };
    const freq = Number(S.engine.stopwatchFrequency) || 0;
    const timer = S.engine.stopwatchHighRes && freq ? ' (on this computer ' + PL.num(freq / 1e6, freq % 1e6 ? 1 : 0) + ' MHz, steps of ' + PL.num(1e9 / freq, 0) + ' ns)' : '';
    const gh = icon('github');
    gh.setAttribute('width', 30); gh.setAttribute('height', 30);

    view.appendChild(h('div', { class: 'hero about-hero' },
      h('div', { class: 'about-hero-main' }, h('span', { class: 'about-logo' }, ico('logo', 64)),
        h('div', null, h('div', { class: 'eyebrow' }, 'About'), h('h1', null, 'Azure Storage Performance Analyzer'), h('div', { class: 'about-tagline' }, TAGLINE),
          h('p', null, 'A local, read-only tool that measures how fast data comes from Azure Blob Storage to your on-premises network, shows what Azure recorded for the same requests, and turns both into plain-language reports with evidence that a customer, a partner or an auditor can check. It never creates, changes or deletes anything in Azure or on-premises. Built for planning and running migrations to Azure.'))),
      h('div', { class: 'hero-chips' },
        h('span', { class: 'hero-chip' }, ico('shield', 16), 'Read-only: changes nothing'),
        h('span', { class: 'hero-chip' }, ico('computer', 16), 'Runs on this computer only'),
        h('span', { class: 'hero-chip' }, ico('stopwatch', 16), 'Every request timed and recorded'),
        h('span', { class: 'hero-chip' }, ico('monitor', 16), 'Cross-checked with Azure Monitor'))));

    view.appendChild(h('div', { class: 'grid g2 mt' },
      h('div', { class: 'about-card' }, h('div', { class: 'eyebrow' }, 'Solution developed by'), h('h2', null, 'Zahir Hussain Shah'), h('div', { class: 'role' }, 'Sr. Cloud & AI Solution Engineer'),
        h('div', { class: 'org' }, R.msLogo(18), 'Microsoft Qatar'), h('hr'),
        h('div', { class: 'gh' },
          ext(GITHUB, 'gh-id', [gh, h('span', null, h('b', null, 'zhshah'), h('small', null, 'github.com/zhshah'))]),
          h('p', null, 'Repositories, tools and other work by Zahir Hussain Shah are on GitHub.'),
          h('div', { class: 'gh-links' }, ext(GITHUB, 'gh-btn', ['GitHub profile', icon('ext')]), ext(GITHUB + '?tab=repositories', 'gh-btn', ['Repositories', icon('ext')])))),
      h('div', { class: 'card' }, h('h2', null, 'This installation'), R.kv([
        ['Version', 'engine ' + (S.engine.version || '') + ' \u00b7 host ' + (S.host.hostVersion || '')],
        ['Runtime', (S.host.powershell || '') + ' \u00b7 ' + (S.engine.runtime || '')],
        ['Machine', (S.engine.machine || '') + ' \u00b7 ' + (S.engine.processors || '') + ' logical CPUs'],
        ['Timer', S.engine.stopwatchHighRes ? 'high resolution, ' + PL.int(S.engine.stopwatchFrequency) + ' Hz' : 'low resolution'],
        ['MD5 (Content-MD5)', S.engine.md5Available ? 'available' : 'unavailable (FIPS mode) - SHA-256 only'],
        ['Data folder', S.host.dataPath],
        ['Started', PL.local(S.host.startedUtc)]
      ]))));

    const flow = [
      ['files', 'Choose the data', 'Blobs that are already in the container, and for the baseline files on the on-premises share. Nothing is uploaded or created.'],
      ['cpu', 'The engine reads it', 'A small C# engine, compiled on this computer when the tool starts, calls the Azure Blob Storage REST API directly with read requests only (Get Blob, Get Blob Properties, List Blobs), with the parallelism and retries you choose. Data is read into memory, hashed and discarded.'],
      ['stopwatch', 'Every request is recorded', 'Start, response headers and last byte of each request, HTTP status, retries and request IDs; CPU and network adapter every 250 ms; the network path to Azure.'],
      ['monitor', 'Azure adds its view', 'After each test the tool reads what Azure recorded (Azure Monitor metrics, StorageBlobLogs in Log Analytics or Storage Analytics logs) and matches it to the run, minute by minute and request by request.'],
      ['report', 'A report anyone can check', 'Executive summary, ratings, charts and next steps in one self-contained HTML report or PDF, with the raw data inside and a SHA-256 fingerprint. An AI analysis pack takes it to GitHub Copilot or Microsoft 365 Copilot.']
    ];
    const nodes = [
      ['computer', 'This computer', 'The browser UI on http://localhost, the PowerShell host and the engine. No agent, no service, nothing installed or changed in Azure.'],
      ['storage-account', 'Azure Blob Storage', 'Your storage account over HTTPS, through a public or private endpoint, with Microsoft Entra ID, a SAS token or the access key. Read access is enough.'],
      ['file-share', 'On-premises storage', 'Optional: a local folder, mapped drive or UNC share, read with the same tests for a like-for-like baseline.'],
      ['log-analytics', 'Azure Monitor and Log Analytics', 'Optional: read with your own sign-in, to show what Azure recorded for the same requests.']
    ];
    view.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'How it works'), h('p', { class: 'sub' }, 'Five steps from your files to a report that shows where the time went: in Azure Storage, or in the network between you and Azure.'),
      h('div', { class: 'about-flow' }, flow.map(function (f, i) { return h('div', { class: 'about-step' }, h('span', { class: 'fi' }, ico(f[0], 20), h('b', null, String(i + 1))), h('h3', null, f[1]), h('p', null, f[2])); })),
      h('h3', { class: 'about-h3' }, 'What it connects to'),
      h('div', { class: 'about-arch' }, nodes.map(function (n) { return h('div', { class: 'about-node' }, ico(n[0], 28), h('div', null, h('span', { class: 'an-t' }, n[1]), h('span', { class: 'an-d' }, n[2]))); }))));

    const tests = [
      ['Everyday downloads'],
      ['Transfer', 'Download test', 'How long does it take to read these blobs from Azure, and where does the time go?', 'Speed per file and in total, with Azure\'s own view of the same requests'],
      ['Standard tests'],
      ['TC2', 'Bulk retrieval', 'How fast can a batch of documents be downloaded?', 'Throughput, time to first byte and time per file'],
      ['TC3', 'Concurrent users', 'Does performance hold when 2-3 users download at the same time, including a large document?', 'Results per user and the effect of the extra load'],
      ['SINGLE', 'Single file, repeated', 'How consistent is one read?', 'The spread of the same download (p50, p95, p99) and its variation'],
      ['THR', 'Throughput', 'What sustained read rate does the path deliver?', 'MiB/s and Mbit/s against the link speed and the targets'],
      ['LAT', 'Latency', 'How long does one small read take?', 'p50, p95 and p99 latency, split into Azure Storage time and network time'],
      ['IOPS', 'IOPS', 'How many small reads per second are possible?', 'Read operations per second and latency under load'],
      ['Advanced sweeps'],
      ['SCALE', 'Parallelism sweep', 'How many parallel downloads read data fastest?', 'The recommended setting and the matching AzCopy AZCOPY_CONCURRENCY_VALUE'],
      ['IOPSCALE', 'IOPS scaling', 'How far do read operations per second scale with more workers?', 'Operations per second and latency at each level'],
      ['Your application and today\'s storage'],
      ['Recorder', recorderTitle(), 'How long do users wait in the real application, and when does the background write reach Azure?', 'Time to acknowledgement, to completed download and to the blob appearing in Azure'],
      ['Compare', 'Comparison', 'Is Azure faster or slower than the storage used today?', 'A side-by-side report with like-for-like checks, the first run as the baseline']
    ];
    view.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'What you can test'), h('p', { class: 'sub' }, 'Each test answers one question. Every report starts with the answer in plain language, then shows the evidence behind it.'),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl about-tests' },
        h('thead', null, h('tr', null, h('th', null, 'Test'), h('th', null, 'The question it answers'), h('th', null, 'What you get'))),
        h('tbody', null, tests.map(function (t) {
          if (t.length === 1) return h('tr', { class: 'grp' }, h('td', { colspan: 3 }, t[0]));
          return h('tr', null, h('td', { class: 'nowrap' }, h('span', { class: 'tag code' }, t[0]), h('b', null, t[1])), h('td', null, t[2]), h('td', { class: 'muted' }, t[3]));
        }))))));

    const trust = [
      ['stopwatch', 'One precise clock', 'Durations come from one monotonic high-resolution timer per run' + timer + ', so they never jump when Windows adjusts the clock. Absolute times come from one precise reading of the system time.'],
      ['round-trip', 'Clock checked against UTC', 'The offset of this computer\'s clock to UTC is measured with SNTP (uncertainty about half the round trip plus 5 ms), or bounded from the storage Date headers when NTP is blocked, so times line up with Azure Monitor minutes and the storage logs.'],
      ['gauge', 'Clear definitions', 'Throughput = bytes of successful transfers / measurement window (first start to last end); 1 MiB = 1,048,576 bytes and 1 MiB/s = 8.39 Mbit/s. Percentiles use linear interpolation (Excel PERCENTILE.INC). Per-file rates and peaks are shown separately, never mixed.'],
      ['pace', 'A fair start', 'Connections are opened before the measurement window (warm-up), so TCP and TLS set-up is not counted as transfer time. Iterations can start on a UTC minute boundary, so they are easy to find in 1-minute metrics.'],
      ['integrity', 'Honest data', 'Every downloaded byte is hashed with SHA-256 and compared with the blob\'s sha256 metadata when it has one; real documents show what users will see.'],
      ['ops', 'Nothing hidden', 'Every attempt is its own ledger row, including retries, throttling (503) and timeouts, with the x-ms-request-id Azure returned. Failed transfers never count as throughput.'],
      ['metrics', 'Cross-checked with Azure', 'Request counts are reconciled with Azure Monitor transactions per operation and minute, and with StorageBlobLogs request by request: Azure Storage time against network time.'],
      ['stability', 'Repeatable', 'Repeated iterations report their variation (CV): up to 10 % is stable, up to 20 % reasonably stable; above that the report asks for a repeat.'],
      ['shield', 'Tamper-evident', 'Each run is saved once as run.json with a SHA-256 fingerprint. The standalone report re-checks the fingerprint of its data every time it is opened.']
    ];
    const limits = [
      ['computer', 'One computer, one path, one moment', 'Results describe this computer, its network path to Azure and the time of the test. Test from where your users and migration servers really are, at busy and at quiet times.'],
      ['cpu', 'The client can be the limit', 'Sustained high CPU, or a network adapter at 80 % or more of its speed, is flagged in the report: the result then describes the computer, not the path or Azure.'],
      ['proxy', 'Proxies and inspection', 'Proxies, firewalls, VPNs and TLS inspection add time to every request and can cap throughput. The network path section shows what was in the path.'],
      ['monitor', 'Azure Monitor is per minute', 'Metrics are 1-minute totals for the whole account: they include other traffic to the same account and arrive after 1-3 minutes; logs after 2-15 minutes.'],
      ['file-share', 'Caches on-premises', 'Files that were just read can come from the Windows cache or the storage array cache, so on-premises reads can look faster. Use files that were not read recently, or files larger than the cache.'],
      ['storage-account', 'Scale targets', 'A storage account and a single blob have their own throughput and request-rate limits, shared with other workloads on the account. One client rarely reaches them; many clients can.'],
      ['info', 'Not a benchmark', 'Results are measurements of your environment, not an official benchmark or a guarantee of Azure performance.'],
      ['transfer', 'Reads only', 'The tool is read-only, so it measures downloads and reads. Upload (write) speed is not measured; a migration copies data to Azure, so check upload speed separately with your migration tool on test data.']
    ];
    const list = function (rows) { return h('ul', { class: 'about-list' }, rows.map(function (r) { return h('li', null, h('span', { class: 'li-ico' }, ico(r[0], 20)), h('div', null, h('b', null, r[1]), h('p', null, r[2]))); })); };
    view.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'Accuracy: how far you can trust the numbers'), h('p', { class: 'sub' }, 'The tool measures, records and cross-checks; it does not estimate or smooth. These are the rules behind every figure, and the limits that apply to any measurement made from one client.'),
      h('div', { class: 'about-cols' }, h('div', null, h('h3', null, 'Why the numbers hold up'), list(trust)), h('div', null, h('h3', null, 'Limits to keep in mind'), list(limits)))));

    const faq = [
      ['General', [
        ['Is this a Microsoft product?', 'No. It is a custom tool developed by Zahir Hussain Shah to help Azure customers measure storage performance while they plan and run a migration. It is not owned, published or supported by Microsoft, and it is provided as is, without warranty.'],
        ['What does it need on this computer?', 'Windows 10 or 11, or Windows Server 2016 or later, with Windows PowerShell 5.1 (built in) or PowerShell 7, and Microsoft Edge or Google Chrome. It runs from its own folder: no installer, no service, no agent. Azure CLI or the Az.Accounts module is needed only to read Azure Monitor and Log Analytics with your own sign-in.'],
        ['Do I need administrator rights?', 'No. The web server listens on localhost, which Windows allows for normal users; the execution policy is relaxed for the PowerShell window only, and the Az.Accounts module (when it is missing) is installed for the current user only; CPU and network counters are read with standard Windows calls.'],
        ['Does it change anything in Azure or on-premises?', 'No. The tool is read-only. It sends only read requests to Azure Storage (Get Blob, Get Blob Properties, List Blobs, Get Blob Service Properties) and only reads from Azure Resource Manager, Azure Monitor and Log Analytics. It never uploads, writes, changes or deletes blobs, settings, diagnostic settings, logging or role assignments, and it never writes to the on-premises share. Downloads go to memory and are discarded. The only files it writes are its own runs, reports and settings in its data folder. Commands that change Azure settings (for example turning on request logs) are only shown, for your Azure team to run.'],
        ['Which storage services can it test?', 'Azure Blob Storage: standard general-purpose v2 and premium block blob accounts, through a public or a private endpoint. Accounts with a hierarchical namespace (Azure Data Lake Storage) can be tested through their Blob endpoint. An Azure file share can be measured over SMB by entering its UNC path as the on-premises target; the result then describes SMB from this computer.'],
        ['How is it different from AzCopy or Azure Storage Explorer?', ['Those tools move data; this one only reads and measures how data moves, and explains the result. It uses the same Blob REST read operation as AzCopy (Get Blob), so its parallelism sweep tells you which AzCopy setting to use: ', code('AZCOPY_CONCURRENCY_VALUE'), '. Find the limits and the best settings with this tool, then move the data with AzCopy or your migration tool.']]
      ]],
      ['Running tests', [
        ['Which test should I run first?', 'Start on the Download test page with a few blobs that are already in the container: within a minute it shows the speed and what Azure recorded. For an evaluation, run TC2 and TC3 with representative documents, then the parallelism sweep to find the best setting, and Latency or IOPS when the application reads many small files.'],
        ['How long does a test take?', 'It depends on the data volume and the link. A bulk test with 25 to 50 documents usually takes a few minutes; IOPS tests run for the time you set (30 seconds by default); sweeps run the workload once per setting (2 to 12 settings). Azure Monitor data can be fetched a few minutes after the test, logs up to 15 minutes after.'],
        ['What test data should I use?', 'Blobs that are already in the container and represent real documents, in the sizes users work with. The tool never uploads, so the data has to be in the container already (for example copied there by your migration team). For the on-premises baseline, choose comparable files on the share.'],
        ['Access key, SAS or Microsoft Entra ID?', 'Microsoft Entra ID is the best choice: Storage Blob Data Reader on the test container, and no shared secret. Next best is a read-only SAS (read and list) limited to the container with a short expiry. The access key gives full access to the account, although the tool only reads with it; it is also the only way to read Storage Analytics logs. Keys and SAS tokens are kept in memory only.'],
        ['Which permissions are needed?', ['Tests: Storage Blob Data Reader on the container, or a container SAS with read and list (', code('rl'), '). Reading Azure evidence: Monitoring Reader on the storage account for metrics, and Log Analytics Reader on the workspace for StorageBlobLogs. The tool needs no write permission anywhere. Turning request logs on is done by your Azure team with the commands on the Azure monitoring set-up page.']],
        ['Is the Azure side captured automatically?', 'Yes, when you are signed in to Azure. Before a test on Azure the tool checks that the metrics can be read and that request logs are on, and says what is missing (it does not change anything). After the test it reads the Azure Monitor metrics about 3 minutes later and the request logs 5 to 25 minutes later, while the tool is open, and attaches them to the report. Fetch buttons in the report do the same at any time.'],
        ['Can I test from several computers at the same time?', 'Yes. Start the tool on each computer, let iterations start on a UTC minute boundary, and compare the runs; Azure Monitor shows the combined load per minute. The concurrent users test (TC3) simulates two or three users from one computer.'],
        ['Does it work behind a proxy or with TLS inspection?', 'Yes. It uses the Windows proxy settings, or connects directly when you choose to bypass the proxy for a target. The network path check records the proxy and the certificate issuer and warns when a proxy inspects TLS, because inspection adds time to every request and often caps throughput.']
      ]],
      ['Results and accuracy', [
        ['Why is the throughput lower than our link speed?', 'Links are quoted in megabits per second and results in mebibytes: 1 MiB/s is about 8.4 Mbit/s. A single connection is limited by the round-trip time, small files spend most of their time waiting for round trips, and proxies, firewalls, VPNs or TLS inspection can cap the rate. The link may also be shared. The parallelism sweep shows whether more parallel transfers help (round-trip bound) or not (a cap on the path).'],
        ['Why do the Azure Monitor numbers differ from the tool?', 'Azure Monitor works in whole minutes: MiB/s there is the bytes of a minute divided by 60 seconds, so a 20-second transfer looks three times slower. It also counts all traffic to the account and arrives 1 to 3 minutes late (logs 2 to 15 minutes). The report lines both views up per operation and minute, and request by request when logs are available.'],
        ['What are server latency and end-to-end latency?', 'Server latency is the time Azure Storage spent on a request. End-to-end latency adds the time to receive the request and send the response over the network. When end-to-end is much larger than server latency, the time is spent in the network between you and Azure, not in Azure Storage.'],
        ['How precise are the timings?', 'Durations come from one monotonic high-resolution timer' + timer + ' and are reported in milliseconds; they are not affected when Windows adjusts the clock. UTC times are checked against time.windows.com, and each report shows the clock offset with its uncertainty: usually a few milliseconds, about one second when NTP is blocked.'],
        ['Why is the first request slower?', 'It also pays for the DNS lookup, the TCP connection and the TLS handshake. Bulk and throughput tests open their connections before the measurement window, so this cost is not counted, and the network path check reports each part separately. It matters for applications that open a new connection for every request.'],
        ['What does "verified" mean in a report?', 'Integrity verified: every download was hashed with SHA-256 and matched the sha256 metadata stored on the blob. Fingerprint verified: the data inside the report has the same SHA-256 as when the run was saved, so the figures were not changed after the test.'],
        ['How many times should I repeat a test?', 'At least three iterations. The report shows the variation between them (CV): up to 10 % is stable, up to 20 % reasonably stable; above that, repeat at another time before drawing conclusions.'],
        ['Standard or premium storage account?', 'Premium block blob accounts give lower and more consistent latency and more small operations per second, at a higher price per GB stored. Standard general-purpose v2 accounts are usually enough for bulk throughput. If small files matter, run the Latency and IOPS tests against both.']
      ]],
      ['Security and data', [
        ['Does any data leave our network apart from the test traffic?', 'No telemetry is sent anywhere. The tool connects only to the storage account you choose; to Microsoft Entra ID, Azure Resource Manager and Log Analytics when you fetch Azure evidence with your own sign-in (read only); to time.windows.com for the clock check; and, at start-up, to your PowerShell repository when a module has to be installed. The GitHub links on this page open only when you click them.'],
        ['Where are results stored?', ['In the data folder next to the tool (', code('data'), ' by default; ', code('-DataPath'), ' keeps a separate folder per customer). Each run is a folder with run.json, its summary, the last exported report and any Azure evidence. Nothing leaves the computer except the test traffic and the calls listed above.']],
        ['Is it safe to share a report?', 'Reports never contain access keys or SAS signatures. They do contain environment details, such as the computer name, IP addresses, the storage account and the container, so review them before sharing outside your organisation. A report is one HTML file that works offline and prints to PDF.'],
        ['Can someone else on the network open the tool?', 'No. It listens on localhost only, refuses requests with a foreign Host header, and every call needs a token that is new each time the tool starts.']
      ]]
    ];
    const group = function (g) { return h('div', { class: 'faq-group' }, h('h3', null, g[0]), g[1].map(function (x) { return h('details', { class: 'faq' }, h('summary', null, x[0]), h('div', { class: 'faq-a' }, x[1])); })); };
    const faqCard = h('div', { class: 'card mt' });
    const toggle = btn('Expand all', { cls: 'sm', onclick: function () {
      const all = faqCard.querySelectorAll('details.faq');
      const open = Array.prototype.some.call(all, function (d) { return !d.open; });
      all.forEach(function (d) { d.open = open; });
      toggle.lastChild.textContent = open ? 'Collapse all' : 'Expand all';
    } });
    faqCard.appendChild(h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Frequently asked questions'), h('p', { class: 'sub', style: { margin: '2px 0 0' } }, faq.reduce(function (n, g) { return n + g[1].length; }, 0) + ' answers about the tool, the tests, the numbers and your data.')), toggle));
    faqCard.appendChild(h('div', { class: 'faq-cols' }, h('div', null, group(faq[0]), group(faq[1])), h('div', null, group(faq[2]), group(faq[3]))));
    view.appendChild(faqCard);

    view.appendChild(h('div', { class: 'grid g2 mt' },
      h('div', { class: 'card' }, h('h2', null, 'Disclaimer'), h('ul', { class: 'small about-ul' },
        h('li', null, 'This tool is read-only: it does not create, change or delete any resource, setting or data, in Azure or on-premises. It only reads.'),
        h('li', null, 'This is not a Microsoft product, and it is not owned, published or supported by Microsoft. It is a custom tool that helps Azure customers measure Azure Storage performance to and from Azure while they plan and run a migration.'),
        h('li', null, 'It is provided "as is", without warranty or support. Use it at your own risk.'),
        h('li', null, 'Downloads create real network traffic; Azure bills read transactions and data transfer (egress) as usual.'),
        h('li', null, 'Results describe this computer, its network path and the time of the test. They are not a guarantee or an official benchmark of Azure performance.'),
        h('li', null, 'Azure service icons are Microsoft\'s Azure Architecture Icons, shown unchanged to identify the Azure services involved; Microsoft\'s terms for those icons apply. The GitHub mark belongs to GitHub, Inc. and only links to the developer\'s profile. All other icons belong to this tool.'))),
      h('div', { class: 'card' }, h('h2', null, 'Security and privacy'), h('ul', { class: 'small about-ul' },
        h('li', null, 'The UI listens on localhost only and every API call needs a per-session token; requests with a foreign Host header are refused. Pages are served with a strict Content Security Policy.'),
        h('li', null, 'Account keys and SAS tokens are held in the PowerShell process memory only - never written to settings, runs or reports. SAS signatures are stripped from the evidence; only permissions and expiry are recorded.'),
        h('li', null, 'Read-only by design: the engine refuses any storage request other than a read, any Azure Resource Manager call other than a read (and the read-only Resource Graph and Log Analytics queries), and any file write outside its own data folder.'),
        h('li', null, 'Azure Monitor and Log Analytics are read with your own Azure CLI / Az PowerShell sign-in. Settings in Azure are never changed; commands for your Azure team are shown as text only.'),
        h('li', null, 'No telemetry: nothing about you, your data or your tests is sent to the developer or to anyone else.')))));
  };

  // =================================================================== boot
  async function boot() {
    restoreSel();
    collectRestore();
    document.getElementById('btn-settings').addEventListener('click', function () { openSettings(); });
    document.getElementById('customer-pill').addEventListener('click', function () { openSettings('engagement'); });
    try {
      const results = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/host'), api('GET', '/api/engine'), api('GET', '/api/targets')]);
      S.settings = results[0] || {}; S.host = results[1] || {}; S.engine = results[2] || {}; S.targets = results[3] || {};
    } catch (e) {
      view.appendChild(h('div', { class: 'card' }, h('h2', null, 'Cannot reach the local engine'), h('p', { class: 'muted' }, e.message + ' - start Start-StoragePerformanceAnalyzer.cmd again and reload this page.')));
      return;
    }
    applyBranding();
    route();
    refreshAzureStatus().then(function () { if (S.page === 'overview' || S.page === 'setup') route(); });
    headerPoll();
    setInterval(headerPoll, 3000);
    setInterval(collectTick, 15000);
    collectTick();
  }
  boot();
})();
