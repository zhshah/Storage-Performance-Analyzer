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
    ready: {}, evAck: {}, collect: [], restoreY: 0, monitor: {}, capForm: null, scan: null
  };
  const RUN_DEFAULTS = {
    type: 'BULK', target: 'azure', concurrency: 4, iterations: 1, pauseSec: 0, align: true, warmup: true, verify: true,
    retries: 3, timeoutSec: 300, rangeThresholdMiB: 0, rangeMiB: 8, rangeParallel: 4, singleFile: '',
    objectKiB: 4, opsCount: 200, durationSec: 30, iopsConcurrency: 16, name: '', notes: '', fsCache: 'bypass',
    scaleLevels: '1, 2, 4, 8, 16, 32', iopsLevels: '1, 4, 16, 32, 64', repeat: 1, repeatEvery: 15,
    vus: [{ role: 'download', concurrency: 1 }, { role: 'download', concurrency: 1 }, { role: 'large', concurrency: 1 }]
  };
  // Read-only edition: every test reads blobs (or on-premises files) that already exist; nothing is written.
  const TYPES = [
    { id: 'BULK', tc: 'BULK', title: 'Bulk retrieval', text: 'Download a batch of documents that are already in the container (for example 10-20 files).' },
    { id: 'MULTI', tc: 'MULTI', title: 'Concurrent users', text: '2-3 users download at the same time, one of them a large document.' },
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
    const planning = { linkMbps: n(s.linkMbps), migrateTB: n(s.migrateTB), loadMultiplier: n(s.loadMultiplier) };
    const targets = { uploadMiBps: n(s.targetUploadMiBps), downloadMiBps: n(s.targetDownloadMiBps), latencyP95Ms: n(s.targetLatencyP95Ms), iopsMin: n(s.targetIops) };
    const o = {};
    if (planning.linkMbps || planning.migrateTB || planning.loadMultiplier) o.planning = planning;
    if (targets.uploadMiBps || targets.downloadMiBps || targets.latencyP95Ms || targets.iopsMin) o.targets = targets;
    return o;
  }
  function targetsText() {
    const t = planExtras().targets;
    if (!t) return '';
    return [t.uploadMiBps ? 'upload \u2265 ' + PL.mibps(t.uploadMiBps) : '', t.downloadMiBps ? 'download \u2265 ' + PL.mibps(t.downloadMiBps) : '',
      t.latencyP95Ms ? 'p95 \u2264 ' + PL.ms(t.latencyP95Ms) : '', t.iopsMin ? '\u2265 ' + PL.int(t.iopsMin) + ' ops/s' : ''].filter(Boolean).join(' \u00b7 ');
  }

  // =================================================================== UI helpers
  const ICONS = {
    folder: '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l1.8 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18.5 19h-14A1.5 1.5 0 0 1 3 17.5z" fill="currentColor" opacity=".9"/>',
    up: '<path d="M12 19V6m0 0-5 5m5-5 5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    down: '<path d="M12 5v13m0 0-5-5m5 5 5-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    play: '<path d="M8 5.5v13l10-6.5z" fill="currentColor"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/>',
    refresh: '<path d="M19 12a7 7 0 1 1-2.05-4.95M19 5v4h-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    upload: '<path d="M12 16V5m0 0L7.5 9.5M12 5l4.5 4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    trash: '<path d="M5 7h14M10 11v6m4-6v6M7 7l1 12h8l1-12M9.5 7V5h5v2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    tag: '<path d="M4 12.6V5.5A1.5 1.5 0 0 1 5.5 4h7.1L20 11.4a1.5 1.5 0 0 1 0 2.1L13.5 20a1.5 1.5 0 0 1-2.1 0z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="8.5" cy="8.5" r="1.6" fill="currentColor"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    ext: '<path d="M14 5h5v5m0-5-8 8M10 5H6.5A1.5 1.5 0 0 0 5 6.5v11A1.5 1.5 0 0 0 6.5 19h11a1.5 1.5 0 0 0 1.5-1.5V14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    print: '<path d="M7 9V4h10v5M7 17H5.5A1.5 1.5 0 0 1 4 15.5v-5A1.5 1.5 0 0 1 5.5 9h13a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H17M7 14h10v6H7z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
    search: '<circle cx="11" cy="11" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="m20 20-4.5-4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    present: '<rect x="3" y="4" width="18" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 16v4M8 20h8M10 8.5v4l3.5-2z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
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
  // Shows the report in host as full-screen slides for a meeting (presentation mode, report.js).
  function presentBtn(host) {
    const b = btn('Present', { cls: 'sm', icon: 'present', title: 'Show this report full screen, one section at a time, for a meeting (P)', onclick: function () { R.present(host.querySelector('.rpt'), { fullscreen: true, returnFocus: b }); } });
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
  function actChip(r) {
    const x = collectItem(r.summary.runId), a = r.summary.activity;
    const busy = x && !x.aDone;
    const el = itag('log-analytics', 'logs analysed', r.hasActivity ? (a && a.settled === false ? 'info' : 'ok') : busy ? 'info' : 'miss');
    el.title = r.hasActivity ? 'Request logs analysed ' + PL.local(a && a.fetchedUtc) + (a && a.settled === false ? ' (read again later for late records)' : '') : busy ? collectText(x) : 'Not analysed yet: open the capture to analyse it';
    return el;
  }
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
    box.classList.remove('modal-wide');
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
  function recorderTitle() { return 'Application recorder'; }
  function applyBranding() {
    const pill = document.getElementById('customer-pill');
    const txt = [S.settings.customer, S.settings.project].map(function (x) { return String(x || '').trim(); }).filter(Boolean).join(' \u00b7 ');
    PL.clear(pill);
    pill.appendChild(h('span', { class: 'pill-k' }, txt ? 'Engagement' : 'Set up'));
    pill.appendChild(h('span', { class: 'pill-v' }, txt || 'Customer and project'));
    pill.classList.toggle('ghost', !txt);
    const tt = targetsText();
    pill.title = (txt ? txt + (appName() ? ' \u00b7 application: ' + appName() : '') : 'No customer or project set yet') + (tt ? '\nAcceptance targets: ' + tt : '') + '\nClick to edit';
    document.getElementById('nav-recorder').textContent = appTestsTitle();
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
    const busy = S.collect.filter(function (x) { return !allDone(x); });
    if (busy.length) {
      const link = h('a', { class: 'row', href: '#/results/' + encodeURIComponent(busy[busy.length - 1].id), title: collectText(busy[busy.length - 1]) }, h('i', { class: 'dot info' }), ico('monitor', 14), h('span', null, 'Collecting Azure evidence for ' + busy.length + ' run' + (busy.length > 1 ? 's' : '')));
      box.appendChild(link);
    }
    box.appendChild(row('', (S.host.powershell || '') + ' \u00b7 ' + (S.engine.runtime || ''), 'computer'));
    renderNavDone();
  }
  // A step is done when its result exists: the reason is the tooltip of its green check mark.
  function stepsDone() {
    const runs = S.runs || [], acct = S.settings.account || (S.targets.azure && S.targets.azure.accountName);
    const mon = acct && S.monitor[acct] ? S.monitor[acct].res : null;
    const logged = mon && blobLogSettings(mon).find(function (st) { const w = wsOf(mon, st.workspaceId); return w && w.logs && w.logs.ok; });
    const kind = function (r) { return r.summary.kind; };
    const ok = function (r) { return r.summary.status === 'completed'; };
    const tool = runs.filter(function (r) { return kind(r) !== 'capture' && kind(r) !== 'recorder' && !TX_CASES[r.summary.testCase] && ok(r); });
    const apps = runs.filter(function (r) { return (kind(r) === 'capture' && r.hasActivity) || kind(r) === 'recorder'; });
    const reports = runs.filter(function (r) { return r.hasReport || r.hasPack; });
    const picked = S.sel.blobs.size + S.sel.files.size;
    return {
      transfer: runs.some(function (r) { return r.summary.testCase === 'DOWNLOAD' && ok(r); }) ? 'a download test has been run' : '',
      setup: logged ? 'Azure records every request of ' + acct + ' in workspace ' + (wsOf(mon, logged.workspaceId) || {}).name + ', and this sign-in can read it' : '',
      targets: S.targets.azure || S.targets.fs ? 'connected: ' + [S.targets.azure ? S.targets.azure.accountName + '/' + S.targets.azure.container : '', S.targets.fs ? S.targets.fs.fsPath : ''].filter(Boolean).join(' and ') : '',
      data: picked ? picked + ' test file(s) selected' : '',
      run: tool.length ? tool.length + ' tool-driven test run(s)' : '',
      capture: apps.length ? apps.length + ' app-driven test(s) analysed or recorded' : '',
      results: reports.length ? reports.length + ' run(s) with an exported report or AI pack' : '',
      poc: pocSignedText(S.poc)
    };
  }
  function renderNavDone() {
    const done = stepsDone();
    document.querySelectorAll('#nav a[data-route]').forEach(function (a) {
      const why = done[a.dataset.route];
      a.classList.toggle('done', !!why);
      let mark = a.querySelector('.nav-check');
      if (why && !mark) { mark = h('span', { class: 'nav-check' }, icon('check')); a.appendChild(mark); }
      if (!why && mark) mark.remove();
      if (mark) mark.title = 'Done: ' + why;
    });
  }
  async function loadTargets() { S.targets = await api('GET', '/api/targets'); renderNavStatus(); }
  async function loadRuns() { S.runs = await api('GET', '/api/runs'); renderNavDone(); return S.runs; }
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
      const cap = await api('GET', '/api/capture/status');
      const box = document.getElementById('hdr-status');
      PL.clear(box);
      if (st.active) {
        const tx = st.testCase === 'UPLOAD' || st.testCase === 'DOWNLOAD';
        const pct = st.bytesTotal > 0 ? Math.round(100 * Math.min(st.bytesTotal, Math.max(st.bytesDone, tx ? (st.testCase === 'UPLOAD' ? st.wireUp : st.wireDown) : 0)) / st.bytesTotal) : null;
        box.appendChild(h('a', { class: 'live', href: tx ? '#/transfer' : '#/run', style: { textDecoration: 'none' } }, (tx ? (st.testCase === 'UPLOAD' ? 'Uploading' : 'Downloading') : 'Test running: ' + R.tcInfo({ testCase: st.testCase, plan: { readOnly: true } }).title) + ' \u00b7 ' + st.phase + (pct !== null && st.phase === 'measure' ? ' ' + pct + '%' : '')));
      } else if (cap.active) {
        box.appendChild(h('a', { class: 'live', href: '#/capture', style: { textDecoration: 'none' } }, 'Capturing application activity \u00b7 ' + PL.dur(cap.elapsedMs)));
      } else if (rec.active) {
        box.appendChild(h('a', { class: 'live', href: '#/recorder', style: { textDecoration: 'none' } }, 'Recording an application session \u00b7 ' + R.tcInfo({ kind: 'recorder', testCase: rec.testCase }).title));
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

  const SETTINGS_TABS = [['engagement', 'Engagement'], ['planning', 'Planning & targets'], ['general', 'Display & sign-in'], ['activity', 'Activity log']];
  const AUDIT_LABELS = R.AUDIT_LABELS;
  // The activity log (data/audit.log): what this copy of the tool did, newest first.
  function auditPane(pane) {
    const st = { limit: 200 };
    const body = h('div');
    pane.appendChild(h('p', { class: 'muted small' }, 'Every action of this tool on this computer: tests started and finished, captures, Azure evidence read, reports and AI packs built, plans, notes, tags, deletions and settings changed (setting names only), with the Windows user. Kept in audit.log in the data folder (the older half in audit.1.log after 5 MB); it never holds tokens, keys or SAS tokens.'));
    pane.appendChild(body);
    const load = async function () {
      PL.clear(body);
      body.appendChild(h('p', { class: 'small muted' }, 'Reading the activity log\u2026'));
      const a = await api('GET', '/api/audit?limit=' + st.limit);
      PL.clear(body);
      const list = a.entries || [];
      const actions = h('div', { class: 'plans-row' },
        btn('Refresh', { cls: 'sm', icon: 'refresh', onclick: load }),
        list.length < a.total ? btn('Show ' + PL.int(Math.min(a.total, 5000)) + ' entries', { cls: 'sm', onclick: function () { st.limit = 5000; return load(); } }) : null,
        list.length ? btn('Export CSV', { cls: 'sm', icon: 'download', onclick: function () {
          const rows = [['utc', 'action', 'runId', 'detail', 'user', 'machine', 'version']].concat(list.map(function (e) { return [e.utc, e.action, e.runId, e.detail, e.user, e.machine, e.version]; }));
          PL.download('Azure-Storage-Performance-Activity-' + new Date().toISOString().substring(0, 10) + '.csv', '\ufeff' + rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n', 'text/csv');
          toast(PL.int(list.length) + ' entries exported to Downloads', 'ok');
        } }) : null,
        h('span', { class: 'small muted' }, PL.int(list.length) + ' of ' + PL.int(a.total) + ' entries' + (a.sizeBytes ? ' \u00b7 ' + PL.bytes(a.sizeBytes) : '') + (a.rotated ? ' \u00b7 older entries in audit.1.log' : '') + ' \u00b7 times in ' + PL.tzShort()));
      body.appendChild(actions);
      if (!list.length) { body.appendChild(R.note('Nothing recorded yet: entries appear as soon as the tool does something.', 'info')); return; }
      const tb = h('tbody', null, list.map(function (e) {
        return h('tr', null, h('td', { class: 'nowrap' }, PL.local(e.utc).replace(/ \([^)]*\)$/, '')), h('td', null, AUDIT_LABELS[e.action] || e.action), h('td', { class: 'mono small' }, e.runId || ''),
          h('td', { class: 'small' }, e.detail || ''), h('td', { class: 'small muted' }, e.user || ''));
      }));
      body.appendChild(h('div', { class: 'tbl-wrap mt audit-tbl', style: { maxHeight: '380px' } }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'Action'), h('th', null, 'Run'), h('th', null, 'Detail'), h('th', null, 'User'))), tb)));
    };
    load().catch(function (e) { PL.clear(body); body.appendChild(R.note('The activity log could not be read: ' + e.message, 'warn')); });
  }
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
        box.classList.toggle('modal-wide', cur === 'activity');
        SETTINGS_TABS.forEach(function (t) { tabsEl.appendChild(h('button', { type: 'button', role: 'tab', 'aria-selected': cur === t[0] ? 'true' : 'false', class: 'tab' + (cur === t[0] ? ' active' : ''), onclick: function () { cur = t[0]; draw(); } }, t[1])); });
        if (cur === 'engagement') {
          pane.appendChild(h('p', { class: 'muted small' }, 'Who the assessment is for. The names appear in the header, on the Overview and recorder pages, and on the cover of every report.'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Customer name', inp(s.customer, function (v) { s.customer = v; }, { placeholder: 'e.g. Contoso' }), 'Shown in the header and on reports'),
            field('Application name', inp(s.appName, function (v) { s.appName = v; }, { placeholder: 'e.g. the document management system' }), 'Shown in the reports of app-driven tests (activity captures and recorder sessions); leave empty for a generic label'),
            field('Project title', inp(s.project, function (v) { s.project = v; }, { placeholder: 'e.g. Storage migration assessment' }), 'Shown in the header and on the Overview page'),
            field('Default operator', inp(s.operator, function (v) { s.operator = v; }), 'Who runs the tests'),
            field('Default client location', inp(s.clientLocation, function (v) { s.clientLocation = v; }, { placeholder: 'e.g. Data centre 1 - application server' }), 'Where this computer is', 'full')));
        } else if (cur === 'planning') {
          pane.appendChild(h('p', { class: 'muted small' }, 'Used to rate every result (Excellent, Good, Fair, Poor), to mark each acceptance target Pass or Fail, and to estimate how long moving your data takes. Leave a field empty to skip it. Applies to tests started after saving.'));
          pane.appendChild(h('h3', { class: 'settings-h' }, 'Network and data volume'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Network link to Azure (Mbit/s)', numIn('linkMbps', 1, 1000000, 1, 'e.g. 1000', preview), 'Bandwidth between this site and Azure, e.g. 1000 for a 1 Gbit/s ExpressRoute circuit'),
            field('Data to move (TB)', numIn('migrateTB', 0.001, 1000000, 0.1, 'e.g. 25', preview), 'Total volume the migration has to copy'),
            field('Expected production load (\u00d7 the test)', numIn('loadMultiplier', 0.1, 10000, 0.5, 'e.g. 5'), 'How much busier production will be than the tests: the readiness check projects their peak load by this factor against the account\'s scalability targets')));
          preview();
          pane.appendChild(pv);
          pane.appendChild(h('h3', { class: 'settings-h' }, 'Acceptance targets'));
          pane.appendChild(h('div', { class: 'form cols2' },
            field('Download throughput, at least (MiB/s)', numIn('targetDownloadMiBps', 0.01, 1000000, 0.1, 'e.g. 50'), 'Azure to on-premises (reads for the on-premises baseline)'),
            field('Upload throughput, at least (MiB/s)', numIn('targetUploadMiBps', 0.01, 1000000, 0.1, 'e.g. 20'), 'Uploads of the application, measured from the Azure logs (step 5, activity capture)'),
            field('Request latency p95, at most (ms)', numIn('targetLatencyP95Ms', 0.1, 600000, 1, 'e.g. 50'), 'Latency and IOPS tests: 19 of 20 small requests faster than this'),
            field('Operations per second, at least', numIn('targetIops', 1, 10000000, 1, 'e.g. 500'), 'IOPS tests')));
        } else if (cur === 'activity') {
          auditPane(pane);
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
  // A page that awaits data before it draws takes routeLive() first and stops when a newer route() (another page, or the
  // same page again) has cleared the view meanwhile, so two renders never stack up on one page.
  let routeGen = 0;
  function routeLive() { const g = routeGen; return function () { return g === routeGen; }; }
  function route() {
    clearTimers();
    const m = (location.hash || '#/transfer').match(/^#\/([^/?]+)\/?([^?]*)/);
    const page = m ? m[1] : 'transfer';
    const arg = m ? decodeURIComponent(m[2] || '') : '';
    S.page = page;
    document.querySelectorAll('#nav a').forEach(function (a) { a.classList.toggle('active', a.dataset.route === page || (page === 'recorder' && a.dataset.route === 'capture')); });
    PL.clear(view);
    routeGen++;
    const live = routeLive();
    const fn = PAGES[page] || PAGES.transfer;
    Promise.resolve(fn(arg)).catch(function (e) { if (live()) view.appendChild(h('div', { class: 'card' }, h('h2', null, 'Something went wrong'), h('p', { class: 'muted' }, e.message))); });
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
    const live = routeLive();
    const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
    if (!live()) return;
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
    c.authMode = c.authMode || (S.settings.targetAuth === 'sas' || S.settings.targetAuth === 'sharedkey' ? S.settings.targetAuth : 'bearer');
    if (!c.accountName && S.settings.account) { c.accountName = S.settings.account; c.container = c.container || S.settings.container || ''; }
    card.appendChild(h('h2', null, 'Connect to the storage account'));
    card.appendChild(h('p', { class: 'sub' }, 'The storage account, the container and how to sign in. Microsoft Entra ID needs no secret: it uses your Azure sign-in on this computer. A SAS token or an access key stays in the memory of this PowerShell window and is never saved.'));
    card.appendChild(h('div', { class: 'form cols2' },
      field('Storage account', inp(c.accountName, function (v) { c.accountName = v.trim().toLowerCase(); }, { placeholder: 'mystorageaccount', autocomplete: 'off', spellcheck: 'false' })),
      field('Container', inp(c.container, function (v) { c.container = v.trim().toLowerCase(); }, { placeholder: 'documents', autocomplete: 'off', spellcheck: 'false' }))));
    const secretHost = h('div', { class: 'mt' });
    const authCard = function (value, title, text, iconName) {
      const r = h('input', { type: 'radio', name: 'tx-auth', value: value, checked: c.authMode === value ? true : null });
      r.addEventListener('change', function () { c.authMode = value; renderSecret(); });
      return h('label', { class: 'radio-card' }, r, ico(iconName, 22), h('div', null, h('b', null, title), h('span', null, text)));
    };
    const renderSecret = function () {
      PL.clear(secretHost);
      if (c.authMode === 'bearer') {
        const a = S.azure || {};
        const ok = signedIn();
        secretHost.appendChild(h('div', { class: 'check-row' }, h('i', { class: 'dot ' + (ok ? 'ok' : 'warn') }), ico('entra-users', 20),
          h('div', null, h('b', null, ok ? 'Signed in as ' + (a.user || 'the Azure CLI / Az PowerShell account') : a.cliSignedIn && a.tokenError ? 'The Azure sign-in of ' + a.user + ' has expired' : 'Not signed in to Azure on this computer'),
            h('div', { class: 'small muted' }, 'The identity needs Storage Blob Data Reader on the container (the tool only reads). ' + (a.tenantId ? 'Tenant ' + a.tenantId + '. ' : '') + 'For an account in another tenant, enter its tenant ID below.'))));
        secretHost.appendChild(h('div', { class: 'form cols2 mt' }, field('Tenant ID (only for another tenant)', inp(S.settings.tenantId || '', function (v) { settingsSave({ tenantId: v.trim() }); }, { placeholder: 'GUID or domain, optional' }))));
        secretHost.appendChild(h('div', { class: 'actions mt' },
          btn(ok ? 'Sign in again (az login)' : 'Sign in (az login)', { cls: 'sm', icon: 'ext', disabled: !a.cliInstalled, title: a.cliInstalled ? 'Opens the Azure CLI sign-in in a new window' : 'Azure CLI is not installed: use Connect-AzAccount in Az PowerShell, then Refresh', onclick: async function () { await api('POST', '/api/azure/login'); toast('A sign-in window was opened. Complete it, then press Refresh.', 'info', 8000); } }),
          btn('Refresh', { cls: 'sm', icon: 'refresh', onclick: async function () { await refreshAzureStatus(true); renderSecret(); } })));
      } else if (c.authMode === 'sas') secretHost.appendChild(field('SAS token or container SAS URL', inp('', function (v) { c.sasToken = v.trim(); }, { type: 'password', autocomplete: 'off', placeholder: 'sv=...&sp=rl&sig=...' }), 'Needs read and list (rl) on the container. Write permissions are not needed: the tool only reads.'));
      else secretHost.appendChild(field('Access key', inp('', function (v) { c.accountKey = v.trim(); }, { type: 'password', autocomplete: 'off', placeholder: 'key1 or key2' }), 'Azure portal > Storage account > Security + networking > Access keys. It gives full access to the account, although the tool only reads with it.'));
    };
    card.appendChild(h('div', { class: 'lbl mt' }, 'Sign in with'));
    card.appendChild(h('div', { class: 'radio-row mt' }, authCard('bearer', 'Microsoft Entra ID', 'recommended: your Azure sign-in, no secret', 'entra-users'), authCard('sas', 'SAS token', 'read and list, time-limited', 'sas'), authCard('sharedkey', 'Access key', 'Shared Key of the account', 'access-key')));
    card.appendChild(secretHost);
    renderSecret();
    card.appendChild(h('div', { class: 'actions mt' },
      btn('Connect', { cls: 'primary', icon: 'check', onclick: async function () {
        if (!c.accountName || !c.container) throw new Error('Enter the storage account and the container.');
        if (c.authMode === 'sharedkey' && !c.accountKey) throw new Error('Enter an access key, or sign in with Microsoft Entra ID.');
        if (c.authMode === 'sas' && !c.sasToken) throw new Error('Enter the SAS token, or sign in with Microsoft Entra ID.');
        if (c.authMode === 'bearer' && !signedIn()) throw new Error('Sign in to Azure first (Sign in, then Refresh), or use a SAS token or an access key.');
        const body = { accountName: c.accountName, container: c.container, authMode: c.authMode };
        if (c.authMode === 'sharedkey') body.accountKey = c.accountKey;
        if (c.authMode === 'sas') body.sasToken = c.sasToken;
        S.targets = await api('POST', '/api/targets/azure', body);
        c.accountKey = ''; c.sasToken = '';
        T.editConn = false;
        T.az = { prefix: '', folders: [], blobs: [], loaded: false, truncated: false, search: '' };
        T.remote.clear(); T.remoteFolders.clear();
        txPersist();
        settingsSave({ account: S.targets.azure.accountName, container: S.targets.azure.container, targetAuth: c.authMode });
        renderNavStatus();
        toast('Connected to ' + S.targets.azure.accountName + ' / ' + S.targets.azure.container + ' with ' + ({ bearer: 'Microsoft Entra ID', sas: 'the SAS token', sharedkey: 'the access key' })[c.authMode], 'ok');
        route();
      } }),
      az ? btn('Cancel', { cls: 'ghost', onclick: function () { T.editConn = false; route(); } }) : null));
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
    const TA = R.assess(bundle);
    host.appendChild(h('div', { class: 'rpt' }, R.summaryBlock(TA, { compact: true })));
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
    R._secNo = 0;
    host.appendChild(h('div', { class: 'rpt tx-concl mt' }, R._.conclusionSection(TA)));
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
    const live = routeLive();
    const got = await Promise.all([loadRuns().catch(function () { return []; }),
      S.poc === undefined ? api('GET', '/api/poc').then(function (p) { return p && Array.isArray(p.cases) ? p : null; }).catch(function () { return null; }) : S.poc]);
    if (!live()) return;
    const runs = got[0];
    if (S.poc === undefined) S.poc = got[1];
    const az = S.targets.azure, fs = S.targets.fs;
    const synthetic = runs.filter(function (r) { return r.summary.kind !== 'recorder' && r.summary.kind !== 'capture'; });
    const recs = runs.filter(function (r) { return r.summary.kind === 'recorder'; });
    const caps = runs.filter(function (r) { return r.summary.kind === 'capture'; });
    const withEvidence = runs.filter(function (r) { return r.hasMetrics || r.hasLogs || r.hasClassicLogs; }).length;
    const toolRuns = synthetic.filter(function (r) { return !TX_CASES[r.summary.testCase]; });
    view.appendChild(h('div', { class: 'hero' },
      h('div', { class: 'eyebrow' }, 'Storage performance proof of concept'),
      h('h1', null, s.project || 'Azure Blob Storage performance evaluation'),
      h('p', null, 'Measure how fast data comes from Azure Blob Storage and from today\'s on-premises storage (a local disk, an SMB share or NAS, or an NFS mount), capture what your own application does on either, read what Azure Monitor and Windows recorded, and compare - with evidence a third party can verify. Read-only: the tool never creates, changes or deletes anything in Azure or on-premises.'),
      h('div', { class: 'hero-chips' },
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (az ? 'ok' : '') }), ico('storage-account', 16), az ? 'Azure: ' + az.accountName + ' / ' + az.container : 'Azure target not configured'),
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (fs ? 'ok' : '') }), ico('file-share', 16), fs ? 'On-prem: ' + (fs.fsInfo && fs.fsInfo.kindText ? fs.fsInfo.kindText + ' ' : '') + fs.fsPath : 'On-premises target not configured'),
        h('span', { class: 'hero-chip' }, h('i', { class: 'dot ' + (S.azure && S.azure.cliSignedIn && !S.azure.tokenError ? 'ok' : 'warn') }), ico('entra-users', 16), S.azure && S.azure.cliSignedIn ? (S.azure.tokenError ? 'Azure sign-in expired: ' + S.azure.user : 'Signed in: ' + S.azure.user) : 'Azure sign-in optional (needed to fetch evidence)'),
        h('span', { class: 'hero-chip' }, ico('report', 16), runs.length + ' saved run(s)'))));
    const step = function (n, href, title, text, status, iconName) {
      return h('a', { class: 'step', href: href }, h('span', { class: 'sn sni' }, ico(iconName, 20), h('b', null, n)), status ? h('span', { class: 'st' }, status) : null, h('h3', null, title), h('p', null, text));
    };
    const pocCases = S.poc ? S.poc.cases || [] : [];
    const pocLinkedCases = pocCases.filter(function (c) { return (c.runs || []).length; }).length;
    const pocStatus = stepsDone().poc ? tag('signed off', 'ok') : S.poc ? tag(pocLinkedCases + ' of ' + pocCases.length + ' cases with evidence', pocLinkedCases ? 'ok' : '') : tag('optional');
    view.appendChild(h('div', { class: 'steps' },
      step('1', '#/setup', 'Check Azure monitoring', 'See what Azure records for the account, and get the commands your Azure team runs to turn on request logs.', stepsDone().setup ? tag('in place', 'ok') : s.workspaceCustomerId ? tag('workspace set', 'ok') : tag('to do', 'warn'), 'monitor'),
      step('2', '#/targets', 'Connect storage targets', 'An Azure Blob container (key, SAS or Entra ID, read access is enough) and/or an on-premises folder: a local disk, an SMB share or NAS, or an NFS mount.', az || S.targets.fs ? tag((az ? 'Azure' : '') + (az && S.targets.fs ? ' + ' : '') + (S.targets.fs ? 'on-premises' : '') + ' ready', 'ok') : tag('to do', 'warn'), 'storage-account'),
      step('3', '#/data', 'Choose what to read', 'Pick blobs that are already in the container and/or files on the on-premises storage.', S.sel.files.size || S.sel.blobs.size ? tag((S.sel.files.size + S.sel.blobs.size) + ' selected', 'ok') : tag('none selected'), 'files'),
      step('4', '#/run', 'Run tool-driven tests', 'The tool reads the chosen files: bulk retrieval, concurrent users, throughput, latency and IOPS, plus sweeps that find the best parallelism. Run them on Azure, on the on-premises storage (with its Windows performance counters), or on both one after the other to compare.', tag(toolRuns.length + ' run(s)', toolRuns.length ? 'ok' : ''), 'run'),
      step('5', '#/capture', appTestsTitle(), 'Your application makes the requests, on Azure, on on-premises storage or both: tick the sub-tests (bulk upload, bulk download, bulk modify, bulk rename, bulk delete, concurrent operations, IOPS, response time, listing) and the tool captures the window from Azure\'s own records and from the Windows counters and file events of the on-premises folder, one result per sub-test. The recorder times user actions.', tag(caps.length + ' capture(s) \u00b7 ' + recs.length + ' session(s)', caps.length || recs.length ? 'ok' : ''), 'recorder'),
      step('6', '#/results', 'Evidence, reports, comparison', 'Attach Azure Monitor and log evidence, export HTML/PDF reports and AI analysis packs, compare with on-premises storage and test whether a difference is real, present a report full screen.', tag(withEvidence + ' with Azure evidence', withEvidence ? 'ok' : ''), 'report'),
      step('7', '#/poc', 'PoC scorecard and sign-off', 'List the acceptance test cases with their criteria, link the runs that prove each one, and export one scorecard with the evidence inside and a sign-off table.', pocStatus, 'goal')));
    const path = function (iconName, title, text, steps, items) {
      return h('div', { class: 'card path' }, h('h3', { class: 'h-ico' }, ico(iconName, 20), title), h('p', { class: 'small' }, text),
        h('div', { class: 'path-steps' }, steps), h('ul', { class: 'small' }, items.map(function (x) { return h('li', null, x); })));
    };
    view.appendChild(h('div', { class: 'paths' },
      path('recorder', 'App-driven tests', 'Your application makes the requests; the tool reads what Azure recorded for the test window.', ['Steps ', h('b', null, '1, 5 and 6')],
        ['Needs an Azure sign-in with Monitoring Reader on the account and Log Analytics Reader on the workspace.', 'Not needed: storage keys, test files or the on-premises target. Runs on any computer.']),
      path('storage-account', 'Tool-driven tests', 'The tool reads blobs that are already in the container, from the computer whose network path matters.', ['Steps ', h('b', null, '1 to 4, then 6')],
        ['Needs read access to the container (Microsoft Entra ID, SAS or key) and test files in it.', 'The on-premises target is optional: only for a comparison with today\'s storage.']),
      path('file-share', 'Compare with today\'s storage', 'Run the same test type with the same files on the on-premises target and on Azure.', ['Step ', h('b', null, '4'), ' twice, then step ', h('b', null, '6'), ': tick both runs and Compare selected'],
        ['The comparison report checks that the runs are like for like, puts the results side by side and concludes which is faster.'])));
    const trace = [
      ['Test start/end times, file count, total size, concurrent users', 'Every run: UTC windows to the millisecond, minute-aligned; files, bytes and virtual users in the test record', 'Report: Test record'],
      ['What the application did on the storage account during a test: uploads, downloads, requests per second, response times, errors', 'Activity capture: a time window (live, or entered afterwards) analysed from Azure Monitor and the StorageBlobLogs request logs, filtered to the application\'s caller IP, identity or user agent', 'Capture report'],
      ['Document operations: upload, download or view, update (edit or modify), versions, rename, delete', 'Activity capture: every request on a document matched to its operation; an update told from a new upload by the document\'s earlier requests, a rename from a copy followed by a delete of the original', 'Capture report: Document operations'],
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
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' } }, h('b', null, x.name), x.kind === 'recorder' ? tag('App session', 'info') : x.kind === 'capture' ? tag('App activity', 'info') : tag(R.tcInfo(x).title, 'info')),
          h('div', { class: 'small muted' }, PL.local(x.startUtc) + ' \u00b7 ' + (x.kind === 'recorder' ? (x.events || 0) + ' events' : x.kind === 'capture' ? (x.activity ? PL.int(x.activity.requests || 0) + ' requests' : 'waiting for the request logs') : (x.mibps !== undefined ? PL.mibps(x.mibps) + ' \u00b7 ' + PL.bytes(x.bytes) : ''))));
      })) : h('p', { class: 'muted' }, 'No runs yet. Start with the Download test, an app-driven test, or steps 1 to 4.'))));
  };

  // =================================================================== Azure set-up
  const GUIDE_ICONS = { signin: 'subscription', confirm: 'storage-account', workspace: 'log-analytics', diag: 'diagnostic-settings', verify: 'metrics', access: 'entra-roles', network: 'round-trip', export: 'monitor', kql: 'log-analytics', cleanup: 'resource-group' };
  PAGES.setup = async function () {
    const s = S.settings;
    view.appendChild(pageHead('Step 1', 'Azure monitoring set-up', 'Check what Azure records for every test window. Platform metrics (Ingress, Egress, Transactions, latency, availability) are collected by Azure Monitor automatically at 1-minute grain and kept 93 days; a diagnostic setting adds one log record per request in Log Analytics. This tool only reads them: the commands below are for your Azure team, who run them once before testing. The tool never runs them.', null, 'monitor'));
    const evAcct = s.account || (S.targets.azure && S.targets.azure.accountName);
    const guideHost = h('div');
    if (evAcct) view.appendChild(monitoringCard(evAcct, { onResult: function () { renderGuide(); } }));
    const grid = h('div', { class: 'grid g-side', style: evAcct ? { marginTop: '18px' } : null });
    view.appendChild(grid);
    const left = h('div', { class: 'stack' }), right = h('div', { class: 'stack' });
    grid.appendChild(left); grid.appendChild(right);
    const renderGuide = function () {
      PL.clear(guideHost);
      const mon = evAcct && S.monitor[evAcct] ? S.monitor[evAcct].res : null;
      const found = mon ? blobLogSettings(mon)[0] : null;
      const fws = found ? wsOf(mon, found.workspaceId) : null;
      const secs = PLCMD.setup(Object.assign({}, s, {
        container: s.container || (S.targets.azure && S.targets.azure.container),
        diagName: s.diagName || (found && found.name) || '',
        workspace: s.workspace || (fws && fws.name) || '',
        workspaceResourceGroup: s.workspaceResourceGroup || (fws && (!s.workspace || s.workspace === fws.name) && fws.resourceGroup) || ''
      }));
      const states = secs.map(function (sec) { return guideStatus(sec.id, evAcct); });
      const inPlace = states.filter(function (x) { return x.s === 'done'; }).length, needed = states.filter(function (x) { return x.s === 'need'; }).length;
      guideHost.appendChild(R.note(!evAcct || !S.monitor[evAcct] ? 'Each step says whether it is needed once the tool has read the configuration of the account (Azure monitoring check at the top of the page, after sign-in).'
        : needed ? needed + ' step(s) are needed for this account; ' + inPlace + ' are already in place (green) and can be skipped. Only the steps marked Needed have to be run.'
        : 'Nothing is needed for this account: everything the tool uses is already in place (green). The commands stay available for reference.', needed ? 'warn' : 'ok'));
      guideHost.appendChild(h('div', { class: 'tabs mt' }, PLCMD.shells.map(function (sh) {
        return h('button', { type: 'button', class: 'tab' + (S.shell === sh.id ? ' active' : ''), onclick: function () { S.shell = sh.id; renderGuide(); } }, sh.label);
      })));
      secs.forEach(function (sec, i) {
        const code = sec.code[S.shell] || sec.code.kql;
        const shellLabel = sec.code[S.shell] ? (PLCMD.shells.find(function (x) { return x.id === S.shell; }) || {}).label : 'KQL';
        const st = states[i];
        const box = code ? codeBox(code, shellLabel) : null;
        guideHost.appendChild(h('div', { class: 'guide-step' + (st.s === 'done' ? ' done' : '') }, h('div', { class: 'gn gni' }, ico(GUIDE_ICONS[sec.id] || 'monitor', 20), h('b', null, String(i + 1))),
          h('div', null, h('h3', null, sec.title),
            h('div', { class: 'guide-status ' + st.s }, st.s === 'done' ? icon('check') : null, h('b', null, { done: 'Already in place', need: 'Needed', info: 'Optional', unknown: 'Not checked yet' }[st.s]), ' ' + st.t),
            h('p', null, sec.why),
            box && st.s === 'done' ? h('details', { class: 'adv mt' }, h('summary', null, 'Show the commands anyway'), box) : box)));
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
        field('Log Analytics workspace', inp(s.workspace, upd('workspace'), { placeholder: 'law-blob-perf, or the one the check finds' })),
        field('Workspace resource group', inp(s.workspaceResourceGroup, upd('workspaceResourceGroup'), { placeholder: 'same as account' })),
        field('Diagnostic setting name', inp(s.diagName, upd('diagName'), { placeholder: 'blob-perf-diagnostics, or the one the check finds' })),
        field('Workspace ID (GUID)', inp(s.workspaceCustomerId, upd('workspaceCustomerId'), { placeholder: 'filled by Check configuration' }), 'Needed to fetch logs'),
        field('Principal object ID for RBAC (optional)', inp(s.principal, upd('principal')), 'User/group that runs the tool with Entra ID', 'span2'))));
    left.appendChild(h('div', { class: 'card' }, h('h2', null, 'Commands for your Azure team'), h('p', { class: 'sub' }, 'Why they are here: the tool only reads, so anything that has to be set up in Azure (a workspace, the diagnostic setting that records every request, read roles) is done by your Azure team. Each step below says whether this account needs it: steps already in place have a green check and can be skipped. The tool never runs these commands. The Azure CLI blocks work in Windows PowerShell / PowerShell 7 or in Bash (Azure Cloud Shell); Az PowerShell needs Az.Accounts, Az.Storage, Az.Monitor and Az.OperationalInsights.'), guideHost));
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
    if (evAcct) right.appendChild(evidenceCard(evAcct));
    else right.appendChild(h('div', { class: 'card' }, h('h2', { class: 'h-ico' }, ico('diagnostic-settings', 22), 'Azure Monitor configuration'), R.note('Enter the storage account in Parameters (or press Find account): the tool then reads, with your sign-in, every diagnostic setting of the account and where it sends its metrics and request logs.', 'info')));
    right.appendChild(inspectCard());
    right.appendChild(h('div', { class: 'card' }, h('h2', null, 'What is collected'),
      h('ul', { class: 'small', style: { paddingLeft: '18px', margin: '6px 0 0' } },
        h('li', null, h('b', null, 'Ingress / Egress'), ' (bytes, Total, per minute) split by ApiName - shown as MiB/s = bytes / 60 s.'),
        h('li', null, h('b', null, 'Transactions'), ' split by ApiName and ResponseType - failed and throttled requests (ServerBusyError, ServerTimeoutError, Client*ThrottlingError).'),
        h('li', null, h('b', null, 'Success Server Latency'), ' (storage processing) and ', h('b', null, 'Success E2E Latency'), ' (includes network to the client) - average, minimum and maximum per minute.'),
        h('li', null, h('b', null, 'StorageBlobLogs'), ' - one row per request with DurationMs, ServerLatencyMs, sizes, caller IP and the client request ID the tool sends, so every tool request is matched one-to-one.'),
        h('li', null, 'Metrics appear in 1-3 minutes. Azure stamps storage minutes after aggregating them, so traffic can show up a minute later than it happened; the report measures and aligns this delay. Logs (with exact request times) arrive in about 5-10 minutes.'))));
  };

  // =================================================================== Azure Monitor configuration of the account
  // Every diagnostic setting of the account and of its blob, file, queue and table services: what each one sends and
  // where to, the Log Analytics workspaces they use, whether blob request records arrive there, and whether this
  // sign-in can read them. Read with the signed-in identity; nothing is changed.
  async function monitoring(acct, force) {
    const c = S.monitor[acct];
    if (c && !force && Date.now() - c.at < READY_TTL) return c.res;
    const r = await api('POST', '/api/azure/monitoring', { accountName: acct, resourceId: resourceId(acct) });
    const res = await waitJob(r.jobId);
    S.monitor[acct] = { at: Date.now(), res: res };
    adoptMonitoring(acct, res);
    renderNavDone();
    return res;
  }
  function logOn(st, c) { return (st.logs || []).some(function (l) { return l.enabled && (l.category === c || /^allLogs$/i.test(l.category)); }); }
  // Settings on the blob service that send StorageRead and StorageWrite (or all logs) to a workspace.
  function blobLogSettings(res) {
    const blob = (res.scopes || []).find(function (sc) { return sc.scope === 'blob'; }) || { settings: [] };
    return (blob.settings || []).filter(function (st) { return st.workspaceId && logOn(st, 'StorageRead') && logOn(st, 'StorageWrite'); });
  }
  function wsOf(res, id) { return (res.workspaces || []).find(function (w) { return String(w.id).toLowerCase() === String(id || '').toLowerCase(); }) || null; }
  function adoptMonitoring(acct, res) {
    const a = res.account || {}, s = S.settings, patch = {};
    if (a.ok && (!s.account || s.account === acct)) {
      if (s.account !== acct) patch.account = acct;
      if (s.subscriptionId !== a.subscriptionId) patch.subscriptionId = a.subscriptionId;
      if (s.resourceGroup !== a.resourceGroup) patch.resourceGroup = a.resourceGroup;
      if (a.location && s.location !== a.location) patch.location = a.location;
    }
    const used = blobLogSettings(res).map(function (st) { return wsOf(res, st.workspaceId); }).filter(function (w) { return w && w.customerId; });
    if (used.length && !used.some(function (w) { return w.customerId === s.workspaceCustomerId; })) {
      patch.workspaceCustomerId = used[0].customerId; patch.workspace = used[0].name; patch.workspaceResourceGroup = used[0].resourceGroup;
    }
    if (Object.keys(patch).length) settingsSave(patch);
  }
  const SCOPE_LABEL = { account: 'Account', blob: 'Blob', file: 'File', queue: 'Queue', table: 'Table' };
  function destOf(res, st) {
    const out = [];
    if (st.workspaceId) { const w = wsOf(res, st.workspaceId); out.push(h('div', null, ico('log-analytics', 14), ' Log Analytics: ', h('b', null, (w && w.name) || short(st.workspaceId)), h('span', { class: 'muted' }, ' (' + ((w && w.resourceGroup) || '') + ')'), st.destinationType ? h('span', { class: 'muted' }, ' \u00b7 ' + (st.destinationType === 'Dedicated' ? 'resource-specific tables' : st.destinationType)) : null)); }
    if (st.storageAccountId) out.push(h('div', null, ico('storage-account', 14), ' Archive to storage account ', h('b', null, short(st.storageAccountId))));
    if (st.eventHubRuleId) out.push(h('div', null, ico('monitor', 14), ' Event hub ', h('b', null, st.eventHubName || short(String(st.eventHubRuleId).replace(/\/authorizationrules\/.*$/i, '')))));
    if (st.partnerId) out.push(h('div', null, 'Partner solution ', h('b', null, short(st.partnerId))));
    return out.length ? out : h('span', { class: 'muted' }, 'no destination');
  }
  function catTags(list) {
    if (!list || !list.length) return h('span', { class: 'muted' }, '-');
    return h('div', { class: 'cat-tags' }, list.map(function (l) { return tag((l.enabled ? '\u2713 ' : '\u2715 ') + l.category, l.enabled ? 'ok' : 'miss'); }));
  }
  function manualCheck(acct) {
    const rid = resourceId(acct) || '/subscriptions/<subscription-id>/resourceGroups/<resource-group>/providers/Microsoft.Storage/storageAccounts/' + acct;
    return h('details', { class: 'adv mt' }, h('summary', null, 'How to check it yourself (Azure portal, Azure CLI, KQL)'),
      h('ol', { class: 'small', style: { paddingLeft: '18px' } },
        h('li', null, 'Azure portal: open the storage account, then Monitoring > Diagnostic settings. There is one row for the account (metrics only) and one each for blob, queue, table and file. "Edit setting" shows the categories and the destination workspace.'),
        h('li', null, 'Azure CLI, in any shell: the settings of the blob service, then of the account.'),
        h('li', null, 'In the workspace (Logs blade): blob request records of the last 24 hours per category.')),
      codeBox('az monitor diagnostic-settings list --resource "' + rid + '/blobServices/default" -o table\naz monitor diagnostic-settings list --resource "' + rid + '" -o table', 'Azure CLI'),
      codeBox('StorageBlobLogs\n| where TimeGenerated > ago(1d)\n| where AccountName =~ "' + acct + '"\n| summarize Records = count(), Latest = max(TimeGenerated) by Category', 'KQL'));
  }
  // Whether a set-up step is needed for this account, from the Azure Monitor configuration the tool read.
  // s: done (already in place), need, info (optional) or unknown (not checked yet); t: the reason.
  function guideStatus(id, acct) {
    const mon = acct && S.monitor[acct] ? S.monitor[acct].res : null;
    const a = mon && mon.account && mon.account.ok ? mon.account : null;
    const blob = mon ? blobLogSettings(mon) : [];
    const ws = blob.length ? wsOf(mon, blob[0].workspaceId) : null;
    const logsOk = !!(ws && ws.logs && ws.logs.ok);
    const metricsOk = !!(mon && mon.metrics && mon.metrics.ok);
    const unknown = { s: 'unknown', t: 'Sign in and let the tool read the configuration of the account (top of this page) to see whether this step is needed.' };
    const az = S.targets.azure;
    switch (id) {
      case 'signin': return { s: 'info', t: 'Only for whoever runs the commands below, in their own shell. The tool itself uses your sign-in on this computer and needs none of these commands.' };
      case 'confirm': return a ? { s: 'done', t: 'The tool read it: ' + [a.kind, a.sku, a.location].filter(Boolean).join(', ') + '.' } : mon ? { s: 'info', t: 'Optional: the account could not be read with this sign-in.' } : unknown;
      case 'workspace': return ws && ws.name ? { s: 'done', t: 'Workspace ' + ws.name + ' (resource group ' + ws.resourceGroup + ') already receives the blob request logs of ' + acct + '.' } : mon ? { s: 'need', t: 'No Log Analytics workspace receives the blob request logs of ' + acct + ' yet. Skip it if your team reuses an existing workspace.' } : unknown;
      case 'diag':
        if (!mon) return unknown;
        if (!blob.length) return { s: 'need', t: 'No diagnostic setting sends the blob request logs of ' + acct + ' to a workspace, so Azure keeps no record per request: app-driven tests cannot be analysed and tool runs get no request logs.' };
        return logOn(blob[0], 'StorageDelete') ? { s: 'done', t: 'Setting ' + blob[0].name + ' already sends StorageRead, StorageWrite and StorageDelete to ' + ((ws && ws.name) || 'the workspace') + '.' } : { s: 'need', t: 'Setting ' + blob[0].name + ' sends reads and writes but not StorageDelete: add it, or deletes are not recorded.' };
      case 'verify': return logsOk ? { s: 'done', t: 'The tool checked it: ' + PL.int(ws.logs.records24h || 0) + ' request records of ' + acct + ' in the last 24 hours, readable with this sign-in.' } : mon ? { s: 'need', t: 'Run it after the diagnostic setting is in place, to see that records arrive.' } : unknown;
      case 'access':
        if (!mon) return unknown;
        return metricsOk && logsOk ? { s: 'done', t: 'This sign-in can read the metrics and the request logs (enough for app-driven tests).' + (az ? ' The container is connected with ' + ({ bearer: 'Microsoft Entra ID', sas: 'a SAS token', sharedkey: 'the access key' }[az.authMode] || az.authMode) + ' for tool-driven tests.' : ' Tool-driven tests also need read access to the container (option A, B or C).') }
          : { s: 'need', t: (metricsOk ? '' : 'This sign-in cannot read the metrics of the account (Monitoring Reader). ') + (logsOk ? '' : 'This sign-in cannot query the request logs (Log Analytics Reader on the workspace). ') + 'Option D gives both.' };
      case 'network': return { s: 'info', t: 'Optional: the tool records the same details (DNS, proxy, TCP, TLS, round trip) before every test.' };
      case 'export': return metricsOk ? { s: 'done', t: 'The tool reads the metrics itself with this sign-in. Only needed on a computer without an Azure sign-in, to import them into a run.' } : { s: 'info', t: 'Only needed when the tool cannot sign in to Azure: your team exports the metrics and you import the JSON into the run.' };
      case 'kql': return { s: 'info', t: 'Optional: the tool runs these queries itself; they are here for your own analysis in the Logs blade.' };
      case 'cleanup': return { s: 'info', t: 'Only after the evaluation, and only if the diagnostic setting was created just for it' + (blob.length ? ' (the command uses ' + blob[0].name + ', the setting the tool found)' : '') + '.' };
      default: return { s: 'info', t: '' };
    }
  }

  function monitoringCard(acct, opts) {
    const card = h('div', { class: 'card mon-card' });
    const load = async function (force) {
      if (!S.azure) await refreshAzureStatus();
      const cached = S.monitor[acct];
      if (!mayTryAzure()) { draw(cached ? cached.res : null, null, false); return; }
      if (cached && !force && Date.now() - cached.at < READY_TTL) { draw(cached.res, null, false); return; }
      draw(cached ? cached.res : null, null, true);
      try { const res = await monitoring(acct, true); if (card.isConnected) draw(res, null, false); }
      catch (e) { if (card.isConnected) draw(null, e.message, false); }
    };
    const draw = function (res, err, busy) {
      PL.clear(card);
      if (res && opts && opts.onResult) Promise.resolve().then(function () { opts.onResult(res); });
      card.appendChild(h('div', { class: 'card-h' },
        h('div', null, h('h2', { class: 'h-ico' }, ico('diagnostic-settings', 22), 'Azure Monitor on ' + acct),
          h('p', { class: 'sub' }, 'Where this storage account sends its metrics and request logs, read from Azure with your sign-in (nothing is changed).')),
        h('div', { class: 'actions' }, btn('Check again', { cls: 'sm', icon: 'refresh', onclick: function () { return load(true); } }))));
      if (busy) card.appendChild(h('div', { class: 'progress indet' }, h('div')));
      if (!res) {
        card.appendChild(R.note(err ? 'The check failed: ' + err : !mayTryAzure() ? 'Sign in to Azure on this computer (Azure sign-in card, or az login) and the tool reads the configuration itself. Without a sign-in, check it in the portal or with the commands below.' : 'Reading the diagnostic settings of the account and its services\u2026', err ? 'bad' : 'info'));
        card.appendChild(manualCheck(acct));
        return;
      }
      const a = res.account || {};
      if (!a.ok) { card.appendChild(R.note((a.error || 'The storage account could not be read with this sign-in.') + ' If the account is in another subscription or tenant than your default sign-in, enter its Subscription ID and Tenant ID under Parameters (or sign in with az login --tenant <tenant ID>), then press Check again.', 'bad')); card.appendChild(manualCheck(acct)); return; }
      const m = res.metrics || {}, good = blobLogSettings(res), s = S.settings;
      const rows = [];
      rows.push([m.ok ? 'ok' : 'bad', 'metrics', 'Azure Monitor metrics', m.ok ? 'On: Azure collects them for every storage account without a setting (1-minute grain, kept 93 days), and your sign-in can read them' + (m.transactionsLastHour !== undefined ? ' (' + PL.int(m.transactionsLastHour) + ' transactions in the last hour).' : '.') : 'Your sign-in cannot read them' + (m.status === 403 ? ' (it needs Monitoring Reader or Reader on the account)' : '') + ': ' + (m.error || '')]);
      if (good.length) {
        const st = good[0], w = wsOf(res, st.workspaceId) || {};
        const del = logOn(st, 'StorageDelete');
        rows.push([del ? 'ok' : 'warn', 'diagnostic-settings', 'Blob request logs', 'On: setting "' + st.name + '" sends StorageRead, StorageWrite' + (del ? ' and StorageDelete' : ' (StorageDelete is off, so deletes are not logged)') + ' to Log Analytics workspace ' + (w.name || short(st.workspaceId)) + (w.resourceGroup ? ' in resource group ' + w.resourceGroup : '') + (good.length > 1 ? ', and ' + (good.length - 1) + ' more setting(s)' : '') + '.']);
        const l = w.logs || {};
        rows.push([l.ok && l.records24h > 0 ? 'ok' : l.ok ? 'warn' : 'bad', 'log-analytics', 'Records in the workspace', !w.customerId ? 'The workspace could not be read: ' + (w.error || 'no access') : l.ok ? (l.records24h > 0 ? PL.int(l.records24h) + ' blob request records of ' + acct + ' in the last 24 hours, the latest ' + ago(l.lastRecordUtc) + '; your sign-in can query them.' : (l.tableMissing ? 'No StorageBlobLogs table yet: no record has arrived in this workspace so far.' : 'No records of ' + acct + ' in the last 24 hours (no traffic, or the setting is new).')) : 'Your sign-in cannot query the workspace' + (l.status === 403 ? ' (it needs Log Analytics Reader on the workspace)' : '') + ': ' + (l.error || '')]);
      } else rows.push(['bad', 'diagnostic-settings', 'Blob request logs', 'Off: no diagnostic setting sends the blob service\'s StorageRead and StorageWrite logs to a Log Analytics workspace, so Azure keeps no per-request record. Your Azure team can add one with step 4 of the commands on this page (this tool never changes it).']);
      card.appendChild(h('div', { class: 'mon-checks' }, rows.map(function (r) {
        return h('div', { class: 'check-row' }, h('i', { class: 'dot ' + r[0] }), ico(r[1], 20), h('div', null, h('b', null, r[2]), h('div', { class: 'small muted' }, r[3])));
      })));
      const list = [];
      (res.scopes || []).forEach(function (sc) {
        if (!(sc.settings || []).length) list.push({ sc: sc, none: true });
        else sc.settings.forEach(function (st) { list.push({ sc: sc, st: st }); });
      });
      card.appendChild(h('h3', { class: 'mt' }, 'Diagnostic settings'));
      card.appendChild(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl mon-tbl' },
        h('thead', null, h('tr', null, h('th', null, 'Scope'), h('th', null, 'Setting'), h('th', null, 'Logs sent'), h('th', null, 'Metrics sent'), h('th', null, 'Destination'))),
        h('tbody', null, list.map(function (x) {
          if (x.none) return h('tr', { class: 'muted' }, h('td', null, h('b', null, SCOPE_LABEL[x.sc.scope] || x.sc.scope)), h('td', { colspan: 4 }, x.sc.error ? 'Could not be read: ' + x.sc.error : 'No diagnostic setting'));
          const st = x.st;
          return h('tr', null, h('td', null, h('b', null, SCOPE_LABEL[x.sc.scope] || x.sc.scope)),
            h('td', null, st.name, st.lastModifiedAt || st.createdAt ? h('div', { class: 'small muted' }, 'changed ' + PL.local(st.lastModifiedAt || st.createdAt, false) + (st.lastModifiedBy || st.createdBy ? ' by ' + (st.lastModifiedBy || st.createdBy) : '')) : null),
            h('td', null, x.sc.scope === 'account' ? h('span', { class: 'muted small' }, 'none at account level') : catTags(st.logs)),
            h('td', null, catTags(st.metrics)), h('td', { class: 'small' }, destOf(res, st)));
        })))));
      if ((res.workspaces || []).length) {
        card.appendChild(h('h3', { class: 'mt' }, 'Log Analytics workspaces'));
        card.appendChild(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl mon-tbl' },
          h('thead', null, h('tr', null, h('th', null, 'Workspace'), h('th', null, 'Workspace ID'), h('th', { class: 'num' }, 'Blob records, 24 h'), h('th', null, 'Your access'), h('th', null, ''))),
          h('tbody', null, res.workspaces.map(function (w) {
            const l = w.logs || {};
            const mine = w.customerId && w.customerId === s.workspaceCustomerId;
            const cats = (l.categories || []).map(function (c) { return c.category.replace(/^Storage/, '') + ' ' + PL.int(c.records); }).join(', ');
            return h('tr', null,
              h('td', null, h('b', null, w.name || short(w.id)), mine ? [' ', tag('used by this tool', 'ok')] : null, h('div', { class: 'small muted' }, [w.resourceGroup, w.location, w.retentionDays ? w.retentionDays + ' days retention' : '', w.queryAccess === 'Disabled' ? 'public query access disabled' : ''].filter(Boolean).join(' \u00b7 '))),
              h('td', { class: 'mono small' }, w.customerId || (w.error ? 'not readable' : '-')),
              h('td', { class: 'num' }, l.ok ? PL.int(l.records24h || 0) : '-', cats ? h('div', { class: 'small muted' }, cats) : null),
              h('td', { class: 'small' }, l.ok ? tag('can query', 'ok') : w.customerId ? tag(l.status === 403 ? 'no Log Analytics Reader' : 'cannot query', 'bad') : tag(w.status === 403 ? 'no access' : 'not readable', 'warn')),
              h('td', { class: 'right' }, w.customerId && !mine ? btn('Use for this tool', { cls: 'sm ghost', onclick: function () { settingsSave({ workspaceCustomerId: w.customerId, workspace: w.name, workspaceResourceGroup: w.resourceGroup }); toast('This tool now reads request logs from ' + w.name, 'ok'); route(); } }) : null));
          })))));
      }
      card.appendChild(h('div', { class: 'ev-foot' }, h('span', { class: 'small muted' }, 'Checked ' + PL.local(res.checkedUtc) + ' \u00b7 ' + (a.kind || '') + ' ' + (a.sku || '') + ' \u00b7 ' + (a.location || '') + ' \u00b7 resource group ' + a.resourceGroup)));
      card.appendChild(manualCheck(acct));
    };
    draw(S.monitor[acct] ? S.monitor[acct].res : null, null, false);
    load(false);
    return card;
  }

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
      ['info', 'Blob endpoint', (p.primaryEndpoints || {}).blob || '-', 'blob']
    ];
    card.appendChild(h('div', { class: 'stack' }, checks.map(function (c) {
      return h('div', { class: 'check-row' }, h('i', { class: 'dot ' + c[0] }), ico(c[3], 20), h('div', null, h('b', null, c[1]), h('div', { class: 'small muted' }, c[2])));
    })));
    const lim = R.accountLimits(acct), list = R.accountChecks(acct, res.blobService, null);
    card.appendChild(h('h3', { class: 'settings-h' }, 'Readiness: security, resilience and data protection'));
    if (lim) card.appendChild(h('p', { class: 'small muted' }, h('b', null, 'Scalability targets: '), lim.premium ? lim.basis : PL.int(lim.rps) + ' requests per second, ' + lim.ingressGbps + ' Gbps ingress and ' + lim.egressGbps + ' Gbps egress (' + lim.basis.replace(/\.$/, '') + '). Each report compares its test\'s peak load with them.'));
    card.appendChild(h('ul', { class: 'rpt-checks' }, list.map(function (c) { return h('li', { class: c.tone }, h('b', null, c.label), h('span', null, c.text)); })));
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
  // StorageBlobLogs usually arrive within 5-15 minutes. The second metrics pass picks up late minutes. Captures are analysed
  // (activity and request rows) on C_DUE; the last pass is 21 minutes after the window, when the logs have settled.
  const M_DUE = [150, 420], L_DUE = [300, 600, 960, 1500], C_DUE = [180, 420, 780, 1260];
  const COLLECT_KEY = 'perflab.collect';
  function collectSave() { try { sessionStorage.setItem(COLLECT_KEY, JSON.stringify(S.collect)); } catch (e) { } }
  function collectRestore() { try { S.collect = JSON.parse(sessionStorage.getItem(COLLECT_KEY) || '[]') || []; } catch (e) { S.collect = []; } }
  function collectItem(id) { return S.collect.find(function (x) { return x.id === id; }) || null; }
  function allDone(x) { return x.mDone && x.lDone && x.aDone !== false; }
  function collectQueue(runId, acct, cap) {
    if (!runId || !acct || S.settings.autoEvidence === false) return;
    S.collect = S.collect.filter(function (x) { return x.id !== runId; });
    S.collect.push({ id: runId, acct: acct, added: Date.now(), end: 0, m: 0, l: 0, a: 0, mDone: false, lDone: false, aDone: !cap, cap: !!cap, rows: 0 });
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
    if (!allDone(x) && !signedIn()) return 'Waiting for an Azure sign-in to collect the Azure evidence.';
    const mt = x.mDone ? (x.mErr ? 'metrics: ' + x.mErr : 'metrics attached') : (x.mGot ? 'metrics attached, final pass ' : 'metrics ') + dueIn(x.end + M_DUE[x.m] * 1000);
    if (x.cap) {
      const at = x.aDone ? (x.aErr ? 'analysis: ' + x.aErr : 'analysis complete (' + PL.int(x.rows) + ' requests)') : (x.aGot ? 'analysed ' + PL.int(x.rows) + ' requests so far, again ' : 'request logs analysed ') + dueIn(x.end + C_DUE[x.a] * 1000);
      return 'Azure evidence is collected automatically: ' + mt + ' \u00b7 ' + at + '.';
    }
    const lt = x.lDone ? (x.lErr ? 'request logs: ' + x.lErr : 'request logs attached (' + PL.int(x.rows) + ' records)') : 'request logs ' + dueIn(x.end + L_DUE[x.l] * 1000) + (x.l ? ' (' + PL.int(x.rows) + ' records so far)' : '');
    return 'Azure evidence is collected automatically: ' + mt + ' \u00b7 ' + lt + '.';
  }
  function collectReady(acct) { const r = freshReadiness(acct) || (S.ready[acct] && S.ready[acct].res); return r && r.account && r.account.ok ? r : null; }
  // After Stop: what the tool does next, step by step, with the time of each step. It only reads Azure.
  function capTimeline(x, run) {
    const end = x.end || Date.parse(run.endUtc) || Date.now(), passes = C_DUE.length, nextDue = x.a < passes ? end + C_DUE[x.a] * 1000 : 0;
    const step = function (state, title, text) { return h('div', { class: 'cap-step ' + state }, h('i', null, state === 'done' ? '\u2713' : state === 'bad' ? '!' : ''), h('div', null, h('b', null, title), h('div', { class: 'small muted' }, text))); };
    const steps = [
      step('done', 'Window saved', PL.dur(run.durationMs) + ' up to ' + R.capClock(Date.parse(run.endUtc)) + ', ' + PL.int((run.markers || []).length) + ' marker(s). This tool sent nothing to the storage account.'),
      step(x.mGot ? 'done' : x.mErr ? 'bad' : 'wait', 'Azure Monitor metrics', x.mGot ? (x.mDone ? 'attached' : 'attached; read again ' + dueIn(end + M_DUE[Math.min(x.m, M_DUE.length - 1)] * 1000)) : x.mErr || 'read ' + dueIn(end + M_DUE[0] * 1000)),
      step(x.aGot ? 'done' : x.aErr ? 'bad' : 'wait', 'Request logs analysed', x.aErr || (x.aGot ? 'pass ' + Math.min(x.a, passes) + ' of ' + passes + ': ' + PL.int(x.rows) + ' requests' + (nextDue ? '; next pass ' + dueIn(nextDue) : '') : 'first pass ' + dueIn(end + C_DUE[0] * 1000))),
      step(x.aDone ? 'done' : 'wait', 'Final result', x.aDone ? 'the logs have settled' : dueIn(end + C_DUE[passes - 1] * 1000) + ', when the logs have settled')
    ];
    if (!signedIn()) steps.push(step('bad', 'Azure sign-in needed', 'Sign in on this computer (az login) so the tool can read Azure Monitor and the request logs.'));
    return h('div', { class: 'cap-steps' }, steps);
  }
  let collectBusy = false;
  async function collectTick() {
    if (collectBusy || !S.collect.length) return;
    collectBusy = true;
    try {
      const now = Date.now();
      S.collect = S.collect.filter(function (x) { return !allDone(x) || now - (x.doneAt || now) < 30 * 60000; });
      if (S.collect.some(function (x) { return !x.end; })) {
        const runs = await loadRuns();
        S.collect.forEach(function (x) {
          if (x.end) return;
          const r = runs.find(function (y) { return y.summary.runId === x.id; });
          if (!r) { if (now - x.added > 6 * 3600000) { x.mDone = x.lDone = x.aDone = true; x.doneAt = now; } return; }
          const sm = r.summary, ref = sm.azure || {}, ready = collectReady(x.acct);
          x.end = Date.parse(sm.windowEndUtc || sm.endUtc) || now;
          x.need = sm.requests || 0;
          x.rid = (ready && ready.account.id) || ref.resourceId || resourceId(x.acct);
          x.ws = (x.cap && ref.workspaceId) || (ready && ready.workspace && ready.workspace.receivesLogs && ready.workspace.customerId) || ref.workspaceId || S.settings.workspaceCustomerId || '';
          if (sm.target && sm.target.kind && sm.target.kind !== 'azure') { x.mDone = x.lDone = x.aDone = true; x.doneAt = now; }
        });
      }
      if (signedIn()) {
        for (const x of S.collect) {
          if (!x.end) continue;
          if (!x.mDone && Date.now() >= x.end + M_DUE[x.m] * 1000) await collectMetrics(x);
          if (x.cap) { if (!x.aDone && Date.now() >= x.end + C_DUE[x.a] * 1000) await collectActivity(x); }
          else if (!x.lDone && Date.now() >= x.end + L_DUE[x.l] * 1000) await collectLogs(x);
          if (allDone(x) && !x.doneAt) x.doneAt = Date.now();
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
  // A capture: the activity analysis and the request rows, read again until the logs have settled.
  async function collectActivity(x) {
    if (!x.ws) { x.aDone = x.lDone = true; x.aErr = 'no Log Analytics workspace (Azure monitoring set-up shows where the request logs go)'; return; }
    x.a++;
    try {
      const r = await api('POST', '/api/runs/' + encodeURIComponent(x.id) + '/azure-activity', { workspaceId: x.ws });
      const res = await waitJob(r.jobId);
      const first = !x.aGot;
      x.aGot = true;
      x.rows = res.requests || 0;
      if (res.settled || res.tableMissing || x.a >= C_DUE.length) x.aDone = true;
      try { const l = await api('POST', '/api/runs/' + encodeURIComponent(x.id) + '/azure-logs', { workspaceId: x.ws }); await waitJob(l.jobId); } catch (e) { }
      if (x.aDone) x.lDone = true;
      evidenceArrived(x, first || x.aDone ? 'Activity of ' + x.id + (x.aDone ? ' analysed: ' : ' analysed so far: ') + PL.int(x.rows) + ' requests' : '');
    } catch (e) {
      if (x.a >= C_DUE.length || /\b40[13]\b|Forbidden|InsufficientAccess/i.test(e.message)) { x.aDone = x.lDone = true; x.aErr = e.message.length > 160 ? e.message.substring(0, 160) + '\u2026' : e.message; }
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
    const live = routeLive();
    await loadTargets();
    if (!live()) return;
    view.appendChild(pageHead('Step 2', 'Storage targets', 'Connect what the tool-driven tests read: an Azure Blob container, an on-premises folder (a local disk, an SMB share or NAS, or an NFS mount), or both to compare them. The same tests run against either; for on-premises storage the tool also records the Windows performance counters of the storage during each test, as Performance Monitor would. App-driven tests (step 5) need no target. Read access is enough: the tool never writes to either. Secrets stay in the memory of the PowerShell process and are never written to disk or reports.', null, 'storage-account'));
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
    let status = cur ? tag('configured', 'ok') : tag('not configured');
    card.appendChild(h('div', { class: 'card-h' }, h('div', { class: 'card-h-ico' }, h('span', { class: 'tx-ico cloud' }, ico('storage-account', 24, 'Azure Storage account')), h('div', null, h('h2', null, 'Azure Blob Storage'), h('p', { class: 'sub' }, 'The storage account and container to evaluate.'))), status));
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
        const saved = tag('configured', 'ok');
        status.replaceWith(saved);
        status = saved;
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
    const info = cur && cur.fsInfo;
    let status = cur ? tag(info && info.kindText ? info.kindText : 'configured', 'ok') : tag('not configured');
    const setStatus = function (text) { const n = tag(text, 'ok'); status.replaceWith(n); status = n; };
    card.appendChild(h('div', { class: 'card-h' }, h('div', { class: 'card-h-ico' }, h('span', { class: 'tx-ico onprem' }, ico('file-share', 24)), h('div', null, h('h2', null, 'On-premises storage'), h('p', { class: 'sub' }, 'A local disk, an SMB share or NAS (\\\\server\\share), or an NFS mount: the storage the application uses today. It is tested like Azure, with the same tests, and during each test the tool records the Windows performance counters of the storage (latency, queue length, IOPS, throughput, busy time: what Performance Monitor shows). Use it on its own, or next to Azure to compare. The tool only reads files here: it never writes, changes or deletes anything.'))), status));
    card.appendChild(h('div', { class: 'form' },
      field('Folder path', h('div', { style: { display: 'flex', gap: '8px' } }, pathInput, btn('Browse', { icon: 'folder', onclick: function () { return pickFolder(f.fsPath, function (p) { f.fsPath = p; pathInput.value = p; }); } })), 'Choose the files to read on the Test files page (On-premises files). For counters that match the application, run the tool on the application server.'),
      field('Label', inp(f.label, function (v) { f.label = v; }))));
    if (info) card.appendChild(R.kv(R.op.identity(info, null).filter(function (r) { return r[0] !== 'Folder'; }).slice(0, 8)));
    card.appendChild(h('div', { class: 'actions mt' },
      btn('Save and test access', { cls: 'primary', icon: 'check', onclick: async function () {
        S.targets = await api('POST', '/api/targets/fs', f);
        settingsSave({ fsPath: f.fsPath, fsLabel: f.label });
        renderNavStatus();
        setStatus('configured');
        await testTarget('fs', probeHost);
        const kind = S.probe.fs && S.probe.fs.fsInfo && S.probe.fs.fsInfo.kindText;
        if (kind) setStatus(kind);
      } }),
      cur ? btn('Test again', { icon: 'refresh', onclick: function () { return testTarget('fs', probeHost); } }) : null,
      cur ? btn('Clear', { cls: 'ghost', onclick: async function () { S.targets = await api('POST', '/api/targets/clear', { kind: 'fs' }); S.probe.fs = null; route(); } }) : null));
    card.appendChild(R.note('Reads bypass the Windows file cache by default, so they come from the storage itself (a cache in the array or file server can still answer). Shared storage serves other workloads at the same time: the counters show the whole volume or share, so results describe what this computer experienced during the test window.', 'info'));
    if (S.probe.fs) probeHost.appendChild(probeView(S.probe.fs));
    card.appendChild(probeHost);
    return card;
  }

  async function testTarget(kind, host) {
    PL.clear(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    host.appendChild(h('p', { class: 'small muted' }, kind === 'fs' ? 'Reading what the folder is, the network path to its server, the Windows counters available for it and read access (nothing is written)...' : 'Probing DNS, TCP, TLS, HTTP round trips, clock offset and read access (nothing is written)...'));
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
    if (p.fsInfo) {
      box.appendChild(R.kv(R.op.identity(p.fsInfo, p)));
      const cs = p.fsCounters || [];
      if (cs.length) box.appendChild(h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Windows counters'), h('th', null, 'Available'), h('th', null, 'Instance'), h('th', null, 'Detail'))),
        h('tbody', null, cs.map(function (c) { return h('tr', null, h('td', null, c.set), h('td', null, c.ok ? tag('yes', 'ok') : tag('no', c.set === 'SMB Client Shares' ? 'warn' : 'bad')), h('td', { class: 'mono small' }, c.instance || ''), h('td', { class: 'small muted' }, c.note || (c.counters ? c.counters + ' counter(s)' : ''))); })))));
    }
    box.appendChild(R.kv([
      p.fsInfo ? null : ['Target', p.target],
      p.addresses && p.addresses.length ? ['Resolves to', p.addresses.join(', ') + (p.addressClass ? ' (' + p.addressClass + ')' : '')] : null,
      p.proxy ? ['Proxy', p.proxy] : null,
      p.fsKind && !p.fsInfo ? ['Volume', p.fsKind + (p.fsFreeBytes >= 0 ? ' \u00b7 ' + PL.bytes(p.fsFreeBytes) + ' free' : '')] : null,
      tcp && !p.fsInfo ? ['TCP connect', PL.ms(tcp.min) + ' best \u00b7 ' + PL.ms(tcp.p50) + ' median (port ' + p.port + ')'] : null,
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
    view.appendChild(pageHead('Step 3', 'Test files', 'Choose what the tests read: blobs that are already in the Azure container and/or files on the on-premises storage (a local disk, a share or a mount). The tool only reads them; nothing is uploaded, created or deleted.', null, 'files'));
    const tabs = h('div', { class: 'tabs' });
    [['blobs', 'Blobs in Azure', 'blob'], ['local', 'On-premises files', 'computer']].forEach(function (t) {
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
    renderNavDone();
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
    basketEl.appendChild(part('On-premises files', Array.from(S.sel.files.values()), function () { S.sel.files.clear(); }, 'Tick files under "On-premises files" to test the on-premises storage.'));
    basketEl.appendChild(h('hr', { class: 'sep' }));
    basketEl.appendChild(part('Blobs in Azure (read by the tests)', Array.from(S.sel.blobs.values()), function () { S.sel.blobs.clear(); }, 'List the container in "Blobs in Azure".'));
    basketEl.appendChild(h('a', { class: 'btn primary mt', href: '#/run', style: { width: '100%' } }, icon('play'), 'Configure a test'));
  }

  // =================================================================== Run a test
  // The form of Run a test, created on first use (the page, or a saved plan loaded from the command palette).
  function runForm() {
    if (!S.rf) S.rf = Object.assign({}, RUN_DEFAULTS, { operator: S.settings.operator || '', clientLocation: S.settings.clientLocation || '' });
    return S.rf;
  }
  PAGES.run = async function () {
    runForm();
    const live = routeLive();
    const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
    if (!live()) return;
    if (st.active || (st.finished && S.live && S.live.runId === st.runId && !S.live.dismissed)) { renderLive(st); return; }
    renderRunForm();
  };

  // Every field a test type changes is reset first, so no setting leaks from the type selected before.
  const TYPE_FIELDS = ['concurrency', 'iterations', 'rangeThresholdMiB', 'rangeParallel', 'align', 'durationSec'];
  function applyTypeDefaults(type) {
    const rf = runForm();
    rf.type = type;
    rf.name = '';
    TYPE_FIELDS.forEach(function (k) { rf[k] = RUN_DEFAULTS[k]; });
    // Sweeps run one iteration per setting; waiting for each minute boundary would add up to a minute per setting.
    rf.align = type !== 'SINGLE' && !SWEEPS[type];
    if (type === 'MULTI') rf.concurrency = 1;
    else if (type === 'SINGLE') { rf.concurrency = 1; rf.iterations = 5; }
    else if (type === 'THR') { rf.concurrency = 8; rf.rangeThresholdMiB = 64; rf.rangeParallel = 8; }
    else if (type === 'IOPSCALE') rf.durationSec = 15;
  }

  // Read-only: every test reads the selected blobs (or, on-premises, the selected files on the storage). "Both" builds
  // the same test for each target: on-premises first (the baseline), then Azure.
  function buildPlan() {
    const rf = S.rf;
    if (rf.target !== 'both') return buildPlanFor(rf.target === 'fs' ? 'fs' : 'azure');
    const op = buildPlanFor('fs'), az = buildPlanFor('azure');
    const err = !S.targets.fs ? 'Connect the on-premises storage on the Storage targets page.' : !S.targets.azure ? 'Connect the Azure container on the Storage targets page.' : op.err || az.err;
    return { plan: az.plan, pair: [op.plan, az.plan], err: err, levels: az.levels, sweep: az.sweep };
  }
  function buildPlanFor(kind) {
    const rf = S.rf;
    const isFs = kind === 'fs', both = rf.target === 'both';
    const src = isFs ? Array.from(S.sel.files.values()) : Array.from(S.sel.blobs.values());
    const down = function (b) { return isFs ? { op: 'download', path: b.path, size: b.size, name: b.name } : { op: 'download', blob: b.name, size: b.size, name: short(b.name) }; };
    const total = function (list) { return PL.bytes(PL.sum(list, function (f) { return f.size || 0; })); };
    let vus = [], mode = 'files', err = null, label = '';
    if (!src.length) err = isFs ? 'Select the files on the on-premises share to read (Test files > On-premises files).' : 'Select the blobs to read (Test files > Blobs in Azure).';
    if (rf.type === 'BULK' || rf.type === 'THR' || rf.type === 'SCALE') {
      vus = [{ name: 'User 1', concurrency: rf.concurrency, items: src.map(down) }];
      label = src.length + ' files, ' + total(src);
    } else if (rf.type === 'MULTI') {
      const readers = rf.vus.filter(function (v) { return v.role !== 'large'; }).length || 1;
      const largest = src.slice().sort(function (a, b) { return (b.size || 0) - (a.size || 0); })[0];
      let k = 0;
      vus = rf.vus.map(function (v, i) {
        let items = [];
        if (v.role === 'large') { if (largest) items = [down(largest)]; }
        else { const mine = k++; items = src.filter(function (f, j) { return j % readers === mine; }).map(down); }
        return { name: 'User ' + (i + 1) + ' (' + (v.role === 'large' ? 'large document' : 'downloads') + ')', concurrency: v.concurrency || 1, items: items };
      }).filter(function (v) { return v.items.length; });
      if (!err && vus.length < 2) err = 'The concurrent users test needs at least two users with work: select two or more ' + (isFs ? 'files' : 'blobs') + ', or add a "Large document" user.';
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
      name: (rf.name ? rf.name + (both ? (isFs ? ' (on-prem)' : ' (Azure)') : '') : '') || (t.title + (isFs ? ' (on-prem)' : both ? ' (Azure)' : '') + (swd && levels.length ? ' - ' + levels.join(', ') + ' ' + swd.unit : '') + (label ? ' - ' + label : '')), testCase: t.tc, description: t.text, target: kind, mode: mode,
      vus: vus, iterations: swd ? levels.length : rf.iterations, pauseSec: rf.pauseSec, align: rf.align, warmup: rf.warmup,
      rangeThresholdMiB: rf.rangeThresholdMiB, rangeMiB: rf.rangeMiB, rangeParallel: rf.rangeParallel, retries: rf.retries,
      timeoutSec: rf.timeoutSec, verify: rf.verify, durationSec: rf.durationSec, objectKiB: rf.objectKiB, concurrency: rf.iopsConcurrency,
      opsCount: rf.opsCount, operator: rf.operator, clientLocation: rf.clientLocation, notes: rf.notes, customer: S.settings.customer || '',
      azureResourceId: isFs ? '' : resourceId(S.targets.azure && S.targets.azure.accountName), workspaceId: isFs ? '' : (S.settings.workspaceCustomerId || '')
    };
    if (isFs) plan.fsCache = rf.fsCache === 'use' ? 'use' : 'bypass';
    if (swd) { plan.sweep = swd.sweep; plan.sweepValues = levels; }
    Object.assign(plan, planExtras());
    return { plan: plan, err: err, levels: levels, sweep: swd };
  }

  function renderRunForm() {
    const rf = S.rf;
    PL.clear(view);
    view.appendChild(pageHead('Step 4', 'Run a test', 'Pick a test, a target and the parameters. Every test only reads: blobs already in the container, or files on the on-premises storage, into memory. Every request is timed and logged with its own client request ID; on Azure each iteration starts on a UTC minute boundary so it is easy to find in Azure Monitor\'s 1-minute data, and on-premises the tool records the Windows performance counters of the storage while the test runs. "Both" runs the same test on the on-premises storage and then on Azure, and compares them.', null, 'run'));
    if (S.series) view.appendChild(seriesBar());
    if (S.pair) view.appendChild(pairBar());
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    const left = h('div', { class: 'stack' }), right = h('div', { class: 'stack' });
    grid.appendChild(left); grid.appendChild(right);
    const rerender = function () { renderRunForm(); };
    const typeButton = function (t) {
      return h('button', { type: 'button', class: 'type' + (rf.type === t.id ? ' active' : ''), onclick: function () { applyTypeDefaults(t.id); rerender(); } },
        h('span', { class: 'tc' }, tag(t.tc, rf.type === t.id ? 'info' : '')), h('b', null, t.title), h('span', null, t.text));
    };

    left.appendChild(h('div', { class: 'card' }, h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Test type'), h('p', { class: 'sub' }, 'Bulk retrieval and concurrent users cover the usual document workloads; the others give the throughput, latency and IOPS figures to compare with on-premises storage. Advanced tests repeat one read workload at several settings and recommend the best one.')),
      h('div', { class: 'seg' }, [['azure', 'Azure Blob', 'storage-account'], ['fs', 'On-premises', 'file-share'], ['both', 'Both: compare', 'transfer']].map(function (o) {
        return h('button', { type: 'button', class: rf.target === o[0] ? 'active' : '', 'data-target': o[0], onclick: function () { rf.target = o[0]; rerender(); } }, ico(o[2], 16), o[1]);
      }))),
      h('div', { class: 'types-h' }, h('b', null, 'Standard tests'), h('span', null, 'one read workload, measured as it runs')),
      h('div', { class: 'types' }, TYPES.filter(function (t) { return !t.adv; }).map(typeButton)),
      h('div', { class: 'types-h' }, h('b', null, 'Advanced tests'), h('span', null, 'one read workload at several settings: the report charts the scaling and recommends a setting')),
      h('div', { class: 'types adv' }, TYPES.filter(function (t) { return t.adv; }).map(typeButton))));

    const scope = h('div', { class: 'card' }, h('h2', null, 'Scope'));
    const both = rf.target === 'both', isFs = rf.target === 'fs';
    const kinds = both ? ['fs', 'azure'] : [isFs ? 'fs' : 'azure'];
    const files = Array.from(S.sel.files.values()), blobs = Array.from(S.sel.blobs.values());
    const src = isFs ? files : both ? (files.length <= blobs.length ? files : blobs) : blobs;
    const tgt = both ? (S.targets.fs && S.targets.azure) : isFs ? S.targets.fs : S.targets.azure;
    kinds.forEach(function (k) {
      const t = k === 'fs' ? S.targets.fs : S.targets.azure, list = k === 'fs' ? files : blobs;
      if (!t) scope.appendChild(R.note('The ' + (k === 'fs' ? 'on-premises' : 'Azure') + ' target is not configured. Go to Storage targets (step 2).', 'warn'));
      else scope.appendChild(h('p', { class: 'small muted' }, (both ? (k === 'fs' ? '1. On-premises: ' : '2. Azure: ') : 'Target: '), h('b', null, k === 'fs' ? t.fsPath : t.accountName + ' / ' + t.container), k === 'fs' ? (t.fsInfo && t.fsInfo.kindText ? ' (' + t.fsInfo.kindText + ')' : '') : ' (' + t.authMode + ')'));
      scope.appendChild(h('div', { class: both ? '' : 'mt' }, h('b', null, list.length + ' ' + (k === 'fs' ? 'file(s)' : 'blob(s)') + ' selected to read'), ' \u00b7 ' + PL.bytes(PL.sum(list, function (x) { return x.size || 0; })), ' \u00b7 ', h('a', { href: '#/data' }, 'change selection')));
    });
    if (both) scope.appendChild(h('p', { class: 'small muted mt' }, 'Both: the same test runs on the on-premises storage first (the baseline), then on Azure, each with its own selection. The two runs are tagged together and the comparison report opens from the bar at the top. Select comparable files on both sides, ideally the same documents.'));
    else if (isFs) scope.appendChild(h('p', { class: 'small muted' }, 'Select files that already exist on the storage (Test files > On-premises files). They are only read; the Windows performance counters of the storage are recorded while the test runs.'));
    if (rf.type === 'SINGLE' && src.length) scope.appendChild(field('File', sel(src.map(function (x) { return [x.path || x.name, x.name ? short(x.name) + ' (' + PL.bytes(x.size) + ')' : x.path]; }), rf.singleFile, function (v) { rf.singleFile = v; }), null, 'mt'));
    if (rf.type === 'MULTI') {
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
    const showFilesParams = ['BULK', 'THR', 'SINGLE'].indexOf(rf.type) >= 0;
    const isSweep = !!SWEEPS[rf.type];
    params.appendChild(h('div', { class: 'form cols3' },
      showFilesParams ? field('Parallel transfers', num(rf.concurrency, function (v) { rf.concurrency = v; }, 1, 256), 'Files read at once (batch behaviour of the application)') : null,
      isSweep ? null : field('Iterations', num(rf.iterations, function (v) { rf.iterations = v; }, 1, 50), 'Repeat the same workload'),
      field(isSweep ? 'Pause between settings (s)' : 'Pause between iterations (s)', num(rf.pauseSec, function (v) { rf.pauseSec = v; }, 0, 3600)),
      field('Retries per request', num(rf.retries, function (v) { rf.retries = v; }, 0, 10), 'Exponential back-off; 0 = raw'),
      field('Request timeout (s)', num(rf.timeoutSec, function (v) { rf.timeoutSec = v; }, 5, 7200))));
    params.appendChild(R.note(both ? 'Read-only: files and blobs are read into memory and discarded. Nothing is written, changed or deleted on the on-premises storage, in Azure or on this computer.' : isFs ? 'Read-only: files are read into memory and discarded. Nothing is written, changed or deleted on the storage or on this computer.' : 'Read-only: blobs are downloaded into memory, hashed and discarded. Nothing is saved on this computer, and nothing is written, changed or deleted in Azure.', 'info'));
    if (isFs || both) params.appendChild(h('div', { class: 'form cols2 mt' },
      field('Windows file cache (on-premises reads)', sel([['bypass', 'Bypass: every read comes from the storage (recommended)'], ['use', 'Use: warm cache, like an application re-reading files']], rf.fsCache || 'bypass', function (v) { rf.fsCache = v; }),
        'Unbuffered reads skip the Windows file cache, as Azure has no cache on this computer: the result is the storage\'s, in every iteration. "Use" shows what re-reading the same files feels like.')));
    params.appendChild(h('div', { class: 'grid g2 mt' },
      chk('Align each iteration to a UTC minute boundary', rf.align, function (v) { rf.align = v; }, isSweep ? 'Off by default for sweeps: each setting would wait for the next minute (up to 60 s each)' : 'Starts at hh:mm:00 UTC so iterations are easy to separate in 1-minute metrics (waits up to 60 s)'),
      chk('Warm up connections before measuring', rf.warmup, function (v) { rf.warmup = v; }, 'TCP/TLS set-up happens before the window, like a running application server'),
      chk('Verify integrity (SHA-256)', rf.verify, function (v) { rf.verify = v; }, 'Every download is hashed and compared with the blob\'s sha256 metadata, when it has one')));
    if (!isFs) params.appendChild(h('details', { class: 'adv mt' }, h('summary', null, 'Advanced download settings' + (both ? ' (Azure)' : '')),
      h('div', { class: 'form cols3' },
        field('Ranged download above (MiB)', num(rf.rangeThresholdMiB, function (v) { rf.rangeThresholdMiB = v; }, 0, 100000), '0 = one stream per file'),
        field('Range size (MiB)', num(rf.rangeMiB, function (v) { rf.rangeMiB = v; }, 1, 1024)),
        field('Ranges in parallel per file', num(rf.rangeParallel, function (v) { rf.rangeParallel = v; }, 1, 64)))));
    left.appendChild(params);

    right.appendChild(savedPlansCard(rerender));
    right.appendChild(h('div', { class: 'card' }, h('h2', null, 'Run details'),
      h('div', { class: 'form' },
        field('Run name', inp(rf.name, function (v) { rf.name = v; }, { placeholder: buildPlan().plan.name })),
        field('Operator', inp(rf.operator, function (v) { rf.operator = v; })),
        field('Client location', inp(rf.clientLocation, function (v) { rf.clientLocation = v; }, { placeholder: 'e.g. Data centre 1 - application server' })),
        field('Notes', h('textarea', { oninput: function (e) { rf.notes = e.target.value; } }, rf.notes)))));
    const startCard = h('div', { class: 'card' });
    // The summary follows every change of the form (iterations, alignment, parallelism...), not only the first render.
    const drawStart = function () {
      PL.clear(startCard);
      const res = buildPlan();
      if (res.err) startCard.appendChild(R.note(res.err, 'warn'));
      const vus = res.plan.vus || [];
      const tt = targetsText();
      startCard.appendChild(R.kv([
        res.pair ? ['Targets', 'on-premises storage first, then Azure (two runs, tagged together)'] : null,
        ['Test', (TYPES.find(function (x) { return x.tc === res.plan.testCase; }) || { title: res.plan.testCase }).title + ' \u00b7 ' + res.plan.mode + (res.sweep ? ' \u00b7 sweep' : '')],
        ['Settings tested', res.sweep ? (res.levels.length ? res.levels.join(', ') + ' ' + res.sweep.unit : '-') : null],
        ['Transfers', res.plan.mode === 'files' ? (res.pair ? res.pair.map(function (p) { return PL.int(PL.sum(p.vus || [], function (v) { return v.items.length; }) * p.iterations) + (p.target === 'fs' ? ' on-premises' : ' Azure'); }).join(' + ') : PL.int(PL.sum(vus, function (v) { return v.items.length; }) * res.plan.iterations)) : '-'],
        ['Users', vus.length ? vus.map(function (v) { return v.name + ': ' + v.items.length + (res.sweep && res.sweep.sweep === 'concurrency' ? ' files' : ' x ' + v.concurrency + ' parallel'); }).join('; ') : '-'],
        ['Iterations', res.plan.iterations + (res.plan.align ? ', minute-aligned' : '')],
        ['Measurement', res.plan.mode === 'iops' ? 'about ' + PL.dur((res.pair ? 2 : 1) * res.plan.iterations * (Number(res.plan.durationSec) || 0) * 1000) + ' plus set-up' : null]
      ].filter(Boolean)));
      startCard.appendChild(h('div', { class: 'target-box' + (tt ? '' : ' empty') },
        h('div', { class: 'target-box-h' }, h('b', null, 'Acceptance targets'), h('button', { type: 'button', class: 'btn ghost sm', onclick: function () { openSettings('planning'); } }, tt ? 'Edit' : 'Add')),
        h('div', { class: 'small' + (tt ? '' : ' muted') }, tt || 'None set. Add them to get Pass / Fail in the report.')));
      const runs = function () { return res.pair ? 1 : Math.max(1, Math.min(96, Math.round(Number(rf.repeat) || 1))); };
      const startLabel = function () { return res.pair ? 'Start both runs' : runs() > 1 ? 'Start ' + runs() + ' runs' : 'Start test'; };
      const every = field('Every (minutes)', inp(rf.repeatEvery || 15, function (v) { rf.repeatEvery = v; }, { type: 'number', min: 1, max: 1440 }), 'From the start of one run to the start of the next');
      const go = btn(startLabel(), { cls: 'primary lg mt', icon: 'play', disabled: !!res.err || !tgt, onclick: startRun });
      const sync = function () { every.hidden = runs() < 2; go.lastChild.textContent = startLabel(); };
      if (!res.pair) startCard.appendChild(h('div', { class: 'form cols2 repeat-row' },
        field('Repeat (runs)', inp(rf.repeat || 1, function (v) { rf.repeat = v; sync(); }, { type: 'number', min: 1, max: 96 }), 'The same test up to 96 times, tagged together; keep this page open'), every));
      else startCard.appendChild(h('p', { class: 'small muted' }, 'Keep this page open: the Azure run starts when the on-premises run has finished.'));
      startCard.appendChild(go);
      sync();
    };
    drawStart();
    left.addEventListener('input', function () { clearTimeout(S._rfT); S._rfT = setTimeout(function () { if (startCard.isConnected) drawStart(); }, 150); });
    left.addEventListener('change', function () { if (startCard.isConnected) drawStart(); });
    if (!isFs && S.targets.azure) right.appendChild(evidenceCard(S.targets.azure.accountName));
    right.appendChild(startCard);
  }

  async function startRun() {
    const pre = buildPlan();
    if (pre.err) throw new Error(pre.err);
    const az = S.rf.target === 'azure' || S.rf.target === 'both' ? S.targets.azure : null;
    if (az && !(await evidenceGate(az.accountName))) return;
    // Built again: the check may have corrected the resource IDs the run records.
    const res = buildPlan();
    settingsSave({ operator: S.rf.operator, clientLocation: S.rf.clientLocation });
    if (res.pair) {
      if ((S.series && !S.series.over) || (S.pair && !S.pair.over)) throw new Error('A series or a comparison is already running: stop it first.');
      pairStart(res.pair, az ? az.accountName : '');
      return;
    }
    const n = Math.max(1, Math.min(96, Math.round(Number(S.rf.repeat) || 1)));
    if (n > 1) {
      if (S.series && !S.series.over) throw new Error('A series of tests is already running: stop it first.');
      seriesStart(res.plan, n, Math.max(1, Math.min(1440, Math.round(Number(S.rf.repeatEvery) || 15))), az ? az.accountName : '');
      return;
    }
    const r = await api('POST', '/api/run/start', res.plan);
    if (az) collectQueue(r.runId, az.accountName);
    S.live = { runId: r.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [], dismissed: false };
    toast('Test ' + r.runId + ' started', 'ok');
    route();
  }

  // =================================================================== Saved plans, presets, series and unattended runs
  // A saved plan is the exact plan the page would start (test, parameters and the blobs or files to read), kept in
  // data/plans so the same test can be repeated, here or unattended (Start-StoragePerformanceAnalyzer.ps1 -RunPlan).
  const PRESETS = [
    { id: 'health', title: 'Quick health check', text: 'Latency: 100 property reads and 100 small reads of 4 KiB, one at a time', apply: { type: 'LAT', opsCount: 100, objectKiB: 4, iterations: 1 } },
    { id: 'migration', title: 'Migration throughput', text: 'Throughput: 8 parallel transfers, ranged reads of large files, 3 iterations', apply: { type: 'THR', concurrency: 8, iterations: 3, rangeThresholdMiB: 64, rangeParallel: 8 } },
    { id: 'iops', title: 'Small files and IOPS', text: 'IOPS: 4 KiB reads by 32 parallel workers for 60 seconds', apply: { type: 'IOPS', objectKiB: 4, iopsConcurrency: 32, durationSec: 60, iterations: 1 } },
    { id: 'sla', title: 'Latency SLA', text: 'Latency: 500 property reads and 500 reads of 64 KiB, one at a time', apply: { type: 'LAT', opsCount: 500, objectKiB: 64, iterations: 1 } }
  ];
  function planSlug(name) { const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').substring(0, 48).replace(/-+$/, ''); return s || 'plan'; }
  function applyPreset(p) {
    applyTypeDefaults(p.apply.type);
    Object.keys(p.apply).forEach(function (k) { if (k !== 'type') S.rf[k] = p.apply[k]; });
    S.rf.name = '';
  }
  // The form and the selection of a saved plan, so the page shows exactly what it will run.
  function planToForm(p) {
    const t = TYPES.find(function (x) { return x.tc === p.testCase; }) || TYPES[0];
    applyTypeDefaults(t.id);
    const rf = S.rf;
    rf.target = p.target === 'fs' ? 'fs' : 'azure';
    ['iterations', 'pauseSec', 'align', 'warmup', 'rangeThresholdMiB', 'rangeMiB', 'rangeParallel', 'retries', 'timeoutSec', 'verify', 'durationSec', 'objectKiB', 'opsCount', 'notes'].forEach(function (k) { if (p[k] !== undefined && p[k] !== null) rf[k] = p[k]; });
    if (p.concurrency !== undefined) rf.iopsConcurrency = p.concurrency;
    rf.name = p.name || '';
    const vus = p.vus || [];
    if (['BULK', 'THR', 'SCALE'].indexOf(t.id) >= 0 && vus[0]) rf.concurrency = vus[0].concurrency || 1;
    if (t.id === 'MULTI') rf.vus = vus.map(function (v) { return { role: /large document/i.test(v.name || '') ? 'large' : 'download', concurrency: v.concurrency || 1 }; });
    if (t.id === 'SINGLE') { const it = ((vus[0] || {}).items || [])[0]; rf.singleFile = it ? (it.path || it.blob || '') : ''; }
    const sw = SWEEPS[t.id];
    if (sw && (p.sweepValues || []).length) rf[sw.key] = p.sweepValues.join(', ');
    const map = rf.target === 'fs' ? S.sel.files : S.sel.blobs;
    map.clear();
    vus.forEach(function (v) {
      (v.items || []).forEach(function (it) {
        if (rf.target === 'fs') { if (it.path && !map.has(it.path)) map.set(it.path, { path: it.path, name: it.name || short(it.path), size: it.size }); }
        else if (it.blob && !map.has(it.blob)) map.set(it.blob, { name: it.blob, size: it.size });
      });
    });
    persistSel();
  }
  function savedPlansCard(rerender) {
    const card = h('div', { class: 'card plans-card' }, h('h2', null, 'Saved plans and presets'),
      h('p', { class: 'small muted' }, 'Start from a preset, or save this test as a plan (with its selected files) to repeat it exactly: here, as a series, or unattended on a schedule.'));
    const body = h('div');
    card.appendChild(body);
    const state = { pick: '' };
    api('GET', '/api/plans').then(function (plans) {
      S.plans = plans;
      PL.clear(body);
      const opts = [['', 'Choose a plan or a preset\u2026']].concat(plans.map(function (p) { return ['plan:' + p.slug, p.name + ' (' + R.tcInfo({ testCase: p.testCase, plan: { readOnly: true } }).title + ', ' + PL.int(p.items) + ' ' + (p.target === 'fs' ? 'file' : 'blob') + (p.items === 1 ? '' : 's') + ')']; }),
        PRESETS.map(function (p) { return ['preset:' + p.id, 'Preset: ' + p.title]; }));
      const info = h('div', { class: 'small muted plans-info' });
      const showInfo = function () {
        PL.clear(info);
        const k = state.pick;
        if (k.indexOf('preset:') === 0) { const p = PRESETS.find(function (x) { return 'preset:' + x.id === k; }); info.textContent = p.text + '. Uses the files selected now.'; }
        else if (k.indexOf('plan:') === 0) {
          const p = plans.find(function (x) { return 'plan:' + x.slug === k; }), src = p.source || {};
          info.textContent = 'Saved ' + PL.local(p.savedUtc) + ' \u00b7 ' + PL.int(p.items) + ' item(s), ' + PL.bytes(p.bytes) + (src.accountName ? ' \u00b7 from ' + src.accountName + '/' + src.container : src.fsPath ? ' \u00b7 from ' + src.fsPath : '');
        }
        loadBtn.disabled = !k; delBtn.disabled = k.indexOf('plan:') !== 0; unBtn.disabled = k.indexOf('plan:') !== 0;
      };
      const picker = sel(opts, state.pick, function (v) { state.pick = v; showInfo(); });
      const loadBtn = btn('Load', { cls: 'sm primary', onclick: async function () {
        const k = state.pick;
        if (k.indexOf('preset:') === 0) { applyPreset(PRESETS.find(function (x) { return 'preset:' + x.id === k; })); toast('Preset loaded: check the selection and start', 'ok'); rerender(); return; }
        const slug = k.substring(5), doc = await api('GET', '/api/plans/' + encodeURIComponent(slug));
        planToForm(doc.plan);
        const src = doc.source || {}, az = S.targets.azure, fsT = S.targets.fs;
        const other = src.kind === 'azure' ? !az || az.accountName !== src.accountName || az.container !== src.container : src.kind === 'fs' ? !fsT || fsT.fsPath !== src.fsPath : false;
        toast(other ? 'Plan loaded. It was saved for ' + (src.accountName ? src.accountName + '/' + src.container : src.fsPath) + ': connect that target before starting.' : 'Plan "' + doc.name + '" loaded', other ? 'warn' : 'ok', other ? 9000 : 4500);
        rerender();
      } });
      const delBtn = btn('Delete', { cls: 'sm ghost', icon: 'trash', onclick: async function () {
        const p = plans.find(function (x) { return 'plan:' + x.slug === state.pick; });
        if (!p || !(await confirmBox('Delete the plan "' + p.name + '"?', 'Removes data/plans/' + p.slug + '.json. Runs made with it stay. Scheduled tasks that use it will fail (exit code 2).', 'Delete', 'danger'))) return;
        await api('POST', '/api/plans/delete', { slug: p.slug });
        toast('Plan deleted', 'ok');
        rerender();
      } });
      const unBtn = btn('Run unattended\u2026', { cls: 'sm', title: 'The command that runs this plan without the browser, for Task Scheduler or a pipeline', onclick: function () { const p = plans.find(function (x) { return 'plan:' + x.slug === state.pick; }); if (p) unattendedDialog(p); } });
      body.appendChild(h('div', { class: 'plans-row' }, picker));
      body.appendChild(h('div', { class: 'plans-row mt' }, loadBtn, unBtn, delBtn));
      body.appendChild(info);
      body.appendChild(h('hr', { class: 'sep' }));
      body.appendChild(btn('Save this test as a plan\u2026', { cls: 'sm', icon: 'download', onclick: function () { savePlanDialog(rerender); } }));
      showInfo();
    }).catch(function (e) { body.appendChild(R.note('Saved plans could not be read: ' + e.message, 'warn')); });
    return card;
  }
  function savePlanDialog(done) {
    const res = buildPlan();
    if (res.err) throw new Error(res.err);
    if (res.pair) throw new Error('A plan reads one target: choose Azure Blob or On-premises to save it (save one plan for each, to repeat a comparison).');
    modal(function (box, close) {
      const v = { name: S.rf.name || res.plan.name };
      box.appendChild(h('h2', null, 'Save this test as a plan'));
      box.appendChild(h('p', { class: 'muted small' }, 'Saved in the data folder (plans), with its parameters and the ' + PL.int(PL.sum(res.plan.vus, function (x) { return x.items.length; })) + ' ' + (res.plan.target === 'fs' ? 'file(s)' : 'blob(s)') + ' it reads. No credentials are saved: the target is connected when the plan runs.'));
      const hint = h('div', { class: 'small muted' });
      const check = function () { const s = planSlug(v.name), dup = (S.plans || []).find(function (p) { return p.slug === s; }); hint.textContent = 'File: plans/' + s + '.json' + (dup ? ' \u2014 replaces the saved plan "' + dup.name + '"' : ''); };
      box.appendChild(h('div', { class: 'form' }, field('Plan name', inp(v.name, function (x) { v.name = x; check(); }, { maxlength: 80 }), hint)));
      check();
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        btn('Save plan', { cls: 'primary', onclick: async function () {
          if (!String(v.name).trim()) throw new Error('Give the plan a name.');
          const r = await api('POST', '/api/plans/save', { name: String(v.name).trim(), plan: buildPlan().plan });
          close();
          toast('Plan "' + r.name + '" saved (' + PL.int(r.items) + ' items)', 'ok');
          done();
        } })));
    });
  }
  // The command line, never a scheduled task: the tool shows it and the operator decides where to use it.
  function unattendedDialog(p) {
    const o = { repeat: 1, every: 15, wait: 0, folder: S.host.downloadsPath ? S.host.downloadsPath + '\\Storage reports' : '', time: '09:00' };
    modal(function (box, close) {
      box.appendChild(h('h2', null, 'Run "' + p.name + '" unattended'));
      box.appendChild(h('p', { class: 'muted small' }, 'Start-StoragePerformanceAnalyzer.ps1 runs a saved plan without the browser: it connects the target with this computer\'s Azure sign-in (az login or Connect-AzAccount), runs the plan, saves the report and exits with a code a scheduler or a pipeline can check. The tool never creates scheduled tasks itself: copy the command into Task Scheduler, a pipeline or a script.'));
      const out = h('div');
      const q = function (s) { return '"' + String(s).replace(/"/g, '') + '"'; };
      const draw = function () {
        PL.clear(out);
        const n = Math.max(1, Math.min(96, Math.round(Number(o.repeat) || 1))), m = Math.max(1, Math.min(1440, Math.round(Number(o.every) || 15))), w = Math.max(0, Math.min(120, Math.round(Number(o.wait) || 0)));
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', q((S.host.appRoot || '.') + '\\Start-StoragePerformanceAnalyzer.ps1'), '-RunPlan', q(p.slug), '-DataPath', q(S.host.dataPath || 'data'), '-AcceptDisclaimer'];
        if (n > 1) args.push('-Repeat', String(n), '-IntervalMinutes', String(m));
        if (w) args.push('-WaitForEvidence', String(w));
        if (String(o.folder).trim()) args.push('-ReportFolder', q(String(o.folder).trim()));
        const cmd = 'powershell.exe ' + args.join(' ');
        out.appendChild(codeBox(cmd, 'PowerShell or Command Prompt'));
        // Register-ScheduledTask, not schtasks: schtasks /TR refuses commands longer than 261 characters.
        const at = /^\d{2}:\d{2}$/.test(o.time) ? o.time : '09:00', sq = function (s) { return "'" + String(s).replace(/'/g, "''") + "'"; };
        out.appendChild(codeBox('Register-ScheduledTask -TaskPath ' + sq('\\Azure Storage tests\\') + ' -TaskName ' + sq(p.name.replace(/[\\/:*?"<>|]/g, '-')) +
          ' -Action (New-ScheduledTaskAction -Execute ' + sq('powershell.exe') + ' -Argument ' + sq(args.join(' ')) + ') -Trigger (New-ScheduledTaskTrigger -Daily -At ' + at + ')',
          'Task Scheduler: every day at ' + at + ' (run it once in PowerShell; the task runs as you, while you are signed in)'));
        out.appendChild(h('ul', { class: 'small aipack-list' },
          h('li', null, h('b', null, 'Exit code 0'), ' - every run completed and met its acceptance targets (or none are set)'),
          h('li', null, h('b', null, 'Exit code 1'), ' - a target was missed, a transfer or request failed, or a file failed its integrity check'),
          h('li', null, h('b', null, 'Exit code 2'), ' - a run could not start or did not complete (sign-in, target, plan or network problem)')));
        out.appendChild(R.note('With a SAS token instead of the Azure sign-in, set the environment variable PERFLAB_SAS for the task; it is read once and never saved. The reports go to the run folders' + (String(o.folder).trim() ? ' and to the report folder' : '') + '; each run of a series is tagged with the series name, so Results & reports finds them together.', 'info'));
      };
      box.appendChild(h('div', { class: 'form cols2' },
        field('Runs', inp(o.repeat, function (x) { o.repeat = x; draw(); }, { type: 'number', min: 1, max: 96 }), '1 to 96, one after another'),
        field('Every (minutes)', inp(o.every, function (x) { o.every = x; draw(); }, { type: 'number', min: 1, max: 1440 }), 'From the start of one run to the start of the next'),
        field('Wait for Azure evidence (minutes)', inp(o.wait, function (x) { o.wait = x; draw(); }, { type: 'number', min: 0, max: 120 }), 'Attach Azure Monitor metrics and request logs before the report: 0 = do not wait'),
        field('Daily start time (Task Scheduler)', inp(o.time, function (x) { o.time = x; draw(); }, { type: 'time' })),
        field('Report folder', inp(o.folder, function (x) { o.folder = x; draw(); }), 'A copy of each report; empty = the run folders only', 'full')));
      box.appendChild(out);
      draw();
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Close')));
    });
  }

  // A series: the same plan run N times, M minutes apart (start to start), tagged together. It runs in this browser tab;
  // closing it stops the series (the runs already made stay). Unattended series use the command line instead.
  function seriesStart(plan, total, everyMin, account) {
    const d = new Date(), pad = function (x) { return ('0' + x).slice(-2); };
    S.series = { plan: plan, total: total, everyMin: everyMin, done: 0, runIds: [], tag: 'series-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()), nextAt: Date.now(), account: account, busy: false, over: false, pending: null };
    if (!S.seriesTimer) S.seriesTimer = setInterval(seriesTick, 2000);
    toast('Series of ' + total + ' runs started, every ' + everyMin + ' min (tag ' + S.series.tag + ')', 'ok');
    seriesTick();
  }
  async function seriesTick() {
    const X = S.series;
    if (!X || X.over || X.busy) return;
    X.busy = true;
    try {
      const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
      if (st.active) return;
      if (X.pending) { try { await api('POST', '/api/tags', { ids: [X.pending], add: X.tag }); } catch (e) { } X.pending = null; }
      if (X.stopped || X.done >= X.total) {
        X.over = true;
        toast('Series ' + (X.stopped ? 'stopped' : 'finished') + ': ' + X.done + ' of ' + X.total + ' runs, tagged ' + X.tag, X.stopped ? 'warn' : 'ok', 9000);
        loadRuns().catch(function () { });
        return;
      }
      if (Date.now() < X.nextAt) return;
      const plan = Object.assign({}, X.plan, { name: X.plan.name + ' - run ' + (X.done + 1) + ' of ' + X.total });
      X.nextAt = Date.now() + X.everyMin * 60000;
      const r = await api('POST', '/api/run/start', plan);
      X.done++;
      X.runIds.push(r.runId);
      X.pending = r.runId;
      if (X.account) collectQueue(r.runId, X.account);
      S.live = { runId: r.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [], dismissed: false };
      if (S.page === 'run') route();
    } catch (e) {
      X.over = true; X.error = e.message;
      toast('Series stopped: ' + e.message, 'bad', 12000);
    } finally { X.busy = false; seriesBarUpdate(); }
  }
  function seriesBar() {
    const X = S.series;
    const bar = h('div', { class: 'series-bar', id: 'series-bar' });
    if (!X) return bar;
    const t = function (ms) { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
    bar.appendChild(h('span', null, ico('hourglass', 16)));
    const label = X.over ? (X.error || X.stopped ? 'Series stopped' : 'Series finished') : X.stopped ? 'Series stopping (the current run finishes)' : 'Series running';
    bar.appendChild(h('span', { class: 'grow' }, h('b', null, label), ': ' + X.done + ' of ' + X.total + ' runs' +
      (!X.over && X.done < X.total && !X.stopped ? ' \u00b7 next ' + (X.nextAt <= Date.now() ? 'when the current run ends' : 'at ' + t(X.nextAt)) : '') + ' \u00b7 tag ' + X.tag + (X.error ? ' \u00b7 ' + X.error : '')));
    bar.appendChild(btn('Show the runs', { cls: 'sm', onclick: function () { const f = resFilter(); Object.keys(f).forEach(function (k) { f[k] = k === 'sort' ? 'new' : ''; }); f.tag = X.tag; try { sessionStorage.setItem(RES_KEY, JSON.stringify(f)); } catch (e) { } location.hash = '#/results'; } }));
    if (!X.over && !X.stopped) bar.appendChild(btn('Stop the series', { cls: 'sm ghost', title: 'No further runs start; a run in progress finishes', onclick: function () { X.stopped = true; seriesBarUpdate(); toast('No further runs of the series will start', 'ok'); } }));
    else if (X.over) bar.appendChild(btn('Dismiss', { cls: 'sm ghost', onclick: function () { S.series = null; seriesBarUpdate(); } }));
    return bar;
  }
  function seriesBarUpdate() { const el = document.getElementById('series-bar'); if (el) el.replaceWith(seriesBar()); }

  // Both targets: the same test on the on-premises storage (the baseline), then on Azure, tagged together; the comparison
  // report opens from the bar when both have finished. Runs in this browser tab, like a series.
  function pairStart(plans, account) {
    const d = new Date(), pad = function (x) { return ('0' + x).slice(-2); };
    S.pair = { plans: plans, idx: 0, runIds: [], tag: 'compare-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()), account: account, busy: false, over: false, pending: null };
    if (!S.pairTimer) S.pairTimer = setInterval(pairTick, 2000);
    toast('On-premises run first, then Azure (tag ' + S.pair.tag + ')', 'ok');
    pairTick();
  }
  async function pairTick() {
    const X = S.pair;
    if (!X || X.over || X.busy) return;
    X.busy = true;
    try {
      const st = await api('GET', '/api/run/status?files=0&samples=0&log=0');
      if (st.active) return;
      if (X.pending) {
        try { await api('POST', '/api/tags', { ids: [X.pending], add: X.tag }); } catch (e) { }
        // A cancelled or failed first run leaves nothing to compare with.
        if (st.runId === X.pending && st.finished && st.status !== 'completed') { X.stopped = true; X.error = 'the ' + (X.idx === 1 ? 'on-premises' : 'Azure') + ' run ' + st.status; }
        X.pending = null;
      }
      if (X.stopped || X.idx >= X.plans.length) {
        X.over = true;
        toast(X.runIds.length === 2 && !X.stopped ? 'Both runs finished: open the comparison from the bar' : 'Comparison stopped after ' + X.runIds.length + ' of 2 runs' + (X.error ? ': ' + X.error : ''), X.stopped ? 'warn' : 'ok', 9000);
        loadRuns().catch(function () { });
        return;
      }
      const plan = X.plans[X.idx];
      const r = await api('POST', '/api/run/start', plan);
      X.idx++;
      X.runIds.push(r.runId);
      X.pending = r.runId;
      if (plan.target === 'azure' && X.account) collectQueue(r.runId, X.account);
      S.live = { runId: r.runId, nextFiles: 0, nextSamples: 0, nextLog: 0, files: [], samples: [], log: [], dismissed: false };
      if (S.page === 'run') route();
    } catch (e) {
      X.over = true; X.error = e.message;
      toast('Comparison stopped: ' + e.message, 'bad', 12000);
    } finally { X.busy = false; pairBarUpdate(); }
  }
  function pairBar() {
    const X = S.pair;
    const bar = h('div', { class: 'series-bar', id: 'pair-bar' });
    if (!X) return bar;
    const names = ['on-premises', 'Azure'];
    bar.appendChild(h('span', null, ico('transfer', 16)));
    const done = X.over && X.runIds.length === 2 && !X.stopped && !X.error;
    const label = done ? 'Both runs finished' : X.over ? 'Comparison stopped' : X.stopped ? 'Comparison stopping (the current run finishes)' : 'Comparing on-premises and Azure';
    bar.appendChild(h('span', { class: 'grow' }, h('b', null, label), ': ' + (X.over ? X.runIds.length + ' of 2 runs' : 'run ' + Math.max(1, X.idx) + ' of 2 (' + names[Math.max(0, X.idx - 1)] + ')') + ' \u00b7 tag ' + X.tag + (X.error ? ' \u00b7 ' + X.error : '')));
    if (done) bar.appendChild(btn('Open the comparison', { cls: 'sm primary', icon: 'report', onclick: function () { location.hash = '#/results/compare:' + X.runIds.join(','); } }));
    if (!X.over && !X.stopped) bar.appendChild(btn('Stop', { cls: 'sm ghost', title: 'The second run does not start; a run in progress finishes', onclick: function () { X.stopped = true; pairBarUpdate(); } }));
    else if (X.over) bar.appendChild(btn('Dismiss', { cls: 'sm ghost', onclick: function () { S.pair = null; pairBarUpdate(); } }));
    return bar;
  }
  function pairBarUpdate() { const el = document.getElementById('pair-bar'); if (el) el.replaceWith(pairBar()); }

  function renderLive(first) {
    PL.clear(view);
    if (S.series) view.appendChild(seriesBar());
    if (S.pair) view.appendChild(pairBar());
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
    // On-premises target: the Windows performance counters of the storage, as the run goes.
    let OPM = null, opTiles = null, opThr = null, opLat = null, opNote = null;
    if (first.targetKind === 'fs') {
      // A fresh model: the first status carries every row recorded so far.
      L.op = R.op.liveModel();
      OPM = L.op;
      opTiles = h('div', { class: 'live-tiles' }); opThr = h('div', { class: 'rpt-chart' }); opLat = h('div', { class: 'rpt-chart' }); opNote = h('p', { class: 'small muted' });
      view.appendChild(h('div', { class: 'card mt op-live' }, h('h3', { class: 'h-ico' }, ico('file-share', 18), 'On-premises storage: what Windows measures'),
        h('p', { class: 'small muted' }, 'The performance counters of the storage (as Performance Monitor shows them), every 0.5 s: what the storage did while the test read from it. The green line is what the test read; the storage lines count every program\'s I/O on the volume or share.'),
        opTiles, h('div', { class: 'grid g2 mt' }, h('div', { class: 'rpt' }, opThr), h('div', { class: 'rpt' }, opLat)), opNote));
    }
    const filesBody = h('tbody');
    const consoleEl = h('div', { class: 'console' });
    view.appendChild(h('div', { class: 'grid g2 mt' },
      h('div', { class: 'card' }, h('h3', null, 'Latest transfers'), h('div', { class: 'tbl-wrap', style: { maxHeight: '330px' } }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'File'), h('th', null, 'Dir.'), h('th', { class: 'num' }, 'Size'), h('th', { class: 'num' }, 'Time'), h('th', { class: 'num' }, 'MiB/s'), h('th', null, ''))), filesBody))),
      h('div', { class: 'card' }, h('h3', null, 'Run log'), consoleEl)));
    let lastChart = 0;
    const update = function (st) {
      L.status = st;
      if (OPM && st.onprem) OPM.add(st.onprem);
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
        if (OPM) {
          PL.clear(opTiles);
          R.op.liveTiles(OPM).forEach(function (x) { opTiles.appendChild(h('div', { class: 'live-tile' + (x[3] ? ' ' + x[3] : '') }, h('span', { class: 'lbl' }, x[0]), h('b', null, x[1]), h('span', { class: 'small muted' }, x[2]))); });
          R.op.liveCharts(opThr, opLat, OPM, { bands: bands, tool: R.rateSeries(smp, ['down'], 1000) });
          opNote.textContent = (OPM.notes || []).concat(OPM.error ? [OPM.error] : []).join(' ');
        }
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
        const st = await api('GET', '/api/run/status?files=' + L.nextFiles + '&samples=' + L.nextSamples + '&log=' + L.nextLog + (OPM ? '&' + OPM.query() : ''));
        if (st.runId !== L.runId) { route(); return; }
        update(st);
        if (st.finished) { clearTimers(); toast('Test ' + st.status + ': ' + st.runId, st.status === 'completed' ? 'ok' : 'warn'); loadRuns().catch(function () { }); }
      } catch (e) { }
      finally { polling = false; }
    };
    S.timers.push(setInterval(poll, 800));
  }

  // =================================================================== Application tests: activity capture
  // The application under test makes the requests; the tool reads what Azure recorded for a time window (Azure Monitor
  // metrics and the StorageBlobLogs request logs) and analyses it. It sends nothing to the storage account, so it can
  // run on any computer with an Azure sign-in that may read the metrics and the workspace.
  function appTestsTitle() { return 'App-driven tests'; }
  function appTabs(active) {
    return h('div', { class: 'tabs' },
      h('a', { class: 'tab' + (active === 'capture' ? ' active' : ''), href: '#/capture' }, ico('monitor', 16), 'Activity capture'),
      h('a', { class: 'tab' + (active === 'recorder' ? ' active' : ''), href: '#/recorder' }, ico('recorder', 16), 'Recorder (key presses)'));
  }
  function capDefaults() {
    const s = S.settings, f = s.capFilter || {};
    return {
      name: '', subTests: R.CAP_SUBS.slice(), planned: {}, operator: s.operator || '', clientLocation: s.capLocation || '', notes: '',
      account: s.account || (S.targets.azure && S.targets.azure.accountName) || '', mode: 'live', from: '', to: '',
      storage: s.capStorage === 'onprem' || s.capStorage === 'both' ? s.capStorage : 'azure', onpremPath: s.capOnpremPath || (S.targets.fs && S.targets.fs.fsPath) || '', watchFiles: s.capWatchFiles !== false,
      filter: { ips: Array.isArray(f.ips) ? f.ips.join(', ') : (f.ips || ''), userAgent: f.userAgent || '', identity: f.identity || '', authType: f.authType || '', container: f.container || '', prefix: f.prefix || '', excludeTool: f.excludeTool !== false, excludeAzure: f.excludeAzure !== false }
    };
  }
  function capFromRun(run) {
    const F = capDefaults(), f = run.filter || {};
    F.name = (run.name || '') + ' (again)';
    F.subTests = R.capSubTests(run);
    F.planned = Object.assign({}, run.planned || {});
    F.account = (run.target && run.target.accountName) || F.account;
    F.storage = run.storage === 'onprem' || run.storage === 'both' ? run.storage : 'azure';
    if (run.onprem && run.onprem.path) { F.onpremPath = run.onprem.path; F.watchFiles = run.onprem.watchFiles !== false; }
    // On-premises storage is recorded live (Windows keeps no history of its counters): the same window cannot be read again.
    F.mode = F.storage === 'azure' ? 'window' : 'live';
    F.from = PL.toZonedInput(Date.parse(run.startUtc));
    F.to = PL.toZonedInput(Math.ceil(Date.parse(run.endUtc) / 1000) * 1000);
    F.filter = { ips: (f.ips || []).join(', '), userAgent: f.userAgent || '', identity: f.identity || '', authType: f.authType || '', container: f.container || '', prefix: f.prefix || '', excludeTool: f.excludeTool !== false, excludeAzure: f.excludeAzure === true };
    F.operator = run.operator || F.operator;
    F.clientLocation = run.clientLocation || F.clientLocation;
    F.notes = run.notes || '';
    return F;
  }
  function capAccount(F) { return String(F.account || '').trim().toLowerCase(); }
  function capBody(F) {
    const acct = F.storage === 'onprem' ? '' : capAccount(F), subs = F.subTests || [], planned = {};
    subs.forEach(function (k) { const v = Math.floor(Number((F.planned || {})[k])); if (R.TC_CAP[k].plan && v > 0) planned[k] = Math.min(v, 1000000); });
    return {
      name: F.name || (R.capSubTitle(subs) + ' - app-driven test'), testCase: subs.length === 1 ? subs[0] : 'MIX', subTests: subs, planned: planned, accountName: acct, resourceId: acct ? resourceId(acct) : '', workspaceId: acct ? S.settings.workspaceCustomerId || '' : '',
      storage: F.storage || 'azure', onpremPath: F.storage === 'azure' ? '' : String(F.onpremPath || '').trim(), watchFiles: F.watchFiles !== false,
      filter: capFilter(F), operator: F.operator, clientLocation: F.clientLocation, notes: F.notes, customer: S.settings.customer || '', application: appName(), plan: planExtras()
    };
  }
  async function capGate(F) {
    const acct = capAccount(F), azure = F.storage !== 'onprem';
    if (!(F.subTests || []).length) throw new Error('Tick at least one sub-test: what the application does in this window.');
    if (azure && !/^[a-z0-9]{3,24}$/.test(acct)) throw new Error('Enter the name of the storage account the application uses.');
    if (F.storage !== 'azure' && !String(F.onpremPath || '').trim()) throw new Error('Enter the folder the application works in on the on-premises storage: a local folder, a mapped drive or a share (\\\\server\\share\\folder).');
    if (!azure) return true;
    const problems = [];
    if (!signedIn()) problems.push('You are not signed in to Azure on this computer: the capture is saved, but it can only be analysed after you sign in (az login).');
    if (!S.settings.workspaceCustomerId) problems.push('No Log Analytics workspace is known yet: Azure monitoring set-up shows where the request logs of ' + acct + ' go.');
    if (!problems.length) return true;
    return confirmBox('Before you capture', problems.join(' '), 'Continue');
  }
  function capSaveDefaults(F) { settingsSave({ capFilter: capFilter(F), capLocation: F.clientLocation, operator: F.operator, account: S.settings.account || (F.storage === 'onprem' ? '' : capAccount(F)), capStorage: F.storage, capOnpremPath: F.onpremPath || '', capWatchFiles: F.watchFiles !== false }); }
  // The filter as the engine takes it: both "leave out" options explicit, ticked unless unticked.
  function capFilter(F) { return Object.assign({}, F.filter, { excludeTool: F.filter.excludeTool !== false, excludeAzure: F.filter.excludeAzure !== false }); }

  // An application's document operations and the tests an application team runs, against what a capture records and
  // the sub-test that reports each (R.DOC_OPS, R.DOC_TESTS).
  function docOpsCard() {
    const ops = h('table', { class: 'tbl doc-ops-tbl' }, h('thead', null, h('tr', null, h('th', null, 'Application operation'), h('th', null, 'What Azure Storage records'), h('th', null, 'Reported in'))),
      h('tbody', null, R.DOC_OPS.map(function (d) { return h('tr', null, h('td', null, h('span', { class: 'doc-op' }, ico(d.icon, 18), h('b', null, d.label))), h('td', { class: 'small' }, d.azure), h('td', { class: 'nowrap' }, R.TC_CAP[d.sub].title)); })));
    const tests = h('table', { class: 'tbl doc-ops-tbl' }, h('thead', null, h('tr', null, h('th', null, 'Application test'), h('th', null, 'Sub-test to tick'), h('th', null, 'The report gives'))),
      h('tbody', null, R.DOC_TESTS.map(function (x) { const t = R.TC_CAP[x[1]]; return h('tr', null, h('td', null, h('b', null, x[0])), h('td', { class: 'nowrap' }, h('span', { class: 'doc-op' }, ico(t.icon, 16), t.title)), h('td', { class: 'small muted' }, x[2])); })));
    return h('details', { class: 'card doc-ops', open: true },
      h('summary', null, h('h2', { class: 'h-ico' }, ico('blob', 22), 'Document operations: what a capture records'),
        h('p', { class: 'sub' }, 'Every request the application makes on a document is matched to the operation it belongs to: an upload of a new document, a download or view, an update (edit or modify), a request on an earlier version, a rename or a delete. The report shows each operation with its count, time and failures in the section "Document operations", and gives each ticked sub-test its own result.')),
      h('div', { class: 'grid g2 doc-ops-grid' }, h('div', { class: 'tbl-wrap' }, ops), h('div', { class: 'tbl-wrap' }, tests)),
      h('p', { class: 'small muted mt' }, 'A download and a view are the same request to Azure Storage (Get Blob). Blob storage has no rename: applications copy the document to the new name and delete the old one, which the tool pairs up; if the application keeps names in its own database, a rename changes nothing in Azure Storage. A save counts as an update when the document was in the storage account before: Azure logged a request on it earlier (in the window or the 7 days before) or the save was conditioned on its ETag.'));
  }

  function subTestPicker(F) {
    const card = h('div', { class: 'card' });
    const draw = function () {
      PL.clear(card);
      const all = F.subTests.length === R.CAP_SUBS.length;
      const onpremOnly = F.storage === 'onprem';
      const from = onpremOnly ? 'from what Windows measured on the storage in its Start-Finish period' : F.storage === 'both' ? 'from the requests Azure logged and what Windows measured on the on-premises storage' : 'from the requests Azure logged';
      card.appendChild(h('div', { class: 'card-h' },
        h('div', null, h('h2', null, 'Sub-tests: what the application does in this window'),
          h('p', { class: 'sub' }, 'Tick what the testers will do in the application during the window. The report gives a result for each ticked sub-test, ' + from + ', next to the overall picture. Tick one per capture to report each test on its own, or several (or all) to evaluate everything the application does in one window.')),
        h('div', { class: 'actions' },
          btn('All', { cls: 'sm' + (all ? ' primary' : ''), title: 'Tick every sub-test', onclick: function () { F.subTests = R.CAP_SUBS.slice(); draw(); } }),
          btn('None', { cls: 'sm ghost', title: 'Untick every sub-test', onclick: function () { F.subTests = []; draw(); } }))));
      const grid = h('div', { class: 'subtests' });
      F.planned = F.planned || {};
      R.CAP_SUBS.forEach(function (k) {
        const t = R.TC_CAP[k], on = F.subTests.indexOf(k) >= 0;
        const box = h('input', { type: 'checkbox', checked: on ? true : null, 'data-sub': k });
        box.addEventListener('change', function () { F.subTests = R.CAP_SUBS.filter(function (x) { return x === k ? box.checked : F.subTests.indexOf(x) >= 0; }); draw(); });
        let plan = null;
        if (t.plan && on && !onpremOnly) {
          const pin = h('input', { type: 'number', min: 0, max: 1000000, step: 1, value: F.planned[k] || '', placeholder: 'optional', 'aria-label': 'Planned ' + t.plan.label });
          pin.addEventListener('input', function () { F.planned[k] = pin.value === '' ? '' : Math.max(0, Math.floor(Number(pin.value) || 0)); });
          plan = h('span', { class: 'st-plan' }, 'Planned', pin, t.plan.unit);
        }
        const records = onpremOnly ? 'What Windows records: ' + t.op.records : 'What Azure records: ' + t.records + (F.storage === 'both' ? ' On-premises: ' + t.op.records : '');
        grid.appendChild(h('label', { class: 'subtest' + (on ? ' on' : ''), title: records }, box, h('span', { class: 'st-ico' }, ico(t.icon, 26)),
          h('span', { class: 'st-body' }, h('b', null, t.title), h('span', { class: 'st-text' }, t.todo), h('span', { class: 'st-metrics' }, 'Measures: ' + (onpremOnly ? t.op.metrics : t.metrics).join(', ')), plan)));
      });
      card.appendChild(grid);
      card.appendChild(h('p', { class: 'small mt ' + (F.subTests.length ? 'muted' : 'bad-t') }, !F.subTests.length ? 'Tick at least one sub-test.' : onpremOnly
        ? F.subTests.length + ' of ' + R.CAP_SUBS.length + ' ticked. Every capture also reports the storage behind the folder, its counters over time (latency, queue length, IOPS, throughput, busy time) and, with file events on, the file activity.'
        : F.subTests.length + ' of ' + R.CAP_SUBS.length + ' ticked. Optional: the planned number of files or documents, to follow during the test how many Azure has recorded. Every capture also reports reliability, the callers, activity over time and Azure Monitor evidence.'));
    };
    draw();
    return card;
  }

  PAGES.capture = async function () {
    const live = routeLive();
    const st = await api('GET', '/api/capture/status');
    if (!live()) return;
    if (st.active) { if (st.storage === 'onprem') renderCaptureLiveOnprem(st); else renderCaptureLive(st); return; }
    const F = S.capForm = S.capForm || capDefaults();
    if (!Array.isArray(F.subTests)) F.subTests = R.CAP_SUBS.slice();
    if (!F.storage) F.storage = 'azure';
    const azureOn = F.storage !== 'onprem', onpremOn = F.storage !== 'azure';
    if (onpremOn) F.mode = 'live';
    const app = 'the application';
    const rerender = function () { route(); };
    view.appendChild(appTabs('capture'));
    view.appendChild(pageHead('Step 5', appTestsTitle() + ': activity capture', 'Your application does the work: testers use it as usual (upload, download or view, edit, rename, delete) while the storage records it. On Azure, the tool reads Azure Monitor and the StorageBlobLogs request logs for the window; on on-premises storage (a local disk, an SMB share or NAS, or an NFS mount) it records the Windows performance counters of the storage and the file events of the folder while the capture runs; or both at once, on one clock. Tick the sub-tests, start and stop a capture, and get one result per sub-test. It sends nothing to the storage and opens no file.', null, 'monitor'));
    view.appendChild(storageChoiceCard(F, rerender));
    if (azureOn) view.appendChild(docOpsCard());
    else view.appendChild(onpremCapCard());
    const grid = h('div', { class: 'grid g-side mt' });
    view.appendChild(grid);
    const left = h('div', { class: 'stack' }), right = h('div', { class: 'stack' });
    grid.appendChild(left); grid.appendChild(right);

    left.appendChild(subTestPicker(F));
    left.appendChild(h('div', { class: 'card' }, h('h2', null, 'The test'),
      h('div', { class: 'form cols2' },
        field('Name', inp(F.name, function (v) { F.name = v; }, { placeholder: 'e.g. Bulk upload of 50 documents' }), null, 'span2'),
        field('Operator', inp(F.operator, function (v) { F.operator = v; })),
        field('Where the application runs', inp(F.clientLocation, function (v) { F.clientLocation = v; }, { placeholder: onpremOn ? 'e.g. application server APP01, data centre 1' : 'e.g. application server in Azure, Qatar Central' })),
        field('Notes', h('textarea', { rows: 2, oninput: function (e) { F.notes = e.target.value; } }, F.notes), null, 'span2'))));

    if (onpremOn) {
      const pathIn = inp(F.onpremPath, function (v) { F.onpremPath = v; }, { placeholder: '\\\\fileserver\\share\\documents  or  D:\\AppData\\Documents' });
      left.appendChild(h('div', { class: 'card', id: 'cap-onprem' }, h('h2', { class: 'h-ico' }, ico('file-share', 22), 'On-premises storage'),
        h('p', { class: 'sub' }, 'The folder the application reads and writes: a local folder, a mapped drive, an SMB share or NAS, or an NFS mount. While the capture runs the tool records the Windows performance counters of the storage behind it every second (reads and writes per second, bytes, latency per I/O, queue length, busy time; for a share the SMB client\'s counters, the network adapter and TCP retransmissions) and, optionally, the files created, changed, renamed and deleted in the folder. Run the tool on the application server, so the counters show the application\'s own I/O.'),
        h('div', { class: 'form' },
          field('Folder', h('div', { style: { display: 'flex', gap: '8px' } }, pathIn, btn('Browse', { icon: 'folder', onclick: function () { return pickFolder(F.onpremPath, function (p) { F.onpremPath = p; pathIn.value = p; }); } })), 'Its sub-folders are included. Nothing in it is opened, read or changed.')),
        chk('Record file events (created, changed, renamed, deleted)', F.watchFiles !== false, function (v) { F.watchFiles = v; }, 'Windows change notifications of the folder: a change is new content, and a save through a temporary file counts once. Some NAS and NFS servers do not send them; the counters work regardless.')));
    }

    const ws = S.settings.workspaceCustomerId;
    if (azureOn) left.appendChild(h('div', { class: 'card' }, h('h2', null, 'Storage account and request logs'),
      h('div', { class: 'form cols2' },
        field('Storage account', inp(F.account, function (v) { F.account = v; }, { placeholder: 'the account the application uses' }), 'Only its name: the tool reads its metrics and logs, never its data'),
        field('Log Analytics workspace', h('div', { class: 'ws-line' }, ws ? [h('b', null, S.settings.workspace || 'Workspace'), h('div', { class: 'small muted mono' }, ws)] : h('span', { class: 'muted' }, 'not known yet')),
          h('span', null, h('a', { href: '#/setup' }, 'Azure monitoring set-up'), ' finds it from the diagnostic setting')))));

    const fl = F.filter;
    if (azureOn) left.appendChild(h('div', { class: 'card' }, h('h2', null, 'Which requests are the application\'s'),
      h('p', { class: 'sub' }, 'Leave the fields empty to count every caller of the account. On a shared account, filter on the application servers: their IP address as Azure sees it, or their identity. "Find activity" lists the callers.'),
      h('div', { class: 'form cols2' },
        field('Caller IP addresses', inp(fl.ips, function (v) { fl.ips = v; }, { placeholder: 'e.g. 10.20.1.4, 10.20.1.5 - or 10.20.1. - or 10.20.0.0/16' }), 'A private address with a private endpoint, otherwise the public or NAT address', 'span2'),
        field('Identity', inp(fl.identity, function (v) { fl.identity = v; }, { placeholder: 'object ID, application ID or user principal name' }), 'Managed identity or service principal of the application'),
        field('Authentication', sel([['', 'Any'], ['OAuth', 'Microsoft Entra ID (OAuth)'], ['AccountKey', 'Access key'], ['SAS', 'SAS token'], ['Anonymous', 'Anonymous']], fl.authType, function (v) { fl.authType = v; })),
        field('User agent contains', inp(fl.userAgent, function (v) { fl.userAgent = v; }, { placeholder: 'e.g. azsdk-net-Storage.Blobs' })),
        field('Container', inp(fl.container, function (v) { fl.container = v; }, { placeholder: 'every container' })),
        field('Blob path starts with', inp(fl.prefix, function (v) { fl.prefix = v; }, { placeholder: 'e.g. documents/2026/' }), 'Inside the container', 'span2')),
      chk('Leave out this tool\'s own requests', fl.excludeTool !== false, function (v) { fl.excludeTool = v; }, 'The tool\'s own tests send a plab- client request ID'),
      chk('Leave out Azure\'s own requests', fl.excludeAzure !== false, function (v) { fl.excludeAzure = v; }, 'Azure\'s storage resource provider (user agent SRP) reading the account settings, for example for the Azure portal, and Microsoft Defender for Cloud checking the account: never the application')));

    const winBox = h('div');
    const drawWin = function () {
      PL.clear(winBox);
      winBox.appendChild(h('div', { class: 'seg' }, [['live', 'Live: start now'], ['window', 'Time window']].map(function (m) {
        const off = m[0] === 'window' && onpremOn;
        return h('button', { type: 'button', class: F.mode === m[0] ? 'active' : '', disabled: off ? true : null, title: off ? 'On-premises storage is recorded while the capture runs: Windows keeps no history of its counters' : null, onclick: function () { F.mode = m[0]; drawWin(); } }, m[1]);
      })));
      if (F.mode === 'live') {
        winBox.appendChild(h('p', { class: 'small muted mt' }, 'Start just before the testers begin. The live view then shows a lane per sub-test with Start and Finish buttons, and ' + (F.storage === 'onprem' ? 'what Windows measures on the storage, second by second' : F.storage === 'both' ? 'what Windows measures on the on-premises storage as it happens and what Azure records as it arrives (about one to two minutes behind)' : 'what Azure records as it arrives (about one to two minutes behind)') + '. Stop when ' + app + ' has finished, including any background job. The window runs from Start to Stop, corrected to UTC with an SNTP clock check.' + (onpremOn ? ' On-premises storage can only be captured live: Windows keeps no history of its counters.' : '')));
        winBox.appendChild(h('div', { class: 'actions mt' }, btn('Start capture', { cls: 'primary lg', icon: 'play', onclick: async function () {
          if (!(await capGate(F))) return;
          capSaveDefaults(F);
          await api('POST', '/api/capture/start', capBody(F));
          toast('Capture started: run the test in ' + app + ' now', 'ok', 6000);
          route();
        } })));
        return;
      }
      const utcText = h('div', { class: 'small muted' });
      const showUtc = function () {
        const a = PL.fromZonedInput(F.from), b = PL.fromZonedInput(F.to);
        utcText.textContent = isNaN(a) || isNaN(b) ? 'Times are in ' + PL.tzShort(new Date()) + '.' : 'UTC ' + PL.utc(new Date(a).toISOString()) + ' to ' + PL.utc(new Date(b).toISOString()) + ' \u00b7 ' + (b > a ? PL.dur(b - a) : 'the end must be after the start');
      };
      const quick = function (min) { const end = Math.floor(Date.now() / 60000) * 60000; F.to = PL.toZonedInput(end); F.from = PL.toZonedInput(end - min * 60000); drawWin(); };
      winBox.appendChild(h('div', { class: 'form cols2 mt' },
        field('Start (' + PL.timeZone + ')', inp(F.from, function (v) { F.from = v; showUtc(); }, { type: 'datetime-local', step: 1 })),
        field('End (' + PL.timeZone + ')', inp(F.to, function (v) { F.to = v; showUtc(); }, { type: 'datetime-local', step: 1 }))));
      winBox.appendChild(utcText);
      showUtc();
      winBox.appendChild(h('div', { class: 'actions mt' }, h('span', { class: 'small muted' }, 'The last'), [15, 30, 60, 180].map(function (m) { return btn(m < 60 ? m + ' minutes' : (m / 60) + (m === 60 ? ' hour' : ' hours'), { cls: 'sm ghost', onclick: function () { quick(m); } }); })));
      winBox.appendChild(h('p', { class: 'small muted' }, 'Use the times of the test plan or of ' + app + '\'s own log with a minute of margin on each side, or pick a busy period under "Find activity". At most 24 hours per capture.'));
      winBox.appendChild(h('div', { class: 'actions mt' }, btn('Analyse this window', { cls: 'primary lg', icon: 'check', onclick: async function () {
        const a = PL.fromZonedInput(F.from), b = PL.fromZonedInput(F.to);
        if (isNaN(a) || isNaN(b)) throw new Error('Enter the start and the end of the window.');
        if (!(await capGate(F))) return;
        capSaveDefaults(F);
        const body = capBody(F);
        body.fromUtc = new Date(a).toISOString();
        body.toUtc = new Date(b).toISOString();
        const r = await api('POST', '/api/capture/create', body);
        collectQueue(r.runId, body.accountName, true);
        collectTick();
        S.capForm = null;
        toast('Capture saved: analysing the window', 'ok');
        location.hash = '#/results/' + encodeURIComponent(r.runId);
      } })));
    };
    left.appendChild(h('div', { class: 'card' }, h('h2', null, 'The window'), winBox));
    drawWin();

    const acct = capAccount(F);
    if (azureOn && /^[a-z0-9]{3,24}$/.test(acct)) right.appendChild(evidenceCard(acct, { compact: true }));
    if (azureOn) right.appendChild(findActivityCard(F));
    right.appendChild(h('div', { class: 'card' }, h('h2', null, 'Where to run it, and what it needs'),
      h('ul', { class: 'small about-ul' },
        onpremOn ? h('li', null, h('b', null, 'On-premises: on the application server. '), 'Windows counters belong to the computer that reads them: run the tool where the application runs (or on a computer that uses the same share the same way), so the counters show the application\'s I/O. No administrator rights are needed; an elevated PowerShell adds the SMB connection details (dialect, encryption).') : null,
        azureOn ? h('li', null, h('b', null, onpremOn ? 'Azure: any computer. ' : 'Any computer. '), 'A capture reads Azure Resource Manager, Azure Monitor and Log Analytics over HTTPS and never connects to the storage account, so where it runs does not change the Azure results.') : null,
        azureOn ? h('li', null, h('b', null, 'Permissions: '), 'Monitoring Reader (or Reader) on the storage account and Log Analytics Reader on the workspace. No access key, SAS or data access.') : null,
        azureOn ? h('li', null, h('b', null, 'Request logs: '), 'a diagnostic setting on the blob service sends StorageRead, StorageWrite and StorageDelete to Log Analytics (Azure monitoring set-up shows it). Requests made before it existed are not logged.') : null,
        azureOn ? h('li', null, h('b', null, 'Timing: '), 'Azure publishes each request in the logs a little after it happens (usually one to two minutes, up to 15 in busy regions). While a capture runs, its live view shows the requests as they arrive; after Stop the tool analyses the window about 3, 7, 13 and 21 minutes later, while it is open.') : null,
        onpremOn ? h('li', null, h('b', null, 'Timing: '), 'Windows counters are live: the on-premises figures are complete the moment you press Stop, and the report opens straight away.') : null,
        h('li', null, h('b', null, 'The tool\'s own tests '), '(step 4) send real requests, so run those from the computer whose network path you want to measure: the application server, or an on-premises server for the comparison with today\'s storage.'))));
  };

  // What the application keeps its files on: Azure, on-premises storage, or both (a hybrid application, or the same
  // sub-tests on both to compare).
  function storageChoiceCard(F, rerender) {
    const opt = function (value, iconName, title, text) {
      const r = h('input', { type: 'radio', name: 'cap-storage', value: value, checked: F.storage === value ? true : null });
      r.addEventListener('change', function () { F.storage = value; if (value !== 'azure') F.mode = 'live'; rerender(); });
      return h('label', { class: 'radio-card', 'data-storage': value }, r, ico(iconName, 24), h('div', null, h('b', null, title), h('span', null, text)));
    };
    return h('div', { class: 'card' }, h('h2', null, 'Where the application keeps its files'),
      h('div', { class: 'radio-row mt' },
        opt('azure', 'storage-account', 'Azure Blob Storage', 'Azure Monitor and the request logs of the storage account'),
        opt('onprem', 'file-share', 'On-premises storage', 'a local disk, an SMB share or NAS, or an NFS mount: Windows counters and file events'),
        opt('both', 'transfer', 'Both', 'a hybrid application, or Azure and on-premises side by side on one clock')));
  }

  // What a capture of on-premises storage records, and where each sub-test finds its result.
  function onpremCapCard() {
    const rows = ['UPLOAD', 'DOWNLOAD', 'MODIFY', 'RENAME', 'DEL', 'CONCUR', 'IOPS', 'LAT', 'META'];
    return h('details', { class: 'card doc-ops', open: true },
      h('summary', null, h('h2', { class: 'h-ico' }, ico('file-share', 22), 'What an on-premises capture records'),
        h('p', { class: 'sub' }, 'The Windows performance counters of the storage behind the folder, every second: for a local disk the volume (LogicalDisk) and the physical disk; for a share the SMB client\'s view of it, the network adapter and TCP retransmissions; always the file cache, CPU and memory. With file events on, also the files created, changed, renamed and deleted. Each sub-test gets the figures of its Start-Finish period.')),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl doc-ops-tbl' }, h('thead', null, h('tr', null, h('th', null, 'Sub-test'), h('th', null, 'Its result on on-premises storage'))),
        h('tbody', null, rows.map(function (k) { const t = R.TC_CAP[k]; return h('tr', null, h('td', { class: 'nowrap' }, h('span', { class: 'doc-op' }, ico(t.icon, 16), h('b', null, t.title))), h('td', { class: 'small' }, t.op.records)); })))));
  }

  // Busy periods in the scan: minutes with at least 5% of the busiest minute's requests, gaps of up to two bins joined.
  function activePeriods(rows, step) {
    const list = rows.map(function (r) { return { t: Date.parse(r.T), n: r.Requests || 0, up: r.Uploads || 0, down: r.Downloads || 0, failed: r.Failed || 0, bin: r.BytesIn || 0, bout: r.BytesOut || 0 }; }).sort(function (a, b) { return a.t - b.t; });
    if (!list.length) return [];
    const thr = Math.max(1, Math.ceil(0.05 * Math.max.apply(null, list.map(function (r) { return r.n; }))));
    const out = [];
    let cur = null;
    list.forEach(function (r) {
      if (r.n < thr) return;
      if (cur && r.t - cur.last <= 3 * step) { cur.last = r.t; cur.n += r.n; cur.up += r.up; cur.down += r.down; cur.failed += r.failed; cur.bin += r.bin; cur.bout += r.bout; }
      else { cur = { start: r.t, last: r.t, n: r.n, up: r.up, down: r.down, failed: r.failed, bin: r.bin, bout: r.bout }; out.push(cur); }
    });
    out.forEach(function (p) { p.end = p.last + step; });
    return out.reverse().slice(0, 12);
  }

  function findActivityCard(F) {
    const sc = S.scan = S.scan || { hours: 6, res: null };
    const card = h('div', { class: 'card' });
    const draw = function () {
      PL.clear(card);
      card.appendChild(h('div', { class: 'card-h' }, h('div', null, h('h2', { class: 'h-ico' }, ico('log-analytics', 22), 'Find activity'), h('p', { class: 'sub' }, 'When the account was busy, and who called it, from the request logs (same filter). Pick a period to analyse it, or a caller to filter on.'))));
      card.appendChild(h('div', { class: 'actions' }, h('span', { class: 'small muted' }, 'Look back'),
        sel([[1, '1 hour'], [3, '3 hours'], [6, '6 hours'], [24, '24 hours'], [72, '3 days'], [168, '7 days']], sc.hours, function (v) { sc.hours = Number(v); }),
        btn('Find activity', { cls: 'sm primary', icon: 'search', onclick: async function () {
          const ws = S.settings.workspaceCustomerId, acct = capAccount(F);
          if (!/^[a-z0-9]{3,24}$/.test(acct)) throw new Error('Enter the storage account first.');
          if (!ws) throw new Error('No Log Analytics workspace yet: check where the request logs go on the Azure monitoring set-up page.');
          const r = await api('POST', '/api/azure/activity-scan', { accountName: acct, workspaceId: ws, hours: sc.hours, filter: capFilter(F) });
          sc.res = await waitJob(r.jobId);
          sc.acct = acct;
          draw();
        } })));
      const res = sc.res;
      if (!res) return;
      if (res.tableMissing) { card.appendChild(R.note('The workspace has no StorageBlobLogs table: request logs of this account have never arrived there.', 'warn')); return; }
      const step = (res.binMinutes || 1) * 60000;
      const rows = PL.tableRows(res.series);
      const by = {};
      rows.forEach(function (r) { by[Date.parse(r.T)] = r; });
      const t0 = Math.floor(Date.parse(res.from) / step) * step, t1 = Date.parse(res.to);
      const filled = [];
      for (let t = t0; t <= t1; t += step) filled.push(by[t] || { T: new Date(t).toISOString(), Requests: 0, Uploads: 0, Downloads: 0, Lookups: 0, Changes: 0 });
      const total = PL.sum(rows, function (r) { return r.Requests || 0; });
      const scope = PL.tableRows(res.scope)[0] || {};
      const others = (scope.All || 0) - total;
      card.appendChild(h('p', { class: 'small' }, h('b', null, PL.int(total) + ' matching requests'), ' on ' + sc.acct + ', ' + periodText(Date.parse(res.from), Date.parse(res.to)) + (others > 0 ? ' (' + PL.int(scope.All) + ' from every caller' + (scope.Tool ? ', ' + PL.int(scope.Tool) + ' of them this tool' : '') + (scope.Azure ? ', ' + PL.int(scope.Azure) + ' Azure itself' : '') + ')' : '') + '.'));
      const ch = h('div', { class: 'rpt-chart' });
      card.appendChild(h('div', { class: 'rpt' }, ch));
      const per = function (key) { return filled.map(function (r) { return [Date.parse(r.T) + step / 2, r[key] || 0]; }); };
      requestAnimationFrame(function () {
        PLC.line(ch, { series: [
          { name: 'Uploads', color: R.CAP_KIND.Upload.color, points: per('Uploads') },
          { name: 'Downloads', color: R.CAP_KIND.Download.color, points: per('Downloads') },
          { name: 'Listing and properties', color: R.CAP_KIND.Lookup.color, points: per('Lookups') },
          { name: 'Other changes and deletes', color: R.CAP_KIND.Change.color, points: per('Changes') }
        ].filter(function (s) { return s.points.some(function (p) { return p[1] > 0; }); }), x: { type: 'time', label: 'UTC' }, height: 180, y: { integer: true, format: function (v) { return PL.int(v); }, label: 'requests per ' + (res.binMinutes === 1 ? 'minute' : res.binMinutes + ' min') }, empty: 'No requests in this range' });
      });
      const periods = activePeriods(rows, step);
      card.appendChild(h('h3', { class: 'mt' }, 'Busy periods'));
      if (!periods.length) card.appendChild(h('p', { class: 'small muted' }, 'No requests in this range.'));
      periods.forEach(function (p) {
        card.appendChild(h('div', { class: 'cap-period' },
          h('div', null, h('b', null, periodText(p.start, p.end)),
            h('div', { class: 'small muted' }, PL.int(p.n) + ' requests' + (p.up ? ' \u00b7 ' + PL.int(p.up) + ' uploads' : '') + (p.down ? ' \u00b7 ' + PL.int(p.down) + ' downloads' : '') + ' \u00b7 ' + PL.bytes(p.bin) + ' in, ' + PL.bytes(p.bout) + ' out' + (p.failed ? ' \u00b7 ' + PL.int(p.failed) + ' failed' : ''))),
          btn('Use this window', { cls: 'sm', title: 'Copy this period, with a minute of margin on each side, into the time window', onclick: function () { F.mode = 'window'; F.from = PL.toZonedInput(p.start - 60000); F.to = PL.toZonedInput(p.end + 60000); route(); } })));
      });
      const callers = PL.tableRows(res.callers);
      if (callers.length) {
        card.appendChild(h('h3', { class: 'mt' }, 'Callers'));
        callers.slice(0, 12).forEach(function (c) {
          const who = [c.UserAgent, c.Upn || (c.AppId ? 'app ' + c.AppId : c.ObjectId ? 'object ' + c.ObjectId : ''), c.AuthenticationType].filter(Boolean).join(' \u00b7 ');
          card.appendChild(h('div', { class: 'cap-period' },
            h('div', { style: { minWidth: '0' } }, h('b', { class: 'mono' }, c.Ip || 'no IP address'), h('span', { class: 'small muted' }, ' \u00b7 ' + PL.int(c.Requests) + ' requests'),
              h('div', { class: 'small muted cap-who', title: who + (c.Ops ? '\n' + c.Ops : '') }, who || '-')),
            c.Ip ? btn('Filter', { cls: 'sm ghost', title: 'Count only the requests from ' + c.Ip, onclick: function () { F.filter.ips = c.Ip; route(); } }) : null));
        });
      }
    };
    draw();
    return card;
  }
  // "01 Dec 2026, 14:29 to 14:32 (Asia/Qatar, GMT+3)": a period in the display time zone, the date once when it is one day.
  function periodText(a, b) {
    const s = PL.local(new Date(a).toISOString(), false), e = PL.local(new Date(b).toISOString(), false);
    const rx = /^(.*), (\d\d:\d\d) (\(.*\))$/, m1 = rx.exec(s), m2 = rx.exec(e);
    if (m1 && m2 && m1[1] === m2[1]) return m1[1] + ', ' + m1[2] + ' to ' + m2[2] + ' ' + m2[3];
    return s + ' to ' + e;
  }

  // ---------------------------------------------------------------- live capture
  // While a capture runs, the page reads every 30 seconds what Azure has recorded so far: the request logs with the
  // capture's filter (each request appears about one to two minutes after it happened) and Azure Monitor for the whole
  // account. Each sub-test has a lane: it fills while the testers mark the sub-test running and shows the requests Azure
  // logged for it. The tool's own calls are listed too: it reads Azure Monitor and Log Analytics, nothing else.
  const LIVE_POLL_MS = 30000;
  const LIVE_KIND = { UPLOAD: 'Upload', DOWNLOAD: 'Download', META: 'Lookup', DEL: 'Delete' };
  const LIVE_COLOR = { CONCUR: '#5b4bb7', IOPS: '#0e7490', LAT: '#d9701f', MODIFY: '#7a4fd0', RENAME: '#0f8a9e' };
  // The document operation whose rows draw the lanes of these sub-tests.
  const LIVE_DOC = { MODIFY: 'Update', RENAME: 'Rename' };
  const TOOL_SVC = { storage: ['Azure Storage', 'storage-account'], monitor: ['Azure Monitor', 'metrics'], logs: ['Log Analytics', 'log-analytics'], arm: ['Resource Manager', 'resource-group'], clock: ['Time server', 'stopwatch'] };
  function nv(v) { const x = Number(v); return v === null || v === undefined || v === '' || isNaN(x) ? NaN : x; }
  function agoText(t) { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? s + ' s ago' : Math.floor(s / 60) + ' min ' + (s % 60) + ' s ago'; }
  function apiKind(api) { return R.capApiKind(api); }
  function uaShort(ua) { const s = String(ua || '').trim(); const m = /^[^\s(]+/.exec(s); return m ? m[0] : s.substring(0, 40); }
  function callerText(r) { const az = R.azureSvcName(r.UserAgent); return az ? 'Azure itself (' + az + ')' : [r.Ip, uaShort(r.UserAgent)].filter(Boolean).join(' \u00b7 '); }
  function blobPath(key) { return String(key || '').split('/').slice(2).join('/'); }
  function blobShort(key) { const p = blobPath(key).split('/'); return p.length > 2 ? p[0] + '/\u2026/' + p[p.length - 1] : p.join('/'); }
  function liveColor(k) { return LIVE_KIND[k] ? R.CAP_KIND[LIVE_KIND[k]].color : LIVE_COLOR[k] || '#5c6b85'; }

  // The live result as row objects; doneTo = the Azure time up to which the logs are probably complete.
  function liveModel(res) {
    const lg = (res && res.logs) || {}, t = lg.tables || {};
    const rows = function (k) { return PL.tableRows(t[k]); };
    const M = {
      ok: !!lg.tables, skipped: lg.skipped, error: lg.error, tableMissing: !!lg.tableMissing,
      scope: rows('scope')[0] || {}, overall: rows('overall')[0] || {}, files: rows('files')[0] || {}, seconds: rows('seconds')[0] || {},
      bins: rows('bins'), binAll: rows('binAll'), flight: rows('flight'), recent: rows('recent'), ops: rows('operations'), callers: rows('callers'), leftOut: rows('leftOut'), failed: rows('failed'),
      docOps: rows('docOps'), docBins: rows('docBins'), hasDocOps: !!t.docOps,
      kinds: {}, blobs: {}, busy: {}, binSec: res.binSec || 60, sliceMs: res.sliceMs || 250, from: Date.parse(res.from), to: Date.parse(res.to), fetched: Date.parse(res.fetchedUtc),
      metrics: res.metrics || {}, toolCalls: res.toolCalls || {}, toolLog: res.toolLog || []
    };
    rows('kinds').forEach(function (r) { M.kinds[r.Kind] = r; });
    rows('blobs').forEach(function (r) { M.blobs[r.Kind] = nv(r.Blobs) || 0; });
    rows('busy').forEach(function (r) { M.busy[r.Kind] = r; });
    M.doc = function (op, detail) { return M.docOps.find(function (r) { return r.Op === op && r.Detail === (detail || '*'); }) || null; };
    // Documents downloaded or viewed, of any size, each counted once (as the report counts them).
    const rd = M.doc('Read', 'Content (download or view)');
    M.docsRead = M.hasDocOps ? (rd ? nv(rd.DocsOk) || 0 : 0) : M.blobs.Download || 0;
    M.requests = nv(M.overall.Requests) || 0;
    const lag = nv(M.scope.IngestMaxMs);
    M.lagMs = Math.min(15 * 60000, Math.max(60000, isNaN(lag) ? 150000 : lag + 15000));
    M.doneTo = M.to - M.lagMs;
    return M;
  }
  // Upload or download rate so far: documents over the time they were running, as in the report.
  function liveRate(M, kind) {
    const r = M.kinds[kind];
    if (!r) return NaN;
    const bd = M.busy[kind + 'Doc'], ba = M.busy[kind];
    if (nv(r.Docs) > 0 && bd && nv(bd.BusyMs) > 0) return nv(r.DocBytes) / PL.MiB / (nv(bd.BusyMs) / 1000);
    const bytes = kind === 'Upload' ? nv(r.BytesIn) : nv(r.BytesOut);
    return ba && nv(ba.BusyMs) > 0 ? bytes / PL.MiB / (nv(ba.BusyMs) / 1000) : NaN;
  }
  function liveOps(M, kind) { return M.ops.filter(function (o) { return o.Kind === kind; }).slice(0, 3).map(function (o) { return (R.OPS[o.OperationName] || o.OperationName) + ' ' + PL.int(nv(o.Requests)); }).join(', '); }
  // What Azure has logged for one sub-test so far: seen, the headline, details, and the count planned numbers compare with.
  function liveSub(k, M) {
    if (!M || !M.ok) return { seen: false, parts: [] };
    const fl = function (r) { return nv(r.Failed) ? PL.int(nv(r.Failed)) + ' failed' : null; };
    const plural = function (n1, word) { return PL.int(n1) + ' ' + word + (n1 === 1 ? '' : 's'); };
    if (k === 'UPLOAD') {
      const r = M.kinds.Upload;
      if (!r) return { seen: false, count: 0, parts: [] };
      const files = nv(M.files.Committed) || 0, rate = liveRate(M, 'Upload'), upd = nv(M.files.Updated) || 0;
      return { seen: true, count: files, value: plural(files, 'file') + ' saved', parts: [PL.bytes(nv(r.BytesIn)) + ' uploaded', rate > 0 ? PL.mibps(rate) : null, upd ? PL.int(nv(M.files.New) || 0) + ' new, ' + PL.int(upd) + ' replacing stored ones' : null, plural(nv(r.Requests), 'request'), fl(r)] };
    }
    if (k === 'MODIFY') {
      const r = M.doc('Update');
      if (!r) return { seen: false, count: 0, parts: [] };
      const c = M.doc('Update', 'Content replaced'), p = M.doc('Update', 'Properties or metadata'), docs = nv(r.DocsOk) || 0;
      return { seen: true, count: docs, value: plural(docs, 'document') + ' updated', parts: [c ? plural(nv(c.Ops), 'save') : null, p ? plural(nv(p.Ops), 'property change') : null, c ? PL.ms(nv(c.Dur50)) + ' per save' : null, fl(r)] };
    }
    if (k === 'RENAME') {
      const r = M.doc('Rename');
      if (!r) return { seen: false, count: 0, parts: [] };
      const ok = (nv(r.Ops) || 0) - (nv(r.Failed) || 0);
      return { seen: true, count: ok, value: plural(ok, 'document') + ' renamed', parts: [PL.ms(nv(r.Dur50)) + ' per rename', fl(r)] };
    }
    if (k === 'DOWNLOAD') {
      const r = M.kinds.Download;
      if (!r) return { seen: false, count: 0, parts: [] };
      const docs = M.docsRead, rate = liveRate(M, 'Download');
      return { seen: true, count: docs, value: plural(docs, 'document') + ' read', parts: [PL.bytes(nv(r.BytesOut)) + ' downloaded', rate > 0 ? PL.mibps(rate) : null, nv(r.Small) ? plural(nv(r.Small), 'small read') : null, fl(r)] };
    }
    if (k === 'META') {
      const r = M.kinds.Lookup;
      if (!r) return { seen: false, parts: [] };
      return { seen: true, value: plural(nv(r.Requests), 'request'), parts: [PL.ms(nv(r.E2E50)) + ' typical', liveOps(M, 'Lookup'), fl(r)] };
    }
    if (k === 'DEL') {
      const r = M.kinds.Delete;
      if (!r) return { seen: false, count: 0, parts: [] };
      const dd = M.hasDocOps ? M.doc('Delete') : null, del = M.hasDocOps ? (dd ? nv(dd.DocsOk) || 0 : 0) : M.blobs.Delete || 0;
      // Deletes that complete a rename or remove an earlier version are counted there, as in the report.
      const rn = M.hasDocOps ? M.doc('Rename', 'Copied to the new name, original deleted') : null, vd = M.hasDocOps ? M.doc('Version', 'Earlier version deleted') : null;
      const also = [rn && nv(rn.Ops) ? PL.int(nv(rn.Ops)) + ' completing a rename' : '', vd && nv(vd.Ops) ? PL.int(nv(vd.Ops)) + ' of an earlier version' : ''].filter(Boolean).join(', ');
      return { seen: true, count: del, value: M.hasDocOps ? plural(del, 'document') + ' deleted' : PL.int(del) + ' deleted', parts: [PL.ms(nv(dd ? dd.Dur50 : r.E2E50)) + ' typical', also ? 'other deletes: ' + also : null, M.hasDocOps ? null : plural(nv(r.Requests), 'request'), fl(r)] };
    }
    if (!M.requests) return { seen: false, parts: [] };
    if (k === 'CONCUR') {
      const b = M.busy.All, thr = nv(M.overall.Throttled) || 0;
      return { seen: true, value: R.captureFlight(b ? nv(b.Peak) : NaN) + ' at once (peak)', parts: ['busiest ' + PL.int(M.sliceMs) + ' ms', thr ? PL.int(thr) + ' throttled' : 'none throttled'] };
    }
    if (k === 'IOPS') {
      const s = M.seconds, avg = nv(s.Total) / Math.max(1, nv(s.ActiveSeconds) || 1);
      return { seen: true, value: PL.int(nv(s.Peak)) + ' requests/s (peak)', parts: ['p95 ' + PL.int(nv(s.P95)) + '/s', PL.num(avg, avg >= 10 ? 0 : 1) + '/s on average while active', plural(M.requests, 'request')] };
    }
    if (k === 'LAT') {
      const o = M.overall;
      return { seen: true, value: PL.ms(nv(o.E2E50)) + ' typical', parts: ['p95 ' + PL.ms(nv(o.E2E95)), 'Azure Storage ' + PL.ms(nv(o.Srv50)), plural(M.requests, 'request') + ' timed'] };
    }
    return { seen: false, parts: [] };
  }
  // The bars of a lane: what Azure logged for the sub-test per interval.
  function laneSeries(k, M) {
    if (!M || !M.ok) return [];
    const bin = M.binSec * 1000, kind = LIVE_KIND[k];
    if (kind) return M.bins.filter(function (r) { return r.Kind === kind; }).map(function (r) {
      const t = Date.parse(r.T), data = kind === 'Upload' || kind === 'Download', bytes = kind === 'Upload' ? nv(r.BytesIn) : nv(r.BytesOut);
      return { t: t, v: data ? Math.max(bytes, 1) : nv(r.Requests), tip: R.capClock(t) + ' to ' + R.capClock(t + bin) + ': ' + PL.int(nv(r.Requests)) + ' request(s)' + (data ? ', ' + PL.bytes(bytes) : '') + (nv(r.Failed) ? ', ' + PL.int(nv(r.Failed)) + ' failed' : '') };
    });
    if (k === 'CONCUR') return M.flight.map(function (r) { const t = Date.parse(r.T); return { t: t, v: nv(r.Peak), tip: R.capClock(t) + ': up to ' + R.captureFlight(nv(r.Peak)) + ' requests at once' }; });
    if (LIVE_DOC[k]) return M.docBins.filter(function (r) { return r.Op === LIVE_DOC[k]; }).map(function (r) { const t = Date.parse(r.T); return { t: t, v: nv(r.Ops), tip: R.capClock(t) + ' to ' + R.capClock(t + bin) + ': ' + PL.int(nv(r.Ops)) + (k === 'MODIFY' ? ' save(s) or property change(s)' : ' rename(s)') + (nv(r.Failed) ? ', ' + PL.int(nv(r.Failed)) + ' failed' : '') }; });
    if (k === 'IOPS') return M.binAll.map(function (r) { const t = Date.parse(r.T); return { t: t, v: nv(r.PeakSec) || 0, tip: R.capClock(t) + ': ' + PL.int(nv(r.Requests)) + ' requests, busiest second ' + PL.int(nv(r.PeakSec)) + ' requests' }; });
    if (k === 'LAT') return M.binAll.map(function (r) { const t = Date.parse(r.T); return { t: t, v: nv(r.E2E50), tip: R.capClock(t) + ': typical ' + PL.ms(nv(r.E2E50)) + ', p95 ' + PL.ms(nv(r.E2E95)) }; });
    return [];
  }

  function renderCaptureLive(st) {
    PL.clear(view);
    view.appendChild(appTabs('capture'));
    const app = appName() || 'the application', acct = st.accountName;
    const ws = st.workspaceId || S.settings.workspaceCustomerId || '';
    const subs = R.capSubTests({ subTests: st.subTests, testCase: st.testCase });
    const L = { cur: st, M: null, busy: false, nextAt: 0, err: '', t0: Date.parse(st.startUtc), base: Date.now() - st.elapsedMs };
    const nowAz = function () { return L.t0 + (Date.now() - L.base); };
    const stop = btn('Stop and analyse', { cls: 'success', icon: 'check', onclick: async function () {
      const M = L.M, marks = (L.cur.markers || []).length;
      if (M && M.ok && !M.requests && !(await confirmBox('Stop without any request from ' + app + '?', 'Azure has logged no request from ' + app + ' on ' + acct + ' since the capture started' + (marks ? '' : ', and no sub-test was started with its Start button') + '. Requests show here 1 to 2 minutes after they happen. If ' + app + ' has not run the tests yet, keep the capture running and run them now: a capture without requests from ' + app + ' has nothing to measure.', 'Stop anyway'))) return;
      const r = await api('POST', '/api/capture/stop');
      collectQueue(r.runId, acct, true);
      toast('Capture saved. Nothing is sent to the storage account: the tool waits for Azure to publish the last request logs and analyses the window about 3, 7, 13 and 21 minutes from now.', 'ok', 10000);
      location.hash = '#/results/' + encodeURIComponent(r.runId);
    } });
    view.appendChild(pageHead('Capturing \u00b7 ' + st.runId, st.name, 'The application does the work: Azure records every request it makes on ' + acct + ', and this page shows what Azure has recorded so far. This tool only reads Azure Monitor and Log Analytics: it uploads, downloads and changes nothing.', [stop,
      btn('Discard', { cls: 'ghost', onclick: async function () { if (await confirmBox('Discard this capture?', 'The window and its markers are not saved.', 'Discard', 'danger')) { await api('POST', '/api/capture/discard'); route(); } } })], 'monitor'));
    const page = h('div', { class: 'stack' });
    view.appendChild(page);

    // ---- what is happening now
    const elapsed = h('div', { class: 'rec-timer' }, PL.dur(st.elapsedMs));
    const msg = h('div', { class: 'live-msg' }), tiles = h('div', { class: 'live-tiles' }), flow = h('div', { class: 'cap-flow' });
    const toolLine = h('div', { class: 'live-tool' }), fresh = h('p', { class: 'small muted live-fresh' }), countdown = h('span', { class: 'small muted' });
    page.appendChild(h('div', { class: 'card live-now' },
      h('div', { class: 'card-h' },
        h('div', null, h('span', { class: 'lbl small muted' }, 'Elapsed'), elapsed, h('div', { class: 'small muted' }, 'Started ' + PL.local(st.startUtc) + ' \u00b7 ' + PL.utc(st.startUtc))),
        h('div', { class: 'actions' }, countdown, btn('Check now', { cls: 'sm', icon: 'refresh', onclick: function () { return poll(); } }))),
      msg, tiles, flow, toolLine, fresh,
      h('details', { class: 'live-details' }, h('summary', null, 'Capture details'),
        R.kv([['Storage account', acct], st.onpremPath ? ['On-premises storage', (st.onpremKindText || 'Folder') + ': ' + st.onpremPath] : null, ['Sub-tests', subs.map(function (k) { return R.TC_CAP[k].title; }).join(', ')], ['Requests counted', (st.filter && st.filter.text) || 'every caller'], ['Clock', st.clock], ['Workspace', ws || 'not known: see the Azure monitoring set-up']].filter(Boolean)))));
    const opPanel = st.storage === 'both' ? onpremLivePanel(st, function () { return L.cur.markers; }) : null;
    if (opPanel) page.appendChild(opPanel.el);

    // ---- one lane per sub-test
    const lanesBox = h('div', { class: 'lanes' });
    page.appendChild(h('div', { class: 'card' },
      h('h2', null, 'Sub-tests: progress and live activity'),
      h('p', { class: 'sub' }, 'Press Start when the testers begin a sub-test in ' + app + ' and Finish when it is done: the lane fills while it runs, and Start and Finish become markers in the report. The bars are the requests Azure has logged for the sub-test so far; the hatched end covers the last minutes, whose records may still be arriving. Enter the planned number of files or documents to follow how many Azure has recorded.'),
      h('div', { class: 'lane-legend small muted' }, h('span', null, h('i', { class: 'lg-band' }), 'marked running (Start to Finish)'), h('span', null, h('i', { class: 'lg-bar' }), 'requests Azure has logged'), h('span', null, h('i', { class: 'lg-pend' }), 'records may still be arriving')),
      lanesBox));
    const lanes = subs.map(liveLane);
    lanes.forEach(function (ln) { lanesBox.appendChild(ln.row); });
    const axis = h('div', { class: 'lane-axis' });
    lanesBox.appendChild(h('div', { class: 'lane lane-axis-row' }, h('div'), axis, h('div')));

    // ---- the latest requests, markers, the tool's own calls, Azure Monitor
    const feedBody = h('div'), callersBody = h('div'), toolBody = h('div'), monBody = h('div'), markersBody = h('div');
    const note = inp('', function () { }, { placeholder: 'Marker text (optional)' });
    const mark = function (label) { return btn(label, { cls: 'sm', onclick: function () { return addMarker(label, note.value).then(function () { note.value = ''; }); } }); };
    page.appendChild(h('div', { class: 'grid g-side' },
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('h2', null, 'Latest requests Azure has logged'),
          h('p', { class: 'sub' }, 'Every request ' + app + ' made, as Azure Storage recorded it: what it was, the blob, the size, how long it took and the result. Each request appears about one to two minutes after it happened.'), feedBody),
        h('div', { class: 'card' }, h('h2', null, 'Who made the requests'), h('p', { class: 'sub' }, 'The callers counted for this capture, and the requests on the account it leaves out.'), callersBody)),
      h('div', { class: 'stack' },
        h('div', { class: 'card' }, h('h3', null, 'Markers'), h('p', { class: 'small muted' }, 'The Start and Finish buttons of the sub-tests add markers; add your own here (or press M when the cursor is not in a text box). They appear as lines on the charts of the report.'),
          h('div', { class: 'actions' }, mark('Test started'), mark('Test finished')),
          h('div', { class: 'actions mt' }, h('div', { style: { flex: '1', minWidth: '160px' } }, note), btn('Add marker', { cls: 'sm primary', onclick: function () { return addMarker('Marker', note.value).then(function () { note.value = ''; }); } })),
          h('div', { class: 'mt' }, markersBody)),
        h('div', { class: 'card' }, h('h3', { class: 'h-ico' }, ico('shield', 18), 'What this tool did'), h('p', { class: 'small muted' }, 'Every call this tool made since the capture started. It reads Azure Monitor and the request logs; it sends nothing to the storage account.'), toolBody),
        h('div', { class: 'card' }, h('h3', null, 'Azure Monitor (whole account)'), h('p', { class: 'small muted' }, 'Every caller of ' + acct + ', counted by Azure Monitor. It cannot filter by caller, and each minute appears 1 to 3 minutes late.'), monBody))));

    // ---- what happens after Stop
    page.appendChild(h('div', { class: 'card' }, h('h2', null, 'When you press Stop and analyse'),
      h('ol', { class: 'live-steps' },
        h('li', null, h('b', null, 'The window is saved: '), 'from the start to the moment you press Stop, with the markers and planned numbers. Nothing is uploaded, downloaded or changed: this tool never sends anything to the storage account.'),
        h('li', null, h('b', null, 'Azure Monitor metrics '), 'for the window are read about 2\u00bd and 7 minutes later.'),
        h('li', null, h('b', null, 'The request logs are analysed '), 'about 3, 7, 13 and 21 minutes after Stop, because Azure publishes each request a little after it happens. Every pass updates the report; the last one is final.'),
        h('li', null, h('b', null, 'The report '), 'opens with the result of each sub-test: what Azure logged for it, when it was marked running, and the planned against the logged number. A sub-test without requests from ' + app + ' says why, from the request logs and Azure Monitor: not carried out, left out by the filter, outside the window, or missing from the logs.')),
      h('p', { class: 'small muted' }, 'Keep the tool open until the last pass, or press "Analyse now" on the report later. Discard throws the window away.')));

    async function addMarker(label, text) {
      L.cur = await api('POST', '/api/capture/marker', { label: label, text: text || '' });
      drawMarkers();
      lanes.forEach(function (ln) { ln.update(); });
      if (opPanel) opPanel.draw();
    }
    function drawMarkers() {
      PL.clear(markersBody);
      const list = (L.cur.markers || []).slice().reverse();
      if (!list.length) markersBody.appendChild(h('p', { class: 'small muted' }, 'No markers yet.'));
      list.slice(0, 12).forEach(function (m) { markersBody.appendChild(h('div', { class: 'evt' }, h('span', { class: 'when' }, R.capClock(Date.parse(m.utc))), h('span', null, '+' + PL.dur(Date.parse(m.utc) - L.t0)), h('span', null, h('b', null, m.label), m.text ? ' - ' + m.text : ''))); });
      if (list.length > 12) markersBody.appendChild(h('p', { class: 'small muted' }, 'and ' + PL.int(list.length - 12) + ' earlier marker(s), all in the report.'));
    }

    function liveLane(k) {
      const t = R.TC_CAP[k];
      const chip = h('span', { class: 'lane-chip' }), timer = h('span', { class: 'lane-time small muted' });
      const track = h('div', { class: 'lane-track' }), value = h('div', { class: 'lane-val' }), parts = h('div', { class: 'lane-parts small muted' }), prog = h('div', { class: 'lane-prog' });
      const act = btn('Start', { cls: 'sm', title: 'Add a "' + t.title + ' started" or "finished" marker', onclick: function () {
        const ivs = R.capIntervals(L.cur.markers, k), last = ivs[ivs.length - 1];
        return addMarker(t.title + (last && last.e === null ? ' finished' : ' started'));
      } });
      let planIn = null;
      if (t.plan) {
        let tmr = null;
        planIn = h('input', { type: 'number', min: 0, max: 1000000, step: 1, class: 'lane-plan', value: (L.cur.planned || {})[k] || '', placeholder: '-', 'aria-label': 'Planned ' + t.plan.label });
        planIn.addEventListener('input', function () {
          clearTimeout(tmr);
          tmr = setTimeout(async function () {
            const body = { planned: {} };
            body.planned[k] = planIn.value === '' ? 0 : Math.max(0, Math.min(1000000, Math.floor(Number(planIn.value) || 0)));
            try { L.cur = await api('POST', '/api/capture/planned', body); update(); } catch (e) { toast(e.message, 'bad'); }
          }, 600);
        });
      }
      const row = h('div', { class: 'lane', 'data-sub': k },
        h('div', { class: 'lane-name' }, h('span', { class: 'lane-ico' }, ico(t.icon, 20)), h('div', { class: 'lane-title' }, h('b', null, t.title), h('div', { class: 'lane-st' }, chip, timer))),
        h('div', { class: 'lane-main' }, track,
          h('details', { class: 'lane-more' }, h('summary', null, h('b', null, 'What to do: '), t.todo),
            h('p', null, h('b', null, 'What Azure records: '), t.records), h('p', null, h('b', null, 'What is measured: '), t.metrics.join(', ') + '.'))),
        h('div', { class: 'lane-side' }, value, parts, planIn ? h('label', { class: 'lane-plan-l small' }, 'Planned', planIn, t.plan.unit) : null, prog, h('div', { class: 'lane-act' }, act)));
      function update() {
        const M = L.M, t0 = L.t0, t1 = Math.max(nowAz(), t0 + 1000), span = t1 - t0;
        const ivs = R.capIntervals(L.cur.markers, k), last = ivs[ivs.length - 1], info = liveSub(k, M);
        const state = last && last.e === null ? 'run' : last ? 'done' : info.seen ? 'seen' : 'idle';
        chip.className = 'lane-chip ' + state;
        chip.textContent = { run: 'In progress', done: 'Finished', seen: 'Activity seen', idle: 'Not started' }[state];
        const took = PL.sum(ivs, function (iv) { return (iv.e === null ? t1 : iv.e) - (iv.s === null ? t0 : iv.s); });
        timer.textContent = state === 'run' ? 'for ' + PL.dur(t1 - (last.s === null ? t0 : last.s)) : state === 'done' ? 'took ' + PL.dur(took) : '';
        act.textContent = state === 'run' ? 'Finish' : ivs.length ? 'Start again' : 'Start';
        act.className = 'btn sm' + (state === 'run' ? ' primary' : '');
        row.classList.toggle('running', state === 'run');
        PL.clear(track);
        const pos = function (x) { return Math.max(0, Math.min(100, 100 * (x - t0) / span)); };
        ivs.forEach(function (iv) { const a = pos(iv.s === null ? t0 : iv.s), b = pos(iv.e === null ? t1 : iv.e); track.appendChild(h('div', { class: 'lane-band' + (iv.e === null ? ' run' : ''), style: { left: a + '%', width: Math.max(0.6, b - a) + '%' } })); });
        const ser = laneSeries(k, M), max = ser.reduce(function (m, p) { return Math.max(m, p.v || 0); }, 0), bw = M ? 100 * M.binSec * 1000 / span : 0, color = liveColor(k);
        ser.forEach(function (p) {
          if (!(p.v > 0) || !(max > 0)) return;
          const a = pos(p.t);
          track.appendChild(h('div', { class: 'lane-bar', title: p.tip, style: { left: a + '%', width: Math.max(0.4, Math.min(bw, 100 - a)) + '%', height: (14 + 86 * p.v / max) + '%', background: color } }));
        });
        const pend = pos(M && M.ok ? Math.max(t0, M.doneTo) : t0);
        if (pend < 100) track.appendChild(h('div', { class: 'lane-pend', style: { left: pend + '%', width: (100 - pend) + '%' }, title: 'Records of this period may still be arriving: Azure publishes each request a minute or two after it happens' }));
        value.textContent = info.seen ? info.value : M && M.ok ? 'Nothing logged yet' : '-';
        value.className = 'lane-val' + (info.seen ? '' : ' none');
        parts.textContent = state === 'run' && !info.seen && M && M.ok && M.doneTo - (last.s === null ? t0 : last.s) > 30000
          ? 'Azure has logged nothing for this sub-test yet: check that ' + app + ' is doing it, and the filter.'
          : (info.parts || []).filter(Boolean).join(' \u00b7 ');
        PL.clear(prog);
        const p = nv((L.cur.planned || {})[k]);
        if (t.plan && p > 0) {
          const got = info.count || 0;
          prog.appendChild(h('div', { class: 'lane-pbar' + (got >= p ? ' full' : '') }, h('div', { style: { width: Math.min(100, 100 * got / p) + '%' } })));
          prog.appendChild(h('div', { class: 'small' }, PL.int(got) + ' of ' + PL.int(p) + ' ' + t.plan.unit + ' logged (' + PL.pct(100 * got / p, 0) + ')'));
        }
      }
      return { row: row, update: update };
    }

    function drawAxis() {
      PL.clear(axis);
      const t0 = L.t0, t1 = Math.max(nowAz(), t0 + 1000);
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) { axis.appendChild(h('span', { class: f === 0 ? 'first' : f === 1 ? 'last' : '', style: { left: (100 * f) + '%' } }, f === 1 ? 'now' : R.capClock(t0 + f * (t1 - t0)))); });
    }

    // Requests on the account the filter leaves out: this tool, Azure itself, other callers (exact counts from the scope).
    function leftOutText(M) {
      const f = st.filter || {}, all = nv(M.scope.All) || 0, tool = nv(M.scope.Tool) || 0, az = nv(M.scope.Azure) || 0;
      const other = Math.max(0, all - M.requests - (f.excludeTool === false ? 0 : tool) - (f.excludeAzure ? az : 0));
      const list = [f.excludeAzure && az ? PL.int(az) + ' by Azure itself (its storage resource provider or Microsoft Defender for Cloud)' : '', f.excludeTool !== false && tool ? PL.int(tool) + ' by this tool\'s own tests' : '', other ? PL.int(other) + ' by other callers that do not match the filter' : ''].filter(Boolean);
      return list.length ? ' Also on the account and not counted: ' + list.join('; ') + '.' : '';
    }

    function drawNow() {
      const M = L.M, ok = !!(M && M.ok);
      let tone = 'info', text;
      if (!signedIn()) { tone = 'warn'; text = 'Sign in to Azure on this computer (az login) to see what Azure records while the test runs. The capture itself runs either way.'; }
      else if (!ws) { tone = 'warn'; text = 'No Log Analytics workspace is known for ' + acct + ' (the Azure monitoring set-up finds it), so the requests cannot be shown here. Azure Monitor below still counts them.'; }
      else if (!M) text = L.err ? 'Azure could not be read: ' + L.err : 'Reading what Azure has recorded so far\u2026';
      else if (M.tableMissing) { tone = 'bad'; text = 'The workspace has no blob request logs (no StorageBlobLogs table): a diagnostic setting must send them there. Azure Monitor below still counts the requests.'; }
      else if (M.error) { tone = 'bad'; text = 'The request logs could not be read: ' + M.error; }
      else if (!M.requests) { tone = 'warn'; text = 'No requests from ' + app + ' logged yet. Azure records each request when it happens and publishes it here about ' + (isNaN(nv(M.scope.IngestAvgMs)) ? 'one to two minutes' : PL.dur(nv(M.scope.IngestAvgMs))) + ' later. This tool makes none of them: start the test in ' + app + '.' + leftOutText(M); }
      else { tone = 'ok'; const last = Date.parse(M.overall.Last); text = PL.int(M.requests) + ' request' + (M.requests === 1 ? '' : 's') + ' from ' + app + ' logged so far; the newest at ' + R.capClock(last) + ' (' + agoText(last) + ').' + leftOutText(M); }
      msg.className = 'live-msg ' + tone;
      msg.textContent = text;
      PL.clear(tiles);
      const tile = function (label, val, sub, tn) { return h('div', { class: 'live-tile' + (tn ? ' ' + tn : '') }, h('span', { class: 'lbl' }, label), h('b', null, val), h('span', { class: 'small muted' }, sub)); };
      const up = ok ? M.kinds.Upload : null, dn = ok ? M.kinds.Download : null;
      const failed = ok ? nv(M.overall.Failed) || 0 : 0, thr = ok ? nv(M.overall.Throttled) || 0 : 0;
      tiles.appendChild(tile('Requests from ' + (appName() || 'the application'), ok ? PL.int(M.requests) : '-', ok ? 'logged by Azure so far' : 'after the first check'));
      tiles.appendChild(tile('Uploaded', up ? PL.bytes(nv(up.BytesIn)) : ok ? '0 B' : '-', up ? PL.int(nv(M.files.Committed) || 0) + ' files saved in Azure' : 'no uploads logged'));
      tiles.appendChild(tile('Downloaded', dn ? PL.bytes(nv(dn.BytesOut)) : ok ? '0 B' : '-', dn ? PL.int(M.docsRead) + ' documents read' : 'no downloads logged'));
      tiles.appendChild(tile('Failed / throttled', ok ? PL.int(failed) + ' / ' + PL.int(thr) : '-', failed || thr ? 'listed under the latest requests' : 'no errors logged', failed || thr ? 'warn' : ''));
      PL.clear(flow);
      const lastReq = ok && M.requests ? Date.parse(M.overall.Last) : NaN, active = lastReq > 0 && nowAz() - lastReq < 4 * 60000;
      const node = function (iconName, title, sub, on) { return h('div', { class: 'cf-node' + (on ? ' on' : '') }, h('span', { class: 'cf-ico' }, ico(iconName, 22)), h('div', { class: 'cf-txt' }, h('b', null, title), h('div', { class: 'small muted' }, sub))); };
      const arrow = function (label, live) { return h('div', { class: 'cf-arrow' + (live ? ' live' : '') }, h('span', null, label)); };
      flow.appendChild(node('computer', appName() || 'Application', 'makes the requests', active));
      flow.appendChild(arrow('requests', active));
      flow.appendChild(node('storage-account', 'Azure Storage', acct + ': records each one', active));
      flow.appendChild(arrow(ok && !isNaN(nv(M.scope.IngestAvgMs)) ? 'logged ~' + PL.dur(nv(M.scope.IngestAvgMs)) + ' later' : 'logged 1-2 min later', active));
      flow.appendChild(node('log-analytics', 'Azure Monitor and Log Analytics', 'keep the records', ok));
      flow.appendChild(arrow('read every ' + (LIVE_POLL_MS / 1000) + ' s', L.busy));
      flow.appendChild(node('logo', 'This tool', 'reads only, sends nothing', true));
      PL.clear(toolLine);
      const tc = (M && M.toolCalls) || L.cur.toolCalls || {}, sent = nv(tc.storage) || 0;
      toolLine.appendChild(h('span', { class: 'tl-main ' + (sent ? 'warn' : 'ok') }, ico('shield', 18), sent ? 'This tool\'s own tests sent ' + PL.int(sent) + ' request(s) to Azure Storage since the capture started; they carry its ID and are left out.' : 'This tool has sent 0 requests to Azure Storage since the capture started.'));
      toolLine.appendChild(h('span', { class: 'small muted' }, 'It read Azure Monitor ' + PL.int(nv(tc.monitor) || 0) + ' and the request logs ' + PL.int(nv(tc.logs) || 0) + ' time(s)' + (ok ? '. Azure\'s own logs show ' + PL.int(nv(M.scope.Tool) || 0) + ' request(s) from this tool on ' + acct + ' in the window.' : '.')));
      fresh.textContent = ok ? 'Checked at ' + R.capClock(M.fetched) + ': the request logs are probably complete up to ' + R.capClock(M.doneTo) + '. Records reached the workspace ' + (isNaN(nv(M.scope.IngestAvgMs)) ? '1 to 2 minutes' : PL.dur(nv(M.scope.IngestAvgMs)) + ' on average (longest ' + PL.dur(nv(M.scope.IngestMaxMs)) + ')') + ' after their request.' : '';
    }

    function drawFeed() {
      const M = L.M;
      PL.clear(feedBody);
      PL.clear(callersBody);
      if (!M || !M.ok) { feedBody.appendChild(h('p', { class: 'small muted' }, 'The newest requests appear here once Azure has published them.')); callersBody.appendChild(h('p', { class: 'small muted' }, '-')); return; }
      if (!M.recent.length) feedBody.appendChild(h('p', { class: 'small muted' }, 'No requests from ' + app + ' logged yet.'));
      else {
        const tb = h('tbody');
        M.recent.slice(0, 25).forEach(function (r) {
          const kind = R.CAP_KIND[r.Kind] || { short: r.Kind, color: '#8593aa' };
          const size = r.Kind === 'Upload' ? nv(r.RequestBodySize) : nv(r.ResponseBodySize);
          const failed = r.Failed === true || nv(r.StatusCode) >= 400 || !(nv(r.StatusCode) > 0);
          tb.appendChild(h('tr', null,
            h('td', { class: 'mono' }, R.capClock(Date.parse(r.TimeGenerated))),
            h('td', null, h('span', { class: 'kind-tag' }, h('i', { class: 'rpt-dot', style: { background: kind.color } }), kind.short)),
            h('td', null, R.OPS[r.OperationName] || r.OperationName),
            h('td', { class: 'ell mono', title: blobPath(r.ObjectKey) }, blobShort(r.ObjectKey) || '-'),
            h('td', { class: 'num' }, size > 0 ? PL.bytes(size) : '-'),
            h('td', { class: 'num' }, PL.ms(nv(r.DurationMs))),
            h('td', null, failed ? h('span', { class: 'bad-t' }, '\u2717 ' + (r.StatusCode || 'no status') + (r.StatusText ? ' ' + r.StatusText : '')) : h('span', { class: 'ok-t' }, '\u2713 ' + r.StatusCode)),
            h('td', { class: 'ell', title: [r.Ip, r.UserAgent, r.AuthenticationType].filter(Boolean).join(' \u00b7 ') }, callerText(r))));
        });
        feedBody.appendChild(h('div', { class: 'tbl-wrap live-feed' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, ['Time', 'Kind', 'Operation', 'Blob', 'Size', 'Took', 'Result', 'Caller'].map(function (x, i) { return h('th', { class: i === 4 || i === 5 ? 'num' : null }, x); }))), tb)));
        feedBody.appendChild(h('p', { class: 'small muted' }, 'The ' + Math.min(25, M.recent.length) + ' newest of ' + PL.int(M.requests) + ' logged requests, newest first, at the time Azure Storage finished each one (' + PL.timeZone + ').'));
      }
      if (M.failed.length) {
        feedBody.appendChild(h('h3', { class: 'mt' }, 'Requests that did not succeed'));
        M.failed.forEach(function (r) {
          feedBody.appendChild(h('div', { class: 'cap-period' }, h('div', { style: { minWidth: '0' } }, h('b', null, (R.OPS[r.OperationName] || r.OperationName) + ': ' + (r.StatusCode || 'no status') + (r.StatusText ? ' ' + r.StatusText : '')),
            h('div', { class: 'small muted cap-who', title: blobPath(r.ObjectKey) }, blobShort(r.ObjectKey) + ' \u00b7 ' + callerText(r))), h('span', { class: 'small muted' }, R.capClock(Date.parse(r.TimeGenerated)))));
        });
        feedBody.appendChild(h('p', { class: 'small muted' }, 'Client statuses such as 404 (the application asked for a document that does not exist) are often expected; 401/403, 5xx and throttling (503) are not.'));
      }
      if (!M.callers.length) callersBody.appendChild(h('p', { class: 'small muted' }, 'No caller counted yet.'));
      M.callers.forEach(function (c) { callersBody.appendChild(h('div', { class: 'cap-period' }, h('div', { style: { minWidth: '0' } }, h('b', null, callerText(c)), h('div', { class: 'small muted cap-who', title: c.UserAgent || '' }, [c.AuthenticationType, c.UserAgent].filter(Boolean).join(' \u00b7 '))), h('span', { class: 'small' }, PL.int(nv(c.Requests)) + ' requests'))); });
      if (M.leftOut.length) {
        callersBody.appendChild(h('h3', { class: 'mt' }, 'Not counted'));
        M.leftOut.forEach(function (c) {
          const why = { Tool: 'this tool\'s own test', Azure: 'Azure itself, not the application', Other: 'does not match the filter' }[c.Reason] || c.Reason;
          callersBody.appendChild(h('div', { class: 'cap-period' }, h('div', { style: { minWidth: '0' } }, h('b', null, callerText(c)), h('div', { class: 'small muted cap-who' }, why + (c.Ops ? ' \u00b7 ' + c.Ops : ''))), h('span', { class: 'small muted' }, PL.int(nv(c.Requests)) + ' \u00b7 ' + R.capClock(Date.parse(c.Last)))));
        });
      }
    }

    function drawTool() {
      PL.clear(toolBody);
      const M = L.M, tc = (M && M.toolCalls) || L.cur.toolCalls || {};
      toolBody.appendChild(h('div', { class: 'tool-counts' }, Object.keys(TOOL_SVC).map(function (k) { return h('span', { class: 'ev-chip' + (k === 'storage' ? (nv(tc[k]) ? ' warn' : ' ok') : '') }, ico(TOOL_SVC[k][1], 14), TOOL_SVC[k][0] + ' ' + PL.int(nv(tc[k]) || 0)); })));
      const log = ((M && M.toolLog) || []).slice().reverse().slice(0, 12);
      if (!log.length) toolBody.appendChild(h('p', { class: 'small muted' }, 'The calls are listed after the first check.'));
      log.forEach(function (e) {
        const good = e.service === 'clock' ? e.status === 1 : e.status >= 200 && e.status < 300;
        toolBody.appendChild(h('div', { class: 'tool-row' }, h('span', { class: 'mono small muted' }, R.capClock(Date.parse(e.utc))), ico((TOOL_SVC[e.service] || TOOL_SVC.arm)[1], 16),
          h('div', { class: 'tool-what' }, h('b', null, e.what), h('div', { class: 'small muted', title: e.method + ' ' + e.host + e.path }, e.method + ' ' + e.host)),
          h('span', { class: 'small ' + (good ? 'ok-t' : 'bad-t') }, e.service === 'clock' ? (good ? 'ok' : 'no reply') : (e.status || 'failed')), h('span', { class: 'small muted' }, PL.ms(nv(e.ms)))));
      });
    }

    function drawMonitor() {
      PL.clear(monBody);
      const M = L.M, met = (M && M.metrics) || {};
      if (!M) { monBody.appendChild(h('p', { class: 'small muted' }, 'The metrics appear after the first check.')); return; }
      if (met.skipped || met.error) { monBody.appendChild(h('p', { class: 'small muted' }, met.error ? 'Azure Monitor could not be read: ' + met.error : met.skipped === 'signin' ? 'Sign in to Azure to see the metrics here.' : 'Fill the subscription and resource group on the Azure monitoring set-up page to see the metrics here.')); return; }
      const by = {};
      (met.apis || []).forEach(function (a) { const kd = apiKind(a.api), x = by[kd] = by[kd] || { tx: 0, bytes: 0, apis: [] }; x.tx += nv(a.Transactions) || 0; x.bytes += (nv(a.Ingress) || 0) + (nv(a.Egress) || 0); if (nv(a.Transactions)) x.apis.push(a.api + ' ' + PL.int(nv(a.Transactions))); });
      const kinds = ['Upload', 'Download', 'Lookup', 'Delete', 'Change'].filter(function (kd) { return by[kd]; });
      monBody.appendChild(h('p', { class: 'small' }, h('b', null, PL.int(PL.sum(kinds, function (kd) { return by[kd].tx; })) + ' transactions'), ' since the capture started (whole minutes).'));
      kinds.forEach(function (kd) { monBody.appendChild(h('div', { class: 'cap-period', title: by[kd].apis.join(', ') }, h('span', null, h('i', { class: 'rpt-dot', style: { background: R.CAP_KIND[kd].color } }), R.CAP_KIND[kd].short), h('span', { class: 'small' }, PL.int(by[kd].tx) + (by[kd].bytes ? ' \u00b7 ' + PL.bytes(by[kd].bytes) : '')))); });
      const c1 = h('div', { class: 'rpt-chart' }), pts = met.points || [];
      monBody.appendChild(h('div', { class: 'rpt' }, c1));
      requestAnimationFrame(function () {
        if (!c1.isConnected) return;
        PLC.line(c1, { series: [{ name: 'Transactions per minute', color: '#5b4bb7', points: pts.map(function (p) { return [Date.parse(p.t) + 30000, p.Transactions || 0]; }), area: true, dots: true }],
          markers: [{ x: L.t0, label: 'start' }], x: { type: 'time' }, height: 150, y: { integer: true, format: function (v) { return PL.int(v); } } });
      });
    }

    async function poll() {
      if (L.busy) return;
      if (!signedIn()) { L.nextAt = Date.now() + LIVE_POLL_MS; drawNow(); return; }
      L.busy = true;
      drawNow();
      try {
        const r = await api('POST', '/api/capture/live', { workspaceId: ws, resourceId: resourceId(acct) });
        const res = await waitJob(r.jobId);
        if (!tiles.isConnected) return;
        L.M = liveModel(res);
        L.err = '';
      } catch (e) {
        if (e.status === 409) { if (tiles.isConnected) route(); return; }
        L.err = e.message;
      } finally {
        L.busy = false;
        L.nextAt = Date.now() + LIVE_POLL_MS;
      }
      if (!tiles.isConnected) return;
      drawNow(); drawFeed(); drawTool(); drawMonitor();
      lanes.forEach(function (ln) { ln.update(); });
    }

    const tick = function () {
      if (!tiles.isConnected) return;
      if (!L.busy && Date.now() >= L.nextAt) poll();
      elapsed.textContent = PL.dur(Date.now() - L.base);
      lanes.forEach(function (ln) { ln.update(); });
      drawAxis();
      countdown.textContent = L.busy ? 'Checking Azure\u2026' : 'Next check in ' + Math.max(0, Math.ceil((L.nextAt - Date.now()) / 1000)) + ' s';
    };
    drawMarkers(); drawNow(); drawFeed(); drawTool(); drawMonitor();
    tick();
    S.timers.push(setInterval(tick, 1000));
    if (opPanel) opPanel.start();
    followMarkers(L, tiles, function () { drawMarkers(); lanes.forEach(function (ln) { ln.update(); }); if (opPanel) opPanel.draw(); });
    const onKey = function (e) {
      if (S.page !== 'capture') { document.removeEventListener('keydown', onKey); return; }
      if (e.ctrlKey || e.altKey || e.metaKey || (e.key || '').toLowerCase() !== 'm') return;
      const tg = e.target;
      if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT')) return;
      e.preventDefault();
      addMarker('Marker', '').catch(function (err) { toast(err.message, 'bad'); });
    };
    document.addEventListener('keydown', onKey);
  }

  // Markers another program adds while a live page is open (the activity simulator, a script): followed every 3 s from
  // the capture status, which reads nothing on the storage.
  function followMarkers(L, el, changed) {
    let busy = false;
    S.timers.push(setInterval(async function () {
      if (busy || !el.isConnected) return;
      busy = true;
      try {
        const s = await api('GET', '/api/capture/status');
        if (s.active && s.runId === L.cur.runId && (s.markers || []).length !== (L.cur.markers || []).length && el.isConnected) { L.cur = s; changed(); }
      } catch (e) { /* the next check tries again */ }
      finally { busy = false; }
    }, 3000));
  }

  // The on-premises side of a live capture: what Windows measures on the storage, second by second, and the latest file
  // events of the folder. Polls the engine every 2 s (it reads Windows counters only, nothing on the storage).
  function onpremLivePanel(st, markersOf) {
    const M = R.op.liveModel(), t0 = Date.parse(st.startUtc);
    const tiles = h('div', { class: 'live-tiles' }), thr = h('div', { class: 'rpt-chart' }), lat = h('div', { class: 'rpt-chart' }), evBody = h('div'), noteEl = h('p', { class: 'small muted' });
    const el = h('div', { class: 'card op-live', id: 'op-live' },
      h('h2', { class: 'h-ico' }, ico('file-share', 22), 'On-premises storage, live'),
      h('p', { class: 'sub' }, (st.onpremKindText || 'On-premises storage') + ' \u00b7 ' + (st.onpremPath || '') + '. The Windows performance counters of the storage every second, as Performance Monitor shows them' + (st.watchFiles ? ', and the files the application creates, changes, renames and deletes.' : '.')),
      tiles, h('div', { class: 'grid g2 mt' }, h('div', { class: 'rpt' }, thr), h('div', { class: 'rpt' }, lat)),
      st.watchFiles ? h('h3', { class: 'mt' }, 'Latest file events') : null, evBody, noteEl);
    let busy = false;
    const draw = function () {
      PL.clear(tiles);
      R.op.liveTiles(M).forEach(function (x) { tiles.appendChild(h('div', { class: 'live-tile' + (x[3] ? ' ' + x[3] : '') }, h('span', { class: 'lbl' }, x[0]), h('b', null, x[1]), h('span', { class: 'small muted' }, x[2]))); });
      if (!M.doc.rows.length) tiles.appendChild(h('p', { class: 'small muted' }, 'Waiting for the first counters\u2026'));
      const mk = (markersOf() || []).map(function (m) { return { x: Date.parse(m.utc), label: m.label, color: '#5c6b85' }; });
      R.op.liveCharts(thr, lat, M, { offset: t0, markers: mk, x: { type: 'time', min: t0, max: Math.max(t0 + 60000, t0 + M.lastT()) } });
      PL.clear(evBody);
      if (st.watchFiles) {
        const ev = M.events.slice(-12).reverse();
        if (!ev.length) evBody.appendChild(h('p', { class: 'small muted' }, M.files && M.files.status === 'unavailable' ? (M.files.error || 'Windows cannot watch this folder.') : 'No file created, changed, renamed or deleted yet.'));
        ev.forEach(function (e) { const k = R.op.FILE_KIND[e.k] || { label: e.k, color: '#8593aa' }; evBody.appendChild(h('div', { class: 'evt' }, h('span', { class: 'when' }, R.capClock(t0 + e.t)), h('span', null, h('i', { class: 'rpt-dot', style: { background: k.color } }), k.label + (e.tmp ? ' (temporary)' : '')), h('span', { class: 'mono small' }, e.p + (e.o ? ' \u2190 ' + e.o : '')))); });
      }
      noteEl.textContent = (M.notes || []).concat(M.error ? [M.error] : []).join(' ');
    };
    const poll = async function () {
      if (busy || !el.isConnected) return;
      busy = true;
      try { M.add(await api('GET', '/api/capture/onprem?' + M.query())); M.error = M.error || null; }
      catch (e) { M.error = e.message; }
      finally { busy = false; }
      if (el.isConnected) draw();
    };
    return { el: el, M: M, draw: draw, start: function () { draw(); poll(); S.timers.push(setInterval(poll, 2000)); } };
  }

  // A live capture of on-premises storage only: the lanes of the sub-tests, the counters and the file events.
  function renderCaptureLiveOnprem(st) {
    PL.clear(view);
    view.appendChild(appTabs('capture'));
    const app = appName() || 'the application';
    const subs = R.capSubTests({ subTests: st.subTests, testCase: st.testCase });
    const L = { cur: st, t0: Date.parse(st.startUtc), base: Date.now() - st.elapsedMs };
    const nowAz = function () { return L.t0 + (Date.now() - L.base); };
    const stop = btn('Stop and save', { cls: 'success', icon: 'check', onclick: async function () {
      const r = await api('POST', '/api/capture/stop');
      S.capForm = null;
      toast('Capture saved: the report is ready', 'ok', 6000);
      location.hash = '#/results/' + encodeURIComponent(r.runId);
    } });
    view.appendChild(pageHead('Capturing \u00b7 ' + st.runId, st.name, app.charAt(0).toUpperCase() + app.slice(1) + ' does the work on ' + (st.onpremPath || 'the folder') + ' (' + (st.onpremKindText || 'on-premises storage') + '); Windows measures the storage and reports the file events, and this page shows them as they happen. The tool only reads counters and change notifications: it opens, reads and changes no file.', [stop,
      btn('Discard', { cls: 'ghost', onclick: async function () { if (await confirmBox('Discard this capture?', 'The recording, the window and its markers are not saved.', 'Discard', 'danger')) { await api('POST', '/api/capture/discard'); route(); } } })], 'monitor'));
    const page = h('div', { class: 'stack' });
    view.appendChild(page);
    const elapsed = h('div', { class: 'rec-timer' }, PL.dur(st.elapsedMs));
    page.appendChild(h('div', { class: 'card live-now' },
      h('div', { class: 'card-h' }, h('div', null, h('span', { class: 'lbl small muted' }, 'Elapsed'), elapsed, h('div', { class: 'small muted' }, 'Started ' + PL.local(st.startUtc) + ' \u00b7 ' + PL.utc(st.startUtc)))),
      h('details', { class: 'live-details' }, h('summary', null, 'Capture details'),
        R.kv([['Storage', st.onpremKindText || 'on-premises storage'], ['Folder', st.onpremPath], ['File events', st.watchFiles ? 'recorded' : 'off'], ['Sub-tests', subs.map(function (k) { return R.TC_CAP[k].title; }).join(', ')], ['Clock', st.clock]]))));
    const panel = onpremLivePanel(st, function () { return L.cur.markers; });
    const lanesBox = h('div', { class: 'lanes' });
    page.appendChild(h('div', { class: 'card' }, h('h2', null, 'Sub-tests: progress and live activity'),
      h('p', { class: 'sub' }, 'Press Start when the testers begin a sub-test in ' + app + ' and Finish when it is done: the lane fills while it runs, and Start and Finish become markers in the report, which gives each sub-test the figures of its own period. The bars are what Windows counted for that kind of work: new files and writes for an upload, reads for a download, renames, deletes, or all I/O.'),
      lanesBox));
    const lanes = subs.map(opLane);
    lanes.forEach(function (ln) { lanesBox.appendChild(ln.row); });
    const axis = h('div', { class: 'lane-axis' });
    lanesBox.appendChild(h('div', { class: 'lane lane-axis-row' }, h('div'), axis, h('div')));
    page.appendChild(panel.el);
    const markersBody = h('div');
    const note = inp('', function () { }, { placeholder: 'Marker text (optional)' });
    const mark = function (label) { return btn(label, { cls: 'sm', onclick: function () { return addMarker(label, note.value).then(function () { note.value = ''; }); } }); };
    page.appendChild(h('div', { class: 'card' }, h('h3', null, 'Markers'), h('p', { class: 'small muted' }, 'The Start and Finish buttons of the sub-tests add markers; add your own here (or press M when the cursor is not in a text box). They appear as lines on the charts.'),
      h('div', { class: 'actions' }, mark('Test started'), mark('Test finished')),
      h('div', { class: 'actions mt' }, h('div', { style: { flex: '1', minWidth: '160px' } }, note), btn('Add marker', { cls: 'sm primary', onclick: function () { return addMarker('Marker', note.value).then(function () { note.value = ''; }); } })),
      h('div', { class: 'mt' }, markersBody)));

    async function addMarker(label, text) {
      L.cur = await api('POST', '/api/capture/marker', { label: label, text: text || '' });
      drawMarkers();
      lanes.forEach(function (ln) { ln.update(); });
      panel.draw();
    }
    function drawMarkers() {
      PL.clear(markersBody);
      const list = (L.cur.markers || []).slice().reverse();
      if (!list.length) markersBody.appendChild(h('p', { class: 'small muted' }, 'No markers yet.'));
      list.slice(0, 12).forEach(function (m) { markersBody.appendChild(h('div', { class: 'evt' }, h('span', { class: 'when' }, R.capClock(Date.parse(m.utc))), h('span', null, '+' + PL.dur(Date.parse(m.utc) - L.t0)), h('span', null, h('b', null, m.label), m.text ? ' - ' + m.text : ''))); });
      if (list.length > 12) markersBody.appendChild(h('p', { class: 'small muted' }, 'and ' + PL.int(list.length - 12) + ' earlier marker(s), all in the report.'));
    }
    function opLane(k) {
      const t = R.TC_CAP[k];
      const chip = h('span', { class: 'lane-chip' }), timer = h('span', { class: 'lane-time small muted' });
      const track = h('div', { class: 'lane-track' }), value = h('div', { class: 'lane-val' }), parts = h('div', { class: 'lane-parts small muted' });
      const act = btn('Start', { cls: 'sm', title: 'Add a "' + t.title + ' started" or "finished" marker', onclick: function () {
        const ivs = R.capIntervals(L.cur.markers, k), last = ivs[ivs.length - 1];
        return addMarker(t.title + (last && last.e === null ? ' finished' : ' started'));
      } });
      const row = h('div', { class: 'lane', 'data-sub': k },
        h('div', { class: 'lane-name' }, h('span', { class: 'lane-ico' }, ico(t.icon, 20)), h('div', { class: 'lane-title' }, h('b', null, t.title), h('div', { class: 'lane-st' }, chip, timer))),
        h('div', { class: 'lane-main' }, track),
        h('div', { class: 'lane-side' }, value, parts, h('div', { class: 'lane-act' }, act)));
      function update() {
        const M = panel.M, t0 = L.t0, t1 = Math.max(nowAz(), t0 + 1000), span = t1 - t0;
        const ivs = R.capIntervals(L.cur.markers, k), last = ivs[ivs.length - 1];
        const state = last && last.e === null ? 'run' : last ? 'done' : 'idle';
        chip.className = 'lane-chip ' + state;
        chip.textContent = { run: 'In progress', done: 'Finished', idle: 'Not started' }[state];
        const took = PL.sum(ivs, function (iv) { return (iv.e === null ? t1 : iv.e) - (iv.s === null ? t0 : iv.s); });
        timer.textContent = state === 'run' ? 'for ' + PL.dur(t1 - (last.s === null ? t0 : last.s)) : state === 'done' ? 'took ' + PL.dur(took) : '';
        act.textContent = state === 'run' ? 'Finish' : ivs.length ? 'Start again' : 'Start';
        act.className = 'btn sm' + (state === 'run' ? ' primary' : '');
        row.classList.toggle('running', state === 'run');
        PL.clear(track);
        const pos = function (x) { return Math.max(0, Math.min(100, 100 * (x - t0) / span)); };
        ivs.forEach(function (iv) { const a = pos(iv.s === null ? t0 : iv.s), b = pos(iv.e === null ? t1 : iv.e); track.appendChild(h('div', { class: 'lane-band' + (iv.e === null ? ' run' : ''), style: { left: a + '%', width: Math.max(0.6, b - a) + '%' } })); });
        const ser = M.doc.rows.length ? R.op.laneSeries(M.doc, k) : [], max = ser.reduce(function (m, p) { return Math.max(m, p[1] || 0); }, 0);
        const res = M.doc.resolutionMs || 1000, bw = 100 * res / span, color = liveColor(k);
        ser.forEach(function (p) {
          if (!(p[1] > 0) || !(max > 0)) return;
          const a = pos(t0 + p[0] - res);
          track.appendChild(h('div', { class: 'lane-bar', style: { left: a + '%', width: Math.max(0.4, Math.min(bw, 100 - a)) + '%', height: (14 + 86 * p[1] / max) + '%', background: color } }));
        });
        if (!ivs.length) { value.textContent = '-'; value.className = 'lane-val none'; parts.textContent = 'Press Start when the testers begin this sub-test.'; return; }
        const f = R.op.subFigure(k, R.op.summary(M.doc, ivs.map(function (iv) { return [iv.s === null ? 0 : iv.s - t0, iv.e === null ? t1 - t0 : iv.e - t0]; }), null, true));
        value.textContent = f.value;
        value.className = 'lane-val' + (f.seen ? '' : ' none');
        parts.textContent = f.sub;
      }
      return { row: row, update: update };
    }
    function drawAxis() {
      PL.clear(axis);
      const t0 = L.t0, t1 = Math.max(nowAz(), t0 + 1000);
      [0, 0.25, 0.5, 0.75, 1].forEach(function (f) { axis.appendChild(h('span', { class: f === 0 ? 'first' : f === 1 ? 'last' : '', style: { left: (100 * f) + '%' } }, f === 1 ? 'now' : R.capClock(t0 + f * (t1 - t0)))); });
    }
    const tick = function () {
      if (!elapsed.isConnected) return;
      elapsed.textContent = PL.dur(Date.now() - L.base);
      lanes.forEach(function (ln) { ln.update(); });
      drawAxis();
    };
    drawMarkers();
    panel.start();
    tick();
    S.timers.push(setInterval(tick, 1000));
    followMarkers(L, elapsed, function () { drawMarkers(); lanes.forEach(function (ln) { ln.update(); }); panel.draw(); });
    const onKey = function (e) {
      if (S.page !== 'capture') { document.removeEventListener('keydown', onKey); return; }
      if (e.ctrlKey || e.altKey || e.metaKey || (e.key || '').toLowerCase() !== 'm') return;
      const tg = e.target;
      if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT')) return;
      e.preventDefault();
      addMarker('Marker', '').catch(function (err) { toast(err.message, 'bad'); });
    };
    document.addEventListener('keydown', onKey);
  }

  // =================================================================== Application recorder
  PAGES.recorder = async function () {
    const live = routeLive();
    const st = await api('GET', '/api/recorder/status?blobs=0');
    if (!live()) return;
    if (st.active) { renderRecorderActive(st); return; }
    const f = S.recForm = S.recForm || { name: '', testCase: 'UPLOAD', users: 1, operator: S.settings.operator || '', clientLocation: S.settings.clientLocation || '', notes: '', watch: !!S.targets.azure, prefix: '', intervalSec: 2 };
    const app = 'the application';
    view.appendChild(appTabs('recorder'));
    view.appendChild(pageHead('Step 5', appTestsTitle() + ': recorder', 'For tests that testers run through the application itself. They press a button at each moment (user action, acknowledgement, download complete, error, retry) and the tool watches the Azure container to see when an asynchronous job really writes each blob.', null, 'recorder'));
    const grid = h('div', { class: 'grid g-side' });
    view.appendChild(grid);
    grid.appendChild(h('div', { class: 'card' }, h('h2', null, 'New session'),
      h('div', { class: 'form cols2' },
        field('Session name', inp(f.name, function (v) { f.name = v; }, { placeholder: 'e.g. Bulk upload through the application - 50 documents' }), null, 'span2'),
        field('Test case', sel(R.CAP_ORDER.map(function (k) { return [k, R.TC_CAP[k].title]; }), f.testCase, function (v) { f.testCase = v; })),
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
        const st2 = await api('POST', '/api/recorder/start', { name: f.name || (R.tcInfo({ kind: 'recorder', testCase: f.testCase }).title + ' through ' + (appName() || 'the application')), application: appName(), testCase: f.testCase, users: f.users, operator: f.operator, clientLocation: f.clientLocation, notes: f.notes, customer: S.settings.customer || '', watch: f.watch, prefix: f.prefix, intervalSec: f.intervalSec, azureResourceId: resourceId(S.targets.azure && S.targets.azure.accountName), workspaceId: S.settings.workspaceCustomerId || '' });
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
    view.appendChild(pageHead('Recording', RC.status.name, 'Session ' + first.runId + ' \u00b7 ' + R.tcInfo({ kind: 'recorder', testCase: first.testCase }).title + ' \u00b7 started ' + PL.local(first.startUtc), [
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
  const RES_KEY = 'perflab.results';
  function resFilter() {
    if (!S.resF) { try { S.resF = JSON.parse(sessionStorage.getItem(RES_KEY) || 'null'); } catch (e) { S.resF = null; } }
    S.resF = Object.assign({ q: '', kind: '', type: '', target: '', tag: '', verdict: '', ev: '', from: '', to: '', sort: 'new' }, S.resF || {});
    return S.resF;
  }
  function runKindOf(x) { return x.kind === 'capture' ? 'capture' : x.kind === 'recorder' ? 'recorder' : 'tool'; }
  function runTargetText(x) {
    if (!x.target) return '-';
    const op = x.onprem && x.onprem.path ? x.onprem : null;
    if (x.target.kind === 'fs') return 'On-prem: ' + (x.target.fsKindText ? x.target.fsKindText + ' ' : '') + (x.target.fsPath || '') + (x.kind === 'capture' ? ' (observed)' : '');
    return (x.kind === 'capture' ? (x.target.accountName || '') + (x.target.container ? '/' + x.target.container : '') + ' (observed)' : (x.target.accountName || '') + '/' + (x.target.container || '')) + (op ? ' + on-prem ' + op.path : '');
  }
  function runMeasured(x) {
    const act = x.activity;
    const opf = x.onprem && x.onprem.files ? x.onprem.files : null;
    const opText = opf ? PL.int((opf.created || 0) + (opf.changed || 0) + (opf.renamed || 0) + (opf.deleted || 0)) + ' file events on-premises' : x.onprem ? 'on-premises counters recorded' : '';
    if (x.kind === 'capture' && x.storage === 'onprem') return opText || 'on-premises counters recorded';
    if (x.kind === 'capture') return (act ? (act.tableMissing ? 'no request logs in the workspace' : PL.int(act.requests || 0) + ' requests' + (act.uploadMiBps ? ' \u00b7 up ' + PL.mibps(act.uploadMiBps) : '') + (act.downloadMiBps ? ' \u00b7 down ' + PL.mibps(act.downloadMiBps) : '') + (act.settled === false ? (Date.now() - Date.parse(x.windowEndUtc || x.endUtc) > 20 * 60000 ? ' (analysed early: open it to read the logs again)' : ' (logs still arriving)') : '')) : 'waiting for the Azure request logs') + (opText ? ' \u00b7 ' + opText : '');
    if (x.kind === 'recorder') return (x.events || 0) + ' events, ' + (x.blobEvents || 0) + ' blobs';
    if (x.testCase === 'LAT' && (x.operations || []).length) return x.operations.map(function (o) { return (R.OPS[o.op] || o.op) + ' p50 ' + PL.ms(o.p50); }).join(' \u00b7 ');
    return (x.directions || []).map(function (d) { return d.direction + ' ' + PL.mibps(d.mibps); }).join(' \u00b7 ') || (x.opsPerSec ? PL.num(x.opsPerSec, 0) + ' ops/s' : '-');
  }
  // The figures the results list, the CSV export and the trend chart share (NaN = not measured).
  function runFigures(x) {
    const capt = x.kind === 'capture', a = x.activity || {};
    const dir = function (k) { const d = (x.directions || []).find(function (y) { return y.direction === k; }); return d ? nv(d.mibps) : NaN; };
    const lat = x.testCase === 'LAT' ? (x.operations || [])[0] : null;
    return {
      down: capt ? nv(a.downloadMiBps) : isFinite(dir('download')) ? dir('download') : dir('read'), up: capt ? nv(a.uploadMiBps) : dir('upload'),
      ops: capt ? nv(a.opsPerSec) : nv(x.opsPerSec), p50: lat ? nv(lat.p50) : NaN,
      requests: capt ? nv(a.requests) : nv(x.requests), errors: capt ? nv(a.failed) : nv(x.requestErrors)
    };
  }
  function runHasEvidence(r) { return !!(r.hasMetrics || r.hasLogs || r.hasActivity || r.hasClassicLogs); }
  function localDay(iso) { const t = Date.parse(iso); return isNaN(t) ? '' : new Date(t + PL.tzOffsetMs(t)).toISOString().substring(0, 10); }
  function runMatches(r, f) {
    const x = r.summary, nt = r.notes || {};
    if (f.kind && runKindOf(x) !== f.kind) return false;
    if (f.type && R.tcInfo(x).title !== f.type) return false;
    if (f.target && runTargetText(x) !== f.target) return false;
    if (f.tag && !(nt.tags || []).some(function (t) { return t.toLowerCase() === f.tag.toLowerCase(); })) return false;
    if (f.verdict && (f.verdict === '-' ? !!nt.verdict : nt.verdict !== f.verdict)) return false;
    if (f.ev === 'with' && !runHasEvidence(r)) return false;
    if (f.ev === 'without' && runHasEvidence(r)) return false;
    const day = localDay(x.startUtc);
    if (f.from && day < f.from) return false;
    if (f.to && day > f.to) return false;
    if (f.q) {
      const hay = [x.name, x.runId, runTargetText(x), R.tcInfo(x).title, (nt.tags || []).join(' '), nt.verdict, x.application].join(' ').toLowerCase();
      if (f.q.toLowerCase().split(/\s+/).filter(Boolean).some(function (w) { return hay.indexOf(w) < 0; })) return false;
    }
    return true;
  }
  function csvCell(v) { return PL.csvCell(v); }
  function runsCsv(list) {
    const r3 = function (v) { return isFinite(v) ? Math.round(v * 1000) / 1000 : NaN; };
    const cols = [
      ['run_id', function (r) { return r.summary.runId; }], ['name', function (r) { return r.summary.name; }], ['kind', function (r) { return runKindOf(r.summary); }],
      ['type', function (r) { return R.tcInfo(r.summary).title; }], ['started_utc', function (r) { return r.summary.startUtc; }], ['ended_utc', function (r) { return r.summary.endUtc; }],
      ['duration_s', function (r) { return r3((Date.parse(r.summary.endUtc) - Date.parse(r.summary.startUtc)) / 1000); }], ['target', function (r) { return runTargetText(r.summary); }],
      ['status', function (r) { return r.summary.status; }], ['download_mibps', function (r) { return r3(runFigures(r.summary).down); }], ['upload_mibps', function (r) { return r3(runFigures(r.summary).up); }],
      ['requests_per_sec', function (r) { return r3(runFigures(r.summary).ops); }], ['latency_p50_ms', function (r) { return r3(runFigures(r.summary).p50); }],
      ['requests', function (r) { return runFigures(r.summary).requests; }], ['failed_requests', function (r) { return runFigures(r.summary).errors; }],
      ['files', function (r) { return r.summary.files; }], ['files_failed', function (r) { return r.summary.filesFailed; }], ['measured', function (r) { return runMeasured(r.summary); }],
      ['azure_metrics', function (r) { return r.hasMetrics ? 'yes' : 'no'; }], ['request_logs', function (r) { return r.hasLogs || r.hasActivity ? 'yes' : 'no'; }],
      ['verdict', function (r) { return (r.notes || {}).verdict || ''; }], ['tags', function (r) { return ((r.notes || {}).tags || []).join('; '); }]
    ];
    return [cols.map(function (c) { return c[0]; }).join(',')].concat(list.map(function (r) { return cols.map(function (c) { return csvCell(c[1](r)); }).join(','); })).join('\r\n') + '\r\n';
  }
  function shortStamp(v) {
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: PL.timeZone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(v)); }
    catch (e) { return new Date(v).toISOString().substring(5, 16).replace('T', ' '); }
  }
  // How a measure developed over the selected runs, for example the same test repeated at different times of day.
  function trendDialog(list) {
    const MEASURES = [['down', 'Download MiB/s', PL.mibps], ['up', 'Upload MiB/s', PL.mibps], ['ops', 'Requests per second', function (v) { return PL.num(v, v >= 10 ? 0 : 1); }],
      ['p50', 'Typical request time (latency tests)', PL.ms], ['requests', 'Requests', PL.int]];
    const avail = MEASURES.filter(function (m) { return list.some(function (r) { return isFinite(runFigures(r.summary)[m[0]]); }); });
    modal(function (box, close) {
      box.appendChild(h('h2', null, 'Trend of ' + list.length + ' runs'));
      box.appendChild(h('p', { class: 'muted small' }, 'Each point is one run, at its start time (' + PL.timeZone + '). Repeat the same test at different times of day to see whether the results hold.'));
      if (!avail.length) { box.appendChild(h('div', { class: 'empty' }, 'These runs have no figures to chart yet.')); box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Close'))); return; }
      let key = avail[0][0];
      const chart = h('div', { class: 'trend-chart' }), tbl = h('div', { class: 'tbl-wrap' });
      const draw = function () {
        const m = MEASURES.find(function (x) { return x[0] === key; });
        const pts = list.map(function (r) { return { r: r, t: Date.parse(r.summary.startUtc), v: runFigures(r.summary)[key] }; }).filter(function (p) { return isFinite(p.v) && !isNaN(p.t); }).sort(function (a, b) { return a.t - b.t; });
        PLC.line(chart, { series: [{ name: m[1], color: '#0f6cbd', points: pts.map(function (p) { return [p.t, p.v]; }), dots: true }], x: { type: 'time', format: shortStamp }, y: { format: m[2] }, height: 250, empty: 'No run has this measure.' });
        PL.clear(tbl);
        tbl.appendChild(h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, 'Started'), h('th', null, 'Run'), h('th', { class: 'num' }, m[1]))),
          h('tbody', null, pts.map(function (p) { return h('tr', null, h('td', { class: 'nowrap small' }, PL.local(p.r.summary.startUtc)), h('td', null, p.r.summary.name), h('td', { class: 'num' }, m[2](p.v))); }))));
      };
      box.appendChild(field('Measure', sel(avail.map(function (m) { return [m[0], m[1]]; }), key, function (v) { key = v; draw(); })));
      box.appendChild(chart);
      box.appendChild(tbl);
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Close')));
      setTimeout(draw, 0);
    });
  }
  function bulkTagDialog(ids, inUse) {
    modal(function (box, close) {
      const v = { add: '', remove: '' };
      box.appendChild(h('h2', null, 'Tag ' + ids.length + ' run' + (ids.length === 1 ? '' : 's')));
      box.appendChild(h('p', { class: 'muted small' }, 'Tags group runs, for example by PoC test case, site or campaign. Separate several tags with commas; a tag holds letters, digits, spaces and . _ : - (at most 32 characters, 10 per run).'));
      box.appendChild(h('div', { class: 'form' },
        field('Add tags', inp('', function (x) { v.add = x; }, { placeholder: 'for example TC1, Doha site' })),
        field('Remove tags', inp('', function (x) { v.remove = x; }, { placeholder: inUse.slice(0, 4).join(', ') }), inUse.length ? 'In use: ' + inUse.join(', ') : null)));
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        btn('Apply', { cls: 'primary', onclick: async function () { const r = await api('POST', '/api/tags', { ids: ids, add: v.add, remove: v.remove }); close(); toast('Tags updated on ' + PL.int(r.updated) + ' run(s)', 'ok'); route(); } })));
    });
  }

  PAGES.results = async function (arg) {
    if (arg && arg.indexOf('compare:') === 0) return renderCompare(arg.substring(8).split(','));
    if (arg) return renderRunDetail(arg);
    const live = routeLive();
    const runs = await loadRuns();
    if (!live()) return;
    const chosen = S.compareSel = S.compareSel || new Set();
    const f = resFilter();
    view.appendChild(pageHead('Step 6', 'Results and reports', 'Every saved run, with its Azure evidence status. Open a run for the full report, attach Azure Monitor metrics and logs, export a self-contained HTML report or an AI analysis pack (for GitHub Copilot or Microsoft 365 Copilot), or compare runs (for example Azure vs. on-premises storage). Filter and tag runs, export the list, or chart a measure over time.', [
      btn('Refresh', { icon: 'refresh', onclick: function () { route(); } })
    ], 'report'));
    if (!runs.length) { view.appendChild(h('div', { class: 'card empty' }, 'No runs yet. Transfer files, run a test (step 4), or capture or record an application test (step 5).')); return; }
    const ids = new Set(runs.map(function (r) { return r.summary.runId; }));
    Array.from(chosen).forEach(function (id) { if (!ids.has(id)) chosen.delete(id); });
    const uniq = function (fn) { return Array.from(new Set(runs.map(fn).filter(Boolean))).sort(function (a, b) { return a.localeCompare(b); }); };
    const allTags = Array.from(new Set([].concat.apply([], runs.map(function (r) { return (r.notes || {}).tags || []; })))).sort(function (a, b) { return a.localeCompare(b); });
    const save = function () { try { sessionStorage.setItem(RES_KEY, JSON.stringify(f)); } catch (e) { } };
    const opt = function (first, list) { return [['', first]].concat(list.map(function (x) { return [x, x]; })); };
    const control = function (label, el) { return h('div', { class: 'field' }, h('label', null, label), el); };
    const set = function (k) { return function (v) { f[k] = v; save(); draw(); }; };
    const search = inp(f.q, set('q'), { type: 'search', placeholder: 'Name, run ID, target, tag, verdict' });
    const filters = h('div', { class: 'res-filters' },
      control('Search', search),
      control('Kind', sel([['', 'All kinds'], ['tool', 'Tool-driven tests'], ['capture', 'App-driven captures'], ['recorder', 'Recorder sessions']], f.kind, set('kind'))),
      control('Type', sel(opt('All types', uniq(function (r) { return R.tcInfo(r.summary).title; })), f.type, set('type'))),
      control('Target', sel(opt('All targets', uniq(function (r) { return runTargetText(r.summary); })), f.target, set('target'))),
      control('Tag', sel(opt('All tags', allTags), f.tag, set('tag'))),
      control('Verdict', sel([['', 'Any verdict'], ['-', 'No verdict']].concat(uniq(function (r) { return (r.notes || {}).verdict; }).map(function (x) { return [x, x]; })), f.verdict, set('verdict'))),
      control('Azure evidence', sel([['', 'Any'], ['with', 'Attached'], ['without', 'Not attached']], f.ev, set('ev'))),
      control('From', inp(f.from, set('from'), { type: 'date' })),
      control('To', inp(f.to, set('to'), { type: 'date' })),
      control('Order', sel([['new', 'Newest first'], ['old', 'Oldest first'], ['name', 'Name']], f.sort, set('sort'))),
      h('div', { class: 'field' }, h('label', null, '\u00a0'), btn('Clear', { cls: 'ghost', onclick: function () { Object.keys(f).forEach(function (k) { f[k] = k === 'sort' ? 'new' : ''; }); save(); route(); } })));
    const count = h('span', { class: 'small muted' });
    const bulk = h('div', { class: 'res-bulk' });
    const tb = h('tbody');
    const all = h('input', { type: 'checkbox', title: 'Select every run shown' });
    view.appendChild(h('div', { class: 'card' }, filters, h('div', { class: 'res-bar' }, count, bulk),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl' }, h('thead', null, h('tr', null, h('th', null, all), h('th', null, 'Started'), h('th', null, 'Run'), h('th', null, 'Type'), h('th', null, 'Target'), h('th', null, 'Result'), h('th', null, 'Measured'), h('th', null, 'Azure evidence'), h('th', null, ''))), tb))));
    let shown = [];
    const selected = function () { return runs.filter(function (r) { return chosen.has(r.summary.runId); }); };
    const drawBulk = function () {
      const sl = selected(), n = sl.length, cmp = sl.filter(function (r) { return r.summary.kind !== 'recorder'; });
      const hidden = sl.filter(function (r) { return shown.indexOf(r) < 0; }).length;
      PL.clear(bulk);
      bulk.appendChild(h('span', { class: 'small' }, n ? [h('b', null, PL.int(n) + ' selected'), hidden ? ' (' + PL.int(hidden) + ' not shown by the filters)' : ''] : 'Select runs for bulk actions'));
      if (n) bulk.appendChild(btn('Clear selection', { cls: 'sm ghost', onclick: function () { chosen.clear(); draw(); } }));
      // The order the runs were ticked in: the first one is the baseline of the comparison.
      bulk.appendChild(btn('Compare selected', { cls: 'sm primary', disabled: cmp.length < 2 || cmp.length !== n, title: 'Compare two or more runs side by side, the first one ticked as the baseline (recorder sessions cannot be compared)', onclick: function () { const ids = cmp.map(function (r) { return r.summary.runId; }); location.hash = '#/results/compare:' + Array.from(chosen).filter(function (id) { return ids.indexOf(id) >= 0; }).join(','); } }));
      bulk.appendChild(btn('Tag', { cls: 'sm', icon: 'tag', disabled: !n, onclick: function () { bulkTagDialog(sl.map(function (r) { return r.summary.runId; }), allTags); } }));
      bulk.appendChild(btn('Trend', { cls: 'sm', disabled: n < 2, title: 'Chart a measure of the selected runs over time', onclick: function () { trendDialog(sl); } }));
      bulk.appendChild(btn('Export CSV', { cls: 'sm', icon: 'download', title: n ? 'The selected runs' : 'Every run shown', onclick: function () { const list = n ? sl : shown; PL.download('Azure-Storage-Performance-Runs-' + new Date().toISOString().substring(0, 10) + '.csv', '\ufeff' + runsCsv(list), 'text/csv'); toast(PL.int(list.length) + ' run(s) exported to Downloads', 'ok'); } }));
      bulk.appendChild(btn('Delete', { cls: 'sm ghost', icon: 'trash', disabled: !n, onclick: async function () {
        if (!(await confirmBox('Delete ' + PL.int(n) + ' run' + (n === 1 ? '' : 's') + '?', 'Removes each run folder (run.json, the report and any attached Azure evidence) from the data folder. This cannot be undone.', 'Delete', 'danger'))) return;
        let ok = 0; const errs = [];
        for (const r of sl) { try { await api('POST', '/api/runs/' + encodeURIComponent(r.summary.runId) + '/delete'); ok++; chosen.delete(r.summary.runId); } catch (e) { errs.push(r.summary.runId + ': ' + e.message); } }
        toast(PL.int(ok) + ' run(s) deleted' + (errs.length ? '; not deleted: ' + errs.join('; ') : ''), errs.length ? 'bad' : 'ok', errs.length ? 12000 : 4500);
        route();
      } }));
    };
    const draw = function () {
      shown = runs.filter(function (r) { return runMatches(r, f); });
      if (f.sort === 'old') shown.reverse();
      else if (f.sort === 'name') shown.sort(function (a, b) { return String(a.summary.name || '').localeCompare(String(b.summary.name || '')); });
      count.textContent = PL.int(shown.length) + ' of ' + PL.int(runs.length) + ' runs';
      all.checked = shown.length > 0 && shown.every(function (r) { return chosen.has(r.summary.runId); });
      PL.clear(tb);
      if (!shown.length) tb.appendChild(h('tr', null, h('td', { colspan: 9, class: 'empty' }, 'No run matches the filters.')));
      shown.forEach(function (r) {
        const x = r.summary, nt = r.notes || {};
        const capt = x.kind === 'capture', fsT = x.target && x.target.kind === 'fs';
        const cb = h('input', { type: 'checkbox', checked: chosen.has(x.runId) ? true : null });
        cb.addEventListener('change', function () { if (cb.checked) chosen.add(x.runId); else chosen.delete(x.runId); cb.closest('tr').classList.toggle('sel', cb.checked); all.checked = shown.every(function (y) { return chosen.has(y.summary.runId); }); drawBulk(); });
        const target = runTargetText(x);
        tb.appendChild(h('tr', { class: chosen.has(x.runId) ? 'sel' : null }, h('td', null, cb),
          h('td', { class: 'nowrap small' }, PL.local(x.startUtc)),
          h('td', null, h('a', { href: '#/results/' + encodeURIComponent(x.runId) }, h('b', null, x.name)), h('div', { class: 'small muted mono' }, x.runId), nt.verdict ? h('div', { class: 'small' }, nt.verdict) : null,
            (nt.tags || []).length ? h('div', { class: 'chips res-tags' }, nt.tags.map(function (t) { return h('button', { type: 'button', class: 'tag tag-btn', title: 'Show only runs tagged ' + t, onclick: function () { f.tag = t; save(); route(); } }, t); })) : null),
          h('td', null, (function (t) { t.classList.add('wrap-tag'); return t; })(tag((x.kind === 'recorder' ? 'App session \u00b7 ' : capt ? 'App activity \u00b7 ' : '') + R.tcInfo(x).title, 'info'))),
          h('td', { class: 'ell small', title: target }, x.target ? [ico(fsT ? 'file-share' : 'storage-account', 16), ' ', target] : target),
          h('td', null, x.status === 'completed' && !x.filesFailed && !x.requestErrors ? tag('completed', 'ok') : tag(x.status + (x.filesFailed ? ', ' + x.filesFailed + ' failed' : ''), x.status === 'completed' ? 'warn' : 'bad')),
          h('td', { class: 'small res-measured' }, runMeasured(x)),
          h('td', { class: 'nowrap' }, fsT ? h('span', { class: 'small muted' }, 'not applicable') : [evChip(r, 'metrics'), ' ', capt ? actChip(r) : evChip(r, 'logs')], r.hasClassicLogs ? ' ' : null, r.hasClassicLogs ? itag('container', 'storage logs', 'ok') : null),
          h('td', { class: 'right nowrap' }, h('a', { class: 'btn sm', href: '#/results/' + encodeURIComponent(x.runId) }, 'Open'), ' ',
            btn('', { cls: 'sm ghost', icon: 'trash', title: 'Delete run', onclick: async function () { if (!(await confirmBox('Delete run ' + x.runId + '?', 'Removes run.json, the report and any attached Azure evidence from ' + r.dir + '. This cannot be undone.', 'Delete', 'danger'))) return; await api('POST', '/api/runs/' + encodeURIComponent(x.runId) + '/delete'); chosen.delete(x.runId); toast('Run deleted', 'ok'); route(); } }))));
      });
      drawBulk();
    };
    all.addEventListener('change', function () { shown.forEach(function (r) { if (all.checked) chosen.add(r.summary.runId); else chosen.delete(r.summary.runId); }); draw(); });
    draw();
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
      presentBtn(host),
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
    // A capture not analysed yet, or analysed before its logs had settled, is read again automatically (read-only); so is a
    // recent one analysed before the analysis listed the requests left out and those around the window (the logs are still there).
    if (run.kind === 'capture' && run.target && run.target.accountName && !collectItem(id) && signedIn()) {
      const act = bundle.azureActivity, age = Date.now() - Date.parse(run.endUtc);
      if (!act || (!act.settled && !act.tableMissing && age > 20 * 60000) || (act.tables && !act.tables.nearby && !act.tableMissing && age < 3 * 86400000)) { collectQueue(id, run.target.accountName, true); collectTick(); }
    }
    let tmr = null;
    const onResize = function () { clearTimeout(tmr); tmr = setTimeout(function () { if (S.page === 'results') R.redraw(); else window.removeEventListener('resize', onResize); }, 200); };
    window.addEventListener('resize', onResize);
  }

  function azureActions(kind, id, bundle, opts) {
    const run = bundle.run;
    const box = h('div', { class: 'az-actions no-print' });
    const cx = collectItem(id);
    const reload = function () { route(); };
    if (kind === 'activity') {
      if (cx && !cx.aDone) {
        let tl = capTimeline(cx, run);
        box.appendChild(tl);
        S.timers.push(setInterval(function () { if (!tl.isConnected) return; const nx = capTimeline(collectItem(id) || cx, run); tl.replaceWith(nx); tl = nx; }, 5000));
      }
      const wsv = { v: (run.azure && run.azure.workspaceId) || S.settings.workspaceCustomerId || '' };
      box.appendChild(h('span', { class: 'lbl' }, 'Log Analytics'));
      box.appendChild(h('div', { style: { width: '330px' } }, inp(wsv.v, function (v) { wsv.v = v; }, { placeholder: 'Workspace ID (GUID)' })));
      box.appendChild(btn(bundle.azureActivity ? 'Analyse again' : 'Analyse now', { cls: 'sm primary', icon: 'refresh', onclick: async function () {
        if (!wsv.v) throw new Error('Enter the Log Analytics workspace ID (Azure monitoring set-up finds it).');
        const r = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-activity', { workspaceId: wsv.v });
        const res = await waitJob(r.jobId);
        try { const l = await api('POST', '/api/runs/' + encodeURIComponent(id) + '/azure-logs', { workspaceId: wsv.v }); await waitJob(l.jobId); } catch (e) { }
        toast(res.tableMissing ? 'The workspace has no StorageBlobLogs table: no request logs have arrived there yet.' : 'Analysed: ' + PL.int(res.requests) + ' matching requests' + (res.settled ? '' : ' (logs may still be arriving)'), res.requests ? 'ok' : 'warn', 7000);
        S.restoreY = window.scrollY;
        reload();
      } }));
      box.appendChild(btn('New capture from this window', { cls: 'sm', title: 'The same window and filter, to change the filter or the test', onclick: function () { S.capForm = capFromRun(run); location.hash = '#/capture'; } }));
      return box;
    }
    if (cx && !(kind === 'metrics' ? cx.mDone : cx.lDone)) box.appendChild(h('span', { class: 'small az-collect' }, ico('hourglass', 14), collectText(cx)));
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
      if (!(opts && opts.noClassic) && run.target && run.target.kind === 'azure' && run.kind !== 'capture') {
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
          const trail = await api('GET', '/api/audit?limit=5000').catch(function () { return { entries: [] }; });
          const files = PLA.build(bundle, { toolVersion: S.engine.version, audit: (trail.entries || []).filter(function (e) { return e.runId === id && e.action !== 'aipack.build' && e.action !== 'aipack.download'; }) });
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
      const n = { text: notes.text || '', verdict: notes.verdict || '', author: notes.author || S.settings.operator || '', tags: (notes.tags || []).join(', ') };
      box.appendChild(h('h2', null, 'Notes and verdict'));
      box.appendChild(h('p', { class: 'muted small' }, 'Saved next to the run (notes.json) and shown in the report; the measurement data itself is never changed.'));
      box.appendChild(h('div', { class: 'form' },
        field('Verdict', sel([['', '(none)'], ['Meets expectations', 'Meets expectations'], ['Meets expectations with notes', 'Meets expectations with notes'], ['Does not meet expectations', 'Does not meet expectations'], ['Inconclusive - repeat', 'Inconclusive - repeat']], n.verdict, function (v) { n.verdict = v; })),
        field('Analyst', inp(n.author, function (v) { n.author = v; })),
        field('Tags', inp(n.tags, function (v) { n.tags = v; }, { placeholder: 'for example TC1, Doha site' }), 'Separate tags with commas: letters, digits, spaces and . _ : - (at most 32 characters, 10 per run). Results & reports filters by tag.'),
        field('Notes', h('textarea', { rows: 6, oninput: function (e) { n.text = e.target.value; } }, n.text))));
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        btn('Save', { cls: 'primary', onclick: async function () { await api('POST', '/api/runs/' + encodeURIComponent(id) + '/notes', n); close(); route(); toast('Notes saved', 'ok'); } })));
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
      btn('Print / PDF', { cls: 'sm', icon: 'print', onclick: function () { window.print(); } }),
      presentBtn(host));
    PL.clear(host);
    R.renderCompare(host, bundles, { toolbar: toolbar, generatedUtc: new Date().toISOString(), data: { toolVersion: S.engine.version } });
  }

  // =================================================================== PoC scorecard
  // The acceptance test cases of the proof of concept, the runs that prove them and the sign-off, saved in data/poc.json.
  // poc.js evaluates every case from the linked runs' own data, so this page and the exported scorecard always agree.
  const POC_DECISIONS = [['', 'Pending'], ['approved', 'Approved'], ['conditional', 'Approved with conditions'], ['rejected', 'Rejected']];
  const POC_ID_RX = /^[A-Za-z0-9_-]{1,24}$/;
  function pocNextId(cases) {
    const ids = cases.map(function (c) { return String(c.id).toUpperCase(); });
    let i = 1;
    while (ids.indexOf('TC' + i) >= 0) i++;
    return 'TC' + i;
  }
  function pocBlank(cases, source, test, criteria) {
    return { id: pocNextId(cases), title: R.pocTestTitle(source, test), source: source, test: test, criteria: (criteria || []).filter(Boolean), runs: [], owner: '', notes: '', status: '', statusNote: '' };
  }
  // The test cases of a template, numbered after the existing ones. Throughput and response-time criteria come from the
  // acceptance targets in Settings; the checks that need no target (no failed or throttled requests) are always there.
  function pocTemplate(kind, existing) {
    const t = planExtras().targets || {}, out = [];
    const target = function (metric, v) { return v > 0 ? { metric: metric, op: R.POC_METRICS[metric].op, value: v } : null; };
    const none = function (metric) { return { metric: metric, op: '<=', value: 0 }; };
    const add = function (source, test, crit) { out.push(pocBlank(existing.concat(out), source, test, crit)); };
    if (kind === 'app' || kind === 'both') {
      add('capture', 'UPLOAD', [target('uploadMiBps', t.uploadMiBps), none('errorPct')]);
      add('capture', 'DOWNLOAD', [target('downloadMiBps', t.downloadMiBps), none('errorPct')]);
      add('capture', 'MODIFY', [none('errorPct')]);
      add('capture', 'RENAME', [none('errorPct')]);
      add('capture', 'DEL', [none('errorPct')]);
      add('capture', 'CONCUR', [none('throttled')]);
      add('capture', 'IOPS', [target('p95Ms', t.latencyP95Ms), none('throttled')]);
      add('capture', 'LAT', [target('p95Ms', t.latencyP95Ms)]);
      add('capture', 'META', []);
    }
    if (kind === 'tool' || kind === 'both') {
      add('tool', 'BULK', [target('downloadMiBps', t.downloadMiBps), none('errorPct')]);
      add('tool', 'MULTI', [target('downloadMiBps', t.downloadMiBps), none('errorPct')]);
      add('tool', 'THR', [target('downloadMiBps', t.downloadMiBps)]);
      add('tool', 'LAT', [target('p95Ms', t.latencyP95Ms)]);
      add('tool', 'IOPS', [target('opsPerSec', t.iopsMin)]);
    }
    return out;
  }
  // A new criterion: the first measure of the test not used yet, with its target from Settings when there is one.
  function pocNewCriterion(c) {
    const t = planExtras().targets || {}, keys = R.pocMetricsFor(c.source, c.test), used = c.criteria.map(function (k) { return k.metric; });
    const metric = keys.find(function (k) { return used.indexOf(k) < 0; }) || keys[0];
    const v = { uploadMiBps: t.uploadMiBps, downloadMiBps: t.downloadMiBps, p95Ms: t.latencyP95Ms, opsPerSec: c.source === 'tool' ? t.iopsMin : 0, errorPct: 0, throttled: 0, plannedPct: 100, stablePct: 90 }[metric];
    return { metric: metric, op: R.POC_METRICS[metric].op, value: v > 0 || metric === 'errorPct' || metric === 'throttled' ? v : '' };
  }
  // The saved runs that can prove a case: those tagged with its ID or title first, then the most recent.
  function pocCandidates(c, runs) {
    const id = String(c.id || '').toLowerCase(), title = String(c.title || '').toLowerCase();
    return runs.filter(function (r) { return R.pocEligible(c, r.summary); }).map(function (r) {
      const tags = ((r.notes || {}).tags || []).map(function (t) { return t.toLowerCase(); });
      return { r: r, x: r.summary, suggested: (!!id && tags.indexOf(id) >= 0) || (!!title && tags.indexOf(title) >= 0) };
    }).sort(function (a, b) { return (b.suggested - a.suggested) || String(b.x.startUtc).localeCompare(String(a.x.startUtc)); });
  }
  // The full data of the linked runs (kept for the visit of the page): what the evaluation reads. A run that cannot be read
  // counts as missing.
  async function pocBundles(ids) {
    const cache = S.pocCache = S.pocCache || {};
    const need = ids.filter(function (id) { return !(id in cache); });
    let i = 0;
    const worker = async function () {
      while (i < need.length) {
        const id = need[i++];
        try { cache[id] = await api('GET', '/api/runs/' + encodeURIComponent(id)); } catch (e) { cache[id] = null; }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return cache;
  }
  function pocLinked() { return Array.from(new Set([].concat.apply([], ((S.poc && S.poc.cases) || []).map(function (c) { return c.runs || []; })))); }
  function pocSavedText(text) { const el = document.getElementById('poc-saved'); if (el) el.textContent = text; }
  // Saves the plan: now (returns a promise), or 0.6 s after the last change.
  function pocSave(now) {
    clearTimeout(S.pocSaveT);
    const go = async function () {
      if (!S.poc) return;
      const saved = await api('POST', '/api/poc', S.poc);
      S.poc.updatedUtc = saved.updatedUtc;
      pocSavedText('Saved ' + PL.local(saved.updatedUtc, true));
      renderNavDone();
    };
    if (now) return go();
    pocSavedText('Saving\u2026');
    S.pocSaveT = setTimeout(function () { go().catch(function (e) { pocSavedText('Not saved: ' + e.message); toast('The PoC plan was not saved: ' + e.message, 'bad'); }); }, 600);
    return null;
  }
  async function pocExport() {
    await pocSave(true);
    const html = await apiText('POST', '/api/poc/report');
    PL.download('Azure-Storage-PoC-Scorecard-' + new Date().toISOString().substring(0, 10) + '.html', html, 'text/html');
    toast('Scorecard saved to Downloads', 'ok');
  }
  function pocSignedText(p) {
    const list = ((p && p.signoff) || []).filter(function (s) { return s.decision; });
    if (!list.length || list.some(function (s) { return s.decision === 'rejected'; })) return '';
    return 'signed off by ' + list.map(function (s) { return s.name || s.role || 'unnamed'; }).join(', ');
  }

  PAGES.poc = async function (arg) {
    S.pocCache = {};
    const live = routeLive();
    const got = await Promise.all([api('GET', '/api/poc'), loadRuns()]);
    if (!live()) return;
    S.poc = got[0] && Array.isArray(got[0].cases) ? got[0] : null;
    const runs = got[1], scorecard = arg === 'scorecard' && S.poc;
    if (!scorecard) view.appendChild(pageHead('Step 7', 'PoC scorecard', 'The acceptance test cases of the proof of concept, the runs that prove each one, and the sign-off. Every case is evaluated from its runs\' own data (the figures their reports show), and the scorecard exports as one self-contained HTML file with the evidence inside.',
      S.poc ? [btn('Export scorecard', { cls: 'primary', icon: 'download', title: 'One HTML file with the scorecard and every linked run, for the customer and the sign-off', onclick: pocExport })] : null, 'goal'));
    if (!S.poc) return pocStart();
    view.appendChild(h('div', { class: 'tabs no-print', role: 'tablist' },
      h('a', { class: 'tab' + (scorecard ? '' : ' active'), href: '#/poc', role: 'tab', 'aria-selected': scorecard ? 'false' : 'true' }, 'Plan and evidence'),
      h('a', { class: 'tab' + (scorecard ? ' active' : ''), href: '#/poc/scorecard', role: 'tab', 'aria-selected': scorecard ? 'true' : 'false' }, 'Scorecard')));
    const host = h('div');
    view.appendChild(host);
    host.appendChild(h('div', { class: 'progress indet' }, h('div')));
    await pocBundles(pocLinked());
    PL.clear(host);
    if (scorecard) {
      const trail = await api('GET', '/api/audit?limit=5000').catch(function () { return { entries: [] }; });
      const rh = h('div', { class: 'report-host' });
      const toolbar = h('div', { class: 'rpt-toolbar' },
        h('a', { class: 'btn sm', href: '#/poc' }, '\u2190 Plan and evidence'), h('span', { class: 'grow' }),
        btn('Export scorecard', { cls: 'sm primary', icon: 'download', onclick: pocExport }),
        btn('Print / PDF', { cls: 'sm', icon: 'print', onclick: function () { window.print(); } }),
        presentBtn(rh));
      host.appendChild(rh);
      R.renderScorecard(rh, S.poc, S.pocCache, { toolbar: toolbar, generatedUtc: new Date().toISOString(), data: { toolVersion: S.engine.version, audit: trail.entries || [] } });
      return;
    }
    pocPlanView(host, runs);
  };

  function pocStart() {
    const s = S.settings, az = S.targets.azure, v = { kind: 'both' };
    const base = { name: String(s.project || '').trim() || 'Storage proof of concept', customer: String(s.customer || '').trim(), account: String(s.account || (az && az.accountName) || '').trim(), objective: '' };
    const t = targetsText();
    view.appendChild(h('div', { class: 'card poc-start' },
      h('h2', null, 'Start the PoC plan'),
      h('p', { class: 'muted' }, 'Choose the test cases to begin with. You can add, change and remove test cases at any time; the plan is saved in the data folder (poc.json) as you work.'),
      h('div', { class: 'form cols2' },
        field('PoC name', inp(base.name, function (x) { base.name = x; }, { maxlength: 120 })),
        field('Customer', inp(base.customer, function (x) { base.customer = x; }, { maxlength: 120 })),
        field('Storage account', inp(base.account, function (x) { base.account = x; }, { maxlength: 120 }), 'The account the proof of concept is about'),
        field('Test cases', sel([['both', 'App-driven and tool-driven tests (' + (pocTemplate('both', []).length) + ' cases)'], ['app', 'App-driven tests: the ' + R.CAP_SUBS.length + ' sub-tests of an activity capture'], ['tool', 'Tool-driven tests: bulk retrieval, concurrent users, throughput, latency, IOPS'], ['none', 'None: start with an empty plan']], v.kind, function (x) { v.kind = x; }))),
      R.note(t ? 'The acceptance criteria come from the targets in Settings (' + t + '), and every case also checks what needs no target: no failed or throttled requests. Each criterion can be changed per case.'
        : 'There are no acceptance targets in Settings, so the cases start with the checks that need no target (no failed or throttled requests). Set throughput and response-time targets in Settings > Planning & targets first, or add criteria to each case later.', t ? 'info' : 'warn'),
      h('div', { class: 'poc-start-go' },
        btn('Create the PoC plan', { cls: 'primary', icon: 'check', onclick: async function () {
          S.poc = Object.assign(base, { cases: pocTemplate(v.kind, []), signoff: [] });
          await pocSave(true);
          toast('PoC plan created', 'ok');
          route();
        } }),
        h('button', { type: 'button', class: 'btn ghost', onclick: function () { openSettings('planning'); } }, 'Acceptance targets in Settings'))));
  }

  function pocPlanView(host, runs) {
    const P = S.poc;
    P.signoff = P.signoff || [];
    const strip = h('div', { class: 'card poc-strip' });
    const tbody = h('tbody');
    let results = [];
    const evaluate = function () { results = P.cases.map(function (c) { return R.pocEvaluate(c, S.pocCache); }); return R.pocSummary(results, P); };
    const TONE = { ok: 'ok', bad: 'bad', warn: 'warn', info: 'info', na: '' };
    const drawStrip = function (sum) {
      PL.clear(strip);
      strip.className = 'card poc-strip ' + sum.verdict.tone;
      strip.appendChild(h('div', { class: 'poc-strip-main' }, h('div', { class: 'eyebrow' }, sum.verdict.label), h('h2', null, sum.verdict.title), h('p', { class: 'small muted' }, sum.verdict.text)));
      const chips = h('div', { class: 'chips' });
      ['passed', 'failed', 'check', 'notcarried', 'pending', 'notrun', 'measured', 'waived', 'na'].forEach(function (k) { if (sum.count[k]) chips.appendChild(tag(PL.int(sum.count[k]) + ' ' + R.POC_STATUS[k].label.toLowerCase(), TONE[R.POC_STATUS[k].tone])); });
      strip.appendChild(chips);
    };
    const afterEdit = async function () { await pocBundles(pocLinked()); await pocSave(true); refresh(); };
    const drawCases = function () {
      PL.clear(tbody);
      if (!results.length) tbody.appendChild(h('tr', null, h('td', { colspan: 6, class: 'empty' }, 'No test cases yet: add one, or add the cases of a template.')));
      results.forEach(function (r, i) {
        const c = r.c, cands = pocCandidates(c, runs).filter(function (x) { return c.runs.indexOf(x.x.runId) < 0; });
        const newest = Math.max.apply(null, [0].concat(r.runs.map(function (x) { return Date.parse(x.startUtc || '') || 0; })));
        const newer = cands.filter(function (x) { return Date.parse(x.x.startUtc) > newest; });
        const pick = c.status === 'waived' || c.status === 'na' ? null : c.runs.length ? newer[0] : cands[0];
        const x = r.decisive || r.latest, ev = [];
        if (x) ev.push(x.run ? h('a', { href: '#/results/' + encodeURIComponent(x.id) }, x.name) : h('span', { class: 'mono' }, x.id),
          h('div', { class: 'small muted' }, (x.run ? PL.local(x.startUtc) : 'missing') + (r.decisive ? '' : ' \u00b7 ' + R.POC_RUN_STATE[x.state]) + (c.runs.length > 1 ? ' \u00b7 ' + PL.int(c.runs.length) + ' runs linked' : '')));
        else ev.push(h('div', { class: 'muted' }, cands.length ? PL.int(cands.length) + ' matching run' + (cands.length === 1 ? '' : 's') : 'No matching run yet'));
        if (pick) ev.push(btn(c.runs.length ? 'Link the newer run' : pick.suggested ? 'Link the suggested run' : 'Link the latest run', { cls: 'sm poc-link', title: pick.x.name + ' (' + PL.local(pick.x.startUtc) + ')', onclick: async function () {
          c.runs = c.runs.concat([pick.x.runId]).slice(-50);
          await afterEdit();
          toast(c.id + ': linked ' + pick.x.name, 'ok');
        } }));
        tbody.appendChild(h('tr', { 'data-case': c.id },
          h('td', { class: 'mono nowrap' }, c.id),
          h('td', null, h('b', null, c.title || R.pocTestTitle(c.source, c.test)), h('div', { class: 'small muted' }, R.pocTestLabel(c) + (c.owner ? ' \u00b7 ' + c.owner : ''))),
          h('td', { class: 'small' }, (c.criteria || []).length ? h('ul', { class: 'poc-crit-list' }, c.criteria.map(function (k) { return h('li', null, R.pocCritText(k)); })) : h('span', { class: 'muted' }, 'None: measured only')),
          h('td', { class: 'small poc-ev' }, ev),
          h('td', { class: 'poc-res' }, R.pocStatusChip(r.status), r.manual ? h('span', { class: 'small muted' }, ' PoC team decision') : null, h('div', { class: 'small poc-why', title: r.why }, r.why)),
          h('td', { class: 'right nowrap' },
            btn('Edit', { cls: 'sm', onclick: function () { pocCaseDialog(c, runs, afterEdit); } }), ' ',
            btn('', { cls: 'sm ghost', icon: 'up', title: 'Move up', disabled: i === 0, onclick: function () { const k = P.cases.indexOf(c); P.cases.splice(k - 1, 0, P.cases.splice(k, 1)[0]); pocSave(); refresh(); } }),
            btn('', { cls: 'sm ghost', icon: 'down', title: 'Move down', disabled: i === results.length - 1, onclick: function () { const k = P.cases.indexOf(c); P.cases.splice(k + 1, 0, P.cases.splice(k, 1)[0]); pocSave(); refresh(); } }),
            btn('', { cls: 'sm ghost', icon: 'trash', title: 'Remove the test case', onclick: async function () {
              if (!(await confirmBox('Remove test case ' + c.id + '?', 'Its criteria and links are removed from the plan. The runs themselves and their reports stay.', 'Remove', 'danger'))) return;
              P.cases.splice(P.cases.indexOf(c), 1);
              await pocSave(true);
              refresh();
            } }))));
      });
    };
    const refresh = function () { const sum = evaluate(); drawStrip(sum); drawCases(); };

    host.appendChild(strip);
    host.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-h' }, h('h2', null, 'Proof of concept'), h('span', { class: 'small muted', id: 'poc-saved' }, P.updatedUtc ? 'Saved ' + PL.local(P.updatedUtc, true) : '')),
      h('div', { class: 'form cols2' },
        field('PoC name', inp(P.name, function (x) { P.name = x; pocSave(); }, { maxlength: 120 })),
        field('Customer', inp(P.customer, function (x) { P.customer = x; pocSave(); }, { maxlength: 120 })),
        field('Storage account', inp(P.account, function (x) { P.account = x; pocSave(); }, { maxlength: 120 })),
        field('Objective', h('textarea', { rows: 2, maxlength: 4000, placeholder: 'What the proof of concept has to show, for example: the document system stores and retrieves documents in Azure Blob Storage at least as fast as on the current file server.', oninput: function (e) { P.objective = e.target.value; pocSave(); } }, P.objective || ''), null, 'full'))));
    host.appendChild(h('div', { class: 'card mt' },
      h('div', { class: 'card-h' }, h('div', null, h('h2', null, 'Test cases'),
        h('p', { class: 'small muted' }, 'Link each case to the runs that prove it; when several are linked, the most recent one with a measurement decides. Tag runs with the case ID (for example TC1) on Results & reports and they are suggested first.')),
        h('div', { class: 'actions' },
          sel([['', 'Add the cases of a template\u2026'], ['app', 'App-driven tests (' + pocTemplate('app', []).length + ' cases)'], ['tool', 'Tool-driven tests (' + pocTemplate('tool', []).length + ' cases)']], '', async function (k) {
            if (!k) return;
            const add = pocTemplate(k, P.cases);
            if (P.cases.length + add.length > 60) { toast('A PoC plan holds at most 60 test cases.', 'bad'); route(); return; }
            P.cases = P.cases.concat(add);
            await pocSave(true);
            toast(PL.int(add.length) + ' test cases added', 'ok');
            route();
          }),
          btn('Add test case', { cls: 'primary', disabled: P.cases.length >= 60, onclick: function () { pocCaseDialog(null, runs, afterEdit); } }))),
      h('div', { class: 'tbl-wrap' }, h('table', { class: 'tbl poc-cases' }, h('thead', null, h('tr', null, h('th', null, 'Case'), h('th', null, 'Test case'), h('th', null, 'Acceptance criteria'), h('th', null, 'Evidence'), h('th', null, 'Result'), h('th', null, ''))), tbody))));

    const signBox = h('div', { class: 'poc-sign' });
    const drawSign = function () {
      PL.clear(signBox);
      if (!P.signoff.length) signBox.appendChild(h('p', { class: 'small muted' }, 'Nobody is listed yet. Add the people who review the results, and record their decision when they have made it.'));
      P.signoff.forEach(function (s, i) {
        const top = i === 0;
        signBox.appendChild(h('div', { class: 'poc-sign-row' },
          field(top ? 'Role' : null, inp(s.role, function (x) { s.role = x; pocSave(); }, { maxlength: 80, placeholder: 'e.g. Customer IT lead' })),
          field(top ? 'Name' : null, inp(s.name, function (x) { s.name = x; pocSave(); }, { maxlength: 120 })),
          field(top ? 'Date' : null, inp(s.date, function (x) { s.date = x; pocSave(); }, { type: 'date' })),
          field(top ? 'Decision' : null, sel(POC_DECISIONS, s.decision, function (x) { s.decision = x; pocSave(); drawStrip(R.pocSummary(results, P)); })),
          field(top ? 'Comment' : null, inp(s.comment, function (x) { s.comment = x; pocSave(); }, { maxlength: 400 })),
          h('div', { class: 'field' }, top ? h('label', null, '\u00a0') : null, btn('', { cls: 'sm ghost', icon: 'trash', title: 'Remove', onclick: function () { P.signoff.splice(i, 1); pocSave(); drawSign(); drawStrip(R.pocSummary(results, P)); } }))));
      });
      signBox.appendChild(btn('Add a person', { cls: 'sm', disabled: P.signoff.length >= 10, onclick: function () { P.signoff.push({ role: P.signoff.length ? 'Microsoft or partner' : 'Customer', name: '', date: '', decision: '', comment: '' }); pocSave(); drawSign(); } }));
    };
    host.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'Sign-off'), h('p', { class: 'small muted' }, 'Who reviews the results, and their decision. The exported scorecard lists them, with room for signatures when printed.'), signBox));
    host.appendChild(h('div', { class: 'card mt poc-danger' },
      h('div', null, h('b', null, 'Delete the PoC plan'), h('div', { class: 'small muted' }, 'Removes poc.json from the data folder: the test cases, their links and the sign-off. The runs and their reports stay.')),
      btn('Delete the plan', { cls: 'danger', onclick: async function () {
        if (!(await confirmBox('Delete the PoC plan?', 'The test cases, their links to runs and the sign-off are removed. The runs and their reports stay. This cannot be undone; export the scorecard first if you need a copy.', 'Delete', 'danger'))) return;
        clearTimeout(S.pocSaveT);
        await api('POST', '/api/poc/delete');
        S.poc = null;
        renderNavDone();
        toast('PoC plan deleted', 'ok');
        route();
      } })));
    refresh();
    drawSign();
  }

  function pocCaseDialog(orig, runs, done) {
    const P = S.poc, isNew = !orig;
    const c = isNew ? pocBlank(P.cases, 'capture', 'UPLOAD', []) : JSON.parse(JSON.stringify(orig));
    let autoTitle = isNew || c.title === R.pocTestTitle(c.source, c.test);
    const summary = function (id) { const r = runs.find(function (x) { return x.summary.runId === id; }); return r ? r.summary : null; };
    modal(function (box, close) {
      box.appendChild(h('h2', null, isNew ? 'Add a test case' : 'Test case ' + orig.id));
      box.appendChild(h('p', { class: 'muted small' }, 'What the case has to show, the run that proves it, and how it is judged. It is evaluated from the run\'s own analysis: an app-driven case from Azure\'s request logs of the capture, a tool-driven case from the tool\'s own measurements.'));
      const critBox = h('div', { class: 'poc-crit' }), runsBox = h('div', { class: 'poc-runs' });
      let showAll = false;
      const titleIn = inp(c.title, function (x) { c.title = x; autoTitle = false; }, { maxlength: 120 });
      const testSel = sel(R.pocTests().map(function (t) { return [t.source + ':' + t.test, (t.source === 'capture' ? 'App-driven: ' : 'Tool test: ') + t.title]; }), c.source + ':' + c.test, function (x) {
        const p = x.split(':');
        c.source = p[0]; c.test = p[1];
        if (autoTitle) { c.title = R.pocTestTitle(c.source, c.test); titleIn.value = c.title; }
        const keys = R.pocMetricsFor(c.source, c.test);
        c.criteria = c.criteria.filter(function (k) { return keys.indexOf(k.metric) >= 0; });
        c.runs = c.runs.filter(function (id) { const sm = summary(id); return !sm || R.pocEligible(c, sm); });
        drawCrit(); drawRuns();
      });
      const drawCrit = function () {
        PL.clear(critBox);
        const keys = R.pocMetricsFor(c.source, c.test);
        c.criteria.forEach(function (k, i) {
          const def = R.POC_METRICS[k.metric];
          critBox.appendChild(h('div', { class: 'poc-crit-row' },
            sel(keys.map(function (m) { return [m, R.POC_METRICS[m].label]; }), k.metric, function (x) { k.metric = x; k.op = R.POC_METRICS[x].op; drawCrit(); }),
            sel([['>=', 'at least'], ['<=', 'at most']], k.op, function (x) { k.op = x; }),
            inp(k.value, function (x) { k.value = x; }, { type: 'number', min: 0, step: def.step, 'aria-label': def.label + ' target' }),
            h('span', { class: 'small muted' }, def.unit),
            btn('', { cls: 'sm ghost', icon: 'trash', title: 'Remove the criterion', onclick: function () { c.criteria.splice(i, 1); drawCrit(); } })));
          critBox.appendChild(h('div', { class: 'hint poc-crit-hint' }, R.POC_HINT[k.metric]));
        });
        if (!c.criteria.length) critBox.appendChild(h('div', { class: 'small muted' }, 'No criteria: the case is reported as measured, without pass or fail.'));
        critBox.appendChild(btn('Add a criterion', { cls: 'sm', disabled: c.criteria.length >= 8, onclick: function () { c.criteria.push(pocNewCriterion(c)); drawCrit(); } }));
      };
      const drawRuns = function () {
        PL.clear(runsBox);
        const list = pocCandidates(c, runs), known = list.map(function (x) { return x.x.runId; });
        const other = c.runs.filter(function (id) { return known.indexOf(id) < 0; });
        const toggle = function (id, on) { c.runs = c.runs.filter(function (y) { return y !== id; }); if (on) c.runs.push(id); };
        other.forEach(function (id) {
          const sm = summary(id), cb = h('input', { type: 'checkbox', checked: true });
          cb.addEventListener('change', function () { toggle(id, cb.checked); });
          runsBox.appendChild(h('label', { class: 'poc-run warn' }, cb, h('span', null, h('b', null, sm ? sm.name : id), h('div', { class: 'small muted' }, sm ? 'Not evidence for this case (another test, or the on-premises baseline): untick it' : 'No longer in the data folder: untick it'))));
        });
        if (!list.length) runsBox.appendChild(h('div', { class: 'small muted poc-none' }, 'No saved run proves this test yet. ' + (c.source === 'capture' ? 'Capture the application with this sub-test ticked (step 5, App-driven tests).' : c.test === 'DOWNLOAD' ? 'Run the Download test.' : 'Run it on Run a test (step 4).')));
        (showAll ? list : list.slice(0, 12)).forEach(function (x) {
          const cb = h('input', { type: 'checkbox', checked: c.runs.indexOf(x.x.runId) >= 0 ? true : null });
          cb.addEventListener('change', function () { toggle(x.x.runId, cb.checked); });
          runsBox.appendChild(h('label', { class: 'poc-run' }, cb, h('span', null, h('b', null, x.x.name), x.suggested ? [' ', tag('tagged ' + c.id, 'info')] : null,
            h('div', { class: 'small muted' }, PL.local(x.x.startUtc) + ' \u00b7 ' + runMeasured(x.x)))));
        });
        if (!showAll && list.length > 12) runsBox.appendChild(btn('Show all ' + PL.int(list.length) + ' runs', { cls: 'sm ghost', onclick: function () { showAll = true; drawRuns(); } }));
      };
      box.appendChild(h('div', { class: 'form cols2' },
        field('Case ID', inp(c.id, function (x) { c.id = String(x).trim(); }, { maxlength: 24, placeholder: 'TC1' }), 'Letters, digits, _ and -. Runs tagged with it are suggested.'),
        field('Test that proves it', testSel),
        field('Title', titleIn, null, 'full'),
        field('Owner', inp(c.owner, function (x) { c.owner = x; }, { maxlength: 80, placeholder: 'Who runs the test' })),
        field('Decision', sel([['', 'From the evidence'], ['passed', 'Passed (PoC team decision)'], ['failed', 'Failed (PoC team decision)'], ['waived', 'Waived'], ['na', 'Not applicable']], c.status, function (x) { c.status = x; }), 'Overrides the result of the evidence; the scorecard shows it as a decision of the PoC team.'),
        field('Reason for the decision', inp(c.statusNote, function (x) { c.statusNote = x; }, { maxlength: 400, placeholder: 'Only for a decision that overrides the evidence' }), null, 'full')));
      box.appendChild(h('h3', { class: 'settings-h' }, 'Acceptance criteria'));
      box.appendChild(critBox);
      box.appendChild(h('h3', { class: 'settings-h' }, 'Evidence: the runs that prove it'));
      box.appendChild(runsBox);
      box.appendChild(h('div', { class: 'form' }, field('Notes', h('textarea', { rows: 3, maxlength: 2000, oninput: function (e) { c.notes = e.target.value; } }, c.notes || ''))));
      drawCrit();
      drawRuns();
      box.appendChild(h('div', { class: 'foot' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'),
        btn(isNew ? 'Add the test case' : 'Save', { cls: 'primary', onclick: async function () {
          if (!POC_ID_RX.test(c.id)) throw new Error('The case ID holds letters, digits, _ and - (at most 24 characters).');
          if (P.cases.some(function (o) { return o !== orig && String(o.id).toLowerCase() === c.id.toLowerCase(); })) throw new Error('Another test case already has the ID ' + c.id + '.');
          c.title = String(c.title || '').trim() || R.pocTestTitle(c.source, c.test);
          c.criteria.forEach(function (k) { const v = Number(k.value); if (k.value === '' || !isFinite(v) || v < 0) throw new Error('Enter a target of 0 or more for ' + R.POC_METRICS[k.metric].label.toLowerCase() + '.'); k.value = v; });
          if (isNew) P.cases.push(c);
          else P.cases[P.cases.indexOf(orig)] = c;
          close();
          await done();
          toast(isNew ? 'Test case ' + c.id + ' added' : 'Test case ' + c.id + ' saved', 'ok');
        } })));
    });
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
          h('p', null, 'A local, read-only tool that measures how fast data comes from Azure Blob Storage to your on-premises network, captures what your own application does on the storage account from Azure\'s own records, and turns both into plain-language reports with evidence that a customer, a partner or an auditor can check. It never creates, changes or deletes anything in Azure or on-premises. Built for planning and running migrations to Azure.'))),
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
      ['files', 'Choose the data', 'Blobs that are already in the container, and/or files on the on-premises storage: a local disk, an SMB share or NAS, or an NFS mount. Nothing is uploaded or created.'],
      ['cpu', 'The engine reads it', 'A small C# engine, compiled on this computer when the tool starts, calls the Azure Blob Storage REST API directly with read requests only (Get Blob, Get Blob Properties, List Blobs), with the parallelism and retries you choose. Data is read into memory, hashed and discarded. On-premises it reads the files unbuffered, from the storage rather than the Windows file cache.'],
      ['stopwatch', 'Every request is recorded', 'Start, response headers and last byte of each request, HTTP status, retries and request IDs; CPU and network adapter every 250 ms; the network path to Azure; on-premises, the Windows performance counters of the storage every second (latency per I/O, queue length, IOPS, throughput, busy time).'],
      ['monitor', 'Azure and Windows add their view', 'After each test the tool reads what Azure recorded (Azure Monitor metrics, StorageBlobLogs in Log Analytics or Storage Analytics logs) and matches it to the run, minute by minute and request by request. On-premises, the counters Windows recorded during the test show what the storage itself did, as Performance Monitor shows it.'],
      ['report', 'A report anyone can check', 'Executive summary, ratings, charts and next steps in one self-contained HTML report or PDF, with the raw data inside and a SHA-256 fingerprint. An AI analysis pack takes it to GitHub Copilot or Microsoft 365 Copilot.']
    ];
    const nodes = [
      ['computer', 'This computer', 'The browser UI on http://localhost, the PowerShell host and the engine. No agent, no service, nothing installed or changed in Azure or on the file server.'],
      ['storage-account', 'Azure Blob Storage', 'Your storage account over HTTPS, through a public or private endpoint, with Microsoft Entra ID, a SAS token or the access key. Read access is enough.'],
      ['file-share', 'On-premises storage', 'A local disk, mapped drive, SMB share or NAS, or NFS mount: read with the same tests, or captured while your application works on it, with the storage\'s Windows performance counters every second. Read access is enough.'],
      ['log-analytics', 'Azure Monitor and Log Analytics', 'Optional for the tool\'s own tests, required for activity captures: read with your own sign-in, to show what Azure recorded.']
    ];
    view.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'How it works'), h('p', { class: 'sub' }, 'Five steps from your files to a report that shows where the time went: in Azure Storage, in the network between you and Azure, or in the on-premises storage.'),
      h('div', { class: 'about-flow' }, flow.map(function (f, i) { return h('div', { class: 'about-step' }, h('span', { class: 'fi' }, ico(f[0], 20), h('b', null, String(i + 1))), h('h3', null, f[1]), h('p', null, f[2])); })),
      h('h3', { class: 'about-h3' }, 'What it connects to'),
      h('div', { class: 'about-arch' }, nodes.map(function (n) { return h('div', { class: 'about-node' }, ico(n[0], 28), h('div', null, h('span', { class: 'an-t' }, n[1]), h('span', { class: 'an-d' }, n[2]))); }))));

    const tests = [
      ['Everyday downloads'],
      ['Transfer', 'Download test', 'How long does it take to read these blobs from Azure, and where does the time go?', 'Speed per file and in total, with Azure\'s own view of the same requests'],
      ['Standard tests: on Azure, on-premises or both'],
      ['BULK', 'Bulk retrieval', 'How fast can a batch of documents be downloaded?', 'Throughput, time to first byte and time per file'],
      ['MULTI', 'Concurrent users', 'Does performance hold when 2-3 users download at the same time, including a large document?', 'Results per user and the effect of the extra load'],
      ['SINGLE', 'Single file, repeated', 'How consistent is one read?', 'The spread of the same download (p50, p95, p99) and its variation'],
      ['THR', 'Throughput', 'What sustained read rate does the path deliver?', 'MiB/s and Mbit/s against the link speed and the targets'],
      ['LAT', 'Latency', 'How long does one small read take?', 'p50, p95 and p99 latency, split into Azure Storage time and network time'],
      ['IOPS', 'IOPS', 'How many small reads per second are possible?', 'Read operations per second and latency under load'],
      ['Advanced sweeps'],
      ['SCALE', 'Parallelism sweep', 'How many parallel downloads read data fastest?', 'The recommended setting and the matching AzCopy AZCOPY_CONCURRENCY_VALUE'],
      ['IOPSCALE', 'IOPS scaling', 'How far do read operations per second scale with more workers?', 'Operations per second and latency at each level'],
      ['App-driven tests: your application makes the requests, on Azure, on-premises or both; tick the sub-tests for each activity capture'],
    ].concat(R.CAP_SUBS.map(function (k) { const t = R.TC_CAP[k], m = t.metrics.join(', '); return ['Sub-test', t.title, t.question, m.charAt(0).toUpperCase() + m.slice(1)]; }), [
      ['Recorder', recorderTitle(), 'How long do users wait in the real application, and when does the background write reach Azure?', 'Time to acknowledgement, to completed download and to the blob appearing in Azure'],
      ['Compare', 'Comparison', 'Is Azure faster or slower than the storage used today?', 'Choose Both: compare on Run a test (or run the same test on each target and press Compare selected in Results & reports): a side-by-side report with like-for-like checks, the on-premises run as the baseline']
    ]);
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
      ['file-share', 'Caches on-premises', 'The tool\'s on-premises reads bypass the Windows file cache (unless you choose to use it), so they come from the storage; a cache in the file server or storage array can still answer. The report compares the bytes read with the bytes the storage counters saw.'],
      ['gauge', 'Counters cover the whole volume or share', 'Windows counts every program\'s I/O on the volume or share in the same seconds, and keeps no history: on-premises figures are recorded live, during the test or capture, on the computer that uses the storage.'],
      ['storage-account', 'Scale targets', 'A storage account and a single blob have their own throughput and request-rate limits, shared with other workloads on the account. One client rarely reaches them; many clients can.'],
      ['info', 'Not a benchmark', 'Results are measurements of your environment, not an official benchmark or a guarantee of Azure performance.'],
      ['transfer', 'Its own tests only read', 'The tool is read-only, so its own tests measure downloads and reads. Uploads are measured when your application makes them: capture the application\'s activity (step 5) and the report shows its upload speed and time per file from Azure\'s own logs.']
    ];
    const list = function (rows) { return h('ul', { class: 'about-list' }, rows.map(function (r) { return h('li', null, h('span', { class: 'li-ico' }, ico(r[0], 20)), h('div', null, h('b', null, r[1]), h('p', null, r[2]))); })); };
    view.appendChild(h('div', { class: 'card mt' }, h('h2', null, 'Accuracy: how far you can trust the numbers'), h('p', { class: 'sub' }, 'The tool measures, records and cross-checks; it does not estimate or smooth. These are the rules behind every figure, and the limits that apply to any measurement made from one client.'),
      h('div', { class: 'about-cols' }, h('div', null, h('h3', null, 'Why the numbers hold up'), list(trust)), h('div', null, h('h3', null, 'Limits to keep in mind'), list(limits)))));

    const faq = [
      ['General', [
        ['Is this a Microsoft product?', 'No. It is a custom tool developed by Zahir Hussain Shah to help Azure customers measure storage performance while they plan and run a migration. It is not owned, published or supported by Microsoft, and it is provided as is, without warranty.'],
        ['What does it need on this computer?', 'Windows 10 or 11, or Windows Server 2016 or later, with Windows PowerShell 5.1 (built in) or PowerShell 7, and Microsoft Edge or Google Chrome. It runs from its own folder: no installer, no service, no agent. Azure CLI or the Az.Accounts module is needed only to read Azure Monitor and Log Analytics with your own sign-in.'],
        ['Do I need administrator rights?', 'No. The web server listens on localhost, which Windows allows for normal users; the execution policy is relaxed for the PowerShell window only, and the Az.Accounts module (when it is missing) is installed for the current user only; CPU and network counters are read with standard Windows calls.'],
        ['Does it change anything in Azure or on-premises?', 'No. The tool is read-only. It sends only read requests to Azure Storage (Get Blob, Get Blob Properties, List Blobs, Get Blob Service Properties) and only reads from Azure Resource Manager, Azure Monitor and Log Analytics. It never uploads, writes, changes or deletes blobs, settings, diagnostic settings, logging or role assignments, and it never writes to the on-premises storage: there it reads only the files you choose, the Windows performance counters and the folder\'s change notifications. Downloads go to memory and are discarded. The only files it writes are its own runs, reports and settings in its data folder. Commands that change Azure settings (for example turning on request logs) are only shown, for your Azure team to run.'],
        ['Which storage services can it test?', 'Azure Blob Storage: standard general-purpose v2 and premium block blob accounts, through a public or a private endpoint. Accounts with a hierarchical namespace (Azure Data Lake Storage) can be tested through their Blob endpoint. An Azure file share can be measured over SMB by entering its UNC path as the on-premises target; the result then describes SMB from this computer. On-premises: a local disk or volume, a mapped drive, an SMB share or NAS, or an NFS mount, with the Windows performance counters of the storage recorded during every test and capture.'],
        ['How is it different from AzCopy or Azure Storage Explorer?', ['Those tools move data; this one only reads and measures how data moves, and explains the result. It uses the same Blob REST read operation as AzCopy (Get Blob), so its parallelism sweep tells you which AzCopy setting to use: ', code('AZCOPY_CONCURRENCY_VALUE'), '. Find the limits and the best settings with this tool, then move the data with AzCopy or your migration tool.']]
      ]],
      ['Running tests', [
        ['Which test should I run first?', 'Start on the Download test page with a few blobs that are already in the container: within a minute it shows the speed and what Azure recorded. For an evaluation, run Bulk retrieval and Concurrent users with representative documents, then the parallelism sweep to find the best setting, and Latency or IOPS when the application reads many small files.'],
        ['How long does a test take?', 'It depends on the data volume and the link. A bulk test with 25 to 50 documents usually takes a few minutes; IOPS tests run for the time you set (30 seconds by default); sweeps run the workload once per setting (2 to 12 settings). Azure Monitor data can be fetched a few minutes after the test, logs up to 15 minutes after.'],
        ['What test data should I use?', 'Blobs that are already in the container and represent real documents, in the sizes users work with. The tool never uploads, so the data has to be in the container already: the documents your application uploads during its own tests are ideal (capture them with an activity capture), or a set copied once by your Azure team with AzCopy or Azure Storage Explorer. On-premises, choose comparable files on the storage, ideally the same documents.'],
        ['Can the application itself be the test?', 'Yes: that is an activity capture (step 5). Testers use the application as usual while you start and stop a capture in the tool, or you enter the time window afterwards. The tool reads what Azure recorded for that window (Azure Monitor metrics and the StorageBlobLogs request logs), filters it to the application by caller IP address, identity or user agent, and reports uploads, downloads, time per file, requests per second, requests in flight, response times and errors. On on-premises storage the tool records, while the capture runs, the Windows counters of the storage and the files the application creates, changes, renames and deletes in its folder.'],
        ['Where does the tool have to run?', 'For an activity capture on Azure, anywhere: it only reads Azure Resource Manager, Azure Monitor and Log Analytics over HTTPS and never connects to the storage account, so the results are the same from any computer with an Azure sign-in (Monitoring Reader on the account, Log Analytics Reader on the workspace). The tool\'s own tests (step 4) do send requests, so run them from the computer whose network path matters: the application server, or an on-premises server for the comparison with today\'s storage. For on-premises storage, on the computer that uses it, normally the application server: Windows counters are per computer. The recorder runs where the tester works.'],
        ['How do I see whether Azure Monitor is on, and which workspace it uses?', 'Sign in and open Azure monitoring set-up: the tool reads every diagnostic setting of the storage account and of its blob, file, queue and table services, and shows which log categories and metrics each one sends, to which Log Analytics workspace (with resource group, region, workspace ID and retention), how many blob request records arrived in the last 24 hours and whether your sign-in can read them. Platform metrics need no setting: Azure always collects them.'],
        ['Do I need the on-premises target?', 'Only to test the storage used today: on its own, or next to Azure to compare. Tool-driven tests need at least one target (Azure, on-premises or both). App-driven tests on Azure need no target (they read Azure Monitor and Log Analytics); an on-premises capture needs only the folder the application works in, entered on the capture page.'],
        ['What does an app-driven test measure?', 'An activity capture records a time window in which your application uses the storage: the storage account, an on-premises folder, or both. Tick the sub-tests the testers do in that window: ' + R.CAP_SUBS.map(function (k) { return R.TC_CAP[k].title; }).join(', ') + '. The report gives one result per ticked sub-test (for example upload throughput and time per file for Bulk upload, documents updated and time per save for Bulk modify, requests in flight and throttling for Concurrent operations), and for every capture also the document operations, activity over time, errors, callers and the Azure Monitor evidence. Tick one sub-test per capture to report each test on its own, or several to cover everything the application does in one window.'],
        ['Does a capture see updates, versions and renames, not only uploads and downloads?', 'Yes. Every request on a document is matched to the operation it belongs to, and the report has a section "Document operations": uploads of new documents, downloads and views, updates (new content, or new properties or metadata), requests on earlier versions or snapshots, renames and deletes, each with its count, documents, time and failures. A save counts as an update when the document was already in the storage account: Azure logged a successful request on it before (by any caller, in the window or the 7 days before), or the save was conditioned on its ETag (If-Match). Blob storage has no rename: applications copy the document to the new name and delete the old one, which the tool pairs up (with a hierarchical namespace it is one Rename request); if the application keeps document names in its own database, a rename changes nothing in Azure Storage. A download and a view are the same request (Get Blob). With blob versioning on, Azure keeps the previous content of every update as a version; the report says whether it is on.'],
        ['How do our application tests map to the sub-tests?', R.DOC_TESTS.map(function (x) { return x[0] + ': ' + R.TC_CAP[x[1]].title + ' (' + x[2] + ')'; }).join('; ') + '. Run each test in its own capture, or several in one capture with the Start and Finish buttons of each lane, so the report marks when each ran.'],
        ['Can I try an app-driven test without the application?', ['Yes. Start a capture here, then run ', code('.\\tools\\Start-AppActivitySimulator.ps1'), ' in another PowerShell window, in the tool\'s folder. It stands in for a document application on the account the tool captures (the subscription, resource group, account and container in Settings, or those you give it): it uploads, downloads, browses, edits, renames and deletes test documents, three users at once, a burst of small requests and requests one at a time, so every sub-test gets activity. It sets the planned numbers, presses Start and Finish for each lane, and prints what the capture should report. Unlike this tool it writes, so it needs Storage Blob Data Contributor (or the account key with -Auth Key); it works only in a folder of its own (appsim/...), asks before it starts, and deletes everything it created at the end. Filter the capture on the user agent DocAppSimulator to count only the simulator. On-premises, ', code('-Target OnPrem -Path <folder>'), ' does the same as file operations in a folder of its own inside that folder (write access to it is enough, no Azure sign-in), and ', code('-Target Both'), ' works on the account and the folder at once.']],
        ['What do I see while a capture runs?', 'Every 30 seconds the page reads what Azure has recorded so far. Each sub-test has a lane: press Start and Finish as the testers begin and end it (the lane fills and shows a timer), and the bars show the requests Azure logged for it, with its figures (files saved, documents read, updated, renamed or deleted, requests per second, response time). Enter the planned number of files or documents to follow how many Azure has recorded. Below are the latest requests (operation, blob, size, time, result, caller), the requests that did not succeed, who made the requests and which ones are left out, Azure Monitor for the whole account, and every call the tool itself made. Requests appear about one to two minutes after they happen, because Azure publishes its request logs with a short delay; the hatched end of each lane marks that period. On-premises storage needs no wait: the counters (reads, writes, latency per I/O, queue length, busy time) and the latest file events show second by second.'],
        ['Does the tool upload, download or connect to the storage account during an app-driven test?', 'No. During an activity capture the application under test makes every request; the tool sends nothing to the storage account. It reads Azure Monitor and Log Analytics (every 30 seconds while the live view is open, and about 3, 7, 13 and 21 minutes after Stop) and checks its clock once against time.windows.com. The live view lists each of these calls and counts the requests the tool sent to Azure Storage (0), and Azure\'s own logs confirm it: they show no request with the tool\'s ID in the window. Azure\'s own services also call the account now and then: the storage resource provider (user agent SRP) reads the account settings, for example when the Azure portal opens the account, and Microsoft Defender for Cloud checks it. New captures leave those requests out and show them separately, so an idle window reads as "no application activity".'],
        ['A sub-test shows no result. Was the data lost?', 'The report says why, per sub-test. "Not carried out": no request of that kind reached the account from the application in the window, and Azure Monitor, which counts every request to the account whatever the logs hold, agrees. "Left out by the filter": Azure logged such requests, but from a caller the filter does not match (the card names it). "Outside the window": the application made them shortly before Start or after Stop (the card gives the times). "Not in the logs": Azure Monitor counted requests that the request logs do not hold (check the diagnostic setting). "Not seen yet": the logs are still arriving. Waiting longer never adds requests that Azure did not receive: start the capture, run the test in the application, and press Stop only when the live view shows its requests.'],
        ['How do I compare on-premises storage with Azure?', 'On Run a test, choose Both: compare: the same test runs on the on-premises storage first, then on Azure, the two runs are tagged together and the bar at the top opens the comparison. Or run the same test type twice (target On-premises, then Azure Blob), tick the on-premises run first in Results & reports (it becomes the baseline) and press Compare selected. The comparison report checks that the runs are like for like (same client, the same files with the same SHA-256 content), puts the throughput and request times side by side, and concludes which is faster and by how much. To compare your application itself, capture the same sub-tests on each storage (an on-premises capture on the application server, an Azure capture), tick both and press Compare selected: the comparison lines them up sub-test by sub-test, each scoped to its own Start and Finish: the time it took, the files, the data and its rate, and each storage\'s response time.'],
        ['Do I have to press Start and Finish for every sub-test?', 'No, they are optional: the capture records everything from Start capture to Stop. Ticking a sub-test decides which results the report gives; Start and Finish mark when it ran. On Azure, the request logs name every operation, so each sub-test gets its own requests even without them; the markers add how long it took. On-premises they matter more: Windows counters see reads and writes, not uploads or saves, so without markers each sub-test is evaluated over the whole window. To compare the application on-premises and on Azure, mark each sub-test (the simulator does it), or capture one sub-test at a time.'],
        ['Should I capture Azure and on-premises storage at the same time?', 'Only if the application really uses both in the same window, for example a hybrid application or a copy job between them: Both records them on one clock. For one application that uses one storage, run one capture per storage with the same sub-tests and compare them with Compare selected: each side then has the server and the network to itself.'],
        ['Access key, SAS or Microsoft Entra ID?', 'Microsoft Entra ID is the best choice: Storage Blob Data Reader on the test container, and no shared secret. Next best is a read-only SAS (read and list) limited to the container with a short expiry. The access key gives full access to the account, although the tool only reads with it; it is also the only way to read Storage Analytics logs. Keys and SAS tokens are kept in memory only.'],
        ['Which permissions are needed?', ['Tests: Storage Blob Data Reader on the container, or a container SAS with read and list (', code('rl'), '). Reading Azure evidence: Monitoring Reader on the storage account for metrics, and Log Analytics Reader on the workspace for StorageBlobLogs. The tool needs no write permission anywhere. Turning request logs on is done by your Azure team with the commands on the Azure monitoring set-up page. On-premises: read access to the folder; the Windows performance counters need no extra rights.']],
        ['Is the Azure side captured automatically?', 'Yes, when you are signed in to Azure. Before a test on Azure the tool checks that the metrics can be read and that request logs are on, and says what is missing (it does not change anything). After the test it reads the Azure Monitor metrics about 3 minutes later and the request logs 5 to 25 minutes later, while the tool is open, and attaches them to the report. Fetch buttons in the report do the same at any time.'],
        ['Can I test from several computers at the same time?', 'Yes. Start the tool on each computer, let iterations start on a UTC minute boundary, and compare the runs; Azure Monitor shows the combined load per minute. The Concurrent users test simulates two or three users from one computer.'],
        ['Can I repeat or schedule a test?', ['Yes. On Run a test, Save this test as a plan keeps the test, its settings and the blobs it reads (never credentials); Load repeats it exactly, and Repeat runs it up to 96 times, minutes apart, as a series tagged together while the page stays open. Without the browser, ', code('Start-StoragePerformanceAnalyzer.ps1 -RunPlan "<plan>" -AcceptDisclaimer'), ' runs a saved plan from Task Scheduler or a pipeline, attaches the Azure evidence (', code('-WaitForEvidence'), '), saves the reports and exits with 0 (targets met), 1 (a target missed or a request failed) or 2 (it could not run). Run unattended next to a plan shows the exact command; the tool never creates scheduled tasks itself.']],
        ['How do I run a proof of concept with it?', 'Open PoC scorecard (step 7): start a plan with the app-driven sub-tests, the tool-driven tests or both, give each test case its acceptance criteria, then link the runs and captures that prove it. Each case shows passed, failed or what is still open, from the same figures as the reports. Export scorecard makes one HTML file with every linked run inside, their SHA-256, the record of who ran them, the findings and a sign-off table.'],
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
        ['Is a difference between two runs real?', 'A comparison report tests it in Is the difference real?: the throughput of the repeats with Welch\'s t-test on their logarithms, and the time per file or request with the Mann-Whitney U test and the Hodges-Lehmann ratio, each with a 95% confidence interval and a p-value. A difference is confirmed when the interval leaves out 1.00x (no change) and p is below 0.05. It needs at least two repeats a side for throughput (three or more narrow the interval) and 8 files or requests a side for times; otherwise the verdict says too few repeats. The distribution chart shows the time of every file in each run.'],
        ['Can I show a report in a meeting?', 'Yes. Present (or the P key) shows a report, a comparison or the PoC scorecard full screen, one section per slide: arrows move, G shows all slides, F switches full screen and Esc goes back. Exported HTML reports have the same Present button. Ctrl+K opens the command palette to jump to any page, run, tag, saved plan or setting.'],
        ['How are on-premises results rated?', 'Latency per I/O, averaged over the I/Os, with Microsoft\'s guidance for Windows storage: up to 5 ms Excellent, 10 ms Good, 20 ms Fair, above that Poor. The average queue length is rated at 1, 2 and 4 I/Os and the busy time at 50, 75 and 90 %. The report then names what set the pace: the Windows file cache, this computer\'s CPU, the network adapter, TCP retransmissions, SMB credit stalls, the storage itself (latency rising with the queue), slow single I/Os, a saturated volume, or headroom left.'],
        ['Is it the same as Performance Monitor?', 'It reads the same counters through the same Windows API (PDH), every second, for the storage behind the folder only: LogicalDisk and PhysicalDisk for a local disk, SMB Client Shares for a share, the network adapter and TCP for network storage, and the file cache, CPU and memory. Each sub-test of a capture gets its own figures, and every report downloads perfmon-counters.csv, which opens in Performance Monitor (View log data), relog and Excel.'],
        ['Standard or premium storage account?', 'Premium block blob accounts give lower and more consistent latency and more small operations per second, at a higher price per GB stored. Standard general-purpose v2 accounts are usually enough for bulk throughput. If small files matter, run the Latency and IOPS tests against both.'],
        ['Will the storage account cope with production load?', 'The readiness card of each report compares the busiest second of the test, and the busiest Azure Monitor minute of the account, with Azure\'s published scalability targets for the account\'s type and region (for a standard account, for example 20,000 or 40,000 requests per second), and the busiest blob with the 3,000 requests per second of a single block blob. Set the expected production load (for example 5 times the test) in Settings > Planning & targets: below 50% of a target is comfortable, 50 to 80% needs watching, above 80% is at risk. Premium block blob accounts have no fixed published target. The card also checks the account\'s configuration: kind, redundancy, minimum TLS, network access and shared key access.'],
        ['How steady was the result?', 'Tests that measure for a minute or more get a Stability over time card: the throughput or request rate of each slice of the test, how much the slices vary (CV), the slowest slice, whether the rate drifted down from the first to the last third, and the share of time at or above the target. Steady paths vary little; a dropping or jumpy rate points at a shared link, throttling or a busy client.']
      ]],
      ['Security and data', [
        ['Does any data leave our network apart from the test traffic?', 'No telemetry is sent anywhere. The tool connects only to the storage account you choose; to Microsoft Entra ID, Azure Resource Manager and Log Analytics when you fetch Azure evidence with your own sign-in (read only); to time.windows.com for the clock check; and, at start-up, to your PowerShell repository when a module has to be installed. The GitHub links on this page open only when you click them.'],
        ['Where are results stored?', ['In the data folder next to the tool (', code('data'), ' by default; ', code('-DataPath'), ' keeps a separate folder per customer). Each run is a folder with run.json, its summary, the last exported report and any Azure evidence. Nothing leaves the computer except the test traffic and the calls listed above.']],
        ['Is it safe to share a report?', 'Reports never contain access keys or SAS signatures. They do contain environment details, such as the computer name, IP addresses, the storage account and the container, so review them before sharing outside your organisation. A report is one HTML file that works offline and prints to PDF.'],
        ['Can someone else on the network open the tool?', 'No. It listens on localhost only, refuses requests with a foreign Host header, and every call needs a token that is new each time the tool starts.'],
        ['Is there a record of who did what?', ['Yes. Every action of the tool (tests started and finished, captures, Azure evidence read, reports and AI packs, plans, notes, tags, deletions and the names of the settings changed) is written to ', code('audit.log'), ' in the data folder with the time and the Windows user; at 5 MB the older entries move to ', code('audit.1.log'), '. It never holds tokens, keys or SAS tokens. Settings > Activity log shows it and exports it as CSV; the PoC scorecard includes the record of its evidence runs, and each AI pack the record of its run.']]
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
        h('li', null, 'This is not a Microsoft product, and it is not owned, published or supported by Microsoft. It is a custom tool that helps Azure customers measure Azure Storage performance, and the on-premises storage they use today, while they plan and run a migration.'),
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

  // =================================================================== command palette (Ctrl+K)
  // Go to any page, setting, run, tag or saved plan, or start an action, by typing a few letters of it.
  const PALETTE_GROUPS = ['Actions', 'Go to', 'Settings', 'Runs', 'Tags', 'Saved plans'];
  function paletteItems() {
    const items = [];
    const add = function (group, title, hint, iconName, run, keys) { items.push({ group: group, title: title, hint: hint || '', icon: iconName, run: run, keys: keys || '' }); };
    const doc = view.querySelector('.report-host .rpt');
    if (doc) add('Actions', 'Present this report', 'Full screen, one section at a time, for a meeting (P)', 'report', function () { R.present(doc, { fullscreen: true }); }, 'slides presentation meeting full screen');
    const runs = S.runs || [];
    if (runs.length) {
      const x = runs[0].summary;
      add('Actions', 'Open the latest report', x.name + ' \u00b7 ' + PL.local(x.startUtc), 'report', function () { location.hash = '#/results/' + encodeURIComponent(x.runId); }, 'newest last recent');
    }
    add('Actions', 'Start a tool-driven test', 'Run a test (step 4)', 'run', function () { location.hash = '#/run'; }, 'new test start bulk throughput latency iops sweep');
    add('Actions', 'Start an app-driven test', 'Activity capture of your application (step 5)', 'recorder', function () { location.hash = '#/capture'; }, 'capture live window application');
    add('Go to', 'Download test', 'Quick test: pick blobs and watch the speed', 'transfer', function () { location.hash = '#/transfer'; });
    add('Go to', 'Overview', 'The evaluation workflow, its steps and recent runs', 'overview', function () { location.hash = '#/overview'; }, 'home start');
    add('Go to', '1 \u00b7 Azure monitoring set-up', 'What Azure records for the account, read-only', 'monitor', function () { location.hash = '#/setup'; }, 'diagnostic settings log analytics workspace metrics');
    add('Go to', '2 \u00b7 Storage targets', 'The Azure container and the on-premises storage', 'storage-account', function () { location.hash = '#/targets'; }, 'connect entra sas key share folder smb nfs nas disk');
    add('Go to', '3 \u00b7 Test files', 'Blobs and files the tests read', 'files', function () { location.hash = '#/data'; }, 'blobs select');
    add('Go to', '4 \u00b7 Run a test', 'Tool-driven tests, presets and saved plans', 'run', function () { location.hash = '#/run'; });
    add('Go to', '5 \u00b7 App-driven tests', 'Activity capture: your application makes the requests', 'recorder', function () { location.hash = '#/capture'; }, 'capture');
    add('Go to', 'Application recorder', 'Time user actions in the application', 'recorder', function () { location.hash = '#/recorder'; });
    add('Go to', '6 \u00b7 Results & reports', 'Search, tag, compare and export runs', 'report', function () { location.hash = '#/results'; }, 'history compare csv trend');
    add('Go to', '7 \u00b7 PoC scorecard', 'Acceptance test cases, evidence and sign-off', 'goal', function () { location.hash = '#/poc'; }, 'proof of concept acceptance');
    if (S.poc) add('Go to', 'PoC scorecard: export and sign-off', 'The scorecard tab: every case, its evidence and the sign-off table', 'goal', function () { location.hash = '#/poc/scorecard'; }, 'scorecard sign-off export');
    add('Go to', 'About', 'Read-only design, disclaimer, security and privacy', 'info', function () { location.hash = '#/about'; }, 'help faq disclaimer');
    add('Settings', 'Settings: engagement', 'Customer, application, project, operator', 'tune', function () { openSettings('engagement'); }, 'customer project name');
    add('Settings', 'Settings: planning and targets', 'Link speed, data to move, production load, acceptance targets', 'tune', function () { openSettings('planning'); }, 'targets link migrate tb load');
    add('Settings', 'Settings: display and sign-in', 'Time zone, Microsoft Entra tenant, stop the server', 'tune', function () { openSettings('general'); }, 'time zone tenant');
    add('Settings', 'Settings: activity log', 'Every action of the tool, with the Windows user', 'tune', function () { openSettings('activity'); }, 'audit log');
    const tags = {};
    runs.forEach(function (r) {
      const x = r.summary, nt = r.notes || {};
      (nt.tags || []).forEach(function (t) { tags[t] = (tags[t] || 0) + 1; });
      add('Runs', x.name || x.runId, R.tcInfo(x).title + ' \u00b7 ' + PL.local(x.startUtc) + (runMeasured(x) ? ' \u00b7 ' + runMeasured(x) : ''), x.kind === 'capture' || x.kind === 'recorder' ? 'recorder' : x.target && x.target.kind === 'fs' ? 'file-share' : 'report',
        function () { location.hash = '#/results/' + encodeURIComponent(x.runId); }, [x.runId, (nt.tags || []).join(' '), nt.verdict || '', runTargetText(x)].join(' '));
    });
    Object.keys(tags).sort().forEach(function (t) {
      add('Tags', 'Runs tagged ' + t, PL.int(tags[t]) + ' run' + (tags[t] === 1 ? '' : 's') + ' on Results & reports', 'report', function () { const f = resFilter(); f.tag = t; try { sessionStorage.setItem(RES_KEY, JSON.stringify(f)); } catch (e) { } location.hash = '#/results'; if (S.page === 'results') route(); }, t);
    });
    (S.plans || []).forEach(function (p) {
      add('Saved plans', 'Load plan: ' + p.name, R.tcInfo({ testCase: p.testCase, plan: { readOnly: true } }).title + ' \u00b7 ' + PL.int(p.items) + ' item(s)', 'run', async function () {
        const doc2 = await api('GET', '/api/plans/' + encodeURIComponent(p.slug));
        planToForm(doc2.plan);
        toast('Plan "' + doc2.name + '" loaded on Run a test', 'ok');
        if (S.page === 'run') route(); else location.hash = '#/run';
      }, p.slug);
    });
    return items;
  }
  // Every word must appear in the item; the title counts most, a match at the start of a word more than one inside it. A
  // step number in front of a title ("7 \u00b7 PoC scorecard") does not hide the start of the name behind it.
  function paletteScore(it, words) {
    const full = it.title.toLowerCase(), bare = full.replace(/^\d+ \u00b7 /, ''), rest = (it.hint + ' ' + it.keys + ' ' + it.group).toLowerCase();
    const inTitle = function (t, w) {
      const i = t.indexOf(w);
      return i === 0 ? 60 : i > 0 && /[\s\u00b7:(/-]/.test(t.charAt(i - 1)) ? 45 : i > 0 ? 25 : -1;
    };
    let score = 0;
    for (const w of words) {
      let best = Math.max(inTitle(bare, w), inTitle(full, w));
      if (best < 0) best = rest.indexOf(w) >= 0 ? 10 : -1;
      if (best < 0) return -1;
      score += best;
    }
    return score - PALETTE_GROUPS.indexOf(it.group);
  }
  function openPalette() {
    if (document.querySelector('.cmdk-back') || R._show) return;
    if (!S.plans) api('GET', '/api/plans').then(function (p) { S.plans = p; }).catch(function () { });
    const all = paletteItems();
    const back = h('div', { class: 'cmdk-back' });
    const input = h('input', { type: 'text', class: 'cmdk-in', placeholder: 'Go to a page, run, tag, plan or setting\u2026', 'aria-label': 'Search pages, runs, plans and settings', autocomplete: 'off', spellcheck: 'false', role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'cmdk-list', 'aria-autocomplete': 'list' });
    const list = h('div', { class: 'cmdk-list', id: 'cmdk-list', role: 'listbox' });
    const box = h('div', { class: 'cmdk', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
      h('div', { class: 'cmdk-h' }, icon('search'), input, h('kbd', null, 'Esc')), list,
      h('div', { class: 'cmdk-foot' }, h('span', null, h('kbd', null, '\u2191'), h('kbd', null, '\u2193'), ' move'), h('span', null, h('kbd', null, 'Enter'), ' open'),
        h('span', { class: 'grow' }), h('span', null, h('kbd', null, 'Ctrl'), h('kbd', null, 'K'), ' this palette \u00b7 ', h('kbd', null, 'P'), ' present a report')));
    back.appendChild(box);
    let shown = [], cur = 0;
    const close = function () { back.remove(); document.removeEventListener('keydown', onKey, true); };
    const pick = function (it) { close(); Promise.resolve(it.run()).catch(function (e) { toast(e.message || String(e), 'bad'); }); };
    const draw = function () {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      if (!words.length) shown = all.filter(function (it) { return it.group !== 'Tags' && it.group !== 'Saved plans'; }).filter(function (it, i, arr) { return it.group !== 'Runs' || arr.filter(function (y) { return y.group === 'Runs'; }).indexOf(it) < 6; });
      else shown = all.map(function (it) { return { it: it, s: paletteScore(it, words) }; }).filter(function (x) { return x.s >= 0; }).sort(function (a, b) { return b.s - a.s; }).slice(0, 40).map(function (x) { return x.it; });
      if (!words.length) shown.sort(function (a, b) { return PALETTE_GROUPS.indexOf(a.group) - PALETTE_GROUPS.indexOf(b.group); });
      cur = Math.min(cur, Math.max(0, shown.length - 1));
      PL.clear(list);
      if (!shown.length) { list.appendChild(h('div', { class: 'cmdk-empty' }, 'Nothing matches "' + input.value + '".')); return; }
      let group = '';
      shown.forEach(function (it, i) {
        if (!words.length && it.group !== group) { group = it.group; list.appendChild(h('div', { class: 'cmdk-g', role: 'presentation' }, group)); }
        const row = h('div', { class: 'cmdk-i' + (i === cur ? ' cur' : ''), role: 'option', id: 'cmdk-o' + i, 'aria-selected': i === cur ? 'true' : 'false' },
          h('span', { class: 'cmdk-ico' }, ico(it.icon, 18)), h('span', { class: 'cmdk-t' }, h('b', null, it.title), it.hint ? h('small', null, it.hint) : null),
          words.length ? h('span', { class: 'cmdk-tag' }, it.group) : null);
        row.addEventListener('mousemove', function () { if (cur !== i) { cur = i; mark(); } });
        row.addEventListener('click', function () { pick(it); });
        list.appendChild(row);
      });
      mark();
    };
    const mark = function () {
      list.querySelectorAll('.cmdk-i').forEach(function (r, i) { r.classList.toggle('cur', i === cur); r.setAttribute('aria-selected', i === cur ? 'true' : 'false'); });
      input.setAttribute('aria-activedescendant', shown.length ? 'cmdk-o' + cur : '');
      const r = list.querySelector('.cmdk-i.cur');
      if (r) r.scrollIntoView({ block: 'nearest' });
    };
    const onKey = function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); cur = Math.min(shown.length - 1, cur + 1); mark(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); cur = Math.max(0, cur - 1); mark(); }
      else if (e.key === 'Enter') { e.preventDefault(); if (shown[cur]) pick(shown[cur]); }
    };
    input.addEventListener('input', function () { cur = 0; draw(); });
    back.addEventListener('mousedown', function (e) { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(back);
    draw();
    input.focus();
  }

  // =================================================================== boot
  async function boot() {
    restoreSel();
    collectRestore();
    document.getElementById('btn-settings').addEventListener('click', function () { openSettings(); });
    document.getElementById('customer-pill').addEventListener('click', function () { openSettings('engagement'); });
    const pal = document.getElementById('btn-palette');
    if (pal) pal.addEventListener('click', openPalette);
    document.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); openPalette(); return; }
      if (document.querySelector('.cmdk-back') || !document.getElementById('modal').hidden) return;
      R.presentKey(e, function () { return view.querySelector('.report-host .rpt'); });
    });
    try {
      const results = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/host'), api('GET', '/api/engine'), api('GET', '/api/targets')]);
      S.settings = results[0] || {}; S.host = results[1] || {}; S.engine = results[2] || {}; S.targets = results[3] || {};
    } catch (e) {
      view.appendChild(h('div', { class: 'card' }, h('h2', null, 'Cannot reach the local engine'), h('p', { class: 'muted' }, e.message + ' - start Start-StoragePerformanceAnalyzer.cmd again and reload this page.')));
      return;
    }
    applyBranding();
    route();
    refreshAzureStatus().then(function () {
      if (S.page === 'overview' || S.page === 'setup' || (S.page === 'transfer' && !S.targets.azure)) route();
      // Step 1's check mark: read the monitoring configuration of the account once in the background (read-only).
      const acct = S.settings.account || (S.targets.azure && S.targets.azure.accountName);
      if (acct && signedIn() && S.page !== 'setup') monitoring(acct).catch(function () { });
    });
    loadRuns().catch(function () { });
    api('GET', '/api/poc').then(function (p) { if (S.poc === undefined) { S.poc = p && Array.isArray(p.cases) ? p : null; renderNavDone(); } }).catch(function () { });
    headerPoll();
    setInterval(headerPoll, 3000);
    setInterval(collectTick, 15000);
    collectTick();
  }
  boot();
})();
