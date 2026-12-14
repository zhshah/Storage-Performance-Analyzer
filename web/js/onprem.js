/* Azure Storage Performance Analyzer - on-premises storage. The Windows performance counters the tool records for a
   local disk, an SMB share, a NAS or an NFS mount - the counters Performance Monitor shows: reads and writes per
   second, bytes, latency per I/O, disk queue length, % idle time, the SMB client's view of a share, the network adapter,
   TCP retransmissions, the file cache, CPU and memory - and the file events of the folder an application works in.
   Used for tool runs on an on-premises target, for app-driven captures of on-premises storage (alone or next to
   Azure), in the app, in standalone reports and by the AI pack. */
(function (global) {
  'use strict';
  const R = global.PLR, h = PL.h, X = R._;
  const section = X.section, card = X.card, chart = X.chart, kv = X.kv, kpi = X.kpi, table = X.table, balance = X.balance;
  const note = R.note, fmtAuto = R.fmtAuto, msAxis = X.msAxis, rateBelow = X.rateBelow;
  const OP = {};
  const COLOR = { read: '#0e7490', write: '#5b4bb7', tool: '#12805a', disk: '#8593aa', queue: '#d9701f', busy: '#c8384a', cpu: '#c98b00', rx: '#3a96dd', tx: '#7d8aa3', retr: '#c8384a', meta: '#c98b00' };
  const FILE_KIND = {
    new: { label: 'Created', color: '#0f6cbd', id: 'fs.new' }, change: { label: 'Changed', color: '#5b4bb7', id: 'fs.chg' },
    rename: { label: 'Renamed', color: '#c98b00', id: 'fs.ren' }, delete: { label: 'Deleted', color: '#c8384a', id: 'fs.del' }
  };
  OP.FILE_KIND = FILE_KIND;
  OP.COLOR = COLOR;

  function fin(v) { return typeof v === 'number' && isFinite(v); }
  function max0(a, b) { return Math.max(fin(a) ? a : 0, fin(b) ? b : 0); }
  function isNet(info) { const k = info && info.kind; return k === 'smb' || k === 'nfs' || k === 'network'; }
  OP.isNet = isNet;

  // ---------------------------------------------------------------- what the storage is
  OP.noun = function (info) {
    const k = info && info.kind;
    return k === 'local' ? 'local disk' : k === 'smb' ? 'SMB share' : k === 'nfs' ? 'NFS share' : k === 'network' ? 'network share' : k === 'removable' ? 'removable drive' : 'on-premises storage';
  };
  OP.kindText = function (info) { return (info && info.kindText) || 'On-premises storage'; };
  OP.icon = function (info) { return isNet(info) ? 'file-share' : 'computer'; };

  // The details the PowerShell host adds (disk model, bus and media, cluster size, SMB settings), parsed once.
  function detailOf(info) {
    const d = info && info.detail;
    if (!d) return {};
    if (typeof d === 'string') { try { return JSON.parse(d); } catch (e) { return {}; } }
    return d;
  }
  OP.detail = detailOf;

  // Rows of the storage identity: what the folder is, the volume, the disk or file server behind it, the network path.
  OP.identity = function (info, probe) {
    info = info || {};
    const dt = detailOf(info), vol = dt.volume || {}, disk = dt.disk || {}, vd = dt.virtualDisk || {}, sc = dt.smbClient || {}, conn = dt.smbConnection || null;
    const p = probe || {}, tcp = PL.dist(p.tcpMs || []);
    const yes = function (v) { return v ? 'yes' : 'no'; };
    return [
      ['Folder', h('span', { class: 'mono wrap' }, info.path || '-')],
      ['Kind', OP.kindText(info) + (info.provider && isNet(info) ? ' (' + info.provider + ')' : '')],
      info.server ? ['Server and share', '\\\\' + info.server + '\\' + (info.share || '') + (info.remoteAddress ? ' \u00b7 ' + info.remoteAddress : '')] : null,
      info.fileSystem || vol.fileSystem ? ['File system', (vol.fileSystem || info.fileSystem) + (vol.allocationUnitBytes ? ' \u00b7 ' + PL.bytes(vol.allocationUnitBytes) + ' clusters' : '') + (info.volumeLabel ? ' \u00b7 label ' + info.volumeLabel : '')] : null,
      info.mount ? ['Mounted at', info.mount + (info.volumeDevice ? ' (' + info.volumeDevice + ')' : '')] : null,
      info.totalBytes > 0 ? ['Capacity', PL.bytes(info.freeBytes) + ' free of ' + PL.bytes(info.totalBytes) + ' (' + PL.pct(100 * info.freeBytes / info.totalBytes, 0) + ' free)'] : null,
      disk.model ? ['Disk', [disk.model, disk.bus, disk.mediaType && disk.mediaType !== 'Unspecified' ? disk.mediaType : '', disk.sizeBytes ? PL.bytes(disk.sizeBytes) : '', 'disk ' + disk.number].filter(Boolean).join(' \u00b7 ')] : null,
      disk.logicalSectorBytes ? ['Sectors', disk.logicalSectorBytes + ' B logical, ' + disk.physicalSectorBytes + ' B physical' + (disk.health ? ' \u00b7 health ' + disk.health : '')] : null,
      vd.name ? ['Storage Spaces', vd.name + ' \u00b7 ' + vd.resiliency + (vd.columns ? ' \u00b7 ' + vd.columns + ' columns' : '') + (vd.interleaveBytes ? ' \u00b7 ' + PL.bytes(vd.interleaveBytes) + ' interleave' : '')] : null,
      info.kind === 'smb' && sc.requireSigning !== undefined ? ['SMB client', 'signing ' + (sc.requireSigning ? 'required' : sc.enableSigning ? 'if the server asks' : 'off') + ' \u00b7 multichannel ' + (sc.multichannel ? 'on' : 'off') + ' \u00b7 large MTU ' + (sc.largeMtu ? 'on' : 'off') + ' \u00b7 bandwidth throttling ' + (sc.bandwidthThrottling ? 'on' : 'off')] : null,
      conn ? ['SMB connection', 'dialect ' + conn.dialect + ' \u00b7 signed ' + yes(conn.signed) + ' \u00b7 encrypted ' + yes(conn.encrypted) + (conn.continuouslyAvailable ? ' \u00b7 continuously available' : '')] : (info.kind === 'smb' && dt.smbConnectionNote ? ['SMB connection', dt.smbConnectionNote] : null),
      (dt.smbMultichannel || []).length ? ['SMB multichannel', dt.smbMultichannel.map(function (m) { return m.clientIp + ' \u2192 ' + m.serverIp + (m.rdma ? ' (RDMA)' : '') + (m.linkSpeedBps ? ' ' + PL.num(m.linkSpeedBps / 1e9, 0) + ' Gbit/s' : ''); }).join('; ')] : null,
      dt.nfsClient ? ['NFS client', 'transport ' + dt.nfsClient.transport + ' \u00b7 mount ' + dt.nfsClient.mountType + (dt.nfsClient.readBufferBytes ? ' \u00b7 read buffer ' + PL.bytes(dt.nfsClient.readBufferBytes) : '')] : null,
      dt.nfsMount ? ['NFS mount', h('span', { class: 'mono wrap small' }, dt.nfsMount)] : null,
      info.nicName ? ['Network adapter', info.nicName + (info.nicDescription && info.nicDescription !== info.nicName ? ' - ' + info.nicDescription : '') + (info.nicSpeedBps > 0 ? ' (' + PL.num(info.nicSpeedBps / 1e6, 0) + ' Mbit/s link)' : '')] : null,
      tcp ? ['Round trip to the server', 'TCP connect to port ' + (p.port || info.port) + ': best ' + PL.ms(tcp.min) + ', median ' + PL.ms(tcp.p50) + ' (' + tcp.n + ' connections)'] : (info.connectMs >= 0 ? ['Round trip to the server', 'TCP connect to port ' + info.port + ': ' + PL.ms(info.connectMs)] : null),
      dt.elevated === false && info.kind === 'smb' ? ['Elevation', 'PowerShell was not elevated: the SMB connection details (dialect, encryption) need an administrator session'] : null
    ].filter(Boolean);
  };

  // ---------------------------------------------------------------- the recording
  // The full recording: run.onprem of a tool run, or the capture's onprem.json (run.onprem of a capture is a brief).
  OP.doc = function (bundle) {
    if (!bundle) return null;
    if (bundle.onprem && bundle.onprem.rows) return bundle.onprem;
    const r = bundle.run && bundle.run.onprem;
    return r && r.rows ? r : null;
  };
  function index(doc) {
    if (doc._ix) return doc._ix;
    const ix = {};
    (doc.counters || []).forEach(function (c, i) { ix[c.id] = i + 1; });
    Object.defineProperty(doc, '_ix', { value: ix, enumerable: false, configurable: true, writable: true });
    return ix;
  }
  OP.counter = function (doc, id) { const i = index(doc)[id]; return i ? doc.counters[i - 1] : null; };
  OP.has = function (doc, id) { const i = index(doc)[id]; return !!i && (doc.rows || []).some(function (r) { return fin(r[i]); }); };
  // [t, value] of one counter (null where Windows gave no value), multiplied by scale and moved by offset.
  OP.series = function (doc, id, scale, offset) {
    const i = index(doc)[id];
    if (!i) return [];
    return (doc.rows || []).map(function (r) { const v = r[i]; return [r[0] + (offset || 0), fin(v) ? v * (scale === undefined ? 1 : scale) : null]; });
  };
  // The time each row stands for: from the row before (the start of the recording for the first) to its own time.
  function spans(doc) {
    const rows = doc.rows || [], res = doc.resolutionMs || doc.intervalMs || 1000;
    let prev = rows.length ? (fin(doc.startT) && doc.startT >= 0 && doc.startT < rows[0][0] ? doc.startT : rows[0][0] - res) : 0;
    return rows.map(function (r) { const a = prev; prev = r[0]; return [a, r[0]]; });
  }
  function ivList(a, b) {
    if (Array.isArray(a)) return a;
    return [[a === undefined || a === null ? -Infinity : a, b === undefined || b === null ? Infinity : b]];
  }

  // Counter statistics over one or more periods (ms on the recording's clock). avg is time-weighted by the part of each
  // row inside the periods; total integrates a rate over the same parts, or with whole set over every row the periods
  // touch, whole (a row is a second or more, and a sub-test's Start and Finish fall inside its first and last rows,
  // which hold part of its work while the seconds around a marked sub-test are idle); peak and low are the extreme
  // rows of the periods.
  OP.window = function (doc, a, b, whole) {
    const ivs = ivList(a, b), ix = index(doc), ids = Object.keys(ix), rows = doc.rows || [], sp = spans(doc);
    const acc = {}, weights = [], fulls = [];
    let ms = 0, n = 0;
    for (let k = 0; k < rows.length; k++) {
      let wt = 0;
      ivs.forEach(function (iv) { const lo = Math.max(sp[k][0], iv[0]), hi = Math.min(sp[k][1], iv[1]); if (hi > lo) wt += hi - lo; });
      const full = wt && whole ? Math.max(wt, sp[k][1] - sp[k][0]) : wt;
      weights.push(wt);
      fulls.push(full);
      if (!wt) continue;
      ms += wt;
      n++;
      ids.forEach(function (id) {
        const v = rows[k][ix[id]];
        if (!fin(v)) return;
        const s = acc[id] || (acc[id] = { sum: 0, w: 0, tot: 0, max: -Infinity, min: Infinity, vals: [] });
        s.sum += v * wt;
        s.w += wt;
        s.tot += v * full;
        if (v > s.max) s.max = v;
        if (v < s.min) s.min = v;
        s.vals.push(v);
      });
    }
    const c = {};
    ids.forEach(function (id) {
      const s = acc[id];
      if (!s || !s.w) return;
      const dd = PL.dist(s.vals);
      c[id] = { avg: s.sum / s.w, peak: s.max, low: s.min, p95: dd ? dd.p95 : NaN, total: s.tot / 1000, ms: s.w };
    });
    return { ms: ms, rows: n, c: c, weights: weights, fulls: fulls, ivs: ivs };
  };
  // An average weighted by the I/Os behind each value: the latency of a period is the latency of its I/Os.
  function weighted(doc, W, valId, byIds) {
    const ix = index(doc), vi = ix[valId], rows = doc.rows || [];
    if (!vi) return NaN;
    let sum = 0, wsum = 0;
    for (let k = 0; k < rows.length; k++) {
      const wt = W.weights[k];
      if (!wt) continue;
      const v = rows[k][vi];
      if (!fin(v)) continue;
      let ops = 0;
      byIds.forEach(function (id) { const x = rows[k][ix[id]]; if (fin(x)) ops += x; });
      if (!(ops > 0)) continue;
      sum += v * ops * wt;
      wsum += ops * wt;
    }
    return wsum > 0 ? sum / wsum : NaN;
  }
  // The highest value among the rows that did at least minOps I/Os per second (an idle row's latency means nothing).
  function peakWhere(doc, W, valId, byIds, minOps) {
    const ix = index(doc), vi = ix[valId], rows = doc.rows || [];
    if (!vi) return NaN;
    let best = NaN;
    for (let k = 0; k < rows.length; k++) {
      if (!W.weights[k]) continue;
      const v = rows[k][vi];
      if (!fin(v)) continue;
      let ops = 0;
      byIds.forEach(function (id) { const x = rows[k][ix[id]]; if (fin(x)) ops += x; });
      if (ops >= minOps && !(v <= best)) best = v;
    }
    return best;
  }
  // The time a period's rows did at least one I/O per second, counted like its totals (so totals / this is a rate).
  function activeMs(doc, W, byIds) {
    const ix = index(doc), rows = doc.rows || [];
    let ms = 0;
    for (let k = 0; k < rows.length; k++) {
      if (!W.weights[k]) continue;
      let ops = 0;
      byIds.forEach(function (id) { const x = rows[k][ix[id]]; if (fin(x)) ops += x; });
      if (ops >= 1) ms += W.fulls[k];
    }
    return ms;
  }

  // Everything the report says about a period: storage I/O as the volume (or the SMB client) counted it, the physical
  // disk, the network adapter and TCP, the file cache, CPU, memory and the files created, changed, renamed and deleted.
  // whole: totals over the whole rows the periods touch (marked sub-tests), see OP.window.
  OP.summary = function (doc, a, b, whole) {
    const W = OP.window(doc, a, b, whole), c = W.c, info = doc.info || {};
    const g = function (id, f) { const x = c[id]; return x ? x[f || 'avg'] : NaN; };
    const S = { info: info, kind: info.kind, ms: W.ms, rows: W.rows, ivs: W.ivs };
    const pre = c['vol.rd'] || c['vol.rb'] ? 'vol' : c['smb.rd'] || c['smb.rb'] ? 'smb' : null;
    S.src = pre === 'vol' ? 'volume' : pre === 'smb' ? 'SMB share' : null;
    if (pre) {
      const rw = [pre + '.rd', pre + '.wr'];
      S.readIops = g(pre + '.rd'); S.writeIops = g(pre + '.wr');
      S.readIopsPeak = g(pre + '.rd', 'peak'); S.writeIopsPeak = g(pre + '.wr', 'peak');
      S.reads = g(pre + '.rd', 'total'); S.writes = g(pre + '.wr', 'total');
      S.readBps = g(pre + '.rb'); S.writeBps = g(pre + '.wb');
      S.readBpsPeak = g(pre + '.rb', 'peak'); S.writeBpsPeak = g(pre + '.wb', 'peak');
      S.readBytes = g(pre + '.rb', 'total'); S.writeBytes = g(pre + '.wb', 'total');
      S.readLat = weighted(doc, W, pre + '.lr', [pre + '.rd']) * 1000;
      S.writeLat = weighted(doc, W, pre + '.lw', [pre + '.wr']) * 1000;
      S.readLatPeak = peakWhere(doc, W, pre + '.lr', [pre + '.rd'], 1) * 1000;
      S.writeLatPeak = peakWhere(doc, W, pre + '.lw', [pre + '.wr'], 1) * 1000;
      S.queue = g(pre + '.aq'); S.queuePeak = Math.max(fin(g(pre + '.q', 'peak')) ? g(pre + '.q', 'peak') : -Infinity, fin(g(pre + '.aq', 'peak')) ? g(pre + '.aq', 'peak') : -Infinity);
      if (!isFinite(S.queuePeak)) S.queuePeak = NaN;
      S.activeMs = activeMs(doc, W, rw);
      S.iopsPeak = NaN;
      const ix = index(doc), rows = doc.rows || [];
      for (let k = 0; k < rows.length; k++) {
        if (!W.weights[k]) continue;
        const t = (fin(rows[k][ix[rw[0]]]) ? rows[k][ix[rw[0]]] : 0) + (fin(rows[k][ix[rw[1]]]) ? rows[k][ix[rw[1]]] : 0);
        if (!(t <= S.iopsPeak)) S.iopsPeak = t;
      }
    }
    // % Idle Time can briefly exceed 100% (and so the busy share drop below 0): busy is kept within 0 to 100%.
    const busyOf = function (idle) { return fin(idle) ? Math.min(100, Math.max(0, 100 - idle)) : NaN; };
    if (pre === 'vol') {
      S.busy = busyOf(g('vol.idle')); S.busyPeak = busyOf(g('vol.idle', 'low'));
      S.splitIo = g('vol.split'); S.freePct = g('vol.free', 'low');
    }
    if (pre === 'smb') {
      S.dataLat = weighted(doc, W, 'smb.ld', ['smb.rd', 'smb.wr']) * 1000;
      S.meta = g('smb.meta'); S.metaPeak = g('smb.meta', 'peak'); S.metaOps = g('smb.meta', 'total');
      S.stalls = g('smb.stall', 'total'); S.stallPeak = g('smb.stall', 'peak');
    }
    if (c['disk.tr']) {
      S.diskIops = g('disk.tr'); S.diskIopsPeak = g('disk.tr', 'peak'); S.diskBps = g('disk.b');
      S.diskLat = weighted(doc, W, 'disk.l', ['disk.tr']) * 1000;
      S.diskQueuePeak = g('disk.q', 'peak');
      S.diskBusy = busyOf(g('disk.idle')); S.diskBusyPeak = busyOf(g('disk.idle', 'low'));
      S.diskInstance = (OP.counter(doc, 'disk.tr') || {}).instance;
    }
    if (c['nic.rx'] || c['nic.tx']) {
      S.nicRx = g('nic.rx'); S.nicTx = g('nic.tx'); S.nicRxPeak = g('nic.rx', 'peak'); S.nicTxPeak = g('nic.tx', 'peak');
      S.nicBps = g('nic.bw', 'peak') > 0 ? g('nic.bw', 'peak') : info.nicSpeedBps;
      S.nicUtilPeak = S.nicBps > 0 ? 100 * max0(S.nicRxPeak, S.nicTxPeak) * 8 / S.nicBps : NaN;
      S.nicOqPeak = g('nic.oq', 'peak');
    }
    if (c['tcp.sent']) {
      S.segSent = g('tcp.sent', 'total'); S.segRetr = g('tcp.retr', 'total');
      S.retrPct = S.segSent > 50 ? 100 * S.segRetr / S.segSent : NaN;
      S.retrPeak = g('tcp.retr', 'peak');
    }
    if (c['cache.reads']) { S.cacheReads = g('cache.reads'); S.cacheHit = weighted(doc, W, 'cache.hits', ['cache.reads']); }
    if (c['sys.cpu']) { S.cpu = g('sys.cpu'); S.cpuPeak = g('sys.cpu', 'peak'); }
    if (c['sys.mem']) S.memLow = g('sys.mem', 'low');
    S.lat = max0(S.reads > 0 ? S.readLat : NaN, S.writes > 0 ? S.writeLat : NaN);
    S.files = OP.fileCounts(doc, W);
    return S;
  };

  // Files created, changed, renamed and deleted in a period: from the events themselves when the recording kept them all
  // (each has its time to the millisecond), otherwise from the per-second rates (complete even when the event list was
  // capped).
  OP.fileCounts = function (doc, W) {
    const f = doc.files;
    const ix = index(doc);
    if (!f && !ix['fs.new']) return null;
    const r = { new: 0, change: 0, rename: 0, delete: 0, temp: 0, status: f ? f.status : null, error: f ? f.error : null, overflow: f ? f.overflow || 0 : 0 };
    const all = f && f.events && f.complete !== false && !(f.eventsNotKept > 0);
    if (all || !ix['fs.new']) {
      OP.events(doc, W.ivs).forEach(function (e) { if (e.tmp) r.temp++; else if (r[e.k] !== undefined) r[e.k]++; });
    } else {
      Object.keys(FILE_KIND).forEach(function (k) { const x = W.c[FILE_KIND[k].id]; r[k] = x ? Math.round(x.total) : 0; });
      const tmp = W.c['fs.tmp'];
      r.temp = tmp ? Math.round(tmp.total) : 0;
    }
    r.total = r.new + r.change + r.rename + r.delete;
    return r;
  };
  // The events of a period. Windows notifies a change a moment after it happens, and a tester presses Start or Finish
  // a moment late or early: a period keeps the events from 0.5 s before its start to 1 s after its end.
  OP.events = function (doc, a, b) {
    const ivs = ivList(a, b).map(function (iv) { return [iv[0] - 500, iv[1] + 1000]; }), f = doc.files;
    if (!f || !f.events) return [];
    return f.events.filter(function (e) { return ivs.some(function (iv) { return e.t >= iv[0] && e.t <= iv[1]; }); });
  };
  // A queue length: an average over a second, so below 10 with one decimal.
  function qn(q) { return PL.num(q, fin(q) && q < 10 ? 1 : 0); }

  // ---------------------------------------------------------------- ratings and what set the pace
  // Latency per I/O: Microsoft's guidance for Windows storage (under 10 ms good, 10 to 20 ms acceptable, above 20 ms a
  // problem), with 5 ms as excellent (SSD and flash arrays).
  OP.rateLat = function (ms) { return rateBelow(fin(ms) && ms > 0 ? ms : NaN, [5, 10, 20]); };
  OP.rateBusy = function (pct) { return rateBelow(fin(pct) ? pct : NaN, [50, 75, 90]); };
  OP.rateQueue = function (q) { return rateBelow(fin(q) ? q : NaN, [1, 2, 4]); };
  OP.LAT_RULE = 'Average time per I/O as Windows measured it (Avg. Disk sec/Read and /Write, or the SMB client\'s Avg. sec/Read and /Write): up to 5 ms Excellent, 10 ms Good, 20 ms Fair, above 20 ms Poor.';

  // What set the pace on on-premises storage, from the counters and, for a tool run, the bytes the tool read.
  OP.pace = function (S, opt) {
    opt = opt || {};
    const info = S.info || {}, noun = OP.noun(info), net = isNet(info);
    const lat = S.lat, q = S.queue;
    if (opt.toolBytes > PL.MiB && fin(S.readBytes) && S.readBytes < 0.5 * opt.toolBytes)
      return { value: 'Windows file cache', chip: ['Served from memory', 'r-info'], tone: opt.cacheUse ? 'info' : 'warn', text: 'Only ' + PL.bytes(S.readBytes) + ' of the ' + PL.bytes(opt.toolBytes) + ' ' + (opt.isRun ? 'the test read' : 'read') + ' came from the ' + noun + ' itself (' + PL.pct(100 * S.readBytes / opt.toolBytes, 0) + '): the rest came from memory (the Windows file cache' + (info.kind === 'smb' ? ' or the SMB client cache' : '') + '), so the result shows the cache more than the storage.' + (opt.cacheUse ? ' That is what an application re-reading the same files sees; run the test with the cache bypassed (the default) to measure the storage.' : '') };
    if (S.cpuPeak >= 95 && S.cpu >= 85) return { value: 'This computer', chip: ['Client-limited', 'r-poor'], tone: 'warn', text: 'This computer\'s CPU averaged ' + PL.pct(S.cpu, 0) + ' (peak ' + PL.pct(S.cpuPeak, 0) + '), so it may have limited the result more than the ' + noun + '.' };
    if (S.nicUtilPeak >= 80) return { value: 'Network adapter', chip: ['Link-limited', 'r-fair'], tone: 'info', text: 'The network adapter that reaches the file server ran at up to ' + PL.pct(S.nicUtilPeak, 0) + ' of its ' + PL.num(S.nicBps / 1e6, 0) + ' Mbit/s link, so the link set the pace.' };
    if (S.retrPct >= 1) return { value: 'Network (packet loss)', chip: ['Retransmissions', 'r-poor'], tone: 'warn', text: PL.pct(S.retrPct, 1) + ' of the TCP segments this computer sent were retransmitted (' + PL.int(S.segRetr) + '): packets are lost on the way, and every loss stalls the transfer for a moment.' };
    if (S.stalls >= 1) return { value: 'File server (SMB credits)', chip: ['Server-throttled', 'r-fair'], tone: 'warn', text: 'The SMB client had to wait for credits ' + PL.int(S.stalls) + ' time(s): the file server limited how many requests this computer could have outstanding.' };
    if (!(lat > 0)) return null;
    if (lat > 20 && q >= 2) return { value: 'The storage (queueing)', chip: ['Storage-bound', 'r-poor'], tone: 'warn', text: 'I/Os took ' + PL.ms(lat) + ' on average with ' + PL.num(q, 1) + ' waiting in the queue: the ' + noun + ' could not keep up with the requests, so they queued.' };
    if (lat > 20) return { value: net ? 'File server or network' : 'The storage (slow I/O)', chip: ['Slow I/O', 'r-poor'], tone: 'warn', text: 'Each I/O took ' + PL.ms(lat) + ' on average although few were waiting (queue ' + PL.num(q, 1) + '), so every single I/O is slow: ' + (net ? 'the round trip to the file server and its own storage.' : 'the disk or the array behind the volume.') };
    if (S.busy >= 90 || S.diskBusy >= 90) return { value: 'The storage (busy)', chip: ['Near its limit', 'r-fair'], tone: 'warn', text: 'The ' + (S.busy >= 90 ? 'volume' : 'disk') + ' was busy ' + PL.pct(max0(S.busy, S.diskBusy), 0) + ' of the time, so it was close to its limit.' };
    if (lat <= 10 && !(q >= 1)) return { value: opt.isRun ? 'The test itself' : 'The application', chip: ['Storage had headroom', 'r-good'], tone: 'ok', text: 'The ' + noun + ' answered in ' + PL.ms(lat) + ' with almost nothing waiting (queue ' + PL.num(q, 2) + '): it had spare capacity, so ' + (opt.isRun ? 'more parallel requests would go faster.' : 'the application, not the storage, set the pace.') };
    return { value: 'Mixed', chip: ['Mixed', 'r-info'], tone: 'info', text: 'The ' + noun + ' answered in ' + PL.ms(lat) + ' with ' + PL.num(q, 1) + ' I/Os waiting on average: no single limit stands out.' };
  };

  // ---------------------------------------------------------------- charts
  function readLatId(doc) { return OP.has(doc, 'vol.lr') ? 'vol' : OP.has(doc, 'smb.lr') ? 'smb' : null; }
  function storageCharts(doc, o) {
    const pre = readLatId(doc) || (OP.has(doc, 'vol.rb') ? 'vol' : OP.has(doc, 'smb.rb') ? 'smb' : null);
    const off = o.offset || 0, bands = o.bands || [], markers = o.markers || [], xo = o.x || {};
    const out = [];
    const nz = function (s) { return s.points.some(function (p) { return p[1] > 0; }); };
    if (pre) {
      const thr = [
        o.tool ? { name: 'Read by the test (MiB/s)', color: COLOR.tool, points: o.tool, width: 2.4 } : null,
        { name: (pre === 'vol' ? 'Volume' : 'Share') + ' read MiB/s', color: COLOR.read, points: OP.series(doc, pre + '.rb', 1 / PL.MiB, off), area: true },
        { name: (pre === 'vol' ? 'Volume' : 'Share') + ' write MiB/s', color: COLOR.write, points: OP.series(doc, pre + '.wb', 1 / PL.MiB, off), area: true }
      ].filter(function (s) { return s && nz(s); });
      out.push(['Throughput (MiB/s)' + (o.tool ? ': the test and the storage' : ''), chart(PLC.line, { series: thr, bands: bands, markers: markers, x: xo, height: 240, y: { format: fmtAuto, label: 'MiB/s' }, empty: 'No reads or writes were counted' })]);
      const iops = [
        { name: 'Reads per second', color: COLOR.read, points: OP.series(doc, pre + '.rd', 1, off) },
        { name: 'Writes per second', color: COLOR.write, points: OP.series(doc, pre + '.wr', 1, off) },
        pre === 'smb' ? { name: 'Metadata requests per second', color: COLOR.meta, points: OP.series(doc, 'smb.meta', 1, off), dash: true, width: 1.5 } : null,
        pre === 'vol' ? { name: 'Physical disk transfers per second', color: COLOR.disk, points: OP.series(doc, 'disk.tr', 1, off), dash: true, width: 1.5 } : null
      ].filter(function (s) { return s && nz(s); });
      out.push(['Operations per second (IOPS)', chart(PLC.line, { series: iops, bands: bands, markers: markers, x: xo, height: 220, y: { format: fmtAuto, label: 'I/O per s' }, empty: 'No I/O was counted' })]);
      const lat = [
        { name: 'Read latency', color: COLOR.read, points: OP.series(doc, pre + '.lr', 1000, off) },
        { name: 'Write latency', color: COLOR.write, points: OP.series(doc, pre + '.lw', 1000, off) },
        pre === 'vol' ? { name: 'Physical disk latency', color: COLOR.disk, points: OP.series(doc, 'disk.l', 1000, off), dash: true, width: 1.5 } : null
      ].filter(function (s) { return s && nz(s); });
      out.push(['Latency per I/O (ms)', chart(PLC.line, { series: lat, bands: bands, markers: markers, x: xo, height: 220, y: { format: msAxis }, empty: 'No I/O to time' })]);
      const qs = [
        { name: 'Queue length (current)', color: COLOR.queue, points: OP.series(doc, pre + '.q', 1, off), area: true },
        { name: 'Average queue length', color: '#b5651d', points: OP.series(doc, pre + '.aq', 1, off), dash: true, width: 1.5 }
      ].filter(nz);
      out.push(['Queue length (I/Os waiting or in service)', chart(PLC.line, { series: qs, bands: bands, markers: markers, x: xo, height: 200, y: { format: fmtAuto }, empty: 'Nothing was queued' })]);
    }
    const busy = [
      OP.has(doc, 'vol.idle') ? { name: 'Volume busy %', color: COLOR.busy, points: OP.series(doc, 'vol.idle', 1, off).map(function (p) { return [p[0], p[1] === null ? null : Math.max(0, 100 - p[1])]; }) } : null,
      OP.has(doc, 'disk.idle') ? { name: 'Disk busy %', color: COLOR.disk, dash: true, width: 1.5, points: OP.series(doc, 'disk.idle', 1, off).map(function (p) { return [p[0], p[1] === null ? null : Math.max(0, 100 - p[1])]; }) } : null,
      OP.has(doc, 'sys.cpu') ? { name: 'CPU % (this computer)', color: COLOR.cpu, points: OP.series(doc, 'sys.cpu', 1, off) } : null
    ].filter(Boolean);
    if (busy.length) out.push([busy.length > 1 && busy[0].name !== 'CPU % (this computer)' ? 'Busy time and CPU' : 'CPU', chart(PLC.line, { series: busy, bands: bands, markers: markers, x: xo, height: 200, y: { max: 100, format: function (v) { return PL.int(v) + '%'; } } })]);
    if (OP.has(doc, 'nic.rx') || OP.has(doc, 'nic.tx')) {
      const net = [
        { name: 'Adapter received MiB/s', color: COLOR.rx, points: OP.series(doc, 'nic.rx', 1 / PL.MiB, off), area: true },
        { name: 'Adapter sent MiB/s', color: COLOR.tx, points: OP.series(doc, 'nic.tx', 1 / PL.MiB, off) }
      ].filter(nz);
      out.push(['Network adapter to the file server (whole adapter)', chart(PLC.line, { series: net, bands: bands, markers: markers, x: xo, height: 200, y: { format: fmtAuto, label: 'MiB/s' }, empty: 'No traffic counted' })]);
    }
    if (OP.has(doc, 'tcp.retr') && OP.series(doc, 'tcp.retr').some(function (p) { return p[1] > 0; })) {
      out.push(['TCP retransmissions per second (this computer)', chart(PLC.line, { series: [{ name: 'Segments retransmitted/s', color: COLOR.retr, points: OP.series(doc, 'tcp.retr', 1, off), area: true }], bands: bands, markers: markers, x: xo, height: 180, y: { format: fmtAuto } })]);
    }
    if (OP.has(doc, 'smb.stall') && OP.series(doc, 'smb.stall').some(function (p) { return p[1] > 0; })) {
      out.push(['SMB credit stalls per second', chart(PLC.line, { series: [{ name: 'Credit stalls/s', color: COLOR.busy, points: OP.series(doc, 'smb.stall', 1, off), area: true }], bands: bands, markers: markers, x: xo, height: 180, y: { format: fmtAuto } })]);
    }
    if (o.files && OP.has(doc, 'fs.new')) {
      const fs = Object.keys(FILE_KIND).map(function (k) { return { name: FILE_KIND[k].label + ' per second', color: FILE_KIND[k].color, points: OP.series(doc, FILE_KIND[k].id, 1, off) }; }).filter(nz);
      out.push(['Files per second (change notifications of the folder)', chart(PLC.line, { series: fs, bands: bands, markers: markers, x: xo, height: 200, y: { format: fmtAuto }, empty: 'No file was created, changed, renamed or deleted' })]);
    }
    return out;
  }
  OP.charts = storageCharts;
  function chartGrid(list) {
    const box = h('div');
    if (!list.length) return box;
    box.appendChild(card(list[0][0], list[0][1]));
    const rest = list.slice(1);
    for (let i = 0; i < rest.length; i += 2) {
      const g = h('div', { class: 'rpt-grid2' });
      g.appendChild(card(rest[i][0], rest[i][1]));
      if (rest[i + 1]) g.appendChild(card(rest[i + 1][0], rest[i + 1][1]));
      box.appendChild(g);
    }
    return box;
  }

  function countersCard(doc) {
    const rows = (doc.counters || []).filter(function (c) { return c.set; });
    return card('Counters recorded', h('div', null,
      table([
        { label: 'Counter set', value: function (c) { return c.set; } },
        { label: 'Counter', value: function (c) { return c.counter; } },
        { label: 'Instance', value: function (c) { return c.instance || (c.set === 'SMB Client Shares' || c.set === 'PhysicalDisk' || c.set === 'LogicalDisk' || c.set === 'Network Interface' ? 'not found' : '-'); }, cls: 'mono small' },
        { label: 'Unit', value: function (c) { return { '/s': 'per second', 'B/s': 'bytes per second', 's': 'seconds', '%': 'percent', 'n': 'count', 'MB': 'MB', 'bps': 'bits per second' }[c.unit] || c.unit; } }
      ], rows, { compact: true, sortable: false, limit: 40 }),
      h('p', { class: 'rpt-small' }, 'Read through the Windows performance counter API (PDH, the API behind Performance Monitor) with the English counter names, every ' + PL.dur(doc.intervalMs || 1000) + (doc.resolutionMs > doc.intervalMs ? '; long recordings keep pairs of older rows averaged, so this recording has one row per ' + PL.dur(doc.resolutionMs) : '') + '. A rate is the average over the interval, as Performance Monitor shows it. Windows counts every program\'s I/O on the volume or share, not only the I/O being tested.')));
  }

  // ---------------------------------------------------------------- tool runs
  function runToolBytes(run, w) {
    const files = (run.files || []).filter(function (f) { return f.ok && f.iter === w.iter; });
    if (files.length) return PL.sum(files, function (f) { return f.bytes; });
    const ops = (run.ops || []).filter(function (o) { return o.phase === 'measure' && o.iter === w.iter && o.status >= 200 && o.status < 300; });
    return PL.sum(ops, function (o) { return o.bytes || 0; });
  }
  OP.runPace = function (bundle, d) {
    const doc = OP.doc(bundle);
    if (!doc) return null;
    const run = bundle.run, wins = d.windows || [];
    if (!wins.length) return null;
    const S = OP.summary(doc, wins.map(function (w) { return [w.t0, w.t1]; }));
    const tb = PL.sum(wins, function (w) { return runToolBytes(run, w); });
    return OP.pace(S, { toolBytes: run.mode === 'files' ? tb : 0, isRun: true, cacheUse: run.plan && run.plan.fsCache === 'use' });
  };
  // Score cards for the executive summary of a tool run on on-premises storage.
  OP.assessCards = function (A, bundle, d) {
    const doc = OP.doc(bundle), wins = d.windows || [];
    if (!doc || !wins.length) return;
    const S = OP.summary(doc, wins.map(function (w) { return [w.t0, w.t1]; }));
    const noun = OP.noun(doc.info);
    if (S.reads > 0 || S.writes > 0) {
      const lv = OP.rateLat(S.lat);
      A.cards.push({ label: 'Storage latency', icon: 'stopwatch', value: PL.ms(S.lat) + ' per I/O', sub: 'as Windows timed it \u00b7 peak ' + PL.ms(max0(S.readLatPeak, S.writeLatPeak)), rating: lv, why: OP.LAT_RULE });
      if (fin(S.queue)) A.cards.push({ label: 'Queue length', icon: 'ops', value: PL.num(S.queue, 2) + ' average', sub: 'peak ' + qn(S.queuePeak) + ' I/Os waiting or in service', rating: OP.rateQueue(S.queue), why: 'I/Os the ' + noun + ' had outstanding on average: up to 1 Excellent, 2 Good, 4 Fair, above Poor (several disks behind one volume can take more).' });
      A.points.push([lv === 'poor' ? 'warn' : 'info', 'Windows measured ' + PL.ms(S.lat) + ' per I/O on the ' + noun + ' during the test (' + PL.num(S.readIops + (S.writeIops || 0), 0) + ' I/Os per second, queue ' + PL.num(S.queue, 2) + ')' + (S.busy >= 0 ? ', busy ' + PL.pct(S.busy, 0) + ' of the time.' : '.')]);
    }
    const run = bundle.run, tb = PL.sum(wins, function (w) { return runToolBytes(run, w); });
    if (run.mode === 'files' && tb > PL.MiB && fin(S.readBytes)) {
      const share = 100 * S.readBytes / tb;
      A.cards.push({ label: 'Read from the storage', icon: 'download', value: PL.pct(Math.min(share, 999), 0), sub: PL.bytes(S.readBytes) + ' of ' + PL.bytes(tb) + ' the test read', chip: share >= 80 ? { text: 'From the storage', cls: 'r-good' } : share >= 50 ? { text: 'Partly cached', cls: 'r-fair' } : { text: 'From memory', cls: 'r-info' }, why: 'The bytes Windows counted on the ' + noun + ' against the bytes the test read: far below 100% means the Windows file cache served the reads.' });
      if (share > 160) A.points.push(['info', 'Windows counted ' + PL.pct(share, 0) + ' of what the test read on the ' + noun + ': other programs used the same storage during the test, or read-ahead fetched more than was asked.']);
    }
    if (S.nicUtilPeak >= 0) A.points.push([S.nicUtilPeak >= 80 ? 'warn' : 'info', 'The network adapter to the file server peaked at ' + PL.pct(S.nicUtilPeak, 0) + ' of its link' + (S.retrPct >= 0 ? ', with ' + PL.pct(S.retrPct, 2) + ' TCP retransmissions.' : '.')]);
  };

  OP.runSection = function (bundle, d) {
    const run = bundle.run, doc = OP.doc(bundle);
    if (!doc) return null;
    const info = doc.info || {}, plan = run.plan || {}, wins = d.windows || [], noun = OP.noun(info);
    const ivs = wins.map(function (w) { return [w.t0, w.t1]; });
    const S = OP.summary(doc, ivs.length ? ivs : undefined);
    const sec = section('', 'On-premises storage: what Windows measured', 'The Windows performance counters of the ' + noun + ' (the counters Performance Monitor shows), recorded every ' + PL.dur(doc.intervalMs || 500) + ' for the whole run. The test measures what this computer experienced; the counters show what the storage did meanwhile: how many I/Os, how long each took, how many waited, how busy it was and how much came from the file cache.', OP.icon(info));
    const tb = PL.sum(wins, function (w) { return runToolBytes(run, w); });
    const tiles = h('div', { class: 'rpt-kpis' });
    const winMs = PL.sum(wins, function (w) { return w.t1 - w.t0; });
    if (S.src) {
      tiles.appendChild(kpi('Storage read', S.readBytes > 0 && winMs > 0 ? PL.mibps(S.readBytes / PL.MiB / (winMs / 1000)) : '0 MiB/s', PL.bytes(S.readBytes) + ' counted on the ' + S.src + (tb > 0 ? ' \u00b7 the test read ' + PL.bytes(tb) : ''), 'accent'));
      tiles.appendChild(kpi('Storage IOPS', PL.num(S.readIops + (S.writeIops || 0), 0) + ' per s', 'reads ' + PL.num(S.readIops, 0) + ' \u00b7 writes ' + PL.num(S.writeIops, 0) + ' \u00b7 peak ' + PL.num(S.iopsPeak, 0)));
      tiles.appendChild(kpi('Latency per I/O', PL.ms(S.lat), 'read ' + PL.ms(S.readLat) + ' \u00b7 write ' + PL.ms(S.writeLat) + ' \u00b7 peak ' + PL.ms(max0(S.readLatPeak, S.writeLatPeak)), { excellent: 'ok', good: 'ok', fair: 'warn', poor: 'bad' }[OP.rateLat(S.lat)] || ''));
      tiles.appendChild(kpi('Queue length', PL.num(S.queue, 2) + ' average', 'peak ' + qn(S.queuePeak) + (S.src === 'volume' ? ' (Avg. Disk Queue Length)' : ' (Avg. Data Queue Length)')));
    }
    if (fin(S.busy)) tiles.appendChild(kpi('Volume busy', PL.pct(S.busy, 0), 'peak ' + PL.pct(S.busyPeak, 0) + ' (100% - % Idle Time)', S.busy >= 90 ? 'warn' : ''));
    if (fin(S.diskLat)) tiles.appendChild(kpi('Physical disk', PL.num(S.diskIops, 0) + ' transfers/s', PL.ms(S.diskLat) + ' each \u00b7 ' + (S.diskInstance ? 'disk ' + S.diskInstance : '')));
    if (fin(S.cacheHit)) tiles.appendChild(kpi('File cache', PL.pct(S.cacheHit, 0) + ' hits', PL.num(S.cacheReads, 0) + ' copy reads/s (whole computer)'));
    if (fin(S.nicUtilPeak)) tiles.appendChild(kpi('Network adapter', PL.pct(S.nicUtilPeak, 0) + ' peak', 'of ' + PL.num(S.nicBps / 1e6, 0) + ' Mbit/s \u00b7 received ' + PL.mibps(S.nicRxPeak / PL.MiB) + ' peak', S.nicUtilPeak >= 80 ? 'warn' : ''));
    if (fin(S.retrPct)) tiles.appendChild(kpi('TCP retransmissions', PL.pct(S.retrPct, 2), PL.int(S.segRetr) + ' of ' + PL.int(S.segSent) + ' segments', S.retrPct >= 1 ? 'bad' : S.retrPct >= 0.1 ? 'warn' : 'ok'));
    if (fin(S.stalls) && S.stalls > 0) tiles.appendChild(kpi('SMB credit stalls', PL.int(S.stalls), 'the server limited outstanding requests', 'warn'));
    if (fin(S.cpu)) tiles.appendChild(kpi('CPU', PL.pct(S.cpu, 0) + ' average', 'peak ' + PL.pct(S.cpuPeak, 0) + ' (this computer)'));
    sec.appendChild(balance(tiles, 4));
    const P = OP.runPace(bundle, d);
    const cacheNote = plan.fsCache === 'use' ? 'The test read through the Windows file cache (as chosen), like an application that re-reads the same files: data read before can come from memory.'
      : plan.fsCache === 'bypass' ? (plan.fsCacheFallback ? 'The storage refused unbuffered reads, so the test fell back to reading through the Windows file cache: data read before can come from memory.' : 'The test bypassed the Windows file cache (unbuffered reads, as an application\'s first read of a file), so every byte came from the ' + noun + '.')
        : 'This run was made before the cache option existed: reads went through the Windows file cache.';
    sec.appendChild(note(cacheNote + (P ? ' ' + P.text : ''), P && P.tone === 'warn' ? 'warn' : 'info'));
    if (wins.length) {
      const rows = wins.map(function (w) {
        const s = OP.summary(doc, w.t0, w.t1), b = runToolBytes(run, w), ms = Math.max(1, w.t1 - w.t0);
        return { w: w, S: s, tool: b, toolMiBps: b / PL.MiB / (ms / 1000), storMiBps: s.readBytes / PL.MiB / (ms / 1000), ms: ms };
      });
      sec.appendChild(card('Per iteration: the test against the storage', table([
        { label: 'Iteration', value: function (r) { return r.w.iter; }, num: true },
        { label: 'Window', value: function (r) { return PL.dur(r.ms); }, sort: function (r) { return r.ms; }, num: true },
        { label: 'Test read', value: function (r) { return PL.mibps(r.toolMiBps); }, sort: function (r) { return r.toolMiBps; }, num: true },
        { label: 'Storage read', value: function (r) { return PL.mibps(r.storMiBps); }, sort: function (r) { return r.storMiBps; }, num: true },
        { label: 'From storage', value: function (r) { return r.tool > 0 ? PL.pct(100 * r.S.readBytes / r.tool, 0) : '-'; }, num: true, title: 'Bytes Windows counted on the storage, against the bytes the test read' },
        { label: 'Reads/s', value: function (r) { return PL.num(r.S.readIops, 0); }, num: true },
        { label: 'Read latency', value: function (r) { return PL.ms(r.S.readLat); }, sort: function (r) { return r.S.readLat; }, num: true },
        { label: 'Queue avg / peak', value: function (r) { return PL.num(r.S.queue, 2) + ' / ' + qn(r.S.queuePeak); }, num: true },
        fin(S.busy) ? { label: 'Busy', value: function (r) { return PL.pct(r.S.busy, 0); }, num: true } : null,
        { label: 'CPU', value: function (r) { return PL.pct(r.S.cpu, 0); }, num: true }
      ].filter(Boolean), rows, { compact: true, sortable: false })));
      if (rows.length > 1 && rows[0].tool > 0) {
        const first = rows[0], later = rows.slice(1);
        const laterShare = PL.sum(later, function (r) { return r.S.readBytes; }) / Math.max(1, PL.sum(later, function (r) { return r.tool; }));
        const firstShare = first.S.readBytes / first.tool;
        if (firstShare > 0.7 && laterShare < 0.4) sec.appendChild(note('The first iteration read from the storage (' + PL.pct(100 * firstShare, 0) + '), the later ones mostly from memory (' + PL.pct(100 * laterShare, 0) + '): the files stayed in the Windows file cache between iterations. The first iteration is the storage result.', 'warn'));
      }
    }
    const bands = wins.map(function (w) { return { x0: w.t0, x1: w.t1, label: 'Iteration ' + w.iter }; });
    let xo = {};
    if (wins.length) {
      const first = wins[0].t0, last = wins[wins.length - 1].t1, pad = Math.max(1500, (last - first) * 0.08);
      xo = { min: Math.max(0, first - pad), max: last + pad };
    }
    const tool = run.mode === 'files' ? R.rateSeries(d.samples || [], ['down'], (doc.intervalMs || 500) <= 500 ? 500 : 1000) : null;
    sec.appendChild(chartGrid(storageCharts(doc, { bands: bands, x: xo, tool: tool && tool.some(function (p) { return p[1] > 0; }) ? tool : null })));
    sec.appendChild(h('div', { class: 'rpt-grid2' }, card('The storage', kv(OP.identity(info, run.probe))), countersCard(doc)));
    const notes = (info.notes || []).concat(doc.notes || []).concat(doc.error ? [doc.error] : []);
    if (notes.length) sec.appendChild(h('ul', { class: 'rpt-findings' }, notes.map(function (n) { return h('li', { class: 'info' }, n); })));
    return sec;
  };

  // ---------------------------------------------------------------- app-driven captures
  // Recording time (ms since the capture started) of a moment in UTC milliseconds: the markers carry corrected UTC, and
  // the window start is the same clock's start corrected the same way.
  function capT(run, utcMs) { return utcMs - Date.parse(run.startUtc); }
  function capEnd(run, doc) { return doc && doc.endT >= 0 ? doc.endT : (run.durationMs || 0); }

  // One result per ticked sub-test, from the counters and file events inside its Start-Finish periods; a sub-test that
  // was never started with its button gets the whole window.
  OP.subResults = function (bundle) {
    const run = bundle.run, doc = OP.doc(bundle);
    if (!doc || !R.capSubTests) return [];
    const end = capEnd(run, doc);
    return R.capSubTests(run).map(function (k) {
      const ivs = R.capIntervals(run.markers, k).map(function (iv) { return [iv.s === null ? 0 : capT(run, iv.s), iv.e === null ? end : capT(run, iv.e)]; })
        .filter(function (iv) { return iv[1] > iv[0]; });
      const marked = ivs.length > 0;
      const S = OP.summary(doc, marked ? ivs : [[0, end]], null, true);
      return { k: k, t: R.TC_CAP[k], ivs: ivs, marked: marked, ms: PL.sum(ivs, function (iv) { return iv[1] - iv[0]; }), S: S, res: subFigure(k, S) };
    });
  };
  function rateText(bytes, ms) { return ms > 0 && bytes > 0 ? PL.mibps(bytes / PL.MiB / (ms / 1000)) : '-'; }
  function subFigure(k, S) {
    const f = S.files || { new: 0, change: 0, rename: 0, delete: 0 }, act = S.activeMs || S.ms;
    const wr = S.writeBytes > 0 ? PL.bytes(S.writeBytes) + ' written at ' + rateText(S.writeBytes, act) + ' while busy' : 'nothing written';
    const rd = S.readBytes > 0 ? PL.bytes(S.readBytes) + ' read at ' + rateText(S.readBytes, act) + ' while busy' : 'nothing read from the storage';
    const wl = S.writes > 0 ? 'write ' + PL.ms(S.writeLat) + ' per I/O' : '', rl = S.reads > 0 ? 'read ' + PL.ms(S.readLat) + ' per I/O' : '';
    const pl = function (n, w) { return PL.int(n) + ' ' + w + (n === 1 ? '' : 's'); };
    switch (k) {
      case 'UPLOAD': return { value: pl(f.new, 'new file'), sub: [wr, wl].filter(Boolean).join(' \u00b7 '), rating: S.writes > 0 ? OP.rateLat(S.writeLat) : 'na', seen: f.new > 0 || S.writeBytes > 0 };
      case 'DOWNLOAD': return { value: S.readBytes > 0 ? PL.bytes(S.readBytes) + ' read' : 'No storage reads', sub: [rd, rl, S.reads > 0 ? PL.num(S.readIopsPeak, 0) + ' reads/s peak' : ''].filter(Boolean).join(' \u00b7 '), rating: S.reads > 0 ? OP.rateLat(S.readLat) : 'na', seen: S.readBytes > 0 };
      case 'MODIFY': return { value: pl(f.change, 'file') + ' changed', sub: [wr, wl].filter(Boolean).join(' \u00b7 '), rating: S.writes > 0 ? OP.rateLat(S.writeLat) : 'na', seen: f.change > 0 };
      case 'RENAME': return { value: pl(f.rename, 'file') + ' renamed', sub: fin(S.metaOps) ? PL.int(S.metaOps) + ' SMB metadata requests' : 'renames move no data', rating: 'na', seen: f.rename > 0 };
      case 'DEL': return { value: pl(f.delete, 'file') + ' deleted', sub: fin(S.metaOps) ? PL.int(S.metaOps) + ' SMB metadata requests' : '', rating: 'na', seen: f.delete > 0 };
      case 'CONCUR': return { value: 'queue ' + qn(S.queuePeak) + ' at peak', sub: PL.num(S.iopsPeak, 0) + ' I/Os per second peak \u00b7 latency ' + PL.ms(S.lat), rating: OP.rateLat(S.lat), seen: S.iopsPeak > 0 };
      case 'IOPS': return { value: PL.num(S.iopsPeak, 0) + ' I/Os per second (peak)', sub: 'average ' + PL.num((S.readIops || 0) + (S.writeIops || 0), 1) + ' \u00b7 ' + (S.activeMs > 0 ? 'while busy ' + PL.num(((S.reads || 0) + (S.writes || 0)) / (S.activeMs / 1000), 1) : 'no I/O counted'), rating: OP.rateLat(S.lat), seen: S.iopsPeak > 0 };
      case 'LAT': return { value: PL.ms(S.lat) + ' per I/O', sub: [rl, wl, 'peak ' + PL.ms(max0(S.readLatPeak, S.writeLatPeak))].filter(Boolean).join(' \u00b7 '), rating: OP.rateLat(S.lat), seen: S.lat > 0 };
      case 'META': return { value: fin(S.meta) ? PL.num(S.metaPeak, 0) + ' metadata requests/s (peak)' : PL.int(f.new + f.change + f.rename + f.delete) + ' file events', sub: fin(S.metaOps) ? PL.int(S.metaOps) + ' SMB metadata requests (open, list, properties)' : 'folder listings and properties do not change files; on a share the SMB counters count them', rating: 'na', seen: S.metaOps > 0 || f.total > 0 ? true : fin(S.metaOps) ? false : null };
      default: return { value: PL.bytes((S.readBytes || 0) + (S.writeBytes || 0)) + ' moved', sub: [rd, wr].join(' \u00b7 '), rating: OP.rateLat(S.lat), seen: S.reads > 0 || S.writes > 0 };
    }
  }
  OP.subFigure = subFigure;
  // The activity a sub-test's lane shows while a capture runs: [t, value] per row of the counter that matters for it.
  OP.laneSeries = function (doc, k) {
    const pick = function (ids) { for (let i = 0; i < ids.length; i++) if (OP.has(doc, ids[i])) return ids[i]; return null; };
    const sum = function (a, b) {
      const sa = a ? OP.series(doc, a) : [], sb = b ? OP.series(doc, b) : [];
      return (sa.length ? sa : sb).map(function (p, i) { const x = sa.length ? sa[i][1] : 0, y = sb.length ? sb[i][1] : 0; return [p[0], (x || 0) + (y || 0)]; });
    };
    const rd = pick(['vol.rd', 'smb.rd']), wr = pick(['vol.wr', 'smb.wr']);
    switch (k) {
      case 'UPLOAD': return OP.has(doc, 'fs.new') ? sum('fs.new', wr) : sum(wr, null);
      case 'DOWNLOAD': return sum(rd, null);
      case 'MODIFY': return OP.has(doc, 'fs.chg') ? sum('fs.chg', wr) : sum(wr, null);
      case 'RENAME': return sum(pick(['fs.ren']), pick(['smb.meta']));
      case 'DEL': return sum(pick(['fs.del']), pick(['smb.meta']));
      case 'META': return sum(pick(['smb.meta', 'fs.new']), null);
      default: return sum(rd, wr);
    }
  };
  OP.subSection = function (bundle, opts) {
    opts = opts || {};
    const list = OP.subResults(bundle);
    if (!list.length) return null;
    const sec = section('', opts.title || 'Sub-tests on the on-premises storage', 'One result per sub-test, from the counters and the file events between its Start and Finish markers' + (list.some(function (x) { return !x.marked; }) ? '; a sub-test that was never started with its button is evaluated over the whole window' : '') + '. File counts come from the folder\'s change notifications, to the millisecond; bytes and I/Os from the counters of the whole ' + (OP.doc(bundle) && isNet(OP.doc(bundle).info) ? 'share' : 'volume') + ' over the seconds a period touches, so other programs\' I/O in those seconds is included. Latency is rated: ' + OP.LAT_RULE.replace(/^Average time per I\/O as Windows measured it \([^)]*\): /, ''), 'goal');
    sec.appendChild(table([
      { label: 'Sub-test', render: function (x) { return h('span', { class: 'doc-op' }, R.ico(x.t.icon, 16), h('b', null, x.t.title)); }, value: function (x) { return x.t.title; } },
      { label: 'Marked', value: function (x) { return x.marked ? PL.dur(x.ms) + (x.ivs.length > 1 ? ' in ' + x.ivs.length + ' periods' : '') : 'not marked (whole window)'; } },
      { label: 'Result', value: function (x) { return x.res.value; } },
      { label: 'Rating', render: function (x) { return R.rateChip(x.res.rating); }, value: function (x) { return x.res.rating; } },
      { label: 'Details', value: function (x) { return x.res.sub + (x.res.seen !== false ? '' : (x.res.sub ? ' \u00b7 ' : '') + 'nothing seen for this sub-test'); }, cls: 'wrap' }
    ], list, { compact: true, sortable: false }));
    return sec;
  };

  // The executive summary of a capture of on-premises storage.
  OP.captureAssess = function (bundle) {
    const run = bundle.run, doc = OP.doc(bundle), app = run.application || 'the application';
    const A = { run: run, cards: [], points: [], recs: [], targets: [], kind: 'capture' };
    if (!doc) {
      A.verdict = { tone: 'warn', label: 'No recording', title: 'The on-premises recording is missing', text: 'This capture has no onprem.json, so nothing can be reported about the on-premises storage.' };
      return A;
    }
    const info = doc.info || {}, noun = OP.noun(info), S = OP.summary(doc), f = S.files;
    const subs = OP.subResults(bundle);
    A.S = S;
    A.subResults = subs;
    const moved = (S.readBytes || 0) + (S.writeBytes || 0);
    if (S.src) {
      A.cards.push({ label: 'Data moved', icon: 'gauge', value: PL.bytes(moved), sub: 'read ' + PL.bytes(S.readBytes) + ' \u00b7 written ' + PL.bytes(S.writeBytes) + ' on the ' + S.src, chip: { text: 'Measured', cls: 'r-info' }, why: 'The bytes Windows counted on the ' + noun + ' in the window (every program on this computer, reads served from memory not included).' });
      A.cards.push({ label: 'Latency per I/O', icon: 'stopwatch', value: S.reads > 0 || S.writes > 0 ? PL.ms(S.lat) : 'no I/O', sub: 'read ' + PL.ms(S.readLat) + ' \u00b7 write ' + PL.ms(S.writeLat) + ' \u00b7 peak ' + PL.ms(max0(S.readLatPeak, S.writeLatPeak)), rating: OP.rateLat(S.lat), why: OP.LAT_RULE });
      A.cards.push({ label: 'Busiest moment', icon: 'ops', value: PL.num(S.iopsPeak, 0) + ' I/Os per s', sub: 'queue peak ' + qn(S.queuePeak) + ' \u00b7 average queue ' + PL.num(S.queue, 2), rating: OP.rateQueue(S.queue), why: 'The average queue is rated: up to 1 Excellent, 2 Good, 4 Fair, above Poor.' });
    }
    if (f) A.cards.push({ label: 'File activity', icon: 'files', value: PL.int(f.total) + ' file events', sub: PL.int(f.new) + ' created \u00b7 ' + PL.int(f.change) + ' changed \u00b7 ' + PL.int(f.rename) + ' renamed \u00b7 ' + PL.int(f.delete) + ' deleted', chip: f.status === 'unavailable' ? { text: 'Not watched', cls: 'r-na' } : { text: 'Watched', cls: 'r-info' }, why: f.status === 'unavailable' ? (f.error || 'Windows could not watch this folder for changes.') : 'Change notifications of the folder and its sub-folders: a change is new content (a save through a temporary file counts once; attribute changes alone are not counted), folders are left out.' });
    const P = OP.pace(S, { isRun: false });
    if (P) {
      A.bott = P;
      A.cards.push({ label: 'What set the pace', icon: 'pace', value: P.value, sub: '', chip: { text: P.chip[0], cls: P.chip[1] }, why: P.text });
    }
    if (fin(S.cpu)) A.cards.push({ label: 'This computer', icon: 'cpu', value: PL.pct(S.cpu, 0) + ' CPU', sub: 'peak ' + PL.pct(S.cpuPeak, 0) + (fin(S.memLow) ? ' \u00b7 ' + PL.num(S.memLow, 0) + ' MB memory free at least' : ''), rating: S.cpuPeak >= 95 && S.cpu >= 85 ? 'poor' : S.cpuPeak > 85 ? 'good' : 'excellent', why: 'CPU of the computer the capture ran on: run it on the application server to see the application\'s load.' });
    if (fin(S.nicUtilPeak)) A.cards.push({ label: 'Network to the file server', icon: 'round-trip', value: PL.pct(S.nicUtilPeak, 0) + ' of the link', sub: PL.num(S.nicBps / 1e6, 0) + ' Mbit/s adapter' + (fin(S.retrPct) ? ' \u00b7 ' + PL.pct(S.retrPct, 2) + ' retransmitted' : ''), rating: S.nicUtilPeak >= 80 || S.retrPct >= 1 ? 'fair' : 'excellent', why: 'Peak use of the network adapter that reaches the file server, and TCP retransmissions of this computer.' });
    const lv = OP.rateLat(S.lat);
    let tone = 'ok', label = 'Recorded';
    if (doc.error) { tone = 'warn'; label = 'Recorded with gaps'; }
    else if (lv === 'poor' || (P && P.tone === 'warn')) { tone = 'warn'; label = 'Storage under pressure'; }
    else if (lv === 'excellent' || lv === 'good') label = 'Storage performed well';
    const sent = [];
    sent.push('In the ' + PL.dur(run.durationMs) + ' window, Windows counted ' + PL.bytes(S.readBytes) + ' read and ' + PL.bytes(S.writeBytes) + ' written on ' + (info.path || 'the folder') + ' (' + noun + ')' + (S.reads > 0 || S.writes > 0 ? ', at ' + PL.ms(S.lat) + ' per I/O with ' + PL.num(S.queue, 2) + ' I/Os waiting on average.' : ', and no I/O.'));
    if (f && f.total) sent.push(cap1(app) + ' created ' + PL.int(f.new) + ', changed ' + PL.int(f.change) + ', renamed ' + PL.int(f.rename) + ' and deleted ' + PL.int(f.delete) + ' file(s) in the folder.');
    A.verdict = { tone: tone, label: label, title: S.reads > 0 || S.writes > 0 ? PL.bytes(moved) + ' moved on the ' + noun + ' at ' + PL.ms(S.lat) + ' per I/O' : 'No storage I/O counted on the ' + noun, text: sent.join(' ') };
    if (P) A.points.push([P.tone, P.text]);
    if (fin(S.cacheHit) && S.cacheReads >= 10) A.points.push(['info', 'The Windows file cache answered ' + PL.pct(S.cacheHit, 0) + ' of the cached reads on this computer: reads it answers never reach the storage counters, so the storage did less work than ' + app + ' asked for.']);
    // seen === null: the sub-test's activity cannot show in what Windows measures here (listings on a local disk).
    subs.filter(function (x) { return x.marked && x.res.seen === false; }).forEach(function (x) { A.points.push(['warn', x.t.title + ' was marked running for ' + PL.dur(x.ms) + ', but the counters and file events show none of its activity: check that ' + app + ' used ' + (info.path || 'this folder') + ' (and not another folder or a cache).']); });
    if (f && f.status === 'unavailable') A.points.push(['warn', 'Windows could not watch the folder for changes (' + (f.error || 'not supported by this file system') + '): the file counts are missing, the counters are not.']);
    if (f && f.overflow) A.points.push(['warn', 'Windows dropped change notifications ' + PL.int(f.overflow) + ' time(s) (its buffer overflowed): the file counts are a lower bound.']);
    if (!subs.some(function (x) { return x.marked; })) A.recs.push(['info', 'Use the Start and Finish buttons of each sub-test while the testers work: the report then gives each sub-test its own figures instead of the whole window.']);
    if (lv === 'poor') A.recs.push(['warn', 'Latency above 20 ms per I/O makes every file operation of ' + app + ' slow. ' + (isNet(info) ? 'Check the file server\'s own disk counters and the network path (round trip, retransmissions); ' : 'Check what else uses the volume and the disks behind it; ') + 'compare with Azure in a capture of the same sub-tests.']);
    if (S.retrPct >= 1) A.recs.push(['warn', 'TCP retransmissions above 1% point to packet loss between this computer and the file server: involve the network team.']);
    A.recs.push(['info', 'Capture the same sub-tests with the application on Azure storage, then tick both captures in Results & reports and press Compare selected: the comparison lines them up sub-test by sub-test (time, files, data and response time).']);
    return A;
  };
  function cap1(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  function captureTiles(S, run) {
    const tiles = h('div', { class: 'rpt-kpis' });
    const act = S.activeMs || 0;
    if (S.src) {
      tiles.appendChild(kpi('Read from the storage', PL.bytes(S.readBytes), act > 0 && S.readBytes > 0 ? rateText(S.readBytes, act) + ' while busy \u00b7 peak ' + PL.mibps(S.readBpsPeak / PL.MiB) : 'no reads counted', 'accent'));
      tiles.appendChild(kpi('Written to the storage', PL.bytes(S.writeBytes), act > 0 && S.writeBytes > 0 ? rateText(S.writeBytes, act) + ' while busy \u00b7 peak ' + PL.mibps(S.writeBpsPeak / PL.MiB) : 'no writes counted', 'accent'));
      tiles.appendChild(kpi('I/Os per second', PL.num(S.iopsPeak, 0) + ' peak', 'reads ' + PL.num(S.readIopsPeak, 0) + ' \u00b7 writes ' + PL.num(S.writeIopsPeak, 0) + ' peak \u00b7 busy ' + PL.dur(act) + ' of ' + PL.dur(run.durationMs)));
      tiles.appendChild(kpi('Latency per I/O', PL.ms(S.lat), 'read ' + PL.ms(S.readLat) + ' \u00b7 write ' + PL.ms(S.writeLat), { excellent: 'ok', good: 'ok', fair: 'warn', poor: 'bad' }[OP.rateLat(S.lat)] || ''));
      tiles.appendChild(kpi('Queue length', PL.num(S.queue, 2) + ' average', 'peak ' + qn(S.queuePeak)));
    }
    if (fin(S.busy)) tiles.appendChild(kpi('Volume busy', PL.pct(S.busy, 0), 'peak ' + PL.pct(S.busyPeak, 0)));
    if (fin(S.meta)) tiles.appendChild(kpi('SMB metadata', PL.num(S.metaPeak, 0) + ' per s peak', PL.int(S.metaOps) + ' requests (open, list, properties)'));
    if (S.files) tiles.appendChild(kpi('Files', PL.int(S.files.total) + ' events', PL.int(S.files.new) + ' created \u00b7 ' + PL.int(S.files.change) + ' changed \u00b7 ' + PL.int(S.files.rename) + ' renamed \u00b7 ' + PL.int(S.files.delete) + ' deleted'));
    if (fin(S.nicUtilPeak)) tiles.appendChild(kpi('Network adapter', PL.pct(S.nicUtilPeak, 0) + ' peak', fin(S.retrPct) ? PL.pct(S.retrPct, 2) + ' TCP retransmissions' : ''));
    if (fin(S.cpu)) tiles.appendChild(kpi('CPU', PL.pct(S.cpu, 0) + ' average', 'peak ' + PL.pct(S.cpuPeak, 0) + ' (this computer)'));
    return balance(tiles, 4);
  }

  function filesSection(doc, run, offAbs) {
    const f = doc.files;
    if (!f) return null;
    const sec = section('', 'File activity in the folder', 'What Windows reported for ' + (f.root || 'the folder') + ' and its sub-folders: files created, changed, renamed and deleted. A change is new content: a save through a temporary file (as Office and many editors do) counts once, and a change of attributes alone is not counted; temporary files are listed but not counted; folders are left out.', 'files');
    if (f.status === 'unavailable') { sec.appendChild(note(f.error || 'Windows could not watch the folder.', 'warn')); return sec; }
    const ev = (f.events || []).filter(function (e) { return !e.tmp; });
    const byExt = {};
    ev.forEach(function (e) { const m = /\.([A-Za-z0-9]{1,8})$/.exec(e.p || ''); const x = m ? m[1].toLowerCase() : '(none)'; const b = byExt[x] || (byExt[x] = { ext: x, new: 0, change: 0, rename: 0, delete: 0, n: 0 }); if (b[e.k] !== undefined) b[e.k]++; b.n++; });
    const g = h('div', { class: 'rpt-grid2' });
    g.appendChild(card('By kind', table([
      { label: 'Kind', render: function (k) { return h('span', null, h('i', { class: 'rpt-dot', style: { background: FILE_KIND[k].color } }), FILE_KIND[k].label); }, value: function (k) { return k; } },
      { label: 'Files', value: function (k) { return PL.int(k === 'new' ? f.created : k === 'change' ? f.changed : k === 'rename' ? f.renamed : f.deleted); }, num: true }
    ], Object.keys(FILE_KIND), { compact: true, sortable: false })));
    const exts = Object.keys(byExt).map(function (k) { return byExt[k]; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 12);
    g.appendChild(card('By file type', exts.length ? table([
      { label: 'Type', value: function (x) { return x.ext; }, cls: 'mono' },
      { label: 'Created', value: function (x) { return PL.int(x.new); }, num: true },
      { label: 'Changed', value: function (x) { return PL.int(x.change); }, num: true },
      { label: 'Renamed', value: function (x) { return PL.int(x.rename); }, num: true },
      { label: 'Deleted', value: function (x) { return PL.int(x.delete); }, num: true }
    ], exts, { compact: true }) : h('p', { class: 'rpt-small' }, 'No file events.')));
    sec.appendChild(g);
    const all = (f.events || []);
    if (all.length) sec.appendChild(card('Events' + (f.eventsNotKept ? ' (first ' + PL.int(all.length) + '; ' + PL.int(f.eventsNotKept) + ' more counted, not listed)' : ''), table([
      { label: 'Time (UTC)', value: function (e) { return PL.utc(new Date(offAbs + e.t).toISOString(), true).substring(11); }, sort: function (e) { return e.t; } },
      { label: 'Since start', value: function (e) { return PL.dur(e.t); }, sort: function (e) { return e.t; }, num: true },
      { label: 'Event', render: function (e) { return h('span', null, h('i', { class: 'rpt-dot', style: { background: (FILE_KIND[e.k] || {}).color || '#8593aa' } }), (FILE_KIND[e.k] || {}).label || e.k, e.tmp ? ' (temporary)' : ''); }, value: function (e) { return e.k; } },
      { label: 'File', value: function (e) { return e.p + (e.o ? '  \u2190 ' + e.o : ''); }, cls: 'mono small wrap' }
    ], all, { compact: true, limit: 60 })));
    if (f.overflow) sec.appendChild(note('Windows dropped change notifications ' + PL.int(f.overflow) + ' time(s) because its buffer overflowed: the counts are a lower bound.', 'warn'));
    return sec;
  }

  function methodCard(bundle, doc) {
    const run = bundle.run, w = run.window || {};
    return card('Method and evidence', kv([
      ['What was recorded', 'Windows performance counters of the ' + OP.noun(doc.info) + ' every ' + PL.dur(doc.intervalMs || 1000) + (doc.files ? ', and the change notifications of the folder' : '') + ', from Start to Stop of the live capture.'],
      ['Read-only', 'The capture reads counters and change notifications only: it opened no file and wrote, changed or deleted nothing.'],
      ['Clock', w.clock || 'this computer\'s clock'],
      ['Rows', PL.int((doc.rows || []).length) + ' rows of ' + PL.int((doc.counters || []).length) + ' counters' + (doc.resolutionMs > doc.intervalMs ? ', one per ' + PL.dur(doc.resolutionMs) + ' (older rows averaged in pairs)' : '')],
      ['run.json SHA-256', h('span', { class: 'mono wrap' }, bundle.runSha256 || '-')],
      ['Files', 'run.json (the capture), onprem.json (counters and file events)']
    ]));
  }

  // The on-premises part of a capture that recorded both Azure and on-premises storage.
  OP.captureSection = function (bundle) {
    const run = bundle.run, doc = OP.doc(bundle);
    if (!doc) return null;
    const info = doc.info || {}, S = OP.summary(doc), t0 = Date.parse(run.startUtc);
    const sec = section('', 'On-premises storage in the same window', 'What Windows measured on ' + (info.path || 'the on-premises folder') + ' (' + OP.noun(info) + ') while the capture ran: the counters Performance Monitor shows and the file events of the folder, on the same clock and markers as the Azure figures above.', OP.icon(info));
    sec.appendChild(captureTiles(S, run));
    const P = OP.pace(S, {});
    if (P) sec.appendChild(note(P.text, P.tone === 'warn' ? 'warn' : 'info'));
    const subs = OP.subResults(bundle);
    if (subs.length) sec.appendChild(card('Sub-tests on the on-premises storage', table([
      { label: 'Sub-test', value: function (x) { return x.t.title; } },
      { label: 'Marked', value: function (x) { return x.marked ? PL.dur(x.ms) : 'whole window'; } },
      { label: 'Result', value: function (x) { return x.res.value; } },
      { label: 'Rating', render: function (x) { return R.rateChip(x.res.rating); }, value: function (x) { return x.res.rating; } },
      { label: 'Details', value: function (x) { return x.res.sub; }, cls: 'wrap' }
    ], subs, { compact: true, sortable: false })));
    const markers = (run.markers || []).map(function (m) { return { x: Date.parse(m.utc), label: m.label, color: '#5c6b85' }; });
    sec.appendChild(chartGrid(storageCharts(doc, { offset: t0, markers: markers, x: { type: 'time', min: t0, max: Date.parse(run.endUtc) }, files: true })));
    sec.appendChild(h('div', { class: 'rpt-grid2' }, card('The storage', kv(OP.identity(info, null))), countersCard(doc)));
    return sec;
  };

  // A capture of on-premises storage only: the whole report.
  OP.renderCapture = function (root, bundle, ctx) {
    ctx = ctx || {};
    R._charts = [];
    R._secNo = 0;
    const run = bundle.run, doc = OP.doc(bundle), info = (doc && doc.info) || (run.onprem ? { path: run.onprem.path, kind: run.onprem.kind, kindText: run.onprem.kindText } : {});
    const tci = R.tcInfo(run), app = run.application || '';
    const t0 = Date.parse(run.startUtc), t1 = Date.parse(run.endUtc);
    PL.clear(root);
    const docEl = h('div', { class: 'rpt' });
    root.appendChild(docEl);
    docEl.appendChild(X.cover({
      customer: run.customer, eyebrow: (app ? app + ' activity' : 'Application activity') + ' on ' + OP.kindText(info) + ' \u00b7 ' + tci.title,
      title: run.name || tci.title, subtitle: tci.text + ' Every figure comes from Windows: the performance counters of the storage and the change notifications of the folder, recorded while the application worked. The capture read nothing and wrote nothing.',
      generated: ctx.generatedUtc,
      meta: [['Capture ID', run.runId], ['Window (local)', PL.local(run.startUtc) + ' \u2192 ' + PL.local(run.endUtc)], ['Window (UTC)', PL.utc(run.startUtc) + ' \u2192 ' + PL.utc(run.endUtc)],
        ['Duration', PL.dur(run.durationMs) + ' (live capture)'], ['Storage', OP.kindText(info)], ['Folder', info.path || '-']]
    }));
    if (ctx.toolbar) docEl.appendChild(ctx.toolbar);
    const A = OP.captureAssess(bundle);
    docEl.appendChild(R.summaryBlock(A));
    if (!doc) {
      docEl.appendChild(X.footer(ctx.data));
      R.drawCharts();
      return docEl;
    }
    const S = A.S;
    const subSec = OP.subSection(bundle, { title: 'Sub-tests' });
    if (subSec) docEl.appendChild(subSec);
    const s1 = section('', 'Key results', 'What Windows counted on the ' + OP.noun(info) + ' in the window. "While busy" divides by the seconds in which the storage did at least one I/O, so idle time between the testers\' actions does not dilute the rate.');
    s1.appendChild(captureTiles(S, run));
    docEl.appendChild(s1);
    const markers = (run.markers || []).map(function (m) { return { x: Date.parse(m.utc), label: m.label, color: '#5c6b85' }; });
    const s2 = section('', 'Activity over time', 'Per ' + PL.dur(doc.resolutionMs || doc.intervalMs || 1000) + ' interval, in UTC. Vertical lines are the markers set during the capture (the Start and Finish buttons of the sub-tests).');
    s2.appendChild(chartGrid(storageCharts(doc, { offset: t0, markers: markers, x: { type: 'time', min: t0, max: t1 }, files: true })));
    if ((run.markers || []).length) s2.appendChild(card('Markers', table([
      { label: '#', value: function (m) { return m.seq; }, num: true },
      { label: 'Time (UTC)', value: function (m) { return PL.utc(m.utc, true); } },
      { label: 'Since start', value: function (m) { return PL.dur(Date.parse(m.utc) - t0); }, num: true },
      { label: 'Marker', value: function (m) { return m.label; } },
      { label: 'Note', value: function (m) { return m.text; }, cls: 'wrap' }
    ], run.markers, { compact: true, sortable: false })));
    docEl.appendChild(s2);
    const fsec = filesSection(doc, run, t0);
    if (fsec) docEl.appendChild(fsec);
    const s4 = section('', 'The storage, the counters and the method', 'What the folder is, which counters were read and how the capture was made.', OP.icon(info));
    s4.appendChild(h('div', { class: 'rpt-grid2' }, card('The storage', kv(OP.identity(info, null))), methodCard(bundle, doc)));
    s4.appendChild(countersCard(doc));
    const notes = (info.notes || []).concat(doc.notes || []).concat(doc.error ? [doc.error] : []);
    if (notes.length) s4.appendChild(h('ul', { class: 'rpt-findings' }, notes.map(function (n) { return h('li', { class: 'info' }, n); })));
    if (ctx.downloads) s4.appendChild(ctx.downloads);
    docEl.appendChild(s4);
    docEl.appendChild(X.conclusionSection(A));
    docEl.appendChild(X.footer(ctx.data));
    R.drawCharts();
    return docEl;
  };

  // ---------------------------------------------------------------- live views
  // A recording that grows while a run or capture is live: rows since the last poll, all rows again after the engine
  // averaged older rows into pairs.
  OP.liveModel = function () {
    const M = { doc: { counters: [], rows: [], info: null, startT: -1, intervalMs: 1000, resolutionMs: 1000 }, next: 0, gen: 0, ev: 0, events: [], files: null, error: null, notes: [], at: 0 };
    M.add = function (res) {
      if (!res || res.onprem === false) return;
      if (res.counters) { M.doc.counters = res.counters; delete M.doc._ix; }
      if (res.reset) M.doc.rows = [];
      (res.rows || []).forEach(function (r) { M.doc.rows.push(r); });
      if (res.next !== undefined) M.next = res.next;
      M.gen = res.gen || 0;
      if (res.resolutionMs) M.doc.resolutionMs = res.resolutionMs;
      if (res.info) M.doc.info = res.info;
      if (res.files) M.files = res.files;
      (res.events || []).forEach(function (e) { if (!(e.seq <= M.ev)) { M.events.push(e); M.ev = e.seq; } });
      if (M.events.length > 3000) M.events.splice(0, M.events.length - 3000);
      const n = M.events.length, seen = M.files ? M.files.lastSeq || 0 : 0;
      M.doc.files = M.files ? { events: M.events, status: M.files.status, error: M.files.error, complete: n ? M.events[0].seq === 1 && M.events[n - 1].seq === n && n >= seen : !seen } : null;
      M.error = res.error || null;
      M.notes = res.notes || [];
      M.at = Date.now();
    };
    M.query = function () { return 'orow=' + M.next + '&ogen=' + M.gen + '&ev=' + M.ev; };
    M.lastT = function () { const r = M.doc.rows; return r.length ? r[r.length - 1][0] : 0; };
    M.recent = function (ms) { const t = M.lastT(); return OP.summary(M.doc, t - (ms || 5000), t); };
    M.total = function () { return OP.summary(M.doc); };
    return M;
  };
  // Tiles for a live view: the last seconds, and the totals so far.
  OP.liveTiles = function (M) {
    const S = M.recent(5000), T = M.total(), out = [];
    if (!M.doc.rows.length) return out;
    if (S.src) {
      out.push(['Reads now', PL.num(S.readIops, 0) + '/s', PL.mibps(S.readBps / PL.MiB) + ' \u00b7 ' + PL.bytes(T.readBytes) + ' so far']);
      out.push(['Writes now', PL.num(S.writeIops, 0) + '/s', PL.mibps(S.writeBps / PL.MiB) + ' \u00b7 ' + PL.bytes(T.writeBytes) + ' so far']);
      out.push(['Latency per I/O', S.reads > 0 || S.writes > 0 ? PL.ms(S.lat) : '-', 'last 5 s \u00b7 ' + (T.reads > 0 || T.writes > 0 ? PL.ms(T.lat) + ' overall' : 'no I/O yet'), { excellent: '', good: '', fair: 'warn', poor: 'bad' }[OP.rateLat(S.lat)] || '']);
      out.push(['Queue', qn(S.queuePeak), 'peak of the last 5 s \u00b7 average ' + PL.num(S.queue, 2)]);
    }
    if (fin(S.busy)) out.push(['Volume busy', PL.pct(S.busy, 0), 'last 5 s']);
    if (fin(S.nicUtilPeak)) out.push(['Network adapter', PL.pct(S.nicUtilPeak, 0), fin(S.retrPct) ? PL.pct(S.retrPct, 2) + ' retransmitted' : 'of the link']);
    if (T.files) out.push(['Files', PL.int(T.files.total), PL.int(T.files.new) + ' created \u00b7 ' + PL.int(T.files.change) + ' changed \u00b7 ' + PL.int(T.files.rename) + ' renamed \u00b7 ' + PL.int(T.files.delete) + ' deleted']);
    if (fin(S.cpu)) out.push(['CPU', PL.pct(S.cpu, 0), 'this computer, last 5 s']);
    return out;
  };
  // Live charts: throughput and IOPS, latency and queue; x = ms on the recording's clock plus offset.
  OP.liveCharts = function (thrBox, latBox, M, o) {
    o = o || {};
    const doc = M.doc, off = o.offset || 0, pre = OP.has(doc, 'vol.rd') ? 'vol' : OP.has(doc, 'smb.rd') ? 'smb' : null;
    const xo = o.x || {}, markers = o.markers || [], bands = o.bands || [];
    if (!pre) {
      PLC.line(thrBox, { series: [], empty: doc.rows.length ? 'Windows gives no I/O counters for this storage (see the notes)' : 'Waiting for the first counters\u2026' });
      PLC.line(latBox, { series: [], empty: 'Waiting for the first counters\u2026' });
      return;
    }
    PLC.line(thrBox, { series: [
      o.tool ? { name: 'Read by the test MiB/s', color: COLOR.tool, points: o.tool, width: 2.2 } : null,
      { name: 'Read MiB/s', color: COLOR.read, points: OP.series(doc, pre + '.rb', 1 / PL.MiB, off), area: true },
      { name: 'Written MiB/s', color: COLOR.write, points: OP.series(doc, pre + '.wb', 1 / PL.MiB, off), area: true }
    ].filter(Boolean), x: xo, markers: markers, bands: bands, height: 210, y: { format: fmtAuto, label: 'MiB/s' } });
    PLC.line(latBox, { series: [
      { name: 'Read latency (ms)', color: COLOR.read, points: OP.series(doc, pre + '.lr', 1000, off) },
      { name: 'Write latency (ms)', color: COLOR.write, points: OP.series(doc, pre + '.lw', 1000, off) },
      { name: 'Queue length', color: COLOR.queue, points: OP.series(doc, pre + '.q', 1, off), dash: true, width: 1.5 }
    ], x: xo, markers: markers, bands: bands, height: 210, y: { format: fmtAuto } });
  };

  // ---------------------------------------------------------------- exports
  function pdhTime(ms) {
    const d = new Date(ms), p2 = function (x) { return ('0' + x).slice(-2); };
    return p2(d.getUTCMonth() + 1) + '/' + p2(d.getUTCDate()) + '/' + d.getUTCFullYear() + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes()) + ':' + p2(d.getUTCSeconds()) + '.' + ('00' + d.getUTCMilliseconds()).slice(-3);
  }
  // The counters as a Performance Monitor log (PDH-CSV 4.0, UTC): Performance Monitor (Open a log file), relog and Excel
  // read it. File-event rates are added as their own counter set.
  OP.pdhCsv = function (doc, run) {
    const host = (run && run.environment && run.environment.computerName) || 'COMPUTER';
    const q = function (s) { return '"' + String(s).replace(/"/g, '""') + '"'; };
    const anchor = Date.parse(doc.anchorUtc || (run && run.startUtc) || 0);
    const cols = (doc.counters || []).map(function (c) {
      const set = c.set || 'File events', inst = c.set ? c.instance : 'folder';
      return '\\\\' + host + '\\' + set + (inst ? '(' + inst + ')' : '') + '\\' + c.counter;
    });
    const lines = [[q('(PDH-CSV 4.0) (Coordinated Universal Time)(0)')].concat(cols.map(q)).join(',')];
    (doc.rows || []).forEach(function (r) {
      const out = [q(pdhTime(anchor + r[0]))];
      for (let i = 1; i < r.length; i++) out.push(q(fin(r[i]) ? String(r[i]) : ' '));
      lines.push(out.join(','));
    });
    return lines.join('\r\n') + '\r\n';
  };
  OP.eventsCsv = function (doc, run) {
    const anchor = Date.parse(doc.anchorUtc || (run && run.startUtc) || 0);
    return PL.csv((doc.files && doc.files.events) || [], [
      { label: 'utc', value: function (e) { return new Date(anchor + e.t).toISOString(); } },
      { label: 'ms_since_start', value: function (e) { return e.t; } },
      { label: 'event', value: function (e) { return e.k; } },
      { label: 'temporary', value: function (e) { return e.tmp ? 'yes' : ''; } },
      { label: 'path', value: function (e) { return e.p; } },
      { label: 'old_path', value: function (e) { return e.o || ''; } }
    ]);
  };

  // ---------------------------------------------------------------- the application on two storages, compared
  // What Windows measured on the on-premises storage in the periods of one sub-test (ms on the capture's clock), in the
  // terms R.capturePeriod gives for Azure: the items, the data, the time per I/O and the peaks.
  OP.period = function (bundle, k, ivs) {
    const doc = OP.doc(bundle);
    if (!doc) return null;
    const S = OP.summary(doc, ivs, null, true), f = S.files;
    const out = { itemWord: '', items: NaN, bytes: NaN, dir: null, time: null, peakPerSec: NaN, peakInFlight: NaN, requests: NaN, failed: NaN, S: S };
    const lat = function (avg, peak, unit) { return fin(avg) && avg > 0 ? { avg: avg, peak: peak, unit: unit } : null; };
    if (k === 'UPLOAD') Object.assign(out, { itemWord: 'new files', items: f ? f.new : NaN, bytes: S.writeBytes, dir: 'write', time: lat(S.writeLat, S.writeLatPeak, 'per write I/O') });
    else if (k === 'DOWNLOAD') Object.assign(out, { itemWord: 'documents read', bytes: S.readBytes, dir: 'read', time: lat(S.readLat, S.readLatPeak, 'per read I/O') });
    else if (k === 'MODIFY') Object.assign(out, { itemWord: 'files changed', items: f ? f.change : NaN, bytes: S.writeBytes, dir: 'write', time: lat(S.writeLat, S.writeLatPeak, 'per write I/O') });
    else if (k === 'RENAME') Object.assign(out, { itemWord: 'files renamed', items: f ? f.rename : NaN });
    else if (k === 'DEL') Object.assign(out, { itemWord: 'files deleted', items: f ? f.delete : NaN });
    else if (k === 'META') Object.assign(out, { itemWord: 'metadata requests', items: fin(S.metaOps) ? Math.round(S.metaOps) : NaN });
    else Object.assign(out, { itemWord: 'I/Os', items: Math.round((S.reads || 0) + (S.writes || 0)), bytes: (S.readBytes || 0) + (S.writeBytes || 0), dir: 'both', time: lat(S.lat, max0(S.readLatPeak, S.writeLatPeak), 'per I/O'), peakPerSec: S.iopsPeak, peakInFlight: S.queuePeak });
    return out;
  };

  // The sides of a comparison of application captures: one per capture, two for a capture of both storages (they share
  // one clock and the same Start-Finish periods). The first side is the baseline.
  const SIDE_COLOR = { onprem: '#5b4bb7', azure: '#0f6cbd' };
  function appSides(bundles) {
    const sides = [];
    bundles.forEach(function (b, i) {
      const st = b.run.storage || 'azure';
      if (st !== 'azure' && OP.doc(b)) sides.push({ b: b, run: b.run, kind: 'onprem', n: i + 1 });
      if (st !== 'onprem') sides.push({ b: b, run: b.run, kind: 'azure', n: i + 1 });
    });
    const count = {};
    sides.forEach(function (s) { count[s.kind] = (count[s.kind] || 0) + 1; });
    sides.forEach(function (s) {
      const info = s.kind === 'onprem' ? OP.doc(s.b).info || {} : {};
      const more = count[s.kind] > 1 ? ' (capture ' + s.n + ')' : '';
      s.label = (s.kind === 'onprem' ? 'On-premises' : 'Azure') + more;
      s.where = (s.kind === 'onprem' ? 'on-premises' : 'on Azure') + more;
      s.storage = s.kind === 'onprem' ? OP.kindText(info) + ': ' + (info.path || '-') : 'Azure Blob Storage: ' + ((s.run.target && s.run.target.accountName) || '-');
      s.icon = s.kind === 'onprem' ? OP.icon(info) : 'storage-account';
      s.color = SIDE_COLOR[s.kind];
    });
    return sides;
  }
  // A sub-test's periods on one side: its Start-Finish markers; the whole capture when it was the only sub-test ticked and
  // nothing was marked (how "window"); otherwise the whole capture without a time to compare (how "unmarked").
  function appPeriods(side, k) {
    const run = side.run, t0 = Date.parse(run.startUtc), t1 = t0 + (run.durationMs > 0 ? run.durationMs : Date.parse(run.endUtc) - t0);
    let ivs = R.capIntervals(run.markers, k).map(function (iv) { return [iv.s === null ? t0 : iv.s, iv.e === null ? t1 : iv.e]; }).filter(function (iv) { return iv[1] > iv[0]; });
    const how = ivs.length ? 'marked' : R.capSubTests(run).length === 1 ? 'window' : 'unmarked';
    if (!ivs.length) ivs = [[t0, t1]];
    return { ivs: ivs, how: how, ms: how === 'unmarked' ? NaN : PL.sum(ivs, function (iv) { return iv[1] - iv[0]; }), t0: t0 };
  }
  function appFigures(side, k) {
    const P = appPeriods(side, k);
    const F = side.kind === 'onprem' ? OP.period(side.b, k, P.ivs.map(function (iv) { return [iv[0] - P.t0, iv[1] - P.t0]; })) : R.capturePeriod(side.b, k, P.ivs);
    return { P: P, F: F, rate: F && P.how !== 'unmarked' && F.bytes > 0 && P.ms > 0 ? F.bytes / PL.MiB / (P.ms / 1000) : NaN };
  }
  // A time against the baseline's: "2.5x as long", "40% longer", "30% less time", "about the same time".
  function longer(r) {
    if (!(r > 0)) return '';
    if (Math.abs(r - 1) < 0.05) return 'about the same time';
    if (r < 1) return PL.num(100 - 100 * r, 0) + '% less time';
    return r < 2 ? PL.num(100 * r - 100, 0) + '% longer' : PL.num(r, r >= 10 ? 0 : 1) + 'x as long';
  }
  function workText(r, side, base) {
    const how = longer(r);
    if (!how) return '';
    return 'took ' + how + ' ' + side.where + (how === 'about the same time' || / as long$/.test(how) ? ' as ' : ' than ') + base.where;
  }
  function respText(t) {
    if (!t) return '-';
    return (t.p50 >= 0 ? PL.ms(t.p50) + ' typical \u00b7 p95 ' + PL.ms(t.p95) : PL.ms(t.avg) + ' on average \u00b7 peak ' + PL.ms(t.peak)) + ' ' + t.unit;
  }

  // The comparison report: the sides, the like-for-like checks, every sub-test side by side, charts, how to read it, and
  // what it means for the move.
  OP.renderAppCompare = function (root, bundles, ctx) {
    ctx = ctx || {};
    R._charts = [];
    R._secNo = 0;
    PL.clear(root);
    const doc = h('div', { class: 'rpt' });
    root.appendChild(doc);
    const sides = appSides(bundles), base = sides[0], others = sides.slice(1);
    const mixed = sides.some(function (s) { return s.kind === 'onprem'; }) && sides.some(function (s) { return s.kind === 'azure'; });
    const app = (bundles[0].run.application || 'the application');
    doc.appendChild(X.cover({
      customer: bundles[0].run.customer || '', eyebrow: 'Comparison report \u00b7 app-driven tests',
      title: mixed ? 'The application on-premises and on Azure' : sides.length + ' application captures compared',
      subtitle: 'The same sub-tests of ' + app + ', side by side: each figure covers the sub-test\'s own Start-Finish period on each side. ' + base.label + ' is the baseline.',
      generated: ctx.generatedUtc,
      meta: sides.slice(0, 6).map(function (s, i) { return [(i === 0 ? 'Baseline' : 'Compared') + ' \u00b7 ' + s.label, s.run.name + ' (' + s.run.runId + ')']; })
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    if (sides.length < 2) { doc.appendChild(note('Select two application captures to compare, for example one of the on-premises storage and one of Azure.')); return doc; }

    // ---- figures: every sub-test the baseline and at least one other side ticked
    const subs = R.CAP_SUBS.filter(function (k) { return R.capSubTests(base.run).indexOf(k) >= 0 && others.some(function (s) { return R.capSubTests(s.run).indexOf(k) >= 0; }); });
    const fig = {};
    sides.forEach(function (s, i) { fig[i] = {}; subs.forEach(function (k) { if (R.capSubTests(s.run).indexOf(k) >= 0) fig[i][k] = appFigures(s, k); }); });
    const azurePending = sides.filter(function (s) { return s.kind === 'azure' && !R.captureData(s.b); });
    const azureEarly = sides.filter(function (s) { return s.kind === 'azure' && R.captureData(s.b) && !R.captureSettled(s.b); });
    // Sub-tests with a time on both sides; a capture of both storages has one set of periods, so its two sides share times.
    const timed = function (i, k) { const a = fig[0][k], b = fig[i] && fig[i][k]; return a && b && a.P.how !== 'unmarked' && b.P.how !== 'unmarked' && a.F && b.F && sides[i].b !== base.b; };

    // ---- executive summary
    const A = { tone: 'info', cards: [], points: [], recs: [] };
    let headline = '', overall = NaN;
    others.forEach(function (s, j) {
      const i = j + 1, ks = subs.filter(function (k) { return timed(i, k); });
      if (!ks.length) return;
      const tb = PL.sum(ks, function (k) { return fig[0][k].P.ms; }), ts = PL.sum(ks, function (k) { return fig[i][k].P.ms; });
      const r = ts / tb;
      if (!headline) { headline = 'The same work ' + workText(r, s, base); overall = r; }
      A.cards.push({ label: 'Time for the same work', icon: 'stopwatch', value: PL.dur(tb) + ' \u2192 ' + PL.dur(ts), sub: base.label + ' \u2192 ' + s.label + ' \u00b7 ' + ks.length + ' sub-test' + (ks.length === 1 ? '' : 's') + ' timed on both', chip: { text: longer(r), cls: Math.abs(r - 1) < 0.05 ? 'r-info' : r < 1 ? 'r-good' : 'r-fair' } });
      ks.slice().sort(function (a, b) { return Math.abs(Math.log(fig[i][b].P.ms / fig[0][b].P.ms)) - Math.abs(Math.log(fig[i][a].P.ms / fig[0][a].P.ms)); }).slice(0, others.length > 1 ? 1 : 3).forEach(function (k) {
        const rk = fig[i][k].P.ms / fig[0][k].P.ms;
        A.cards.push({ label: R.TC_CAP[k].title, icon: R.TC_CAP[k].icon, value: PL.dur(fig[0][k].P.ms) + ' \u2192 ' + PL.dur(fig[i][k].P.ms), sub: longer(rk) + ' ' + s.where, chip: { text: Math.abs(rk - 1) < 0.05 ? 'Same' : rk < 1 ? 'Faster' : 'Slower', cls: Math.abs(rk - 1) < 0.05 ? 'r-info' : rk < 1 ? 'r-good' : 'r-fair' } });
      });
      ks.forEach(function (k) {
        const a = fig[0][k], b = fig[i][k], t = R.TC_CAP[k];
        const items = [a, b].map(function (x) { return fin(x.F.items) ? PL.int(x.F.items) + ' ' + x.F.itemWord : ''; });
        const rates = fin(a.rate) && fin(b.rate) && (k === 'UPLOAD' || k === 'DOWNLOAD' || k === 'MODIFY') ? '; ' + PL.bytes(a.F.bytes) + ' and ' + PL.bytes(b.F.bytes) + ', ' + PL.mibps(a.rate) + ' and ' + PL.mibps(b.rate) + ' over the time marked' : '';
        const itemText = items[0] && items[1] ? '; ' + items[0] + ' and ' + items[1] : items[0] ? '; ' + items[0] + ' ' + base.where : items[1] ? '; ' + items[1] + ' ' + s.where : '';
        A.points.push([Math.abs(b.P.ms / a.P.ms - 1) < 0.05 ? 'info' : b.P.ms < a.P.ms ? 'ok' : 'warn', t.title + ': ' + PL.dur(a.P.ms) + ' ' + base.where + ' and ' + PL.dur(b.P.ms) + ' ' + s.where + ' (' + longer(b.P.ms / a.P.ms) + ')' + itemText + rates + '.']);
      });
    });
    // The storage's own response time, where both sides have one (different measures: per I/O against per request).
    const respK = subs.find(function (k) { return sides.every(function (s, i) { return fig[i][k] && fig[i][k].F && fig[i][k].F.time; }); });
    if (respK && mixed) {
      const on = sides.findIndex(function (s) { return s.kind === 'onprem'; }), az = sides.findIndex(function (s) { return s.kind === 'azure'; });
      const to = fig[on][respK].F.time, ta = fig[az][respK].F.time;
      A.points.push(['info', 'At the storage (' + R.TC_CAP[respK].title + '): the on-premises ' + OP.noun((OP.doc(sides[on].b) || {}).info) + ' answered in ' + PL.ms(to.avg) + ' ' + to.unit + ' on average; Azure Storage took ' + PL.ms(ta.p50) + ' typically ' + ta.unit + ', which includes the network between the application server and Azure. One is a disk I/O and the other a whole request, so they show where the time goes rather than a ratio.']);
      A.cards.push({ label: 'Response time at the storage', icon: 'pace', value: PL.ms(to.avg) + ' \u00b7 ' + PL.ms(ta.p50), sub: 'on-premises ' + to.unit + ' \u00b7 Azure ' + ta.unit, chip: { text: 'Different measures', cls: 'r-info' } });
    }
    const unmarked = subs.filter(function (k) { return sides.some(function (s, i) { return fig[i][k] && fig[i][k].P.how === 'unmarked'; }); });
    if (unmarked.length) A.points.push(['warn', 'Not marked with Start and Finish on every side: ' + unmarked.map(function (k) { return R.TC_CAP[k].title; }).join(', ') + '. Their figures cover the whole capture, so their times are not compared.']);
    const itemDiff = subs.filter(function (k) { return ['UPLOAD', 'MODIFY', 'RENAME', 'DEL'].indexOf(k) >= 0 && sides.filter(function (s, i) { return fig[i][k] && fig[i][k].F && fin(fig[i][k].F.items); }).map(function (s, i) { return fig[sides.indexOf(s)][k].F.items; }).some(function (v, i, arr) { return v !== arr[0]; }); });
    if (itemDiff.length) A.points.push(['warn', 'The sides did not complete the same number of files in ' + itemDiff.map(function (k) { return R.TC_CAP[k].title; }).join(', ') + ': for a like-for-like comparison, run the same steps with the same documents on each side.']);
    if (azurePending.length) A.points.push(['warn', 'Azure\'s request logs have not been analysed yet for ' + azurePending.map(function (s) { return s.run.name || s.run.runId; }).join(', ') + ': open that capture (the tool analyses it about 3, 7, 13 and 21 minutes after the end of its window) and compare again.']);
    else if (azureEarly.length) A.points.push(['info', 'The Azure analysis is provisional (logs can arrive up to 20 minutes after the window): open the comparison again later for the final figures.']);
    const verdictText = 'Each figure covers the sub-test\'s own Start-Finish period on each side, so the same steps of ' + app + ' are compared. Times and rates compare directly; the storage\'s response time is shown in its own terms (on-premises per disk or share I/O, Azure per request).';
    const sum = h('section', { class: 'rpt-summary' });
    sum.appendChild(h('div', { class: 'rpt-verdict info' },
      h('div', { class: 'rpt-verdict-ico' }, '\u21c4'),
      h('div', { class: 'rpt-verdict-body' },
        h('div', { class: 'rpt-verdict-label' }, 'Executive summary \u00b7 ' + sides.length + ' sides compared'),
        h('h2', null, headline || (azurePending.length ? 'Waiting for the Azure analysis' : 'The sub-tests side by side')),
        h('p', null, verdictText))));
    if (A.cards.length) {
      const grid = h('div', { class: 'rpt-score' });
      A.cards.slice(0, 4).forEach(function (c) {
        grid.appendChild(h('div', { class: 'rpt-score-card' },
          h('div', { class: 'rpt-score-h' }, h('span', { class: 'rpt-score-l' }, c.icon ? R.ico(c.icon, 16) : null, c.label), h('span', { class: 'rpt-rate ' + c.chip.cls }, c.chip.text)),
          h('div', { class: 'rpt-score-v' }, c.value), h('div', { class: 'rpt-score-s' }, c.sub)));
      });
      sum.appendChild(balance(grid, 4));
    }
    if (A.points.length) sum.appendChild(h('div', { class: 'rpt-meaning' }, h('h3', null, 'What this means'), h('ul', { class: 'rpt-findings' }, A.points.map(function (x) { return h('li', { class: x[0] }, x[1]); }))));
    doc.appendChild(sum);

    // ---- 1. the sides and the like-for-like checks
    const s1 = section('', 'The sides compared', 'What each side recorded, and whether they are like for like.', 'transfer');
    const col = function (s, i) { return { label: [R.ico(s.icon, 16), ' ' + (i === 0 ? 'Baseline \u00b7 ' : '') + s.label], value: function (r) { return r[1][i]; }, cls: 'wrap' }; };
    const callers = function (s) { const D = R.captureData(s.b); return D ? Array.from(new Set((D.callers || []).map(function (c) { return c.Ip; }).filter(Boolean))).slice(0, 3).join(', ') : ''; };
    const aspects = [
      ['Storage', sides.map(function (s) { return s.storage; })],
      ['Measured by', sides.map(function (s) { return s.kind === 'onprem' ? 'Windows performance counters every second and the folder\'s file events, on the computer that captured' : 'Azure Storage\'s request logs (StorageBlobLogs) and Azure Monitor'; })],
      ['Computer that captured', sides.map(function (s) { return ((s.run.environment && s.run.environment.computerName) || '-') + (s.kind === 'onprem' ? ' (the counters are this computer\'s)' : ''); })],
      ['Application', sides.map(function (s) { const ip = s.kind === 'azure' ? callers(s) : ''; return (s.run.application || '-') + (ip ? ' \u00b7 requests from ' + ip : ''); })],
      ['Captured', sides.map(function (s) { return PL.local(s.run.startUtc) + ' \u00b7 ' + PL.dur(s.run.durationMs); })],
      ['Sub-tests ticked', sides.map(function (s) { return R.capSubTitle(R.capSubTests(s.run)); })],
      ['Analysis', sides.map(function (s) { return s.kind === 'onprem' ? 'complete when the capture was saved' : !R.captureData(s.b) ? 'not analysed yet' : R.captureSettled(s.b) ? 'final (the logs have settled)' : 'provisional (logs may still arrive)'; })]
    ];
    s1.appendChild(table([{ label: 'Aspect', value: function (r) { return r[0]; } }].concat(sides.map(col)), aspects, { sortable: false }));
    const checks = [];
    const sameSubs = sides.every(function (s) { return R.capSubTests(s.run).join() === R.capSubTests(base.run).join(); });
    checks.push(['Same sub-tests ticked', sameSubs, sameSubs ? subs.length + ' on every side' : 'compared: the ' + subs.length + ' sub-tests the baseline shares with another side']);
    checks.push(['Every sub-test timed on every side', !unmarked.length && subs.length > 0, unmarked.length ? 'not marked: ' + unmarked.map(function (k) { return R.TC_CAP[k].title; }).join(', ') : 'Start and Finish markers (or one sub-test per capture)']);
    checks.push(['Same number of files', !itemDiff.length, itemDiff.length ? 'differs in ' + itemDiff.map(function (k) { return R.TC_CAP[k].title; }).join(', ') : 'uploads, changes, renames and deletes match']);
    const dataDiff = subs.filter(function (k) { const v = sides.map(function (s, i) { return fig[i][k] && fig[i][k].F ? fig[i][k].F.bytes : NaN; }).filter(function (x) { return x > 0; }); return (k === 'UPLOAD' || k === 'DOWNLOAD' || k === 'MODIFY') && v.length > 1 && Math.max.apply(null, v) > 1.25 * Math.min.apply(null, v); });
    checks.push(['Similar data moved', !dataDiff.length, dataDiff.length ? 'more than 25% apart in ' + dataDiff.map(function (k) { return R.TC_CAP[k].title; }).join(', ') + ' (on-premises counters include every program\'s I/O on the volume or share)' : 'uploads, downloads and saves within 25%']);
    if (sides.some(function (s) { return s.kind === 'azure'; })) checks.push(['Azure analysis final', !azurePending.length && !azureEarly.length, azurePending.length ? 'not analysed yet' : azureEarly.length ? 'provisional: logs may still arrive' : 'the logs had settled']);
    s1.appendChild(card('Like-for-like checks', table([
      { label: 'Check', value: function (r) { return r[0]; } },
      { label: 'Result', render: function (r) { return X.badge(r[1] ? 'yes' : 'check', r[1] ? 'ok' : 'warn'); }, value: function (r) { return r[1]; } },
      { label: 'Detail', value: function (r) { return r[2]; }, cls: 'wrap' }
    ], checks, { sortable: false, compact: true })));
    doc.appendChild(s1);

    // ---- 2. every sub-test side by side
    const s2 = section('', 'Sub-tests side by side', 'One table per sub-test. Differences are against the baseline: green means less time or a higher rate, amber more time or a lower rate.', 'goal');
    const cell = function (i, k, get, fmt, diff) {
      const x = fig[i][k];
      if (!x) return h('span', { class: 'muted' }, 'not ticked');
      const v = get(x);
      if (v === null || v === undefined || (typeof v === 'number' && !fin(v))) return '-';
      const out = h('span', null, fmt(v, x));
      if (diff && i > 0 && fig[0][k]) {
        const b = get(fig[0][k]);
        if (typeof b === 'number' && fin(b) && b > 0 && typeof v === 'number') out.appendChild(diff(v / b, sides[i].b === base.b));
      }
      return out;
    };
    const tdiff = function (r, same) { if (same) return h('span', { class: 'rpt-delta' }, ' (same period)'); return h('span', { class: 'rpt-delta ' + (Math.abs(r - 1) < 0.05 ? '' : r < 1 ? 'ok-t' : 'bad-t') }, ' ' + longer(r)); };
    const rdiff = function (r, same) {
      if (same) return h('span');
      const t = Math.abs(r - 1) < 0.05 ? 'about the same' : r > 1 ? (r < 1.5 ? PL.num(100 * r - 100, 0) + '% higher' : PL.num(r, r >= 10 ? 0 : 1) + 'x as high') : r >= 0.5 ? PL.num(100 - 100 * r, 0) + '% lower' : PL.pct(100 * r, r >= 0.1 ? 0 : 1) + ' of the baseline\'s';
      return h('span', { class: 'rpt-delta ' + (Math.abs(r - 1) < 0.05 ? '' : r > 1 ? 'ok-t' : 'bad-t') }, ' ' + t);
    };
    const ndiff = function (r) { return Math.abs(r - 1) < 0.001 ? h('span', { class: 'rpt-delta' }, ' same') : h('span', { class: 'rpt-delta bad-t' }, ' differs'); };
    subs.forEach(function (k) {
      const t = R.TC_CAP[k];
      const rows = [
        { m: 'Time', get: function (x) { return x.P.how === 'unmarked' ? null : x.P.ms; }, fmt: function (v, x) { return PL.dur(v) + (x.P.how === 'window' ? ' (whole capture)' : x.P.ivs.length > 1 ? ' (' + x.P.ivs.length + ' periods)' : ''); }, diff: tdiff },
        { m: 'Items', get: function (x) { return x.F ? x.F.items : null; }, fmt: function (v, x) { return PL.int(v) + ' ' + x.F.itemWord; }, diff: ndiff },
        { m: 'Data', get: function (x) { return x.F && x.F.bytes > 0 ? x.F.bytes : null; }, fmt: function (v, x) { return PL.bytes(v) + (x.F.dir === 'write' ? ' written' : x.F.dir === 'read' ? ' read' : ' moved'); } },
        { m: 'Rate over the time', get: function (x) { return x.rate; }, fmt: function (v) { return PL.mibps(v); }, diff: rdiff },
        { m: 'Response time at the storage', get: function (x) { return x.F && x.F.time ? x.F.time : null; }, fmt: function (v) { return respText(v); } },
        { m: 'Peak per second', get: function (x) { return x.F && x.F.peakPerSec > 0 ? x.F.peakPerSec : null; }, fmt: function (v, x) { return PL.num(v, 0) + (sideOf(x) === 'onprem' ? ' I/Os' : ' requests'); } },
        { m: 'Peak at once', get: function (x) { return x.F && x.F.peakInFlight > 0 ? x.F.peakInFlight : null; }, fmt: function (v, x) { return sideOf(x) === 'onprem' ? qn(v) + ' I/Os waiting (queue)' : PL.int(v) + ' requests in flight'; } },
        { m: 'Failed', get: function (x) { return x.F && fin(x.F.failed) ? x.F.failed : null; }, fmt: function (v) { return PL.int(v); } }
      ].filter(function (r) { return sides.some(function (s, i) { const x = fig[i][k]; if (!x) return false; const v = r.get(x); return v !== null && v !== undefined && !(typeof v === 'number' && !fin(v)); }); });
      const cols = [{ label: 'Measure', value: function (r) { return r.m; } }].concat(sides.map(function (s, i) {
        return { label: [R.ico(s.icon, 16), ' ' + s.label], render: function (r) { return cell(i, k, r.get, r.fmt, r.diff); }, value: function (r) { const x = fig[i][k]; return x ? r.get(x) : null; }, cls: 'wrap' };
      }));
      const box = card(null, table(cols, rows, { sortable: false, compact: true }));
      box.insertBefore(h('h3', { class: 'h-ico' }, R.ico(t.icon, 18), t.title), box.firstChild);
      s2.appendChild(box);
    });
    function sideOf(x) { for (let i = 0; i < sides.length; i++) for (const k in fig[i]) if (fig[i][k] === x) return sides[i].kind; return ''; }
    doc.appendChild(s2);

    // ---- 3. charts
    const timeRows = [], rateRows = [];
    subs.forEach(function (k) {
      sides.forEach(function (s, i) {
        const x = fig[i][k];
        if (!x || x.P.how === 'unmarked' || !fin(x.P.ms)) return;
        timeRows.push({ label: R.TC_CAP[k].title + ' \u00b7 ' + s.label, value: x.P.ms / 1000, color: s.color });
        if (fin(x.rate) && (k === 'UPLOAD' || k === 'DOWNLOAD' || k === 'MODIFY')) rateRows.push({ label: R.TC_CAP[k].title + ' \u00b7 ' + s.label, value: x.rate, color: s.color });
      });
    });
    if (timeRows.length) {
      const s3 = section('', 'Charts', 'The time each sub-test took on each side, and the data it moved per second of that time.', 'metrics');
      s3.appendChild(card('Time each sub-test took (Start to Finish)', chart(PLC.hbars, { rows: timeRows, format: function (v) { return PL.dur(v * 1000); }, axisFormat: function (v, dec) { return PL.num(v, dec) + ' s'; }, labelWidth: 280 })));
      if (rateRows.length) s3.appendChild(card('Rate over the time marked (uploads, downloads and saves)', chart(PLC.hbars, { rows: rateRows, format: PL.mibps, axisFormat: function (v, dec) { return PL.num(v, dec) + ' MiB/s'; }, labelWidth: 280 })));
      s3.appendChild(h('div', { class: 'rpt-small' }, sides.map(function (s) { return s.label + ': ' + s.run.name + ' (' + s.run.runId + ')'; }).join(' \u00b7 ')));
      doc.appendChild(s3);
    }

    // ---- 4. how to read it
    const s4 = section('', 'How to read this comparison', 'What each figure is, on each storage.', 'info');
    s4.appendChild(h('ul', { class: 'rpt-list' },
      h('li', null, h('b', null, 'Time: '), 'from Start to Finish of the sub-test, as the testers (or the simulator) marked it: how long ' + app + ' needed for the same batch. It is the clearest like-for-like figure when the same steps are followed on each side. A capture of one sub-test without markers uses its whole window.'),
      h('li', null, h('b', null, 'Rate over the time: '), 'the data the sub-test moved divided by its time. It includes the application\'s own pauses, which are the same on both sides when the same steps are followed.'),
      h('li', null, h('b', null, 'Items: '), 'on-premises, the files the folder\'s change notifications reported (Windows does not report a file being read, so documents read are counted on Azure only); on Azure, the documents in Azure Storage\'s request logs.'),
      h('li', null, h('b', null, 'Response time at the storage: '), 'on-premises, Windows times each read or write I/O on the disk or share; on Azure, Azure Storage times each REST request at its front end, the network between the application server and Azure included. They measure different things, so the report shows each in its own terms.'),
      h('li', null, h('b', null, 'Scope: '), 'every figure covers the sub-test\'s own periods (a request or a file event belongs to a period from half a second before its Start to a second and a half after its Finish). On-premises counters count every program\'s I/O on the volume or share in those seconds.')));
    doc.appendChild(s4);

    // ---- 5. conclusion
    const s5 = section('', 'Conclusion and recommendations', 'What the comparison means for the move.', 'report');
    const concl = headline ? headline + ' (' + subs.filter(function (k) { return others.some(function (s, j) { return timed(j + 1, k); }); }).length + ' sub-tests timed on both sides).' : 'The sub-tests could not be timed on both sides yet.';
    s5.appendChild(card('Overall', h('div', { class: 'rpt-concl' }, h('div', null, h('span', { class: 'rpt-rate r-info' }, 'Comparison'), h('b', null, ' ' + concl)), h('p', null, A.points.filter(function (p) { return p[0] !== 'warn'; }).slice(0, 3).map(function (p) { return p[1]; }).join(' ')))));
    const recs = [];
    if (unmarked.length) recs.push(['warn', 'Mark every sub-test with Start and Finish on the live view (the activity simulator does it for you), or capture one sub-test at a time, so its time compares.']);
    if (itemDiff.length || dataDiff.length) recs.push(['warn', 'Repeat the captures with the same steps and the same documents on each side, so the counts and the data match.']);
    if (mixed && overall > 1.05) {
      recs.push(['info', 'Hybrid (the application stays on-premises and uses Azure Storage): the network between the application servers and Azure carries every request, so it sets the pace. Run the tool-driven tests (step 4) from the application server to see where the time goes, and use a private, dedicated connection: ExpressRoute gives predictable latency and bandwidth with an availability SLA, where a site-to-site VPN runs over the internet.']);
      recs.push(['info', 'Full move (the application servers move to Azure too): keep them in the same region as the storage account, with a private endpoint, so the storage path stays inside Azure. Users then reach the application over the network: measure from their sites, and prefer ExpressRoute to a site-to-site VPN for a dedicated path with an SLA.']);
    } else if (mixed) recs.push(['ok', 'Azure kept up with the on-premises storage for these sub-tests. Keep the application servers close to the storage account (same region, private endpoint), and plan the users\' connection to Azure: ExpressRoute gives a dedicated path with an SLA, more predictable than a site-to-site VPN.']);
    recs.push(['info', 'Repeat both captures at a busy time of day as well: shared storage and networks are slower under load.']);
    if (azurePending.length || azureEarly.length) recs.push(['info', 'Open the comparison again once the Azure analysis is final (20 minutes after the capture\'s window).']);
    s5.appendChild(card('Recommendations', h('ol', { class: 'rpt-recs' }, recs.map(function (r) { return h('li', { class: r[0] }, r[1]); }))));
    doc.appendChild(s5);
    doc.appendChild(X.footer(ctx.data));
    R.drawCharts();
    return doc;
  };

  global.PLOP = OP;
  R.op = OP;
})(window);
