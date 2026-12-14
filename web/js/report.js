/* Azure Storage Performance Analyzer - report renderer (run, application recorder session, comparison).
   Used inside the app and inside the self-contained HTML reports. */
(function (global) {
  'use strict';
  const h = PL.h;
  const R = {};

  R.TC = {
    BULK: { title: 'Bulk retrieval', text: 'Retrieve a representative batch of documents (or 10-20 individual files).' },
    MULTI: { title: 'Concurrent users', text: 'Several users retrieve documents at the same time, including a large document.' },
    // Earlier runs (kept readable): TC1-TC3 were the first test-case codes.
    TC1: { title: 'Bulk upload', text: 'Upload a representative batch of documents (25-50 files of different sizes).' },
    TC2: { title: 'Bulk retrieval', text: 'Retrieve a representative batch of documents (or 10-20 individual files).' },
    TC3: { title: 'Concurrent operations', text: '2-3 users upload and retrieve documents simultaneously, including a large document.' },
    SINGLE: { title: 'Single file', text: 'One selected file transferred repeatedly to show the spread of a single operation.' },
    UPLOAD: { title: 'Upload - on-premises to Azure', text: 'Files chosen on this computer uploaded to Azure Blob Storage with their own names.' },
    DOWNLOAD: { title: 'Download - Azure to on-premises', text: 'Blobs chosen in the container downloaded to a folder on this computer.' },
    THR: { title: 'Throughput - large files', text: 'Large files with high concurrency to find the sustained read/write throughput of the path.' },
    LAT: { title: 'Latency - small objects', text: 'Sequential small-object writes then reads, one request at a time, to measure read/write latency.' },
    IOPS: { title: 'IOPS - small objects', text: 'Concurrent small-object reads and writes for a fixed duration to measure operations per second.' },
    SCALE: { title: 'Parallelism sweep', text: 'The same files transferred once per parallelism setting, to find how many parallel transfers move data fastest on this path.' },
    BLOCK: { title: 'Block size sweep', text: 'Large files uploaded once per block size, to find the block size that uploads fastest on this path.' },
    IOPSCALE: { title: 'IOPS scaling', text: 'Small-object requests once per number of parallel workers, to find how many operations per second the path sustains.' },
    CUSTOM: { title: 'Custom test', text: 'Operator-defined mix of transfers.' }
  };
  // Runs of the read-only edition (plan.readOnly) only read; these texts describe them. Older runs keep the texts above.
  R.TC_RO = {
    BULK: { title: 'Bulk retrieval', text: 'A batch of documents read at the same time, as an application retrieves them (read-only).' },
    MULTI: { title: 'Concurrent users', text: 'Several users read documents at the same time, one of them a large document (read-only).' },
    TC2: { title: 'Bulk retrieval', text: 'A batch of documents read at the same time, as an application retrieves them (read-only).' },
    TC3: { title: 'Concurrent users', text: '2-3 users retrieve documents simultaneously, including a large document (read-only).' },
    SINGLE: { title: 'Single file', text: 'One selected file read repeatedly to show the spread of a single operation (read-only).' },
    DOWNLOAD: { title: 'Download - Azure to on-premises', text: 'Blobs chosen in the container read into memory on this computer and discarded (read-only: nothing is saved).' },
    THR: { title: 'Throughput - large files', text: 'Large files read with high concurrency to find the sustained read throughput of the path (read-only).' },
    LAT: { title: 'Latency - small reads', text: 'Property reads, then small reads of the chosen files, one request at a time, to measure read latency (read-only).' },
    IOPS: { title: 'IOPS - small reads', text: 'Concurrent small reads of the chosen files for a fixed duration to measure read operations per second (read-only).' },
    SCALE: { title: 'Parallelism sweep', text: 'The same files read once per parallelism setting, to find how many parallel downloads read data fastest on this path (read-only).' },
    IOPSCALE: { title: 'IOPS scaling', text: 'Small reads once per number of parallel workers, to find how many read operations per second the path sustains (read-only).' }
  };
  R.OPS = {
    PutBlob: 'Put Blob (single-shot upload)', PutBlock: 'Put Block', PutBlockList: 'Put Block List (commit)', GetBlob: 'Get Blob',
    GetBlobRange: 'Get Blob (ranged)', GetBlobProperties: 'Get Blob Properties', ListBlobs: 'List Blobs', DeleteBlob: 'Delete Blob',
    CopyBlob: 'Copy Blob', CopyBlobFromURL: 'Copy Blob From URL', PutBlobFromURL: 'Put Blob From URL', SnapshotBlob: 'Snapshot Blob', UndeleteBlob: 'Undelete Blob',
    SetBlobMetadata: 'Set Blob Metadata', SetBlobProperties: 'Set Blob Properties', SetBlobTags: 'Set Blob Tags', GetBlobMetadata: 'Get Blob Metadata',
    GetBlobTags: 'Get Blob Tags', GetBlockList: 'Get Block List', GetContainerProperties: 'Get Container Properties', ListContainers: 'List Containers',
    CreatePathFile: 'Create File (Data Lake)', AppendFile: 'Append File (Data Lake)', FlushFile: 'Flush File (Data Lake commit)', ReadFile: 'Read File (Data Lake)', DeleteFile: 'Delete File (Data Lake)', RenamePathFile: 'Rename File (Data Lake)',
    FsWrite: 'File write (write-through)', FsRead: 'File read'
  };
  R.DIR = { upload: 'Upload to Azure Blob', download: 'Download from Azure Blob', write: 'Write to on-premises storage', read: 'Read from on-premises storage' };
  const DIRCOLOR = { upload: '#0f6cbd', download: '#12805a', write: '#5b4bb7', read: '#0e7490' };
  const OPCOLOR = { PutBlob: '#0f6cbd', PutBlock: '#3a96dd', PutBlockList: '#5b4bb7', GetBlob: '#12805a', GetBlobRange: '#2f6f3e', GetBlobProperties: '#8593aa', ListBlobs: '#c98b00', DeleteBlob: '#c8384a', FsWrite: '#5b4bb7', FsRead: '#0e7490' };

  // ---------------------------------------------------------------- helpers
  function tcInfo(run) {
    const k = (run.testCase || '').toUpperCase();
    if (run.kind === 'capture' && R.capSubTests) {
      const subs = R.capSubTests(run);
      if (subs.length === 1) return R.TC_CAP[subs[0]];
      return { title: R.capSubTitle(subs), text: 'Sub-tests: ' + subs.map(function (s) { return R.TC_CAP[s].title; }).join(', ') + '.', focus: 'mixed' };
    }
    if (run.kind === 'capture' || run.kind === 'recorder') return (R.TC_CAP && R.TC_CAP[k]) || { title: run.testCase || 'Application activity', text: '' };
    return (run.plan && run.plan.readOnly && R.TC_RO[k]) || R.TC[k] || { title: run.testCase || 'Test', text: run.description || '' };
  }
  // The display name of a test-case code of an app-driven test (attempts and events carry only the code).
  function appCase(code) { const x = R.TC_CAP && R.TC_CAP[String(code || '').toUpperCase()]; return x ? x.title : (code || ''); }
  function opLabel(op) { return R.OPS[op] || op; }
  function dirLabel(d) { return R.DIR[d] || d; }
  function ico(name, size, title) { return window.PLI ? PLI.img(name, size, title) : null; }
  R.ico = ico;
  function chart(fn, opts, cls) {
    const el = h('div', { class: 'rpt-chart ' + (cls || '') });
    const draw = function () { fn(el, opts); };
    draw.el = el;
    R._charts.push(draw);
    return el;
  }
  function section(num, title, sub, iconName) {
    const n = String(++R._secNo);
    const sec = h('section', { class: 'rpt-section' });
    sec.appendChild(h('div', { class: 'rpt-section-h' }, h('span', { class: 'rpt-num' }, n), h('div', null, h('h2', null, iconName ? ico(iconName, 22) : null, title), sub ? h('p', { class: 'rpt-sub' }, sub) : null)));
    return sec;
  }
  R._secNo = 0;
  // Activity log actions (data/audit.log), as the Settings tab and the scorecard name them.
  R.AUDIT_LABELS = {
    'tool.start': 'Tool started', 'tool.stop': 'Tool stopped', 'azure.signin': 'Azure sign-in', 'azure.inspect': 'Account read',
    'target.connect': 'Target connected', 'target.clear': 'Target cleared', 'run.start': 'Test started', 'run.end': 'Test finished',
    'run.cancel': 'Test cancelled', 'run.delete': 'Run deleted', 'capture.start': 'Capture started', 'capture.stop': 'Capture saved',
    'capture.discard': 'Capture discarded', 'capture.create': 'Capture of a window', 'recorder.start': 'Recorder started',
    'recorder.stop': 'Recorder saved', 'recorder.discard': 'Recorder discarded', 'evidence.request': 'Azure evidence',
    'evidence.import': 'Evidence imported', 'evidence.clear': 'Evidence cleared', 'notes.save': 'Notes saved', 'tags.bulk': 'Tags changed',
    'report.build': 'Report', 'report.compare': 'Comparison report', 'report.scorecard': 'PoC scorecard', 'aipack.build': 'AI pack',
    'aipack.download': 'AI pack downloaded', 'poc.save': 'PoC plan saved', 'poc.delete': 'PoC plan deleted', 'plan.save': 'Plan saved',
    'plan.delete': 'Plan deleted', 'settings.save': 'Settings saved', 'headless.start': 'Unattended start', 'headless.end': 'Unattended end'
  };
  function card(title, body, extra) {
    return h('div', { class: 'rpt-card' + (extra ? ' ' + extra : '') }, title ? h('h3', null, title) : null, body);
  }
  function kpi(label, value, sub, tone) {
    return h('div', { class: 'rpt-kpi' + (tone ? ' ' + tone : '') }, h('div', { class: 'rpt-kpi-l' }, label), h('div', { class: 'rpt-kpi-v' }, value), sub ? h('div', { class: 'rpt-kpi-s' }, sub) : null);
  }
  function badge(text, tone) { return h('span', { class: 'rpt-badge ' + (tone || '') }, text); }
  function kv(rows) {
    return h('dl', { class: 'rpt-kv' }, rows.filter(function (r) { return r && r[1] !== undefined && r[1] !== null && r[1] !== ''; }).map(function (r) {
      return [h('dt', null, r[0]), h('dd', null, r[1])];
    }));
  }
  function note(text, tone) { return h('div', { class: 'rpt-note ' + (tone || '') }, text); }
  // Lay KPI tiles out in balanced rows (e.g. 7 tiles -> 4 + 3 instead of 5 + 2).
  function balance(grid, maxCols) {
    const n = grid.children.length, mx = maxCols || 5;
    if (!n) return grid;
    const cols = n <= mx ? n : Math.ceil(n / Math.ceil(n / mx));
    grid.classList.add('bal');
    grid.style.setProperty('--cols', String(cols));
    return grid;
  }
  // Axis labels get the decimals of the tick step; tooltips get a precision that suits the value.
  function fmtAuto(v, dec) {
    if (dec !== undefined) return PL.num(v, dec);
    const a = Math.abs(v);
    return PL.num(v, a >= 100 ? 0 : a >= 10 ? 1 : a >= 0.1 ? 2 : 3);
  }
  function msAxis(v, dec) { return PL.num(v, dec !== undefined ? dec : (Math.abs(v) >= 10 ? 0 : 1)) + ' ms'; }
  // Tick labels of a time axis: "500 ms", "1 s", "1.5 s", then minutes.
  function msTick(v) {
    if (v < 1000) return PL.num(v, v < 10 && Math.abs(v - Math.round(v)) > 1e-9 ? 1 : 0) + ' ms';
    if (v < 60000) { const sec = v / 1000; return PL.num(sec, Math.abs(sec - Math.round(sec)) < 1e-9 ? 0 : 1) + ' s'; }
    return PL.ms(v);
  }
  function tlsLabel(s) {
    if (!s) return '';
    const m = /^Tls(1(\d))?$/i.exec(String(s));
    return m ? 'TLS 1.' + (m[2] || '0') : String(s);
  }
  function code(text, label) {
    const lines = String(text).split('\n').map(function (l) { return h('span', { class: 'ln' }, l); });
    const pre = h('pre', { class: 'rpt-code' }, h('code', null, lines));
    const copy = h('button', { type: 'button', class: 'rpt-copy no-print' }, 'Copy');
    copy.addEventListener('click', function () {
      const done = function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { copy.textContent = 'Select + Ctrl+C'; });
      else copy.textContent = 'Select + Ctrl+C';
    });
    return h('div', { class: 'rpt-codebox' }, h('div', { class: 'rpt-codebox-h' }, h('span', null, label || ''), copy), pre);
  }

  function table(columns, rows, opts) {
    opts = opts || {};
    const limit = opts.limit || 0;
    let sortCol = -1, sortDir = 1, showAll = !limit || rows.length <= limit;
    const wrap = h('div', { class: 'rpt-table-wrap' });
    const render = function () {
      PL.clear(wrap);
      let data = rows.slice();
      if (sortCol >= 0) {
        const c = columns[sortCol];
        const key = c.sort || c.value;
        data.sort(function (a, b) { const x = key(a), y = key(b); return (x > y ? 1 : x < y ? -1 : 0) * sortDir; });
      }
      const visible = showAll ? data : data.slice(0, limit);
      const t = h('table', { class: 'rpt-table' + (opts.compact ? ' compact' : '') });
      const tr = h('tr');
      columns.forEach(function (c, i) {
        const th = h('th', { class: (c.num ? 'num' : '') + (sortCol === i ? ' sorted' : ''), title: c.title || null }, c.label);
        if (opts.sortable !== false) th.addEventListener('click', function () { if (sortCol === i) sortDir = -sortDir; else { sortCol = i; sortDir = 1; } render(); });
        tr.appendChild(th);
      });
      t.appendChild(h('thead', null, tr));
      const tb = h('tbody');
      visible.forEach(function (r) {
        const row = h('tr', { class: opts.rowClass ? opts.rowClass(r) : null });
        columns.forEach(function (c) {
          const v = c.render ? c.render(r) : c.value(r);
          row.appendChild(h('td', { class: (c.num ? 'num' : '') + (c.cls ? ' ' + c.cls : '') }, v === null || v === undefined || v === '' ? '-' : v));
        });
        tb.appendChild(row);
      });
      t.appendChild(tb);
      wrap.appendChild(t);
      if (!showAll) {
        wrap.appendChild(h('button', { class: 'rpt-more no-print', type: 'button', onclick: function () { showAll = true; render(); } }, 'Show all ' + rows.length + ' rows'));
        wrap.appendChild(h('div', { class: 'print-only rpt-small' }, 'First ' + limit + ' of ' + rows.length + ' rows shown; the complete data is in the CSV/JSON downloads.'));
      }
    };
    render();
    return wrap;
  }

  function rateSeries(samples, keys, windowMs) {
    const out = [];
    let j = 0;
    for (let i = 1; i < samples.length; i++) {
      while (j < i - 1 && samples[i].t - samples[j + 1].t >= windowMs) j++;
      const dt = samples[i].t - samples[j].t;
      if (dt <= 0) continue;
      let dv = 0;
      keys.forEach(function (k) { dv += (samples[i][k] || 0) - (samples[j][k] || 0); });
      out.push([samples[i].t - dt / 2, dv / PL.MiB / (dt / 1000)]);
    }
    return out;
  }

  // Time-series charts: zoom to the measurement windows when long idle phases (alignment wait, clean-up) would squash them.
  function zoomDomain(d) {
    if (!d.windows.length || d.samples.length < 2) return null;
    const first = d.windows[0].t0, last = d.windows[d.windows.length - 1].t1;
    const end = d.samples[d.samples.length - 1].t;
    const span = Math.max(1000, last - first);
    const pad = Math.max(1500, span * 0.08);
    const lo = Math.max(0, first - pad), hi = Math.min(end, last + pad);
    if (lo < Math.max(2000, span * 0.25) && end - hi < Math.max(2000, span * 0.25)) return null;
    return { min: lo, max: hi, after: Math.max(0, end - hi) };
  }

  function datasetFingerprint(files) {
    const keys = files.filter(function (f) { return f.direction === 'upload' || f.direction === 'write'; })
      .map(function (f) { return (f.sha256 || f.name) + ':' + f.bytes; });
    if (!keys.length) return null;
    const uniq = Array.from(new Set(keys)).sort();
    let hsh = 2166136261;
    const s = uniq.join('|');
    for (let i = 0; i < s.length; i++) { hsh ^= s.charCodeAt(i); hsh = Math.imul(hsh, 16777619) >>> 0; }
    return { files: uniq.length, id: ('00000000' + hsh.toString(16)).slice(-8) };
  }

  R.derive = function (run) {
    const d = {};
    d.files = run.files || [];
    d.ops = run.ops || [];
    d.samples = run.samples || [];
    d.windows = run.windows || [];
    d.stats = run.stats || {};
    // Latency and IOPS tests have no files: a read that failed for good is a failed attempt that was not retried.
    d.opsFailed = run.kind !== 'capture' && (run.mode === 'latency' || run.mode === 'iops') ? PL.sum(d.stats.operations || [], function (o) { return Math.max(0, (o.failed || 0) - (o.retried || 0)); }) : 0;
    d.t0 = Date.parse((run.measurement && run.measurement.anchorUtc) || run.startUtc);
    d.abs = function (ms) { return d.t0 + ms; };
    d.measured = d.ops.filter(function (o) { return o.phase === 'measure'; });
    d.isFs = run.target && run.target.kind === 'fs';
    d.opsByType = PL.groupBy(d.measured, function (o) { return o.op; });
    d.dirs = d.stats.directions || [];
    d.fingerprint = datasetFingerprint(d.files);
    const ops = d.stats.operations || [];
    d.mainOps = ops.filter(function (o) { return ['PutBlob', 'PutBlock', 'GetBlob', 'GetBlobRange', 'FsWrite', 'FsRead', 'PutBlockList'].indexOf(o.op) >= 0; });
    return d;
  };

  // ---------------------------------------------------------------- branding
  function msLogo(size) {
    const s = size || 18, g = Math.round(s * 0.08), q = (s - g) / 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', s); svg.setAttribute('height', s); svg.setAttribute('viewBox', '0 0 ' + s + ' ' + s); svg.setAttribute('aria-label', 'Microsoft');
    [['#f25022', 0, 0], ['#7fba00', q + g, 0], ['#00a4ef', 0, q + g], ['#ffb900', q + g, q + g]].forEach(function (c) {
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', c[1]); r.setAttribute('y', c[2]); r.setAttribute('width', q); r.setAttribute('height', q); r.setAttribute('fill', c[0]);
      svg.appendChild(r);
    });
    return svg;
  }
  R.msLogo = msLogo;

  function cover(opts) {
    return h('header', { class: 'rpt-cover' },
      h('div', { class: 'rpt-cover-top' },
        h('div', { class: 'rpt-brand' }, h('span', { class: 'rpt-brand-mark' }, ico('logo', 30)), h('span', null, 'Azure Storage Performance Analyzer')),
        h('div', { class: 'rpt-brand-r' }, opts.customer ? h('span', { class: 'rpt-pill' }, opts.customer) : null)),
      h('div', { class: 'rpt-eyebrow' }, opts.eyebrow),
      h('h1', null, opts.title),
      opts.subtitle ? h('p', { class: 'rpt-lead' }, opts.subtitle) : null,
      balance(h('div', { class: 'rpt-cover-meta' }, opts.meta.map(function (m) { return h('div', null, h('span', null, m[0]), h('b', null, m[1])); })), 4),
      h('div', { class: 'rpt-cover-foot' }, h('span', null, 'Generated ' + PL.utc(opts.generated || new Date().toISOString())), h('span', null, 'Solution developed by Zahir Hussain Shah')));
  }

  function footer(data) {
    return h('footer', { class: 'rpt-footer' },
      h('div', null, h('b', null, 'Azure Storage Performance Analyzer'), ' v' + ((data && data.toolVersion) || '1.0.0') + ' \u00b7 Solution developed by Zahir Hussain Shah, Sr. Cloud & AI Solution Engineer, Microsoft Qatar'),
      h('div', null, 'Not a Microsoft product; provided as is. Results describe this client, its network path and the time of the test.'));
  }

  // ---------------------------------------------------------------- plain-language assessment
  // One rating scale for every check. The "How to read this report" block prints the same rules, so a reader can see why.
  const RATING = {
    excellent: { label: 'Excellent', cls: 'r-ex', text: 'Clearly better than the target or the rule of thumb.' },
    good: { label: 'Good', cls: 'r-good', text: 'Meets the target or the rule of thumb.' },
    fair: { label: 'Fair', cls: 'r-fair', text: 'Close to the limit: worth a look.' },
    poor: { label: 'Poor', cls: 'r-poor', text: 'Misses the target, or needs action.' },
    na: { label: 'Not rated', cls: 'r-na', text: 'Nothing to rate against: add a target or the link speed in Settings.' }
  };
  const RULES = [
    ['Throughput', 'Against your target when one is set: 120% of it or more is Excellent, 100% Good, 80% Fair, less Poor. Without a target, against the link speed in Settings: 70% of the link or more Excellent, 40% Good, 15% Fair.'],
    ['Network round trip', 'TCP connect time to the storage endpoint: up to 10 ms Excellent, 30 ms Good, 80 ms Fair, more Poor.'],
    ['Request latency', 'Typical (p50) time of one small request, or the p95 target when one is set: up to 20 ms Excellent, 50 ms Good, 100 ms Fair, more Poor.'],
    ['Reliability', 'No failed requests or retries Excellent; retries that recovered Good; throttling (HTTP 503/500) Fair; failed transfers Poor.'],
    ['Data integrity', 'Every file verified end to end Excellent; only some files compared Good; any mismatch Poor; nothing to compare with (no sha256 metadata on the blobs) Not rated.'],
    ['Stability', 'Spread of repeated runs (CV): up to 10% Excellent, 20% Good, 35% Fair, more Poor.'],
    ['Client capacity', 'Machine CPU at 90% or more for a quarter of the test means this computer may have been the limit (Poor).']
  ];
  const GLOSSARY = [
    ['MiB/s and Mbit/s', 'Throughput: data moved per second. 1 MiB/s is about 8.4 Mbit/s; network links are usually quoted in Mbit/s or Gbit/s.'],
    ['Aggregate throughput', 'All successful bytes divided by the time from the first transfer starting to the last one finishing.'],
    ['p50, p95, p99', 'Percentiles. p50 is the typical (median) value; p95 means 1 in 20 were slower; p99 means 1 in 100 were slower.'],
    ['Latency', 'Time for one request, from sending it to receiving the last byte of the answer.'],
    ['Time to first byte', 'For downloads: time until the first data arrived. It shows the round trip and service time, without the transfer itself.'],
    ['Server time and end-to-end', 'Azure Storage logs how long it worked on a request (server) and how long the request took at its front end (end-to-end). The rest is the network and this computer.'],
    ['Throttling', 'Azure Storage answering HTTP 503 or 500 to slow a caller down. The tool retries these with back-off.'],
    ['Parallel transfers', 'Files in flight at the same time. More parallel transfers usually move data faster over long or busy links, up to a point.'],
    ['Iteration', 'One repetition of the workload. A sweep runs one iteration per setting.'],
    ['Measurement window', 'The timed part of the test, without preparation, warm-up and clean-up.'],
    ['CV', 'Coefficient of variation: standard deviation divided by the mean. Low means repeated runs agree.']
  ];
  const VERB = { upload: 'Uploaded', download: 'Downloaded', write: 'Wrote', read: 'Read' };
  function rateChip(level, title) {
    const r = RATING[level] || RATING.na;
    return h('span', { class: 'rpt-rate ' + r.cls, title: title || r.text }, r.label);
  }
  R.rateChip = rateChip;
  function toneCls(tone) { return tone === 'ok' ? 'r-good' : tone === 'warn' ? 'r-fair' : tone === 'bad' ? 'r-poor' : tone === 'info' ? 'r-info' : 'r-na'; }
  // Higher-is-better ratio against a target (1 = exactly on target).
  function rateRatio(x) { return !(x > 0) ? 'poor' : x >= 1.2 ? 'excellent' : x >= 1 ? 'good' : x >= 0.8 ? 'fair' : 'poor'; }
  // Lower-is-better value against the limits for Excellent, Good and Fair.
  function rateBelow(v, lim) { return v === null || v === undefined || isNaN(v) ? 'na' : v <= lim[0] ? 'excellent' : v <= lim[1] ? 'good' : v <= lim[2] ? 'fair' : 'poor'; }
  function longDur(sec) {
    if (!(sec > 0) || !isFinite(sec)) return '-';
    if (sec < 90) return PL.num(sec, 0) + ' seconds';
    if (sec < 5400) return PL.num(sec / 60, 0) + ' minutes';
    if (sec < 172800) return PL.num(sec / 3600, sec < 36000 ? 1 : 0) + ' hours';
    return PL.num(sec / 86400, sec < 864000 ? 1 : 0) + ' days';
  }
  function tbText(tb) { return tb >= 1 ? PL.num(tb, tb % 1 === 0 || tb >= 100 ? 0 : tb >= 10 ? 1 : 2) + ' TB' : PL.num(tb * 1000, 0) + ' GB'; }
  function secondsFor(tb, mibps) { return mibps > 0 ? tb * 1e12 / (mibps * PL.MiB) : NaN; }
  R.longDur = longDur; R.tbText = tbText; R.secondsFor = secondsFor;

  // Where the time of the measured requests went, from the Azure request logs joined on the client request ID.
  function timeSplit(bundle, d) {
    const src = logSource(bundle);
    const rows = PL.logRows(src.doc);
    if (!rows.length) return null;
    const by = {};
    rows.forEach(function (r) { if (r.ClientRequestId) by[r.ClientRequestId] = r; });
    let client = 0, server = 0, n = 0;
    d.measured.forEach(function (o) {
      const r = o.crid && o.status >= 200 && o.status < 300 ? by[o.crid] : null;
      if (!r || !(o.ms > 0)) return;
      const s = Number(r.ServerLatencyMs);
      if (isNaN(s)) return;
      client += o.ms; server += Math.min(s, o.ms); n++;
    });
    if (!n) return null;
    return { n: n, serverPct: 100 * server / client, outsidePct: 100 * (client - server) / client, serverMean: server / n, clientMean: client / n, source: src.name };
  }

  // A sweep runs one iteration per setting. Its shape decides the advice:
  //   flat    - the smallest setting already gets 80% (block size: 90%) of the best: the setting is not what limits the result
  //   rising  - the highest setting is the best and still 15% above the one before: the limit was not reached
  //   peak    - a middle setting is best and the highest falls below 90% of it: too much hurts
  //   knee    - grows, then levels off: the smallest setting with 90% of the best is enough
  function sweepInfo(run, d) {
    const p = run.plan || {};
    if (!p.sweep) return null;
    const iops = run.mode === 'iops';
    const its = (d.stats.iterations || []).filter(function (x) { return x.sweepValue !== null && x.sweepValue !== undefined; }).slice().sort(function (a, b) { return a.sweepValue - b.sweepValue; });
    if (its.length < 2) return null;
    const metric = function (x) { return (iops ? x.opsPerSec : x.mibps) || 0; };
    let best = its[0];
    its.forEach(function (x) { if (metric(x) > metric(best)) best = x; });
    const max = metric(best);
    const block = p.sweep === 'blockSize';
    const first = its[0], last = its[its.length - 1], prev = its[its.length - 2];
    const flat = metric(first) >= (block ? 0.9 : 0.8) * max;
    const rising = !flat && last === best && metric(prev) > 0 && metric(last) >= 1.15 * metric(prev);
    const declines = !flat && last !== best && metric(last) < 0.9 * max;
    const knee = block || rising ? best : (its.find(function (x) { return metric(x) >= 0.9 * max; }) || best);
    const one = iops ? 'parallel worker' : 'parallel transfer';
    const label = function (x) { return block ? PL.num(x.sweepValue, x.sweepValue < 1 ? 2 : 0) + ' MiB' : PL.int(x.sweepValue); };
    const sw = {
      kind: p.sweep, iops: iops, block: block, its: its, metric: metric, best: best, knee: knee, max: max, first: first, last: last,
      flat: flat, rising: rising, declines: declines, pattern: flat ? 'flat' : rising ? 'rising' : declines ? 'peak' : 'knee',
      unit: iops ? 'ops/s' : 'MiB/s', fmt: iops ? function (v) { return PL.num(v, 0) + ' ops/s'; } : PL.mibps,
      label: label, what: block ? 'block size' : one + 's',
      setting: function (x) { return block ? label(x) + ' blocks' : label(x) + ' ' + (x.sweepValue === 1 ? one : one + 's'); },
      capped: !block && its.some(function (x) { return x.workers && x.workers < x.sweepValue; })
    };
    const spread = function () { const lo = Math.min.apply(null, its.map(metric)); return max > 0 ? 100 * (max - lo) / max : 0; };
    sw.spread = spread();
    const range = sw.setting(first) + ' to ' + sw.setting(last);
    const what = iops ? 'Operations per second' : 'Throughput';
    const lifted = knee !== first ? (iops ? 'Operations per second' : 'Throughput') + ' rose from ' + sw.fmt(metric(first)) + ' with ' + sw.setting(first) + ' to about ' + sw.fmt(metric(knee)) + ' with ' + sw.setting(knee) + ', then stayed level up to ' + sw.setting(last) : '';
    const parts = [];
    if (flat && block) parts.push('Every block size from ' + label(first) + ' to ' + label(last) + ' uploaded at about ' + sw.fmt(max) + ' (' + (sw.spread < 1 ? 'less than 1% apart' : 'within ' + PL.pct(sw.spread, 0) + ' of each other') + '), so the block size makes no difference on this path: its bandwidth, not the size of each request, limits uploads.');
    else if (flat && iops) parts.push((lifted || 'Operations per second stayed at about ' + sw.fmt(max) + ' from ' + range) + ': beyond that, more workers did not raise the rate, so the service or the network path limits it.');
    else if (flat) parts.push((lifted || 'Throughput stayed at about ' + sw.fmt(max) + ' from ' + range) + ' (at most ' + PL.mbps(PL.toMbps(max)) + '): ' + (lifted ? 'beyond ' + label(knee) + ', more' : 'more') + ' parallel transfers did not move data faster.');
    else {
      parts.push(what + ' went from ' + sw.fmt(metric(first)) + ' with ' + sw.setting(first) + ' to ' + sw.fmt(max) + ' with ' + sw.setting(best) + '.');
      if (rising) parts.push('It was still rising at the highest setting (+' + PL.num(100 * (metric(last) / metric(prev) - 1), 0) + '% over ' + sw.setting(prev) + '), so the limit was not reached: repeat with higher settings, for example ' + PL.int(last.sweepValue * 2) + ' and ' + PL.int(last.sweepValue * 4) + '.');
      else if (knee !== best) parts.push('Already with ' + sw.setting(knee) + ' it reached ' + sw.fmt(metric(knee)) + ' (' + PL.pct(100 * metric(knee) / max, 0) + ' of the best), so going further adds little.');
      if (declines) parts.push('Beyond ' + sw.setting(best) + ' it fell again (to ' + sw.fmt(metric(last)) + ' with ' + sw.setting(last) + '): ' + (block ? 'larger blocks' : 'more ' + sw.what) + ' then compete for the same link or service.');
    }
    if (sw.capped) parts.push('Fewer files than the setting were selected for some levels, so those levels ran fewer transfers at once (see the Running column).');
    sw.insight = parts.join(' ');
    return sw;
  }
  R.sweepInfo = sweepInfo;

  R.assess = function (bundle, dIn) {
    const run = bundle.run, d = dIn || R.derive(run), st = d.stats, p = run.probe || {}, plan = run.plan || {};
    const tgt = plan.targets || {}, pl = plan.planning || {}, linkMbps = pl.linkMbps || 0;
    const A = { run: run, d: d, bundle: bundle, cards: [], points: [], recs: [], targets: [], estimate: null };
    const sw = A.sweep = sweepInfo(run, d);
    A.kind = run.mode === 'files' ? (sw ? 'sweep' : 'files') : run.mode === 'iops' ? (sw ? 'sweep' : 'iops') : 'latency';
    A.split = d.isFs ? null : timeSplit(bundle, d);
    const tcp = PL.dist(p.tcpMs || []), rtt = tcp ? tcp.min : NaN;
    const cpu = cpuLoad(d);
    const failed = st.filesFailed || 0, lost = d.opsFailed || 0, errs = st.requestErrors || 0, retr = st.retries || 0, thr = st.throttled || 0;
    const where = d.isFs ? (run.target.label || 'on-premises storage') : 'Azure Blob Storage';
    const client = (run.environment && run.environment.computerName) || 'this computer';
    const isTarget = function (dir) { return dir === 'upload' || dir === 'write' ? tgt.uploadMiBps : tgt.downloadMiBps; };
    const rateCard = function (label, rate, sub, dir) {
      let level = 'na', why = 'Add a throughput target or the link speed in Settings to rate this.';
      const t = isTarget(dir);
      if (t) {
        level = rateRatio(rate / t);
        why = PL.pct(100 * rate / t, 0) + ' of the ' + PL.mibps(t) + ' target.';
        A.targets.push({ name: dirLabel(dir) + ' throughput', target: 'at least ' + PL.mibps(t), actual: PL.mibps(rate), met: rate >= t });
      } else if (linkMbps) {
        const u = 100 * PL.toMbps(rate) / linkMbps;
        level = u >= 70 ? 'excellent' : u >= 40 ? 'good' : u >= 15 ? 'fair' : 'poor';
        why = PL.pct(u, 0) + ' of the ' + PL.num(linkMbps, 0) + ' Mbit/s link to Azure.';
      }
      A.cards.push({ label: label, value: PL.mibps(rate), sub: sub, rating: level, why: why, icon: 'gauge' });
    };
    const mainDir = d.dirs.find(function (x) { return x.direction === 'upload' || x.direction === 'write'; }) || d.dirs[0];

    // ---- headline numbers and cards per kind of test
    let title = '';
    if (A.kind === 'sweep') {
      const dir = mainDir ? mainDir.direction : 'upload';
      const anyBlock = sw.block && sw.flat, kv = sw.metric(sw.knee);
      A.cards.push({
        label: 'Recommended setting', icon: 'tune', value: anyBlock ? 'Any block size' : sw.setting(sw.knee),
        sub: anyBlock ? (sw.spread < 1 ? 'less than 1% apart' : 'all within ' + PL.pct(sw.spread, 0) + ' of each other') : sw.fmt(kv) + (sw.knee !== sw.best ? ' \u00b7 ' + PL.pct(100 * kv / sw.max, 0) + ' of the best' : ' \u00b7 the fastest setting'),
        chip: sw.rising ? { text: 'Use at least', cls: 'r-info' } : { text: 'Use this', cls: 'r-ex' },
        why: anyBlock ? 'The block size does not change the upload speed on this path, so the default (8 MiB) is fine.' : sw.block ? 'The block size that uploaded fastest.'
          : sw.rising ? 'The highest setting tested, and the result was still rising: test higher settings to find the limit.'
          : sw.flat ? 'Where the plateau starts: more did not go faster.' : 'The smallest setting that reaches at least 90% of the best result.'
      });
      if (sw.iops) {
        let level = 'na', why = 'Add an IOPS target in Settings to rate this.';
        if (tgt.iopsMin) { level = rateRatio(sw.max / tgt.iopsMin); why = PL.pct(100 * sw.max / tgt.iopsMin, 0) + ' of the ' + PL.int(tgt.iopsMin) + ' ops/s target.'; A.targets.push({ name: 'Operations per second', target: 'at least ' + PL.int(tgt.iopsMin), actual: PL.num(sw.max, 0), met: sw.max >= tgt.iopsMin }); }
        A.cards.push({ label: 'Best result', icon: 'ops', value: sw.fmt(sw.max), sub: 'with ' + sw.setting(sw.best), rating: level, why: why });
        const lk = sw.knee.opMs;
        if (lk) {
          let lv, lwhy;
          if (tgt.latencyP95Ms) {
            lv = rateRatio(tgt.latencyP95Ms / lk.p95); lwhy = 'p95 ' + PL.ms(lk.p95) + ' against the ' + PL.ms(tgt.latencyP95Ms) + ' target.';
            A.targets.push({ name: 'Request latency p95 with ' + sw.setting(sw.knee), target: 'at most ' + PL.ms(tgt.latencyP95Ms), actual: PL.ms(lk.p95), met: lk.p95 <= tgt.latencyP95Ms });
          } else { lv = rateBelow(lk.p50, [20, 50, 100]); lwhy = 'Typical request ' + PL.ms(lk.p50) + '; up to 50 ms is Good for a single small request.'; }
          A.cards.push({ label: 'Latency at that setting', icon: 'stopwatch', value: PL.ms(lk.p50) + ' typical', sub: 'p95 ' + PL.ms(lk.p95) + ' \u00b7 p99 ' + PL.ms(lk.p99), rating: lv, why: lwhy });
        }
      } else rateCard('Best result', sw.max, 'with ' + sw.setting(sw.best) + ' \u00b7 ' + PL.mbps(PL.toMbps(sw.max)), dir);
      const about = sw.fmt(sw.max);
      title = anyBlock ? 'Block size makes no difference: about ' + about + ' at every size'
        : sw.block ? 'Fastest with ' + sw.setting(sw.best) + ': ' + about
        : sw.rising ? 'Still rising at ' + sw.setting(sw.best) + ': ' + about
        : sw.flat && sw.knee === sw.first ? (sw.iops ? 'More workers do not help: about ' : 'More parallel transfers do not help: about ') + about + ' at every setting'
        : sw.pattern === 'peak' ? 'Best at ' + sw.setting(sw.best) + ' (' + about + '), lower beyond it'
        : 'Levels off at ' + sw.setting(sw.knee) + ': ' + sw.fmt(kv) + (sw.knee !== sw.best ? ' (best ' + about + ')' : '');
    } else if (A.kind === 'files') {
      d.dirs.forEach(function (ds) { rateCard(dirLabel(ds.direction), ds.mibps, PL.mbps(ds.mbps) + ' \u00b7 ' + PL.bytes(ds.bytes) + ' in ' + PL.dur(ds.windowMs), ds.direction); });
      title = d.dirs.length === 1 ? (VERB[d.dirs[0].direction] || 'Moved') + ' ' + PL.int(d.dirs[0].ok) + ' file' + (d.dirs[0].ok === 1 ? '' : 's') + ' (' + PL.bytes(d.dirs[0].bytes) + ') at ' + PL.mibps(d.dirs[0].mibps)
        : d.dirs.length ? d.dirs.map(function (ds) { return (VERB[ds.direction] || ds.direction) + ' ' + PL.mibps(ds.mibps); }).join(' \u00b7 ') : 'No transfer completed';
    } else {
      if (run.mode === 'iops') {
        let level = 'na', why = 'Add an IOPS target in Settings to rate this.';
        if (tgt.iopsMin) { level = rateRatio(st.opsPerSec / tgt.iopsMin); why = PL.pct(100 * st.opsPerSec / tgt.iopsMin, 0) + ' of the ' + PL.int(tgt.iopsMin) + ' ops/s target.'; A.targets.push({ name: 'Operations per second', target: 'at least ' + PL.int(tgt.iopsMin), actual: PL.num(st.opsPerSec, 0), met: st.opsPerSec >= tgt.iopsMin }); }
        A.cards.push({ label: 'Operations per second', icon: 'ops', value: PL.num(st.opsPerSec, 0) + ' ops/s', sub: (plan.concurrency || '') + ' parallel workers \u00b7 ' + PL.bytes(plan.objectBytes) + ' objects', rating: level, why: why });
        title = PL.num(st.opsPerSec, 0) + ' operations per second with ' + (plan.concurrency || '?') + ' parallel workers';
      }
      const mainOps = (st.operations || []).filter(function (o) { return o.ms && ['PutBlob', 'GetBlob', 'FsWrite', 'FsRead'].indexOf(o.op) >= 0; });
      mainOps.forEach(function (o) {
        let level, why;
        if (tgt.latencyP95Ms) {
          level = rateRatio(tgt.latencyP95Ms / o.ms.p95);
          why = 'p95 ' + PL.ms(o.ms.p95) + ' against the ' + PL.ms(tgt.latencyP95Ms) + ' target.';
          A.targets.push({ name: opLabel(o.op) + ' p95 latency', target: 'at most ' + PL.ms(tgt.latencyP95Ms), actual: PL.ms(o.ms.p95), met: o.ms.p95 <= tgt.latencyP95Ms });
        } else { level = rateBelow(o.ms.p50, [20, 50, 100]); why = 'Typical request ' + PL.ms(o.ms.p50) + '; up to 50 ms is Good for a single small request.'; }
        A.cards.push({ label: opLabel(o.op), icon: 'stopwatch', value: PL.ms(o.ms.p50) + ' typical', sub: 'p95 ' + PL.ms(o.ms.p95) + ' \u00b7 p99 ' + PL.ms(o.ms.p99), rating: level, why: why });
      });
      if (run.mode === 'latency') title = 'Typical request: ' + (mainOps.map(function (o) { return (/Write|Put/.test(o.op) ? 'write ' : 'read ') + PL.ms(o.ms.p50); }).join(', ') || '-');
    }
    if (!d.isFs && tcp) A.cards.push({ label: 'Network round trip', icon: 'round-trip', value: PL.ms(rtt), sub: 'TCP connect' + (p.addressClass ? ' to a ' + p.addressClass + ' endpoint' : '') + (p.tlsProtocol ? ' \u00b7 ' + tlsLabel(p.tlsProtocol) : ''), rating: rateBelow(rtt, [10, 30, 80]), why: 'Best of ' + tcp.n + ' connections opened before the test.' });
    // On-premises storage: what Windows measured on the storage (its points follow the throughput ones below).
    const opPoints = A.points;
    if (d.isFs && R.op && R.op.doc(bundle)) { A.points = []; R.op.assessCards(A, bundle, d); A.opPoints = A.points; A.points = opPoints; }
    let rel = 'excellent', relWhy = 'No failed requests, no retries, no throttling.';
    if (failed || lost || run.status !== 'completed') { rel = 'poor'; relWhy = failed ? failed + ' transfer(s) failed after retries.' : lost ? PL.int(lost) + ' request(s) failed and were not retried.' : 'The run did not complete (' + run.status + ').'; }
    else if (thr) { rel = 'fair'; relWhy = PL.int(thr) + ' request(s) were throttled (HTTP 503/500) and retried.'; }
    else if (errs || retr) { rel = 'good'; relWhy = PL.int(Math.max(errs, retr)) + ' request(s) failed at first and recovered on retry.'; }
    A.cards.push({ label: 'Reliability', icon: 'shield', value: failed || lost ? PL.int(failed || lost) + ' failed' : errs ? PL.int(errs) + ' retried' : 'No errors', sub: PL.int(st.requests) + ' requests measured', rating: rel, why: relWhy });
    if (run.mode === 'files' && st.filesOk) {
      const checked = d.files.filter(function (f) { return f.ok && /^(verified|server-checked)/.test(f.integrity || ''); }).length;
      const mis = st.integrityMismatch || 0;
      let lv = 'na', val = 'Not checked', why = 'Integrity checking was off for this run.';
      if (mis) { lv = 'poor'; val = PL.int(mis) + ' mismatch'; why = 'Some files arrived different from the source: investigate before using these results.'; }
      else if (checked >= st.filesOk) { lv = 'excellent'; val = 'All ' + PL.int(checked) + ' checked'; why = plan.readOnly ? 'Every file was verified end to end: its SHA-256 matched the sha256 metadata of the blob.' : 'Every file was verified end to end (SHA-256, or MD5 checked by Azure).'; }
      else if (checked > 0) { lv = 'good'; val = PL.int(checked) + ' of ' + PL.int(st.filesOk) + ' checked'; why = 'The other files were hashed but had nothing to compare with (no sha256 metadata on the blob) or were read in parallel ranges.'; }
      else if (d.files.some(function (f) { return f.ok && f.sha256; })) { lv = 'na'; val = 'Hashed, not compared'; why = d.isFs ? 'Every file was hashed (SHA-256) as it was read. Files on on-premises storage carry no reference hash to compare with, so the hashes record what was read: compare them with a later run to see whether a file changed.' : 'Every file was hashed (SHA-256), but the blobs carry no sha256 metadata to compare with, so the content was not verified end to end. Blobs that have a sha256 metadata value are verified automatically.'; }
      A.cards.push({ label: 'Data integrity', icon: 'integrity', value: val, sub: PL.int(st.filesOk) + ' files transferred', rating: lv, why: why });
    }

    // ---- what limited the result
    const rate = sw && !sw.iops ? sw.metric(sw.knee) : (mainDir ? mainDir.mibps : 0);
    const util = linkMbps && rate ? 100 * PL.toMbps(rate) / linkMbps : NaN;
    const nicUtil = p.nicSpeedBps && rate ? 100 * PL.toMbps(rate) * 1e6 / p.nicSpeedBps : NaN;
    let bott;
    const opPace = d.isFs && R.op ? R.op.runPace(bundle, d) : null;
    if (cpu && cpu.sustained) bott = { value: 'This computer', chip: ['Client-limited', 'r-poor'], tone: 'warn', text: 'This computer\'s CPU was at 90% or more for ' + PL.pct(cpu.hotPct, 0) + ' of the test, so the result may understate what the network and ' + where + ' can do.' };
    else if (opPace) bott = opPace;
    else if (util >= 80) bott = { value: 'Network link', chip: ['Link-limited', 'r-fair'], tone: 'info', text: 'The test used ' + PL.pct(util, 0) + ' of the ' + PL.num(linkMbps, 0) + ' Mbit/s link, so the link itself sets the pace.' };
    else if (nicUtil >= 80) bott = { value: 'Network adapter', chip: ['Adapter-limited', 'r-fair'], tone: 'info', text: 'The test used ' + PL.pct(nicUtil, 0) + ' of this computer\'s ' + PL.num(p.nicSpeedBps / 1e6, 0) + ' Mbit/s network adapter.' };
    else if (A.split && A.split.outsidePct >= 70) bott = { value: 'Network path', chip: ['Network-bound', 'r-info'], tone: 'info', text: 'Azure Storage spent only ' + PL.pct(A.split.serverPct, 0) + ' of the request time on its side (about ' + PL.ms(A.split.serverMean) + ' per request); the other ' + PL.pct(A.split.outsidePct, 0) + ' was the network path between ' + client + ' and Azure (' + A.split.source + ').' };
    else if (A.split && A.split.serverPct >= 50) bott = { value: 'Azure Storage', chip: ['Service-bound', 'r-fair'], tone: 'warn', text: 'Azure Storage spent ' + PL.pct(A.split.serverPct, 0) + ' of the request time on its side, more than the network. Check the account type (Premium block blob for low latency) and whether requests were throttled.' };
    else if (sw && sw.flat && !sw.iops && !sw.block) bott = { value: 'Network path', chip: ['Bandwidth cap', 'r-fair'], tone: 'warn', text: 'More parallel transfers did not raise throughput above about ' + PL.mbps(PL.toMbps(sw.max)) + ' while this computer\'s CPU stayed low, so something on the path between ' + client + ' and Azure caps the bandwidth' + (linkMbps ? ' well below the ' + PL.num(linkMbps, 0) + ' Mbit/s link' : '') + ': typically a proxy, firewall, VPN, internet breakout or this computer\'s own uplink.' };
    else if (A.split) bott = { value: 'Mixed', chip: ['Mixed', 'r-info'], tone: 'info', text: 'Time was split between Azure Storage (' + PL.pct(A.split.serverPct, 0) + ') and the network path (' + PL.pct(A.split.outsidePct, 0) + ').' };
    else bott = { value: 'Not determined', chip: ['Needs Azure logs', 'r-na'], tone: 'info', text: d.isFs ? 'For on-premises storage the tool sees only the client side of each request.' : 'To see whether the network or Azure Storage set the pace, attach the Azure request logs: Storage Analytics logs with the access key, or StorageBlobLogs with Microsoft Entra ID.' };
    A.bott = bott;
    A.cards.push({ label: 'What set the pace', icon: 'pace', value: bott.value, sub: A.split ? PL.pct(A.split.outsidePct, 0) + ' of request time outside Azure Storage' : (bott.value === 'Not determined' ? 'request logs not attached' : ''), chip: { text: bott.chip[0], cls: bott.chip[1] }, why: bott.text });
    if (cpu) A.cards.push({ label: 'Client capacity', icon: 'cpu', value: PL.pct(st.cpuAvg, 0) + ' CPU', sub: 'average during the test \u00b7 peak ' + PL.pct(st.cpuMax, 0), rating: cpu.sustained ? 'poor' : st.cpuMax > 85 ? 'good' : 'excellent', why: cpu.sustained ? 'The CPU of this computer may have limited the result.' : 'This computer was not the bottleneck.' });
    const its = st.iterations || [];
    if (!sw && its.length >= 2) {
      const dd = PL.dist(its.map(function (x) { return run.mode === 'files' ? x.mibps : x.opsPerSec; }));
      A.cv = dd && dd.mean ? 100 * dd.stdev / dd.mean : NaN;
      A.cards.push({ label: 'Stability', icon: 'stability', value: 'CV ' + PL.pct(A.cv, 0), sub: its.length + ' repeats of the same workload', rating: rateBelow(A.cv, [10, 20, 35]), why: 'How much the repeats differ: low means the result can be trusted.' });
    }
    const stab = A.stab = R.stability(run, d);
    if (stab && !(A.cv >= 0)) A.cards.push({ label: 'Stability over time', icon: 'stability', value: 'CV ' + PL.pct(stab.cv, 0), sub: PL.int(stab.n) + ' slices of ' + stab.sliceText + ' \u00b7 slowest ' + stab.fmt(stab.worst.v), rating: stab.rating, why: 'How much the ' + stab.what + ' varied from one ' + stab.sliceText + ' slice of the test to the next: low means a steady path.' });

    // ---- verdict
    const missed = A.targets.filter(function (t) { return !t.met; });
    let tone = 'ok', label = 'Completed successfully';
    if (run.status !== 'completed') { tone = 'bad'; label = 'Did not complete'; }
    else if (st.integrityMismatch) { tone = 'bad'; label = 'Integrity problem'; }
    else if (failed || lost) { tone = 'bad'; label = 'Completed with failures'; }
    else if (missed.length) { tone = 'warn'; label = 'Below target'; }
    else if (A.targets.length) label = 'Meets the targets';
    else if (thr || errs) { tone = 'warn'; label = 'Completed with retries'; }
    const sent = [];
    if (A.kind === 'files' && d.dirs.length) sent.push('This test ' + d.dirs.map(function (ds) { return (VERB[ds.direction] || 'moved').toLowerCase() + ' ' + PL.int(ds.ok) + ' file' + (ds.ok === 1 ? '' : 's') + ' (' + PL.bytes(ds.bytes) + ') at ' + PL.mibps(ds.mibps) + ' (' + PL.mbps(ds.mbps) + ')'; }).join(' and ') + ' between ' + client + ' and ' + where + (d.isFs ? '' : ' ' + run.target.accountName) + '.');
    else if (A.kind === 'sweep') sent.push('The same workload ran ' + sw.its.length + ' times with ' + sw.what + ' set to ' + sw.its.map(sw.label).join(', ') + ', between ' + client + ' and ' + where + '.');
    else if (run.mode === 'iops') sent.push(PL.int(st.requests) + ' small-object requests (' + PL.bytes(plan.objectBytes) + ', ' + (plan.readPct || 0) + '% reads) ran for ' + PL.dur(st.windowMs) + ' with ' + (plan.concurrency || '?') + ' parallel workers against ' + where + '.');
    else sent.push(PL.int(st.requests) + ' small-object requests (' + PL.bytes(plan.objectBytes) + ') ran one at a time against ' + where + '.');
    if (run.status !== 'completed') sent.push('The run ' + run.status + (run.error ? ': ' + run.error : '') + '; the figures cover the part that completed.');
    else if (failed) sent.push(PL.int(failed) + ' transfer(s) failed after retries.');
    else if (lost) sent.push(PL.int(lost) + ' of the ' + PL.int(st.requests) + ' requests failed and were not retried (for example a blob that no longer exists, or no permission to read it): see the errors.');
    else sent.push(errs || thr ? 'Every request eventually succeeded; ' + PL.int(Math.max(errs, retr)) + ' needed a retry' + (thr ? ' and ' + PL.int(thr) + ' were throttled' : '') + '.' : 'Every request succeeded on the first attempt.');
    if (A.targets.length) sent.push(A.targets.length === 1 ? (missed.length ? 'It misses the acceptance target (' + missed[0].name + ' ' + missed[0].actual + ', required ' + missed[0].target + ').' : 'It meets the acceptance target (' + A.targets[0].name + ' ' + A.targets[0].actual + ', required ' + A.targets[0].target + ').')
      : missed.length ? 'It misses ' + missed.length + ' of ' + A.targets.length + ' acceptance targets (' + missed.map(function (t) { return t.name + ' ' + t.actual + ', required ' + t.target; }).join('; ') + ').' : (A.targets.length === 2 ? 'It meets both acceptance targets.' : 'It meets all ' + A.targets.length + ' acceptance targets.'));
    A.verdict = { tone: tone, label: label, title: title || tcInfo(run).title, text: sent.join(' ') };

    // ---- what it means
    if (rate > 0 && run.mode === 'files') {
      const perTb = secondsFor(1, rate);
      const roNote = plan.readOnly ? ' This is the read (download) rate: the read-only tool does not measure uploads to Azure, so confirm the upload rate with your migration tool before planning on it.' : '';
      if (pl.migrateTB) {
        const t = secondsFor(pl.migrateTB, rate);
        A.points.push([t > 14 * 86400 ? 'warn' : 'info', 'Moving your ' + tbText(pl.migrateTB) + ' at ' + PL.mibps(rate) + ' would take about ' + longDur(t) + (t > 14 * 86400 ? '. That is more than two weeks: compare it with a faster link, ExpressRoute, or an offline transfer such as Azure Data Box.' : '.') + roNote]);
      } else A.points.push(['info', 'At ' + PL.mibps(rate) + ', 1 TB takes about ' + longDur(perTb) + ' and 10 TB about ' + longDur(10 * perTb) + '. Enter the data volume in Settings for your own estimate.' + roNote]);
    }
    if (!isNaN(util)) {
      if (sw && sw.flat && !sw.iops && !sw.block && util < 50) A.points.push(['warn', 'That is only ' + PL.pct(util, 0) + ' of the ' + PL.num(linkMbps, 0) + ' Mbit/s link to Azure, and more parallel transfers did not use more of it.']);
      else A.points.push([util >= 15 ? 'info' : 'warn', 'That is ' + PL.pct(util, 0) + ' of the ' + PL.num(linkMbps, 0) + ' Mbit/s link to Azure' + (util < 15 ? ': most of the link was unused, so more parallel transfers or a different client location may help.' : '.')]);
    }
    A.points.push([bott.tone, bott.text]);
    (A.opPoints || []).forEach(function (x) { A.points.push(x); });
    if (sw) A.points.push([sw.rising ? 'warn' : 'info', sw.insight]);
    if (sw && !sw.block) {
      const lat = function (x) { return sw.iops ? x.opMs : x.fileMs; };
      const a = lat(sw.first), b = lat(sw.last);
      if (a && b && a.p50 > 0) {
        const grow = b.p50 / a.p50, gain = sw.metric(sw.first) > 0 ? sw.metric(sw.last) / sw.metric(sw.first) : NaN;
        if (sw.iops) A.points.push([grow <= 2 ? 'ok' : 'warn', 'The typical request took ' + PL.ms(a.p50) + ' with ' + sw.setting(sw.first) + ' and ' + PL.ms(b.p50) + ' with ' + sw.setting(sw.last) + (grow <= 2 ? ', so requests did not queue up while the rate grew ' + PL.num(gain, gain >= 10 ? 0 : 1) + '-fold.' : ': requests started to queue, so the service or the path is near its limit.')]);
        else if (grow >= 2) A.points.push(['info', 'The time per file grew from ' + PL.ms(a.p50) + ' with ' + sw.setting(sw.first) + ' to ' + PL.ms(b.p50) + ' with ' + sw.setting(sw.last) + (gain < 1.5 ? ' while throughput hardly changed: the files shared the same bandwidth instead of adding to it.' : '.')]);
      }
    }
    if (A.cv >= 0) A.points.push([A.cv <= 20 ? 'ok' : 'warn', 'The ' + its.length + ' repeats agreed within ' + PL.pct(A.cv, 0) + ' (CV), so the result is ' + (A.cv <= 10 ? 'stable.' : A.cv <= 20 ? 'reasonably stable.' : 'variable: repeat it at a quieter time to confirm.')]);
    if (stab && stab.drift <= -15) A.points.push(['warn', 'The ' + stab.what + ' fell during the test: the last third averaged ' + PL.pct(-stab.drift, 0) + ' less than the first (' + stab.fmt(stab.lastAvg) + ' against ' + stab.fmt(stab.firstAvg) + '). Throttling, a busier link or a cache that stopped helping can cause this; repeat the test for longer to see whether it settles.']);
    else if (stab && stab.cv > 35) A.points.push(['warn', 'The ' + stab.what + ' varied a lot during the test (CV ' + PL.pct(stab.cv, 0) + ', from ' + stab.fmt(stab.worst.v) + ' to ' + stab.fmt(stab.best.v) + ' per ' + stab.sliceText + ' slice): the path was not steady.']);
    if (!d.isFs && tcp) A.points.push([rtt > 30 ? 'warn' : 'ok', 'The network round trip to Azure was ' + PL.ms(rtt) + ' (TCP connect)' + (rtt > 30 ? ': every request waits at least that long, so one transfer at a time feels it; parallel transfers hide it.' : '.')]);
    A.points.push([rel === 'excellent' ? 'ok' : rel === 'poor' ? 'bad' : 'warn', relWhy]);

    // ---- recommendations
    const rec = function (tone, text) { A.recs.push([tone, text]); };
    const vu = (plan.virtualUsers || [])[0];
    const conc = vu ? vu.concurrency : plan.concurrency;
    if (failed) rec('bad', 'Look at the failed transfers' + (d.secErrors ? ' (section ' + d.secErrors + ')' : ' in the full report') + ' and repeat the test before relying on these numbers.');
    if (st.integrityMismatch) rec('bad', 'Some files arrived different from the source. Check proxies or devices that rewrite traffic, then repeat.');
    if (thr) rec('warn', 'Azure Storage throttled ' + PL.int(thr) + ' request(s). Lower the parallelism a little or spread the load over time, and check the storage account\'s scalability targets.');
    if (cpu && cpu.sustained) rec('warn', 'Repeat on a computer with more CPU, or with fewer other workloads: this computer limited the test.');
    if (sw) {
      const at = sw.setting(sw.knee);
      if (sw.block) rec('ok', sw.flat ? 'Keep the default block size (8 MiB, also the AzCopy default): the block size does not change upload speed on this path, so tune parallel transfers and the network path instead.' : 'Use ' + sw.label(sw.best) + ' blocks for large uploads (for AzCopy: --block-size-mb ' + PL.num(sw.best.sweepValue, sw.best.sweepValue < 1 ? 2 : 0) + ').');
      else if (sw.rising) rec('warn', (sw.iops ? 'The rate of operations' : 'Throughput') + ' was still rising at ' + at + '. Repeat the sweep with higher settings (for example ' + PL.int(sw.last.sweepValue * 2) + ' and ' + PL.int(sw.last.sweepValue * 4) + ') to find the limit; until then, plan for at least ' + at + '.');
      else if (sw.iops) rec('ok', 'Plan for about ' + at + ' for small-object workloads: beyond that the gain is small' + (sw.declines ? ' and the rate falls again' : '') + '.');
      else if (sw.flat) {
        rec('ok', 'Use about ' + at + ' in your copy or migration tool: more adds load without adding speed. For AzCopy, the AZCOPY_CONCURRENCY_VALUE environment variable sets the number of parallel requests.');
        rec('warn', 'Find what caps this path at about ' + PL.mbps(PL.toMbps(sw.max)) + ': repeat the sweep from a server next to the Azure connection, and ask the network team about proxies, firewalls, VPN tunnels and the internet breakout on the way. ExpressRoute, or a private endpoint reached over it, gives a dedicated path.');
      } else rec('ok', 'Configure your copy or migration tool for about ' + at + (sw.knee !== sw.best ? ' (up to ' + PL.int(sw.best.sweepValue) + ' for the last few percent)' : '') + (sw.declines ? '; more than ' + PL.int(sw.best.sweepValue) + ' lowers the rate' : '') + '. For AzCopy, the AZCOPY_CONCURRENCY_VALUE environment variable sets the number of parallel requests.');
    } else if (run.mode === 'files' && conc && conc <= 4 && A.kind === 'files' && (!bott || bott.value !== 'This computer')) rec('info', 'This test used ' + conc + ' parallel transfer' + (conc === 1 ? '' : 's') + '. Run the Parallelism sweep to find out how much faster more parallel transfers are on this path.');
    if (!d.isFs && p.addressClass === 'public' && rtt > 30) rec('info', 'Traffic used the public endpoint with a ' + PL.ms(rtt) + ' round trip. ExpressRoute, or a private endpoint reached over ExpressRoute or VPN, gives a shorter and more predictable path.');
    if (!d.isFs && p.certIssuer && !/Microsoft|DigiCert/i.test(p.certIssuer)) rec('warn', 'The storage certificate was issued by ' + p.certIssuer.replace(/^CN=/, '') + ', so a proxy or firewall inspects TLS. Exempt *.blob.core.windows.net from inspection to remove its overhead.');
    if (run.mode === 'files' && d.files.length && PL.sum(d.files, function (f) { return f.bytes; }) / d.files.length < PL.MiB && !sw) rec('info', 'Most files are small, so the time per request matters more than bandwidth. More parallel transfers help most here.');
    if (run.mode === 'latency' && rtt > 20) rec('info', 'Applications that make many small requests one after another will feel this latency. Parallel requests or batching hide most of it.');
    if (run.mode === 'files' && st.windowMs > 0 && st.windowMs < 15000) rec('info', 'The timed part lasted only ' + PL.dur(st.windowMs) + '. Use more or larger files (aim for 30 seconds or more) for a steadier result.');
    if (!sw && its.length < 2 && ['UPLOAD', 'DOWNLOAD'].indexOf(run.testCase) < 0) rec('info', 'Repeat the test (3 iterations) to show that the result is stable.');
    if (!d.isFs && !bundle.azureMetrics && !A.split) rec('info', 'Attach the Azure-side evidence (metrics and request logs) so the result is confirmed by Azure as well as by this computer.');
    if (!A.targets.length) rec('info', 'Add acceptance targets in Settings (for example the throughput the migration needs) so every report states pass or fail.');
    return A;
  };

  function scoreCard(c) {
    return h('div', { class: 'rpt-score-card' },
      h('div', { class: 'rpt-score-h' }, h('span', { class: 'rpt-score-l' }, c.icon ? ico(c.icon, 16) : null, c.label), c.chip ? h('span', { class: 'rpt-rate ' + c.chip.cls, title: c.why || null }, c.chip.text) : rateChip(c.rating, c.why)),
      h('div', { class: 'rpt-score-v' }, c.value),
      c.sub ? h('div', { class: 'rpt-score-s' }, c.sub) : null,
      c.why ? h('div', { class: 'rpt-score-w' }, c.why) : null);
  }

  // Executive summary: verdict, scorecard and plain-language meaning, before any detail.
  function summaryBlock(A, opts) {
    opts = opts || {};
    const v = A.verdict;
    const wrap = h('section', { class: 'rpt-summary' + (opts.compact ? ' compact' : '') });
    wrap.appendChild(h('div', { class: 'rpt-verdict ' + v.tone },
      h('div', { class: 'rpt-verdict-ico' }, v.tone === 'ok' ? '\u2713' : v.tone === 'warn' ? '!' : '\u2715'),
      h('div', { class: 'rpt-verdict-body' },
        h('div', { class: 'rpt-verdict-label' }, (opts.compact ? 'Result' : 'Executive summary') + ' \u00b7 ' + v.label),
        h('h2', null, v.title),
        h('p', null, v.text))));
    const grid = h('div', { class: 'rpt-score' });
    A.cards.forEach(function (c) { grid.appendChild(scoreCard(c)); });
    wrap.appendChild(balance(grid, 4));
    if (A.points.length) wrap.appendChild(h('div', { class: 'rpt-meaning' }, h('h3', null, 'What this means'), h('ul', { class: 'rpt-findings' }, A.points.map(function (x) { return h('li', { class: x[0] }, x[1]); }))));
    if (opts.compact) wrap.appendChild(h('div', { class: 'rpt-legend' }, h('span', { class: 'rpt-small' }, 'Ratings:'), Object.keys(RATING).map(function (k) { return rateChip(k); }), h('span', { class: 'rpt-small' }, 'Point at a rating for the reason. The conclusion is further down; the full report adds the rating rules and the Azure-side evidence.')));
    if (!opts.compact && A.secConclusion) wrap.appendChild(h('p', { class: 'rpt-small' }, 'Recommendations and the time needed to move your data: section ' + A.secConclusion + '. Rating rules and terms: "How to read this report" below.'));
    return wrap;
  }
  R.summaryBlock = summaryBlock;

  function guideBlock(d) {
    const box = h('section', { class: 'rpt-guide' });
    box.appendChild(h('div', { class: 'rpt-guide-h' }, h('h2', null, 'How to read this report'), h('p', { class: 'rpt-sub' }, 'The rating scale, the rules behind each rating, the chart colours and the terms used on the following pages.')));
    const scale = h('div', { class: 'rpt-guide-scale' }, Object.keys(RATING).map(function (k) { return h('div', null, rateChip(k), h('span', null, RATING[k].text)); }));
    const colours = h('div', { class: 'rpt-guide-colours' },
      [[DIRCOLOR.upload, d.isFs ? 'Write to on-premises storage' : 'Upload to Azure'], [DIRCOLOR.download, d.isFs ? 'Read from on-premises storage' : 'Download from Azure'], ['#5b4bb7', 'Azure Storage processing time / p50'], ['#d9701f', 'Front-end transfer time / p95 / CPU'], ['#8593aa', 'Network adapter or network remainder']]
        .map(function (c) { return h('span', { class: 'rpt-guide-col' }, h('i', { style: { background: c[0] } }), c[1]); }),
      h('span', { class: 'rpt-guide-col' }, h('i', { class: 'band' }), 'Shaded area: the timed measurement window'));
    box.appendChild(h('div', { class: 'rpt-grid2' },
      card('Rating scale', h('div', null, scale, h('h4', { class: 'rpt-h4' }, 'Chart colours'), colours)),
      card('How each check is rated', kv(RULES))));
    box.appendChild(card('Terms', h('div', { class: 'rpt-glossary' }, GLOSSARY.map(function (g) { return h('div', null, h('b', null, g[0]), h('span', null, g[1])); }))));
    return box;
  }

  function estimateTable(A) {
    const run = A.run, sw = A.sweep, pl = (run.plan && run.plan.planning) || {};
    const rates = [];
    if (sw && !sw.iops) {
      if (sw.block && sw.flat) rates.push({ label: 'At the measured upload rate (any block size)', mibps: sw.max });
      else {
        rates.push({ label: 'At the recommended setting (' + sw.setting(sw.knee) + ')', mibps: sw.metric(sw.knee) });
        if (sw.knee !== sw.best) rates.push({ label: 'At the fastest setting (' + sw.setting(sw.best) + ')', mibps: sw.max });
      }
    } else A.d.dirs.forEach(function (ds) { rates.push({ label: 'At the measured rate (' + dirLabel(ds.direction) + ')', mibps: ds.mibps }); });
    if (pl.linkMbps) rates.push({ label: 'If 80% of the ' + PL.num(pl.linkMbps, 0) + ' Mbit/s link were used', mibps: pl.linkMbps * 0.8 * 1e6 / 8 / PL.MiB });
    const list = rates.filter(function (r) { return r.mibps > 0; });
    if (!list.length) return null;
    const vols = pl.migrateTB ? [pl.migrateTB] : [0.1, 1, 10];
    const cols = [{ label: 'Rate', value: function (r) { return r.label; }, cls: 'wrap' }, { label: 'Speed', value: function (r) { return PL.mibps(r.mibps); }, num: true }]
      .concat(vols.map(function (tb) { return { label: tbText(tb) + (pl.migrateTB ? ' (your data)' : ''), value: function (r) { return longDur(secondsFor(tb, r.mibps)); }, num: true }; }));
    const slow = pl.migrateTB && secondsFor(pl.migrateTB, list[0].mibps) > 14 * 86400;
    return h('div', null, table(cols, list, { compact: true, sortable: false }),
      note('Continuous copy at a constant rate. Real migrations add scanning, retries, small-file overhead and change synchronisation, so plan with a margin. ' + (run.plan && run.plan.readOnly ? 'The rates are read (download) rates from this read-only test; uploads to Azure were not measured and can differ. ' : '') + (pl.migrateTB ? '' : 'Enter the data volume and the link speed in Settings to see your own figures.'), 'info'),
      slow ? h('div', null, h('h4', { class: 'rpt-h4' }, 'Faster ways to move ' + tbText(pl.migrateTB)), h('div', { class: 'rpt-options' },
        h('div', { class: 'rpt-option' }, ico('expressroute', 30), h('div', null, h('b', null, 'Azure ExpressRoute'), h('span', null, 'A private, dedicated connection from your network to Azure, with predictable bandwidth and latency instead of the internet path.'))),
        h('div', { class: 'rpt-option' }, ico('data-box', 30), h('div', null, h('b', null, 'Azure Data Box'), h('span', null, 'Offline transfer: Microsoft ships a storage device, the data is copied to it on site, and Microsoft uploads it into the storage account.'))))) : null);
  }

  function conclusionSection(A) {
    const sec = section('', 'Conclusion and recommendations', 'The result in plain words, what it means for moving data, and what to do next.');
    const v = A.verdict;
    const lines = [v.text, A.bott ? A.bott.text : ''].filter(Boolean);
    if (A.sweep) lines.push(A.sweep.insight);
    sec.appendChild(card('Overall', h('div', { class: 'rpt-concl' }, h('div', null, h('span', { class: 'rpt-rate ' + toneCls(v.tone) }, v.label), h('b', null, ' ' + v.title)), h('p', null, lines.join(' ')))));
    if (A.targets.length) sec.appendChild(card('Acceptance targets', table([
      { label: 'Target', value: function (t) { return t.name; } },
      { label: 'Required', value: function (t) { return t.target; } },
      { label: 'Measured', value: function (t) { return t.actual; }, num: true },
      { label: 'Result', render: function (t) { return h('span', { class: 'rpt-rate ' + (t.met ? 'r-good' : 'r-poor') }, t.met ? 'Pass' : 'Fail'); }, value: function (t) { return t.met; } }
    ], A.targets, { compact: true, sortable: false })));
    const est = A.run.mode === 'files' ? estimateTable(A) : null;
    if (est) sec.appendChild(card('Time to move your data at this speed', est));
    if (A.recs.length) sec.appendChild(card('Recommendations and next steps', h('ol', { class: 'rpt-recs' }, A.recs.map(function (r) { return h('li', { class: r[0] }, r[1]); }))));
    return sec;
  }

  function sweepSection(A) {
    const sw = A.sweep;
    const sec = section('', 'Scaling results: ' + sw.what, 'The same workload once per setting. Look for where the bars stop growing: beyond that point more ' + sw.what + ' no longer help.');
    const cats = sw.its.map(sw.label);
    const noPick = sw.block && sw.flat;
    const ri = noPick ? -1 : sw.its.indexOf(sw.knee);
    const pickName = sw.rising ? 'Highest setting (still rising)' : 'Recommended setting';
    const lat = function (x) { return sw.iops ? x.opMs : x.fileMs; };
    sec.appendChild(h('div', { class: 'rpt-grid2' },
      card((sw.iops ? 'Operations per second' : 'Throughput') + ' by ' + sw.what, chart(PLC.bars, {
        categories: cats, stacked: true, height: 240, y: { format: sw.iops ? function (v) { return PL.int(v); } : fmtAuto, label: sw.unit },
        series: [
          { name: sw.iops ? 'ops/s' : 'MiB/s', color: '#3a96dd', values: sw.its.map(function (x, i) { return i === ri ? 0 : sw.metric(x); }) },
          { name: pickName, color: '#12805a', values: sw.its.map(function (x, i) { return i === ri ? sw.metric(x) : 0; }) }
        ]
      })),
      card((sw.iops ? 'Request latency' : 'Time per file') + ' by ' + sw.what, chart(PLC.bars, {
        categories: cats, height: 240, y: { format: msAxis },
        series: [
          { name: 'p50 (typical)', color: '#5b4bb7', values: sw.its.map(function (x) { return lat(x) ? lat(x).p50 : 0; }) },
          { name: 'p95 (1 in 20 slower)', color: '#d9701f', values: sw.its.map(function (x) { return lat(x) ? lat(x).p95 : 0; }) }
        ]
      }))));
    sec.appendChild(card('Per setting', table([
      { label: sw.kind === 'blockSize' ? 'Block size' : sw.what.charAt(0).toUpperCase() + sw.what.slice(1), render: function (x) { return h('span', null, sw.label(x), !noPick && x === sw.knee ? badge(sw.rising ? 'use at least' : 'recommended', 'ok') : x === sw.best && (noPick || x !== sw.knee) ? badge('fastest', 'info') : null); }, value: function (x) { return x.sweepValue; } },
      sw.kind === 'blockSize' ? null : { label: 'Running', value: function (x) { return x.workers || ''; }, num: true, title: 'Transfers or workers that actually ran at once (limited by the number of files selected)' },
      { label: sw.iops ? 'Ops/s' : 'Throughput', value: function (x) { return sw.fmt(sw.metric(x)); }, sort: function (x) { return sw.metric(x); }, num: true },
      { label: 'Of the best', value: function (x) { return PL.pct(sw.max ? 100 * sw.metric(x) / sw.max : NaN, 0); }, num: true },
      { label: 'Change', render: function (x) { const i = sw.its.indexOf(x); if (!i) return '-'; const prev = sw.metric(sw.its[i - 1]); const pct = prev ? 100 * (sw.metric(x) - prev) / prev : NaN; return h('span', { class: Math.abs(pct) < 5 ? '' : pct > 0 ? 'ok-t' : 'bad-t' }, (pct > 0 ? '+' : '') + PL.num(pct, 0) + '%'); }, value: function () { return 0; }, num: true, title: 'Compared with the previous setting' },
      { label: 'p50', value: function (x) { return lat(x) ? PL.ms(lat(x).p50) : ''; }, num: true },
      { label: 'p95', value: function (x) { return lat(x) ? PL.ms(lat(x).p95) : ''; }, num: true },
      sw.iops ? null : { label: 'Files', value: function (x) { return (x.files - x.failed) + ' / ' + x.files; }, num: true },
      { label: 'Window', value: function (x) { return PL.dur(x.windowMs); }, num: true }
    ].filter(Boolean), sw.its, { compact: true, sortable: false })));
    sec.appendChild(note(sw.insight, 'info'));
    return sec;
  }

  // ---------------------------------------------------------------- statistics for comparisons
  // Pure, deterministic functions (no resampling), so a report shows the same figures every time it opens.
  const ST = R.stats = {};
  // ln(Gamma(x)), Lanczos approximation (g = 7, 9 terms): about 15 significant digits.
  function lgamma(x) {
    const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
    if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
    x -= 1;
    let a = c[0];
    const t = x + 7.5;
    for (let i = 1; i < 9; i++) a += c[i] / (x + i);
    return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
  }
  // The continued fraction of the incomplete beta function (modified Lentz).
  function betacf(a, b, x) {
    const TINY = 1e-300;
    const qab = a + b, qap = a + 1, qam = a - 1;
    let c = 1, d = 1 - qab * x / qap;
    if (Math.abs(d) < TINY) d = TINY;
    d = 1 / d;
    let hh = d;
    for (let m = 1; m <= 400; m++) {
      const m2 = 2 * m;
      let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
      c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d; hh *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
      c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
      d = 1 / d;
      const del = d * c;
      hh *= del;
      if (Math.abs(del - 1) < 3e-15) break;
    }
    return hh;
  }
  // The regularized incomplete beta function I_x(a, b).
  ST.ibeta = function (x, a, b) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
    return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
  };
  // Student's t: the two-sided p-value of t with df degrees of freedom, and the t value of a two-sided probability.
  ST.tP = function (t, df) { return ST.ibeta(df / (df + t * t), df / 2, 0.5); };
  ST.tQ = function (p, df) {
    let lo = 0, hi = 1e4;
    for (let i = 0; i < 120; i++) { const mid = (lo + hi) / 2; if (ST.tP(mid, df) > p) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  };
  // The two-sided p-value of a standard normal z (complementary error function, relative error below 1.2e-7).
  ST.normP = function (z) {
    const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.5 * x);
    return t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  };
  function meanOf(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / a.length; }
  function varOf(a, m) { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m); return a.length > 1 ? s / (a.length - 1) : 0; }
  // Welch's t-test on the logarithms of two samples of a rate (for example the throughput of each repeat): the ratio of
  // the geometric means of b over a, its 95% confidence interval and the two-sided p-value. Null below two values a side.
  ST.welchLog = function (a, b) {
    const pos = function (v) { return v > 0 && isFinite(v); };
    a = (a || []).filter(pos); b = (b || []).filter(pos);
    if (a.length < 2 || b.length < 2) return null;
    const la = a.map(Math.log), lb = b.map(Math.log);
    const ma = meanOf(la), mb = meanOf(lb), va = varOf(la, ma), vb = varOf(lb, mb);
    const na = la.length, nb = lb.length, diff = mb - ma, se2 = va / na + vb / nb;
    const cv = function (x) { const m = meanOf(x); return m > 0 ? 100 * Math.sqrt(varOf(x, m)) / m : NaN; };
    const out = { ratio: Math.exp(diff), na: na, nb: nb, cvA: cv(a), cvB: cv(b), meanA: meanOf(a), meanB: meanOf(b) };
    if (!(se2 > 0)) return Object.assign(out, { degenerate: true, lo: out.ratio, hi: out.ratio, p: NaN, df: na + nb - 2 });
    const se = Math.sqrt(se2);
    const df = se2 * se2 / ((va / na) * (va / na) / (na - 1) + (vb / nb) * (vb / nb) / (nb - 1));
    const q = ST.tQ(0.05, df);
    return Object.assign(out, { t: diff / se, df: df, p: ST.tP(Math.abs(diff / se), df), lo: Math.exp(diff - q * se), hi: Math.exp(diff + q * se) });
  };
  // Mann-Whitney U test of b against a (normal approximation with the tie and continuity corrections; it needs about 8
  // values a side) and the share of pairs in which b's value is lower, ties counting half: for times, how often b was faster.
  ST.mannWhitney = function (a, b) {
    const na = a.length, nb = b.length, n = na + nb;
    if (na < 1 || nb < 1) return null;
    const all = [];
    a.forEach(function (v) { all.push([v, 0]); });
    b.forEach(function (v) { all.push([v, 1]); });
    all.sort(function (x, y) { return x[0] - y[0]; });
    let rankB = 0, ties = 0;
    for (let i = 0; i < n;) {
      let j = i;
      while (j + 1 < n && all[j + 1][0] === all[i][0]) j++;
      const r = (i + j) / 2 + 1, cnt = j - i + 1;
      if (cnt > 1) ties += cnt * cnt * cnt - cnt;
      for (let k = i; k <= j; k++) if (all[k][1] === 1) rankB += r;
      i = j + 1;
    }
    const uB = rankB - nb * (nb + 1) / 2, mu = na * nb / 2;
    const sd = Math.sqrt(na * nb / 12 * ((n + 1) - (n > 1 ? ties / (n * (n - 1)) : 0)));
    const z = sd > 0 ? Math.max(0, Math.abs(uB - mu) - 0.5) / sd : 0;
    return { u: uB, z: z, p: sd > 0 ? Math.min(1, ST.normP(z)) : 1, lowerShare: 1 - uB / (na * nb), na: na, nb: nb };
  };
  // The Hodges-Lehmann estimate of the ratio b over a (the median of the ratios of every pair of a value of a and a value
  // of b) and its distribution-free 95% interval, the one that goes with the Mann-Whitney test (order statistics of the
  // pairwise log ratios, normal approximation). Samples above 800 values are reduced to 800 at evenly spaced ranks.
  ST.hlRatio = function (a, b) {
    const CAP = 800;
    const prep = function (arr) {
      const s = Float64Array.from(arr.filter(function (v) { return v > 0 && isFinite(v); })).sort();
      const t = s.length > CAP ? Float64Array.from({ length: CAP }, function (_, i) { return s[Math.round(i * (s.length - 1) / (CAP - 1))]; }) : s;
      return t.map(Math.log);
    };
    const la = prep(a), lb = prep(b), na = la.length, nb = lb.length, N = na * nb;
    if (na < 2 || nb < 2) return null;
    const dd = new Float64Array(N);
    for (let i = 0, k = 0; i < na; i++) for (let j = 0; j < nb; j++) dd[k++] = lb[j] - la[i];
    dd.sort();
    const mid = N % 2 ? dd[(N - 1) / 2] : (dd[N / 2 - 1] + dd[N / 2]) / 2;
    const c = Math.floor(N / 2 - 1.959963984540054 * Math.sqrt(na * nb * (na + nb + 1) / 12));
    if (c < 1) return { ratio: Math.exp(mid), lo: NaN, hi: NaN };
    return { ratio: Math.exp(mid), lo: Math.exp(dd[c - 1]), hi: Math.exp(dd[N - c]) };
  };
  // The verdict uses the exact p, so a p just below 0.05 is never printed as "0.05": it gets more decimals (at most 4) and,
  // closer still, reads "0.0499".
  ST.pText = function (p) {
    if (!isFinite(p)) return '-';
    if (p < 0.001) return 'p < 0.001';
    let dec = p < 0.01 ? 3 : 2;
    while (p < 0.05 && dec < 4 && Number(p.toFixed(dec)) >= 0.05) dec++;
    if (p < 0.05 && Number(p.toFixed(dec)) >= 0.05) return 'p = ' + PL.num(0.0499, 4);
    return 'p = ' + PL.num(p, dec);
  };
  // A ratio with the precision it needs: 312x, 15.2x, 1.88x, 0.0037x.
  ST.ratioText = function (r) {
    if (!(r > 0) || !isFinite(r)) return '-';
    if (r >= 100) return PL.num(r, 0) + 'x';
    if (r >= 10) return PL.num(r, 1) + 'x';
    if (r >= 0.1) return PL.num(r, 2) + 'x';
    return Number(r.toPrecision(2)) + 'x';
  };
  // An end of a 95% interval: as ratioText, with the decimals it needs so that a bound just past 1.00x (the verdict's line)
  // never reads "1.00x".
  ST.ciText = function (r) {
    if (r > 0.995 && r < 1.005 && r !== 1) {
      for (let dec = 3; dec <= 6; dec++) if (Number(r.toFixed(dec)) !== 1) return PL.num(r, dec) + 'x';
    }
    return ST.ratioText(r);
  };
  function ciRange(lo, hi) { return ST.ciText(lo) + ' to ' + ST.ciText(hi); }
  // A rate against the baseline's: "1.88x", or for a small fraction "0.37% of".
  function rateOf(r) { return r >= 0.1 ? ST.ratioText(r) : PL.pct(100 * r, r >= 0.01 ? 1 : 2) + ' of'; }
  // A time against the baseline's: "47% shorter than", "20% longer than", "312 times as long as" the baseline's time.
  function timeChange(r) {
    if (r < 1) return r >= 0.1 ? PL.pct(100 - 100 * r, 0) + ' shorter than in the baseline' : 'only ' + ST.ratioText(r) + ' the baseline\'s time';
    return r < 2 ? PL.pct(100 * r - 100, 0) + ' longer than in the baseline' : PL.num(r, r >= 10 ? 0 : 1) + ' times as long as in the baseline';
  }
  // Who was faster in more pairs of times: "faster in 73% of pairs", or "slower in 100% of pairs".
  function pairsText(share) { return share >= 0.5 ? 'faster in ' + PL.pct(100 * share, 0) + ' of pairs' : 'slower in ' + PL.pct(100 - 100 * share, 0) + ' of pairs'; }

  // The samples a comparison tests: the time of every successful file, or of every successful request of one operation.
  function cmpFileTimes(x) { return x.d.files.filter(function (f) { return f.ok && f.ms > 0; }).map(function (f) { return f.ms; }); }
  function cmpOpTimes(x, op) { return (x.d.opsByType[op] || []).filter(function (o) { return o.status >= 200 && o.status < 300 && o.ms > 0; }).map(function (o) { return o.ms; }); }

  // "Is the difference real?" for each run against the baseline. The throughput (operations per second for IOPS tests) of
  // the repeats is tested with Welch's t-test on the logarithms; the time per file, or per request of each operation, with
  // the Mann-Whitney U test and the Hodges-Lehmann interval of the ratio of the times. A difference counts as real when p is
  // below 0.05 and the interval leaves out 1 (no change).
  function compareStats(runs) {
    const base = runs[0], rows = [];
    if (!base || base.d.capture) return { rows: rows, baseCapture: !!(base && base.d.capture) };
    const repeats = function (x, key) { return sweepInfo(x.run, x.d) ? null : (x.d.stats.iterations || []).map(function (it) { return it[key]; }); };
    const timeRow = function (i, measure, op, a, b) {
      const row = { run: i, kind: 'time', measure: measure, op: op, unit: op ? 'requests' : 'files', a: a, b: b, da: PL.dist(a), db: PL.dist(b) };
      if (a.length < 8 || b.length < 8) { row.few = true; return row; }
      row.mw = ST.mannWhitney(a, b);
      row.hl = ST.hlRatio(a, b);
      row.ratio = row.hl ? row.hl.ratio : row.db.p50 / row.da.p50;
      row.ci = row.hl && isFinite(row.hl.lo) ? { lo: row.hl.lo, hi: row.hl.hi } : null;
      row.real = !!(row.mw && row.ci && row.mw.p < 0.05 && (row.ci.lo > 1 || row.ci.hi < 1));
      row.better = row.ratio < 1;
      return row;
    };
    runs.forEach(function (x, i) {
      if (!i) return;
      if (x.d.capture) { rows.push({ run: i, kind: 'na', measure: 'Every measure', why: 'An app-driven capture is one window of the application\'s activity: it has no repeats to test against the baseline.' }); return; }
      if (x.run.mode !== base.run.mode) { rows.push({ run: i, kind: 'na', measure: 'Every measure', why: 'A different kind of test than the baseline (' + tcInfo(x.run).title + ' against ' + tcInfo(base.run).title + ').' }); return; }
      if (x.run.mode === 'files' || x.run.mode === 'iops') {
        const key = x.run.mode === 'files' ? 'mibps' : 'opsPerSec';
        const a = repeats(base, key), b = repeats(x, key);
        const w = a && b ? ST.welchLog(a, b) : null;
        rows.push({ run: i, kind: 'rate', measure: x.run.mode === 'files' ? 'Throughput of the repeats' : 'Operations per second of the repeats', key: key, a: a || [], b: b || [], w: w, sweep: !a || !b,
          real: !!(w && !w.degenerate && w.p < 0.05 && (w.lo > 1 || w.hi < 1)), better: !!(w && w.ratio > 1) });
      }
      if (x.run.mode === 'files') rows.push(timeRow(i, 'Time per file', null, cmpFileTimes(base), cmpFileTimes(x)));
      else {
        const ops = Object.keys(base.d.opsByType).filter(function (op) { return cmpOpTimes(base, op).length && cmpOpTimes(x, op).length; })
          .sort(function (p, q) { return cmpOpTimes(base, q).length - cmpOpTimes(base, p).length; }).slice(0, 3);
        ops.forEach(function (op) { rows.push(timeRow(i, opLabel(op) + ' time', op, cmpOpTimes(base, op), cmpOpTimes(x, op))); });
      }
    });
    return { rows: rows };
  }
  R.compareStats = compareStats;

  // One sentence per test, for "What this means" and the findings of the section.
  function statSentence(row, runs) {
    const who = 'Run ' + (row.run + 1);
    if (row.kind === 'na') return ['info', who + ': ' + row.why];
    if (row.kind === 'rate') {
      const what = row.key === 'mibps' ? 'throughput' : 'operations per second';
      if (row.sweep) return ['info', who + ': a sweep repeats the workload with different settings, so its repeats cannot be tested against the baseline\'s.'];
      if (!row.w) { const one = row.a.length < 2; const n = one ? row.a.length : row.b.length; return ['info', who + ': run each side at least 3 times (Iterations) to test whether the ' + what + ' difference is larger than normal variation; ' + (one ? 'the baseline' : who) + ' has ' + n + ' repeat' + (n === 1 ? '' : 's') + '.']; }
      if (row.w.degenerate) return ['info', who + ': the repeats did not vary at all, so no interval can be computed.'];
      const ci = ciRange(row.w.lo, row.w.hi);
      if (row.real) return [row.better ? 'ok' : 'warn', 'Statistically clear: across ' + row.w.na + ' and ' + row.w.nb + ' repeats, ' + who + '\'s ' + what + ' was ' + rateOf(row.w.ratio) + ' the baseline\'s (95% confidence interval ' + ci + ', ' + ST.pText(row.w.p) + '), so the difference is not chance.'];
      return ['info', 'Not statistically clear: ' + who + '\'s ' + what + ' is ' + rateOf(row.w.ratio) + ' the baseline\'s, but the repeats vary too much (CV ' + PL.pct(row.w.cvA, 0) + ' and ' + PL.pct(row.w.cvB, 0) + ') to tell this from chance (95% confidence interval ' + ci + ', ' + ST.pText(row.w.p) + '). Repeat both runs, more times or at a quieter moment.'];
    }
    if (row.few) return ['info', who + ': ' + row.measure.toLowerCase() + ' needs at least 8 ' + row.unit + ' a side to be tested (' + row.a.length + ' and ' + row.b.length + ').'];
    const ci = row.ci ? ciRange(row.ci.lo, row.ci.hi) : '-';
    const typical = 'typical ' + PL.ms(row.db.p50) + ' against ' + PL.ms(row.da.p50);
    const item = row.op ? 'request' : 'file';
    if (row.real) return [row.better ? 'ok' : 'warn', who + ': ' + row.measure.toLowerCase() + ' was about ' + timeChange(row.ratio) + ' (' + typical + '; 95% interval ' + ci + ' of the baseline\'s time, ' + ST.pText(row.mw.p) + '): a real difference. ' + (row.mw.lowerShare >= 0.5 ? who + '\'s ' + item + ' was the faster one in ' + PL.pct(100 * row.mw.lowerShare, 0) : 'The baseline\'s ' + item + ' was the faster one in ' + PL.pct(100 - 100 * row.mw.lowerShare, 0)) + ' of all pairs.'];
    return ['info', who + ': ' + row.measure.toLowerCase() + ' was about ' + timeChange(row.ratio) + ' (' + typical + '), within normal variation (' + ST.pText(row.mw ? row.mw.p : NaN) + ', 95% interval ' + ci + ' of the baseline\'s time).'];
  }

  // The section: a table of the tests, what each one means, and every file or request time of each run as a distribution.
  function statsSection(runs, CS) {
    const sec = section('', 'Is the difference real?', 'A difference between two runs can come from the change you made, or only from normal variation: other traffic on the link, a busy moment in the network or in Azure. These tests show how sure the comparison is. A difference counts as real when its 95% confidence interval leaves out "no change" (1.00x) and p is below 0.05: a difference this large would then appear by chance less than once in 20 repeats of the same set-up.', 'stability');
    if (CS.baseCapture) { sec.appendChild(note('The baseline is an app-driven capture: one window of the application\'s activity, with no repeats to test. Compare repeated captures by their sub-test results, or use a tool-driven run as the baseline.', 'info')); return sec; }
    if (!CS.rows.length) { sec.appendChild(note('Nothing to test: the runs have no repeats or request times in common.', 'info')); return sec; }
    const many = runs.length > 2;
    const verdict = function (row) {
      if (row.kind === 'na' || row.sweep) return badge('not applicable', '');
      if ((row.kind === 'rate' && (!row.w || row.w.degenerate)) || row.few) return badge('too few repeats', 'warn');
      if (!row.real) return badge('not confirmed', 'info');
      return badge(row.better ? 'faster, confirmed' : 'slower, confirmed', row.better ? 'ok' : 'bad');
    };
    const val = function (row, side) {
      if (row.kind === 'na') return '';
      if (row.kind === 'rate') {
        const arr = side === 'a' ? row.a : row.b, d = PL.dist(arr.filter(function (v) { return v > 0; }));
        if (!d) return '-';
        const fmt = row.key === 'mibps' ? PL.mibps : function (v) { return PL.num(v, v >= 100 ? 0 : 1) + ' ops/s'; };
        return h('span', null, fmt(d.mean), h('div', { class: 'rpt-small' }, PL.int(d.n) + ' repeat' + (d.n === 1 ? '' : 's') + (d.n > 1 ? ', CV ' + PL.pct(d.mean ? 100 * d.stdev / d.mean : NaN, 0) : '')));
      }
      const d = side === 'a' ? row.da : row.db;
      return d ? h('span', null, PL.ms(d.p50), h('div', { class: 'rpt-small' }, 'typical of ' + PL.int(d.n) + ' ' + row.unit)) : '-';
    };
    const change = function (row) {
      if (row.kind === 'na' || row.few) return '';
      if (row.kind === 'rate') return row.w ? ST.ratioText(row.w.ratio) : '-';
      return ST.ratioText(row.ratio) + ' the time';
    };
    const interval = function (row) {
      if (row.kind === 'rate') return row.w && !row.w.degenerate ? ciRange(row.w.lo, row.w.hi) : '';
      return row.ci ? ciRange(row.ci.lo, row.ci.hi) : '';
    };
    const pv = function (row) { return row.kind === 'rate' ? (row.w && !row.w.degenerate ? ST.pText(row.w.p) : '') : row.mw ? ST.pText(row.mw.p) : ''; };
    const cols = [];
    if (many) cols.push({ label: 'Run', value: function (r) { return 'Run ' + (r.run + 1); } });
    cols.push({ label: 'Measure', value: function (r) { return r.measure; } },
      { label: 'Baseline', render: function (r) { return val(r, 'a'); }, value: function () { return 0; }, num: true },
      { label: many ? 'This run' : 'Run 2', render: function (r) { return val(r, 'b'); }, value: function () { return 0; }, num: true },
      { label: 'Change', value: change, num: true, title: 'Throughput: ratio of the geometric means of the repeats. Times: Hodges-Lehmann ratio, the median of the ratios of every pair of times.' },
      { label: '95% interval', value: interval, num: true, title: 'The range that holds the true ratio with 95% confidence' },
      { label: 'p', value: pv, num: true, title: 'The chance of a difference at least this large if both runs came from the same set-up' },
      { label: 'Verdict', render: function (r) { return h('span', null, verdict(r), r.kind === 'time' && r.mw && !r.few ? h('div', { class: 'rpt-small' }, pairsText(r.mw.lowerShare)) : null); }, value: function () { return 0; } });
    sec.appendChild(card(null, table(cols, CS.rows, { sortable: false })));
    sec.appendChild(h('ul', { class: 'rpt-findings' }, CS.rows.map(function (r) { const s = statSentence(r, runs); return h('li', { class: s[0] }, s[1]); })));
    // Every file or request time of each run, as a cumulative distribution: the further left a curve, the faster.
    const first = CS.rows.find(function (r) { return r.kind === 'time'; });
    if (first) {
      const files = !first.op;
      const series = runs.map(function (x, i) {
        if (x.d.capture || x.run.mode !== runs[0].run.mode) return null;
        const vals = files ? cmpFileTimes(x) : cmpOpTimes(x, first.op);
        return vals.length ? { name: i === 0 ? 'Baseline' : 'Run ' + (i + 1), color: CMPCOLOR[i % CMPCOLOR.length], values: vals } : null;
      }).filter(Boolean);
      if (series.length > 1) {
        sec.appendChild(card(first.measure + ': every ' + (files ? 'file' : 'request') + ' of each run', chart(PLC.cdf, { series: series, height: 260, x: { format: msTick, label: (files ? 'time per file' : 'request time') + ' (log scale)' } })));
        sec.appendChild(h('p', { class: 'rpt-small' }, 'Each curve rises from the fastest ' + (files ? 'file' : 'request') + ' on the left to the slowest on the right: a point reads "this share of the ' + (files ? 'files' : 'requests') + ' took at most this long". A curve further to the left is faster; a long flat tail on the right is a few slow ' + (files ? 'files' : 'requests') + '.'));
      }
    }
    sec.appendChild(h('p', { class: 'rpt-small' }, 'Method: throughput of the repeats (iterations) with Welch\'s t-test on the logarithms, so the change is a ratio of geometric means; times with the Mann-Whitney U test (rank-based: no assumption about the shape of the distribution) and the Hodges-Lehmann estimate, the median of the ratios of every pair of times, with its 95% interval. The files and requests of one run share its conditions (time of day, the load on the link), so the time tests describe these runs as they were measured: repeat both at other times before treating a difference as permanent.'));
    return sec;
  }

  // Colours of the runs of a comparison, in order (the baseline first).
  const CMPCOLOR = ['#8593aa', '#0f6cbd', '#12805a', '#d9701f', '#5b4bb7', '#c8384a'];

  // What a comparison means for the migration: the time to move the planned data volume (Settings, copied into each run) at
  // each Azure run's read rate, and the time one run saves against the baseline. On-premises runs and captures are left out.
  function compareMove(runs) {
    const tb = runs.map(function (x) { return ((x.run.plan || {}).planning || {}).migrateTB || 0; }).find(function (v) { return v > 0; });
    if (!tb) return null;
    const list = runs.map(function (x, i) {
      if (x.d.capture || x.d.isFs) return null;
      const ds = x.d.dirs.find(function (q) { return q.direction === 'download' || q.direction === 'read'; });
      return ds && ds.mibps > 0 ? { i: i, rate: ds.mibps, secs: secondsFor(tb, ds.mibps) } : null;
    }).filter(Boolean);
    if (!list.length) return null;
    let best = list[0];
    list.forEach(function (o) { if (o.secs < best.secs) best = o; });
    const nm = function (o) { return o.i === 0 ? 'the baseline' : 'Run ' + (o.i + 1); };
    const baseItem = list.find(function (o) { return o.i === 0; });
    const caveat = ' These are read rates: the migration tool and its upload rate decide the real duration.';
    let point;
    if (baseItem && best !== baseItem) point = ['ok', 'Moving ' + tbText(tb) + ' at ' + nm(best) + '\'s read rate would take about ' + longDur(best.secs) + ' instead of ' + longDur(baseItem.secs) + ' at the baseline\'s: about ' + longDur(baseItem.secs - best.secs) + ' sooner.' + caveat];
    else if (baseItem && list.length > 1) point = ['info', 'Moving ' + tbText(tb) + ' would take about ' + longDur(baseItem.secs) + ' at the baseline\'s read rate, the fastest of the runs compared (' + list.filter(function (o) { return o !== baseItem; }).map(function (o) { return nm(o) + ': ' + longDur(o.secs); }).join(', ') + ').' + caveat];
    else point = ['info', 'Moving ' + tbText(tb) + ' at ' + nm(best) + '\'s read rate would take about ' + longDur(best.secs) + '.' + caveat];
    return {
      card: { label: 'Time to move ' + tbText(tb), icon: 'hourglass', value: longDur(best.secs), sub: 'at ' + nm(best) + '\'s read rate, ' + PL.mibps(best.rate) + (baseItem && best !== baseItem ? '; the baseline: ' + longDur(baseItem.secs) : ''), chip: { text: best.i === 0 ? 'Baseline' : 'Run ' + (best.i + 1), cls: 'r-info' } },
      point: point
    };
  }
  R.compareMove = compareMove;

  // A throughput ratio against the baseline, in words. Below half the speed "N% slower" misleads (99.6% slower rounds to
  // "100% slower"), so the share of the baseline's speed is named instead.
  function speedText(ratio) {
    if (Math.abs(ratio - 1) < 0.05) return 'about the same as';
    if (ratio > 1) return ratio < 1.5 ? PL.num(100 * ratio - 100, 0) + '% faster than' : PL.num(ratio, ratio >= 10 ? 0 : 1) + 'x as fast as';
    if (ratio >= 0.5) return PL.num(100 - 100 * ratio, 0) + '% slower than';
    return 'at ' + PL.pct(100 * ratio, ratio >= 0.1 ? 0 : ratio >= 0.01 ? 1 : 2) + ' of the speed of';
  }
  R.speedText = speedText;

  function compareAssess(runs) {
    const points = [], cards = [];
    let headline = '';
    const cap = function (s) { return s.charAt(0).toUpperCase() + s.slice(1); };
    const groups = [['upload', 'write'], ['download', 'read']];
    groups.forEach(function (g) {
      const vals = runs.map(function (x) { const ds = x.d.dirs.find(function (q) { return g.indexOf(q.direction) >= 0; }); return ds ? ds.mibps : NaN; });
      if (vals.filter(function (v) { return v > 0; }).length < 2) return;
      const name = g[0] === 'upload' ? 'Upload / write' : 'Download / read';
      const base = vals[0];
      let bi = 0;
      vals.forEach(function (v, i) { if (v > vals[bi]) bi = i; });
      cards.push({ label: name + ' throughput', icon: 'gauge', value: PL.mibps(vals[bi]), sub: 'fastest: ' + runs[bi].name, chip: { text: bi === 0 ? 'Baseline fastest' : 'Run ' + (bi + 1) + ' fastest', cls: 'r-info' } });
      vals.forEach(function (v, i) {
        if (!i || !(v > 0) || !(base > 0)) return;
        const ratio = v / base;
        const how = speedText(ratio);
        if (!headline) headline = cap(runs[i].name) + ' is ' + how + ' the baseline for ' + name.toLowerCase();
        points.push([Math.abs(ratio - 1) < 0.05 ? 'info' : ratio > 1 ? 'ok' : 'warn', name + ': ' + runs[i].name + ' ran at ' + PL.mibps(v) + ' against ' + PL.mibps(base) + ' for the baseline (' + how + ' the baseline).']);
      });
    });
    const ops = Array.from(new Set([].concat.apply([], runs.map(function (x) { return (x.d.stats.operations || []).filter(function (o) { return o.ms && ['PutBlob', 'GetBlob', 'FsWrite', 'FsRead'].indexOf(o.op) >= 0; }).map(function (o) { return o.op; }); }))));
    if (!points.length) ops.forEach(function (op) {
      const vals = runs.map(function (x) { const o = (x.d.stats.operations || []).find(function (q) { return q.op === op; }); return o && o.ms ? o.ms.p50 : NaN; });
      vals.forEach(function (v, i) {
        if (!i || !(v > 0) || !(vals[0] > 0)) return;
        const r = v / vals[0];
        // Times: "45% faster" is 45% less time; beyond twice the time a multiple reads better than "150% slower".
        const how = r <= 1 ? PL.num(100 - 100 * r, 0) + '% faster than' : r < 2 ? PL.num(100 * r - 100, 0) + '% slower than' : 'with ' + PL.num(r, r >= 10 ? 0 : 1) + 'x the time of';
        if (!headline) headline = cap(runs[i].name) + ' answers ' + how + ' the baseline (' + opLabel(op) + ')';
        points.push([r <= 1 ? 'ok' : 'warn', opLabel(op) + ': typical request ' + PL.ms(v) + ' for ' + runs[i].name + ' against ' + PL.ms(vals[0]) + ' for the baseline (' + how.replace(/ (than|of)$/, '') + ').']);
      });
    });
    const fails = runs.filter(function (x) { return x.d.stats.filesFailed || x.d.opsFailed || x.run.status !== 'completed'; });
    if (fails.length) points.push(['bad', fails.map(function (x) { return cap(x.name); }).join(', ') + ' did not complete cleanly, which weakens the comparison.']);
    return { cards: cards, points: points, headline: headline || 'Results side by side', tone: fails.length ? 'warn' : 'info', label: fails.length ? 'Check the runs' : 'Comparison' };
  }

  function compareSummary(CA, runs) {
    const wrap = h('section', { class: 'rpt-summary' });
    wrap.appendChild(h('div', { class: 'rpt-verdict ' + CA.tone },
      h('div', { class: 'rpt-verdict-ico' }, CA.tone === 'ok' ? '\u2713' : CA.tone === 'info' ? '\u21c4' : '!'),
      h('div', { class: 'rpt-verdict-body' },
        h('div', { class: 'rpt-verdict-label' }, 'Executive summary \u00b7 ' + runs.length + ' runs compared'),
        h('h2', null, CA.headline),
        h('p', null, 'The first run is the baseline. In the tables, green differences are better than the baseline and red ones worse (no colour under 2%); section 3 tests whether each difference is larger than normal variation.'))));
    if (CA.cards.length) { const grid = h('div', { class: 'rpt-score' }); CA.cards.forEach(function (c) { grid.appendChild(scoreCard(c)); }); wrap.appendChild(balance(grid, 4)); }
    if (CA.points.length) wrap.appendChild(h('div', { class: 'rpt-meaning' }, h('h3', null, 'What this means'), h('ul', { class: 'rpt-findings' }, CA.points.map(function (x) { return h('li', { class: x[0] }, x[1]); }))));
    return wrap;
  }

  // ---------------------------------------------------------------- synthetic run report
  R.renderRun = function (root, bundle, ctx) {
    ctx = ctx || {};
    R._charts = [];
    const run = bundle.run;
    if (run.kind === 'recorder') return R.renderRecorder(root, bundle, ctx);
    if (run.kind === 'capture') return R.renderCapture(root, bundle, ctx);
    const d = R.derive(run);
    const tc = tcInfo(run);
    const st = d.stats;
    R._secNo = 0;
    const hasTransfers = run.mode === 'files' && d.files.length > 0;
    const hasSweep = !!sweepInfo(run, d);
    const hasRepeat = (st.iterations || []).length > 1 && !hasSweep;
    let n = 3 + (hasSweep ? 1 : 0) + (hasTransfers ? 1 : 0) + 1 + (hasRepeat ? 1 : 0);
    const onprem = d.isFs && R.op ? R.op.doc(bundle) : null;
    if (!d.isFs) { d.secAzure = ++n; n++; }
    else if (onprem) d.secOnprem = ++n;
    n++;
    if (run.mode === 'files') n++;
    d.secErrors = ++n;
    PL.clear(root);
    const doc = h('div', { class: 'rpt' });
    root.appendChild(doc);

    const statusTone = run.status === 'completed' && !st.filesFailed && !st.requestErrors ? 'ok' : (run.status === 'completed' ? 'warn' : 'bad');
    const fsInfo = d.isFs ? (run.target.fsInfo || (onprem && onprem.info) || null) : null;
    const targetText = d.isFs ? (run.target.label || 'On-premises storage') + ' - ' + (fsInfo && fsInfo.kindText ? fsInfo.kindText + ' - ' : '') + run.target.fsPath : 'Azure Blob ' + run.target.accountName + ' / ' + run.target.container;
    doc.appendChild(cover({
      customer: run.customer, eyebrow: (d.isFs ? (fsInfo && fsInfo.kindText ? fsInfo.kindText + ' benchmark' : 'On-premises storage benchmark') : 'On-premises to Azure Blob Storage') + ' \u00b7 ' + tc.title,
      title: run.name || tc.title, subtitle: tc.text,
      generated: ctx.generatedUtc,
      meta: [
        ['Run ID', run.runId], ['Started', PL.utc(run.startUtc)], ['Local time', PL.local(run.startUtc)],
        ['Target', targetText], ['Client', (run.environment && run.environment.computerName) || '-'], ['Status', h('span', { class: 'rpt-status ' + statusTone }, run.status + (statusTone === 'ok' ? '' : ' (see findings)'))]
      ]
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    const A = R.assess(bundle, d);
    A.secConclusion = d.secErrors + 1;
    doc.appendChild(summaryBlock(A));
    doc.appendChild(guideBlock(d));

    // 1. Key results
    const s1 = section('1', 'Key results', (d.isFs ? 'Measured by the tool on this computer against the on-premises storage' + (onprem ? '; what Windows measured on the storage meanwhile follows in section ' + d.secOnprem + '.' : '.') : 'Measured by the tool on this computer; Azure\'s own record of the same requests follows in section ' + d.secAzure + '.') + ' Each tile shows a value and what it is based on; the coloured edge is green when fine, amber for attention and red for a problem.');
    const tiles = h('div', { class: 'rpt-kpis' });
    if (run.mode === 'files') {
      d.dirs.forEach(function (ds) {
        tiles.appendChild(kpi(dirLabel(ds.direction), PL.mibps(ds.mibps), PL.mbps(ds.mbps) + ' aggregate \u00b7 ' + PL.bytes(ds.bytes), 'accent'));
      });
      tiles.appendChild(kpi('Files transferred', PL.int(st.filesOk) + ' / ' + PL.int(st.files), st.filesFailed ? st.filesFailed + ' failed' : 'all succeeded', st.filesFailed ? 'bad' : 'ok'));
      tiles.appendChild(kpi('Measurement window', PL.dur(st.windowMs), d.windows.length + ' iteration(s)'));
      d.dirs.forEach(function (ds) {
        if (ds.fileMs) tiles.appendChild(kpi('Per-file time (' + ds.direction + ')', PL.ms(ds.fileMs.p50) + ' p50', 'p95 ' + PL.ms(ds.fileMs.p95) + ' \u00b7 max ' + PL.ms(ds.fileMs.max)));
        if (ds.ttfbMs) tiles.appendChild(kpi('Time to first byte', PL.ms(ds.ttfbMs.p50) + ' p50', 'p95 ' + PL.ms(ds.ttfbMs.p95)));
      });
      tiles.appendChild(st.windowMs >= 2000 ? kpi('Peak 1-second throughput', PL.mibps(st.peakMiBps1s), 'all directions, bytes on the wire')
        : kpi('Peak 1-second throughput', 'n/a', 'window shorter than 2 s - use the aggregate'));
    } else {
      (st.operations || []).forEach(function (o) {
        const rate = PL.num(o.perSec, 0) + ' ops/s' + (o.activeMs ? ' over ' + PL.dur(o.activeMs) : '');
        if (run.mode === 'latency') tiles.appendChild(kpi(opLabel(o.op) + ' latency', PL.ms(o.ms && o.ms.p50) + ' p50', 'p95 ' + PL.ms(o.ms && o.ms.p95) + ' \u00b7 p99 ' + PL.ms(o.ms && o.ms.p99) + ' \u00b7 ' + rate, 'accent'));
        else tiles.appendChild(kpi(opLabel(o.op), PL.num(o.perSec, 0) + ' ops/s', 'p50 ' + PL.ms(o.ms && o.ms.p50) + ' \u00b7 p95 ' + PL.ms(o.ms && o.ms.p95) + ' \u00b7 p99 ' + PL.ms(o.ms && o.ms.p99), 'accent'));
      });
      tiles.appendChild(kpi('Total operations', PL.int(st.requests), PL.num(st.opsPerSec, 0) + ' ops/s over ' + PL.dur(st.windowMs)));
      tiles.appendChild(kpi('Object size', PL.bytes(run.plan && run.plan.objectBytes), run.mode === 'iops' ? (run.plan.concurrency + ' concurrent workers') : 'one request at a time'));
    }
    tiles.appendChild(kpi('Requests / errors / retries', PL.int(st.requests) + ' / ' + PL.int(st.requestErrors) + ' / ' + PL.int(st.retries), st.throttled ? st.throttled + ' throttled (503/500)' : (d.isFs ? 'file-system operations' : 'no throttling observed'), st.requestErrors || st.throttled ? 'warn' : 'ok'));
    if (run.mode === 'files') {
      if (d.isFs && !st.integrityVerified && !st.integrityMismatch) tiles.appendChild(kpi('Integrity', PL.int(d.files.filter(function (f) { return f.sha256; }).length) + ' hashed', 'SHA-256 of each file recorded; reads are verified against it'));
      else tiles.appendChild(kpi('Integrity', PL.int(st.integrityVerified) + ' verified', st.integrityMismatch ? st.integrityMismatch + ' mismatch' : integritySummary(d.files), st.integrityMismatch ? 'bad' : (st.integrityVerified && st.integrityVerified === st.filesOk ? 'ok' : '')));
    }
    s1.appendChild(balance(tiles));
    s1.appendChild(findings(run, d));
    doc.appendChild(s1);
    if (hasSweep) doc.appendChild(sweepSection(A));

    // 2. Test record
    const s2 = section('2', 'Test record', 'What was tested, when and how: the facts an auditor, or a later comparison, needs.');
    s2.appendChild(testRecord(run, d));
    doc.appendChild(s2);

    // 3. Throughput & concurrency over time
    const s3 = section('3', 'Throughput and concurrency over time', 'How fast data moved, second by second (sampled every 250 ms). A steady line means a smooth transfer; dips and gaps point to waits, retries or a busy link. Shaded areas are the timed measurement windows; dashed NIC lines are the whole network adapter, including other programs.');
    const bands = d.windows.map(function (w) { return { x0: w.t0, x1: w.t1, label: 'Iteration ' + w.iter }; });
    const z = zoomDomain(d);
    const clip = function (pts) { return z ? pts.filter(function (p) { return p[0] >= z.min && p[0] <= z.max; }) : pts; };
    const xz = z ? { min: z.min, max: z.max } : {};
    const mw = st.windowMs > 0 && st.windowMs < 3000 ? 500 : 1000;
    const up = clip(rateSeries(d.samples, ['up'], mw)), down = clip(rateSeries(d.samples, ['down'], mw));
    const nicTx = clip(rateSeries(d.samples, ['nicTx'], mw)), nicRx = clip(rateSeries(d.samples, ['nicRx'], mw));
    const upName = d.isFs ? 'Write MiB/s (tool)' : 'Upload MiB/s (tool)', downName = d.isFs ? 'Read MiB/s (tool)' : 'Download MiB/s (tool)';
    const thrSeries = [];
    if (up.some(function (p) { return p[1] > 0.0001; })) thrSeries.push({ name: upName, color: d.isFs ? DIRCOLOR.write : DIRCOLOR.upload, points: up, area: true });
    if (down.some(function (p) { return p[1] > 0.0001; })) thrSeries.push({ name: downName, color: d.isFs ? DIRCOLOR.read : DIRCOLOR.download, points: down, area: true });
    if (!d.isFs) {
      if (nicTx.some(function (p) { return p[1] > 0.01; })) thrSeries.push({ name: 'NIC sent MiB/s', color: '#7d8aa3', points: nicTx, dash: true, width: 1.5 });
      if (nicRx.some(function (p) { return p[1] > 0.01; })) thrSeries.push({ name: 'NIC received MiB/s', color: '#b0b9c9', points: nicRx, dash: true, width: 1.5 });
    }
    s3.appendChild(card('Throughput (' + (mw === 500 ? '0.5' : '1') + '-second moving window)', chart(PLC.line, { series: thrSeries, bands: bands, x: xz, height: 270, y: { format: fmtAuto, label: 'MiB/s' }, empty: 'Run too short for a time series' })));
    const grid = h('div', { class: 'rpt-grid2' });
    grid.appendChild(card('Requests in flight', chart(PLC.line, { series: [{ name: 'In-flight requests', color: '#5b4bb7', points: clip(d.samples.map(function (x) { return [x.t, x.inflight]; })), area: true }], bands: bands, x: xz, height: 200, y: { integer: true, format: function (v) { return PL.int(v); } } })));
    const cpuSeries = [{ name: 'Machine CPU %', color: '#d9701f', points: clip(d.samples.filter(function (x) { return x.cpu >= 0; }).map(function (x) { return [x.t, x.cpu]; })) },
      { name: 'Tool process CPU %', color: '#c98b00', dash: true, points: clip(d.samples.filter(function (x) { return x.proc >= 0; }).map(function (x) { return [x.t, x.proc]; })) }];
    grid.appendChild(card('Client CPU', chart(PLC.line, { series: cpuSeries, bands: bands, x: xz, height: 200, y: { max: 100, format: function (v) { return PL.int(v) + '%'; } } })));
    s3.appendChild(grid);
    if (z) s3.appendChild(h('p', { class: 'rpt-small' }, 'Charts are zoomed to the measurement window' + (d.windows.length > 1 ? 's' : '') + ' with a margin; ' +
      PL.dur(z.min) + ' of preparation, warm-up and minute alignment before' + (z.after > 500 ? ' and ' + PL.dur(z.after) + ' of verification and clean-up after' : '') + ' are not drawn (all samples are in run.json).'));
    const nWin = (d.samples || []).filter(function (x) { return d.windows.some(function (w) { return x.t >= w.t0 && x.t <= w.t1; }); }).length;
    if (!nWin) s3.appendChild(note('The measurement window (' + PL.dur(st.windowMs) + ') is shorter than the 250 ms sampling interval, so no in-flight or CPU sample falls inside it; the charts show the samples around it.'));
    else if (nWin < 4) s3.appendChild(note('Only ' + nWin + ' sample(s) fall inside the ' + PL.dur(st.windowMs) + ' measurement window (in flight ' + PL.num(st.avgInflight, 1) + ', machine CPU ' + PL.pct(st.cpuAvg) + ') - too few to judge whether the client limited the result.'));
    else s3.appendChild(note('Average in-flight requests ' + PL.num(st.avgInflight, 1) + ' (peak ' + PL.int(st.peakInflight) + '). Client CPU averaged ' + PL.pct(st.cpuAvg) + ' (max ' + PL.pct(st.cpuMax) + ') during the windows' + cpuVerdict(d)));
    if (A.stab) s3.appendChild(stabilityCard(A.stab, d));
    doc.appendChild(s3);

    // 4. Transfers
    if (run.mode === 'files' && d.files.length) {
      const s4 = section('4', 'Individual transfers', 'One bar per file, from its start to its finish: long bars are slow files, and bars side by side ran in parallel. Failed transfers are outlined in red.');
      const rows = d.files.map(function (f) {
        const tt = '<div class="plc-tip-h">' + PL.esc(f.name) + '</div>' +
          '<div class="plc-tip-r">' + PL.esc(dirLabel(f.direction)) + '</div>' +
          '<div class="plc-tip-r">Size<b>' + PL.bytes(f.bytes) + '</b></div><div class="plc-tip-r">Duration<b>' + PL.ms(f.ms) + '</b></div>' +
          '<div class="plc-tip-r">Throughput<b>' + PL.mibps(f.mibps) + '</b></div>' +
          (f.tFirst >= 0 ? '<div class="plc-tip-r">First byte<b>' + PL.ms(f.tFirst - f.t0) + '</b></div>' : '') +
          '<div class="plc-tip-r">' + PL.esc(f.vuName || '') + ' \u00b7 ' + PL.esc(f.mode || '') + '</div>';
        return { label: f.name, start: f.t0, end: f.t1, mark: f.tFirst >= 0 ? f.tFirst : undefined, color: DIRCOLOR[f.direction] || '#0f6cbd', failed: !f.ok, tip: tt };
      });
      const legendItems = Object.keys(PL.groupBy(d.files, function (f) { return f.direction; })).map(function (k) { return { name: dirLabel(k), color: DIRCOLOR[k] }; });
      s4.appendChild(card('Transfer waterfall', chart(PLC.gantt, { rows: rows, bands: bands, legendItems: legendItems, xLabel: 'time since run start', margin: { l: 170 } })));
      const ok = d.files.filter(function (f) { return f.ok && f.bytes > 0; });
      const scSeries = Object.keys(PL.groupBy(ok, function (f) { return f.direction; })).map(function (k) {
        return {
          name: dirLabel(k), color: DIRCOLOR[k], points: ok.filter(function (f) { return f.direction === k; }).map(function (f) {
            return { x: f.bytes, y: f.ms, tip: '<div class="plc-tip-h">' + PL.esc(f.name) + '</div><div class="plc-tip-r">' + PL.bytes(f.bytes) + ' in ' + PL.ms(f.ms) + '<b>' + PL.mibps(f.mibps) + '</b></div>' };
          })
        };
      });
      const g2 = h('div', { class: 'rpt-grid2' });
      g2.appendChild(card('File size vs. transfer time', chart(PLC.scatter, { series: scSeries, height: 260, x: { log: true, kind: 'bytes', format: function (v) { return PL.bytes(v, 0); }, label: 'file size' }, y: { log: true, format: PL.ms, label: 'duration' } })));
      g2.appendChild(card('By file size', bucketTable(st.buckets || [])));
      s4.appendChild(g2);
      s4.appendChild(note('Small files are dominated by request latency (round trip + service time); large files by bandwidth. A flat slope at the small end and a 1:1 slope at the large end is the expected shape.'));
      doc.appendChild(s4);
    }

    // 5. Latency
    const s5 = section('5', 'Request latency', 'How long single requests took, per REST operation: from sending the request to the last byte of the answer. p50 is the typical request; p95 means 1 in 20 were slower. Successful requests in the measurement windows only.');
    s5.appendChild(card('Percentiles by operation', opTable(st.operations || [], d.isFs)));
    const histWrap = h('div', { class: 'rpt-grid2' });
    Object.keys(d.opsByType).filter(function (op) { return d.opsByType[op].length >= 3; }).slice(0, 4).forEach(function (op) {
      const vals = d.opsByType[op].filter(function (o) { return o.status >= 200 && o.status < 300; }).map(function (o) { return o.ms; });
      histWrap.appendChild(card(opLabel(op) + ' - distribution', chart(PLC.hist, { values: vals, color: OPCOLOR[op] || '#0f6cbd', height: 200 })));
    });
    if (histWrap.childNodes.length) s5.appendChild(histWrap);
    if (run.mode !== 'files' && d.measured.length) {
      const perSec = {};
      d.measured.forEach(function (o) { const k = Math.floor(o.t1 / 1000); perSec[k] = perSec[k] || {}; perSec[k][o.op] = (perSec[k][o.op] || 0) + 1; });
      const opsNames = Object.keys(d.opsByType);
      const keys = Object.keys(perSec).map(Number).sort(function (a, b) { return a - b; });
      s5.appendChild(card('Operations per second', chart(PLC.line, {
        series: opsNames.map(function (op) { return { name: opLabel(op), color: OPCOLOR[op], points: keys.map(function (k) { return [k * 1000 + 500, perSec[k][op] || 0]; }) }; }),
        bands: bands, height: 220, y: { integer: true, format: function (v) { return PL.int(v); }, label: 'ops/s' }
      })));
    }
    if (d.isFs) {
      const fc = run.plan && run.plan.fsCache;
      if (fc === 'bypass' && !run.plan.fsCacheFallback) s5.appendChild(note('Reads bypassed the Windows file cache (unbuffered), so each read went to the storage: the latency is the storage\'s own' + (onprem ? ', and section ' + d.secOnprem + ' shows how Windows timed the same I/Os on the storage.' : '.') + ' A cache in the disk, the array or the file server can still answer.', 'info'));
      else s5.appendChild(note('File-system reads can be served from the Windows file cache or the array cache when the same files were ' + (run.plan && run.plan.readOnly ? 'read' : 'written or read') + ' shortly before' + (fc === 'use' ? ' (this test read through the cache, as chosen)' : fc === 'bypass' ? ' (this storage refused unbuffered reads, so the test read through the cache)' : '') + '; treat read latency below ~1 ms as cache hits, not disk latency.' + (run.plan && run.plan.readOnly ? '' : ' Writes use write-through and FlushFileBuffers, so they reflect the storage acknowledgement.'), 'warn'));
    }
    doc.appendChild(s5);

    // 6. Iterations
    if (hasRepeat) {
      const s6 = section('6', 'Repeatability', 'The same workload repeated. Similar results (a low coefficient of variation, CV) mean the numbers can be trusted.');
      const it = st.iterations;
      const mib = it.map(function (x) { return x.mibps; });
      const dd = PL.dist(mib);
      s6.appendChild(card('Per iteration', table([
        { label: 'Iteration', value: function (r) { return r.iter; }, num: true },
        { label: 'Start (UTC)', value: function (r) { return PL.utc(r.startUtc, true); } },
        { label: 'Window', value: function (r) { return PL.dur(r.windowMs); }, sort: function (r) { return r.windowMs; }, num: true },
        { label: 'Files', value: function (r) { return r.files - r.failed + ' / ' + r.files; }, num: true },
        { label: 'Data', value: function (r) { return PL.bytes(r.bytes); }, sort: function (r) { return r.bytes; }, num: true },
        { label: 'Aggregate', value: function (r) { return PL.mibps(r.mibps); }, sort: function (r) { return r.mibps; }, num: true },
        { label: 'Ops/s', value: function (r) { return PL.num(r.opsPerSec, 1); }, num: true }
      ], it)));
      if (dd) s6.appendChild(note('Mean ' + PL.mibps(dd.mean) + ', standard deviation ' + PL.mibps(dd.stdev) + ', CV ' + PL.pct(dd.mean ? 100 * dd.stdev / dd.mean : 0) + '.'));
      s6.appendChild(card(null, chart(PLC.bars, { categories: it.map(function (x) { return 'Iteration ' + x.iter; }), series: [{ name: 'MiB/s', values: mib, color: '#0f6cbd' }], height: 200, y: { format: function (v) { return PL.num(v, 1); } } })));
      doc.appendChild(s6);
    }

    // 7. Azure evidence and 8. request correlation (Azure targets only); on-premises: what Windows measured
    if (!d.isFs) {
      doc.appendChild(azureSection('7', bundle, d, ctx));
      doc.appendChild(logsSection('8', bundle, d, ctx));
    } else if (onprem) {
      const so = R.op.runSection(bundle, d);
      if (so) doc.appendChild(so);
    }
    // 9. Network & environment
    doc.appendChild(environmentSection('9', run, d, bundle));
    // 10. Per-file detail
    if (run.mode === 'files') {
      const s10 = section('10', 'Per-file detail', 'Every transfer with its timing, identifiers and integrity result.');
      s10.appendChild(filesTable(d.files, d));
      doc.appendChild(s10);
    }
    // 11. Errors
    const failedOps = d.ops.filter(function (o) { return !(o.status >= 200 && o.status < 300) && !(o.op === 'DeleteBlob' && o.status === 404); });
    const s11 = section('11', 'Errors, retries and throttling', failedOps.length ? failedOps.length + ' request(s) did not succeed; each retry is a separate attempt in the ledger.' : 'No failed requests were recorded.');
    if (!failedOps.length) s11.appendChild(note('All ' + PL.int(run.opsTotal || d.ops.length) + ' ' + (d.isFs ? 'file-system operations' : 'requests') + ' in the ledger (' + (run.plan && run.plan.readOnly ? 'warm-up and measurement' : 'warm-up, measurement, verification and clean-up') + ') ' + (d.isFs ? 'succeeded' : 'returned a success status') + ': 0 errors, ' + PL.int(st.retries) + ' retries' + (d.isFs ? '.' : ', ' + PL.int(st.throttled) + ' throttling responses (HTTP 503/500).'), 'ok'));
    if (failedOps.length) s11.appendChild(table([
      { label: 'Time (UTC)', value: function (o) { return PL.utc(new Date(d.abs(o.t0)).toISOString(), true); }, sort: function (o) { return o.t0; } },
      { label: 'Phase', value: function (o) { return o.phase; } },
      { label: 'Operation', value: function (o) { return opLabel(o.op); } },
      { label: 'Attempt', value: function (o) { return o.attempt; }, num: true },
      { label: 'HTTP', value: function (o) { return o.status || 'none'; }, num: true },
      { label: 'Error', value: function (o) { return (o.code ? o.code + ': ' : '') + (o.err || ''); } },
      { label: 'Request ID', value: function (o) { return o.rid || ''; }, cls: 'mono' }
    ], failedOps, { limit: 50 }));
    doc.appendChild(s11);
    doc.appendChild(conclusionSection(A));
    // 12. Evidence
    doc.appendChild(evidenceSection('12', bundle, d, ctx));
    doc.appendChild(footer(ctx.data));
    R.drawCharts();
    return doc;
  };

  // Stability over time of a sustained tool test: its throughput (operations per second for latency and IOPS tests) in
  // equal slices of the measurement windows, from the cumulative counters sampled every 250 ms. Slices of 10 s (30 s from
  // 5 minutes of measurement, 60 s from 30 minutes); null below a minute, below six slices, and for sweeps.
  R.stability = function (run, dIn) {
    if (!run || run.kind === 'capture' || run.kind === 'recorder' || (run.plan && run.plan.sweep)) return null;
    const d = dIn || R.derive(run);
    const sm = (d.samples || []).filter(function (x) { return x && x.t >= 0; }).slice().sort(function (a, b) { return a.t - b.t; });
    const total = PL.sum(d.windows || [], function (w) { return Math.max(0, w.t1 - w.t0); });
    if (sm.length < 8 || !(total >= 60000)) return null;
    const slice = total >= 1800000 ? 60000 : total >= 300000 ? 30000 : 10000;
    const files = run.mode === 'files';
    const dirs = (d.stats.directions || []).map(function (x) { return x.direction; });
    const writes = dirs.some(function (x) { return x === 'upload' || x === 'write'; }) && !dirs.some(function (x) { return x === 'download' || x === 'read'; });
    const key = files ? (writes ? 'up' : 'down') : 'ops';
    const at = function (t) {
      let lo = 0, hi = sm.length - 1;
      if (t <= sm[0].t) return sm[0][key] || 0;
      if (t >= sm[hi].t) return sm[hi][key] || 0;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (sm[mid].t <= t) lo = mid; else hi = mid; }
      const a = sm[lo], b = sm[hi], f = (t - a.t) / ((b.t - a.t) || 1);
      return (a[key] || 0) + f * ((b[key] || 0) - (a[key] || 0));
    };
    const slices = [];
    (d.windows || []).forEach(function (w) {
      for (let a = w.t0; a + slice <= w.t1 + 1; a += slice) {
        const v = (at(a + slice) - at(a)) / (slice / 1000);
        slices.push({ t: a, iter: w.iter, v: files ? v / PL.MiB : v });
      }
    });
    if (slices.length < 6) return null;
    const vals = slices.map(function (s) { return s.v; }), dd = PL.dist(vals);
    const third = Math.max(1, Math.floor(vals.length / 3));
    const avg = function (list) { return PL.sum(list, function (x) { return x; }) / list.length; };
    const tg = (run.plan && run.plan.targets) || {};
    const target = files ? (writes ? tg.uploadMiBps : tg.downloadMiBps) : run.mode === 'iops' ? tg.iopsMin : NaN;
    const S = {
      slice: slice, sliceText: PL.num(slice / 1000, 0) + ' s', key: key, n: vals.length, slices: slices, mean: dd.mean, cv: dd.mean > 0 ? 100 * dd.stdev / dd.mean : NaN,
      worst: slices.reduce(function (m, s) { return s.v < m.v ? s : m; }), best: slices.reduce(function (m, s) { return s.v > m.v ? s : m; }),
      firstAvg: avg(vals.slice(0, third)), lastAvg: avg(vals.slice(vals.length - third)), target: target > 0 ? target : NaN,
      what: files ? 'throughput' : 'operations per second',
      fmt: files ? PL.mibps : function (v) { return PL.num(v, v >= 100 ? 0 : 1) + ' ops/s'; }
    };
    S.drift = S.firstAvg > 0 ? 100 * (S.lastAvg - S.firstAvg) / S.firstAvg : NaN;
    S.share = function (thr) { return thr > 0 ? 100 * vals.filter(function (v) { return v >= thr; }).length / vals.length : NaN; };
    S.meeting = S.share(S.target);
    S.rating = rateBelow(S.cv, [10, 20, 35]);
    return S;
  };

  function stabilityCard(S, d) {
    const t0 = d.windows[0].t0;
    const rel = function (ms) { const s = Math.round(ms / 1000); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); };
    const when = function (s) { return rel(s.t - t0) + ' into the test'; };
    const tiles = h('div', { class: 'rpt-kpis' },
      kpi('Variation (CV)', PL.pct(S.cv, 0), RATING[S.rating].label + ' \u00b7 over ' + PL.int(S.n) + ' slices of ' + S.sliceText, S.rating === 'poor' ? 'bad' : S.rating === 'fair' ? 'warn' : 'ok'),
      kpi('Slowest slice', S.fmt(S.worst.v), when(S.worst) + (d.windows.length > 1 ? ' (iteration ' + S.worst.iter + ')' : '')),
      kpi('Fastest slice', S.fmt(S.best.v), when(S.best) + (d.windows.length > 1 ? ' (iteration ' + S.best.iter + ')' : '')),
      kpi('Last third vs first', (S.drift >= 0 ? '+' : '') + PL.pct(S.drift, 0), S.fmt(S.lastAvg) + ' against ' + S.fmt(S.firstAvg), S.drift <= -15 ? 'warn' : ''),
      S.target > 0 ? kpi('Slices at or above the target', PL.pct(S.meeting, 0), 'target ' + S.fmt(S.target), S.meeting >= 90 ? 'ok' : S.meeting >= 50 ? 'warn' : 'bad') : null);
    const bars = chart(PLC.bars, { categories: S.slices.map(function (s) { return rel(s.t - t0); }), series: [{ name: S.key === 'ops' ? 'ops/s' : 'MiB/s', values: S.slices.map(function (s) { return s.v; }), color: '#0f6cbd' }], height: 180, y: { format: function (v) { return PL.num(v, v >= 100 ? 0 : 1); } } });
    const text = 'The ' + S.what + ' in each ' + S.sliceText + ' slice of the measurement' + (d.windows.length > 1 ? ' windows' : ' window') + ' (minutes:seconds since the start of the first). A coefficient of variation (CV) up to 10% is Excellent, 20% Good, 35% Fair: a steady path. ' +
      (S.drift <= -15 ? 'It fell over the test: compare with the Azure-side evidence for throttling or a busier link.' : S.drift >= 15 ? 'It rose over the test, as connections warmed up or caches filled: a longer test shows the settled rate.' : 'It held level from the first third to the last.');
    return card('Stability over time', [balance(tiles, 5), bars, h('p', { class: 'rpt-small' }, text)]);
  }

  function integritySummary(files) {
    const g = PL.groupBy(files, function (f) { return (f.integrity || 'not-checked').split(' (')[0]; });
    return Object.keys(g).map(function (k) { return g[k].length + ' ' + k; }).join(', ');
  }

  // Client clock vs UTC, which Azure Storage keeps. Positive = UTC ahead of this client. Runs recorded before the NTP check
  // stored an HTTP Date estimate that treated the Date header as exact; front ends stamp it up to 1 s late, so it is
  // widened here to the same [Date, Date + 2 s) model the engine now uses.
  function clockInfo(p) {
    p = p || {};
    if (!(p.clockUncertaintyMs >= 0)) return null;
    if (p.clockSource === 'ntp') return { offset: p.clockOffsetMs, unc: p.clockUncertaintyMs, ntp: true, via: 'NTP ' + p.ntpServer };
    const legacy = !p.clockSource;
    return { offset: p.clockOffsetMs + (legacy ? 500 : 0), unc: p.clockUncertaintyMs + (legacy ? 500 : 0), ntp: false, via: 'coarse HTTP Date check' };
  }
  function signedMs(v) { return (v >= 0 ? '+' : '\u2212') + PL.num(Math.abs(v), 0) + ' ms'; }
  function clockText(p) {
    const ci = clockInfo(p);
    if (!ci) return p && p.ntpError ? 'not measured (' + p.ntpError + ')' : '';
    let t = signedMs(ci.offset) + ' \u00b1 ' + PL.num(ci.unc, 0) + ' ms';
    if (ci.ntp) {
      t += ' (NTP ' + p.ntpServer + ', round trip ' + PL.ms(p.ntpDelayMs) + ', stratum ' + p.ntpStratum + ')';
      if (p.httpDateUncertaintyMs >= 0) t += '; storage Date headers ' + (Math.abs(p.httpDateOffsetMs - ci.offset) <= p.httpDateUncertaintyMs + ci.unc ? 'agree' : 'DISAGREE') + ' (' + signedMs(p.httpDateOffsetMs) + ' \u00b1 ' + PL.num(p.httpDateUncertaintyMs, 0) + ' ms)';
    } else {
      t += ' (coarse: ' + p.clockSamples + ' storage Date headers, 1 s resolution and stamped up to 1 s late' + (p.ntpError ? '; NTP: ' + p.ntpError : '') + ')';
    }
    return t + '. Positive = UTC ahead of this client.';
  }

  function cpuLoad(d) {
    const s = (d.samples || []).filter(function (x) { return x.cpu >= 0 && d.windows.some(function (w) { return x.t >= w.t0 && x.t <= w.t1; }); });
    if (!s.length) return null;
    const hotPct = 100 * s.filter(function (x) { return x.cpu >= 90; }).length / s.length;
    return { hotPct: hotPct, sustained: hotPct >= 25 };
  }
  function cpuVerdict(d) {
    const st = d.stats, cpu = cpuLoad(d);
    if (cpu && cpu.sustained) return ' - machine CPU was at or above 90% for ' + PL.pct(cpu.hotPct) + ' of the measured time, so the client may have limited the result (this tool\'s process averaged ' + PL.pct(st.procCpuAvg) + ').';
    if (st.cpuMax > 85) return ' - machine CPU reached 90% or more only in short bursts (' + PL.pct(cpu ? cpu.hotPct : 0) + ' of the measured time) and this tool\'s process averaged ' + PL.pct(st.procCpuAvg) + ', so CPU was not a sustained limit.';
    return ', so the client was not the bottleneck.';
  }

  function findings(run, d) {
    const st = d.stats, list = [];
    const p = run.probe || {};
    if (run.status !== 'completed') list.push(['bad', 'Run ' + run.status + (run.error ? ': ' + run.error : '') + '. Results cover the part that completed.']);
    if (st.filesFailed) list.push(['bad', st.filesFailed + ' transfer(s) failed after retries.']);
    if (d.opsFailed) list.push(['bad', PL.int(d.opsFailed) + ' request(s) failed and were not retried: the blob or file was missing, access was denied, or the service refused it.']);
    if (st.throttled) list.push(['warn', st.throttled + ' request(s) were throttled or timed out by the service (HTTP 503/500). See section ' + (d.secErrors || '') + '.']);
    if (st.retries && !st.throttled) list.push(['warn', st.retries + ' request(s) were retried after transient network errors.']);
    if (!st.filesFailed && !st.requestErrors && run.status === 'completed') list.push(['ok', 'All ' + PL.int(st.requests) + ' measured requests succeeded' + (st.retries ? ' (with retries)' : ' with no retries') + '.']);
    if (st.integrityVerified && !st.integrityMismatch) list.push(['ok', st.integrityVerified + ' file(s) passed integrity checks (Azure verified Content-MD5 on upload and/or SHA-256 matched on download).']);
    if (st.integrityMismatch) list.push(['bad', st.integrityMismatch + ' integrity mismatch(es) - investigate before using these results.']);
    const ranged = d.files.filter(function (f) { return /parallel ranges/.test(f.integrity || ''); }).length;
    if (ranged) list.push(['info', ranged + ' file(s) were downloaded as parallel ranges, which this tool does not hash end to end (the bytes are still protected in transit by TLS). To verify SHA-256 on download, run with "Ranged download above (MiB)" set to 0.']);
    if (p.addressClass) list.push(['info', 'Network path: endpoint resolved to a ' + p.addressClass + ' address (' + (p.addresses || []).join(', ') + '), proxy ' + (p.proxy || 'n/a') + (p.tlsProtocol ? ', ' + tlsLabel(p.tlsProtocol) : '') + '.']);
    if (p.tcpMs && p.tcpMs.length) list.push(['info', 'Round trip to the endpoint: TCP connect ' + PL.ms(PL.dist(p.tcpMs).min) + ' (best of ' + p.tcpMs.length + '), HTTP request p50 ' + PL.ms(PL.dist(p.httpMs || []) ? PL.dist(p.httpMs).p50 : NaN) + '.']);
    const ci = clockInfo(p);
    if (ci && Math.abs(ci.offset) - ci.unc > 1000) list.push(['warn', 'The client clock is ' + PL.num(Math.abs(ci.offset) / 1000, 2) + ' s ' + (ci.offset > 0 ? 'behind' : 'ahead of') + ' UTC (\u00b1' + PL.num(ci.unc / 1000, 2) + ' s, ' + ci.via + '). Correlate with Azure Monitor using the UTC windows in this report, keeping this offset in mind.']);
    const cpu = cpuLoad(d);
    if (run.mode === 'files' && run.testCase !== 'SINGLE' && st.windowMs > 0 && st.windowMs < 5000) list.push(['info', 'The measurement window was only ' + PL.dur(st.windowMs) + '. Runs this short are sensitive to caching and start-up effects; for a stable baseline use a larger dataset or more iterations (aim for 30 s or more).']);
    if (cpu && cpu.sustained) list.push(['warn', 'Machine CPU was at or above 90% for ' + PL.pct(cpu.hotPct) + ' of the measured time (peak ' + PL.pct(st.cpuMax) + '; this tool\'s process averaged ' + PL.pct(st.procCpuAvg) + '). The client may have limited throughput - close other workloads and repeat.']);
    else if (st.cpuMax > 85) list.push(['info', 'Machine CPU peaked at ' + PL.pct(st.cpuMax) + ' in short bursts (at or above 90% for ' + PL.pct(cpu ? cpu.hotPct : 0) + ' of the measured time; this tool\'s process averaged ' + PL.pct(st.procCpuAvg) + '), so CPU was not a sustained limit.']);
    (run.warnings || []).slice(0, 5).forEach(function (w) { list.push(['warn', w]); });
    return h('ul', { class: 'rpt-findings' }, list.map(function (x) { return h('li', { class: x[0] }, x[1]); }));
  }

  function testRecord(run, d) {
    const st = d.stats;
    const plan = run.plan || {};
    const vus = plan.virtualUsers || [];
    const first = d.windows[0], last = d.windows[d.windows.length - 1];
    const concurrency = vus.length ? vus.map(function (v) { return v.name + ': ' + v.concurrency + ' parallel'; }).join('; ') : (plan.concurrency ? plan.concurrency + ' workers' : '-');
    const rows = [
      ['Test case', tcInfo(run).title],
      ['Test start (UTC)', first ? PL.utc(first.startUtc, true) : PL.utc(run.startUtc, true)],
      ['Test end (UTC)', last ? PL.utc(last.endUtc, true) : PL.utc(run.endUtc, true)],
      ['Local start', PL.local(first ? first.startUtc : run.startUtc)],
      ['Measured duration', PL.dur(st.windowMs) + (d.windows.length > 1 ? ' (sum of ' + d.windows.length + ' windows)' : '')],
      ['File count', run.mode === 'files' ? PL.int(st.files) + ' transfers (' + PL.int(st.filesOk) + ' succeeded)' : PL.int(st.requests) + ' small-object operations'],
      ['Total size', PL.bytes(st.bytes) + ' (' + PL.int(st.bytes) + ' bytes)'],
      ['Concurrent users', vus.length ? vus.length + ' virtual user(s) - ' + concurrency : concurrency],
      ['Duration to acknowledgement / completed download', run.mode === 'files' ? d.dirs.map(function (ds) { return dirLabel(ds.direction) + ': p50 ' + PL.ms(ds.fileMs && ds.fileMs.p50) + ', p95 ' + PL.ms(ds.fileMs && ds.fileMs.p95) + ', max ' + PL.ms(ds.fileMs && ds.fileMs.max); }).join(' | ') : '-'],
      ['Asynchronous write completion', (plan.readOnly ? 'Not applicable: this read-only test writes nothing.' : d.isFs ? 'Not applicable: writes are synchronous with write-through.' : 'Not applicable: the tool writes synchronously; acknowledgement is the Azure Storage HTTP 201 returned after the data is committed.') + ' Use the application recorder to measure an application\'s own buffer or job.'],
      ['Errors / retries', PL.int(st.requestErrors) + ' failed request(s), ' + PL.int(st.retries) + ' retried, ' + PL.int(st.throttled) + ' throttled'],
      ['Repeats', d.windows.length + ' iteration(s)' + (plan.pauseSec ? ', ' + plan.pauseSec + ' s pause' : '') + (plan.alignToMinute ? ', each aligned to a UTC minute' : '')],
      ['Operator / location', [run.operator, run.clientLocation].filter(Boolean).join(' \u00b7 ') || '-'],
      ['Notes', run.notes || '-']
    ];
    return h('div', { class: 'rpt-grid2' }, card(null, kv(rows)), card('Test definition', planView(run, d)));
  }

  function planView(run, d) {
    const p = run.plan || {};
    const ro = !!p.readOnly;
    const rows = [
      ro ? ['Changes made', 'none - read-only test: data was only read, nothing was written, changed or deleted in Azure or on-premises'] : null,
      ['Mode', run.mode === 'files' ? 'File transfers' : run.mode === 'iops' ? 'Small-object IOPS (' + p.durationSec + ' s, ' + (ro ? 'reads of ' + PL.bytes(p.objectBytes) + ' from the chosen files' : p.readPct + '% reads') + ', ' + p.concurrency + ' workers)' : 'Small-object latency (' + p.opsCount + (ro ? ' property reads then ' + p.opsCount + ' small reads of ' + PL.bytes(p.objectBytes) : ' writes then reads') + ')'],
      ['Iterations', p.iterations + (p.alignToMinute ? ' (minute-aligned)' : '')],
      ['Warm-up', p.warmup ? 'yes - connections opened before the window' : 'no'],
      d.isFs || ro ? null : ['Upload method', 'Put Blob up to ' + p.singleShotMiB + ' MiB; larger files as ' + p.blockMiB + ' MiB blocks, ' + p.blockParallel + ' in parallel'],
      d.isFs ? null : ['Download method', p.rangeThresholdMiB > 0 ? 'Ranged Get Blob above ' + p.rangeThresholdMiB + ' MiB (' + p.rangeMiB + ' MiB x ' + p.rangeParallel + ')' : 'One Get Blob stream per file'],
      ['Download sink', p.downloadSink === 'disk' ? 'written to disk' : 'memory (hashed and discarded) - isolates network/storage from local disk'],
      ro ? null : ['Source reads', p.preloadSources ? 'preloaded into memory' : 'streamed from local disk during the transfer'],
      ['Retries', p.retries + ' (exponential back-off), timeout ' + p.timeoutSec + ' s per request'],
      ['Integrity', p.verifyIntegrity ? (ro ? 'SHA-256 of every download, compared with the blob\'s sha256 metadata when present' : 'SHA-256 of every file; Content-MD5 per request when available') : 'off'],
      ro ? null : ['Clean-up', p.cleanup ? 'test data deleted after the run' : 'test data kept (' + (d.isFs ? run.target.fsPath : 'prefix ' + p.blobPrefix + '/' + run.runId + '/') + ')']
    ].filter(Boolean);
    const vus = (p.virtualUsers || []);
    return h('div', null, kv(rows), vus.length ? table([
      { label: 'Virtual user', value: function (v) { return v.name; } },
      { label: 'Parallel', value: function (v) { return v.concurrency; }, num: true },
      ro ? null : { label: 'Uploads', value: function (v) { return v.uploads; }, num: true },
      { label: ro ? 'Reads' : 'Downloads', value: function (v) { return v.downloads; }, num: true },
      ro ? null : { label: 'Round trips', value: function (v) { return v.roundtrips; }, num: true },
      { label: 'Data', value: function (v) { return PL.bytes(v.bytes); }, num: true }
    ].filter(Boolean), vus, { compact: true, sortable: false }) : null);
  }

  function bucketTable(buckets) {
    if (!buckets.length) return note('No completed transfers.');
    return table([
      { label: 'Direction', value: function (b) { return b.direction; } },
      { label: 'File size', value: function (b) { return b.bucket; } },
      { label: 'Files', value: function (b) { return b.files; }, num: true },
      { label: 'Data', value: function (b) { return PL.bytes(b.bytes); }, sort: function (b) { return b.bytes; }, num: true },
      { label: 'Mean MiB/s', value: function (b) { return PL.num(b.meanMiBps, 2); }, sort: function (b) { return b.meanMiBps; }, num: true },
      { label: 'p50', value: function (b) { return PL.ms(b.fileMs && b.fileMs.p50); }, num: true },
      { label: 'p95', value: function (b) { return PL.ms(b.fileMs && b.fileMs.p95); }, num: true }
    ], buckets, { compact: true });
  }

  function opTable(ops, isFs) {
    if (!ops.length) return note('No measured requests.');
    return table([
      { label: 'Operation', value: function (o) { return opLabel(o.op); } },
      { label: 'Requests', value: function (o) { return o.count; }, num: true },
      { label: 'Failed', value: function (o) { return o.failed; }, num: true },
      { label: 'Ops/s', value: function (o) { return PL.num(o.perSec, 1); }, sort: function (o) { return o.perSec; }, num: true, title: 'Requests divided by the time this operation was running (first start to last end in each iteration)' },
      { label: 'Min', value: function (o) { return PL.ms(o.ms && o.ms.min); }, num: true },
      { label: 'p50', value: function (o) { return PL.ms(o.ms && o.ms.p50); }, num: true },
      { label: 'p90', value: function (o) { return PL.ms(o.ms && o.ms.p90); }, num: true },
      { label: 'p95', value: function (o) { return PL.ms(o.ms && o.ms.p95); }, num: true },
      { label: 'p99', value: function (o) { return PL.ms(o.ms && o.ms.p99); }, num: true },
      { label: 'Max', value: function (o) { return PL.ms(o.ms && o.ms.max); }, num: true },
      { label: isFs ? 'First chunk p50' : 'TTFB p50', value: function (o) { return o.ttfbMs ? PL.ms(o.ttfbMs.p50) : ''; }, num: true },
      { label: 'Data', value: function (o) { return o.bytes ? PL.bytes(o.bytes) : ''; }, num: true }
    ], ops, { compact: true });
  }

  function integrityBadge(f) {
    const full = f.integrity || '';
    const word = full.split(' (')[0];
    if (!word) return '';
    return h('span', { class: 'rpt-badge ' + (word === 'verified' ? 'ok' : /mismatch/i.test(word) ? 'bad' : ''), title: full }, word);
  }

  function filesTable(files, d) {
    return table([
      { label: '#', value: function (f) { return f.index; }, num: true },
      { label: 'It.', value: function (f) { return f.iter; }, num: true },
      { label: 'User', value: function (f) { return f.vuName || f.vu; }, cls: 'nw' },
      { label: 'Direction', value: function (f) { return f.direction; }, cls: 'nw' },
      { label: 'File', value: function (f) { return f.name; }, cls: 'nw' },
      { label: 'Size', value: function (f) { return PL.bytes(f.bytes); }, sort: function (f) { return f.bytes; }, num: true, cls: 'nw' },
      { label: 'Start (UTC)', value: function (f) { return (f.startUtc || '').substring(11, 23); }, sort: function (f) { return f.t0; } },
      { label: 'Duration', value: function (f) { return PL.ms(f.ms); }, sort: function (f) { return f.ms; }, num: true, cls: 'nw' },
      { label: 'MiB/s', value: function (f) { return f.ok ? PL.num(f.mibps, 2) : ''; }, sort: function (f) { return f.mibps; }, num: true },
      { label: 'Req.', value: function (f) { return f.requests + (f.retries ? ' (' + f.retries + ' retry)' : ''); }, num: true, cls: 'nw' },
      { label: 'Result', render: function (f) { return f.ok ? badge('ok', 'ok') : h('span', { title: f.error || '' }, badge('failed', 'bad')); }, value: function (f) { return f.ok ? 1 : 0; } },
      { label: 'Integrity', render: integrityBadge, value: function (f) { return f.integrity || ''; }, title: 'Hover a badge for the checks performed; the CSV has the full text' },
      { label: 'x-ms-request-id', value: function (f) { return f.rid || ''; }, cls: 'mono small nw' }
    ], files, { limit: 100, rowClass: function (f) { return f.ok ? null : 'row-bad'; } });
  }

  // ---------------------------------------------------------------- Azure Monitor evidence
  function accountSummary(a) {
    if (!a || !a.sku) return '';
    const p = a.properties || {};
    const premium = a.kind === 'BlockBlobStorage' && /^Premium/.test(a.sku.name || '');
    return [a.kind + ' / ' + a.sku.name + (premium ? ' (Premium block blob)' : ' - not a Premium block blob account'),
      a.location, 'public network ' + (p.publicNetworkAccess || 'Enabled'), 'default action ' + ((p.networkAcls || {}).defaultAction || 'Allow'),
      (p.privateEndpointConnections || []).length + ' private endpoint(s)', 'minimum TLS ' + (p.minimumTlsVersion || '-')].join(' \u00b7 ');
  }
  function minuteSeries(series, metric, agg) {
    let list = series.filter(function (x) { return x.metric === metric && !x.split; });
    if (!list.length) list = series.filter(function (x) { return x.metric === metric && x.split === 'apiname'; });
    if (!list.length) list = series.filter(function (x) { return x.metric === metric; });
    const m = {};
    list.forEach(function (x) { x.points.forEach(function (p) { const v = p[agg]; if (v === null || v === undefined) return; m[p.t] = (m[p.t] || 0) + v; }); });
    return m;
  }

  // Account readiness and scalability headroom (readiness.js), with the Azure-side evidence.
  function readiness(sec, bundle, ctx) {
    if (!R.readinessCard) return;
    const c = R.readinessCard(bundle, ctx);
    if (c) sec.appendChild(c);
  }

  function azureSection(num, bundle, d, ctx) {
    const run = bundle.run;
    const sec = section(num, 'Azure Storage evidence (Azure Monitor)', 'What Azure Monitor recorded for the storage account in the same minutes (1-minute grain): an independent, Azure-side confirmation of the numbers measured on this computer.', 'monitor');
    const doc = bundle.azureMetrics;
    if (d.isFs) { sec.appendChild(note('Not applicable for an on-premises file-system target.')); return sec; }
    const series = PL.metricSeries(doc);
    if (!series.length) {
      sec.appendChild(note(doc ? 'The Azure Monitor data attached to this run contains no time series yet (metrics can take a few minutes to appear). Fetch again.' : 'Azure-side metrics have not been attached to this run yet.', 'warn'));
      if (ctx.azureActions) sec.appendChild(ctx.azureActions('metrics'));
      sec.appendChild(collectCommands(run, ctx, 'metrics', bundle));
      readiness(sec, bundle, ctx);
      return sec;
    }
    const ing = minuteSeries(series, 'Ingress', 'total'), egr = minuteSeries(series, 'Egress', 'total'), trx = minuteSeries(series, 'Transactions', 'total');
    const minutes = Array.from(new Set(Object.keys(ing).concat(Object.keys(egr), Object.keys(trx)))).map(Number).sort(function (a, b) { return a - b; });
    const apiSeries = series.filter(function (x) { return x.metric === 'Transactions' && x.dims.apiname; });
    const byApi = {};
    apiSeries.forEach(function (x) { x.points.forEach(function (p) { if (!p.total) return; byApi[x.dims.apiname] = byApi[x.dims.apiname] || {}; byApi[x.dims.apiname][p.t] = (byApi[x.dims.apiname][p.t] || 0) + p.total; }); });
    const apis = Object.keys(byApi);
    const allReqs = run.kind === 'recorder' || run.kind === 'capture' ? [] : toolEvents(run, d);
    const reqs = allReqs.filter(function (r) { return !r.net; }), netFailed = allReqs.filter(function (r) { return r.net; });
    const lag = estimateLag(reqs, byApi, minutes);
    const lagMs = lag && lag.lo > 0 ? lag.mid * 1000 : 0;
    const bands = d.windows.map(function (w) { return { x0: d.abs(w.t0) + lagMs, x1: d.abs(w.t1) + lagMs, label: lagMs ? 'Test +' + lag.mid + ' s' : 'Test ' + w.iter }; });
    const src = doc.source === 'import' ? 'imported from ' + (doc.queries || []).map(function (q) { return q.name; }).join(', ') : 'fetched from Azure Monitor REST at ' + PL.utc(doc.fetchedUtc);
    sec.appendChild(h('p', { class: 'rpt-small' }, 'Resource: ', h('span', { class: 'mono' }, doc.resourceId || (run.target.accountName + '/blobServices/default')), ' \u00b7 ', src));
    const acctText = accountSummary(doc.account);
    if (acctText) sec.appendChild(note(h('span', null, h('b', null, 'Storage account: '), acctText + ' (read from Azure Resource Manager with the metrics).'), /Premium/.test(acctText) ? 'info' : 'warn'));
    const g = h('div', { class: 'rpt-grid2' });
    g.appendChild(card('Ingress and egress (MiB/s, per-minute average)', chart(PLC.line, {
      series: [
        { name: 'Ingress (writes)', color: '#0f6cbd', points: minutes.map(function (t) { return [t + 30000, (ing[t] || 0) / 60 / PL.MiB]; }), area: true, dots: true },
        { name: 'Egress (reads)', color: '#12805a', points: minutes.map(function (t) { return [t + 30000, (egr[t] || 0) / 60 / PL.MiB]; }), area: true, dots: true }
      ], x: { type: 'time' }, bands: bands, height: 230, y: { format: fmtAuto }
    })));
    g.appendChild(card('Transactions per minute by API operation', chart(PLC.bars, {
      categories: minutes.map(function (t) { return PL.hhmm(t); }), stacked: true, height: 230,
      series: apis.map(function (a, i) { return { name: a, color: OPCOLOR[a] || PLC.palette[i % PLC.palette.length], values: minutes.map(function (t) { return byApi[a][t] || 0; }) }; }),
      y: { integer: true, format: function (v) { return PL.int(v); } }, empty: 'No per-API transaction data'
    })));
    sec.appendChild(g);

    const latSeries = series.filter(function (x) { return (x.metric === 'SuccessServerLatency' || x.metric === 'SuccessE2ELatency'); });
    const mainApis = ['PutBlob', 'PutBlock', 'GetBlob'].filter(function (a) { return latSeries.some(function (x) { return x.dims.apiname === a && x.points.some(function (p) { return p.average !== null && p.average !== undefined; }); }); });
    const g2 = h('div', { class: 'rpt-grid2' });
    (mainApis.length ? mainApis : ['']).slice(0, 2).forEach(function (api) {
      const pick = function (metric, agg) {
        const sr = latSeries.find(function (x) { return x.metric === metric && (api ? x.dims.apiname === api : !x.split); });
        return sr ? sr.points.filter(function (p) { return p[agg] !== null && p[agg] !== undefined; }).map(function (p) { return [p.t + 30000, p[agg]]; }) : [];
      };
      g2.appendChild(card('Latency per minute' + (api ? ' - ' + api : ' (all APIs)'), chart(PLC.line, {
        series: [
          { name: 'Success E2E latency (avg)', color: '#d9701f', points: pick('SuccessE2ELatency', 'average'), dots: true },
          { name: 'Success Server latency (avg)', color: '#5b4bb7', points: pick('SuccessServerLatency', 'average'), dots: true },
          { name: 'E2E max', color: '#d9701f', dash: true, width: 1.2, points: pick('SuccessE2ELatency', 'maximum') },
          { name: 'Server max', color: '#5b4bb7', dash: true, width: 1.2, points: pick('SuccessServerLatency', 'maximum') }
        ], x: { type: 'time' }, bands: bands, height: 230, y: { format: msAxis }
      })));
    });
    sec.appendChild(g2);

    const respSeries = series.filter(function (x) { return x.metric === 'Transactions' && x.dims.responsetype; });
    const byResp = {};
    respSeries.forEach(function (x) { x.points.forEach(function (p) { if (p.total) byResp[x.dims.responsetype] = (byResp[x.dims.responsetype] || 0) + p.total; }); });
    const respItems = Object.keys(byResp).map(function (k) { return { label: k, value: byResp[k], color: k === 'Success' ? '#12805a' : (/Throttl|Busy|Timeout/.test(k) ? '#c8384a' : '#d9701f') }; });
    const g3 = h('div', { class: 'rpt-grid2 wide-right' });
    g3.appendChild(card('Transactions by response type (whole query range)', respItems.length ? chart(PLC.donut, { items: respItems, center: { value: PL.int(PL.sum(respItems, function (x) { return x.value; })), label: 'transactions' } }) : note('No ResponseType split in the data.')));
    g3.appendChild(card('Per-minute values', azureMinuteTable(series, minutes, d, lagMs)));
    sec.appendChild(g3);
    sec.appendChild(reconcile(run, d, minutes, ing, egr, trx, byApi, reqs, lag, netFailed));
    readiness(sec, bundle, ctx);
    sec.appendChild(note('Interpretation: Success Server Latency is the time Azure Storage spent processing; Success E2E Latency adds the time to read the request from and send the response to the client, so a gap between them points to the network or client. Per-minute MiB/s is total bytes in the minute / 60 s, so tests shorter than a minute appear lower here than the client-side aggregate.'));
    if (ctx.azureActions) sec.appendChild(ctx.azureActions('metrics'));
    return sec;
  }

  function azureMinuteTable(series, minutes, d, lagMs) {
    const get = function (metric, agg, api) {
      const sr = series.find(function (x) { return x.metric === metric && (api ? x.dims.apiname === api : !x.split); });
      const m = {};
      if (sr) sr.points.forEach(function (p) { m[p.t] = p[agg]; });
      return m;
    };
    const ing = minuteSeries(series, 'Ingress', 'total'), egr = minuteSeries(series, 'Egress', 'total'), trx = minuteSeries(series, 'Transactions', 'total');
    const se = get('SuccessE2ELatency', 'average'), ss = get('SuccessServerLatency', 'average'), av = get('Availability', 'minimum');
    const inWin = function (t) { return d.windows.some(function (w) { return t + 60000 > d.abs(w.t0) + (lagMs || 0) && t <= d.abs(w.t1) + (lagMs || 0); }); };
    return table([
      { label: 'Minute (UTC)', render: function (t) { return h('span', null, PL.hhmm(t), inWin(t) ? badge('test', 'info') : null); }, value: function (t) { return t; } },
      { label: 'Ingress MiB/s', value: function (t) { return PL.num((ing[t] || 0) / 60 / PL.MiB, 2); }, num: true },
      { label: 'Egress MiB/s', value: function (t) { return PL.num((egr[t] || 0) / 60 / PL.MiB, 2); }, num: true },
      { label: 'Transactions', value: function (t) { return PL.int(trx[t] || 0); }, num: true },
      { label: 'E2E avg', value: function (t) { return se[t] !== undefined && se[t] !== null ? PL.num(se[t], 1) + ' ms' : ''; }, num: true },
      { label: 'Server avg', value: function (t) { return ss[t] !== undefined && ss[t] !== null ? PL.num(ss[t], 1) + ' ms' : ''; }, num: true },
      { label: 'Availability min', value: function (t) { return av[t] !== undefined && av[t] !== null ? PL.num(av[t], 2) + '%' : ''; }, num: true }
    ], minutes.filter(function (t) { return (ing[t] || egr[t] || trx[t]); }), { compact: true, sortable: false });
  }

  // Requests issued by this run, as {t: absolute ms, api: Azure ApiName, n, up, down}. Uses the per-request ledger;
  // when the ledger was capped, falls back to the per-minute counters (minute resolution).
  const API_NAME = { GetBlobRange: 'GetBlob' };
  function toolEvents(run, d) {
    const out = [];
    if (!run.opsTruncated && d.ops.length) {
      d.ops.forEach(function (o) {
        if (!o.crid) return;
        // Put* requests carry the payload in the request body (ingress); every other operation returns it (egress).
        const down = !/^Put/.test(o.op);
        // net: the attempt died on the network (no HTTP status), so Azure may never have completed it.
        out.push({ t: d.abs(o.t0), api: API_NAME[o.op] || o.op, n: 1, up: down ? 0 : (o.bytes || 0), down: down ? (o.bytes || 0) : 0, net: !(o.status > 0) });
      });
      return out;
    }
    (run.minutes || []).forEach(function (m) {
      const t = Date.parse(m.minute) + 30000;
      let first = true;
      Object.keys(m.byOp || {}).forEach(function (op) {
        out.push({ t: t, api: API_NAME[op] || op, n: m.byOp[op], up: first ? m.bytesUp || 0 : 0, down: first ? m.bytesDown || 0 : 0 });
        first = false;
      });
    });
    return out;
  }

  // Azure Monitor stamps storage minute metrics some time after the requests (observed: about 1 minute). Find the shift
  // (0-180 s) that best places this run's requests into Azure's per-operation minute counts: first minimise requests
  // Azure does not show, then the total difference. Returns the contiguous range of equally good shifts.
  function estimateLag(reqs, byApi, minutes) {
    if (!reqs.length || !minutes.length) return null;
    const used = reqs.filter(function (r) { return byApi[r.api]; });
    if (!used.length) return null;
    const m0 = minutes[0], m1 = minutes[minutes.length - 1] + 60000;
    const apis = Array.from(new Set(used.map(function (r) { return r.api; })));
    let best = null;
    for (let L = 0; L <= 180; L++) {
      const cnt = {};
      let outside = 0;
      used.forEach(function (r) {
        const t = Math.floor((r.t + L * 1000) / 60000) * 60000;
        if (t < m0 || t >= m1) { outside += r.n; return; }
        const k = r.api + '|' + t;
        cnt[k] = (cnt[k] || 0) + r.n;
      });
      let missing = outside, diff = outside;
      apis.forEach(function (a) {
        minutes.forEach(function (t) {
          const az = byApi[a][t] || 0, tl = cnt[a + '|' + t] || 0;
          missing += Math.max(0, tl - az);
          diff += Math.abs(tl - az);
        });
      });
      const score = missing * 1e6 + diff;
      if (!best || score < best.score) best = { score: score, missing: missing, lo: L, hi: L };
      else if (score === best.score && best.hi === L - 1) best.hi = L;
    }
    best.mid = Math.round((best.lo + best.hi) / 2);
    return best;
  }

  function reconcile(run, d, minutes, ing, egr, trx, byApi, reqs, lag, netFailed) {
    if (run.kind === 'capture') return note('These are the minutes Azure Monitor recorded for the whole storage account (every caller, not only the requests that match the capture filter). The application\'s own requests are counted request by request from the logs in the sections above. Azure stamps storage minutes after aggregating them, so traffic can appear about a minute later here than it happened.', 'info');
    if (run.kind === 'recorder') return note('An application session has no request ledger of its own (the application issues the requests), so there is nothing to reconcile one-to-one; the minutes above are the Azure view of the session. Azure stamps storage minutes after aggregating them, so application traffic can appear about a minute after it happened (synthetic runs measure this delay exactly). Use the request-level logs for exact request times and to attribute requests by caller IP and user agent.', 'info');
    if (!reqs.length || !minutes.length) return h('div');
    const L = lag && lag.lo > 0 ? lag.mid * 1000 : 0;
    const m0 = minutes[0], m1 = minutes[minutes.length - 1] + 60000;
    const tool = {}, toolApi = {};
    let outside = 0;
    reqs.forEach(function (r) {
      const t = Math.floor((r.t + L) / 60000) * 60000;
      if (t < m0 || t >= m1) { outside += r.n; return; }
      const m = tool[t] = tool[t] || { requests: 0, up: 0, down: 0 };
      m.requests += r.n; m.up += r.up; m.down += r.down;
      toolApi[r.api] = (toolApi[r.api] || 0) + r.n;
    });
    const azApi = {};
    Object.keys(byApi).forEach(function (a) { minutes.forEach(function (t) { azApi[a] = (azApi[a] || 0) + (byApi[a][t] || 0); }); });
    const rows = minutes.filter(function (t) { return tool[t] || trx[t]; });
    let tReq = 0, aReq = 0, tUp = 0, aIn = 0;
    rows.forEach(function (t) { const m = tool[t] || {}; tReq += m.requests || 0; aReq += trx[t] || 0; tUp += m.up || 0; aIn += ing[t] || 0; });
    const diffCell = function (dlt) { return h('span', { class: dlt === 0 ? 'ok-t' : (dlt > 0 ? 'warn-t' : 'bad-t') }, (dlt > 0 ? '+' : '') + PL.int(dlt)); };
    const apiRows = Object.keys(Object.assign({}, toolApi, azApi)).sort(function (a, b) { return (toolApi[b] || 0) - (toolApi[a] || 0) || (azApi[b] || 0) - (azApi[a] || 0); });
    const short = apiRows.filter(function (a) { return (toolApi[a] || 0) > (azApi[a] || 0); });
    const perApi = card('Per operation, over the whole query range', table([
      { label: 'Operation (ApiName)', value: function (a) { return a; } },
      { label: 'Issued by this run', value: function (a) { return PL.int(toolApi[a] || 0); }, sort: function (a) { return toolApi[a] || 0; }, num: true },
      { label: 'Azure Monitor transactions', value: function (a) { return PL.int(azApi[a] || 0); }, sort: function (a) { return azApi[a] || 0; }, num: true },
      { label: 'Difference', render: function (a) { return diffCell((azApi[a] || 0) - (toolApi[a] || 0)); }, value: function (a) { return (azApi[a] || 0) - (toolApi[a] || 0); }, num: true },
      { label: 'Result', render: function (a) { return !toolApi[a] ? badge('other callers', 'info') : (azApi[a] || 0) === toolApi[a] ? badge('exact match', 'ok') : (azApi[a] || 0) > toolApi[a] ? badge('all found + others', 'ok') : badge('missing in Azure', 'bad'); }, value: function (a) { return 0; } }
    ], apiRows, { compact: true }));
    const perMinute = card('Per minute' + (L ? ' (this run\'s requests shifted by ' + lag.mid + ' s to Azure\'s reporting minute)' : ''), table([
      { label: 'Azure minute (UTC)', value: function (t) { return PL.hhmm(t); } },
      { label: 'Run requests', value: function (t) { return PL.int((tool[t] || {}).requests || 0); }, num: true },
      { label: 'Azure transactions', value: function (t) { return PL.int(trx[t] || 0); }, num: true },
      { label: 'Difference', render: function (t) { return diffCell((trx[t] || 0) - ((tool[t] || {}).requests || 0)); }, value: function (t) { return (trx[t] || 0) - ((tool[t] || {}).requests || 0); }, num: true },
      { label: 'Run payload up', value: function (t) { return PL.bytes((tool[t] || {}).up || 0); }, num: true },
      { label: 'Azure ingress', value: function (t) { return PL.bytes(ing[t] || 0); }, num: true },
      { label: 'Run payload down', value: function (t) { return PL.bytes((tool[t] || {}).down || 0); }, num: true },
      { label: 'Azure egress', value: function (t) { return PL.bytes(egr[t] || 0); }, num: true }
    ], rows, { compact: true, sortable: false }));
    const box = h('div', null, h('h3', { class: 'rpt-subh' }, 'Reconciliation: requests issued by this run vs. what Azure Monitor recorded'), perApi, perMinute);
    const parts = [];
    if (short.length) parts.push(['warn', 'Azure Monitor shows fewer transactions than this run issued for ' + short.join(', ') + '. Metrics may still be arriving (fetch again in a few minutes) or the query range does not cover the whole run.']);
    else parts.push(['ok', 'Every request issued by this run is accounted for in Azure Monitor: for each operation the run used, Azure\'s transaction count is at least the run\'s count' +
      (aReq > tReq ? '. Azure also recorded ' + PL.int(aReq - tReq) + ' other transaction(s) in these minutes - other callers of the account (for example an application) or this tool outside the run (target tests, the configuration check).' : ', with no other traffic.')]);
    if (outside) parts.push(['warn', PL.int(outside) + ' request(s) of this run fall outside the fetched minutes; fetch a wider range to include them.']);
    if (netFailed && netFailed.length) {
      const nb = PL.sum(netFailed, function (r) { return r.up + r.down; });
      parts.push(['info', PL.int(netFailed.length) + ' request attempt(s) of this run failed on the network before Azure returned a status (see section ' + (d.secErrors || '') + '). They are left out of the counts and payload above' + (nb ? ', with the ' + PL.bytes(nb) + ' they were transferring,' : '') + ' because Azure may not have completed them; each was retried as a new request.']);
    }
    if (lag && lag.lo > 0) parts.push(['info', 'Reporting delay: Azure Monitor placed this run\'s requests in minute buckets ' + (lag.hi > lag.lo ? lag.lo + '-' + lag.hi + ' s' : 'about ' + lag.lo + ' s') + ' after they were sent (best alignment of the run ledger with Azure\'s per-operation counts). The Azure portal shows the same minutes, so traffic appears there later than it happened. Request-level logs carry the actual request times.']);
    const perTx = aReq ? (aIn - tUp) / aReq : 0;
    if (tReq && aIn >= tUp && perTx <= 2048) parts.push(['info', 'Azure ingress exceeds the run\'s upload payload by ' + PL.bytes(aIn - tUp) + ' (' + PL.int(perTx) + ' bytes per transaction in these minutes), consistent with request headers being counted by the Ingress metric.']);
    else if (tReq && aIn >= tUp && aReq > tReq) parts.push(['info', 'Azure ingress in these minutes exceeds this run\'s upload payload by ' + PL.bytes(aIn - tUp) + ': other callers uploaded data in the same minutes (Azure recorded ' + PL.int(aReq - tReq) + ' transactions that are not this run\'s), so ingress is not compared byte for byte here.']);
    else if (tReq && aIn >= tUp) parts.push(['warn', 'Azure ingress exceeds the run\'s upload payload by ' + PL.bytes(aIn - tUp) + ' (' + PL.int(perTx) + ' bytes per transaction), more than request headers explain. Check for other uploads to the account in these minutes.']);
    else if (tReq && tUp) parts.push(['warn', 'Azure ingress is ' + PL.bytes(tUp - aIn) + ' lower than the run\'s upload payload in these minutes. Fetch the metrics again in a few minutes, or widen the range if requests fall outside it.']);
    return h('div', null, box, h('ul', { class: 'rpt-findings' }, parts.map(function (x) { return h('li', { class: x[0] }, x[1]); })));
  }

  // Storage account resource ID and Log Analytics workspace ID, from (in order) the run record, the app settings,
  // or the configuration check saved with the run.
  function azureRef(run, ctx, bundle) {
    const s = ctx.settings || {}, az = run.azure || {}, res = (bundle && bundle.azureResource) || {};
    const acct = run.target && run.target.accountName;
    let rid = az.resourceId || '';
    if (!rid && s.subscriptionId && s.resourceGroup && acct) rid = '/subscriptions/' + String(s.subscriptionId).trim() + '/resourceGroups/' + String(s.resourceGroup).trim() + '/providers/Microsoft.Storage/storageAccounts/' + acct;
    if (!rid && res.resourceId) rid = res.resourceId;
    let ws = az.workspaceId || s.workspaceCustomerId || '';
    if (!ws) (res.workspaces || []).some(function (w) { const id = w.workspace && w.workspace.properties && w.workspace.properties.customerId; if (id) ws = id; return !!id; });
    return { resourceId: rid, workspaceId: ws };
  }

  function collectCommands(run, ctx, kind, bundle) {
    const s = ctx.settings || {};
    const ref = azureRef(run, ctx, bundle);
    const w = run.windows && run.windows.length ? run.windows : [{ startUtc: run.startUtc, endUtc: run.endUtc }];
    const a = new Date(Date.parse(w[0].startUtc) - 120000), b = new Date(Date.parse(w[w.length - 1].endUtc) + 180000);
    a.setUTCSeconds(0, 0); b.setUTCSeconds(0, 0);
    const p = {
      tenantId: s.tenantId, subscriptionId: s.subscriptionId, resourceGroup: s.resourceGroup, account: (run.target && run.target.accountName) || s.account,
      blobId: ref.resourceId ? ref.resourceId + '/blobServices/default' : '',
      workspaceCustomerId: ref.workspaceId, runId: run.kind === 'recorder' || run.kind === 'capture' ? '' : run.runId,
      from: a.toISOString().replace('.000', ''), to: b.toISOString().replace('.000', '')
    };
    const cmds = kind === 'logs' ? PLCMD.logsExport(p) : PLCMD.metricsExport(p);
    const pre = kind === 'logs' ? 'Infrastructure team: run one variant after the logs have arrived (usually 5-10 minutes after the test), then import the JSON file into this run.' + (ref.workspaceId ? '' : ' Replace <workspace-guid> with the workspace ID (set-up guide, step 3).') :
      'Infrastructure team: run one variant, then import the JSON files into this run. ' + (p.blobId ? 'Each block is self-contained.' : 'The blocks use $blobId / $BLOB_ID from the set-up guide (step 1).') + ' The window already covers the test with a 2-minute margin before and 3 minutes after.';
    const blocks = h('div', { class: 'rpt-cmds' }, h('p', { class: 'rpt-small' }, pre));
    PLCMD.shells.concat(kind === 'logs' ? [{ id: 'kql', label: 'KQL (Logs blade)' }] : []).forEach(function (sh) {
      if (!cmds[sh.id]) return;
      blocks.appendChild(h('div', { class: 'rpt-cmd' }, code(cmds[sh.id], sh.label)));
    });
    if (kind === 'logs' && run.target && run.target.kind === 'azure') {
      const classic = PLCMD.classicLogs(p);
      blocks.appendChild(h('p', { class: 'rpt-small' }, 'Without Log Analytics: Storage Analytics (classic) logging can be turned on and read with the account key. It logs only requests made while it is on; entries can take up to an hour to appear in the $logs container.'));
      PLCMD.shells.forEach(function (sh) { if (classic[sh.id]) blocks.appendChild(h('div', { class: 'rpt-cmd' }, code(classic[sh.id], sh.label + ' - Storage Analytics logs'))); });
    }
    return blocks;
  }
  R.collectCommands = collectCommands;
  R.rateSeries = rateSeries;
  R.table = table;
  R.kpi = kpi;
  R.kv = kv;
  R.note = note;
  R.balance = balance;
  R.fmtAuto = fmtAuto;
  R.tlsLabel = tlsLabel;
  R.clockText = clockText;
  // Used by the AI analysis pack (aipack.js), which describes the same run in text.
  R.tcInfo = tcInfo; R.opLabel = opLabel; R.dirLabel = dirLabel; R.clockInfo = clockInfo; R.cpuLoad = cpuLoad;
  R.timeSplit = timeSplit; R.logSource = logSource; R.accountSummary = accountSummary; R.minuteSeries = minuteSeries;
  R.toolEvents = toolEvents; R.estimateLag = estimateLag; R.RATING = RATING; R.RULES = RULES; R.GLOSSARY = GLOSSARY;

  // ---------------------------------------------------------------- Log Analytics correlation
  // An application session has no ledger to join (the application issues the requests), so summarise what Azure logged in the session window:
  // per operation, per caller (IP + user agent) and the rows themselves. The tool's own watcher requests carry a plab-
  // client request ID and are labelled as such.
  function recorderLogs(sec, rows, runId) {
    const num = function (v) { const n = Number(v); return isNaN(n) ? 0 : n; };
    const crid = function (r) { return String(r.ClientRequestId || ''); };
    const isTool = function (r) { return crid(r).indexOf('plab-') === 0; };
    const ownCrid = function (r) { return crid(r).indexOf('plab-watch-' + runId) === 0 || crid(r).indexOf('plab-probe-') === 0; };
    const callerOf = function (r) {
      if (crid(r).indexOf('plab-watch-') === 0) return 'this tool (container watcher)';
      if (crid(r).indexOf('plab-probe-') === 0) return 'this tool (network probe)';
      if (isTool(r)) return 'this tool, another run (' + crid(r).substring(5).replace(/-\d+$/, '') + ')';
      return (String(r.CallerIpAddress || '').split(':')[0] || '?') + ' \u00b7 ' + (r.UserAgentHeader || 'no user agent');
    };
    const byOp = PL.groupBy(rows, function (r) { return r.OperationName || '?'; });
    const ops = Object.keys(byOp).map(function (op) {
      const l = byOp[op];
      return { op: op, n: l.length, failed: l.filter(function (r) { return num(r.StatusCode) >= 400; }).length, dur: PL.dist(l.map(function (r) { return num(r.DurationMs); })), srv: PL.dist(l.map(function (r) { return num(r.ServerLatencyMs); })), up: PL.sum(l, function (r) { return num(r.RequestBodySize); }), down: PL.sum(l, function (r) { return num(r.ResponseBodySize); }) };
    }).sort(function (a, b) { return b.n - a.n; });
    const byCaller = PL.groupBy(rows, callerOf);
    const callers = Object.keys(byCaller).map(function (k) { return { k: k, n: byCaller[k].length, ops: Array.from(new Set(byCaller[k].map(function (r) { return r.OperationName; }))).join(', ') }; }).sort(function (a, b) { return b.n - a.n; });
    const tool = rows.filter(isTool).length;
    const own = rows.filter(ownCrid).length;
    sec.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('Requests logged in the session', PL.int(rows.length), PL.int(rows.length - tool) + ' from the application or other callers \u00b7 ' + PL.int(own) + ' from this tool\'s watcher and probe' + (tool > own ? ' \u00b7 ' + PL.int(tool - own) + ' from other runs of this tool' : ''), 'accent'),
      kpi('Callers', PL.int(callers.length), 'distinct caller IP and user agent'),
      kpi('Failed requests', PL.int(rows.filter(function (r) { return num(r.StatusCode) >= 400; }).length), 'HTTP status 400 or above, as logged', rows.some(function (r) { return num(r.StatusCode) >= 400; }) ? 'warn' : 'ok'),
      kpi('TLS / auth', Array.from(new Set(rows.map(function (r) { return r.TlsVersion; }).filter(Boolean))).join(', ') + ' \u00b7 ' + Array.from(new Set(rows.map(function (r) { return r.AuthenticationType; }).filter(Boolean))).join(', '), 'as logged by the service')), 4));
    sec.appendChild(card('Requests by operation', table([
      { label: 'Operation', value: function (x) { return x.op; } },
      { label: 'Requests', value: function (x) { return x.n; }, num: true },
      { label: 'Failed', value: function (x) { return x.failed; }, num: true },
      { label: 'Duration p50', value: function (x) { return PL.ms(x.dur.p50); }, num: true },
      { label: 'Duration p95', value: function (x) { return PL.ms(x.dur.p95); }, num: true },
      { label: 'Server p50', value: function (x) { return PL.ms(x.srv.p50); }, num: true },
      { label: 'Server p95', value: function (x) { return PL.ms(x.srv.p95); }, num: true },
      { label: 'Request bytes', value: function (x) { return PL.bytes(x.up); }, num: true },
      { label: 'Response bytes', value: function (x) { return PL.bytes(x.down); }, num: true }
    ], ops, { compact: true })));
    sec.appendChild(card('Requests by caller', table([
      { label: 'Caller (IP \u00b7 user agent)', value: function (x) { return x.k; }, cls: 'wrap' },
      { label: 'Requests', value: function (x) { return x.n; }, num: true },
      { label: 'Operations', value: function (x) { return x.ops; }, cls: 'wrap' }
    ], callers, { compact: true })));
    sec.appendChild(card('Logged requests', table([
      { label: 'TimeGenerated (UTC)', value: function (r) { return String(r.TimeGenerated || '').replace('T', ' ').substring(0, 23); } },
      { label: 'Operation', value: function (r) { return r.OperationName; } },
      { label: 'Status', value: function (r) { return r.StatusCode; }, num: true },
      { label: 'Duration ms', value: function (r) { return PL.int(num(r.DurationMs)); }, sort: function (r) { return num(r.DurationMs); }, num: true },
      { label: 'Server ms', value: function (r) { return PL.int(num(r.ServerLatencyMs)); }, sort: function (r) { return num(r.ServerLatencyMs); }, num: true },
      { label: 'Request bytes', value: function (r) { return PL.int(num(r.RequestBodySize)); }, num: true },
      { label: 'Response bytes', value: function (r) { return PL.int(num(r.ResponseBodySize)); }, num: true },
      { label: 'Caller', value: callerOf, cls: 'small wrap' },
      { label: 'Blob', value: function (r) { return String(r.ObjectKey || '').split('/').slice(3).join('/'); }, cls: 'mono small wrap' }
    ], rows, { limit: 60 })));
    sec.appendChild(note('These are all requests Azure Storage logged for this account during the session window, whoever sent them (the query is not limited to this tool). Application requests can be told apart by caller IP and user agent; this tool\'s own container-watcher calls carry a plab- client request ID. TimeGenerated behaves as the completion time of each request and DurationMs is the time storage spent on it, including network transfer.'));
  }

  // Request-level logs: Log Analytics (StorageBlobLogs) when attached and not empty, otherwise the Storage Analytics
  // (classic) logs read from $logs with the account key. Both use the StorageBlobLogs column names.
  function logSource(bundle) {
    const la = bundle.azureLogs, cl = bundle.classicLogs;
    if (la && PL.logRows(la).length) return { doc: la, name: 'StorageBlobLogs', what: 'Log Analytics', classic: false };
    if (cl && PL.logRows(cl).length) return { doc: cl, name: 'Storage Analytics logs', what: 'Storage Analytics', classic: true };
    if (la) return { doc: la, name: 'StorageBlobLogs', what: 'Log Analytics', classic: false };
    if (cl) return { doc: cl, name: 'Storage Analytics logs', what: 'Storage Analytics', classic: true };
    return { doc: null, name: 'StorageBlobLogs', what: 'Log Analytics', classic: false };
  }
  const CLASSIC_NOTE = 'Source: Storage Analytics (classic) logs read from the $logs container with the account key. They record when each request started; TimeGenerated is that start plus the end-to-end latency (the completion time, as in StorageBlobLogs), DurationMs is the end-to-end latency and ServerLatencyMs the server latency. Classic logs do not record the TLS version.';

  // The requests that were slowest for their kind (the same operation and size class), against the typical request of that
  // kind: where their extra time went. Azure Storage logs its own processing (ServerLatencyMs) and the time at its front end
  // (DurationMs); the rest of the time this computer measured was outside the storage service (network, proxy, TLS, client).
  function slowRequests(measured, d) {
    const groups = {};
    measured.forEach(function (m) {
      const bytes = Number(m.r.ResponseBodySize) || Number(m.r.RequestBodySize) || m.o.bytes || 0;
      const srv = Number(m.r.ServerLatencyMs), e2e = Number(m.r.DurationMs);
      if (!(m.o.ms > 0) || isNaN(srv) || isNaN(e2e)) return;
      const key = m.o.op + '|' + PL.bucketOf(bytes).id;
      (groups[key] = groups[key] || []).push({ m: m, bytes: bytes, client: m.o.ms, srv: Math.min(srv, e2e), e2e: e2e });
    });
    const pool = [];
    Object.keys(groups).forEach(function (k) {
      const g = groups[k];
      if (g.length < 3) return;
      const typ = { client: PL.dist(g.map(function (x) { return x.client; })).p50, srv: PL.dist(g.map(function (x) { return x.srv; })).p50, e2e: PL.dist(g.map(function (x) { return x.e2e; })).p50 };
      g.forEach(function (x) { x.typ = typ; x.factor = typ.client > 0 ? x.client / typ.client : 1; pool.push(x); });
    });
    if (pool.length < 10) return null;
    pool.sort(function (p, q) { return q.factor - p.factor || q.client - p.client; });
    const k = Math.max(1, Math.round(pool.length * 0.05)), slow = pool.slice(0, k);
    const wrap = h('div', { class: 'rpt-card' }, h('h3', null, 'The slowest requests for their kind: where the extra time went'));
    if (slow[0].factor < 1.5) {
      wrap.appendChild(note('No outliers: even the slowest request took ' + PL.num(slow[0].factor, 1) + 'x the typical time of its kind (the same operation and file size class), so every request behaved alike.', 'ok'));
      return wrap;
    }
    const avg = function (f) { return PL.sum(slow, f) / slow.length; };
    const parts = function (x, t) { return { srv: t.srv, xfer: Math.max(0, t.e2e - t.srv), out: Math.max(0, x - t.e2e) }; };
    const S = parts(avg(function (x) { return x.client; }), { srv: avg(function (x) { return x.srv; }), e2e: avg(function (x) { return x.e2e; }) });
    const T = parts(avg(function (x) { return x.typ.client; }), { srv: avg(function (x) { return x.typ.srv; }), e2e: avg(function (x) { return x.typ.e2e; }) });
    const extra = { srv: Math.max(0, S.srv - T.srv), xfer: Math.max(0, S.xfer - T.xfer), out: Math.max(0, S.out - T.out) };
    const total = extra.srv + extra.xfer + extra.out;
    const lead = extra.srv >= extra.xfer && extra.srv >= extra.out ? 'srv' : extra.xfer >= extra.out ? 'xfer' : 'out';
    const share = function (v) { return total > 0 ? PL.pct(100 * v / total, 0) : '-'; };
    const n = slow.length === 1 ? 'The slowest request' : 'The ' + slow.length + ' slowest requests (5%)';
    const said = n + ' took ' + PL.num(avg(function (x) { return x.factor; }), 1) + 'x the typical time of their kind on average (' + PL.ms(avg(function (x) { return x.client; })) + ' against ' + PL.ms(avg(function (x) { return x.typ.client; })) + '). ';
    const why = lead === 'srv'
      ? share(extra.srv) + ' of the extra time was inside Azure Storage: it processed them in ' + PL.ms(S.srv) + ' against ' + PL.ms(T.srv) + ' for typical ones. Slow processing on a few requests points to the storage service or a hot partition; check the server latency in Azure Monitor at those times.'
      : lead === 'xfer'
        ? share(extra.xfer) + ' of the extra time was spent moving their data between Azure Storage and this computer (Azure Storage processed them in ' + PL.ms(S.srv) + ', typical ' + PL.ms(T.srv) + '): the network path or its bandwidth slowed them, not the storage service.'
        : share(extra.out) + ' of the extra time was outside Azure Storage\'s own record: before the request reached it or after the response left it (Azure Storage processed them in ' + PL.ms(S.srv) + ', typical ' + PL.ms(T.srv) + '). The network latency, a proxy or TLS inspection, or this computer delayed them.';
    let when = '';
    if (slow.length >= 2) {
      const ts = slow.map(function (x) { return d.abs(x.m.o.t0); }).sort(function (p, q) { return p - q; });
      const span = ts[ts.length - 1] - ts[0];
      if (span < 1000) when = ' They started at the same moment (' + PL.hhmmss(ts[0]) + ' UTC), in one batch of parallel transfers.';
      else if (slow.length >= 3 && d.stats.windowMs > 0 && span < 0.2 * d.stats.windowMs) when = ' They came within ' + PL.dur(span) + ' of each other (' + PL.hhmmss(ts[0]) + ' to ' + PL.hhmmss(ts[ts.length - 1]) + ' UTC): a short episode, such as a burst of other traffic on the link, rather than a lasting limit.';
    }
    wrap.appendChild(note(said + why + when, lead === 'srv' ? 'warn' : 'info'));
    wrap.appendChild(h('div', { class: 'rpt-grid2' },
      h('div', null, chart(PLC.bars, {
        categories: ['Typical for their kind', n.replace(' (5%)', '')], stacked: true, height: 210, y: { format: msAxis },
        series: [
          { name: 'Azure Storage processing', color: '#5b4bb7', values: [T.srv, S.srv] },
          { name: 'Moving the data at the storage front end', color: '#d9701f', values: [T.xfer, S.xfer] },
          { name: 'Outside Azure Storage (network, client)', color: '#8593aa', values: [T.out, S.out] }
        ]
      })),
      table([
        { label: 'Time (UTC)', value: function (x) { return PL.hhmmss(d.abs(x.m.o.t0)); } },
        { label: 'Request', value: function (x) { return opLabel(x.m.o.op) + ' \u00b7 ' + PL.bytes(x.bytes); } },
        { label: 'Took', value: function (x) { return PL.ms(x.client); }, num: true },
        { label: 'Typical', value: function (x) { return PL.num(x.factor, 1) + 'x'; }, num: true, title: 'This request\'s time against the typical (median) time of the same operation and size class' },
        { label: 'Azure Storage', value: function (x) { return PL.ms(x.srv); }, num: true },
        { label: 'Outside', value: function (x) { return PL.ms(Math.max(0, x.client - x.srv)); }, num: true, title: 'The time this computer measured minus Azure Storage\'s processing' }
      ], pool.slice(0, Math.min(8, Math.max(k, 5))), { compact: true, sortable: false })));
    return wrap;
  }

  function logsSection(num, bundle, d, ctx) {
    const run = bundle.run;
    const rec = run.kind === 'recorder';
    const capt = run.kind === 'capture';
    const src = logSource(bundle);
    const sec = capt ? section(num, 'Requests as Azure Storage logged them (' + src.name + ')', 'The individual requests behind the figures above, one row per request, with the service\'s own timings.', 'log-analytics')
      : section(num, 'Request-level ' + (rec ? 'evidence' : 'correlation') + ' (' + src.name + ')', rec ? 'Every request Azure Storage logged for the account during the session: what the application (and anything else) actually sent, with the service\'s own timings.' : 'Each request the tool sent carries a unique x-ms-client-request-id; Azure Storage logs it with its own timings, so client and server views can be joined one-to-one.', src.classic ? 'container' : 'log-analytics');
    if (d.isFs) { sec.appendChild(note('Not applicable for an on-premises file-system target.')); return sec; }
    const rows = PL.logRows(src.doc);
    if (!rows.length) {
      sec.appendChild(note(capt ? (src.doc ? 'No request rows matched the capture in the logs read so far.' : 'The request rows have not been read yet: they are fetched together with the analysis, once Azure has published the logs.') : src.doc ? 'The attached ' + src.what + ' result has no rows yet (logs can take ' + (src.classic ? 'up to an hour' : '5-10 minutes') + ' to arrive). Fetch again later.' : 'Request logs have not been attached to this run yet. They need either a diagnostic setting that sends the blob logs to Log Analytics (set-up guide), or Storage Analytics logging, which the tool reads with the account key once your Azure team has turned it on.', 'warn'));
      if (ctx.azureActions) sec.appendChild(ctx.azureActions('logs'));
      if (!capt) sec.appendChild(collectCommands(run, ctx, 'logs', bundle));
      return sec;
    }
    if (src.classic) sec.appendChild(note(CLASSIC_NOTE, 'info'));
    if (run.kind === 'capture' && R.captureLogs) { R.captureLogs(sec, rows, src.doc); if (ctx.azureActions) sec.appendChild(ctx.azureActions('logs')); return sec; }
    if (rec) { recorderLogs(sec, rows, run.runId); if (ctx.azureActions) sec.appendChild(ctx.azureActions('logs')); return sec; }
    const byCrid = {};
    rows.forEach(function (r) { if (r.ClientRequestId) byCrid[r.ClientRequestId] = r; });
    const matched = [];
    d.ops.forEach(function (o) { const r = o.crid && byCrid[o.crid]; if (r) matched.push({ o: o, r: r }); });
    const measured = matched.filter(function (m) { return m.o.phase === 'measure' && m.o.status >= 200 && m.o.status < 300; });
    const issued = d.ops.filter(function (o) { return o.crid; }).length;
    const limit = (src.doc && src.doc.rowLimit) || 30000;
    const capped = rows.length >= limit && matched.length < issued;
    // Attempts that died on the network (no HTTP status, e.g. connection reset) may never reach the storage logs.
    const netFailed = d.ops.filter(function (o) { return o.crid && !byCrid[o.crid] && !(o.status > 0); }).length;
    const allLogged = matched.length + netFailed === issued;
    // Clock offset from the logs. Measured on live runs: TimeGenerated is when storage completed the request (for a
    // 100 MiB download it sits at the end, DurationMs after the start), so TimeGenerated - DurationMs is when storage
    // started it, which must lie between this client's send time and the arrival of the response headers.
    // Intersecting those intervals over many requests pins the offset. Allowances: TimeGenerated is read at 1 ms
    // resolution, DurationMs is whole milliseconds, and 0.5 ms either side for client timestamp resolution.
    let lo = -Infinity, hi = Infinity, nClk = 0;
    matched.forEach(function (m) {
      const tg = Date.parse(m.r.TimeGenerated), dur = Number(m.r.DurationMs);
      if (isNaN(tg) || isNaN(dur) || !(m.o.t1 > 0)) return;
      const start = tg - dur;
      const send = d.abs(m.o.t0), recv = d.abs(m.o.tHdr >= 0 ? m.o.tHdr : m.o.t1);
      lo = Math.max(lo, start - 1 - recv - 0.5); hi = Math.min(hi, start + 2 - send + 0.5); nClk++;
    });
    let logClock = null;
    if (nClk && lo <= hi) logClock = { offset: (lo + hi) / 2, unc: (hi - lo) / 2, n: nClk };
    else if (nClk) logClock = { offset: (lo + hi) / 2, unc: (lo - hi) / 2, n: nClk, loose: true };
    const probeClock = clockInfo(run.probe);
    sec.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('Requests matched', PL.int(matched.length) + ' / ' + PL.int(issued), capped ? 'all ' + PL.int(rows.length) + ' rows returned matched; the query row limit was reached (see note)' : (netFailed && allLogged ? 'every request that got an HTTP status is logged; ' + PL.int(netFailed) + ' attempt(s) that failed with a network error are not' : 'tool ledger rows found in the ' + src.name), (capped ? matched.length === rows.length : allLogged) ? 'ok' : 'warn'),
      kpi('Log rows', PL.int(rows.length), capped ? 'row limit of the query' : 'returned by the query'),
      kpi('Caller IP seen by Azure', Array.from(new Set(rows.map(function (r) { return String(r.CallerIpAddress || '').split(':')[0]; }).filter(Boolean))).slice(0, 3).join(', ') || '-', 'public/NAT or private address of this client'),
      kpi('TLS / auth', Array.from(new Set(rows.map(function (r) { return r.TlsVersion; }).filter(Boolean))).join(', ') + ' \u00b7 ' + Array.from(new Set(rows.map(function (r) { return r.AuthenticationType; }).filter(Boolean))).join(', '), 'as logged by the service'),
      logClock ? kpi('Client clock vs Azure (logs)', signedMs(logClock.offset) + ' \u00b1 ' + PL.num(logClock.unc, logClock.unc < 10 ? 1 : 0) + ' ms', 'from ' + PL.int(logClock.n) + ' request timestamps' + (logClock.loose ? ' (the request intervals disagree by ' + PL.num(2 * logClock.unc, 1) + ' ms, so this is a best estimate)' : '') + (probeClock ? '; ' + probeClock.via + ' at start: ' + signedMs(probeClock.offset) + ' \u00b1 ' + PL.num(probeClock.unc, 0) + ' ms' : '') + '. Positive = Azure ahead') : null), 5));
    if (capped) sec.appendChild(note('The log query returns at most ' + PL.int(limit) + ' rows and this run issued ' + PL.int(issued) + ' requests, so ' + PL.int(issued - matched.length) + ' requests were not retrieved - they are not missing in Azure. ' + (/inWindow/.test((src.doc && src.doc.query) || '') ? 'Rows inside the measurement window were retrieved first.' : 'Rows were retrieved oldest first, so preparation requests take part of the limit; fetch the logs again to retrieve the measurement window first.') + ' The Azure Monitor reconciliation' + (d.secAzure ? ' in section ' + d.secAzure : '') + ' counts every request.', 'info'));
    const byOp = PL.groupBy(measured, function (m) { return m.o.op; });
    const opRows = Object.keys(byOp).map(function (op) {
      const list = byOp[op];
      const client = PL.dist(list.map(function (m) { return m.o.ms; }));
      const e2e = PL.dist(list.map(function (m) { return Number(m.r.DurationMs); }));
      const srv = PL.dist(list.map(function (m) { return Number(m.r.ServerLatencyMs); }));
      return { op: op, n: list.length, client: client, e2e: e2e, srv: srv };
    });
    sec.appendChild(card('Where the time goes (successful measured requests, mean)', chart(PLC.bars, {
      categories: opRows.map(function (x) { return opLabel(x.op); }), stacked: true, height: 240,
      series: [
        { name: 'Azure Storage processing (ServerLatencyMs)', color: '#5b4bb7', values: opRows.map(function (x) { return x.srv.mean; }) },
        { name: 'Transfer at the storage front end (DurationMs - ServerLatencyMs)', color: '#d9701f', values: opRows.map(function (x) { return Math.max(0, x.e2e.mean - x.srv.mean); }) },
        { name: 'Network / client remainder (client time - DurationMs)', color: '#8593aa', values: opRows.map(function (x) { return Math.max(0, x.client.mean - x.e2e.mean); }) }
      ], y: { format: msAxis }
    })));
    sec.appendChild(card('Client-measured vs. service-logged time per operation', table([
      { label: 'Operation', value: function (x) { return opLabel(x.op); } },
      { label: 'Matched', value: function (x) { return x.n; }, num: true },
      { label: 'Client p50', value: function (x) { return PL.ms(x.client.p50); }, num: true },
      { label: 'Client p95', value: function (x) { return PL.ms(x.client.p95); }, num: true },
      { label: 'Storage E2E p50', value: function (x) { return PL.ms(x.e2e.p50); }, num: true },
      { label: 'Storage E2E p95', value: function (x) { return PL.ms(x.e2e.p95); }, num: true },
      { label: 'Server p50', value: function (x) { return PL.ms(x.srv.p50); }, num: true },
      { label: 'Server p95', value: function (x) { return PL.ms(x.srv.p95); }, num: true },
      { label: 'Server share', value: function (x) { return PL.pct(x.client.mean ? 100 * x.srv.mean / x.client.mean : NaN); }, num: true }
    ], opRows, { compact: true })));
    const slowCard = slowRequests(measured, d);
    if (slowCard) sec.appendChild(slowCard);
    sec.appendChild(card('Matched requests', table([
      { label: 'TimeGenerated (UTC)', value: function (m) { return String(m.r.TimeGenerated || '').replace('T', ' ').substring(0, 23); } },
      { label: 'Operation', value: function (m) { return m.r.OperationName; } },
      { label: 'Status', value: function (m) { return m.r.StatusCode; }, num: true },
      { label: 'Client ms', value: function (m) { return PL.num(m.o.ms, 1); }, sort: function (m) { return m.o.ms; }, num: true },
      { label: 'Duration ms', value: function (m) { return PL.num(Number(m.r.DurationMs), 0); }, sort: function (m) { return Number(m.r.DurationMs); }, num: true },
      { label: 'Server ms', value: function (m) { return PL.num(Number(m.r.ServerLatencyMs), 0); }, sort: function (m) { return Number(m.r.ServerLatencyMs); }, num: true },
      { label: 'Request bytes', value: function (m) { return PL.int(Number(m.r.RequestBodySize)); }, num: true },
      { label: 'Response bytes', value: function (m) { return PL.int(Number(m.r.ResponseBodySize)); }, num: true },
      { label: 'Client request id', value: function (m) { return m.o.crid; }, cls: 'mono small' }
    ], matched, { limit: 60 })));
    sec.appendChild(note('DurationMs includes the time Azure Storage spends reading the request body from, and writing the response to, the network; ServerLatencyMs excludes it. The client time additionally includes network latency in both directions and any client queuing. TimeGenerated behaves as the completion time of each request (measured: TimeGenerated minus DurationMs falls between this client\'s send time and the response headers), and DurationMs of a small download can exceed the client time, because storage can record the request as complete after the client already has the last byte.'));
    if (ctx.azureActions) sec.appendChild(ctx.azureActions('logs'));
    return sec;
  }

  // ---------------------------------------------------------------- environment & evidence
  function dnsChainView(chain) {
    const recs = (chain || []).filter(function (r) { return /^(CNAME|A|AAAA)$/i.test(r.type || ''); });
    if (!recs.length) return '';
    return h('div', null, h('div', null, recs[0].name), recs.map(function (r) { return h('div', { class: 'rpt-dns' }, '\u2192 ' + r.type + ' ' + r.data); }));
  }

  // w32tm /query /status, captured as 'Key: value | Key: value'. Unknown (e.g. localised) output is shown as captured.
  function timeSyncView(ts) {
    if (!ts) return '';
    const kvp = {};
    String(ts).split('|').forEach(function (part) { const i = part.indexOf(':'); if (i > 0) kvp[part.substring(0, i).trim()] = part.substring(i + 1).trim(); });
    const src = kvp['Source'], last = kvp['Last Successful Sync Time'], leap = kvp['Leap Indicator'] || '';
    if (!src && !last) return String(ts);
    const bits = [];
    if (src) bits.push('source ' + src);
    if (last) bits.push('last sync ' + last);
    if (kvp['Poll Interval']) bits.push('poll ' + kvp['Poll Interval']);
    const unsync = /not synchroni[sz]ed/i.test(leap) || /^3\b/.test(leap);
    return h('span', { title: String(ts) }, bits.join(' \u00b7 '), unsync ? badge('w32time: not synchronized', 'warn') : (leap ? badge('synchronized', 'ok') : null));
  }

  // The path from this computer to the storage as measured by the probe at the start of the run, plus the Azure-side evidence attached.
  function pathDiagram(run, d, bundle) {
    const p = run.probe || {}, e = run.environment || {}, t = run.target || {}, vm = e.azureVm || {};
    const res = bundle && bundle.azureResource && bundle.azureResource.account;
    const tcp = PL.dist(p.tcpMs || []), http = PL.dist(p.httpMs || []);
    const host = function (a) { return String(a || '').replace(/^(\d+\.\d+\.\d+\.\d+|\[[^\]]+\]):\d+$/, '$1'); };
    const items = [];
    const node = function (icon, kind, title, lines, tone) {
      items.push(h('div', { class: 'rpt-path-node' + (tone ? ' ' + tone : '') }, h('span', { class: 'rpt-path-ico' }, ico(icon, 30)), h('div', { class: 'rpt-path-k' }, kind), h('b', null, title || '-'),
        lines.filter(Boolean).map(function (l) { return h('div', { class: 'rpt-path-l' }, l); })));
    };
    const link = function (text) { items.push(h('div', { class: 'rpt-path-link' }, h('span', null, text || ''))); };
    node(vm.isAzureVm ? 'virtual-machine' : 'computer', vm.isAzureVm ? 'Azure VM' : 'This computer', e.computerName, [vm.isAzureVm ? [vm.vmSize, vm.location].filter(Boolean).join(' \u00b7 ') : String(e.os || '').replace(/^Microsoft /, ''), host(p.localAddress)]);
    if (d.isFs) {
      link(/^\\\\/.test(t.fsPath || '') ? 'SMB' : 'local volume');
      node('file-share', 'On-premises storage', t.label || 'File share', [t.fsPath, p.fsKind]);
      return h('div', { class: 'rpt-path' }, items);
    }
    const viaProxy = p.proxy && !/^(none|bypassed)/i.test(p.proxy);
    const inspected = p.certIssuer && !/Microsoft|DigiCert/i.test(p.certIssuer);
    const priv = p.addressClass === 'private';
    link(p.dnsMs >= 0 ? 'lookup ' + PL.ms(p.dnsMs) : '');
    node('dns', 'Name resolution', (p.addresses || [])[0], [p.addressClass ? p.addressClass + ' address' : '', (p.addresses || []).length > 1 ? '+' + (p.addresses.length - 1) + ' more' : '']);
    link('');
    node('proxy', 'Proxy', viaProxy ? p.proxy : 'None (direct)', [inspected ? 'TLS inspected by ' + p.certIssuer.replace(/^CN=/, '') : 'no TLS inspection'], inspected ? 'warn' : '');
    link(tcp ? 'TCP ' + PL.ms(tcp.min) : '');
    node(priv ? 'private-endpoint' : 'internet', 'Network path', priv ? 'Private endpoint' : 'Public endpoint', [host(p.remoteAddress), priv ? 'private network (ExpressRoute or VPN)' : 'internet or WAN']);
    link([tlsLabel(p.tlsProtocol), http ? 'HTTP ' + PL.ms(http.p50) : ''].filter(Boolean).join(' \u00b7 '));
    node('storage-account', 'Azure Storage', t.accountName, ['container ' + (t.container || '-'), res ? [res.kind, (res.sku || {}).name, res.location].filter(Boolean).join(' \u00b7 ') : '']);
    const ev = function (has, icon, text) { return h('span', { class: 'rpt-evchip' + (has ? ' ok' : '') }, ico(icon, 14), text, h('i', null, has ? 'attached' : 'not attached')); };
    const b = bundle || {};
    return h('div', null, h('div', { class: 'rpt-path' }, items),
      h('div', { class: 'rpt-path-ev' }, h('span', { class: 'rpt-small' }, 'Azure-side evidence in this report:'),
        ev(!!b.azureMetrics, 'metrics', 'Azure Monitor metrics'), ev(!!b.azureLogs, 'log-analytics', 'StorageBlobLogs (Log Analytics)'), ev(!!b.classicLogs, 'container', 'Storage Analytics logs')));
  }

  function environmentSection(num, run, d, bundle) {
    const sec = section(num, 'Network path and client environment', 'Where the test ran from and the network path it used, captured at the start of the run. Compare results only between runs with a similar path.', 'round-trip');
    sec.appendChild(card('Test path', pathDiagram(run, d, bundle)));
    const p = run.probe || {};
    const e = run.environment || {};
    const tcp = PL.dist(p.tcpMs || []), http = PL.dist(p.httpMs || []);
    const az = !d.isFs;
    const net = [
      ['Endpoint', p.target || '-'],
      ['DNS', (p.addresses || []).join(', ') + (p.addressClass ? ' (' + p.addressClass + ')' : '') + (p.dnsMs >= 0 ? ' in ' + PL.ms(p.dnsMs) : '')],
      ['DNS chain', dnsChainView(e.dnsChain)],
      ['Proxy', p.proxy],
      ['TCP connect', tcp ? 'min ' + PL.ms(tcp.min) + ', median ' + PL.ms(tcp.p50) + ', max ' + PL.ms(tcp.max) + ' (' + tcp.n + ' samples)' : (az ? '-' : '')],
      ['TLS handshake', p.tlsMs >= 0 ? PL.ms(p.tlsMs) + ' \u00b7 ' + tlsLabel(p.tlsProtocol) + ' \u00b7 ' + (p.tlsCipher || '') : (az ? '-' : '')],
      ['Server certificate', p.certIssuer ? p.certIssuer.replace(/^CN=/, '') + ' (expires ' + PL.utc(p.certExpiresUtc).substring(0, 10) + ')' : (az ? '-' : '')],
      ['HTTP round trip', http ? (p.httpOp || '') + ': min ' + PL.ms(http.min) + ', median ' + PL.ms(http.p50) + ', p95 ' + PL.ms(http.p95) + ' (status ' + p.httpStatus + ')' : (az ? '-' : '')],
      ['Client clock vs UTC (Azure)', clockText(p) || (az ? '-' : '')],
      ['Local / remote address', [p.localAddress, p.remoteAddress].filter(Boolean).join(' \u2192 ')],
      ['Network adapter', p.nicName ? p.nicName + (p.nicDescription && p.nicDescription !== p.nicName ? ' - ' + p.nicDescription : '') + (p.nicSpeedBps ? ' (' + PL.num(p.nicSpeedBps / 1e6, 0) + ' Mbit/s link)' : '') : '-'],
      d.isFs ? ['File system', (p.fsKind || '') + (p.fsFreeBytes >= 0 ? ' \u00b7 ' + PL.bytes(p.fsFreeBytes) + ' free of ' + PL.bytes(p.fsTotalBytes) : '')] : null
    ].filter(Boolean);
    const vm = e.azureVm || {};
    const env = [
      ['Computer', [e.computerName, e.domain].filter(Boolean).join(' \u00b7 ')],
      ['Hardware', [e.manufacturer, e.model].filter(Boolean).join(' ')],
      ['Azure VM', vm.isAzureVm ? vm.vmSize + ' in ' + vm.location + (vm.zone ? ' zone ' + vm.zone : '') : 'no (on-premises or other)'],
      ['OS', e.os],
      ['CPU', (e.cpu || '') + (e.cpuLogical ? ' \u00b7 ' + e.cpuCores + ' cores / ' + e.cpuLogical + ' logical' : '')],
      ['Memory', e.memoryGiB ? e.memoryGiB + ' GiB' : ''],
      ['Power plan', e.powerPlan],
      ['Adapters', (e.networkAdapters || []).map(function (n) { return n.name + ' ' + n.linkSpeed; }).join('; ')],
      ['IPv4', (e.ipv4 || []).map(function (n) { return n.interface + ' ' + n.address + '/' + n.prefix; }).join('; ')],
      ['Time sync', timeSyncView(e.timeSync)],
      ['Proxy settings', e.proxy ? 'WinHTTP: ' + e.proxy.winHttp + (e.proxy.userProxyOn ? ' \u00b7 user proxy ' + e.proxy.userProxy : '') + (e.proxy.autoConfigUrl ? ' \u00b7 PAC ' + e.proxy.autoConfigUrl : '') : ''],
      ['Runtime', [e.powershell ? 'PowerShell ' + e.powershell : '', e.dotnet].filter(Boolean).join(' \u00b7 ')],
      ['Run by', e.userName]
    ];
    sec.appendChild(h('div', { class: 'rpt-grid2' }, card('Network path', kv(net)), card('Client machine', kv(env))));
    if ((p.notes || []).length) sec.appendChild(h('ul', { class: 'rpt-findings' }, p.notes.map(function (n) { return h('li', { class: 'info' }, n); })));
    return sec;
  }

  function evidenceSection(num, bundle, d, ctx) {
    const run = bundle.run;
    const sec = section(num, 'Evidence and method', 'How every number in this report was produced, and how to verify the data has not been altered.');
    const m = run.measurement || {};
    const verify = h('span', { class: 'rpt-verify' }, bundle.verified === true ? badge('verified', 'ok') : bundle.verified === false ? badge('MISMATCH', 'bad') : badge('fingerprint', 'info'));
    sec.appendChild(h('div', { class: 'rpt-grid2' },
      card('Data fingerprint', h('div', null,
        kv([['run.json SHA-256', h('span', { class: 'mono wrap' }, bundle.runSha256 || '-')], ['Status', verify],
          ['Verify', 'On the test machine: Get-FileHash run.json -Algorithm SHA256 (folder ' + (bundle.dir || 'data\\runs\\' + run.runId) + ')'],
          ['Ledger', PL.int(run.opsTotal) + ' requests recorded' + (run.opsTruncated ? ' (' + PL.int(run.opsTruncated) + ' beyond the ledger cap counted in statistics only)' : '')],
          ['Samples', PL.int(d.samples.length) + ' system samples (250 ms)'],
          d.fingerprint ? ['Dataset', d.fingerprint.files + ' distinct source file(s), fingerprint ' + d.fingerprint.id] : null]),
        h('p', { class: 'rpt-small' }, bundle.verified === true ? 'This report recomputed the SHA-256 of the embedded raw data and it matches the fingerprint recorded when the run finished.' : 'The standalone HTML report recomputes this fingerprint from its embedded raw data when opened.'))),
      card('Measurement method', kv([
        ['Clock', m.clock], ['Run anchor', PL.utc(m.anchorUtc, true)], ['Timer frequency', m.stopwatchFrequency ? PL.int(m.stopwatchFrequency) + ' Hz' : ''],
        ['Request IDs', 'x-ms-client-request-id prefix ' + (m.clientRequestIdPrefix || '') + '; Azure returns x-ms-request-id for each request'],
        ['REST API', 'Blob service version ' + (m.apiVersion || '') + ', user agent ' + (m.userAgent || '')],
        ['Throughput', m.throughput], ['Percentiles', m.percentiles], ['Units', m.units],
        (run.plan && run.plan.readOnly) ? ['Data', 'Existing blobs and files, read only: nothing was written, changed or deleted.'] : ['Synthetic data', 'Generated files are cryptographically random (incompressible, non-deduplicable).']
      ]))));
    const log = run.log || [];
    if (log.length) sec.appendChild(card('Run log', table([
      { label: 'UTC', value: function (l) { return (l.utc || '').substring(11, 23); } },
      { label: 'Level', render: function (l) { return badge(l.level, l.level === 'error' ? 'bad' : l.level === 'warn' ? 'warn' : 'info'); }, value: function (l) { return l.level; } },
      { label: 'Event', value: function (l) { return l.msg; }, cls: 'wrap' }
    ], log, { limit: 40, compact: true, sortable: false })));
    if (bundle.notes && (bundle.notes.text || bundle.notes.verdict || (bundle.notes.tags || []).length)) {
      sec.appendChild(card('Analyst notes', h('div', null, bundle.notes.verdict ? h('p', null, badge(bundle.notes.verdict, /pass|meets/i.test(bundle.notes.verdict) ? 'ok' : /fail|not/i.test(bundle.notes.verdict) ? 'bad' : 'info')) : null,
        (bundle.notes.tags || []).length ? h('p', null, bundle.notes.tags.map(function (t) { return badge(t, 'info'); })) : null,
        h('p', { class: 'rpt-pre' }, bundle.notes.text || ''), h('p', { class: 'rpt-small' }, (bundle.notes.author ? bundle.notes.author + ' \u00b7 ' : '') + PL.utc(bundle.notes.updatedUtc)))));
    }
    if (ctx.downloads) sec.appendChild(ctx.downloads);
    return sec;
  }

  // ---------------------------------------------------------------- application recorder session
  R.attempts = function (run) {
    const ev = run.events || [];
    const blobs = (run.blobEvents || []).filter(function (b) { return b.kind !== 'deleted'; });
    const ciRec = clockInfo(run.probe);
    const offset = ciRec ? ciRec.offset : 0;
    const t0 = Date.parse(run.startUtc);
    const groups = PL.groupBy(ev, function (e) { return e.attempt || 1; });
    const keys = Object.keys(groups).map(Number).sort(function (a, b) { return a - b; });
    return keys.map(function (k, idx) {
      const list = groups[k].slice().sort(function (a, b) { return a.t - b.t; });
      const first = function (type) { return list.find(function (e) { return e.type === type; }); };
      const start = first('start');
      const next = keys[idx + 1] !== undefined ? groups[keys[idx + 1]].reduce(function (m, e) { return Math.min(m, e.t); }, Infinity) : Infinity;
      const sT = start ? start.t : list[0].t;
      const winBlobs = blobs.filter(function (b) { return b.t >= sT && b.t < next; });
      const created = winBlobs.map(function (b) { return Date.parse(b.creationTime || b.lastModified); }).filter(function (x) { return !isNaN(x); });
      const lastCreated = created.length ? Math.max.apply(null, created) : NaN;
      const startAbs = t0 + sT;
      const rel = function (e) { return e ? e.t - sT : NaN; };
      const meta = start || list[0];
      return {
        attempt: k, testCase: meta.testCase, label: meta.label, users: meta.users, fileCount: meta.fileCount || winBlobs.length, totalBytes: meta.totalBytes || PL.sum(winBlobs, function (b) { return b.size; }),
        startUtc: new Date(startAbs).toISOString(), ackMs: rel(first('ack')), downloadMs: rel(first('downloaded')), writtenMs: rel(first('written')), endMs: rel(first('end')),
        errors: list.filter(function (e) { return e.type === 'error'; }).length, retries: list.filter(function (e) { return e.type === 'retry'; }).length,
        texts: list.filter(function (e) { return e.text; }).map(function (e) { return e.type + ': ' + e.text; }),
        blobs: winBlobs.length, blobBytes: PL.sum(winBlobs, function (b) { return b.size; }),
        asyncServerMs: isNaN(lastCreated) ? NaN : (lastCreated - offset) - startAbs,
        asyncSeenMs: winBlobs.length ? Math.max.apply(null, winBlobs.map(function (b) { return b.t; })) - sT : NaN,
        sT: sT
      };
    });
  };

  // Assessment of a recorder session in the shape of R.assess, so its report has an executive summary and a conclusion.
  R.recorderAssess = function (bundle) {
    const run = bundle.run, at = R.attempts(run), app = run.application || 'the application', App = app.charAt(0).toUpperCase() + app.slice(1);
    const blobs = run.blobEvents || [];
    const A = { run: run, bundle: bundle, kind: 'recorder', cards: [], points: [], recs: [], targets: [] };
    const dist = function (k) { return PL.dist(at.map(function (a) { return a[k]; }).filter(function (v) { return isFinite(v); })); };
    const ack = dist('ackMs'), dl = dist('downloadMs'), asy = dist('asyncServerMs');
    const errors = PL.sum(at, function (a) { return a.errors; }), retries = PL.sum(at, function (a) { return a.retries; });
    const timed = function (label, x, why) {
      if (!x) return;
      A.cards.push({ label: label, icon: 'stopwatch', value: PL.ms(x.p50) + ' median', sub: 'fastest ' + PL.ms(x.min) + ' \u00b7 slowest ' + PL.ms(x.max) + ' \u00b7 ' + x.n + ' attempt' + (x.n === 1 ? '' : 's'), chip: { text: 'Measured', cls: 'r-info' }, why: why });
    };
    A.cards.push({ label: 'Attempts recorded', icon: 'recorder', value: PL.int(at.length), sub: PL.int((run.events || []).length) + ' tester events \u00b7 ' + PL.int(run.users || 1) + ' user(s)', chip: { text: 'Session', cls: 'r-info' }, why: 'Each attempt starts with a User action started click.' });
    timed('Action to acknowledgement', ack, 'From the User action started click to the click when ' + app + ' showed its acknowledgement.');
    timed('Action to completed download', dl, 'From the User action started click to the click when the download had finished for the user.');
    timed('Action to data committed in Azure', asy, 'From the User action started click to the Creation-Time Azure gave the last new blob of the attempt (Azure clock, corrected by the measured clock offset; 1-second resolution).');
    A.cards.push({ label: 'Errors and retries', icon: 'shield', value: errors || retries ? PL.int(errors) + ' errors, ' + PL.int(retries) + ' retries' : 'None', sub: 'as recorded by the testers', rating: errors ? 'poor' : retries ? 'fair' : 'excellent', why: errors ? 'The testers recorded application errors.' : retries ? 'The testers recorded retries but no errors.' : 'No error or retry was recorded.' });
    if (!at.length) {
      A.verdict = { tone: 'warn', label: 'No timings', title: 'No attempts were recorded', text: 'The session has no User action started events, so no user timing can be computed. Record each attempt with the buttons (or keys) while the testers work.' };
      A.recs.push(['info', 'In the next session, press S when a user starts an action, and A or D when ' + app + ' has finished it.']);
      return A;
    }
    let title;
    if (ack && asy) title = App + ' acknowledged in ' + PL.ms(ack.p50) + ' and the data was in Azure after ' + PL.ms(asy.p50) + ' (median)';
    else if (ack) title = App + ' acknowledged user actions in ' + PL.ms(ack.p50) + ' (median of ' + ack.n + ')';
    else if (dl) title = 'Downloads completed for the user in ' + PL.ms(dl.p50) + ' (median of ' + dl.n + ')';
    else if (asy) title = 'Data was committed in Azure ' + PL.ms(asy.p50) + ' after the user action (median)';
    else title = PL.int(at.length) + ' attempt' + (at.length === 1 ? '' : 's') + ' recorded';
    const sent = ['The testers recorded ' + PL.int(at.length) + ' attempt' + (at.length === 1 ? '' : 's') + ' in ' + app + ' (' + PL.dur(run.durationMs) + ').'];
    if (ack) sent.push('A user waited ' + PL.ms(ack.p50) + ' for the acknowledgement typically, and ' + PL.ms(ack.max) + ' at worst.');
    if (dl) sent.push('Downloads took ' + PL.ms(dl.p50) + ' typically, ' + PL.ms(dl.max) + ' at worst.');
    if (asy) sent.push('The data was committed in Azure ' + PL.ms(asy.p50) + ' after the action typically.');
    sent.push(errors ? PL.int(errors) + ' application error(s) were recorded.' : 'No application errors were recorded.');
    A.verdict = { tone: errors ? 'bad' : retries ? 'warn' : 'ok', label: errors ? 'Errors recorded' : retries ? 'Retries recorded' : 'Completed', title: title, text: sent.join(' ') };
    if (ack && asy && asy.p50 > ack.p50 + 1000) A.points.push(['info', App + ' confirmed the action before the data reached Azure: it writes in the background. The user waited ' + PL.ms(ack.p50) + '; Azure had the data after ' + PL.ms(asy.p50) + '.']);
    if (run.target && run.target.accountName) A.points.push([blobs.length ? 'ok' : 'warn', blobs.length ? PL.int(blobs.length) + ' blob(s) (' + PL.bytes(PL.sum(blobs, function (b) { return b.size; })) + ') appeared in the watched container during the session.' : 'No new blob appeared in the watched container during the session.']);
    if (dl && dl.n > 1) A.points.push(['info', 'The slowest download took ' + PL.ms(dl.max) + ' for the user, ' + PL.num(dl.max / Math.max(1, dl.p50), 1) + ' times the typical one.']);
    if (errors) A.points.push(['bad', PL.int(errors) + ' error(s) were recorded; the notes in the attempts table say what the testers saw.']);
    if (!asy && run.target && run.target.accountName) A.recs.push(['warn', 'No upload reached the watched container: check that the watcher prefix matches the folder ' + app + ' writes to.']);
    if (errors) A.recs.push(['bad', 'Look at the attempts with errors, and capture the same window with an activity capture to see the failed requests in the Azure logs.']);
    A.recs.push(['info', 'Capture the same time window with an activity capture (App-driven tests) to see every request ' + app + ' made on the storage account and how long Azure Storage took for each.']);
    if (!bundle.azureMetrics) A.recs.push(['info', 'Attach the Azure Monitor metrics of the session window (section Azure Storage evidence) so the session is confirmed by Azure.']);
    return A;
  };

  R.renderRecorder = function (root, bundle, ctx) {
    R._charts = [];
    R._secNo = 0;
    const run = bundle.run;
    const d = R.derive(run);
    d.windows = [{ iter: 1, t0: 0, t1: run.durationMs, startUtc: run.startUtc, endUtc: run.endUtc }];
    PL.clear(root);
    const doc = h('div', { class: 'rpt' });
    root.appendChild(doc);
    const tc = tcInfo(run);
    const app = run.application || '';
    doc.appendChild(cover({
      customer: run.customer, eyebrow: (app ? app + ' test session' : 'Application test session') + ' \u00b7 ' + tc.title, title: run.name || (app ? app + ' test' : 'Application test'), subtitle: 'Timings recorded by the tester while performing the test in ' + (app || 'the application') + ', with Azure Blob Storage observed directly by a container watcher.',
      generated: ctx.generatedUtc,
      meta: [['Session ID', run.runId], ['Started', PL.utc(run.startUtc)], ['Local time', PL.local(run.startUtc)], ['Duration', PL.dur(run.durationMs)],
        ['Container', run.target ? run.target.accountName + ' / ' + run.target.container : 'not watched'], ['Concurrent users', run.users || 1]]
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    const RA = R.recorderAssess(bundle);
    doc.appendChild(summaryBlock(RA));
    const at = R.attempts(run);
    const s1 = section('1', 'Key results', 'Per attempt: user action to application acknowledgement, to completed download, and to the blob being committed in Azure Storage.');
    const ack = PL.dist(at.map(function (a) { return a.ackMs; }));
    const dl = PL.dist(at.map(function (a) { return a.downloadMs; }));
    const asy = PL.dist(at.map(function (a) { return a.asyncServerMs; }));
    s1.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('Attempts recorded', PL.int(at.length), (run.events || []).length + ' events'),
      kpi('Action to acknowledgement', ack ? PL.ms(ack.p50) + ' median' : '-', ack ? 'min ' + PL.ms(ack.min) + ' \u00b7 max ' + PL.ms(ack.max) : 'no acknowledgement events', 'accent'),
      kpi('Action to completed download', dl ? PL.ms(dl.p50) + ' median' : '-', dl ? 'min ' + PL.ms(dl.min) + ' \u00b7 max ' + PL.ms(dl.max) : 'no download events', 'accent'),
      kpi('Action to blob committed (server time)', asy ? PL.ms(asy.p50) + ' median' : '-', asy ? 'resolution \u00b11 s (blob Creation-Time)' : 'no blobs detected', 'accent'),
      kpi('Blobs detected', PL.int((run.blobEvents || []).length), PL.bytes(PL.sum(run.blobEvents || [], function (b) { return b.size; })) + ' written'),
      kpi('Errors / retries', PL.int(PL.sum(at, function (a) { return a.errors; })) + ' / ' + PL.int(PL.sum(at, function (a) { return a.retries; })), 'as recorded by the tester', PL.sum(at, function (a) { return a.errors; }) ? 'warn' : 'ok'))));
    doc.appendChild(s1);
    const s2 = section('2', 'Attempts', 'One row per attempt. Times are measured from the "User action started" click.');
    s2.appendChild(table([
      { label: '#', value: function (a) { return a.attempt; }, num: true },
      { label: 'Test case', value: function (a) { return appCase(a.testCase); } },
      { label: 'Users', value: function (a) { return a.users; }, num: true },
      { label: 'Files', value: function (a) { return a.fileCount; }, num: true },
      { label: 'Size', value: function (a) { return a.totalBytes ? PL.bytes(a.totalBytes) : ''; }, num: true },
      { label: 'Start (UTC)', value: function (a) { return PL.utc(a.startUtc, true); } },
      { label: 'App ack', value: function (a) { return PL.ms(a.ackMs); }, sort: function (a) { return a.ackMs; }, num: true },
      { label: 'Download done', value: function (a) { return PL.ms(a.downloadMs); }, sort: function (a) { return a.downloadMs; }, num: true },
      { label: 'Blob committed', value: function (a) { return PL.ms(a.asyncServerMs); }, sort: function (a) { return a.asyncServerMs; }, num: true, title: 'Latest blob Creation-Time (Azure clock, corrected by the measured clock offset) minus the action time' },
      { label: 'Seen by watcher', value: function (a) { return PL.ms(a.asyncSeenMs); }, num: true },
      { label: 'Manual write mark', value: function (a) { return PL.ms(a.writtenMs); }, num: true },
      { label: 'Blobs', value: function (a) { return a.blobs; }, num: true },
      { label: 'Errors', value: function (a) { return a.errors; }, num: true },
      { label: 'Retries', value: function (a) { return a.retries; }, num: true },
      { label: 'Notes', value: function (a) { return a.texts.join('; '); }, cls: 'wrap small' }
    ], at));
    const ciNote = clockInfo(run.probe);
    s2.appendChild(note('Blob committed uses the Creation-Time Azure Storage assigns to each new blob (1-second resolution, Azure clock) corrected by the client clock offset measured at session start (' + (ciNote ? signedMs(ciNote.offset) + ' \u00b1 ' + PL.num(ciNote.unc, 0) + ' ms, ' + ciNote.via : 'not measured') + '). "Seen by watcher" is when the polling watcher first listed the blob (upper bound; poll every ' + PL.num(((run.watcher || {}).intervalMs || 0) / 1000, 0) + ' s).'));
    doc.appendChild(s2);
    const s3 = section('3', 'Timeline', 'Tester events and blobs appearing in the container.');
    const evs = run.events || [];
    const types = ['start', 'ack', 'downloaded', 'written', 'error', 'retry', 'note', 'end'];
    const colors = { start: '#0f6cbd', ack: '#12805a', downloaded: '#0e7490', written: '#5b4bb7', error: '#c8384a', retry: '#d9701f', note: '#8593aa', end: '#33425c' };
    const series = types.filter(function (t) { return evs.some(function (e) { return e.type === t; }); }).map(function (t) {
      return { name: t, color: colors[t], points: evs.filter(function (e) { return e.type === t; }).map(function (e) { return { x: e.t / 1000, y: e.attempt, tip: '<div class="plc-tip-h">' + PL.esc(e.label || e.type) + '</div><div class="plc-tip-r">attempt ' + e.attempt + ' at ' + PL.esc((e.utc || '').substring(11, 23)) + ' UTC</div>' + (e.text ? '<div class="plc-tip-r">' + PL.esc(e.text) + '</div>' : '') }; }) };
    });
    const bl = run.blobEvents || [];
    if (bl.length) series.push({ name: 'blob detected', color: '#c98b00', points: bl.map(function (b) { return { x: b.t / 1000, y: 0, tip: '<div class="plc-tip-h">' + PL.esc(b.name) + '</div><div class="plc-tip-r">' + PL.bytes(b.size) + ' \u00b7 created ' + PL.esc(b.creationTime || '') + '</div>' }; }) });
    s3.appendChild(card(null, chart(PLC.scatter, { series: series, height: 260, r: 5, x: { format: function (v) { return PLC.relLabel(v * 1000); }, label: 'time since session start' }, y: { integer: true, format: function (v) { return v === 0 ? 'blobs' : 'attempt ' + v; } } })));
    if (bl.length) s3.appendChild(card('Blobs written during the session', table([
      { label: 'First seen (UTC)', value: function (b) { return (b.firstSeenUtc || '').substring(11, 23); }, sort: function (b) { return b.t; } },
      { label: 'Change', value: function (b) { return b.kind; } },
      { label: 'Blob', value: function (b) { return b.name; }, cls: 'wrap' },
      { label: 'Size', value: function (b) { return PL.bytes(b.size); }, sort: function (b) { return b.size; }, num: true },
      { label: 'Creation-Time (Azure)', value: function (b) { return b.creationTime || ''; } },
      { label: 'Last-Modified (Azure)', value: function (b) { return b.lastModified || ''; } },
      { label: 'Content type', value: function (b) { return b.contentType || ''; } }
    ], bl, { limit: 80 })));
    doc.appendChild(s3);
    doc.appendChild(azureSection('4', bundle, d, ctx));
    doc.appendChild(logsSection('5', bundle, d, ctx));
    doc.appendChild(environmentSection('6', run, d, bundle));
    const s7 = section('7', 'Event log', 'Every click recorded during the session.');
    s7.appendChild(table([
      { label: 'UTC', value: function (e) { return (e.utc || '').substring(11, 23); }, sort: function (e) { return e.t; } },
      { label: 'Attempt', value: function (e) { return e.attempt; }, num: true },
      { label: 'Event', value: function (e) { return e.label || e.type; } },
      { label: 'Test case', value: function (e) { return appCase(e.testCase); } },
      { label: 'Detail', value: function (e) { return [e.text, e.fileCount ? e.fileCount + ' files' : '', e.totalBytes ? PL.bytes(e.totalBytes) : ''].filter(Boolean).join(' \u00b7 '); }, cls: 'wrap' }
    ], evs, { compact: true }));
    doc.appendChild(s7);
    doc.appendChild(conclusionSection(RA));
    doc.appendChild(evidenceSection('8', bundle, d, ctx));
    doc.appendChild(footer(ctx.data));
    R.drawCharts();
    return doc;
  };

  // ---------------------------------------------------------------- comparison
  R.renderCompare = function (root, bundles, ctx) {
    ctx = ctx || {};
    // Application captures that include on-premises storage compare sub-test by sub-test (onprem.js); among tool runs an
    // on-premises capture has no counterpart, so it is left out.
    const caps = bundles.filter(function (b) { return b.run.kind !== 'recorder'; });
    const opCap = function (b) { return b.run.kind === 'capture' && (b.run.storage === 'onprem' || b.run.storage === 'both'); };
    if (R.op && caps.length >= 2 && caps.every(function (b) { return b.run.kind === 'capture'; }) && caps.some(opCap)) return R.op.renderAppCompare(root, caps, ctx);
    const leftOut = bundles.filter(function (b) { return b.run.kind === 'capture' && b.run.storage === 'onprem'; });
    bundles = bundles.filter(function (b) { return leftOut.indexOf(b) < 0; });
    R._charts = [];
    R._secNo = 0;
    PL.clear(root);
    const doc = h('div', { class: 'rpt' });
    root.appendChild(doc);
    const runs = bundles.filter(function (b) { return b.run.kind !== 'recorder'; }).map(function (b) { return { b: b, run: b.run, d: b.run.kind === 'capture' ? R.captureDerive(b) : R.derive(b.run) }; });
    const where = function (x) { return x.d.isFs ? 'On-prem' : x.d.capture ? 'App on Azure' : 'Azure'; };
    const label = function (x) { return where(x) + ' \u00b7 ' + tcInfo(x.run).title + ' \u00b7 ' + x.run.runId.substring(0, 15); };
    doc.appendChild(cover({
      customer: (runs[0] && runs[0].run.customer) || '', eyebrow: 'Comparison report', title: runs.length + ' runs compared',
      subtitle: 'Side-by-side results measured by the same tool. The first run is the baseline for the differences shown.', generated: ctx.generatedUtc,
      meta: runs.slice(0, 6).map(function (x, i) { return [(i === 0 ? 'Baseline' : 'Run ' + (i + 1)), x.run.name + ' (' + x.run.runId + ')']; })
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    if (leftOut.length) doc.appendChild(note('Left out: ' + leftOut.map(function (b) { return b.run.name || b.run.runId; }).join(', ') + '. An app-driven capture of on-premises storage compares with other application captures (for example one of Azure with the same sub-tests): select the captures only.', 'info'));
    if (!runs.length) { doc.appendChild(note('Select test runs or application captures to compare.')); return doc; }
    runs.forEach(function (x, i) { x.name = i === 0 ? 'the baseline' : 'Run ' + (i + 1) + ' (' + (x.d.isFs ? 'on-premises' : x.d.capture ? 'the application on Azure' : 'Azure') + ')'; });
    const CA = compareAssess(runs);
    const CS = compareStats(runs);
    // The test of Run 2 against the baseline, and the time to move the data, join "What this means" (before any warning).
    const key = CS.rows.find(function (r) { return r.run === 1 && r.kind === 'rate' && !r.sweep; }) || CS.rows.find(function (r) { return r.run === 1 && r.kind === 'time'; });
    const MV = compareMove(runs);
    const extra = [key ? statSentence(key, runs) : null, MV ? MV.point : null].filter(Boolean);
    const firstBad = CA.points.findIndex(function (p) { return p[0] === 'bad'; });
    CA.points.splice(firstBad < 0 ? CA.points.length : firstBad, 0, ...extra);
    if (MV) CA.cards.push(MV.card);
    doc.appendChild(compareSummary(CA, runs));
    const s1 = section('1', 'Like-for-like check', 'Differences in client, dataset or parameters that affect comparability are flagged.');
    const fp = runs.map(function (x) { return x.d.fingerprint ? x.d.fingerprint.id : '-'; });
    const client = runs.map(function (x) { return x.d.capture ? x.d.clientLabel : (x.run.environment && x.run.environment.computerName) || '-'; });
    const conc = runs.map(function (x) { return x.d.capture ? x.d.concLabel : ((x.run.plan && x.run.plan.virtualUsers) || []).map(function (v) { return v.concurrency; }).join('+') || (x.run.plan && x.run.plan.concurrency) || '-'; });
    const same = function (arr) { return arr.every(function (v) { return v === arr[0]; }); };
    // The files each run read, from its own ledger: count, size and the SHA-256 of the bytes read.
    const fileSets = runs.map(function (x) {
      if (x.d.capture) return null;
      const m = {};
      (x.run.files || []).forEach(function (f) { if (f.ok && f.name && !m[f.source || f.name]) m[f.source || f.name] = { bytes: f.bytes || 0, sha: f.sha256 || '' }; });
      return Object.keys(m).length ? m : null;
    });
    const filesLabel = fileSets.map(function (m) { if (!m) return '-'; const ks = Object.keys(m); return PL.int(ks.length) + ' files, ' + PL.bytes(PL.sum(ks, function (k) { return m[k].bytes; })); });
    const baseSet = fileSets[0], baseHashes = baseSet ? Object.keys(baseSet).map(function (k) { return baseSet[k].sha; }).filter(Boolean) : [];
    let content = null;
    if (baseSet && baseHashes.length === Object.keys(baseSet).length && fileSets.slice(1).some(Boolean)) {
      content = fileSets.map(function (m, i) {
        if (i === 0) return { text: 'baseline: ' + PL.int(baseHashes.length) + ' files hashed', ok: true };
        if (!m) return { text: 'not applicable', ok: true };
        const have = {};
        Object.keys(m).forEach(function (k) { if (m[k].sha) have[m[k].sha] = true; });
        const found = baseHashes.filter(function (s) { return have[s]; }).length;
        return { text: PL.int(found) + ' of ' + PL.int(baseHashes.length) + ' identical' + (Object.keys(m).length !== baseHashes.length ? ' (' + PL.int(Object.keys(m).length) + ' files read)' : ''), ok: found === baseHashes.length && Object.keys(m).length === baseHashes.length };
      });
    }
    const contentSame = content ? content.every(function (c) { return c.ok; }) : null;
    const aspects = [['Client machine', client]];
    if (fp.some(function (v) { return v !== '-'; })) aspects.push(['Dataset fingerprint', fp]);
    if (fileSets.some(Boolean)) aspects.push(['Files read (per iteration)', filesLabel]);
    if (content) aspects.push(['Same content (SHA-256 of the bytes read)', content.map(function (c) { return c.text; }), contentSame]);
    aspects.push(['Parallelism', conc.map(String)], ['Mode', runs.map(function (x) { return x.run.mode; })], ['Iterations', runs.map(function (x) { return String((x.run.plan && x.run.plan.iterations) || '-'); })]);
    s1.appendChild(table([
      { label: 'Aspect', value: function (r) { return r[0]; } },
      { label: 'Values', value: function (r) { return r[1].join('  |  '); }, cls: 'wrap' },
      { label: 'Comparable', render: function (r) { return (r.length > 2 ? r[2] : same(r[1])) ? badge('same', 'ok') : badge('differs', 'warn'); }, value: function (r) { return r.length > 2 ? r[2] : same(r[1]); } }
    ], aspects, { sortable: false }));
    if (content) s1.appendChild(note(contentSame ? 'Every file the baseline read was read by the other run(s) with identical content: the SHA-256 of the bytes read matches file by file, so both sides served the same documents.' : 'The runs did not read the same documents (the SHA-256 of the bytes read differs or files are missing), so part of the difference can come from the files rather than the storage.', contentSame ? 'ok' : 'warn'));
    doc.appendChild(s1);
    const s2 = section('2', 'Results side by side', '');
    const metrics = [];
    // Uploads to Azure and writes to on-premises storage are the same user action, so they share a row (likewise downloads and reads).
    [['upload', 'write'], ['download', 'read']].forEach(function (group) {
      const present = group.filter(function (dir) { return runs.some(function (x) { return x.d.dirs.some(function (ds) { return ds.direction === dir; }); }); });
      if (!present.length) return;
      const name = present.map(dirLabel).join(' / ');
      const pick = function (x) { return x.d.dirs.find(function (q) { return group.indexOf(q.direction) >= 0; }); };
      metrics.push({ name: name + ' - aggregate MiB/s', get: function (x) { const ds = pick(x); return ds ? ds.mibps : NaN; }, fmt: PL.mibps, higher: true });
      metrics.push({ name: name + ' - per-file p50', get: function (x) { const ds = pick(x); return ds && ds.fileMs ? ds.fileMs.p50 : NaN; }, fmt: PL.ms });
      metrics.push({ name: name + ' - per-file p95', get: function (x) { const ds = pick(x); return ds && ds.fileMs ? ds.fileMs.p95 : NaN; }, fmt: PL.ms });
    });
    const allOps = Array.from(new Set([].concat.apply([], runs.map(function (x) { return (x.d.stats.operations || []).map(function (o) { return o.op; }); }))));
    allOps.forEach(function (op) {
      const g = function (x) { return (x.d.stats.operations || []).find(function (o) { return o.op === op; }); };
      metrics.push({ name: opLabel(op) + ' - p50 latency', get: function (x) { const o = g(x); return o && o.ms ? o.ms.p50 : NaN; }, fmt: PL.ms });
      metrics.push({ name: opLabel(op) + ' - p95 latency', get: function (x) { const o = g(x); return o && o.ms ? o.ms.p95 : NaN; }, fmt: PL.ms });
      metrics.push({ name: opLabel(op) + ' - ops/s', get: function (x) { const o = g(x); return o ? o.perSec : NaN; }, fmt: function (v) { return PL.num(v, 1); }, higher: true });
    });
    metrics.push({ name: 'Failed requests', get: function (x) { return x.d.stats.requestErrors; }, fmt: PL.int });
    metrics.push({ name: 'Retries', get: function (x) { return x.d.stats.retries; }, fmt: PL.int });
    const cols = [{ label: 'Metric', value: function (m) { return m.name; } }];
    runs.forEach(function (x, i) {
      cols.push({
        label: [ico(x.d.isFs ? 'file-share' : 'storage-account', 16), (i === 0 ? 'Baseline' : 'Run ' + (i + 1)) + ' \u00b7 ' + where(x)], num: true, title: x.run.runId,
        render: function (m) {
          const v = m.get(x), b = m.get(runs[0]);
          if (isNaN(v)) return '-';
          const out = h('span', null, m.fmt(v));
          if (i > 0 && !isNaN(b) && b !== 0) {
            const pct = 100 * (v - b) / b;
            const better = m.higher ? pct > 0 : pct < 0;
            out.appendChild(h('span', { class: 'rpt-delta ' + (Math.abs(pct) < 2 ? '' : better ? 'ok-t' : 'bad-t') }, ' ' + (pct > 0 ? '+' : '') + PL.num(pct, 0) + '%'));
          }
          return out;
        },
        value: function (m) { return m.get(x); }
      });
    });
    s2.appendChild(table(cols, metrics, { sortable: false }));
    s2.appendChild(h('div', { class: 'rpt-small' }, runs.map(function (x, i) { return (i === 0 ? 'Baseline' : 'Run ' + (i + 1)) + ': ' + label(x) + ' - ' + x.run.name; }).join(' \u00b7 ')));
    const tput = [];
    runs.forEach(function (x, i) { x.d.dirs.forEach(function (ds) { tput.push({ label: (i === 0 ? 'Baseline' : 'Run ' + (i + 1)) + ' \u00b7 ' + ds.direction, value: ds.mibps, color: DIRCOLOR[ds.direction] }); }); });
    if (tput.length) s2.appendChild(card('Aggregate throughput', chart(PLC.hbars, { rows: tput, format: PL.mibps, axisFormat: function (v, dec) { return PL.num(v, dec) + ' MiB/s'; }, labelWidth: 170 })));
    const lat = [];
    runs.forEach(function (x, i) { (x.d.stats.operations || []).filter(function (o) { return o.ms; }).forEach(function (o) { lat.push({ label: (i === 0 ? 'Baseline' : 'Run ' + (i + 1)) + ' \u00b7 ' + o.op, value: o.ms.p50, color: OPCOLOR[o.op] }); }); });
    if (lat.length) s2.appendChild(card('Median request latency', chart(PLC.hbars, { rows: lat, format: PL.ms, axisFormat: msAxis, labelWidth: 210 })));
    doc.appendChild(s2);
    const sStats = statsSection(runs, CS);
    doc.appendChild(sStats);
    const s3 = section('3', 'Notes on comparability', '');
    s3.appendChild(note('A shared on-premises array or file server serves other workloads at the same time, so its results here are indicative of what this client experienced during the test window, not a dedicated-capacity benchmark. Azure results reflect the network path from this client (latency, bandwidth, proxy) as much as the storage service itself; compare runs taken from the same client and with the same files (section 1 compares their SHA-256).'));
    if (runs.some(function (x) { return x.d.capture; })) s3.appendChild(note('Application captures are measured by Azure Storage itself from its request logs: throughput is the bytes the application moved divided by the time it had transfers running, and request times are DurationMs as logged at the storage front end (the network between the application server and Azure is included; the time between the application and its users is not). Tool runs are measured on the client. Use the same documents and a comparable load for a fair comparison.', 'info'));
    if (runs.some(function (x) { return x.d.isFs && x.d.dirs.some(function (ds) { return ds.direction === 'read'; }); })) {
      const writes = runs.some(function (x) { return !(x.run.plan && x.run.plan.readOnly); });
      s3.appendChild(note('On-premises reads can be served from the Windows file cache or the array cache when the files were ' + (writes ? 'written or read' : 'read') + ' shortly before, so on-premises read figures can overstate what the disks deliver; Azure downloads always cross the network.' + (writes ? ' On-premises writes use write-through (FlushFileBuffers), so like Azure uploads they reflect a durable storage acknowledgement.' : ''), 'warn'));
    }
    doc.appendChild(s3);
    const s4 = section('4', 'Conclusion', 'What the comparison shows, in plain words.');
    const differs = !same(client) || !same(fp) || contentSame === false;
    s4.appendChild(card('Overall', h('div', { class: 'rpt-concl' }, h('div', null, h('span', { class: 'rpt-rate ' + toneCls(CA.tone) }, CA.label), h('b', null, ' ' + CA.headline)), h('p', null, CA.points.map(function (x) { return x[1]; }).concat(contentSame ? ['Both sides served the same ' + PL.int(baseHashes.length) + ' files (identical SHA-256), read with the same test settings' + (same(client) ? ' from the same computer' : '') + '.'] : []).join(' ')))));
    const recs = [];
    if (differs) recs.push(['warn', 'The runs differ in client machine or files (section 1), so part of the difference may come from the test set-up rather than the storage. Repeat with the same client and the same files for a like-for-like result.']);
    if (runs.some(function (x) { return !x.d.capture && ((x.run.plan && x.run.plan.iterations) || 1) < 3; })) recs.push(['info', 'Repeat each side at least three times at a similar time of day; differences smaller than the spread of the repeats are not meaningful.']);
    else recs.push(['info', 'Each side was repeated ' + runs.map(function (x) { return (x.run.plan && x.run.plan.iterations) || 1; }).join(' and ') + ' times. Run both sides again at a busy time of day as well: shared storage and networks are slower under load.']);
    const unclear = CS.rows.filter(function (r) { return r.kind === 'rate' && r.w && !r.w.degenerate && !r.real; });
    if (unclear.length) recs.push(['warn', 'The throughput difference of ' + unclear.map(function (r) { return 'Run ' + (r.run + 1); }).join(' and ') + ' is not statistically clear (section ' + sStats.querySelector('.rpt-num').textContent + '): repeat the runs, with more iterations or at a quieter moment, before deciding on it.']);
    if (runs.some(function (x) { return !x.d.isFs && !x.d.capture && !x.b.azureMetrics; })) recs.push(['info', 'For the Azure runs, attach Azure Monitor metrics and request logs to show whether the network path or the storage service set the pace.']);
    s4.appendChild(card('Recommendations', h('ol', { class: 'rpt-recs' }, recs.map(function (r) { return h('li', { class: r[0] }, r[1]); }))));
    doc.appendChild(s4);
    doc.appendChild(footer(ctx.data));
    R.drawCharts();
    return doc;
  };

  R.drawCharts = function () {
    const list = R._charts || [];
    R._lastCharts = list.slice();
    list.forEach(function (fn) { try { fn(); } catch (e) { if (global.console) console.error(e); } });
  };
  // Draws the charts of the report again (after a resize or print); with a scope element, only the charts inside it.
  R.redraw = function (scope) {
    const box = scope && scope.nodeType === 1 ? scope : null;
    (R._lastCharts || []).forEach(function (fn) {
      if (box && !(fn.el && box.contains(fn.el))) return;
      try { fn(); } catch (e) { }
    });
  };

  // ---------------------------------------------------------------- presentation mode
  // A report as full-screen slides for a meeting: the cover, the executive summary, then one slide per section. The
  // report's own elements move into the slides, so tables, buttons and tooltips keep working; charts are drawn at the
  // slide's width, the slide is scaled to the screen, and everything goes back in place on exit. Keys: arrows, Page Up and
  // Page Down, Space, Home and End, G (all slides), F (full screen), Esc (exit).
  const SHOW_W = 1180;
  function svgIcon(paths, size) {
    return '<svg viewBox="0 0 24 24" width="' + (size || 18) + '" height="' + (size || 18) + '" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
  }
  R.present = function (doc, opts) {
    if (!doc || R._show) return null;
    opts = opts || {};
    const slides = [];
    Array.from(doc.children).forEach(function (el) {
      const t = function (sel) { const x = el.querySelector(sel); return x ? x.textContent.trim() : ''; };
      if (el.classList.contains('rpt-cover')) slides.push({ el: el, kind: 'cover', title: t('h1') || 'Report' });
      else if (el.classList.contains('rpt-summary')) slides.push({ el: el, kind: 'summary', title: 'Executive summary' });
      else if (el.classList.contains('rpt-section')) slides.push({ el: el, kind: 'section', num: t('.rpt-num'), title: t('.rpt-section-h h2') || 'Section' });
    });
    if (!slides.length) return null;
    const scrollY0 = global.scrollY;
    // A placeholder keeps each element's place in the report.
    slides.forEach(function (s) { s.mark = document.createComment('slide'); s.el.parentNode.insertBefore(s.mark, s.el); });
    const root = h('div', { class: 'rpt-show', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Presentation: ' + slides[0].title, tabindex: '-1' });
    const live = h('div', { class: 'rpt-show-live', 'aria-live': 'polite' });
    const title = h('span', { class: 'rpt-show-title' }), count = h('span', { class: 'rpt-show-count' });
    const iconBtn = function (paths, label, fn) { return h('button', { type: 'button', class: 'rpt-show-btn', title: label, 'aria-label': label, html: svgIcon(paths), onclick: fn }); };
    const stage = h('div', { class: 'rpt-show-stage' }), holder = h('div', { class: 'rpt-show-holder' });
    const slideBox = h('div', { class: doc.className + ' rpt-show-slide' });
    const store = h('div', { hidden: true });
    holder.appendChild(slideBox);
    stage.appendChild(holder);
    const bar = h('div', { class: 'rpt-show-bar' }, h('i'));
    const grid = h('div', { class: 'rpt-show-grid', hidden: true, role: 'list' });
    let cur = -1, ownFullscreen = false;
    const fit = function () {
      if (cur < 0) return;
      const cs = getComputedStyle(stage), px = function (v) { return parseFloat(v) || 0; };
      const sw = Math.max(200, stage.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight)), sh = Math.max(200, stage.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom));
      const ch = slideBox.offsetHeight;
      const wScale = sw / SHOW_W;
      let s = Math.min(wScale, sh / ch, 1.75);
      s = Math.max(s, Math.min(1, wScale));
      slideBox.style.transform = 'scale(' + s.toFixed(4) + ')';
      holder.style.width = Math.round(SHOW_W * s) + 'px';
      holder.style.height = Math.round(ch * s) + 'px';
      holder.style.marginTop = ch * s < sh ? Math.round((sh - ch * s) / 2) + 'px' : '0';
    };
    const markGrid = function () { Array.from(grid.children).forEach(function (t, i) { t.classList.toggle('cur', i === cur); }); };
    const go = function (i) {
      i = Math.max(0, Math.min(slides.length - 1, i));
      if (i === cur) return;
      const forward = i > cur;
      if (cur >= 0) store.appendChild(slides[cur].el);
      cur = i;
      const s = slides[i];
      slideBox.classList.toggle('is-cover', s.kind === 'cover');
      slideBox.appendChild(s.el);
      title.textContent = (s.num ? s.num + '. ' : '') + s.title;
      count.textContent = (i + 1) + ' / ' + slides.length;
      bar.firstChild.style.width = (100 * (i + 1) / slides.length) + '%';
      prev.disabled = i === 0;
      next.disabled = i === slides.length - 1;
      live.textContent = 'Slide ' + (i + 1) + ' of ' + slides.length + ': ' + s.title;
      R.redraw(slideBox);
      fit();
      stage.scrollTop = 0;
      holder.classList.remove('in-l', 'in-r');
      void holder.offsetWidth;
      holder.classList.add(forward ? 'in-r' : 'in-l');
      markGrid();
    };
    const toggleGrid = function (on) {
      const show = on === undefined ? grid.hidden : on;
      grid.hidden = !show;
      if (show) { markGrid(); const c = grid.children[cur]; if (c) c.focus(); } else root.focus();
    };
    const fullscreen = function () {
      try {
        if (document.fullscreenElement) document.exitFullscreen().catch(function () { });
        else if (root.requestFullscreen) root.requestFullscreen().then(function () { ownFullscreen = true; }).catch(function () { });
      } catch (e) { }
    };
    const prev = h('button', { type: 'button', class: 'rpt-show-nav prev', title: 'Previous slide', 'aria-label': 'Previous slide', html: svgIcon('<path d="m15 5-7 7 7 7"/>', 30), onclick: function () { go(cur - 1); } });
    const next = h('button', { type: 'button', class: 'rpt-show-nav next', title: 'Next slide', 'aria-label': 'Next slide', html: svgIcon('<path d="m9 5 7 7-7 7"/>', 30), onclick: function () { go(cur + 1); } });
    slides.forEach(function (s, i) {
      grid.appendChild(h('button', { type: 'button', class: 'rpt-show-tile', role: 'listitem', onclick: function () { toggleGrid(false); go(i); } },
        h('span', { class: 'n' }, s.kind === 'cover' ? '\u2605' : s.kind === 'summary' ? '\u2261' : s.num || String(i + 1)), h('b', null, s.title)));
    });
    root.appendChild(h('div', { class: 'rpt-show-top' },
      h('span', { class: 'rpt-show-brand' }, ico('logo', 22), h('span', null, 'Azure Storage Performance Analyzer')), title, count,
      iconBtn('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>', 'All slides (G)', function () { toggleGrid(); }),
      iconBtn('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>', 'Full screen (F)', fullscreen),
      iconBtn('<path d="M6 6l12 12M18 6 6 18"/>', 'Exit (Esc)', function () { close(); })));
    root.appendChild(stage);
    root.appendChild(prev);
    root.appendChild(next);
    root.appendChild(bar);
    root.appendChild(grid);
    root.appendChild(store);
    root.appendChild(h('div', { class: 'rpt-show-hint' }, '\u2190 \u2192 slides \u00b7 G all slides \u00b7 F full screen \u00b7 Esc exit'));
    root.appendChild(live);
    const onKey = function (e) {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key;
      let used = true;
      if (k === 'Escape') { if (!grid.hidden) toggleGrid(false); else close(); }
      else if (!grid.hidden) used = false;
      else if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !e.shiftKey)) go(cur + 1);
      else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && e.shiftKey)) go(cur - 1);
      else if (k === 'Home') go(0);
      else if (k === 'End') go(slides.length - 1);
      else used = false;
      if (!used && (k === 'g' || k === 'G' || k === 'o' || k === 'O')) { toggleGrid(); used = true; }
      if (!used && (k === 'f' || k === 'F')) { fullscreen(); used = true; }
      if (used) { e.preventDefault(); e.stopPropagation(); }
    };
    const onResize = function () { fit(); };
    // A table that expands ("Show all rows") changes the slide's height: fit it again.
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(function () { fit(); }) : null;
    function close() {
      if (R._show !== api) return;
      if (ro) ro.disconnect();
      document.removeEventListener('keydown', onKey, true);
      global.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onResize);
      global.removeEventListener('hashchange', close);
      global.removeEventListener('beforeprint', close);
      if (ownFullscreen && document.fullscreenElement === root) { try { document.exitFullscreen().catch(function () { }); } catch (e) { } }
      slides.forEach(function (s) { if (s.mark.parentNode) s.mark.parentNode.replaceChild(s.el, s.mark); });
      root.remove();
      document.documentElement.classList.remove('rpt-showing');
      R._show = null;
      R.redraw(doc);
      global.scrollTo(0, scrollY0);
      if (opts.returnFocus && opts.returnFocus.isConnected) opts.returnFocus.focus();
    }
    const api = { close: close, go: function (i) { go(i); }, count: slides.length, index: function () { return cur; }, titles: slides.map(function (s) { return s.title; }) };
    R._show = api;
    document.documentElement.classList.add('rpt-showing');
    document.body.appendChild(root);
    slides.forEach(function (s) { store.appendChild(s.el); });
    document.addEventListener('keydown', onKey, true);
    global.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onResize);
    global.addEventListener('hashchange', close);
    global.addEventListener('beforeprint', close);
    if (ro) ro.observe(slideBox);
    go(Math.max(0, Math.min(slides.length - 1, opts.start || 0)));
    root.focus();
    if (opts.fullscreen) fullscreen();
    return api;
  };
  // The keyboard shortcut P presents the report on the page (outside text fields).
  R.presentKey = function (e, find) {
    if (e.key !== 'p' && e.key !== 'P') return false;
    if (e.altKey || e.ctrlKey || e.metaKey || R._show) return false;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return false;
    const doc = find();
    if (!doc) return false;
    e.preventDefault();
    R.present(doc, { fullscreen: true });
    return true;
  };

  // ---------------------------------------------------------------- standalone report boot
  R.bootStandalone = function () {
    const root = document.getElementById('report-root');
    let data;
    try { data = JSON.parse(document.getElementById('report-data').textContent); }
    catch (e) { root.textContent = 'Report data could not be read: ' + e.message; return; }
    const gunzip = function (b64) {
      if (typeof DecompressionStream === 'undefined') return Promise.reject(new Error('this browser cannot decompress the embedded data. Open the file in a current Microsoft Edge, Chrome, Firefox or Safari.'));
      return new Response(new Blob([PL.b64ToBytes(b64)]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
    };
    const utf8 = function (bytes) { return new TextDecoder('utf-8').decode(bytes); };
    const bundles = [];
    const tasks = (data.runs || []).map(function (r, i) {
      const getRun = r.runGzB64 ? gunzip(r.runGzB64) : Promise.resolve(PL.b64ToBytes(r.runB64));
      const getLogs = r.azureLogsGzB64 ? gunzip(r.azureLogsGzB64).then(function (b) { return JSON.parse(utf8(b)); }) : Promise.resolve(r.azureLogs);
      const getClassic = r.classicLogsGzB64 ? gunzip(r.classicLogsGzB64).then(function (b) { return JSON.parse(utf8(b)); }) : Promise.resolve(r.classicLogs || null);
      const getActivity = r.azureActivityGzB64 ? gunzip(r.azureActivityGzB64).then(function (b) { return JSON.parse(utf8(b)); }) : Promise.resolve(r.azureActivity || null);
      const getOnprem = r.onpremGzB64 ? gunzip(r.onpremGzB64).then(function (b) { return JSON.parse(utf8(b)); }) : Promise.resolve(r.onprem || null);
      return Promise.all([getRun, getLogs, getClassic, getActivity, getOnprem]).then(function (res) {
        const bytes = res[0];
        const bundle = { runId: r.runId, runSha256: r.runSha256, run: JSON.parse(utf8(bytes)), azureMetrics: r.azureMetrics, azureLogs: res[1], classicLogs: res[2], azureActivity: res[3], onprem: res[4], notes: r.notes, azureResource: r.azureResource, verified: null, rawBytes: bytes };
        bundles[i] = bundle;
        return PL.sha256Hex(bytes).then(function (hex) { bundle.verified = hex === r.runSha256; }).catch(function () { bundle.verified = null; });
      });
    });
    Promise.all(tasks).then(function () {
      const ctx = { generatedUtc: data.generatedUtc, data: data, downloads: null };
      if (data.kind === 'scorecard') {
        const byId = {};
        bundles.forEach(function (b) { byId[b.runId] = b; });
        R.renderScorecard(root, data.poc, byId, ctx);
        document.title = 'PoC scorecard' + (data.poc && data.poc.name ? ' - ' + data.poc.name : '') + ' - Azure Storage Performance Analyzer';
      } else if (data.kind === 'compare') R.renderCompare(root, bundles, ctx);
      else {
        const b = bundles[0];
        ctx.downloads = R.downloadBar(b);
        R.renderRun(root, b, ctx);
      }
      if (data.kind !== 'scorecard') document.title = (data.kind === 'compare' ? 'Comparison' : bundles[0].run.name) + ' - Azure Storage Performance Analyzer';
      const doc = root.querySelector('.rpt');
      if (doc) {
        const fab = h('button', { type: 'button', class: 'rpt-present-fab no-print', title: 'Show this report full screen, one section at a time (P)', html: svgIcon('<rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4M8 20h8"/>') + '<span>Present</span>' });
        fab.addEventListener('click', function () { R.present(doc, { fullscreen: true, returnFocus: fab }); });
        document.body.appendChild(fab);
        document.addEventListener('keydown', function (e) { R.presentKey(e, function () { return doc; }); });
      }
      let tmr = null;
      global.addEventListener('resize', function () { clearTimeout(tmr); tmr = setTimeout(R.redraw, 200); });
      global.addEventListener('beforeprint', R.redraw);
    }).catch(function (e) { root.textContent = 'Report data could not be read: ' + (e && e.message || e); });
  };

  R.downloadBar = function (bundle) {
    const run = bundle.run;
    const bar = h('div', { class: 'rpt-downloads no-print' }, h('b', null, 'Download the raw data: '));
    const add = function (label, fn) { bar.appendChild(h('button', { type: 'button', class: 'rpt-btn', onclick: fn }, label)); };
    if (bundle.rawBytes) add('run.json (original bytes)', function () { PL.download(run.runId + '-run.json', new Blob([bundle.rawBytes], { type: 'application/json' })); });
    else add('run.json', function () { PL.download(run.runId + '-run.json', JSON.stringify(run), 'application/json'); });
    if (run.files && run.files.length) add('files.csv', function () { PL.download(run.runId + '-files.csv', R.filesCsv(run), 'text/csv'); });
    if (run.ops && run.ops.length) add('requests.csv', function () { PL.download(run.runId + '-requests.csv', R.opsCsv(run), 'text/csv'); });
    if (run.minutes && run.minutes.length) add('minutes.csv', function () { PL.download(run.runId + '-minutes.csv', R.minutesCsv(run), 'text/csv'); });
    if (run.events) add('events.csv', function () { PL.download(run.runId + '-events.csv', PL.csv(run.events, [{ label: 'utc', value: function (e) { return e.utc; } }, { label: 'attempt', value: function (e) { return e.attempt; } }, { label: 'type', value: function (e) { return e.type; } }, { label: 'label', value: function (e) { return e.label; } }, { label: 'text', value: function (e) { return e.text; } }]), 'text/csv'); });
    if (bundle.classicLogs && PL.logRows(bundle.classicLogs).length) add('storage-analytics-logs.json', function () { PL.download(run.runId + '-storage-analytics-logs.json', JSON.stringify(bundle.classicLogs), 'application/json'); });
    const opDoc = R.op ? R.op.doc(bundle) : null;
    if (opDoc) {
      add('perfmon-counters.csv', function () { PL.download(run.runId + '-perfmon-counters.csv', R.op.pdhCsv(opDoc, run), 'text/csv'); });
      if (opDoc.files && (opDoc.files.events || []).length) add('file-events.csv', function () { PL.download(run.runId + '-file-events.csv', R.op.eventsCsv(opDoc, run), 'text/csv'); });
      if (bundle.onprem) add('onprem.json', function () { PL.download(run.runId + '-onprem.json', JSON.stringify(bundle.onprem), 'application/json'); });
    }
    return bar;
  };

  R.filesCsv = function (run) {
    return PL.csv(run.files || [], [
      { label: 'index', value: function (f) { return f.index; } }, { label: 'iteration', value: function (f) { return f.iter; } },
      { label: 'user', value: function (f) { return f.vuName; } }, { label: 'direction', value: function (f) { return f.direction; } },
      { label: 'name', value: function (f) { return f.name; } }, { label: 'bytes', value: function (f) { return f.bytes; } },
      { label: 'start_utc', value: function (f) { return f.startUtc; } }, { label: 'end_utc', value: function (f) { return f.endUtc; } },
      { label: 'duration_ms', value: function (f) { return f.ms; } }, { label: 'first_byte_ms', value: function (f) { return f.tFirst >= 0 ? (f.tFirst - f.t0).toFixed(3) : ''; } },
      { label: 'mib_per_s', value: function (f) { return f.mibps; } }, { label: 'requests', value: function (f) { return f.requests; } },
      { label: 'retries', value: function (f) { return f.retries; } }, { label: 'ok', value: function (f) { return f.ok; } },
      { label: 'error', value: function (f) { return f.error; } }, { label: 'method', value: function (f) { return f.mode; } },
      { label: 'integrity', value: function (f) { return f.integrity; } }, { label: 'sha256', value: function (f) { return f.sha256; } },
      { label: 'source', value: function (f) { return f.source; } }, { label: 'destination', value: function (f) { return f.dest; } },
      { label: 'x_ms_request_id', value: function (f) { return f.rid; } }, { label: 'etag', value: function (f) { return f.etag; } }
    ]);
  };

  R.opsCsv = function (run) {
    const t0 = Date.parse((run.measurement && run.measurement.anchorUtc) || run.startUtc);
    const iso = function (ms) { return new Date(t0 + ms).toISOString(); };
    return PL.csv(run.ops || [], [
      { label: 'seq', value: function (o) { return o.seq; } }, { label: 'phase', value: function (o) { return o.phase; } },
      { label: 'iteration', value: function (o) { return o.iter; } }, { label: 'user', value: function (o) { return o.vu; } },
      { label: 'file', value: function (o) { return o.file; } }, { label: 'operation', value: function (o) { return o.op; } },
      { label: 'name', value: function (o) { return o.name; } }, { label: 'bytes', value: function (o) { return o.bytes; } },
      { label: 'offset', value: function (o) { return o.offset; } }, { label: 'start_utc', value: function (o) { return iso(o.t0); } },
      { label: 'duration_ms', value: function (o) { return o.ms; } }, { label: 'body_sent_ms', value: function (o) { return o.tSent >= 0 ? (o.tSent - o.t0).toFixed(3) : ''; } },
      { label: 'headers_ms', value: function (o) { return o.tHdr >= 0 ? (o.tHdr - o.t0).toFixed(3) : ''; } },
      { label: 'status', value: function (o) { return o.status; } }, { label: 'error_code', value: function (o) { return o.code; } },
      { label: 'error', value: function (o) { return o.err; } }, { label: 'attempt', value: function (o) { return o.attempt; } },
      { label: 'x_ms_client_request_id', value: function (o) { return o.crid; } }, { label: 'x_ms_request_id', value: function (o) { return o.rid; } },
      { label: 'server_date', value: function (o) { return o.date; } }
    ]);
  };

  R.minutesCsv = function (run) {
    return PL.csv(run.minutes || [], [
      { label: 'minute_utc', value: function (m) { return m.minute; } }, { label: 'requests', value: function (m) { return m.requests; } },
      { label: 'errors', value: function (m) { return m.errors; } }, { label: 'bytes_up', value: function (m) { return m.bytesUp; } },
      { label: 'bytes_down', value: function (m) { return m.bytesDown; } },
      { label: 'by_operation', value: function (m) { return Object.keys(m.byOp || {}).map(function (k) { return k + '=' + m.byOp[k]; }).join(' '); } },
      { label: 'by_phase', value: function (m) { return Object.keys(m.byPhase || {}).map(function (k) { return k + '=' + m.byPhase[k]; }).join(' '); } }
    ]);
  };

  // Building blocks for capture.js (application activity captures), which renders with the same look.
  R._ = {
    section: section, card: card, chart: chart, badge: badge, cover: cover, footer: footer, code: code, toneCls: toneCls,
    kv: kv, kpi: kpi, table: table, balance: balance,
    rateRatio: rateRatio, rateBelow: rateBelow, msAxis: msAxis, azureSection: azureSection, logsSection: logsSection,
    conclusionSection: conclusionSection, evidenceSection: evidenceSection, environmentSection: environmentSection,
    compareSummary: compareSummary, OPCOLOR: OPCOLOR, DIRCOLOR: DIRCOLOR
  };

  global.PLR = R;
})(window);
