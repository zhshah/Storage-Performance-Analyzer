/* Azure Storage Performance Analyzer - shared helpers (used by the app and by standalone reports). */
(function (global) {
  'use strict';
  var PL = global.PL || {};

  PL.MiB = 1048576;

  // ---------- DOM ----------
  PL.h = function (tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k === 'style' && typeof v === 'object') Object.keys(v).forEach(function (s) { el.style[s] = v[s]; });
        else if (k.indexOf('on') === 0 && typeof v === 'function') el.addEventListener(k.substring(2), v);
        else if (k === 'dataset') Object.keys(v).forEach(function (d) { el.dataset[d] = v[d]; });
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, v);
      });
    }
    for (var i = 2; i < arguments.length; i++) PL.append(el, arguments[i]);
    return el;
  };

  PL.append = function (el, child) {
    if (child === null || child === undefined || child === false) return el;
    if (Array.isArray(child)) { child.forEach(function (c) { PL.append(el, c); }); return el; }
    if (typeof child === 'string' || typeof child === 'number') el.appendChild(document.createTextNode(String(child)));
    else el.appendChild(child);
    return el;
  };

  PL.clear = function (el) { while (el.firstChild) el.removeChild(el.firstChild); return el; };

  PL.esc = function (s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  // ---------- formatting ----------
  function fixed(v, d) {
    if (v === null || v === undefined || isNaN(v)) return '-';
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  PL.num = function (v, d) { return fixed(v, d === undefined ? 0 : d); };
  PL.int = function (v) { return fixed(v, 0); };

  // The decimals suit the value as it will be shown after rounding (99.96 is "100", not "100.0").
  function autoDec(v) { return v >= 99.95 ? 0 : (v >= 9.995 ? 1 : 2); }
  PL.bytes = function (n, d) {
    if (n === null || n === undefined || isNaN(n)) return '-';
    var u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    var i = 0, v = Math.abs(n);
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    var dec = d !== undefined ? d : (i === 0 ? 0 : autoDec(v));
    // 1,048,570 bytes is "1.00 MiB", not "1,024 KiB".
    if (i < u.length - 1 && Number(v.toFixed(dec)) >= 1024) { v /= 1024; i++; dec = d !== undefined ? d : autoDec(v); }
    return (n < 0 ? '-' : '') + fixed(v, dec) + ' ' + u[i];
  };

  PL.mibps = function (v) {
    if (v === null || v === undefined || isNaN(v)) return '-';
    return fixed(v, autoDec(v)) + ' MiB/s';
  };
  PL.mbps = function (v) {
    if (v === null || v === undefined || isNaN(v)) return '-';
    return fixed(v, v >= 99.95 ? 0 : 1) + ' Mbit/s';
  };
  PL.toMbps = function (mibps) { return mibps * PL.MiB * 8 / 1e6; };

  // Each range starts where the one below would round up to the next unit, so no value reads "1,000 ms" or "1 min 60 s".
  PL.ms = function (v) {
    if (v === null || v === undefined || isNaN(v) || v < 0) return '-';
    if (v < 0.995) return fixed(v, 2) + ' ms';
    if (v < 9.95) return fixed(v, 1) + ' ms';
    if (v < 999.5) return fixed(v, 0) + ' ms';
    if (v < 9995) return fixed(v / 1000, 2) + ' s';
    if (v < 59950) return fixed(v / 1000, 1) + ' s';
    var t = Math.round(v / 1000), m = Math.floor(t / 60);
    return m + ' min ' + (t - m * 60) + ' s';
  };

  PL.pct = function (v, d) { return (v === null || v === undefined || isNaN(v)) ? '-' : fixed(v, d === undefined ? 1 : d) + '%'; };

  PL.parseDate = function (iso) {
    if (!iso) return null;
    var d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  };

  PL.utc = function (iso, withMs) {
    var d = PL.parseDate(iso);
    if (!d) return '-';
    var s = d.toISOString().replace('T', ' ');
    return (withMs ? s.substring(0, 23) : s.substring(0, 19)) + ' UTC';
  };

  PL.browserTimeZone = function () {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; }
  };
  PL.timeZone = PL.browserTimeZone();
  PL.local = function (iso, withSeconds) {
    var d = PL.parseDate(iso);
    if (!d) return '-';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: PL.timeZone, year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
        second: withSeconds === false ? undefined : '2-digit', hour12: false
      }).format(d) + ' (' + PL.tzShort(d) + ')';
    } catch (e) { return d.toLocaleString(); }
  };
  // "Europe/Berlin, GMT+1" - the zone and its UTC offset at that moment.
  PL.tzShort = function (at) {
    if (PL.timeZone === 'UTC') return 'UTC';
    try {
      var parts = new Intl.DateTimeFormat('en-GB', { timeZone: PL.timeZone, timeZoneName: 'shortOffset' }).formatToParts(at || new Date());
      var off = parts.filter(function (p) { return p.type === 'timeZoneName'; })[0];
      return PL.timeZone + (off ? ', ' + off.value : '');
    } catch (e) { return PL.timeZone; }
  };
  PL.hhmm = function (ms) {
    var d = new Date(ms);
    return ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2);
  };
  PL.hhmmss = function (ms) {
    var d = new Date(ms);
    return PL.hhmm(ms) + ':' + ('0' + d.getUTCSeconds()).slice(-2);
  };
  PL.dur = function (ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return '-';
    if (ms < 999.5) return fixed(ms, 0) + ' ms';
    var s = ms / 1000;
    if (s < 59.95) return fixed(s, 1) + ' s';
    // Whole seconds first, then minutes: 119.6 s is "2 min 0 s", not "1 min 60 s".
    var t = Math.round(s), m = Math.floor(t / 60), r = t - m * 60;
    if (m < 60) return m + ' min ' + r + ' s';
    var hh = Math.floor(m / 60);
    return hh + ' h ' + (m - hh * 60) + ' min';
  };

  // ---------- statistics (same method as the engine: PERCENTILE.INC) ----------
  PL.sorted = function (values) { return values.slice().sort(function (a, b) { return a - b; }); };
  PL.pctl = function (sorted, p) {
    if (!sorted.length) return NaN;
    if (sorted.length === 1) return sorted[0];
    var rank = p * (sorted.length - 1), lo = Math.floor(rank), hi = Math.ceil(rank);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  };
  PL.dist = function (values) {
    var v = values.filter(function (x) { return x !== null && x !== undefined && !isNaN(x); });
    if (!v.length) return null;
    var s = PL.sorted(v), sum = 0;
    s.forEach(function (x) { sum += x; });
    var mean = sum / s.length, ss = 0;
    s.forEach(function (x) { ss += (x - mean) * (x - mean); });
    return {
      n: s.length, min: s[0], max: s[s.length - 1], mean: mean, sum: sum,
      stdev: s.length > 1 ? Math.sqrt(ss / (s.length - 1)) : 0,
      p50: PL.pctl(s, 0.5), p90: PL.pctl(s, 0.9), p95: PL.pctl(s, 0.95), p99: PL.pctl(s, 0.99)
    };
  };
  PL.sum = function (arr, f) { var t = 0; arr.forEach(function (x) { var v = f ? f(x) : x; if (!isNaN(v)) t += v; }); return t; };
  PL.groupBy = function (arr, f) {
    var m = {};
    arr.forEach(function (x) { var k = f(x); (m[k] = m[k] || []).push(x); });
    return m;
  };

  // ---------- files ----------
  PL.download = function (name, text, mime) {
    var blob = text instanceof Blob ? text : new Blob([text], { type: mime || 'application/octet-stream' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  };

  // One CSV cell. Blob names, user agents, identities and notes come from outside the tool: a spreadsheet would run a text
  // cell that starts like a formula (CSV injection), so such a cell gets a leading apostrophe. Plain numbers, such as
  // -12.5 or 1e-3, are kept as they are; numbers that are not finite are left empty.
  var PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
  PL.csvCell = function (v) {
    if (v === null || v === undefined || (typeof v === 'number' && !isFinite(v))) return '';
    var s = String(v);
    if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s) && !PLAIN_NUMBER.test(s)) s = '\'' + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  PL.csv = function (rows, columns) {
    var out = [columns.map(function (c) { return PL.csvCell(c.label); }).join(',')];
    rows.forEach(function (r) { out.push(columns.map(function (c) { return PL.csvCell(c.value(r)); }).join(',')); });
    return '\ufeff' + out.join('\r\n');
  };

  PL.b64ToBytes = function (b64) {
    var bin = atob(b64), len = bin.length, bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  };

  PL.sha256Hex = function (bytes) {
    if (!global.crypto || !global.crypto.subtle) return Promise.reject(new Error('Web Crypto unavailable'));
    return global.crypto.subtle.digest('SHA-256', bytes).then(function (buf) {
      return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  };

  // ---------- size buckets ----------
  PL.buckets = [
    { id: 'xs', label: '<= 100 KiB', max: 100 * 1024 },
    { id: 's', label: '100 KiB - 1 MiB', max: PL.MiB },
    { id: 'm', label: '1 - 10 MiB', max: 10 * PL.MiB },
    { id: 'l', label: '10 - 100 MiB', max: 100 * PL.MiB },
    { id: 'xl', label: '> 100 MiB', max: Infinity }
  ];
  PL.bucketOf = function (size) {
    for (var i = 0; i < PL.buckets.length; i++) if (size <= PL.buckets[i].max) return PL.buckets[i];
    return PL.buckets[PL.buckets.length - 1];
  };

  // ---------- Azure Monitor metrics normalisation ----------
  // Accepts the tool's azure-metrics.json (queries[].response) or a raw metrics API / az CLI response.
  PL.metricSeries = function (doc) {
    var responses = [];
    if (!doc) return [];
    if (doc.queries) doc.queries.forEach(function (q) { if (q && q.response) responses.push({ name: q.name, r: q.response }); });
    else if (doc.value) responses.push({ name: 'response', r: doc });
    var out = [], seen = {};
    responses.forEach(function (resp) {
      (resp.r.value || []).forEach(function (metric) {
        var mname = metric.name && (metric.name.value || metric.name) || '?';
        (metric.timeseries || []).forEach(function (ts) {
          var dims = {};
          (ts.metadatavalues || []).forEach(function (mv) {
            var k = (mv.name && (mv.name.value || mv.name) || '').toLowerCase();
            dims[k] = mv.value;
          });
          var key = mname + '|' + Object.keys(dims).sort().map(function (k) { return k + '=' + dims[k]; }).join(',');
          if (seen[key]) return;
          seen[key] = true;
          var pts = (ts.data || []).map(function (d) {
            return { t: Date.parse(d.timeStamp), total: d.total, average: d.average, minimum: d.minimum, maximum: d.maximum, count: d.count };
          }).filter(function (p) { return !isNaN(p.t); });
          out.push({ metric: mname, unit: metric.unit, dims: dims, split: Object.keys(dims).join(','), points: pts, query: resp.name });
        });
      });
    });
    return out;
  };

  // Rows from Log Analytics: REST {tables:[{columns, rows}]} or az CLI [ {col: value} ].
  PL.logRows = function (doc) {
    if (!doc) return [];
    var r = doc.response !== undefined ? doc.response : doc;
    if (Array.isArray(r)) return r;
    if (r && r.tables && r.tables.length) {
      var t = r.tables[0];
      var cols = t.columns.map(function (c) { return c.name; });
      return t.rows.map(function (row) { var o = {}; cols.forEach(function (c, i) { o[c] = row[i]; }); return o; });
    }
    return [];
  };

  // Rows of one result table the engine keeps as {columns: [names], rows: [[...]]} (application activity captures).
  PL.tableRows = function (t) {
    if (!t || !t.columns || !t.rows) return [];
    var cols = t.columns;
    return t.rows.map(function (row) { var o = {}; cols.forEach(function (c, i) { o[c] = row[i]; }); return o; });
  };

  // Wall-clock time in the display time zone <-> UTC, for date-time inputs. Offset = local wall time minus UTC.
  PL.tzOffsetMs = function (ms) {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: PL.timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
      var m = {};
      parts.forEach(function (p) { m[p.type] = p.value; });
      return Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour % 24, +m.minute, +m.second) - Math.floor(ms / 1000) * 1000;
    } catch (e) { return -new Date(ms).getTimezoneOffset() * 60000; }
  };
  PL.toZonedInput = function (ms) {
    if (!isFinite(ms)) return '';
    return new Date(Math.floor(ms / 1000) * 1000 + PL.tzOffsetMs(ms)).toISOString().substring(0, 19);
  };
  PL.fromZonedInput = function (s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(s || '');
    if (!m) return NaN;
    var wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    return wall - PL.tzOffsetMs(wall - PL.tzOffsetMs(wall));
  };

  global.PL = PL;
})(window);
