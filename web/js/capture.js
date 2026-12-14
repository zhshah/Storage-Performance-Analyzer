/* Azure Storage Performance Analyzer - application activity capture: assessment and report.
   A capture is a time window in which the application under test used the storage account. Every figure comes from
   what Azure recorded - the StorageBlobLogs request logs, aggregated by Log Analytics, and Azure Monitor metrics - so
   the tool itself sends nothing to the storage account. Used in the app, in standalone reports and by the AI pack. */
(function (global) {
  'use strict';
  const R = global.PLR, h = PL.h, X = R._;
  const section = X.section, card = X.card, chart = X.chart, badge = X.badge, code = X.code, msAxis = X.msAxis;
  const kpi = R.kpi, note = R.note, table = R.table, kv = R.kv, balance = R.balance, fmtAuto = R.fmtAuto;

  const KIND = {
    Upload: { label: 'Uploads (writes)', short: 'Uploads', color: '#0f6cbd' },
    Download: { label: 'Downloads (reads)', short: 'Downloads', color: '#12805a' },
    Lookup: { label: 'Listing and properties', short: 'Listing and properties', color: '#c98b00' },
    Change: { label: 'Other changes', short: 'Other changes', color: '#5b4bb7' },
    Delete: { label: 'Deletes', short: 'Deletes', color: '#c8384a' }
  };
  const KINDS = ['Upload', 'Download', 'Lookup', 'Change', 'Delete'];
  const BUCKET = { 1: 'under 64 KiB', 2: '64 KiB to 1 MiB', 3: '1 to 8 MiB', 4: '8 to 64 MiB', 5: '64 MiB or more' };
  R.CAP_KIND = KIND;
  R.TC_CAP = {
    UPLOAD: { title: 'Bulk upload', text: 'The application uploads a batch of documents.', focus: 'upload', icon: 'upload', example: 'For example 25 to 50 documents of different sizes.',
      todo: 'Upload the batch of test documents through the application (for example 25 to 50 files of different sizes) and wait until it confirms every upload.',
      records: 'Put Blob for each smaller file; Put Block for each part of a large file, then Put Block List to save it.', plan: { unit: 'files', label: 'files to upload' },
      question: 'How fast does the application upload a batch of documents?', metrics: ['upload throughput', 'files and sizes', 'time per file from first byte to commit', 'Put Blob and Put Block times', 'failed uploads'],
      op: { records: 'New files in the folder (file events) and the bytes written to the storage, with the latency of each write', metrics: ['new files', 'bytes written', 'write latency per I/O'] } },
    DOWNLOAD: { title: 'Bulk download', was: ['Bulk retrieval'], text: 'The application downloads or opens (views) a batch of documents.', focus: 'download', icon: 'download', example: 'For example 10 to 20 documents.',
      todo: 'Download or open (view) the test documents through the application (for example 10 to 20 documents), one after another or as a batch.',
      records: 'Get Blob for each document downloaded or viewed (to Azure Storage they are the same request), with the bytes sent; large documents can be read in several ranges.', plan: { unit: 'documents', label: 'documents to download' },
      question: 'How fast does the application download or open documents?', metrics: ['download throughput', 'documents and sizes', 'time per read', 'small reads', 'failed reads'],
      op: { records: 'Bytes read from the storage, reads per second and the latency of each read (reads the Windows cache answers never reach the storage)', metrics: ['bytes read', 'reads per second', 'read latency per I/O'] } },
    MODIFY: { title: 'Bulk modify', text: 'The application saves changes to documents that are already stored: new content (an edit or a new version) or new properties.', focus: 'modify', icon: 'edit', example: 'For example editing and saving 10 to 20 documents.',
      todo: 'Open, change and save the test documents through the application (for example 10 to 20), or change their properties: each save replaces a document that is already stored.',
      records: 'Put Blob (or Put Block and Put Block List) on a document that was there before, or Set Blob Metadata or Properties for a change of its properties. With blob versioning on, Azure keeps the previous content as a version.', plan: { unit: 'documents', label: 'documents to modify' },
      question: 'How fast does the application save changes to existing documents?', metrics: ['documents updated', 'time per save, first byte to commit', 'data written', 'property changes', 'versions', 'failed saves'],
      op: { records: 'Files changed (new content; a save through a temporary file counts once, attribute changes alone are not counted) and the bytes written', metrics: ['files changed', 'bytes written', 'write latency per I/O'] } },
    RENAME: { title: 'Bulk rename', text: 'The application renames (or moves) documents.', focus: 'rename', icon: 'rename', example: 'For example renaming 10 documents.',
      todo: 'Rename (or move) the test documents in the application (for example 10).',
      records: 'Blob storage has no rename: Copy Blob to the new name, then Delete Blob of the old one (with a hierarchical namespace, one Rename request). If the application keeps document names in its own database, a rename changes nothing in Azure Storage.', plan: { unit: 'documents', label: 'documents to rename' },
      question: 'How fast does the application rename documents?', metrics: ['documents renamed', 'time per rename, copy to delete', 'how each rename was done', 'failed renames'],
      op: { records: 'Files renamed; on a share, the SMB metadata requests', metrics: ['files renamed', 'SMB metadata requests (on a share)'] } },
    CONCUR: { title: 'Concurrent operations', text: 'Several users upload and retrieve documents through the application at the same time.', focus: 'concurrency', icon: 'entra-users', example: 'For example 2 or 3 users at once, one with a large document.',
      todo: 'Let two or three users upload and retrieve documents through the application at the same time, one of them with a large document.',
      records: 'Requests from several users that overlap in time: the tool counts how many were running at once and whether Azure throttled any.',
      question: 'Does the application hold up when several users work at the same time?', metrics: ['requests in flight', 'throughput under load', 'response time under load', 'throttling'],
      op: { records: 'The peak of I/Os waiting at once (queue length) and the latency under that load', metrics: ['queue length', 'latency under load', 'throughput'] } },
    IOPS: { title: 'Many small operations (IOPS)', text: 'The application makes many small requests: searches, properties, thumbnails, small reads.', focus: 'iops', icon: 'ops', example: 'For example browsing, previews and searches.',
      todo: 'Browse folders, open previews and run searches quickly in the application: many small requests in a short time.',
      records: 'Many small Get Blob, Get Blob Properties and List Blobs requests: the tool counts them per second.',
      question: 'How many requests per second does the application make?', metrics: ['requests per second (peak, p95, average)', 'busiest second', 'share of small requests', 'request time'],
      op: { records: 'I/Os per second: the peak, the average and the average while busy', metrics: ['I/Os per second: peak, average and while busy'] } },
    LAT: { title: 'Response time (latency)', text: 'How long each request of the application takes, typically and at worst.', focus: 'latency', icon: 'stopwatch', example: 'Any use of the application: every request is timed.',
      todo: 'Use the application as usual: every request it makes is timed, so no special action is needed.',
      records: 'The duration of every request (DurationMs) and the part Azure Storage spent processing it (ServerLatencyMs).',
      question: 'How long does each request of the application take?', metrics: ['request time p50, p95 and p99', 'Azure Storage processing time', 'network and transfer share', 'time per operation'],
      op: { records: 'Latency per I/O, reads and writes, typical and peak', metrics: ['read and write latency per I/O', 'typical and peak'] } },
    META: { title: 'Listing, search and properties', text: 'Folder listings, searches and property reads by the application.', focus: 'lookup', icon: 'search', example: 'For example opening folders and reading document properties.',
      todo: 'Open folders, search for documents and view their properties in the application.',
      records: 'List Blobs, Get Blob Properties, Get Blob Metadata and similar requests, each timed.',
      question: 'How quickly do listings, searches and property reads answer?', metrics: ['requests by operation', 'time per request', 'Azure Storage processing time', 'failed requests'],
      op: { records: 'On a share, the SMB metadata requests (open, list, properties) per second', metrics: ['SMB metadata requests per second (on a share)'] } },
    DEL: { title: 'Bulk delete', was: ['Delete and clean-up'], text: 'The application deletes documents.', focus: 'delete', icon: 'delete', example: 'For example removing 10 to 20 test documents.',
      todo: 'Delete the test documents in the application (for example 10 to 20).',
      records: 'Delete Blob for each document removed; the delete that completes a rename counts as part of the rename.', plan: { unit: 'documents', label: 'documents to delete' },
      question: 'How quickly does the application delete documents?', metrics: ['documents deleted', 'time per delete', 'failed deletes'],
      op: { records: 'Files deleted', metrics: ['files deleted'] } },
    MIX: { title: 'Mixed workload', text: 'Normal use of the application: everything it does on the storage account.', focus: 'mixed' },
    OTHER: { title: 'Other activity', text: 'Any activity on the storage account in the window.', focus: 'mixed' }
  };
  // Codes of earlier captures and recorder sessions.
  R.CAP_ALIAS = { TC1: 'UPLOAD', TC2: 'DOWNLOAD', TC3: 'CONCUR' };
  Object.keys(R.CAP_ALIAS).forEach(function (k) { R.TC_CAP[k] = R.TC_CAP[R.CAP_ALIAS[k]]; });
  R.CAP_ORDER = ['UPLOAD', 'DOWNLOAD', 'MODIFY', 'RENAME', 'DEL', 'CONCUR', 'IOPS', 'LAT', 'META', 'MIX', 'OTHER'];
  // The sub-tests an app-driven capture can evaluate, the document operations first; a capture records the ticked ones.
  R.CAP_SUBS = ['UPLOAD', 'DOWNLOAD', 'MODIFY', 'RENAME', 'DEL', 'CONCUR', 'IOPS', 'LAT', 'META'];
  // The sub-tests of the captures that recorded one test code (a mixed workload stood for all of these).
  const CAP_SUBS_V1 = ['UPLOAD', 'DOWNLOAD', 'CONCUR', 'IOPS', 'LAT', 'META', 'DEL'];
  // Earlier captures recorded one test code: one sub-test, or every sub-test of that time for a mixed workload.
  R.capSubTests = function (run) {
    const canon = function (k) { k = String(k || '').toUpperCase(); return R.CAP_ALIAS[k] || k; };
    const ticked = ((run && run.subTests) || []).map(canon);
    const list = R.CAP_SUBS.filter(function (k) { return ticked.indexOf(k) >= 0; });
    if (list.length) return list;
    const tc = canon(run && run.testCase);
    return R.CAP_SUBS.indexOf(tc) >= 0 ? [tc] : R.CAP_SUBS.filter(function (k) { return CAP_SUBS_V1.indexOf(k) >= 0; });
  };
  R.capSubTitle = function (list) {
    if (list.length === 1) return R.TC_CAP[list[0]].title;
    if (list.length === R.CAP_SUBS.length) return 'All activity (' + list.length + ' sub-tests)';
    return list.length <= 3 ? list.map(function (k) { return R.TC_CAP[k].title; }).join(' + ') : list.length + ' sub-tests';
  };
  // The periods a sub-test ran, from its markers ("Bulk upload started" ... "Bulk upload finished", or the sub-test's earlier
  // title); e = null while it runs, s = null for a finish without a start (it ran when the capture began). A start while the
  // sub-test already runs, and a finish after a finished period, are duplicate presses and are left out, so an unmatched
  // marker never stretches a period over the window.
  R.capIntervals = function (markers, k) {
    const titles = [R.TC_CAP[k].title].concat(R.TC_CAP[k].was || []), out = [];
    const is = function (label, what) { return titles.some(function (t) { return label === t + ' ' + what; }); };
    (markers || []).slice().sort(function (a, b) { return Date.parse(a.utc) - Date.parse(b.utc); }).forEach(function (m) {
      const at = Date.parse(m.utc), last = out[out.length - 1];
      if (is(m.label, 'started')) { if (!last || last.e !== null) out.push({ s: at, e: null }); }
      else if (is(m.label, 'finished')) {
        if (last && last.e === null) last.e = at; else if (!out.length) out.push({ s: null, e: at });
      }
    });
    return out;
  };
  // The document operations an application performs, how Azure Storage records each, and the sub-test that measures it.
  R.DOC_OPS = [
    { op: 'Upload', label: 'Upload a document', icon: 'upload', sub: 'UPLOAD', azure: 'Put Blob, or Put Block for each part and Put Block List to save it (Copy Blob for a copy): a document that was not in the storage account before.' },
    { op: 'Read', label: 'Download or view (fetch) a document', icon: 'download', sub: 'DOWNLOAD', azure: 'Get Blob. A download and a view are the same request to Azure Storage: the application decides whether the user saves the content or sees it. Get Blob Properties when only its properties are read.' },
    { op: 'Update', label: 'Update a document (edit or modify)', icon: 'edit', sub: 'MODIFY', azure: 'Put Blob (or Put Block List) on a document that was there before, or Set Blob Metadata or Properties for a change of its properties.' },
    { op: 'Version', label: 'A different version', icon: 'version', sub: 'MODIFY', azure: 'With blob versioning on, each update keeps the previous content as a version. A request on an earlier version or snapshot names it (versionid or snapshot); Snapshot Blob creates a snapshot; Copy Blob from a version restores it.' },
    { op: 'Rename', label: 'Rename a document', icon: 'rename', sub: 'RENAME', azure: 'Blob storage has no rename: Copy Blob to the new name, then Delete Blob of the old one within 15 minutes (one Rename request with a hierarchical namespace).' },
    { op: 'Delete', label: 'Delete a document', icon: 'delete', sub: 'DEL', azure: 'Delete Blob (not the delete that completes a rename, nor a delete of an earlier version).' }
  ];
  // Common application tests and the sub-test that measures each.
  R.DOC_TESTS = [
    ['Bulk upload', 'UPLOAD', 'upload throughput, files and time per file'],
    ['Multiple documents uploaded at once', 'UPLOAD', 'how many uploads ran in parallel, time per file'],
    ['Downloading documents', 'DOWNLOAD', 'time per document'],
    ['Bulk download', 'DOWNLOAD', 'download throughput, documents read'],
    ['Bulk modify', 'MODIFY', 'documents updated, time per save, versions'],
    ['Bulk rename', 'RENAME', 'documents renamed, time per rename'],
    ['Bulk delete', 'DEL', 'documents deleted, time per delete']
  ];
  // "21:25:10": a time of day in the display time zone.
  R.capClock = function (msv) {
    try { return new Intl.DateTimeFormat('en-GB', { timeZone: PL.timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(msv)); }
    catch (e) { return new Date(msv).toISOString().substring(11, 19); }
  };
  // Azure's own services: the storage resource provider (it reads the account settings, for example for the Azure portal)
  // and Microsoft Defender for Cloud (it probes the account). Never the application; new captures leave them out.
  R.azureSvcName = function (userAgent) {
    const ua = String(userAgent || '');
    return /^SRP\//.test(ua) ? 'storage resource provider' : /^MicrosoftDefenderForCloud/.test(ua) ? 'Microsoft Defender for Cloud' : '';
  };
  R.isAzureSvc = function (userAgent) { return !!R.azureSvcName(userAgent); };
  // The kind of request of an Azure Monitor API name, as the analysis classifies log records.
  const UPLOAD_APIS = ['PutBlob', 'PutBlock', 'PutBlockList', 'AppendBlock', 'PutPage', 'PutBlockFromURL', 'PutBlobFromURL', 'CopyBlob', 'CopyBlobFromURL', 'CreatePathFile', 'AppendFile', 'FlushFile'];
  R.capApiKind = function (api) {
    if (UPLOAD_APIS.indexOf(api) >= 0) return 'Upload';
    if (api === 'GetBlob' || api === 'QueryBlobContents' || api === 'ReadFile') return 'Download';
    if (/^(Delete|Undelete)/.test(api)) return 'Delete';
    if (/^(Set|Put|Create|Lease|Acquire|Release|Renew|Break|Change|Abort|Incremental|Seal|Copy|Snapshot|Rename|Flush|Append)/.test(api)) return 'Change';
    return 'Lookup';
  };
  // The kinds of request each sub-test is about (null: every request) and how the report names them.
  const SUB_KINDS = { UPLOAD: ['Upload'], DOWNLOAD: ['Download'], MODIFY: ['Upload', 'Change'], RENAME: ['Upload', 'Delete', 'Change'], META: ['Lookup'], DEL: ['Delete'], CONCUR: null, IOPS: null, LAT: null };
  const SUB_WHAT = { UPLOAD: 'uploads', DOWNLOAD: 'downloads', MODIFY: 'saves or property changes', RENAME: 'copies, renames or deletes', META: 'listing, search or property requests', DEL: 'deletes', CONCUR: 'requests', IOPS: 'requests', LAT: 'requests' };
  // How far back the analysis looks for an earlier request on a document the application saves (the engine's lookback).
  const LOOKBACK_DAYS = 7;

  function n(v) { const x = Number(v); return v === null || v === undefined || v === '' || isNaN(x) ? NaN : x; }
  function ms(v) { return Date.parse(v); }
  function opName(op) { return R.OPS[op] || op; }
  function blobOf(key) { return String(key || '').split('/').slice(3).join('/'); }
  // "docs/a.pdf \u2192 renamed/b.pdf": a rename, without the folders the old and the new name share.
  function renameText(src, dest) {
    const a = blobOf(src).split('/'), b = blobOf(dest).split('/');
    let k = 0;
    while (k < a.length - 1 && k < b.length - 1 && a[k] === b[k]) k++;
    const pre = k ? '\u2026/' : '';
    return src ? pre + a.slice(k).join('/') + ' \u2192 ' + pre + b.slice(k).join('/') : blobOf(dest);
  }
  R.captureRenameText = renameText;
  function sumOf(list, key) { return PL.sum(list, function (r) { return n(r[key]) || 0; }); }
  function appOf(run) { return run.application || 'the application'; }
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  // Busy time of a row of the busy table (older analyses counted every touched slice whole) and requests in flight.
  function busyMs(b) { return b ? (b.BusyMs !== undefined && b.BusyMs !== null ? n(b.BusyMs) : n(b.Slices) * n(b.SliceMs)) : NaN; }
  function flight(v) { v = n(v); return isNaN(v) ? '-' : v >= 10 ? PL.int(v) : PL.num(v, 1); }
  R.captureFlight = flight;
  function uaShort(ua) { const s = String(ua || '').trim(); const m = /^[^\s(]+/.exec(s); return m ? m[0] : s.substring(0, 40); }
  // Azure Monitor transactions per API over the whole metrics range, every response type (null: no metrics attached).
  function metricTxByApi(doc) {
    const series = PL.metricSeries(doc).filter(function (x) { return x.metric === 'Transactions' && x.dims.apiname; });
    if (!series.length) return null;
    const out = {};
    series.forEach(function (x) { out[x.dims.apiname] = (out[x.dims.apiname] || 0) + PL.sum(x.points, function (p) { return p.total || 0; }); });
    return out;
  }

  // The result tables of azure-activity.json as row objects.
  function data(bundle) {
    const act = bundle && bundle.azureActivity;
    if (!act || !act.tables) return null;
    const t = act.tables, rows = function (k) { return PL.tableRows(t[k]); };
    const D = {
      act: act, derived: act.derived || {}, scope: rows('scope')[0] || {}, overview: rows('overview')[0] || {}, ops: rows('operations'),
      minutes: rows('minutes'), series: rows('series'), seconds: rows('seconds'), topSeconds: rows('topSeconds'), callers: rows('callers'),
      errors: rows('errors'), uploads: rows('uploads')[0] || {}, uploadFiles: rows('uploadFiles'), sizes: rows('sizes'), slowest: rows('slowest'),
      containers: rows('containers'), connections: rows('connections'), metricRange: rows('metricRange'), busy: rows('busy'), flight: rows('flight'), blobCounts: rows('blobCounts'),
      kindScope: rows('kindScope'), leftOut: rows('leftOut'), nearby: rows('nearby'), hotBlobs: rows('hotBlobs'), hasScope: !!t.kindScope, hasNearby: !!t.nearby, hasHot: !!t.hotBlobs,
      docOps: rows('docOps'), renames: rows('renames'), hasDocOps: !!t.docOps
    };
    // A row of the document operations: one operation and detail, or the operation as a whole (detail "*").
    D.doc = function (op, detail) { return D.docOps.find(function (r) { return r.Op === op && r.Detail === (detail || '*'); }) || null; };
    D.byKind = PL.groupBy(D.ops, function (o) { return o.Kind; });
    // Time per file: percentiles over the files themselves (PERCENTILE.INC, as in the tool's other reports) whenever every
    // file is in the table, so the tiles, the histogram and the tables agree.
    const durs = D.uploadFiles.map(function (r) { return n(r.DurMs); }).filter(function (v) { return v >= 0; });
    if (D.uploadFiles.length && D.uploadFiles.length >= (n(D.uploads.Files) || 0) && durs.length) {
      const fd = PL.dist(durs);
      D.uploads = Object.assign({}, D.uploads, { Dur50: fd.p50, Dur95: fd.p95, Dur99: fd.p99, DurMax: fd.max, DurAvg: fd.mean });
    }
    D.sec = function (kind) { return D.seconds.find(function (x) { return x.Kind === kind; }) || null; };
    D.busyOf = function (kind) { return D.busy.find(function (x) { return x.Kind === kind; }) || null; };
    D.mainOp = function (kind) { return (D.byKind[kind] || []).slice().sort(function (a, b) { return n(b.Requests) - n(a.Requests); })[0] || null; };
    D.requests = n(D.overview.Requests) || 0;
    // Average requests per second over the seconds with a request, like the peak and p95 (older analyses divided by the
    // span from the first to the last request: one 35 ms request read as 29 per second).
    const sa = D.sec('All');
    if (sa && n(sa.ActiveSeconds) > 0) D.derived = Object.assign({}, D.derived, { opsPerSec: n(sa.Total) / n(sa.ActiveSeconds) });
    return D;
  }
  R.captureData = data;

  function kindTotals(D) {
    const out = {};
    KINDS.forEach(function (k) {
      const list = D.byKind[k] || [];
      if (!list.length) return;
      const req = sumOf(list, 'Requests');
      out[k] = {
        requests: req, failed: sumOf(list, 'Failed'), bytesIn: sumOf(list, 'BytesIn'), bytesOut: sumOf(list, 'BytesOut'), busyMs: sumOf(list, 'BusyMs'),
        e2eAvg: req ? PL.sum(list, function (o) { return n(o.E2EAvg) * n(o.Requests) || 0; }) / req : NaN,
        srvAvg: req ? PL.sum(list, function (o) { return n(o.SrvAvg) * n(o.Requests) || 0; }) / req : NaN
      };
    });
    return out;
  }

  // Share of the request time Azure Storage spent processing (ServerLatencyMs) against the rest of DurationMs: moving
  // the request and the response between the storage front end and the application.
  function pace(D) {
    const data = D.ops.filter(function (o) { return o.Kind === 'Upload' || o.Kind === 'Download'; });
    const list = data.length ? data : D.ops;
    let e = 0, s = 0, req = 0;
    list.forEach(function (o) { const r = n(o.Requests) || 0, ea = n(o.E2EAvg), sa = n(o.SrvAvg); if (!(ea >= 0) || !(sa >= 0)) return; e += ea * r; s += Math.min(sa, ea) * r; req += r; });
    if (!(e > 0)) return null;
    return { serverPct: 100 * s / e, outsidePct: 100 * (e - s) / e, serverMean: s / req, e2eMean: e / req, data: data.length > 0 };
  }

  function errorClass(r) {
    const c = n(r.StatusCode), mt = String(r.MetricResponseType || '');
    if (/Throttl|ServerBusy/i.test(mt) || c === 503) return 'throttled';
    if (c >= 500 || /ServerTimeout|ServerOther/i.test(mt)) return 'server';
    if (c === 401 || c === 403 || /Authori[sz]ation|Authentication/i.test(mt)) return 'auth';
    if (isNaN(c) || /Network/i.test(mt)) return 'network';
    if (c >= 400 || /Client/i.test(mt)) return 'client';
    return 'other';
  }
  const ERR_TEXT = {
    throttled: 'throttled by Azure Storage (HTTP 503 Server Busy or a throttling response)', server: 'server errors or timeouts (HTTP 500 and similar)',
    auth: 'refused for authentication or authorisation (HTTP 401/403)', network: 'interrupted before completion (no HTTP status)',
    client: 'answered with a client-side status (for example 404 Not Found or 409 Conflict)', other: 'not counted as a success by Azure Monitor'
  };
  function errorSummary(D) {
    const s = { throttled: 0, server: 0, auth: 0, network: 0, client: 0, other: 0, total: 0, rows: [] };
    (D.errors || []).forEach(function (r) { const k = errorClass(r), c = n(r.Requests) || 0; s[k] += c; s.total += c; s.rows.push(r); });
    return s;
  }

  // Are the logs complete? Every caller's log records per operation over the Azure Monitor query range against the
  // transactions Azure Monitor counted in the same minutes.
  function evidence(bundle, D) {
    const act = bundle.azureActivity || {};
    const e = { settled: !!act.settled, ops: [], logs: 0, metrics: 0, coverage: NaN, missing: [], fetchedUtc: act.fetchedUtc };
    const logsByOp = {};
    (D ? D.metricRange : []).forEach(function (r) { logsByOp[r.OperationName] = n(r.Requests) || 0; e.logs += n(r.Requests) || 0; });
    const byApi = metricTxByApi(bundle.azureMetrics) || {};
    Object.keys(byApi).forEach(function (k) { if (!byApi[k]) delete byApi[k]; });
    const apis = Object.keys(byApi);
    if (apis.length) {
      e.hasMetrics = true;
      Object.keys(Object.assign({}, byApi, logsByOp)).forEach(function (op) {
        const m = byApi[op] || 0, l = logsByOp[op] || 0;
        e.metrics += m;
        e.ops.push({ op: op, metrics: m, logs: l });
        if (m > l + Math.max(2, 0.02 * m)) e.missing.push(op);
      });
      e.ops.sort(function (a, b) { return b.metrics - a.metrics || b.logs - a.logs; });
      e.coverage = e.metrics > 0 ? e.logs / e.metrics : NaN;
    }
    e.complete = e.settled && !e.missing.length;
    return e;
  }

  function peakRate(D, key, act) {
    const bin = (act && act.binSec) || 1, w = Math.max(1, Math.round(5 / bin));
    const vals = D.series.map(function (r) { return n(r[key]) || 0; });
    let best = 0, sum = 0;
    vals.forEach(function (v, i) { sum += v; if (i >= w) sum -= vals[i - w]; best = Math.max(best, sum); });
    return { mibps: best / (w * bin) / PL.MiB, seconds: w * bin };
  }

  // Upload or download throughput: documents (successful transfers of 64 KiB or more) when the analysis has them, so small
  // requests in the same window do not dilute the rate; analyses made before that: every transfer of the kind.
  function rateOf(dv, k) {
    const r = dv && dv[k];
    if (!r || !(r.bytes > 0)) return null;
    const doc = r.docs;
    return doc && doc.mibps > 0 ? { mibps: doc.mibps, bytes: doc.bytes, busyMs: doc.busyMs, requests: doc.requests, peak: doc.peakInFlight, docs: true, all: r }
      : { mibps: r.mibps, bytes: r.bytes, busyMs: r.busyMs || r.spanMs, requests: r.requests, peak: r.peakInFlight, docs: false, all: r };
  }
  R.captureRate = rateOf;

  // A run-like view of a capture for the comparison report: directions, operations and errors.
  R.captureDerive = function (bundle) {
    const D = data(bundle) || { derived: {}, ops: [], uploads: {}, callers: [], busy: [] };
    const dv = D.derived || {}, run = bundle.run;
    const dirs = [];
    const up = D.uploads || {};
    if (dv.upload && dv.upload.bytes > 0) dirs.push({ direction: 'upload', mibps: rateOf(dv, 'upload').mibps, bytes: dv.upload.bytes, ok: n(up.CommittedFiles) || 0, fileMs: n(up.Files) > 0 ? { p50: n(up.Dur50), p95: n(up.Dur95), max: n(up.DurMax) } : null });
    const g = (D.ops || []).find(function (o) { return o.OperationName === 'GetBlob'; });
    if (dv.download && dv.download.bytes > 0) dirs.push({ direction: 'download', mibps: rateOf(dv, 'download').mibps, bytes: dv.download.bytes, ok: g ? n(g.Requests) - n(g.Failed) : 0, fileMs: g ? { p50: n(g.E2E50), p95: n(g.E2E95), max: n(g.E2EMax) } : null });
    const operations = (D.ops || []).map(function (o) {
      const span = ms(o.Last) - ms(o.First);
      return { op: o.OperationName, n: n(o.Requests), ms: { p50: n(o.E2E50), p95: n(o.E2E95), p99: n(o.E2E99) }, perSec: span > 0 ? n(o.Requests) / (span / 1000) : NaN };
    });
    const ips = Array.from(new Set((D.callers || []).map(function (c) { return c.Ip; }).filter(Boolean))).slice(0, 3);
    const t0 = ms(run.startUtc);
    return {
      isFs: false, capture: true, dirs: dirs, files: [], ops: [], samples: [], measured: [], opsByType: {}, fingerprint: null,
      windows: [{ iter: 1, t0: 0, t1: run.durationMs, startUtc: run.startUtc, endUtc: run.endUtc }], t0: t0, abs: function (x) { return t0 + x; },
      stats: { operations: operations, requestErrors: dv.failed || 0, retries: NaN, filesFailed: 0, throttled: dv.throttled || 0, requests: dv.requests || 0 },
      clientLabel: appOf(run) + (ips.length ? ' (' + ips.join(', ') + ')' : ''),
      concLabel: dv.peakInFlight ? 'application: up to ' + flight(dv.peakInFlight) + ' in flight' : 'application'
    };
  };

  // ---------------------------------------------------------------- one sub-test's own periods (the comparison)
  // What the application did on Azure in the periods of one sub-test (its Start-Finish markers, absolute UTC ms): the items
  // it completed, the data it moved, the time per item at the storage front end and the peak rates. From the request rows
  // saved with the analysis (azure-logs.json) when they hold every request of the window, otherwise from the per-second
  // series, the upload files and the renames, which give fewer figures. A request belongs to a period by its completion
  // time (TimeGenerated), from half a second before the Start to a second and a half after the Finish. Null before the
  // analysis.
  const COMMIT_APIS = ['PutBlob', 'PutBlockList', 'PutBlobFromURL', 'CopyBlob', 'CopyBlobFromURL', 'FlushFile'];
  const PERIOD_ITEMS = { UPLOAD: 'files saved', DOWNLOAD: 'documents read', MODIFY: 'documents saved', RENAME: 'documents renamed', DEL: 'documents deleted', META: 'listing and property requests', CONCUR: 'requests', IOPS: 'requests', LAT: 'requests' };
  R.capturePeriod = function (bundle, k, ivs) {
    const D = data(bundle);
    if (!D) return null;
    const inP = function (t) { return ivs.some(function (iv) { return t >= iv[0] - 500 && t <= iv[1] + 1500; }); };
    const okStatus = function (r) { const c = n(r.StatusCode); return c >= 200 && c < 400; };
    const pick = function (list, f) { const d = PL.dist(list.map(f).filter(function (v) { return v >= 0; })); return d ? { p50: d.p50, p95: d.p95, n: d.n } : null; };
    const all = PL.logRows(bundle.azureLogs);
    const out = { source: all.length && all.length >= D.requests ? 'rows' : 'tables', itemWord: PERIOD_ITEMS[k], items: NaN, bytes: NaN, dir: null, time: null, peakPerSec: NaN, peakInFlight: NaN, requests: NaN, failed: NaN };
    // Uploads saved in the periods, from the per-file table (first byte to commit): time per file or save.
    const files = D.uploadFiles.filter(function (f) { const c = f.Committed; return !(c === false || c === 0 || /^(false|0)$/i.test(String(c))) && inP(ms(f.End)); });
    const fileTime = function (unit) { const t = pick(files, function (f) { return n(f.DurMs); }); if (t) t.unit = unit; return t; };
    if (k === 'RENAME') {
      const rn = D.renames.filter(function (r) { return inP(ms(r.End)); });
      out.items = rn.length;
      out.time = pick(rn, function (r) { return n(r.DurMs); });
      if (out.time) out.time.unit = 'per rename, copy to delete';
      if (out.source === 'tables') return out;
    }
    if (out.source === 'rows') {
      const rows = all.map(function (r) { return { t: ms(r.TimeGenerated), op: r.OperationName, kind: R.capApiKind(r.OperationName), ok: okStatus(r), dur: n(r.DurationMs), bin: n(r.RequestBodySize) || 0, bout: n(r.ResponseBodySize) || 0, key: r.ObjectKey }; })
        .filter(function (r) { return inP(r.t); });
      const kinds = SUB_KINDS[k], mine = kinds ? rows.filter(function (r) { return kinds.indexOf(r.kind) >= 0; }) : rows;
      out.requests = mine.length;
      out.failed = mine.filter(function (r) { return !r.ok; }).length;
      const distinct = function (list) { return Object.keys(list.reduce(function (m, r) { if (r.key) m[r.key] = 1; return m; }, {})).length; };
      const per = function (list, unit) { const t = pick(list, function (r) { return r.dur; }); if (t) t.unit = unit; return t; };
      const sum = function (list, key) { return PL.sum(list, function (r) { return r[key]; }); };
      const up = rows.filter(function (r) { return r.kind === 'Upload' && r.ok; });
      if (k === 'UPLOAD') {
        out.items = up.filter(function (r) { return COMMIT_APIS.indexOf(r.op) >= 0; }).length;
        out.bytes = sum(up, 'bin'); out.dir = 'write';
        out.time = fileTime('per file, first byte to commit') || per(up.filter(function (r) { return COMMIT_APIS.indexOf(r.op) >= 0; }), 'per upload request');
      } else if (k === 'DOWNLOAD') {
        const rd = rows.filter(function (r) { return r.kind === 'Download' && r.ok; });
        out.items = distinct(rd); out.bytes = sum(rd, 'bout'); out.dir = 'read';
        out.time = per(rd, 'per read request');
      } else if (k === 'MODIFY') {
        // Content saves only, as on-premises storage counts changes there: a property or metadata change alone is no new content.
        const w = rows.filter(function (r) { return r.ok && r.kind === 'Upload' && COMMIT_APIS.indexOf(r.op) >= 0; });
        out.items = distinct(w); out.bytes = sum(up, 'bin'); out.dir = 'write';
        out.time = fileTime('per save, first byte to commit') || per(w, 'per save request');
      } else if (k === 'DEL') {
        const dl = rows.filter(function (r) { return r.kind === 'Delete' && r.ok; });
        out.items = distinct(dl);
        out.time = per(dl, 'per delete request');
      } else if (k === 'META') {
        out.items = mine.length;
        out.time = per(mine, 'per request');
      } else if (k !== 'RENAME') {
        out.items = rows.length; out.bytes = sum(rows, 'bin') + sum(rows, 'bout'); out.dir = 'both';
        out.time = per(rows, 'per request');
      }
      if (k === 'CONCUR' || k === 'IOPS' || k === 'LAT') {
        const bySec = {};
        rows.forEach(function (r) { const s = Math.floor(r.t / 1000); bySec[s] = (bySec[s] || 0) + 1; });
        out.peakPerSec = Object.keys(bySec).reduce(function (m, s) { return Math.max(m, bySec[s]); }, 0);
        // Requests running at once: each from its start (completion minus duration) to its completion.
        const ev = [];
        rows.forEach(function (r) { if (r.dur >= 0) { ev.push([r.t - r.dur, 1]); ev.push([r.t, -1]); } });
        ev.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
        let cur = 0, peak = 0;
        ev.forEach(function (e) { cur += e[1]; if (cur > peak) peak = cur; });
        out.peakInFlight = peak;
      }
      return out;
    }
    // Fewer figures: the per-second series by kind, the upload files.
    const bins = D.series.filter(function (r) { return inP(ms(r.T)); });
    const col = function (c) { return PL.sum(bins, function (r) { return n(r[c]) || 0; }); };
    out.requests = col('Requests'); out.failed = col('Failed');
    if (k === 'UPLOAD' || k === 'MODIFY') { out.items = files.length; out.bytes = col('BytesIn'); out.dir = 'write'; out.time = fileTime(k === 'UPLOAD' ? 'per file, first byte to commit' : 'per save, first byte to commit'); }
    else if (k === 'DOWNLOAD') { out.bytes = col('BytesOut'); out.dir = 'read'; }
    else if (k === 'META') out.items = col('Lookups');
    else if (k === 'CONCUR' || k === 'IOPS' || k === 'LAT') { out.items = out.requests; out.bytes = col('BytesIn') + col('BytesOut'); out.dir = 'both'; out.peakPerSec = bins.reduce(function (m, r) { return Math.max(m, n(r.Requests) || 0); }, 0); }
    return out;
  };
  // An analysis is final once the logs have settled (20 minutes after the window).
  R.captureSettled = function (bundle) { return !!(bundle && bundle.azureActivity && bundle.azureActivity.settled); };

  // ---------------------------------------------------------------- assessment
  // Why the application has no request of a kind in the window (kinds = null: any request). The analysis lists every request
  // of the window by kind with the reason it was left out (this tool, Azure's own services, the filter) and the requests the
  // filter counts in the hour before and after the window; Azure Monitor counts every request to the account, whatever the
  // logs hold. Analyses made before those tables fall back to Azure Monitor and the log totals.
  function absence(bundle, D, ev, kinds) {
    const run = bundle.run, t0 = ms(run.startUtc), t1 = ms(run.endUtc), doc = bundle.azureMetrics;
    const has = function (k) { return !kinds || kinds.indexOf(k) >= 0; };
    const total = function (rows, test) { return PL.sum(rows.filter(test), function (r) { return n(r.Requests) || 0; }); };
    const ab = { tool: 0, azure: 0, filter: 0, scoped: !!(D && D.hasScope), near: !!(D && D.hasNearby), before: null, after: null, metrics: NaN, logs: 0, apis: [], fresh: false, from: NaN, to: NaN };
    if (D) {
      ab.tool = total(D.kindScope, function (r) { return has(r.Kind) && r.Reason === 'Tool'; });
      ab.azure = total(D.kindScope, function (r) { return has(r.Kind) && r.Reason === 'Azure'; });
      ab.filter = total(D.kindScope, function (r) { return has(r.Kind) && r.Reason === 'Filter'; });
      // Captures saved before Azure's own requests were left out counted them for the application.
      if (D.azureOnly) ab.azure += D.hasScope ? total(D.kindScope, function (r) { return has(r.Kind) && r.Reason === 'Counted'; }) : total(D.ops, function (o) { return has(o.Kind); });
      ['Before', 'After'].forEach(function (side) {
        const rows = D.nearby.filter(function (r) { return has(r.Kind) && r.Side === side; });
        if (!rows.length) return;
        const top = rows.slice().sort(function (a, b) { return n(b.Requests) - n(a.Requests); })[0];
        ab[side === 'Before' ? 'before' : 'after'] = { requests: total(rows, function () { return true; }), first: Math.min.apply(null, rows.map(function (r) { return ms(r.First); })), last: Math.max.apply(null, rows.map(function (r) { return ms(r.Last); })), example: String(top.Example || '').trim() };
      });
      ab.logs = total(D.metricRange, function (r) { return has(R.capApiKind(r.OperationName)); });
    }
    const byApi = metricTxByApi(doc);
    if (byApi) {
      ab.metrics = 0;
      Object.keys(byApi).forEach(function (api) { if (byApi[api] > 0 && has(R.capApiKind(api))) { ab.metrics += byApi[api]; ab.apis.push(opName(api) + ' ' + PL.int(byApi[api])); } });
      ab.from = ms(doc.from); ab.to = ms(doc.to);
      // Azure Monitor publishes each minute within about 3 minutes: read 5 minutes after the window, it holds all of it.
      ab.fresh = ms(doc.fetchedUtc) - t1 >= 5 * 60000;
    }
    const close = function (x, before) { return !!x && (before ? t0 - x.last : x.first - t1) <= 5 * 60000; };
    ab.state = ab.filter > 0 ? 'filter'
      : close(ab.before, true) || close(ab.after, false) ? 'outside'
      : ab.metrics > ab.logs + Math.max(2, 0.02 * ab.metrics) ? (ev.settled ? 'nolog' : 'pending')
      : ev.settled || (ab.fresh && ab.metrics === 0) ? 'notrun' : 'pending';
    return ab;
  }

  // Blob versioning and the hierarchical namespace of the account, from the settings read with the Azure Monitor metrics
  // (null: not read).
  function versioningOf(bundle) {
    const svc = (bundle.azureResource && bundle.azureResource.blobService) || (bundle.azureMetrics && bundle.azureMetrics.blobService), p = svc && svc.properties;
    return p ? !!p.isVersioningEnabled : null;
  }
  function hnsOf(bundle) {
    const a = (bundle.azureResource && bundle.azureResource.account) || (bundle.azureMetrics && bundle.azureMetrics.account), p = a && a.properties;
    return p ? !!p.isHnsEnabled : null;
  }
  R.captureVersioning = versioningOf;

  R.captureAssess = function (bundle) {
    const run = bundle.run, D = data(bundle), plan = run.plan || {}, tgt = plan.targets || {};
    const info = R.tcInfo(run), focus = info.focus || 'mixed', app = appOf(run), App = cap(app);
    const act = bundle.azureActivity;
    const A = { run: run, bundle: bundle, D: D, kind: 'capture', cards: [], points: [], recs: [], targets: [], focus: focus, subTests: R.capSubTests(run), subResults: [] };
    const rec = function (tone, text) { A.recs.push([tone, text]); };
    const ev = A.evidence = evidence(bundle, D);
    const winText = PL.local(run.startUtc) + ' to ' + PL.local(run.endUtc) + ' (' + PL.dur(run.durationMs) + ')';
    const acct = (run.target && run.target.accountName) || '';
    const dv = (D && D.derived) || {}, up = (D && D.uploads) || {};
    const t0ms = ms(run.startUtc), t1ms = ms(run.endUtc), filt = run.filter || {};
    // When the sub-tests ran (their markers) and how many files or documents were planned, against what Azure logged.
    const loggedCount = function (k) {
      const has = D && D.hasDocOps;
      if (k === 'UPLOAD') return n(up.CommittedFiles) || 0;
      if (k === 'DOWNLOAD') return dv.documentsRead !== undefined ? n(dv.documentsRead) : NaN;
      if (k === 'MODIFY') return dv.documentsUpdated !== undefined ? n(dv.documentsUpdated) : has ? 0 : NaN;
      if (k === 'RENAME') return dv.documentsRenamed !== undefined ? n(dv.documentsRenamed) : has ? 0 : NaN;
      if (k === 'DEL') return dv.documentsDeleted !== undefined ? n(dv.documentsDeleted) : has ? 0 : dv.blobsDeleted !== undefined ? n(dv.blobsDeleted) : NaN;
      return NaN;
    };
    const withPlan = function (r) {
      const k = r.id, t = R.TC_CAP[k], ivs = R.capIntervals(run.markers, k), p = n((run.planned || {})[k]);
      if (ivs.length) r.lines.push(['Marked', ivs.map(function (iv) { const a = iv.s === null ? t0ms : iv.s, b = iv.e === null ? t1ms : iv.e; return PL.utc(new Date(a).toISOString()).substring(11, 19) + ' to ' + PL.utc(new Date(b).toISOString()).substring(11) + ' (' + PL.dur(b - a) + ')'; }).join('; ')]);
      if (t.plan && p > 0) {
        const got = loggedCount(k);
        if (isNaN(got)) r.lines.push(['Planned', PL.int(p) + ' ' + t.plan.unit]);
        else {
          r.lines.push(['Planned', PL.int(p) + ' ' + t.plan.unit + ': ' + PL.int(got) + ' logged (' + PL.pct(100 * got / p, 0) + ')' + (ev.settled ? '' : ', logs still arriving')]);
          if (ev.settled && got < p) rec('warn', t.title + ': Azure logged ' + PL.int(got) + ' of the ' + PL.int(p) + ' planned ' + t.plan.unit + '. Check that ' + app + ' finished them all inside the window and that the filter matches its requests.');
          else if (ev.settled && got > p) rec('info', t.title + ': Azure logged ' + PL.int(got) + ' ' + t.plan.unit + ', more than the ' + PL.int(p) + ' planned: other users, retries or earlier test data may be included.');
        }
      }
      return r;
    };
    // A sub-test without a request from the application: why, with the evidence from the logs and Azure Monitor (absence()).
    // quiet: the verdict gives the recommendations instead (nothing from the application in the whole window).
    const absentResult = function (k, res, quiet) {
      const ab = absence(bundle, D, ev, SUB_KINDS[k]), t = R.TC_CAP[k], what = SUB_WHAT[k];
      const range = isNaN(ab.from) ? '' : R.capClock(ab.from).substring(0, 5) + ' to ' + R.capClock(ab.to).substring(0, 5);
      const ago = function (x, before) { return PL.dur(before ? t0ms - x.last : x.first - t1ms) + (before ? ' before the start' : ' after the stop'); };
      const side = function (x, before) { return PL.int(x.requests) + ' from ' + R.capClock(x.first) + ' to ' + R.capClock(x.last) + ', ' + ago(x, before); };
      const left = [ab.tool ? PL.int(ab.tool) + ' by this tool' : '', ab.azure ? PL.int(ab.azure) + ' by Azure itself' : ''].filter(Boolean).join(' and ');
      const marked = R.capIntervals(run.markers, k).length > 0;
      Object.assign(res, { seen: false, section: '', state: ab.state, absence: ab });
      if (ab.state === 'filter') {
        const who = (D.leftOut || []).filter(function (r) { return !SUB_KINDS[k] || SUB_KINDS[k].some(function (x) { return String(r.Kinds || '').indexOf(x) >= 0; }); }).slice(0, 3).map(function (r) { return [r.Ip, uaShort(r.UserAgent)].filter(Boolean).join(' '); });
        Object.assign(res, { value: 'Left out by the filter', chip: { text: 'Filtered out', cls: 'r-fair' },
          meaning: 'Azure logged ' + PL.int(ab.filter) + ' ' + what + ' on ' + acct + ' in this window, but none matched the filter (' + (filt.text || 'every caller') + ')' + (who.length ? '; they came from ' + who.join('; ') : '') + '. If ' + app + ' made them, change the filter and analyse the capture again.' });
        res.lines.push(['In the window', PL.int(ab.filter) + ' left out by the filter']);
        if (who.length) res.lines.push(['Callers', who.join('; ')]);
        if (!quiet) rec('warn', t.title + ': Azure logged ' + PL.int(ab.filter) + ' ' + what + ' in the window from callers the filter leaves out' + (who.length ? ' (' + who.join('; ') + ')' : '') + '. If ' + app + ' made them, change the filter and analyse again.');
      } else if (ab.state === 'outside') {
        const afterFirst = ab.after && (!ab.before || ab.after.first - t1ms <= t0ms - ab.before.last), x = afterFirst ? ab.after : ab.before;
        Object.assign(res, { value: 'Outside the window', chip: { text: 'Outside the window', cls: 'r-fair' },
          meaning: 'No ' + what + ' from ' + app + ' inside the window, but Azure logged ' + PL.int(x.requests) + (afterFirst ? ' starting ' : ' ending ') + ago(x, !afterFirst) + ', from ' + x.example + ': the test ran, but outside the capture window.' });
        if (ab.before) res.lines.push(['Before the start', side(ab.before, true)]);
        if (ab.after) res.lines.push(['After the stop', side(ab.after, false)]);
        if (!quiet) rec('warn', t.title + ': ' + app + '\'s ' + what + ' were logged outside the window. Analyse that period with "Capture a past window", or keep the capture running until ' + app + ' has finished, background work included.');
      } else if (ab.state === 'nolog') {
        Object.assign(res, { value: 'Not in the logs', chip: { text: 'Logs incomplete', cls: 'r-poor' },
          meaning: 'Azure Monitor counted ' + PL.int(ab.metrics) + ' ' + what + ' on ' + acct + ' from ' + range + ' (' + ab.apis.slice(0, 4).join(', ') + '), but the request logs hold only ' + PL.int(ab.logs) + ': the requests happened, but their log records are missing, so the tool cannot tell who made them or measure them.' });
        res.lines.push(['Azure Monitor', PL.int(ab.metrics) + ', ' + range], ['Request logs', PL.int(ab.logs) + ', every caller']);
        if (!quiet) rec('bad', t.title + ': Azure Monitor counted ' + what + ' that are not in the request logs. Check the diagnostic setting of the blob service: StorageRead, StorageWrite and StorageDelete must go to this workspace.');
      } else if (ab.state === 'pending') {
        Object.assign(res, { value: 'Not seen yet', chip: { text: 'Not seen yet', cls: 'r-na' },
          meaning: 'Azure has not logged any ' + what + ' from ' + app + ' in this window yet' + (ab.metrics > ab.logs ? ', but Azure Monitor already counted ' + PL.int(ab.metrics) + ' on the account: their log records are probably still arriving' : '') + '. The tool reads the logs again automatically until they have settled, 20 minutes after the window.' });
      } else {
        const why = [ab.scoped || left ? (left ? 'the only ' + what + ' in the window were ' + left + ', which never count as ' + app : 'the request logs hold none in the window from any caller') : 'the request logs hold none from ' + app + ' in the window'];
        if (!isNaN(ab.metrics)) why.push(ab.metrics === 0 ? 'Azure Monitor, which counts every request to the account whatever the logs hold, counted none from ' + range : 'Azure Monitor counted ' + PL.int(ab.metrics) + ' from ' + range + ' (every caller, this tool and Azure included) and the logs hold all of them');
        if (ab.near) why.push(ab.before || ab.after ? 'the nearest ' + what + ' the filter counts came ' + [ab.before ? ago(ab.before, true) : '', ab.after ? ago(ab.after, false) : ''].filter(Boolean).join(' and ') + ', from ' + (ab.after || ab.before).example : 'none came in the hour before or after it either');
        Object.assign(res, { value: 'Not carried out', chip: { text: 'Not carried out', cls: 'r-na' },
          meaning: 'No ' + what + ' from ' + app + ' reached ' + acct + ' while the capture ran: ' + why.join('; ') + '.' + (marked ? ' Its Start was pressed, so ' + app + ' may be using another storage account: check the account it is configured for.' : '') });
        res.lines.push(['In the window', 'none from ' + app + (left ? ' (' + left + ')' : ab.scoped ? ' or any other caller' : '')]);
        if (!isNaN(ab.metrics)) res.lines.push(['Azure Monitor', (ab.metrics === 0 ? 'none' : PL.int(ab.metrics) + ', all in the logs') + ', ' + range]);
        if (ab.near) res.lines.push(['Hour before and after', ab.before || ab.after ? [ab.before ? side(ab.before, true) : '', ab.after ? side(ab.after, false) : ''].filter(Boolean).join('; ') : 'none']);
        if (!quiet) rec('warn', 'The sub-test "' + t.title + '" was ticked but not carried out in this window: no ' + what + ' from ' + app + ' reached the account' + (ab.metrics === 0 ? ' (Azure Monitor counted none)' : '') + '. Run it while a capture runs, or untick it.' + (marked ? ' Its Start was pressed: check that ' + app + ' uses ' + acct + '.' : ''));
      }
      if (k === 'RENAME' && ab.state === 'notrun') res.meaning += ' If ' + app + ' keeps document names in its own database, renaming a document changes nothing in Azure Storage, so nothing is logged for it.';
      return res;
    };
    // Older analyses counted Azure's own services as the application's requests.
    if (D && D.requests > 0 && (D.callers || []).length && D.callers.every(function (c) { return R.isAzureSvc(c.UserAgent); })) D.azureOnly = true;
    if (!D || !(D.requests > 0) || D.azureOnly) {
      const waiting = !act;
      if (waiting || act.tableMissing || !D) {
        A.verdict = {
          tone: 'warn', label: waiting ? 'Waiting for Azure' : 'No request logs',
          title: waiting ? 'Waiting for the Azure request logs' : 'The workspace has no blob request logs',
          text: waiting ? 'The window ' + winText + ' is saved. Azure Storage writes its request logs to Log Analytics a few minutes after each request (usually 2 to 15 minutes); the tool reads them and analyses the window automatically while it is open.'
            : 'The Log Analytics workspace has no StorageBlobLogs table, so no blob request logs have ever arrived there. A diagnostic setting on the blob service of ' + acct + ' must send StorageRead, StorageWrite and StorageDelete to this workspace.'
        };
        if (waiting) rec('info', 'Keep the tool open: the analysis runs about 3, 7, 13 and 21 minutes after the end of the window. Use "Analyse now" to read the logs at any time.');
        else rec('bad', 'Ask your Azure team to send the blob logs of ' + acct + ' to Log Analytics (Azure monitoring set-up, step 4), then repeat the test: requests made before that are not logged.');
        return A;
      }
      A.noActivity = true;
      A.subResults = A.subTests.map(function (k) { const t = R.TC_CAP[k]; return withPlan(absentResult(k, { id: k, title: t.title, icon: t.icon, lines: [] }, true)); });
      const any = function (s) { return A.subResults.some(function (r) { return r.state === s; }); };
      const sc = D.scope || {}, all = n(sc.All) || 0, toolN = n(sc.Tool) || 0, azN = D.azureOnly ? D.requests : n(sc.Azure) || 0, otherN = Math.max(0, all - toolN - azN);
      const azNames = D.azureOnly ? Array.from(new Set(D.callers.map(function (c) { return R.azureSvcName(c.UserAgent); }))).join(' and ') : '';
      const seenText = all ? 'The only request' + (all === 1 ? '' : 's') + ' Azure logged on ' + acct + ' in the window ' + (all === 1 ? 'was' : 'were') + ' ' + [toolN ? PL.int(toolN) + ' by this tool' : '', azN ? PL.int(azN) + ' by Azure itself' + (azNames ? ' (its ' + azNames + ')' : '') : '', otherN ? PL.int(otherN) + ' by callers the filter leaves out' : ''].filter(Boolean).join(', ') + '.' : 'Azure logged no request at all on ' + acct + ' in the window.';
      const data3 = absence(bundle, D, ev, ['Upload', 'Download', 'Delete']);
      const marks = (run.markers || []).length;
      let v;
      if (any('filter')) v = { label: 'Filtered out', title: App + '\'s requests may be left out by the filter', text: 'Azure Storage logged requests on ' + acct + ' in the window ' + winText + ' that the filter (' + (filt.text || 'every caller') + ') leaves out, and none that it counts. "Results by sub-test" names the callers.' };
      else if (any('outside')) v = { label: 'Outside the window', title: 'The test ran outside the capture window', text: 'Azure Storage logged no request from ' + app + ' on ' + acct + ' in the window ' + winText + ', but it did shortly before the start or after the stop: the window did not cover the test. "Results by sub-test" gives the times.' };
      else if (any('nolog')) v = { label: 'Logs incomplete', title: 'Requests are missing from the request logs', text: 'Azure Monitor counted requests on ' + acct + ' around the window ' + winText + ' that the request logs do not hold, so the tool cannot tell whether ' + app + ' made them. ' + seenText };
      else if (any('pending')) v = { label: 'Waiting for Azure', title: 'Nothing from ' + app + ' logged yet', text: 'Azure Storage has logged no request from ' + app + ' on ' + acct + ' in the window ' + winText + ' so far. ' + seenText + ' The tool reads the logs again automatically until they have settled, 20 minutes after the window.' };
      else v = { label: 'Not carried out', title: 'No test was carried out in this window', text: 'Azure Storage logged no request from ' + app + ' on ' + acct + ' in the window ' + winText + '. ' + seenText + (data3.metrics === 0 ? ' Azure Monitor, which counts every request to the account, counted no upload, download or delete either.' : '') + ' None of the ' + PL.int(A.subTests.length) + ' ticked sub-test' + (A.subTests.length === 1 ? ' was' : 's was') + ' carried out while the capture ran' + (marks ? '' : ', and none was started with its Start button') + '. In an app-driven test ' + app + ' does the work; this tool only reads what Azure records and never uploads, downloads or deletes anything itself.' };
      A.verdict = Object.assign({ tone: 'warn' }, v);
      if (any('filter')) rec('warn', 'Check the filter: the caller IP address of the application server as Azure sees it (a private address with a private endpoint, otherwise the public or NAT address), the user agent text, and the container; then analyse the capture again.');
      if (any('outside')) rec('warn', 'Analyse the period of the test with "Capture a past window" (the sub-test cards give the times), or start the capture before the test and press Stop only after ' + app + ' has finished, background work included.');
      if (any('nolog')) rec('bad', 'Check the diagnostic setting of the blob service of ' + acct + ': StorageRead, StorageWrite and StorageDelete must go to this workspace.');
      if (any('pending')) rec('info', 'Keep the tool open: the analysis runs about 3, 7, 13 and 21 minutes after the end of the window.');
      if (any('notrun')) {
        rec('warn', 'Run the tests in ' + app + ' while a capture runs: press Start on the sub-test, do it in ' + app + ', press Finish, and wait until the live view shows its requests (about 1 to 2 minutes later) before pressing Stop.');
        if (marks) rec('warn', 'Sub-tests were started, but no request from ' + app + ' reached ' + acct + ': check that ' + app + ' uses this storage account.');
        rec('info', 'Use "Find activity" on the capture page to see when the account was busy, and who called it.');
      }
      return A;
    }
    const tot = kindTotals(D), errs = A.errors = errorSummary(D), pc = A.pace = pace(D);
    const pushTarget = function (name, target, actual, met) { A.targets.push({ name: name, target: target, actual: actual, met: met }); };

    const rateCard = function (k, label, word, target) {
      const r = rateOf(dv, k);
      if (!r) return;
      let level = 'na', why = 'Add a ' + word + ' throughput target in Settings to rate it.';
      if (target) {
        level = X.rateRatio(r.mibps / target);
        why = PL.pct(100 * r.mibps / target, 0) + ' of the ' + PL.mibps(target) + ' target.';
        pushTarget(cap(word) + ' throughput', 'at least ' + PL.mibps(target), PL.mibps(r.mibps), r.mibps >= target);
      }
      A.cards.push({ label: label, icon: 'gauge', value: PL.mibps(r.mibps), sub: PL.bytes(r.bytes) + ' in ' + PL.dur(r.busyMs) + (r.docs ? ' \u00b7 ' + PL.int(r.requests) + ' documents' : ' with ' + word + 's running'), rating: level,
        why: why + (r.docs ? ' Documents (successful ' + word + 's of 64 KiB or more) divided by the time they were running, from the Azure Storage logs; every ' + word + ' together: ' + PL.mibps(r.all.mibps) + '.' : ' Bytes divided by the time at least one ' + word + ' was running, from the Azure Storage logs.') });
    };
    const fileCard = function () {
      if (!(n(up.Files) > 0)) return;
      A.cards.push({ label: 'Time per uploaded file', icon: 'stopwatch', value: PL.ms(n(up.Dur50)) + ' typical', sub: 'p95 ' + PL.ms(n(up.Dur95)) + ' \u00b7 slowest ' + PL.ms(n(up.DurMax)) + ' \u00b7 ' + PL.int(n(up.CommittedFiles)) + ' files', chip: { text: 'Measured', cls: 'r-info' }, why: 'From the first byte Azure Storage received for a file to the commit of that file (Put Blob or Put Block List).' });
    };
    const latCard = function (kind, noTarget) {
      const o = kind ? D.mainOp(kind) : null;
      const p50 = o ? n(o.E2E50) : n(D.overview.E2E50), p95 = o ? n(o.E2E95) : n(D.overview.E2E95), p99 = o ? n(o.E2E99) : n(D.overview.E2E99);
      if (isNaN(p50)) return;
      const what = o ? opName(o.OperationName) : 'all requests';
      let level = null, why = 'DurationMs as Azure Storage logged it: from the first to the last byte of each request at the storage front end, including the transfer between the application and Azure.';
      if (tgt.latencyP95Ms && !noTarget) {
        level = X.rateRatio(tgt.latencyP95Ms / p95);
        why = 'p95 ' + PL.ms(p95) + ' against the ' + PL.ms(tgt.latencyP95Ms) + ' target. ' + why;
        pushTarget('Request time p95 (' + what + ')', 'at most ' + PL.ms(tgt.latencyP95Ms), PL.ms(p95), p95 <= tgt.latencyP95Ms);
      }
      A.cards.push({ label: 'Request time (' + what + ')', icon: 'stopwatch', value: PL.ms(p50) + ' typical', sub: 'p95 ' + PL.ms(p95) + ' \u00b7 p99 ' + PL.ms(p99), rating: level || undefined, chip: level ? null : { text: 'Measured', cls: 'r-info' }, why: why });
    };
    const serverCard = function () {
      const s50 = n(D.overview.Srv50), s95 = n(D.overview.Srv95);
      if (isNaN(s50)) return;
      A.cards.push({ label: 'Azure Storage processing', icon: 'storage-account', value: PL.ms(s50) + ' typical', sub: 'p95 ' + PL.ms(s95) + ' (ServerLatencyMs)', rating: X.rateBelow(s95, [20, 50, 100]), why: 'Time Azure Storage itself spent on each request, without the network transfer: up to 20 ms at p95 is Excellent, 50 ms Good, 100 ms Fair.' });
    };
    const opsCard = function () {
      if (!(dv.peakOpsPerSec > 0)) return;
      A.cards.push({ label: 'Requests per second', icon: 'ops', value: PL.int(dv.peakOpsPerSec) + ' peak', sub: 'p95 ' + PL.int(dv.p95OpsPerSec) + '/s \u00b7 average ' + PL.num(dv.opsPerSec, dv.opsPerSec >= 10 ? 0 : 1) + '/s while active', chip: { text: 'Demand', cls: 'r-info' }, why: 'How many requests ' + app + ' made per second (by completion second). This is what the application asked for, not a limit of the storage account.' + (tgt.iopsMin ? ' The operations-per-second target in Settings applies to the tool\'s own IOPS tests.' : '') });
    };
    const flightCard = function () {
      if (!(dv.peakInFlight > 0)) return;
      A.cards.push({ label: 'Requests in flight', icon: 'pace', value: flight(dv.peakInFlight) + ' at once', sub: 'busiest ' + PL.int(dv.sliceMs || 250) + ' ms \u00b7 p95 ' + flight(dv.p95InFlight) + ' \u00b7 average ' + PL.num(dv.avgInFlight, 1) + ' over the active time', chip: { text: 'Concurrency', cls: 'r-info' }, why: 'How many requests ' + app + ' had running at the same time, averaged over each ' + PL.int(dv.sliceMs || 250) + ' ms slice from each request\'s start and end in the logs (a request counts for the part of the slice it was running): how much ' + app + ' did in parallel.' });
    };
    const relCard = function () {
      let level = 'excellent', val = 'No errors', why = 'Every request succeeded.';
      if (errs.server || errs.auth || errs.network) { level = 'poor'; val = PL.int(errs.server + errs.auth + errs.network) + ' failed'; why = [errs.server ? PL.int(errs.server) + ' ' + ERR_TEXT.server : '', errs.auth ? PL.int(errs.auth) + ' ' + ERR_TEXT.auth : '', errs.network ? PL.int(errs.network) + ' ' + ERR_TEXT.network : ''].filter(Boolean).join('; ') + '.'; }
      else if (errs.throttled) { level = 'fair'; val = PL.int(errs.throttled) + ' throttled'; why = PL.int(errs.throttled) + ' request(s) were ' + ERR_TEXT.throttled + '.'; }
      else if (errs.client || errs.other) { level = 'good'; val = PL.int(errs.client + errs.other) + ' client status'; why = PL.int(errs.client + errs.other) + ' request(s) were ' + ERR_TEXT.client + ': often normal application behaviour (checking whether a document exists), but worth a look.'; }
      A.cards.push({ label: 'Reliability', icon: 'shield', value: val, sub: PL.int(D.requests) + ' requests logged', rating: level, why: why });
      return level;
    };
    const paceCard = function () {
      if (!pc) return;
      let value, chip, text;
      if (pc.outsidePct >= 70) { value = 'Network and transfer'; chip = ['Network-bound', 'r-info']; text = 'Azure Storage spent ' + PL.pct(pc.serverPct, 0) + ' of the request time processing (about ' + PL.ms(pc.serverMean) + ' per request); the other ' + PL.pct(pc.outsidePct, 0) + ' was data moving between ' + app + ' and Azure Storage.'; }
      else if (pc.serverPct >= 50) { value = 'Azure Storage'; chip = ['Service-bound', 'r-fair']; text = 'Azure Storage spent ' + PL.pct(pc.serverPct, 0) + ' of the request time processing, more than the transfer. Check the account type (Premium block blob for low latency) and throttling.'; }
      else { value = 'Mixed'; chip = ['Mixed', 'r-info']; text = 'Time was split between Azure Storage processing (' + PL.pct(pc.serverPct, 0) + ') and the transfer between ' + app + ' and Azure (' + PL.pct(pc.outsidePct, 0) + ').'; }
      A.bott = { value: value, text: text };
      A.cards.push({ label: 'What set the pace', icon: 'pace', value: value, sub: PL.pct(pc.outsidePct, 0) + ' of request time outside Azure Storage processing' + (pc.data ? ' (uploads and downloads)' : ''), chip: { text: chip[0], cls: chip[1] }, why: text });
    };
    const evCard = function () {
      let level = 'excellent', val = 'Complete', why = 'The logs were read at least 20 minutes after the window' + (ev.hasMetrics ? ' and match the transactions Azure Monitor counted.' : '.');
      if (!ev.settled) { level = 'fair'; val = 'Still arriving'; why = 'The logs were read less than 20 minutes after the window ended; records can still arrive. The tool analyses again automatically while it is open.'; }
      else if (ev.missing.length) { level = 'fair'; val = 'Partly logged'; why = 'Azure Monitor counted more ' + ev.missing.join(', ') + ' requests than the logs hold: a log category may be off (for example StorageDelete) or logs go to another workspace.'; }
      A.cards.push({ label: 'Azure evidence', icon: 'log-analytics', value: val, sub: PL.int(D.requests) + ' requests counted' + (ev.hasMetrics ? ' \u00b7 ' + PL.pct(100 * ev.coverage, 0) + ' of Azure Monitor transactions logged' : ''), rating: level, why: why });
    };

    // Documents updated or renamed: how many, and the time per save or rename.
    const docCard = function (op) {
      const T = D.doc(op), C = op === 'Update' ? D.doc('Update', 'Content replaced') || T : T;
      if (!T || !(n(T.Ops) > 0)) return;
      const ok = op === 'Rename' ? n(T.Ops) - (n(T.Failed) || 0) : n(T.DocsOk);
      A.cards.push({ label: op === 'Update' ? 'Documents updated' : 'Documents renamed', icon: op === 'Update' ? 'edit' : 'rename', value: PL.int(ok), sub: PL.ms(n(C.Dur50)) + ' typical \u00b7 p95 ' + PL.ms(n(C.Dur95)) + (op === 'Update' ? ' per save' : ' per rename'), chip: { text: 'Measured', cls: 'r-info' },
        why: op === 'Update' ? 'Saves of documents that were in the storage account before (new content or new properties), from the Azure Storage logs; the time per save runs from the first byte to the commit.' : 'Renames from the Azure Storage logs: a copy to the new name followed by a delete of the old name, or one Rename request; the time runs from the start of the copy to the end of the delete.' });
    };

    const order = {
      upload: [function () { rateCard('upload', 'Upload throughput', 'upload', tgt.uploadMiBps); }, fileCard, function () { latCard('Upload'); }, serverCard, relCard, paceCard, evCard],
      download: [function () { rateCard('download', 'Download throughput', 'download', tgt.downloadMiBps); }, function () { latCard('Download'); }, serverCard, relCard, paceCard, evCard],
      modify: [function () { docCard('Update'); }, function () { latCard('Upload', true); }, serverCard, relCard, evCard],
      rename: [function () { docCard('Rename'); }, function () { latCard(null, true); }, serverCard, relCard, evCard],
      concurrency: [flightCard, function () { rateCard('upload', 'Upload throughput', 'upload', tgt.uploadMiBps); }, function () { rateCard('download', 'Download throughput', 'download', tgt.downloadMiBps); }, function () { latCard(null); }, relCard, paceCard, evCard],
      iops: [opsCard, function () { latCard(null); }, serverCard, flightCard, relCard, evCard],
      latency: [function () { latCard(null); }, serverCard, opsCard, relCard, paceCard, evCard],
      lookup: [function () { latCard('Lookup'); }, serverCard, opsCard, relCard, evCard],
      delete: [function () { latCard('Delete'); }, serverCard, opsCard, relCard, evCard],
      mixed: [function () { rateCard('upload', 'Upload throughput', 'upload', tgt.uploadMiBps); }, function () { rateCard('download', 'Download throughput', 'download', tgt.downloadMiBps); }, function () { latCard(null); }, opsCard, relCard, paceCard, evCard]
    };
    let rel = 'excellent';
    // One ticked sub-test keeps its own scorecard; several get the cards of each, and a target only for a ticked sub-test.
    const subs = A.subTests, has = function (k) { return subs.indexOf(k) >= 0; };
    let list = order[focus] || order.mixed;
    if (subs.length > 1) {
      list = [];
      if (has('UPLOAD')) list.push(function () { rateCard('upload', 'Upload throughput', 'upload', tgt.uploadMiBps); });
      if (has('DOWNLOAD')) list.push(function () { rateCard('download', 'Download throughput', 'download', tgt.downloadMiBps); });
      if (has('MODIFY')) list.push(function () { docCard('Update'); });
      if (has('RENAME')) list.push(function () { docCard('Rename'); });
      if (has('CONCUR')) list.push(flightCard);
      if (has('IOPS')) list.push(opsCard);
      list.push(function () { latCard(null, !has('LAT')); });
      list.push(relCard, paceCard, evCard);
    }
    list.forEach(function (fn) { const r = fn(); if (fn === relCard) rel = r; });

    // ---- verdict
    const missed = A.targets.filter(function (t) { return !t.met; });
    let tone = 'ok', label = 'Completed';
    if (rel === 'poor') { tone = 'bad'; label = 'Errors seen'; }
    else if (missed.length) { tone = 'warn'; label = 'Below target'; }
    else if (errs.throttled) { tone = 'warn'; label = 'Throttled'; }
    else if (!ev.settled) { tone = 'warn'; label = 'Logs still arriving'; }
    else if (A.targets.length) label = 'Meets the targets';
    const u = dv.upload, d = dv.download, getb = D.mainOp('Download'), uq = rateOf(dv, 'upload'), dq = rateOf(dv, 'download');
    const docsRead = D.hasDocOps && dv.documentsRead > 0 ? n(dv.documentsRead) : 0, docDel = D.hasDocOps ? D.doc('Delete') : null;
    let title;
    if (focus === 'upload' && u) title = 'Uploaded ' + PL.int(n(up.CommittedFiles) || 0) + ' file' + (n(up.CommittedFiles) === 1 ? '' : 's') + ' (' + PL.bytes(u.bytes) + ') at ' + PL.mibps(uq.mibps) + (n(up.Dur50) >= 0 ? ', ' + PL.ms(n(up.Dur50)) + ' per file' : '');
    else if (focus === 'download' && d) title = (docsRead ? 'Downloaded or viewed ' + PL.int(docsRead) + ' document' + (docsRead === 1 ? '' : 's') + ' (' + PL.bytes(d.bytes) + ')' : dq.docs && dq.requests < d.requests ? 'Downloaded ' + PL.int(dq.requests) + ' document' + (dq.requests === 1 ? '' : 's') + ' (' + PL.bytes(dq.bytes) + ')' : 'Downloaded ' + PL.bytes(d.bytes) + ' in ' + PL.int(d.requests) + ' request' + (d.requests === 1 ? '' : 's')) + ' at ' + PL.mibps(dq.mibps) + (getb ? ', ' + PL.ms(n(getb.E2E50)) + ' typical' : '');
    else if (focus === 'concurrency') title = 'Up to ' + flight(dv.peakInFlight || 0) + ' requests at once, ' + PL.int(D.requests) + ' in total' + (u ? ', uploads ' + PL.mibps(uq.mibps) : '') + (d ? ', downloads ' + PL.mibps(dq.mibps) : '');
    else if (focus === 'iops') title = PL.int(dv.peakOpsPerSec || 0) + ' requests per second at peak, ' + PL.ms(n(D.overview.E2E50)) + ' typical';
    else if (focus === 'latency') title = 'Typical request ' + PL.ms(n(D.overview.E2E50)) + ', p95 ' + PL.ms(n(D.overview.E2E95));
    else if (focus === 'lookup' && D.mainOp('Lookup')) title = PL.int((tot.Lookup || {}).requests || 0) + ' listing and property requests, ' + PL.ms(n(D.mainOp('Lookup').E2E50)) + ' typical';
    else if (focus === 'delete' && docDel && n(docDel.DocsOk) > 0) title = 'Deleted ' + PL.int(n(docDel.DocsOk)) + ' document' + (n(docDel.DocsOk) === 1 ? '' : 's') + ', ' + PL.ms(n(docDel.Dur50)) + ' per delete';
    else if (focus === 'delete' && D.mainOp('Delete')) title = PL.int((tot.Delete || {}).requests || 0) + ' deletes, ' + PL.ms(n(D.mainOp('Delete').E2E50)) + ' typical';
    else if (focus === 'modify' && D.doc('Update')) { const T = D.doc('Update'), C = D.doc('Update', 'Content replaced') || T; title = 'Updated ' + PL.int(n(T.DocsOk)) + ' document' + (n(T.DocsOk) === 1 ? '' : 's') + ', ' + PL.ms(n(C.Dur50)) + ' per save'; }
    else if (focus === 'rename' && D.doc('Rename')) { const T = D.doc('Rename'), ok = n(T.Ops) - (n(T.Failed) || 0); title = 'Renamed ' + PL.int(ok) + ' document' + (ok === 1 ? '' : 's') + ', ' + PL.ms(n(T.Dur50)) + ' per rename'; }
    else title = PL.int(D.requests) + ' requests' + (u ? ': uploads ' + PL.mibps(uq.mibps) : '') + (d ? (u ? ', ' : ': ') + 'downloads ' + PL.mibps(dq.mibps) : '') + (!u && !d ? ', ' + PL.ms(n(D.overview.E2E50)) + ' typical' : '');
    const sent = [];
    sent.push('In the window ' + winText + ', Azure Storage logged ' + PL.int(D.requests) + ' requests from ' + app + ' on ' + acct + ' (' + ((run.filter && run.filter.text) || 'every caller') + ').');
    if (errs.total) sent.push(PL.int(errs.total) + ' of them did not succeed: ' + ['throttled', 'server', 'auth', 'network', 'client', 'other'].filter(function (k) { return errs[k]; }).map(function (k) { return PL.int(errs[k]) + ' ' + ERR_TEXT[k]; }).join('; ') + '.');
    else sent.push('Every request succeeded.');
    if (A.targets.length) sent.push(missed.length ? 'It misses ' + missed.length + ' of ' + A.targets.length + ' acceptance target' + (A.targets.length === 1 ? '' : 's') + ' (' + missed.map(function (t) { return t.name + ' ' + t.actual + ', required ' + t.target; }).join('; ') + ').' : (A.targets.length === 1 ? 'It meets the acceptance target.' : 'It meets all ' + A.targets.length + ' acceptance targets.'));
    if (!ev.settled) sent.push('The logs were read soon after the window, so late records may still arrive.');
    A.verdict = { tone: tone, label: label, title: title, text: sent.join(' ') };

    // ---- what it means
    const mixedIn = function (q, r, word) { return q.docs && q.requests < r.requests ? '; its ' + PL.int(q.requests) + ' documents of 64 KiB or more (' + PL.bytes(q.bytes) + ') ran at ' + PL.mibps(q.mibps) + ' while they were running, and all ' + PL.int(r.requests) + ' ' + word + ' requests together averaged ' + PL.mibps(r.mibps) : ''; };
    if (u) A.points.push(['info', App + ' uploaded ' + PL.bytes(u.bytes) + (n(up.CommittedFiles) ? ' in ' + PL.int(n(up.CommittedFiles)) + ' file' + (n(up.CommittedFiles) === 1 ? '' : 's') : '') + (uq.docs && uq.requests < u.requests ? mixedIn(uq, u, 'upload').replace(/^; its/, ': its') : ' at ' + PL.mibps(uq.mibps) + ' (' + PL.mbps(PL.toMbps(uq.mibps)) + ') while uploads were running') + (n(up.Dur50) >= 0 ? '; a typical file was committed ' + PL.ms(n(up.Dur50)) + ' after its first byte arrived (p95 ' + PL.ms(n(up.Dur95)) + ', slowest ' + PL.ms(n(up.DurMax)) + ')' : '') + '.']);
    if (d) A.points.push(['info', App + ' downloaded ' + PL.bytes(d.bytes) + ' in ' + PL.int(d.requests) + ' request' + (d.requests === 1 ? '' : 's') + (dq.docs && dq.requests < d.requests ? mixedIn(dq, d, 'read').replace(/^; its/, ': its') : ' at ' + PL.mibps(dq.mibps) + ' (' + PL.mbps(PL.toMbps(dq.mibps)) + ') while downloads were running') + (getb ? '; a typical read took ' + PL.ms(n(getb.E2E50)) + ' at Azure Storage (p95 ' + PL.ms(n(getb.E2E95)) + ')' : '') + '.']);
    // Many small reads (thumbnails, ranges, previews) lower the average download rate without saying anything about bandwidth.
    const dsz = (D.sizes || []).filter(function (r) { return r.Kind === 'Download'; });
    const smallRows = dsz.filter(function (r) { return n(r.Bucket) === 1; });
    const smallReq = PL.sum(smallRows, function (r) { return n(r.Requests) || 0; }), allReq = PL.sum(dsz, function (r) { return n(r.Requests) || 0; });
    if (d && !dq.docs && smallReq > 0 && smallReq < allReq && smallReq >= 0.5 * allReq) {
      const pk = peakRate(D, 'BytesOut', act);
      A.points.push(['info', PL.int(smallReq) + ' of the ' + PL.int(allReq) + ' successful reads were small (under 64 KiB, ' + PL.bytes(PL.sum(smallRows, function (r) { return n(r.Bytes) || 0; })) + '): their speed is set by the time per request, not by bandwidth, so they lower the average download rate. The best ' + pk.seconds + ' seconds of downloads ran at ' + PL.mibps(pk.mibps) + '. For a throughput figure on whole documents alone, capture a Bulk download test on its own.']);
    }
    if (A.bott) A.points.push(['info', A.bott.text]);
    if (dv.peakOpsPerSec) A.points.push(['info', 'At its busiest ' + app + ' made ' + PL.int(dv.peakOpsPerSec) + ' requests in one second, with up to ' + flight(dv.peakInFlight || 0) + ' running at the same time.']);
    if (errs.total) A.points.push([rel === 'poor' ? 'bad' : errs.throttled ? 'warn' : 'info', PL.int(errs.total) + ' request(s) did not succeed (section "Errors and throttling").' + (errs.client && !errs.server && !errs.auth && !errs.throttled ? ' They are client-side statuses such as 404 Not Found, which applications often cause on purpose (for example checking whether a document exists).' : '')]);
    else A.points.push(['ok', 'No failed or throttled requests.']);
    const azN = n(D.scope.Azure) || 0;
    const others = (n(D.scope.All) || 0) - (n(D.scope.Tool) || 0) - (filt.excludeAzure ? azN : 0) - D.requests;
    if (run.filter && !(run.filter.ips || []).length && !run.filter.userAgent && !run.filter.identity && (D.callers || []).length > 1) A.points.push(['warn', 'Every caller of the account was counted (' + PL.int(D.callers.length) + ' distinct callers), so the figures may include other applications or people. Filter on the application server\'s IP address or identity for its requests only.']);
    else if (others > 0) A.points.push(['info', PL.int(others) + ' other request(s) on the account in the same window came from other callers and are not counted.']);
    if (azN > 0 && filt.excludeAzure) A.points.push(['info', PL.int(azN) + ' request(s) by Azure itself (its storage resource provider reading the account settings, or Microsoft Defender for Cloud checking the account) are not counted: they are not the application\'s.']);
    if (ev.hasMetrics) A.points.push([ev.missing.length ? 'warn' : 'ok', ev.missing.length ? 'Azure Monitor counted more ' + ev.missing.join(', ') + ' requests than the logs hold, so part of the activity may be missing from the logs.' : 'The logs agree with Azure Monitor: they hold ' + PL.pct(100 * ev.coverage, 0) + ' of the transactions Azure Monitor counted on the account in the same minutes.']);

    // ---- one result per ticked sub-test
    const measured = { text: 'Measured', cls: 'r-info' };
    const opsText = function (kind) { return (D.byKind[kind] || []).slice().sort(function (a, b) { return n(b.Requests) - n(a.Requests); }).map(function (o) { return opName(o.OperationName) + ' ' + PL.int(n(o.Requests)); }).join(', '); };
    const sizeSum = function (kind, test) {
      const rows = (D.sizes || []).filter(function (r) { return r.Kind === kind && test(n(r.Bucket)); });
      return { requests: PL.sum(rows, function (r) { return n(r.Requests) || 0; }), bytes: PL.sum(rows, function (r) { return n(r.Bytes) || 0; }), sumMs: PL.sum(rows, function (r) { return n(r.SumMs) || 0; }) };
    };
    const typical = function (o) { return o ? PL.ms(n(o.E2E50)) + ' typical \u00b7 p95 ' + PL.ms(n(o.E2E95)) : '-'; };
    const plural = function (v, word, many) { return PL.int(v) + ' ' + (v === 1 ? word : many || word + 's'); };
    const subResult = function (k) {
      const t = R.TC_CAP[k], res = { id: k, title: t.title, icon: t.icon, seen: true, lines: [], section: 'Operations' };
      const unseen = function () { return absentResult(k, res); };
      const rated = function (target, ratio, whyTarget, whyNone) { return target ? { rating: X.rateRatio(ratio), why: whyTarget } : { chip: measured, why: whyNone }; };
      const lines = function (rows) { return rows.filter(function (r) { return r && r[1] !== undefined && r[1] !== null && r[1] !== ''; }); };
      // Not carried out, with the reason the document operations give (state notrun), or an analysis made before them.
      const notDone = function (value, meaning) { return Object.assign(res, { seen: false, section: 'Document operations', state: 'notrun', value: value, chip: { text: 'Not carried out', cls: 'r-na' }, meaning: meaning }); };
      const again = function () { return Object.assign(res, { seen: false, section: '', state: 'pending', value: 'Analyse again', chip: { text: 'Analyse again', cls: 'r-na' }, meaning: 'This analysis was made before the tool told saves, renames and new uploads apart: press "Analyse now" to read the request logs again.' }); };
      if (k === 'UPLOAD') {
        const r = dv.upload, q = rateOf(dv, 'upload'), T = tot.Upload || {};
        if (!q) return unseen();
        const rc = D.hasDocOps ? D.doc('Rename', 'Copied to the new name, original deleted') : null, rcN = rc ? n(rc.Ops) || 0 : 0;
        return Object.assign(res, rated(tgt.uploadMiBps, q.mibps / tgt.uploadMiBps, PL.pct(100 * q.mibps / tgt.uploadMiBps, 0) + ' of the ' + PL.mibps(tgt.uploadMiBps) + ' upload target.', 'No upload target in Settings.'), {
          value: PL.mibps(q.mibps), sub: PL.mbps(PL.toMbps(q.mibps)) + (q.docs ? ' for documents of 64 KiB or more' : ' while uploads were running'), section: 'Uploads (writes into Azure)',
          lines: lines([['Files', n(up.Files) > 0 ? PL.int(n(up.CommittedFiles)) + ' committed, ' + PL.bytes(r.bytes) + (n(up.MultiPart) ? ' (' + PL.int(n(up.MultiPart)) + ' in several parts)' : '') : PL.bytes(r.bytes)],
            n(up.UpdatedFiles) > 0 ? ['New or replaced', plural(n(up.NewFiles), 'new document') + ', ' + PL.int(n(up.UpdatedFiles)) + ' replacing documents already stored (see Bulk modify)'] : null,
            r.peakInFlight > 0 ? ['In parallel', 'up to ' + flight(r.peakInFlight) + ' uploads at once'] : null,
            n(up.Files) > 0 ? ['Time per file', PL.ms(n(up.Dur50)) + ' typical \u00b7 p95 ' + PL.ms(n(up.Dur95)) + ' \u00b7 slowest ' + PL.ms(n(up.DurMax))] : null,
            ['Requests', PL.int(T.requests) + ' (' + opsText('Upload') + ')' + (rcN ? '; ' + plural(rcN, 'copy', 'copies') + ' made by renames (see Bulk rename)' : '')], q.docs && q.requests < r.requests ? ['Every upload request', PL.mibps(r.mibps) + ' while any was running'] : null, ['Failed', PL.int(T.failed || 0)]]),
          meaning: App + ' uploaded ' + PL.bytes(r.bytes) + ' at ' + PL.mibps(q.mibps) + (n(up.Dur50) >= 0 ? '; a typical file was committed ' + PL.ms(n(up.Dur50)) + ' after its first byte arrived' : '') + (r.peakInFlight >= 1.5 ? ', with up to ' + flight(r.peakInFlight) + ' uploads running at the same time.' : '.')
        });
      }
      if (k === 'MODIFY') {
        if (!D.hasDocOps) return again();
        const T = D.doc('Update'), C = D.doc('Update', 'Content replaced'), P = D.doc('Update', 'Properties or metadata'), U = D.doc('Upload');
        if (!T || !(n(T.Ops) > 0)) {
          if (U && n(U.DocsOk) > 0) return notDone('No stored document changed', App + ' saved ' + plural(n(U.DocsOk), 'document') + ' in this window, but each one was new to the storage account: Azure logged no earlier request on it (in the window or the ' + LOOKBACK_DAYS + ' days before) and no save conditioned on its ETag. A save of a document last used more than ' + LOOKBACK_DAYS + ' days earlier looks like a new upload in the logs.');
          return unseen();
        }
        const ver = versioningOf(bundle), saves = C ? n(C.Ops) : 0, props = P ? n(P.Ops) : 0, docs = n(T.DocsOk);
        const verText = ver === true ? 'blob versioning is on, so Azure kept the previous content of each save as a version' + (saves ? ' (' + plural(saves, 'new version') + ')' : '') : ver === false ? 'blob versioning is off, so each save replaced the content without keeping the previous one' : '';
        return Object.assign(res, { chip: measured, why: 'Saves of documents that were in the storage account before, from the Azure Storage logs.' }, {
          value: plural(docs, 'document') + ' updated', sub: [saves ? plural(saves, 'save') + ' of new content' : '', props ? plural(props, 'change') + ' of properties' : ''].filter(Boolean).join(' \u00b7 '), section: 'Document operations',
          lines: lines([C ? ['Content replaced', plural(saves, 'save') + ' of ' + plural(n(C.Docs), 'document') + ', ' + PL.bytes(n(C.Bytes))] : null,
            C ? ['Time per save', PL.ms(n(C.Dur50)) + ' typical \u00b7 p95 ' + PL.ms(n(C.Dur95)) + ' \u00b7 slowest ' + PL.ms(n(C.DurMax))] : null,
            P ? ['Properties or metadata', plural(props, 'change') + ', ' + PL.ms(n(P.Dur50)) + ' typical'] : null,
            ['Versions', verText ? cap(verText) : 'Not known: fetch the Azure Monitor metrics again to read the blob service settings'],
            ['Failed', PL.int(n(T.Failed) || 0)]]),
          meaning: App + ' saved changes to ' + plural(docs, 'document') + ' that ' + (docs === 1 ? 'was' : 'were') + ' already in the storage account' + (C ? '; a typical save took ' + PL.ms(n(C.Dur50)) + ' from the first byte to the commit' : '') + (verText ? '; ' + verText : '') + '.'
        });
      }
      if (k === 'RENAME') {
        if (!D.hasDocOps) return again();
        const T = D.doc('Rename'), cp = D.doc('Upload', 'Copy of another document');
        if (!T || !(n(T.Ops) > 0)) {
          if (cp && n(cp.Ops) > 0) return notDone('Copies, not renames', App + ' copied ' + plural(n(cp.Ops), 'document') + ' to a new name but did not delete the original within 15 minutes: copies, not renames.');
          // Uploads or deletes that never paired into a rename: the application wrote and removed documents, but renamed none.
          const U = D.doc('Upload'), Dl = D.doc('Delete'), wN = U ? n(U.DocsOk) || 0 : 0, dN = Dl ? n(Dl.DocsOk) || 0 : 0;
          if (wN || dN) return notDone('No rename found', App + ' ' + [wN ? 'uploaded ' + plural(wN, 'document') : '', dN ? 'deleted ' + plural(dN, 'document') : ''].filter(Boolean).join(' and ') + ' in this window, but no copy to a new name was followed by a delete of the original within 15 minutes, and no Rename request was logged: no document was renamed in Azure Storage. If ' + app + ' keeps document names in its own database, renaming a document changes nothing in Azure Storage.');
          return unseen();
        }
        const ok = n(T.Ops) - (n(T.Failed) || 0), nat = D.doc('Rename', 'Renamed in place'), viaCopy = D.doc('Rename', 'Copied to the new name, original deleted');
        const ex = (D.renames || []).slice(0, 2).map(function (r) { return renameText(r.Src, r.Dest); });
        return Object.assign(res, { chip: measured, why: 'Renames from the Azure Storage logs: a copy to the new name followed by a delete of the old one, or one Rename request.' }, {
          value: plural(ok, 'document') + ' renamed', sub: viaCopy && !nat ? 'copied to the new name, then the original deleted' : nat && !viaCopy ? 'renamed in place (hierarchical namespace)' : 'by copy and delete, and in place', section: 'Document operations',
          lines: lines([['Time per rename', PL.ms(n(T.Dur50)) + ' typical \u00b7 p95 ' + PL.ms(n(T.Dur95)) + ' \u00b7 slowest ' + PL.ms(n(T.DurMax))],
            viaCopy ? ['Copy, then delete', plural(n(viaCopy.Ops), 'rename') + ' (' + plural(n(viaCopy.Requests), 'request') + ')'] : null,
            nat ? ['Renamed in place', PL.int(n(nat.Ops) - (n(nat.Failed) || 0))] : null,
            ex.length ? ['For example', ex.join('; ')] : null, ['Failed', PL.int(n(T.Failed) || 0)]]),
          meaning: App + ' renamed ' + plural(ok, 'document') + '; a typical rename took ' + PL.ms(n(T.Dur50)) + (viaCopy ? ', from the start of the copy to the end of the delete of the old name' : '') + '.'
        });
      }
      if (k === 'DOWNLOAD') {
        const r = dv.download, q = rateOf(dv, 'download'), T = tot.Download || {};
        if (!q) return unseen();
        const docs = sizeSum('Download', function (b) { return b >= 2; }), small = sizeSum('Download', function (b) { return b === 1; }), pk = peakRate(D, 'BytesOut', act);
        // Documents downloaded or viewed, of any size, each counted once; reads of an earlier version are counted apart.
        const rd = D.hasDocOps ? D.doc('Read', 'Content (download or view)') : null, vr = D.hasDocOps ? D.doc('Version', 'Earlier version read') : null;
        const docN = D.hasDocOps ? (rd ? n(rd.DocsOk) || 0 : 0) : null, vrN = vr ? n(vr.Ops) || 0 : 0;
        return Object.assign(res, rated(tgt.downloadMiBps, q.mibps / tgt.downloadMiBps, PL.pct(100 * q.mibps / tgt.downloadMiBps, 0) + ' of the ' + PL.mibps(tgt.downloadMiBps) + ' download target.', 'No download target in Settings.'), {
          value: PL.mibps(q.mibps), sub: PL.mbps(PL.toMbps(q.mibps)) + (q.docs ? ' for documents of 64 KiB or more' : ' while downloads were running'), section: 'Downloads (reads out of Azure)',
          lines: lines([['Reads', PL.int(T.requests) + ' (' + opsText('Download') + '), ' + PL.bytes(r.bytes)],
            docN !== null ? ['Documents', plural(docN, 'document') + ' downloaded or viewed, each counted once' + (vrN ? '; ' + plural(vrN, 'read') + ' of an earlier version' : '')] : null,
            docs.requests ? ['Reads of 64 KiB or more', PL.int(docs.requests) + ', ' + PL.bytes(docs.bytes) + ', ' + PL.ms(docs.sumMs / docs.requests) + ' each on average'] : null,
            small.requests ? ['Small reads (under 64 KiB)', PL.int(small.requests) + ', ' + PL.bytes(small.bytes)] : null,
            q.docs && q.requests < r.requests ? ['Every read', PL.mibps(r.mibps) + ' while any was running'] : null,
            ['Time per read', typical(D.mainOp('Download'))], ['Best ' + pk.seconds + ' seconds', PL.mibps(pk.mibps)], ['Failed', PL.int(T.failed || 0)]]),
          meaning: App + ' downloaded ' + PL.bytes(r.bytes) + (docN ? ' from ' + plural(docN, 'document') : '') + (q.docs && q.requests < r.requests ? '; its ' + PL.int(q.requests) + ' reads of 64 KiB or more came at ' + PL.mibps(q.mibps) + ', while the ' + PL.int(small.requests) + ' small reads are limited by the time per request, not by bandwidth.' : ' at ' + PL.mibps(q.mibps) + ' while downloads were running' + (small.requests > docs.requests ? '; most reads were small, which lowers the average rate (the best ' + pk.seconds + ' seconds ran at ' + PL.mibps(pk.mibps) + ').' : '.'))
        });
      }
      if (k === 'CONCUR') {
        if (!(dv.peakInFlight > 0)) return unseen();
        const thr = n(dv.throttled) || 0;
        return Object.assign(res, thr ? { rating: 'fair', why: PL.int(thr) + ' request(s) were throttled.' } : { chip: { text: 'Concurrency', cls: 'r-info' }, why: 'What the application ran in parallel; no request was throttled.' }, {
          value: flight(dv.peakInFlight) + ' at once', sub: 'peak requests in flight (busiest ' + PL.int(dv.sliceMs || 250) + ' ms)', section: 'Requests per second and concurrency',
          lines: lines([['In flight', 'p95 ' + flight(dv.p95InFlight) + ' \u00b7 average ' + PL.num(dv.avgInFlight, 1)],
            dv.upload ? ['Uploads under load', PL.mibps(rateOf(dv, 'upload').mibps) + ', up to ' + flight(dv.upload.peakInFlight) + ' at once'] : null,
            dv.download ? ['Downloads under load', PL.mibps(rateOf(dv, 'download').mibps) + ', up to ' + flight(dv.download.peakInFlight) + ' at once'] : null,
            ['Request time', typical(D.overview)], ['Throttled (HTTP 503)', PL.int(thr)]]),
          meaning: dv.peakInFlight < 1.5 ? App + ' ran its requests mostly one at a time (at most ' + flight(dv.peakInFlight) + ' in flight), so this window shows little concurrency.'
            : 'At its busiest ' + app + ' had ' + flight(dv.peakInFlight) + ' requests running at the same time' + (thr ? ', and Azure Storage throttled ' + PL.int(thr) + '.' : ', and Azure Storage throttled none of them.')
        });
      }
      if (k === 'IOPS') {
        if (!(dv.peakOpsPerSec > 0)) return unseen();
        const top = (D.topSeconds || [])[0];
        const smallN = sizeSum('Download', function (b) { return b === 1; }).requests + sizeSum('Upload', function (b) { return b === 1; }).requests + ['Lookup', 'Change', 'Delete'].reduce(function (s, kk) { return s + ((tot[kk] || {}).requests || 0); }, 0);
        return Object.assign(res, { chip: { text: 'Demand', cls: 'r-info' }, why: 'What the application asked for, not a limit of the storage account.' }, {
          value: PL.int(dv.peakOpsPerSec) + ' requests/s', sub: 'peak, by the second each request completed', section: 'Requests per second and concurrency',
          lines: lines([['Requests per second', 'p95 ' + PL.int(dv.p95OpsPerSec) + ' \u00b7 average ' + PL.num(dv.opsPerSec, dv.opsPerSec >= 10 ? 0 : 1) + ' while active'],
            top ? ['Busiest second', PL.int(n(top.Requests)) + ' requests at ' + String(top.S || '').substring(11, 19) + ' UTC'] : null,
            ['Small requests', PL.int(smallN) + ' of ' + PL.int(D.requests) + ' (no data, or under 64 KiB)'], ['Request time', typical(D.overview)]]),
          meaning: 'At its busiest ' + app + ' made ' + PL.int(dv.peakOpsPerSec) + ' requests in one second (' + PL.num(dv.opsPerSec, dv.opsPerSec >= 10 ? 0 : 1) + ' per second on average while it was active).'
        });
      }
      if (k === 'LAT') {
        const p50 = n(D.overview.E2E50), p95 = n(D.overview.E2E95);
        if (isNaN(p50)) return unseen();
        const byOp = (D.ops || []).slice().sort(function (a, b) { return n(b.Requests) - n(a.Requests); }).slice(0, 3).map(function (o) { return opName(o.OperationName) + ' ' + PL.ms(n(o.E2E50)); }).join(', ');
        return Object.assign(res, rated(tgt.latencyP95Ms, tgt.latencyP95Ms / p95, 'p95 ' + PL.ms(p95) + ' against the ' + PL.ms(tgt.latencyP95Ms) + ' target.', 'No response-time target in Settings.'), {
          value: PL.ms(p50) + ' typical', sub: 'p95 ' + PL.ms(p95) + ' \u00b7 p99 ' + PL.ms(n(D.overview.E2E99)) + ' (all requests)',
          lines: lines([['Azure Storage processing', PL.ms(n(D.overview.Srv50)) + ' typical \u00b7 p95 ' + PL.ms(n(D.overview.Srv95))],
            pc ? ['Network and transfer', PL.pct(pc.outsidePct, 0) + ' of the request time'] : null, ['Typical by operation', byOp]]),
          meaning: 'A typical request took ' + PL.ms(p50) + ' at the storage front end (p95 ' + PL.ms(p95) + '), of which Azure Storage itself spent about ' + PL.ms(n(D.overview.Srv50)) + '.'
        });
      }
      if (k === 'META') {
        const T = tot.Lookup, o = D.mainOp('Lookup');
        if (!T || !T.requests || !o) return unseen();
        return Object.assign(res, { chip: measured, why: 'Listings, searches and property reads, timed by Azure Storage.' }, {
          value: PL.ms(n(o.E2E50)) + ' typical', sub: 'p95 ' + PL.ms(n(o.E2E95)) + ' (' + opName(o.OperationName) + ')',
          lines: lines([['Requests', PL.int(T.requests) + ' (' + opsText('Lookup') + ')'], ['Azure Storage processing', PL.ms(n(o.Srv50)) + ' typical'], ['Failed', PL.int(T.failed || 0)]]),
          meaning: App + ' made ' + PL.int(T.requests) + ' listing, search and property request' + (T.requests === 1 ? '' : 's') + '; a typical one took ' + PL.ms(n(o.E2E50)) + '.'
        });
      }
      if (k === 'DEL') {
        const T = tot.Delete, o = D.mainOp('Delete');
        if (!T || !T.requests || !o) return unseen();
        // With the document operations: the documents deleted on their own, apart from the deletes that complete a rename
        // and those of earlier versions.
        const dd = D.hasDocOps ? D.doc('Delete') : null, rn = D.hasDocOps ? D.doc('Rename', 'Copied to the new name, original deleted') : null, vd = D.hasDocOps ? D.doc('Version', 'Earlier version deleted') : null;
        const also = [rn ? plural(n(rn.Ops), 'delete') + ' completing a rename' : '', vd ? plural(n(vd.Ops), 'delete') + ' of an earlier version or snapshot' : ''].filter(Boolean).join(', ');
        if (D.hasDocOps && !dd) return notDone('No document deleted', 'The ' + plural(T.requests, 'delete request') + ' of ' + app + ' in this window ' + (T.requests === 1 ? 'was' : 'were') + ' ' + (also || 'not deletes of documents') + ': no document was deleted on its own.');
        if (dd) {
          const docs = n(dd.DocsOk);
          return Object.assign(res, { chip: measured, why: 'Deletes of documents, timed by Azure Storage.' }, {
            value: plural(docs, 'document') + ' deleted', sub: PL.ms(n(dd.Dur50)) + ' typical \u00b7 p95 ' + PL.ms(n(dd.Dur95)), section: 'Document operations',
            lines: lines([['Requests', opsText('Delete')], also ? ['Counted elsewhere', also] : null, ['Azure Storage processing', PL.ms(n(o.Srv50)) + ' typical'], ['Failed', PL.int(n(dd.Failed) || 0)]]),
            meaning: App + ' deleted ' + plural(docs, 'document') + '; a typical delete took ' + PL.ms(n(dd.Dur50)) + '.'
          });
        }
        return Object.assign(res, { chip: measured, why: 'Deletes, timed by Azure Storage.' }, {
          value: PL.int(T.requests) + ' delete' + (T.requests === 1 ? '' : 's'), sub: typical(o),
          lines: lines([['Requests', opsText('Delete')], ['Azure Storage processing', PL.ms(n(o.Srv50)) + ' typical'], ['Failed', PL.int(T.failed || 0)]]),
          meaning: App + ' deleted ' + PL.int(T.requests - (T.failed || 0)) + ' blob' + (T.requests - (T.failed || 0) === 1 ? '' : 's') + '; a typical delete took ' + PL.ms(n(o.E2E50)) + '.'
        });
      }
      return unseen();
    };
    // The raw figures of a measured sub-test, for acceptance criteria (the PoC scorecard); a figure it did not measure is left out.
    // p95Ms is per file for uploads (first byte to commit), per request of the sub-test's main operation otherwise.
    const subMetrics = function (k) {
      const kinds = SUB_KINDS[k], m = {}, basis = {}, T = { requests: 0, failed: 0 };
      const put = function (key, v, why) { if (typeof v === 'number' && isFinite(v)) { m[key] = v; if (why) basis[key] = why; } };
      (kinds || KINDS).forEach(function (kk) { const t = tot[kk] || {}; T.requests += t.requests || 0; T.failed += t.failed || 0; });
      const q = k === 'UPLOAD' ? rateOf(dv, 'upload') : k === 'DOWNLOAD' ? rateOf(dv, 'download') : null;
      if (q) put(k === 'UPLOAD' ? 'uploadMiBps' : 'downloadMiBps', q.mibps, q.docs ? 'documents of 64 KiB or more' : 'while ' + (k === 'UPLOAD' ? 'uploads' : 'downloads') + ' were running');
      const o = kinds ? D.mainOp(kinds[0]) : null;
      // Saves, renames and document deletes: per document operation, from the document operations.
      const docOp = D.hasDocOps ? { MODIFY: 'Update', RENAME: 'Rename', DEL: 'Delete' }[k] : null, dT = docOp ? D.doc(docOp) : null;
      const dC = dT && k === 'MODIFY' ? D.doc('Update', 'Content replaced') || dT : dT;
      if (dC) put('p95Ms', n(dC.Dur95), { MODIFY: 'time per save, first byte to commit', RENAME: 'time per rename, copy to delete', DEL: 'per delete of a document' }[k]);
      else if (k === 'UPLOAD' && n(up.Files) > 0) put('p95Ms', n(up.Dur95), 'time per file, first byte to commit');
      else if (o) put('p95Ms', n(o.E2E95), 'per request: ' + opName(o.OperationName));
      else put('p95Ms', n(D.overview.E2E95), 'per request, every request of ' + app);
      put('opsPerSec', n(dv.peakOpsPerSec), 'peak, by the second each request completed');
      if (dT && n(dT.Ops) > 0) put('errorPct', 100 * (n(dT.Failed) || 0) / n(dT.Ops), 'of ' + PL.int(n(dT.Ops)) + ' ' + { MODIFY: 'saves and property changes', RENAME: 'renames', DEL: 'document deletes' }[k]);
      else if (T.requests) put('errorPct', 100 * T.failed / T.requests, 'of ' + PL.int(T.requests) + ' ' + (kinds ? SUB_WHAT[k] : 'requests'));
      put('throttled', n(dv.throttled) || 0, 'every request of ' + app + ' in the window');
      const p = n((run.planned || {})[k]), got = loggedCount(k);
      if (p > 0 && !isNaN(got)) put('plannedPct', 100 * got / p, PL.int(got) + ' of ' + PL.int(p) + ' planned');
      return { values: m, basis: basis };
    };
    A.subResults = A.subTests.map(function (k) {
      const r = withPlan(subResult(k));
      if (r.seen) { const mm = subMetrics(k); r.metrics = mm.values; r.metricBasis = mm.basis; }
      return r;
    });

    // ---- recommendations
    if (!ev.settled) rec('info', 'Analyse again 15 to 20 minutes after the end of the window (the tool does it automatically while it is open), so that late log records are included.');
    if (ev.missing.length) rec('warn', 'Check the diagnostic setting of the blob service: Azure Monitor counted ' + ev.missing.join(', ') + ' requests that are not in the logs. Turn on StorageRead, StorageWrite and StorageDelete, sent to this workspace.');
    if (errs.throttled) rec('warn', 'Azure Storage throttled ' + PL.int(errs.throttled) + ' request(s). Spread the load or lower the application\'s parallelism, and check the scalability targets of the account and of single blobs.');
    if (errs.auth) rec('bad', PL.int(errs.auth) + ' request(s) were refused (HTTP 401/403): check the application\'s identity and role assignments, SAS expiry and the account firewall.');
    if (errs.server) rec('bad', PL.int(errs.server) + ' request(s) failed on the server side or timed out: repeat the test and, if it persists, open a support case with the request IDs from the logs.');
    if (errs.client && !errs.server) rec('info', 'Review the ' + PL.int(errs.client) + ' client-side status(es) in the errors table: 404 on reads usually means the application looked for a document that does not exist.');
    if (pc && pc.outsidePct >= 70 && (u || d)) rec('info', 'Most of the time was spent moving data between ' + app + ' and Azure Storage. Keep the application servers in the same Azure region as the storage account, use a private endpoint, and check the bandwidth of the servers.');
    if (run.filter && !(run.filter.ips || []).length && !run.filter.userAgent && !run.filter.identity && (D.callers || []).length > 1) rec('warn', 'Repeat the capture with a filter on the application server\'s caller IP or identity (see the callers table), so other traffic does not mix in.');
    if (!A.targets.length) rec('info', 'Add acceptance targets in Settings (upload and download throughput, request time p95) so every capture states pass or fail.');
    rec('info', 'Compare this capture with a capture of the same sub-tests on today\'s on-premises storage, or with the tool\'s own tests (Results & reports, Compare selected), to see the difference in the same terms.');
    return A;
  };

  // ---------------------------------------------------------------- report
  function fillSeries(D, act, t0, t1) {
    const bin = (act.binSec || 1) * 1000;
    const by = {};
    D.series.forEach(function (r) { by[ms(r.T)] = r; });
    const out = [];
    for (let t = Math.floor(t0 / bin) * bin; t <= t1; t += bin) out.push(by[t] || { T: new Date(t).toISOString() });
    return out;
  }

  function captureLogs(sec, rows, doc) {
    const num = function (v) { const x = Number(v); return isNaN(x) ? 0 : x; };
    const failed = rows.filter(function (r) { return !(num(r.StatusCode) >= 200 && num(r.StatusCode) < 400); });
    const limit = (doc && doc.rowLimit) || 10000;
    sec.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('Request rows attached', PL.int(rows.length), rows.length >= limit ? 'the first ' + PL.int(limit) + ' matching requests (failed ones first); the analysis above counts every request' : 'every matching request in the window', 'accent'),
      kpi('Failed rows', PL.int(failed.length), 'status 400 or above, or no status', failed.length ? 'warn' : 'ok'),
      kpi('TLS / authentication', Array.from(new Set(rows.map(function (r) { return r.TlsVersion; }).filter(Boolean))).join(', ') + ' \u00b7 ' + Array.from(new Set(rows.map(function (r) { return r.AuthenticationType; }).filter(Boolean))).join(', '), 'as logged by Azure Storage')), 3));
    sec.appendChild(card('Logged requests', table([
      { label: 'TimeGenerated (UTC)', value: function (r) { return String(r.TimeGenerated || '').replace('T', ' ').substring(0, 23); } },
      { label: 'Operation', value: function (r) { return r.OperationName; } },
      { label: 'Status', value: function (r) { return r.StatusCode; }, num: true },
      { label: 'Duration ms', value: function (r) { return PL.int(num(r.DurationMs)); }, sort: function (r) { return num(r.DurationMs); }, num: true },
      { label: 'Server ms', value: function (r) { return PL.int(num(r.ServerLatencyMs)); }, sort: function (r) { return num(r.ServerLatencyMs); }, num: true },
      { label: 'Request bytes', value: function (r) { return PL.int(num(r.RequestBodySize)); }, sort: function (r) { return num(r.RequestBodySize); }, num: true },
      { label: 'Response bytes', value: function (r) { return PL.int(num(r.ResponseBodySize)); }, sort: function (r) { return num(r.ResponseBodySize); }, num: true },
      { label: 'Caller', value: function (r) { return String(r.CallerIpAddress || '').replace(/:\d+$/, ''); }, cls: 'small' },
      { label: 'Blob', value: function (r) { return blobOf(r.ObjectKey); }, cls: 'mono small wrap' }
    ], rows, { limit: 60 })));
    sec.appendChild(note('One row per request as Azure Storage logged it (StorageBlobLogs). TimeGenerated behaves as the completion time of each request; DurationMs is the end-to-end time at the storage front end and ServerLatencyMs the processing time inside Azure Storage. The full rows are in the AI analysis pack and in azure-logs.json.'));
  }
  R.captureLogs = captureLogs;

  R.renderCapture = function (root, bundle, ctx) {
    ctx = ctx || {};
    if (bundle.run.storage === 'onprem' && R.op) return R.op.renderCapture(root, bundle, ctx);
    R._charts = [];
    R._secNo = 0;
    const run = bundle.run, D = data(bundle), info = R.tcInfo(run), act = bundle.azureActivity || {};
    const t0 = ms(run.startUtc), t1 = ms(run.endUtc);
    const app = run.application || '', appText = appOf(run);
    const f = run.filter || {};
    const markers = (run.markers || []).map(function (m) { return { x: ms(m.utc), label: m.label, color: '#5c6b85' }; });
    const d = { isFs: false, windows: [{ iter: 1, t0: 0, t1: run.durationMs, startUtc: run.startUtc, endUtc: run.endUtc }], abs: function (x) { return t0 + x; } };
    PL.clear(root);
    const doc = h('div', { class: 'rpt' });
    root.appendChild(doc);
    doc.appendChild(X.cover({
      customer: run.customer, eyebrow: (app ? app + ' activity' : 'Application activity') + ' on Azure Blob Storage \u00b7 ' + info.title,
      title: run.name || info.title, subtitle: info.text + ' Every figure comes from what Azure recorded for the window; the capture itself sent no requests to the storage account.',
      generated: ctx.generatedUtc,
      meta: [['Capture ID', run.runId], ['Window (local)', PL.local(run.startUtc) + ' \u2192 ' + PL.local(run.endUtc)], ['Window (UTC)', PL.utc(run.startUtc) + ' \u2192 ' + PL.utc(run.endUtc)],
        ['Duration', PL.dur(run.durationMs) + (run.window && run.window.source === 'live' ? ' (live capture)' : ' (time window)')], ['Storage account', (run.target && run.target.accountName) || '-'], ['Requests counted', f.text || 'Every caller']]
          .concat(run.onprem && run.onprem.path ? [['On-premises storage', (run.onprem.kindText || 'Folder') + ': ' + run.onprem.path]] : [])
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    const A = R.captureAssess(bundle);
    doc.appendChild(R.summaryBlock(A));
    if (ctx.azureActions) doc.appendChild(ctx.azureActions('activity'));

    if (!D || !(D.requests > 0) || A.noActivity) {
      if (A.subResults.length) doc.appendChild(subTestSection(A));
      const s = section('1', 'Window and filter', A.noActivity ? 'What this capture covers.' : 'What this capture covers. The analysis appears here once Azure has published the request logs.');
      s.appendChild(card('Capture', kv(captureKv(run, act))));
      doc.appendChild(s);
      doc.appendChild(X.azureSection('2', bundle, d, ctx));
      if (R.op && R.op.doc(bundle)) doc.appendChild(R.op.captureSection(bundle));
      doc.appendChild(X.conclusionSection(A));
      doc.appendChild(methodSection(bundle, A, ctx));
      doc.appendChild(X.footer(ctx.data));
      R.drawCharts();
      return doc;
    }
    const dv = D.derived, tot = kindTotals(D), errs = A.errors, up = D.uploads || {};
    doc.appendChild(subTestSection(A));
    if (D.hasDocOps) doc.appendChild(docOpsSection(D, run, bundle));

    // 1. Key results
    const s1 = section('1', 'Key results', 'What ' + appText + ' did on the storage account in the window, as Azure Storage logged it.');
    const tiles = h('div', { class: 'rpt-kpis' });
    tiles.appendChild(kpi('Requests counted', PL.int(D.requests), PL.int(n(D.overview.Callers)) + ' caller(s) \u00b7 ' + PL.int(n(D.overview.Blobs)) + ' blobs or containers', 'accent'));
    const uq = rateOf(dv, 'upload'), dq = rateOf(dv, 'download');
    if (uq) tiles.appendChild(kpi('Uploaded', PL.mibps(uq.mibps), PL.bytes(dv.upload.bytes) + ' \u00b7 ' + PL.int(n(up.CommittedFiles) || 0) + ' files committed' + (uq.docs && uq.requests < dv.upload.requests ? ' \u00b7 documents of 64 KiB or more' : ''), 'accent'));
    if (dq) tiles.appendChild(kpi('Downloaded', PL.mibps(dq.mibps), PL.bytes(dv.download.bytes) + ' \u00b7 ' + PL.int(dv.download.requests) + ' requests' + (dq.docs && dq.requests < dv.download.requests ? ' \u00b7 ' + PL.int(dq.requests) + ' documents: rate of those' : ''), 'accent'));
    tiles.appendChild(kpi('Request time', PL.ms(n(D.overview.E2E50)) + ' p50', 'p95 ' + PL.ms(n(D.overview.E2E95)) + ' \u00b7 p99 ' + PL.ms(n(D.overview.E2E99))));
    tiles.appendChild(kpi('Azure Storage processing', PL.ms(n(D.overview.Srv50)) + ' p50', 'p95 ' + PL.ms(n(D.overview.Srv95)) + ' (ServerLatencyMs)'));
    if (dv.peakOpsPerSec) tiles.appendChild(kpi('Requests per second', PL.int(dv.peakOpsPerSec) + ' peak', 'p95 ' + PL.int(dv.p95OpsPerSec) + ' \u00b7 average ' + PL.num(dv.opsPerSec, 1)));
    if (dv.peakInFlight) tiles.appendChild(kpi('In flight', flight(dv.peakInFlight) + ' peak', 'average ' + PL.num(dv.avgInFlight, 1) + ' requests at once'));
    tiles.appendChild(kpi('Failed / throttled', PL.int(n(dv.failed) || 0) + ' / ' + PL.int(n(dv.throttled) || 0), errs.total ? 'see Errors and throttling' : 'every request succeeded', errs.server || errs.auth || errs.network ? 'bad' : errs.total ? 'warn' : 'ok'));
    s1.appendChild(balance(tiles, 4));
    s1.appendChild(card('Activity by kind', table([
      { label: 'Kind', render: function (k) { return h('span', null, h('i', { class: 'rpt-dot', style: { background: KIND[k].color } }), KIND[k].label); }, value: function (k) { return k; } },
      { label: 'Requests', value: function (k) { return PL.int(tot[k].requests); }, sort: function (k) { return tot[k].requests; }, num: true },
      { label: 'Failed', value: function (k) { return PL.int(tot[k].failed); }, num: true },
      { label: 'Data in', value: function (k) { return PL.bytes(tot[k].bytesIn); }, sort: function (k) { return tot[k].bytesIn; }, num: true },
      { label: 'Data out', value: function (k) { return PL.bytes(tot[k].bytesOut); }, sort: function (k) { return tot[k].bytesOut; }, num: true },
      { label: 'Average time', value: function (k) { return PL.ms(tot[k].e2eAvg); }, num: true },
      { label: 'Of which Azure Storage', value: function (k) { return PL.ms(tot[k].srvAvg); }, num: true },
      { label: 'Busy time', value: function (k) { const b = D.busyOf(k); return b ? PL.dur(busyMs(b)) : '-'; }, num: true },
      { label: 'Peak in flight', value: function (k) { const b = D.busyOf(k); return b ? flight(b.Peak) : '-'; }, num: true }
    ], Object.keys(tot), { compact: true, sortable: false })));
    doc.appendChild(s1);

    // 2. Over time
    const s2 = section('2', 'Activity over time', 'Requests and data per ' + (act.binSec || 1) + '-second interval (UTC), by when Azure Storage completed them. Vertical lines are the markers set during a live capture.');
    const ser = fillSeries(D, act, t0, t1), bin = act.binSec || 1;
    const pts = function (key, div) { return ser.map(function (r) { return [ms(r.T) + bin * 500, (n(r[key]) || 0) / div]; }); };
    const xopt = { type: 'time', min: t0, max: t1 };
    s2.appendChild(card('Requests per second', chart(PLC.line, {
      series: [['Uploads', 'Uploads', KIND.Upload.color], ['Downloads', 'Downloads', KIND.Download.color], ['Lookups', 'Listing and properties', KIND.Lookup.color], ['Changes', 'Other changes and deletes', KIND.Change.color]]
        .map(function (s) { return { name: s[1], color: s[2], points: pts(s[0], bin) }; })
        .concat([{ name: 'Failed', color: '#c8384a', dash: true, width: 1.5, points: pts('Failed', bin) }])
        .filter(function (s) { return s.points.some(function (p) { return p[1] > 0; }); }),
      x: xopt, markers: markers, height: 250, y: { format: fmtAuto, label: 'requests/s' }
    })));
    const g2 = h('div', { class: 'rpt-grid2' });
    g2.appendChild(card('Data moved (MiB/s)', chart(PLC.line, {
      series: [{ name: 'Uploaded (into Azure)', color: KIND.Upload.color, points: pts('BytesIn', bin * PL.MiB), area: true }, { name: 'Downloaded (out of Azure)', color: KIND.Download.color, points: pts('BytesOut', bin * PL.MiB), area: true }]
        .filter(function (s) { return s.points.some(function (p) { return p[1] > 0; }); }),
      x: xopt, markers: markers, height: 220, y: { format: fmtAuto, label: 'MiB/s' }, empty: 'No data moved'
    })));
    const minuteKeys = Array.from(new Set(D.minutes.map(function (m) { return m.Minute; }))).sort();
    const busyByMin = {};
    D.minutes.forEach(function (m) { busyByMin[m.Minute] = (busyByMin[m.Minute] || 0) + (n(m.BusyMs) || 0); });
    // Requests in flight per timeline bin (from the time slices each request was running in); older analyses: per minute.
    if (D.flight.length) {
      const fby = {};
      D.flight.forEach(function (r) { fby[ms(r.T)] = r; });
      const fpts = function (key) { return ser.map(function (r) { const x = fby[ms(r.T)]; return [ms(r.T) + bin * 500, x ? n(x[key]) || 0 : 0]; }); };
      g2.appendChild(card('Requests in flight', chart(PLC.line, {
        series: [{ name: 'Average over ' + bin + ' s', color: '#5b4bb7', points: fpts('Avg'), area: true }, { name: 'Peak', color: '#8f7fe0', dash: true, width: 1.3, points: fpts('Peak') }],
        x: xopt, markers: markers, height: 220, y: { format: fmtAuto, label: 'requests running' }
      })));
    } else {
      g2.appendChild(card('Requests in flight (average per minute)', chart(PLC.line, {
        series: [{ name: 'Average in flight', color: '#5b4bb7', points: minuteKeys.map(function (k) { return [ms(k) + 30000, busyByMin[k] / 60000]; }), area: true, dots: true }],
        x: { type: 'time' }, markers: markers, height: 220, y: { format: fmtAuto }
      })));
    }
    s2.appendChild(g2);
    const latSeries = [];
    const perBin = run.durationMs <= 20 * 60000 && ser.length && ser.some(function (r) { return r.UploadMs !== undefined; });
    ['Upload', 'Download', 'Lookup'].forEach(function (k) {
      if (perBin) {
        const cnt = { Upload: 'Uploads', Download: 'Downloads', Lookup: 'Lookups' }[k];
        if (!ser.some(function (r) { return n(r[cnt]) > 0; })) return;
        latSeries.push({ name: KIND[k].short, color: KIND[k].color, points: ser.map(function (r) { const c = n(r[cnt]) || 0; return [ms(r.T) + bin * 500, c ? n(r[k + 'Ms']) / c : null]; }) });
        const last = latSeries[latSeries.length - 1];
        last.dots = last.points.filter(function (p) { return p[1] !== null; }).length <= 240;
        return;
      }
      const list = D.minutes.filter(function (m) { return m.Kind === k; });
      if (!list.length) return;
      latSeries.push({ name: KIND[k].short + ' average', color: KIND[k].color, points: list.map(function (m) { return [ms(m.Minute) + 30000, n(m.E2EAvg)]; }), dots: true });
      latSeries.push({ name: KIND[k].short + ' p95', color: KIND[k].color, dash: true, width: 1.3, points: list.map(function (m) { return [ms(m.Minute) + 30000, n(m.E2E95)]; }) });
    });
    s2.appendChild(card(perBin ? 'Request time (DurationMs), average per ' + bin + ' s' : 'Request time per minute (DurationMs)', chart(PLC.line, { series: latSeries, x: perBin ? xopt : { type: 'time' }, markers: markers, height: 230, y: { format: msAxis } })));
    if ((run.markers || []).length) s2.appendChild(card('Markers', table([
      { label: '#', value: function (m) { return m.seq; }, num: true },
      { label: 'Time (UTC)', value: function (m) { return PL.utc(m.utc, true); } },
      { label: 'Since start', value: function (m) { return PL.dur(ms(m.utc) - t0); }, num: true },
      { label: 'Marker', value: function (m) { return m.label; } },
      { label: 'Note', value: function (m) { return m.text; }, cls: 'wrap' }
    ], run.markers, { compact: true, sortable: false })));
    doc.appendChild(s2);

    // 3. Operations
    const s3 = section('3', 'Operations', 'Every REST operation ' + appText + ' used, with Azure Storage\'s own timings. DurationMs runs from the first to the last byte at the storage front end (it includes moving the data between the application and Azure); ServerLatencyMs is the processing inside Azure Storage; the difference is the network and transfer part.');
    s3.appendChild(card('By operation', table([
      { label: 'Kind', value: function (o) { return KIND[o.Kind] ? KIND[o.Kind].short : o.Kind; } },
      { label: 'Operation', value: function (o) { return o.OperationName; }, title: 'REST operation as Azure logs it' },
      { label: 'Requests', value: function (o) { return PL.int(n(o.Requests)); }, sort: function (o) { return n(o.Requests); }, num: true },
      { label: 'Failed', value: function (o) { return PL.int(n(o.Failed)); }, sort: function (o) { return n(o.Failed); }, num: true },
      { label: 'Per second', value: function (o) { const sp = ms(o.Last) - ms(o.First); return sp > 0 ? PL.num(n(o.Requests) / (sp / 1000), 1) : '-'; }, num: true, title: 'Requests divided by the time from the first to the last of them' },
      { label: 'Data in', value: function (o) { return PL.bytes(n(o.BytesIn)); }, sort: function (o) { return n(o.BytesIn); }, num: true },
      { label: 'Data out', value: function (o) { return PL.bytes(n(o.BytesOut)); }, sort: function (o) { return n(o.BytesOut); }, num: true },
      { label: 'p50', value: function (o) { return PL.ms(n(o.E2E50)); }, sort: function (o) { return n(o.E2E50); }, num: true },
      { label: 'p95', value: function (o) { return PL.ms(n(o.E2E95)); }, sort: function (o) { return n(o.E2E95); }, num: true },
      { label: 'p99', value: function (o) { return PL.ms(n(o.E2E99)); }, sort: function (o) { return n(o.E2E99); }, num: true },
      { label: 'Server p50', value: function (o) { return PL.ms(n(o.Srv50)); }, num: true },
      { label: 'Server p95', value: function (o) { return PL.ms(n(o.Srv95)); }, num: true },
      { label: 'Transfer p50', value: function (o) { return PL.ms(n(o.Net50)); }, num: true, title: 'DurationMs minus ServerLatencyMs' }
    ], D.ops, { compact: true })));
    const top = D.ops.slice().sort(function (a, b) { return n(b.Requests) - n(a.Requests); }).slice(0, 8);
    s3.appendChild(card('Where the time goes (average per request)', chart(PLC.bars, {
      categories: top.map(function (o) { return o.OperationName; }), stacked: true, height: 240,
      series: [
        { name: 'Azure Storage processing (ServerLatencyMs)', color: '#5b4bb7', values: top.map(function (o) { return Math.min(n(o.SrvAvg), n(o.E2EAvg)) || 0; }) },
        { name: 'Network and transfer (DurationMs - ServerLatencyMs)', color: '#d9701f', values: top.map(function (o) { return Math.max(0, n(o.E2EAvg) - n(o.SrvAvg)) || 0; }) }
      ], y: { format: msAxis }
    })));
    if (A.pace) s3.appendChild(note(A.bott ? A.bott.text : '', 'info'));
    doc.appendChild(s3);

    // 4. Uploads
    if (n(up.Files) > 0) {
      const s4 = section('4', 'Uploads (writes into Azure)', 'One row per upload ' + appText + ' made: the requests that saved one version of a blob, from the first byte Azure Storage received for it to the commit (Put Blob, or Put Block List after the blocks). A document saved twice counts twice.');
      const files = D.uploadFiles;
      s4.appendChild(balance(h('div', { class: 'rpt-kpis' },
        kpi('Files committed', PL.int(n(up.CommittedFiles)) + ' / ' + PL.int(n(up.Files)), (up.NewFiles !== undefined ? PL.int(n(up.NewFiles)) + ' new, ' + PL.int(n(up.UpdatedFiles)) + ' replacing stored documents' + (n(up.MultiPart) ? ' \u00b7 ' : '') : '') + (n(up.MultiPart) ? PL.int(n(up.MultiPart)) + ' uploaded in blocks' : up.NewFiles !== undefined ? '' : 'each in one request'), n(up.CommittedFiles) < n(up.Files) ? 'warn' : 'ok'),
        kpi('Data', PL.bytes(n(up.Bytes)), uq ? PL.mibps(uq.mibps) + (uq.docs && uq.requests < dv.upload.requests ? ' for documents of 64 KiB or more, ' + PL.mibps(dv.upload.mibps) + ' for every upload' : ' while uploading') : ''),
        kpi('Time per file', PL.ms(n(up.Dur50)) + ' p50', 'p95 ' + PL.ms(n(up.Dur95)) + ' \u00b7 p99 ' + PL.ms(n(up.Dur99)), 'accent'),
        kpi('Slowest file', PL.ms(n(up.DurMax)), 'average ' + PL.ms(n(up.DurAvg))),
        kpi('Upload period', up.FirstStart && up.LastCommit ? PL.dur(ms(up.LastCommit) - ms(up.FirstStart)) : '-', 'first byte to last commit'),
        kpi('Peak throughput', PL.mibps(peakRate(D, 'BytesIn', act).mibps), 'best ' + peakRate(D, 'BytesIn', act).seconds + '-second average')), 3));
      const gantt = files.filter(function (x) { return x.Start; }).slice(0, 400).map(function (x) {
        const s = ms(x.Start) - t0, e = (x.Committed ? ms(x.Committed) : ms(x.End)) - t0;
        const tip = '<div class="plc-tip-h">' + PL.esc(blobOf(x.ObjectKey)) + '</div><div class="plc-tip-r">Size<b>' + PL.bytes(n(x.Bytes)) + '</b></div><div class="plc-tip-r">Time<b>' + PL.ms(n(x.DurMs)) + '</b></div><div class="plc-tip-r">Requests<b>' + PL.int(n(x.Requests)) + '</b></div>';
        return { label: blobOf(x.ObjectKey).split('/').pop(), start: s, end: Math.max(e, s + 1), color: KIND.Upload.color, failed: !x.Committed, tip: tip };
      });
      const g4 = h('div', { class: 'rpt-grid2' });
      g4.appendChild(card('Files over time' + (files.length > 400 ? ' (first 400)' : ''), chart(PLC.gantt, { rows: gantt, xLabel: 'time since the window start', margin: { l: 150 } })));
      g4.appendChild(card('Time per file', chart(PLC.hist, { values: files.map(function (x) { return n(x.DurMs); }).filter(function (v) { return v >= 0; }), color: KIND.Upload.color, height: 220, yLabel: 'files' })));
      s4.appendChild(g4);
      s4.appendChild(card('Slowest files', table([
        { label: 'Blob', value: function (x) { return blobOf(x.ObjectKey); }, cls: 'mono small wrap' },
        { label: 'Size', value: function (x) { return PL.bytes(n(x.Bytes)); }, sort: function (x) { return n(x.Bytes); }, num: true },
        { label: 'Requests', value: function (x) { return PL.int(n(x.Requests)); }, num: true },
        { label: 'Time', value: function (x) { return PL.ms(n(x.DurMs)); }, sort: function (x) { return n(x.DurMs); }, num: true },
        { label: 'MiB/s', value: function (x) { return n(x.DurMs) > 0 ? PL.num(n(x.Bytes) / PL.MiB / (n(x.DurMs) / 1000), 2) : '-'; }, num: true },
        files.length && files[0].Update !== undefined ? { label: 'Saved as', value: function (x) { return x.Update === true ? 'update' : 'new document'; } } : null,
        { label: 'Committed (UTC)', value: function (x) { return x.Committed ? PL.utc(x.Committed, true) : 'not committed'; } }
      ].filter(Boolean), files.slice().sort(function (a, b) { return (n(b.DurMs) || 0) - (n(a.DurMs) || 0); }).slice(0, 20), { compact: true })));
      s4.appendChild(sizeTable(D, 'Upload'));
      if (files.length < n(up.Files)) s4.appendChild(note('The table and chart show the first ' + PL.int(files.length) + ' of ' + PL.int(n(up.Files)) + ' files; the statistics above count every file.', 'info'));
      doc.appendChild(s4);
    }

    // 5. Downloads
    if (tot.Download) {
      const g = D.mainOp('Download');
      const s5 = section('5', 'Downloads (reads out of Azure)', 'Every read of blob content (Get Blob), by size: small reads are dominated by the time per request, large ones by bandwidth.');
      s5.appendChild(balance(h('div', { class: 'rpt-kpis' },
        kpi('Read requests', PL.int(tot.Download.requests), PL.int(tot.Download.failed) + ' failed', tot.Download.failed ? 'warn' : 'ok'),
        kpi('Data', PL.bytes(tot.Download.bytesOut), dq ? PL.mibps(dq.mibps) + (dq.docs && dq.requests < dv.download.requests ? ' for ' + PL.int(dq.requests) + ' documents of 64 KiB or more, ' + PL.mibps(dv.download.mibps) + ' for every read' : ' while downloading') : ''),
        g ? kpi('Time per read', PL.ms(n(g.E2E50)) + ' p50', 'p95 ' + PL.ms(n(g.E2E95)) + ' \u00b7 p99 ' + PL.ms(n(g.E2E99)), 'accent') : null,
        kpi('Peak throughput', PL.mibps(peakRate(D, 'BytesOut', act).mibps), 'best ' + peakRate(D, 'BytesOut', act).seconds + '-second average')), 4));
      s5.appendChild(sizeTable(D, 'Download'));
      const slow = D.slowest.filter(function (r) { return r.OperationName === 'GetBlob' || r.OperationName === 'QueryBlobContents'; });
      if (slow.length) s5.appendChild(card('Slowest reads', slowTable(slow)));
      doc.appendChild(s5);
    }

    // 6. Requests per second and concurrency
    const s6 = section('6', 'Requests per second and concurrency', 'Requests per second count each request in the second Azure Storage completed it. "In flight" is the number of requests running at the same time, averaged over each ' + PL.int(dv.sliceMs || 250) + ' ms slice from each request\'s start and end (a request counts for the part of the slice it was running); busy time is the time in which requests of that kind were running.');
    s6.appendChild(card('Per kind', table([
      { label: 'Kind', value: function (r) { return r.Kind === 'All' ? 'All requests' : (KIND[r.Kind] || {}).label || r.Kind; } },
      { label: 'Requests', value: function (r) { return PL.int(n(r.Total)); }, num: true },
      { label: 'Peak per second', value: function (r) { return PL.int(n(r.Peak)); }, num: true },
      { label: 'p95 per second', value: function (r) { return PL.int(n(r.P95)); }, num: true },
      { label: 'Median per second', value: function (r) { return PL.int(n(r.P50)); }, num: true, title: 'Over the seconds with at least one request' },
      { label: 'Active seconds', value: function (r) { return PL.int(n(r.ActiveSeconds)); }, num: true },
      { label: 'Busy time', value: function (r) { const b = D.busyOf(r.Kind); return b ? PL.dur(busyMs(b)) : '-'; }, num: true },
      { label: 'Peak in flight', value: function (r) { const b = D.busyOf(r.Kind); return b ? flight(b.Peak) : '-'; }, num: true, title: 'The busiest slice' },
      { label: 'Average in flight', value: function (r) { const b = D.busyOf(r.Kind); return b ? PL.num(n(b.Avg), 1) : '-'; }, num: true, title: 'Average over the busy time' }
    ], D.seconds.slice().sort(function (a, b) { return (a.Kind === 'All' ? -1 : 0) - (b.Kind === 'All' ? -1 : 0) || n(b.Total) - n(a.Total); }), { compact: true, sortable: false })));
    if (D.topSeconds.length) s6.appendChild(card('Busiest seconds', table([
      { label: 'Second (UTC)', value: function (r) { return PL.utc(r.S, false); } },
      { label: 'Requests', value: function (r) { return PL.int(n(r.Requests)); }, num: true },
      { label: 'Uploads', value: function (r) { return PL.int(n(r.Uploads)); }, num: true },
      { label: 'Downloads', value: function (r) { return PL.int(n(r.Downloads)); }, num: true },
      { label: 'Failed', value: function (r) { return PL.int(n(r.Failed)); }, num: true },
      { label: 'Data in', value: function (r) { return PL.bytes(n(r.BytesIn)); }, num: true },
      { label: 'Data out', value: function (r) { return PL.bytes(n(r.BytesOut)); }, num: true },
      { label: 'p95 time', value: function (r) { return PL.ms(n(r.E2E95)); }, num: true }
    ], D.topSeconds, { compact: true })));
    s6.appendChild(note('These figures describe what ' + appText + ' asked for, not the limits of the storage account: a Premium block blob account serves far more requests per second than one application usually sends. If request times grow while the rate grows (compare the busiest seconds with the typical time), requests queue somewhere - in the application, the network or, with throttling, in Azure Storage.', 'info'));
    doc.appendChild(s6);

    // 7. Errors
    const s7 = section('7', 'Errors and throttling', errs.total ? PL.int(errs.total) + ' request(s) did not succeed.' : 'No failed or throttled requests were logged.');
    if (errs.total) {
      s7.appendChild(balance(h('div', { class: 'rpt-kpis' }, ['throttled', 'server', 'auth', 'network', 'client'].filter(function (k) { return errs[k]; }).map(function (k) {
        return kpi({ throttled: 'Throttled', server: 'Server errors', auth: 'Refused (401/403)', network: 'Interrupted', client: 'Client status (4xx)' }[k], PL.int(errs[k]), ERR_TEXT[k], k === 'client' ? 'warn' : 'bad');
      })), 4));
      s7.appendChild(table([
        { label: 'Operation', value: function (r) { return r.OperationName; } },
        { label: 'Status', value: function (r) { return r.StatusCode; }, num: true },
        { label: 'Status text', value: function (r) { return r.StatusText; } },
        { label: 'Azure Monitor response type', value: function (r) { return r.MetricResponseType; } },
        { label: 'Requests', value: function (r) { return PL.int(n(r.Requests)); }, sort: function (r) { return n(r.Requests); }, num: true },
        { label: 'First (UTC)', value: function (r) { return PL.utc(r.First, true); } },
        { label: 'Last (UTC)', value: function (r) { return PL.utc(r.Last, true); } },
        { label: 'Example blob', value: function (r) { return blobOf(r.Example); }, cls: 'mono small wrap' }
      ], errs.rows, { compact: true }));
      s7.appendChild(note('Client statuses such as 404 (BlobNotFound) or 409 are answers to the application\'s own requests, for example checking whether a document exists before creating it, and are often expected. Throttling (503), timeouts and server errors (500) point to load or service problems; 401 and 403 to identity, SAS or firewall settings.', 'info'));
    } else s7.appendChild(note('Every one of the ' + PL.int(D.requests) + ' requests returned a success status.', 'ok'));
    doc.appendChild(s7);

    // 8. Callers
    const s8 = section('8', 'Callers and what was counted', 'Who made the requests, as Azure Storage saw them: caller IP address, identity, authentication and user agent. Use these to filter a capture to the application\'s own requests.');
    const all = n(D.scope.All) || 0, toolN = n(D.scope.Tool) || 0, azN = n(D.scope.Azure) || 0;
    s8.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('All requests in the window', PL.int(all), 'every caller of ' + ((run.target && run.target.accountName) || 'the account')),
      kpi('Counted for this capture', PL.int(D.requests), f.text || '', 'accent'),
      kpi('This tool\'s own requests', PL.int(toolN), f.excludeTool === false ? 'counted' : 'left out'),
      D.scope.Azure !== undefined ? kpi('Azure\'s own requests', PL.int(azN), (f.excludeAzure ? 'left out' : 'counted') + ': the storage resource provider and Microsoft Defender for Cloud') : null,
      kpi('Other callers left out', PL.int(Math.max(0, all - D.requests - (f.excludeTool === false ? 0 : toolN) - (f.excludeAzure ? azN : 0))), 'did not match the filter')), 4));
    s8.appendChild(card('Callers', table([
      { label: 'Caller IP', value: function (c) { return c.Ip; }, cls: 'mono' },
      { label: 'Authentication', value: function (c) { return c.AuthenticationType; } },
      { label: 'Identity', value: function (c) { return c.Upn || (c.ObjectId ? 'object ' + c.ObjectId : '') + (c.AppId ? (c.ObjectId ? ' \u00b7 ' : '') + 'app ' + c.AppId : ''); }, cls: 'small wrap' },
      { label: 'User agent', value: function (c) { return c.UserAgent + (R.isAzureSvc(c.UserAgent) ? ' (Azure itself: ' + R.azureSvcName(c.UserAgent) + ')' : ''); }, cls: 'small wrap' },
      { label: 'Requests', value: function (c) { return PL.int(n(c.Requests)); }, sort: function (c) { return n(c.Requests); }, num: true },
      { label: 'Data in', value: function (c) { return PL.bytes(n(c.BytesIn)); }, num: true },
      { label: 'Data out', value: function (c) { return PL.bytes(n(c.BytesOut)); }, num: true },
      { label: 'Operations', value: function (c) { return c.Ops; }, cls: 'small wrap' }
    ], D.callers, { compact: true, limit: 20 })));
    const g8 = h('div', { class: 'rpt-grid2' });
    g8.appendChild(card('Containers and top-level folders', table([
      { label: 'Container', value: function (c) { return c.Container || '(account)'; } },
      { label: 'Folder', value: function (c) { return c.Folder || '-'; } },
      { label: 'Requests', value: function (c) { return PL.int(n(c.Requests)); }, sort: function (c) { return n(c.Requests); }, num: true },
      { label: 'Blobs', value: function (c) { return PL.int(n(c.Blobs)); }, num: true },
      { label: 'Data in', value: function (c) { return PL.bytes(n(c.BytesIn)); }, num: true },
      { label: 'Data out', value: function (c) { return PL.bytes(n(c.BytesOut)); }, num: true }
    ], D.containers, { compact: true, limit: 12 })));
    g8.appendChild(card('How the requests were made', table([
      { label: 'TLS', value: function (c) { return c.TlsVersion; } },
      { label: 'Authentication', value: function (c) { return c.AuthenticationType; } },
      { label: 'Protocol', value: function (c) { return c.Protocol; } },
      { label: 'Traffic', value: function (c) { return c.TrafficClassification; }, title: 'TrafficClassification as Azure logs it' },
      { label: 'Requests', value: function (c) { return PL.int(n(c.Requests)); }, num: true }
    ], D.connections, { compact: true, sortable: false })));
    s8.appendChild(g8);
    s8.appendChild(note('With a private endpoint Azure logs the application server\'s private IP address; over the public endpoint it logs the public or NAT address. A managed identity or service principal appears as its object and application ID, a user as the user principal name.'));
    doc.appendChild(s8);

    // 9. Completeness
    const ev = A.evidence;
    const s9 = section('9', 'Are the logs complete?', 'The request logs are the source of every figure above, so the report checks them against Azure Monitor, which counts every transaction on the account independently.');
    s9.appendChild(balance(h('div', { class: 'rpt-kpis' },
      kpi('Logs read', act.fetchedUtc ? PL.local(act.fetchedUtc) : '-', ev.settled ? 'at least 20 minutes after the window: settled' : 'less than 20 minutes after the window: may still grow', ev.settled ? 'ok' : 'warn'),
      kpi('Log delay', PL.dur(n(D.overview.IngestAvgMs)) + ' average', 'longest ' + PL.dur(n(D.overview.IngestMaxMs)) + ' from request to Log Analytics'),
      ev.hasMetrics ? kpi('Logged vs Azure Monitor', PL.pct(100 * ev.coverage, 0), PL.int(ev.logs) + ' log records, ' + PL.int(ev.metrics) + ' transactions (every caller, same minutes)', ev.missing.length ? 'warn' : 'ok') : kpi('Azure Monitor', 'not attached', 'metrics compare the counts', 'warn')), 3));
    if (ev.hasMetrics) s9.appendChild(card('Per operation, every caller, ' + PL.hhmm(ms(act.metricFrom)) + ' to ' + PL.hhmm(ms(act.metricTo)) + ' UTC', table([
      { label: 'Operation (ApiName)', value: function (r) { return r.op; } },
      { label: 'Azure Monitor transactions', value: function (r) { return PL.int(r.metrics); }, sort: function (r) { return r.metrics; }, num: true },
      { label: 'Log records', value: function (r) { return PL.int(r.logs); }, sort: function (r) { return r.logs; }, num: true },
      { label: 'Result', render: function (r) { return r.metrics > r.logs + Math.max(2, 0.02 * r.metrics) ? badge('missing in logs', 'bad') : r.logs > r.metrics + Math.max(2, 0.02 * r.logs) ? badge('more in logs', 'info') : badge('match', 'ok'); }, value: function (r) { return r.metrics - r.logs; } }
    ], ev.ops, { compact: true })));
    s9.appendChild(note('Azure Monitor counts transactions per minute after aggregating them, so a few requests near the edges of the range can land in a neighbouring minute: differences of 2% or less are normal. More transactions than log records for one operation means its log category is not sent to this workspace (for example StorageDelete for DeleteBlob).', 'info'));
    doc.appendChild(s9);

    doc.appendChild(X.azureSection('10', bundle, d, ctx));
    doc.appendChild(X.logsSection('11', bundle, d, ctx));
    if (R.op && R.op.doc(bundle)) doc.appendChild(R.op.captureSection(bundle));
    doc.appendChild(X.conclusionSection(A));
    doc.appendChild(methodSection(bundle, A, ctx));
    doc.appendChild(X.footer(ctx.data));
    R.drawCharts();
    return doc;
  };

  function sizeTable(D, kind) {
    const rows = D.sizes.filter(function (r) { return r.Kind === kind; });
    return card((kind === 'Upload' ? 'Upload' : 'Download') + ' requests by size', table([
      { label: 'Operation', value: function (r) { return r.OperationName; } },
      { label: 'Size', value: function (r) { return BUCKET[r.Bucket] || r.Bucket; }, sort: function (r) { return n(r.Bucket); } },
      { label: 'Requests', value: function (r) { return PL.int(n(r.Requests)); }, sort: function (r) { return n(r.Requests); }, num: true },
      { label: 'Data', value: function (r) { return PL.bytes(n(r.Bytes)); }, sort: function (r) { return n(r.Bytes); }, num: true },
      { label: 'p50', value: function (r) { return PL.ms(n(r.E2E50)); }, num: true },
      { label: 'p95', value: function (r) { return PL.ms(n(r.E2E95)); }, num: true },
      { label: 'Server p50', value: function (r) { return PL.ms(n(r.Srv50)); }, num: true },
      { label: 'MiB/s per request', value: function (r) { return n(r.SumMs) > 0 ? PL.num(n(r.Bytes) / PL.MiB / (n(r.SumMs) / 1000), 2) : '-'; }, num: true, title: 'Bytes divided by the summed request times: the speed of one request of this size' }
    ], rows, { compact: true, sortable: false }));
  }

  function slowTable(rows) {
    return table([
      { label: 'Time (UTC)', value: function (r) { return PL.utc(r.TimeGenerated, true); } },
      { label: 'Operation', value: function (r) { return r.OperationName; } },
      { label: 'Status', value: function (r) { return r.StatusCode; }, num: true },
      { label: 'Duration', value: function (r) { return PL.ms(n(r.DurationMs)); }, sort: function (r) { return n(r.DurationMs); }, num: true },
      { label: 'Server', value: function (r) { return PL.ms(n(r.ServerLatencyMs)); }, num: true },
      { label: 'Size', value: function (r) { return PL.bytes(n(r.RequestBodySize) || n(r.ResponseBodySize) || 0); }, num: true },
      { label: 'Blob', value: function (r) { return blobOf(r.ObjectKey); }, cls: 'mono small wrap' }
    ], rows, { compact: true, limit: 15 });
  }

  // One card per ticked sub-test, the overview for decision makers; each names the section that holds the detail.
  function subTestSection(A) {
    const count = A.subResults.length, unseen = A.subResults.filter(function (r) { return !r.seen; }).length;
    const sec = section('', 'Results by sub-test', (count === 1 ? 'The sub-test ticked for this capture, measured from the requests Azure logged in the window.' : 'The ' + count + ' sub-tests ticked for this capture, each measured from the requests Azure logged in the window. Every card names the section with the detail behind it.')
      + (unseen ? ' A sub-test without requests from the application says why, with the evidence: not carried out, left out by the filter, outside the window, or missing from the logs.' : ''));
    const grid = h('div', { class: 'rpt-subtests' });
    A.subResults.forEach(function (r) {
      grid.appendChild(h('div', { class: 'rpt-subtest' + (r.seen ? '' : ' unseen') },
        h('div', { class: 'rpt-score-h' }, h('span', { class: 'rpt-score-l' }, R.ico(r.icon, 18), r.title), r.chip ? h('span', { class: 'rpt-rate ' + r.chip.cls, title: r.why || null }, r.chip.text) : R.rateChip(r.rating, r.why)),
        h('div', { class: 'rpt-score-v' }, r.value),
        r.sub ? h('div', { class: 'rpt-score-s' }, r.sub) : null,
        r.lines.length ? h('dl', { class: 'rpt-subtest-kv' }, r.lines.map(function (l) { return [h('dt', null, l[0]), h('dd', null, l[1])]; })) : null,
        h('p', { class: 'rpt-subtest-m' }, r.meaning),
        r.section ? h('div', { class: 'rpt-subtest-f' }, 'Detail: section "' + r.section + '"') : null));
    });
    sec.appendChild(balance(grid, 3));
    sec.appendChild(note('Every capture also reports, whichever sub-tests are ticked: the document operations (uploads, downloads and views, updates, versions, renames and deletes), activity over time, reliability (errors and throttling), the callers that were counted, whether the logs are complete, and Azure Monitor evidence (ingress, egress, transactions by API and latency per minute).', 'info'));
    return sec;
  }

  // What the application did with documents, operation by operation, as Azure Storage recorded it: the operations an
  // application team names (R.DOC_OPS), each with the requests that make it up.
  function docOpsSection(D, run, bundle) {
    const app = appOf(run), acct = (run.target && run.target.accountName) || 'the account', ver = versioningOf(bundle), hns = hnsOf(bundle);
    const sec = section('', 'Document operations', 'What ' + app + ' did with documents in the window, operation by operation, as Azure Storage recorded it. Every request on a document is matched to the operation it belongs to: an upload of a new document, a download or view, an update, a request on an earlier version, a rename or a delete.');
    const s = function (v) { return v === 1 ? '' : 's'; };
    const tiles = h('div', { class: 'rpt-kpis' });
    R.DOC_OPS.forEach(function (d) {
      const t = D.doc(d.op), ops = t ? n(t.Ops) : 0;
      let value = 'None', sub = 'none in this window';
      if (t && d.op === 'Read') {
        const c = D.doc('Read', 'Content (download or view)'), p = D.doc('Read', 'Properties only'), cn = c ? n(c.Ops) : 0;
        value = PL.int(cn) + ' read' + s(cn);
        sub = (c ? PL.int(n(c.Docs)) + ' document' + s(n(c.Docs)) + ' \u00b7 ' + PL.ms(n(c.Dur50)) + ' typical' : 'no content read') + (p ? ' \u00b7 ' + PL.int(n(p.Ops)) + ' property read' + s(n(p.Ops)) : '');
      }
      else if (t && d.op === 'Version') { value = PL.int(ops) + ' request' + s(ops); sub = 'on ' + PL.int(n(t.Docs)) + ' document' + s(n(t.Docs)) + ' or listing' + s(n(t.Docs)); }
      else if (t) {
        const ok = d.op === 'Rename' ? ops - (n(t.Failed) || 0) : n(t.DocsOk), c = d.op === 'Update' ? D.doc('Update', 'Content replaced') || t : t;
        value = PL.int(ok) + ' document' + s(ok);
        sub = PL.ms(n(c.Dur50)) + ' typical per ' + { Upload: 'upload', Update: 'save', Rename: 'rename', Delete: 'delete' }[d.op] + (n(t.Failed) ? ' \u00b7 ' + PL.int(n(t.Failed)) + ' failed' : '');
      }
      if (d.op === 'Version' && ver !== null) sub += ' \u00b7 versioning ' + (ver ? 'on' : 'off');
      tiles.appendChild(kpi(d.label, value, sub, t ? 'accent' : null));
    });
    sec.appendChild(balance(tiles, 3));
    const rows = [];
    R.DOC_OPS.forEach(function (d) {
      const list = D.docOps.filter(function (r) { return r.Op === d.op && r.Detail !== '*'; });
      if (!list.length) rows.push({ def: d, first: true, none: true });
      list.forEach(function (r, i) { rows.push({ def: d, first: i === 0, r: r }); });
    });
    const val = function (f) { return function (x) { return x.none ? (f === 'detail' ? 'none in this window' : '') : f(x.r); }; };
    sec.appendChild(card('By operation', table([
      { label: 'Document operation', render: function (x) { return x.first ? h('span', { class: 'rpt-op' }, R.ico(x.def.icon, 16), ' ', x.def.label) : '\u00a0'; }, value: function (x) { return x.first ? x.def.label : ''; } },
      { label: 'As Azure Storage recorded it', value: function (x) { return x.none ? 'none in this window' : x.r.Detail; } },
      { label: 'Operations', value: val(function (r) { return PL.int(n(r.Ops)); }), num: true },
      { label: 'Documents', value: val(function (r) { return r.Detail === 'Versions listed' ? '-' : PL.int(n(r.Docs)); }), num: true },
      { label: 'Requests', value: val(function (r) { return PL.int(n(r.Requests)); }), num: true },
      { label: 'Data', value: val(function (r) { return n(r.Bytes) > 0 ? PL.bytes(n(r.Bytes)) : '-'; }), num: true },
      { label: 'Typical', value: val(function (r) { return PL.ms(n(r.Dur50)); }), num: true, title: 'Per operation: an upload or save from its first byte to the commit, a rename from the start of the copy to the end of the delete, otherwise per request' },
      { label: 'p95', value: val(function (r) { return PL.ms(n(r.Dur95)); }), num: true },
      { label: 'Failed', value: val(function (r) { return PL.int(n(r.Failed) || 0); }), num: true }
    ], rows, { compact: true, sortable: false, rowClass: function (x) { return x.none ? 'muted' : x.first ? 'rpt-group' : null; } })));
    sec.appendChild(card('How Azure Storage records each operation', table([
      { label: 'Document operation', render: function (d) { return h('span', { class: 'rpt-op' }, R.ico(d.icon, 16), ' ', d.label); }, value: function (d) { return d.label; } },
      { label: 'Requests to Azure Storage', value: function (d) { return d.azure; }, cls: 'wrap' },
      { label: 'Sub-test', value: function (d) { return R.TC_CAP[d.sub].title; } }
    ], R.DOC_OPS, { compact: true, sortable: false })));
    if (D.renames.length) sec.appendChild(card('Renames' + (D.renames.length >= 500 ? ' (first 500)' : ''), table([
      { label: 'From', value: function (r) { return r.Src ? blobOf(r.Src) : '(renamed in place)'; }, cls: 'mono small wrap' },
      { label: 'To', value: function (r) { return blobOf(r.Dest); }, cls: 'mono small wrap' },
      { label: 'Started (UTC)', value: function (r) { return PL.utc(r.Start, true); } },
      { label: 'Took', value: function (r) { return PL.ms(n(r.DurMs)); }, sort: function (r) { return n(r.DurMs); }, num: true },
      { label: 'How', value: function (r) { return r.Native === true || r.Native === 'True' ? 'Rename request' : 'Copy, then delete'; } }
    ], D.renames, { compact: true, limit: 20 })));
    sec.appendChild(note('How the tool tells the operations apart. A save counts as an update when the document was already in the storage account: Azure logged a successful request on it before the save (by any caller, in the window or the ' + LOOKBACK_DAYS + ' days before) and the latest of those was not a delete, or the save was conditioned on the document\'s ETag (If-Match); otherwise it is an upload of a new document. Blocks belong to the commit that follows them. A rename is a copy to a new name followed by a delete of the original within 15 minutes (Azure\'s own record of the copy names its source) or, with a hierarchical namespace, one Rename request. A request on an earlier version or snapshot names it in its address. A download and a view are the same request (Get Blob), so they are counted together; if the application keeps document names in its own database, a rename there changes nothing in Azure Storage.', 'info'));
    sec.appendChild(note(ver === true ? 'Blob versioning is on for ' + acct + ': every update kept the previous content of the document as a version, which the application can read or restore.'
      : ver === false ? 'Blob versioning is off for ' + acct + ': an update replaces the content and the previous content is not kept, unless the application creates snapshots or saves versions under their own names (those count as uploads of new documents).'
      : 'Whether blob versioning is on was not read: fetch the Azure Monitor metrics again (they read the blob service settings).', ver === null ? 'warn' : 'info'));
    if (hns === true) sec.appendChild(note('The account has a hierarchical namespace (Azure Data Lake Storage): a rename through the Data Lake endpoint is one request.', 'info'));
    return sec;
  }

  function captureKv(run, act) {
    const w = run.window || {}, tc = w.toolCalls, pl = run.planned || {};
    const planned = Object.keys(pl).filter(function (k) { return R.TC_CAP[k] && R.TC_CAP[k].plan && pl[k] > 0; }).map(function (k) { return R.TC_CAP[k].title + ': ' + PL.int(pl[k]) + ' ' + R.TC_CAP[k].plan.unit; }).join(' \u00b7 ');
    return [
      ['Window (UTC)', PL.utc(run.startUtc, true) + ' \u2192 ' + PL.utc(run.endUtc, true) + ' (' + PL.dur(run.durationMs) + ')'],
      ['Defined by', w.source === 'live' ? 'live capture: started and stopped in the tool' + (w.clock ? '; ' + w.clock : '') : 'a time window entered in the tool'],
      ['Requests counted', (run.filter && run.filter.text) || 'every caller'],
      ['Sub-tests', R.capSubTests(run).map(function (k) { return R.TC_CAP[k].title; }).join(', ')],
      planned ? ['Planned', planned] : null,
      tc ? ['This tool during the window', toolCallsText(tc)] : null,
      ['Storage account', (run.target && run.target.accountName) || '-'],
      ['Log Analytics workspace', act.workspaceId || (run.azure && run.azure.workspaceId) || 'from the Azure monitoring set-up'],
      ['Application', run.application], ['Operator', run.operator], ['Location', run.clientLocation], ['Notes', run.notes]
    ].filter(Boolean);
  }
  // "0 requests to Azure Storage; read Azure Monitor 6 times and the request logs 6 times": the tool's own calls.
  function toolCallsText(tc) {
    const k = function (x) { return n(tc[x]) || 0; };
    const reads = [k('monitor') ? 'Azure Monitor ' + PL.int(k('monitor')) + ' time' + (k('monitor') === 1 ? '' : 's') : '', k('logs') ? 'the request logs ' + PL.int(k('logs')) + ' time' + (k('logs') === 1 ? '' : 's') : '', k('arm') ? 'Azure Resource Manager ' + PL.int(k('arm')) + ' time' + (k('arm') === 1 ? '' : 's') : ''].filter(Boolean);
    return PL.int(k('storage')) + ' request' + (k('storage') === 1 ? '' : 's') + ' to Azure Storage' + (reads.length ? '; read ' + reads.join(', ') : '') + (k('clock') ? '; checked the clock against UTC (SNTP)' : '');
  }
  R.captureToolCalls = toolCallsText;

  function methodSection(bundle, A, ctx) {
    const run = bundle.run, act = bundle.azureActivity || {}, e = run.environment || {}, tcw = (run.window || {}).toolCalls;
    const sec = section('', 'Method and evidence', 'How every number in this report was produced, and how to check it.');
    const verify = bundle.verified === true ? badge('verified', 'ok') : bundle.verified === false ? badge('MISMATCH', 'bad') : badge('fingerprint', 'info');
    sec.appendChild(h('div', { class: 'rpt-grid2' },
      card('Capture', kv(captureKv(run, act))),
      card('Method', kv([
        ['Source', 'StorageBlobLogs in Log Analytics (one record per request, written by Azure Storage), aggregated by the Log Analytics query below' + (act.fetchedUtc ? ', read ' + PL.utc(act.fetchedUtc) : '') + '; Azure Monitor metrics for the same minutes.'],
        ['The tool', (n(tcw && tcw.storage) > 0 ? 'Its own tests sent ' + PL.int(n(tcw.storage)) + ' request(s) to Azure Storage during the window; they carry its ID and ' + ((run.filter || {}).excludeTool === false ? 'are counted here' : 'are left out of every figure') : 'Sent no requests to the storage account' + (tcw ? ' (its own count for the window: ' + toolCallsText(tcw) + ')' : '')) + '. It read Azure Resource Manager, Azure Monitor and Log Analytics with the signed-in identity, from ' + (e.computerName || 'the analysis computer') + '; where it runs does not change the figures.'],
        ['Throughput', 'Bytes of the requests divided by the busy time: the time in which requests of that kind were running, counted per ' + PL.int((act.derived && act.derived.sliceMs) || 250) + ' ms slice (each request for the part of the slice it ran, at most the whole slice). Upload and download rates count documents (successful transfers of 64 KiB or more) over the time they were running, so small requests in the same window do not dilute them; the rate of every request is shown next to it. Peak = best 5-second average.'],
        ['Time per file', 'From the start of the first upload request of a blob (TimeGenerated minus DurationMs) to its commit (Put Blob or Put Block List).'],
        ['Percentiles', 'Request times: computed by Log Analytics (Kusto percentile(), an estimate accurate to about 1% on large sets). Time per file: computed over the uploaded files with linear interpolation (Excel PERCENTILE.INC), as in the tool\'s other reports.'],
        ['Requests per second', 'Requests per completion second; in flight = requests running at the same time, averaged over each slice (a request counts for the part of the slice it was running).'],
        ['Data fingerprint', h('span', null, h('span', { class: 'mono wrap' }, bundle.runSha256 || '-'), ' ', verify)]
      ]))));
    if (act.query) sec.appendChild(h('details', { class: 'rpt-details' }, h('summary', null, 'The Log Analytics query (KQL) behind this report'), code(act.query, 'KQL - run it in the Logs blade of the workspace to check any number')));
    if (bundle.notes && (bundle.notes.text || bundle.notes.verdict)) sec.appendChild(card('Analyst notes', h('div', null, bundle.notes.verdict ? h('p', null, badge(bundle.notes.verdict, /pass|meets/i.test(bundle.notes.verdict) ? 'ok' : /fail|not/i.test(bundle.notes.verdict) ? 'bad' : 'info')) : null, h('p', { class: 'rpt-pre' }, bundle.notes.text || ''))));
    if (ctx.downloads) sec.appendChild(ctx.downloads);
    return sec;
  }
})(window);
