/* Azure Storage Performance Analyzer - dependency-free SVG charts (used by the app and standalone reports). */
(function (global) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const C = {};
  C.palette = ['#0f6cbd', '#12805a', '#d9701f', '#5b4bb7', '#0e7490', '#c8384a', '#c98b00', '#8593aa', '#3a96dd', '#7a5a00', '#9b3d8f', '#2f6f3e'];
  let gradientSeq = 0;

  function s(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    if (attrs) for (const k of Object.keys(attrs)) if (attrs[k] !== undefined && attrs[k] !== null) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function text(parent, x, y, str, attrs) {
    const t = s('text', Object.assign({ x: x, y: y }, attrs || {}), parent);
    t.textContent = str;
    return t;
  }

  function nice(min, max, n, minStep) {
    if (!isFinite(min) || !isFinite(max)) { min = 0; max = 1; }
    if (min === max) {
      if (min === 0) max = 1;
      else if (min > 0) { min = 0; max = max * 1.2; }
      else { max = 0; min = min * 1.2; }
    }
    const range = max - min;
    const rough = range / Math.max(1, n);
    const mag = Math.pow(10, Math.floor(Math.log10(rough)));
    const r = rough / mag;
    let step = (r < 1.5 ? 1 : r < 3 ? 2 : r < 7 ? 5 : 10) * mag;
    if (minStep && step < minStep) step = minStep;
    const lo = Math.floor(min / step + 1e-9) * step;
    const hi = Math.ceil(max / step - 1e-9) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step * 0.5; v += step) ticks.push(+v.toFixed(10));
    const dec = step >= 1 ? 0 : Math.min(6, Math.ceil(-Math.log10(step) - 1e-9));
    return { min: lo, max: hi === lo ? lo + step : hi, ticks: ticks, step: step, dec: dec };
  }

  function timeTicks(min, max, absolute) {
    const span = Math.max(1, max - min);
    const steps = absolute
      ? [60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 21600e3]
      : [100, 200, 500, 1e3, 2e3, 5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3];
    let step = steps[steps.length - 1];
    for (const st of steps) { if (span / st <= 8) { step = st; break; } }
    const ticks = [];
    for (let v = Math.ceil(min / step) * step; v <= max + 1e-6; v += step) ticks.push(v);
    return ticks;
  }

  function relLabel(ms) {
    if (Math.abs(ms) < 999.5) return Math.round(ms) + ' ms';
    const sec = ms / 1000;
    if (sec < 59.95) return (Math.round(sec * 10) / 10) + ' s';
    const t = Math.round(sec), m = Math.floor(t / 60), r = t - m * 60;
    return m + ':' + ('0' + r).slice(-2);
  }

  function logTicks(min, max, kind) {
    const inRange = function (v) { return v >= min * 0.999 && v <= max * 1.001; };
    let best = null;
    if (kind === 'bytes') {
      [2, 4, 8, 16, 32, 1024].some(function (f) {
        const out = [];
        for (let v = 1; v <= max * 1.001; v *= f) if (inRange(v)) out.push(v);
        if (out.length <= 7) { best = out; return true; }
        return false;
      });
    } else {
      const e0 = Math.floor(Math.log10(min)), e1 = Math.ceil(Math.log10(max));
      [[1, 2, 5], [1, 3], [1]].some(function (ms) {
        const out = [];
        for (let e = e0; e <= e1; e++) ms.forEach(function (m) { const v = +(m * Math.pow(10, e)).toPrecision(12); if (inRange(v)) out.push(v); });
        if (out.length <= 8) { best = out; return true; }
        return false;
      });
    }
    if (!best || best.length < 2) best = [min, max];
    return best;
  }

  function frame(container, opts) {
    PL.clear(container);
    container.classList.add('plc');
    const width = Math.max(300, Math.floor(container.clientWidth || opts.width || 760));
    const height = opts.height || 240;
    const m = Object.assign({ t: 14, r: 18, b: 34, l: 60 }, opts.margin || {});
    const wrap = PL.h('div', { class: 'plc-wrap' });
    container.appendChild(wrap);
    let legend = null;
    if (opts.legend !== false && opts.legendItems && opts.legendItems.length > 1) {
      legend = PL.h('div', { class: 'plc-legend' });
      opts.legendItems.forEach(function (it) {
        const item = PL.h('span', { class: 'plc-legend-item' + (it.dash ? ' dash' : '') },
          PL.h('i', { style: { background: it.dash ? 'transparent' : it.color, borderColor: it.color } }), it.name);
        if (it.onToggle) {
          item.classList.add('toggle');
          item.addEventListener('click', function () { item.classList.toggle('off'); it.onToggle(!item.classList.contains('off')); });
        }
        legend.appendChild(item);
      });
      wrap.appendChild(legend);
    }
    const svg = s('svg', { width: width, height: height, viewBox: '0 0 ' + width + ' ' + height, class: 'plc-svg', role: 'img', 'aria-label': opts.title || 'chart' }, wrap);
    const tip = PL.h('div', { class: 'plc-tip' });
    wrap.appendChild(tip);
    return { svg: svg, width: width, height: height, m: m, iw: width - m.l - m.r, ih: height - m.t - m.b, tip: tip, wrap: wrap };
  }

  function showTip(f, html, px, py) {
    f.tip.innerHTML = html;
    f.tip.style.display = 'block';
    const tw = f.tip.offsetWidth, th = f.tip.offsetHeight;
    let x = px + 14, y = py - th - 10;
    if (x + tw > f.width) x = px - tw - 14;
    if (x < 0) x = 4;
    if (y < 0) y = py + 16;
    f.tip.style.left = x + 'px';
    f.tip.style.top = y + 'px';
  }
  function hideTip(f) { f.tip.style.display = 'none'; }

  function yAxis(f, scale, fmt, label) {
    const g = s('g', { class: 'plc-axis' }, f.svg);
    scale.ticks.forEach(function (v) {
      const y = f.m.t + f.ih - (v - scale.min) / (scale.max - scale.min) * f.ih;
      s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: y, y2: y, class: 'plc-grid' }, g);
      text(g, f.m.l - 8, y + 4, fmt ? fmt(v, scale.dec) : String(v), { 'text-anchor': 'end' });
    });
    if (label) text(g, 12, f.m.t + f.ih / 2, label, { transform: 'rotate(-90 12 ' + (f.m.t + f.ih / 2) + ')', 'text-anchor': 'middle', class: 'plc-axis-label' });
  }

  function emptyState(container, msg) {
    PL.clear(container);
    container.appendChild(PL.h('div', { class: 'plc-empty' }, msg || 'No data'));
  }

  // ---------------------------------------------------------------- line / area
  C.line = function (container, opts) {
    const series = (opts.series || []).filter(function (x) { return x.points && x.points.length; });
    if (!series.length) return emptyState(container, opts.empty);
    series.forEach(function (sr, i) { sr.color = sr.color || C.palette[i % C.palette.length]; });
    const xo = opts.x || {}, yo = opts.y || {};
    let xmin = xo.min, xmax = xo.max, ymax = -Infinity, ymin = yo.min !== undefined ? yo.min : 0;
    series.forEach(function (sr) {
      sr.points.forEach(function (p) {
        if (xo.min === undefined) xmin = xmin === undefined ? p[0] : Math.min(xmin, p[0]);
        if (xo.max === undefined) xmax = xmax === undefined ? p[0] : Math.max(xmax, p[0]);
        if (p[1] !== null && !isNaN(p[1])) { ymax = Math.max(ymax, p[1]); if (yo.min === undefined) ymin = Math.min(ymin, p[1]); }
      });
    });
    if (!isFinite(ymax)) ymax = 1;
    if (yo.max !== undefined) ymax = Math.max(ymax, yo.max);
    if (xmin === xmax) { xmin -= 1; xmax += 1; }
    const visible = series.map(function () { return true; });
    let f;
    const draw = function () {
      const legendItems = series.map(function (sr, i) {
        return { name: sr.name, color: sr.color, dash: !!sr.dash, onToggle: function (on) { visible[i] = on; render(); } };
      });
      f = frame(container, Object.assign({}, opts, { legendItems: legendItems }));
      render();
    };
    const render = function () {
      while (f.svg.firstChild) f.svg.removeChild(f.svg.firstChild);
      let vmax = -Infinity;
      series.forEach(function (sr, i) { if (visible[i]) sr.points.forEach(function (p) { if (p[1] !== null && !isNaN(p[1])) vmax = Math.max(vmax, p[1]); }); });
      if (!isFinite(vmax)) vmax = ymax;
      const ys = nice(ymin, vmax * 1.05, yo.ticks || 5, yo.integer ? 1 : 0);
      const X = function (x) { return f.m.l + (x - xmin) / (xmax - xmin) * f.iw; };
      const Y = function (y) { return f.m.t + f.ih - (y - ys.min) / (ys.max - ys.min) * f.ih; };
      (opts.bands || []).forEach(function (b, bi) {
        const x0 = Math.max(f.m.l, X(b.x0)), x1 = Math.min(f.m.l + f.iw, X(b.x1));
        if (x1 <= x0) return;
        s('rect', { x: x0, y: f.m.t, width: x1 - x0, height: f.ih, class: 'plc-band' + (bi % 2 ? ' alt' : '') }, f.svg);
        if (b.label) text(f.svg, x0 + 4, f.m.t + 11, b.label, { class: 'plc-band-label' });
      });
      yAxis(f, ys, yo.format, yo.label);
      const gx = s('g', { class: 'plc-axis' }, f.svg);
      const ticks = xo.type === 'num' ? nice(xmin, xmax, 7).ticks.filter(function (v) { return v >= xmin && v <= xmax; }) : timeTicks(xmin, xmax, xo.type === 'time');
      ticks.forEach(function (v) {
        const x = X(v);
        s('line', { x1: x, x2: x, y1: f.m.t + f.ih, y2: f.m.t + f.ih + 4, class: 'plc-tick' }, gx);
        text(gx, x, f.m.t + f.ih + 17, xo.format ? xo.format(v) : (xo.type === 'time' ? PL.hhmm(v) : relLabel(v)), { 'text-anchor': 'middle' });
      });
      s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: f.m.t + f.ih, y2: f.m.t + f.ih, class: 'plc-baseline' }, gx);
      if (xo.label) text(gx, f.m.l + f.iw / 2, f.height - 3, xo.label, { 'text-anchor': 'middle', class: 'plc-axis-label' });
      const defs = s('defs', null, f.svg);
      // Points outside a fixed x range (for example minute buckets around a short window) must not spill over the axes.
      const cid = 'plcc' + (++gradientSeq);
      s('rect', { x: f.m.l, y: f.m.t - 3, width: f.iw, height: f.ih + 6 }, s('clipPath', { id: cid }, defs));
      const clip = 'url(#' + cid + ')';
      series.forEach(function (sr, i) {
        if (!visible[i]) return;
        let d = '', started = false;
        sr.points.forEach(function (p) {
          if (p[1] === null || isNaN(p[1])) { started = false; return; }
          d += (started ? 'L' : 'M') + X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1);
          started = true;
        });
        if (sr.area) {
          const gid = 'plcg' + (++gradientSeq);
          const lg = s('linearGradient', { id: gid, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
          s('stop', { offset: '0%', 'stop-color': sr.color, 'stop-opacity': 0.28 }, lg);
          s('stop', { offset: '100%', 'stop-color': sr.color, 'stop-opacity': 0.02 }, lg);
          const pts = sr.points.filter(function (p) { return p[1] !== null && !isNaN(p[1]); });
          if (pts.length > 1) {
            const ad = 'M' + X(pts[0][0]).toFixed(1) + ',' + Y(ys.min).toFixed(1) + pts.map(function (p) { return 'L' + X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1); }).join('') + 'L' + X(pts[pts.length - 1][0]).toFixed(1) + ',' + Y(ys.min).toFixed(1) + 'Z';
            s('path', { d: ad, fill: 'url(#' + gid + ')', stroke: 'none', 'clip-path': clip }, f.svg);
          }
        }
        s('path', { d: d, fill: 'none', stroke: sr.color, 'stroke-width': sr.width || 2, 'stroke-dasharray': sr.dash ? '5 4' : null, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'clip-path': clip }, f.svg);
        if (sr.dots || sr.points.length <= 2) sr.points.forEach(function (p) { if (p[1] !== null && !isNaN(p[1])) s('circle', { cx: X(p[0]), cy: Y(p[1]), r: 2.6, fill: sr.color, 'clip-path': clip }, f.svg); });
      });
      (opts.markers || []).forEach(function (mk) {
        const x = X(mk.x);
        if (x < f.m.l || x > f.m.l + f.iw) return;
        s('line', { x1: x, x2: x, y1: f.m.t, y2: f.m.t + f.ih, class: 'plc-marker', stroke: mk.color || '#5c6b85' }, f.svg);
        if (mk.label) text(f.svg, x + 3, f.m.t + f.ih - 4, mk.label, { class: 'plc-marker-label', fill: mk.color || '#5c6b85' });
      });
      const cross = s('line', { x1: 0, x2: 0, y1: f.m.t, y2: f.m.t + f.ih, class: 'plc-cross', visibility: 'hidden' }, f.svg);
      const dots = series.map(function (sr) { return s('circle', { r: 4, fill: '#fff', stroke: sr.color, 'stroke-width': 2, visibility: 'hidden' }, f.svg); });
      const overlay = s('rect', { x: f.m.l, y: f.m.t, width: f.iw, height: f.ih, fill: 'transparent' }, f.svg);
      overlay.addEventListener('mousemove', function (ev) {
        const rect = f.svg.getBoundingClientRect();
        const px = (ev.clientX - rect.left) * (f.width / rect.width);
        const xv = xmin + (px - f.m.l) / f.iw * (xmax - xmin);
        let html = '<div class="plc-tip-h">' + PL.esc(opts.tipX ? opts.tipX(xv) : (xo.type === 'time' ? PL.hhmmss(xv) + ' UTC' : relLabel(xv))) + '</div>';
        cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
        series.forEach(function (sr, i) {
          if (!visible[i]) { dots[i].setAttribute('visibility', 'hidden'); return; }
          const p = nearest(sr.points, xv);
          if (!p || p[1] === null || isNaN(p[1])) { dots[i].setAttribute('visibility', 'hidden'); return; }
          dots[i].setAttribute('cx', X(p[0])); dots[i].setAttribute('cy', Y(p[1])); dots[i].setAttribute('visibility', 'visible');
          html += '<div class="plc-tip-r"><i style="background:' + sr.color + '"></i>' + PL.esc(sr.name) + '<b>' + PL.esc(yo.format ? yo.format(p[1]) : PL.num(p[1], 2)) + '</b></div>';
        });
        showTip(f, html, px, (ev.clientY - rect.top) * (f.height / rect.height));
      });
      overlay.addEventListener('mouseleave', function () { hideTip(f); cross.setAttribute('visibility', 'hidden'); dots.forEach(function (d) { d.setAttribute('visibility', 'hidden'); }); });
    };
    draw();
  };

  function nearest(points, x) {
    let lo = 0, hi = points.length - 1;
    if (hi < 0) return null;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (points[mid][0] < x) lo = mid; else hi = mid; }
    return Math.abs(points[lo][0] - x) <= Math.abs(points[hi][0] - x) ? points[lo] : points[hi];
  }

  // ---------------------------------------------------------------- bars (grouped / stacked)
  C.bars = function (container, opts) {
    const cats = opts.categories || [];
    const series = (opts.series || []).filter(function (x) { return x.values && x.values.some(function (v) { return v; }); });
    if (!cats.length || !series.length) return emptyState(container, opts.empty);
    series.forEach(function (sr, i) { sr.color = sr.color || C.palette[i % C.palette.length]; });
    const yo = opts.y || {};
    const legendItems = series.map(function (sr) { return { name: sr.name, color: sr.color }; });
    const rot = cats.length > 10;
    const f = frame(container, Object.assign({}, opts, { legendItems: legendItems, margin: Object.assign({ b: rot ? 58 : 36 }, opts.margin || {}) }));
    let max = 0;
    cats.forEach(function (c, ci) {
      if (opts.stacked) { let t = 0; series.forEach(function (sr) { t += sr.values[ci] || 0; }); max = Math.max(max, t); }
      else series.forEach(function (sr) { max = Math.max(max, sr.values[ci] || 0); });
    });
    const ys = nice(0, max * 1.08, 5, yo.integer ? 1 : 0);
    yAxis(f, ys, yo.format, yo.label);
    const Y = function (v) { return f.m.t + f.ih - (v - ys.min) / (ys.max - ys.min) * f.ih; };
    const band = f.iw / cats.length;
    const pad = Math.min(18, band * 0.22);
    const gx = s('g', { class: 'plc-axis' }, f.svg);
    const every = Math.ceil(cats.length / Math.max(1, Math.floor(f.iw / (rot ? 26 : 64))));
    cats.forEach(function (c, ci) {
      const x0 = f.m.l + ci * band + pad / 2;
      const bw = band - pad;
      let acc = 0;
      series.forEach(function (sr, si) {
        const v = sr.values[ci] || 0;
        if (!v) return;
        let x, w, y, h;
        if (opts.stacked) { x = x0; w = bw; y = Y(acc + v); h = Y(acc) - Y(acc + v); acc += v; }
        else { w = bw / series.length; x = x0 + si * w; y = Y(v); h = Y(0) - Y(v); }
        const r = s('rect', { x: x, y: y, width: Math.max(1, w - (opts.stacked ? 0 : 1)), height: Math.max(0.5, h), fill: sr.color, rx: opts.stacked ? 0 : 2, class: 'plc-bar' }, f.svg);
        r.addEventListener('mousemove', function (ev) {
          const rect = f.svg.getBoundingClientRect();
          const html = '<div class="plc-tip-h">' + PL.esc(c) + '</div><div class="plc-tip-r"><i style="background:' + sr.color + '"></i>' + PL.esc(sr.name) + '<b>' + PL.esc(yo.format ? yo.format(v) : PL.num(v, 2)) + '</b></div>' + (opts.tipExtra ? opts.tipExtra(ci, si) : '');
          showTip(f, html, (ev.clientX - rect.left) * (f.width / rect.width), (ev.clientY - rect.top) * (f.height / rect.height));
        });
        r.addEventListener('mouseleave', function () { hideTip(f); });
      });
      if (ci % every === 0) {
        const lx = f.m.l + ci * band + band / 2, ly = f.m.t + f.ih + 16;
        text(gx, lx, ly, c, rot ? { 'text-anchor': 'end', transform: 'rotate(-40 ' + lx + ' ' + ly + ')' } : { 'text-anchor': 'middle' });
      }
    });
    s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: f.m.t + f.ih, y2: f.m.t + f.ih, class: 'plc-baseline' }, gx);
  };

  // ---------------------------------------------------------------- horizontal bars (comparisons)
  C.hbars = function (container, opts) {
    const rows = (opts.rows || []).filter(function (r) { return r.value !== null && r.value !== undefined && !isNaN(r.value); });
    if (!rows.length) return emptyState(container, opts.empty);
    const rowH = opts.rowHeight || 30;
    const f = frame(container, Object.assign({}, opts, { height: rows.length * rowH + 30, margin: Object.assign({ l: opts.labelWidth || 200, r: 90, t: 6, b: 24 }, opts.margin || {}) }));
    const max = Math.max.apply(null, rows.map(function (r) { return r.value; }).concat([0]));
    const xs = nice(0, max * 1.05, 5);
    const X = function (v) { return f.m.l + v / xs.max * f.iw; };
    const g = s('g', { class: 'plc-axis' }, f.svg);
    xs.ticks.forEach(function (v) {
      s('line', { x1: X(v), x2: X(v), y1: f.m.t, y2: f.m.t + rows.length * rowH, class: 'plc-grid' }, g);
      text(g, X(v), f.m.t + rows.length * rowH + 14, opts.axisFormat ? opts.axisFormat(v, xs.dec) : (opts.format ? opts.format(v) : String(v)), { 'text-anchor': 'middle' });
    });
    rows.forEach(function (r, i) {
      const y = f.m.t + i * rowH + 5;
      const color = r.color || C.palette[i % C.palette.length];
      text(f.svg, f.m.l - 10, y + rowH / 2, r.label, { 'text-anchor': 'end', class: 'plc-hlabel' });
      s('rect', { x: f.m.l, y: y, width: Math.max(2, X(r.value) - f.m.l), height: rowH - 12, fill: color, rx: 3 }, f.svg);
      text(f.svg, X(r.value) + 6, y + rowH / 2 - 1, opts.format ? opts.format(r.value) : String(r.value), { class: 'plc-hvalue' });
    });
  };

  // ---------------------------------------------------------------- histogram
  C.hist = function (container, opts) {
    const values = (opts.values || []).filter(function (v) { return v !== null && !isNaN(v) && v >= 0; });
    if (values.length < 2) return emptyState(container, opts.empty || 'Not enough samples for a distribution');
    const sorted = PL.sorted(values);
    const p99 = PL.pctl(sorted, 0.995);
    let lo = sorted[0], hi = Math.max(p99, lo + 1e-6);
    const nb = opts.bins || Math.min(40, Math.max(8, Math.ceil(Math.sqrt(values.length))));
    const w = (hi - lo) / nb;
    const counts = new Array(nb).fill(0);
    let over = 0;
    values.forEach(function (v) { if (v > hi) { over++; return; } let i = Math.floor((v - lo) / w); if (i >= nb) i = nb - 1; if (i < 0) i = 0; counts[i]++; });
    const f = frame(container, Object.assign({}, opts, { legendItems: [] }));
    const ys = nice(0, Math.max.apply(null, counts) * 1.1, 4, 1);
    yAxis(f, ys, function (v) { return PL.int(v); }, opts.yLabel || 'requests');
    const X = function (v) { return f.m.l + (v - lo) / (hi - lo) * f.iw; };
    const Y = function (v) { return f.m.t + f.ih - v / ys.max * f.ih; };
    const color = opts.color || C.palette[0];
    counts.forEach(function (c, i) {
      if (!c) return;
      const x0 = X(lo + i * w), x1 = X(lo + (i + 1) * w);
      const r = s('rect', { x: x0 + 0.5, y: Y(c), width: Math.max(1, x1 - x0 - 1), height: Y(0) - Y(c), fill: color, opacity: 0.85, class: 'plc-bar' }, f.svg);
      r.addEventListener('mousemove', function (ev) {
        const rect = f.svg.getBoundingClientRect();
        const fmt = opts.format || PL.ms;
        showTip(f, '<div class="plc-tip-h">' + PL.esc(fmt(lo + i * w)) + ' - ' + PL.esc(fmt(lo + (i + 1) * w)) + '</div><div class="plc-tip-r">' + PL.int(c) + ' (' + PL.pct(100 * c / values.length) + ')</div>',
          (ev.clientX - rect.left) * (f.width / rect.width), (ev.clientY - rect.top) * (f.height / rect.height));
      });
      r.addEventListener('mouseleave', function () { hideTip(f); });
    });
    const gx = s('g', { class: 'plc-axis' }, f.svg);
    nice(lo, hi, 6).ticks.filter(function (v) { return v >= lo && v <= hi; }).forEach(function (v) {
      text(gx, X(v), f.m.t + f.ih + 17, (opts.format || PL.ms)(v), { 'text-anchor': 'middle' });
    });
    s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: f.m.t + f.ih, y2: f.m.t + f.ih, class: 'plc-baseline' }, gx);
    const placed = [];
    [['p50', 0.5, '#12805a'], ['p95', 0.95, '#d9701f'], ['p99', 0.99, '#c8384a']].forEach(function (p) {
      const v = PL.pctl(sorted, p[1]);
      if (v > hi) return;
      const x = X(v);
      s('line', { x1: x, x2: x, y1: f.m.t, y2: f.m.t + f.ih, stroke: p[2], 'stroke-width': 1.5, 'stroke-dasharray': '4 3' }, f.svg);
      const label = p[0] + ' ' + (opts.format || PL.ms)(v);
      const w = label.length * 6 + 6;
      const right = x + 3 + w <= f.m.l + f.iw + 4;
      const x0 = right ? x + 3 : x - 3 - w, x1 = x0 + w;
      let row = 0;
      while (placed.some(function (b) { return b.row === row && x0 < b.x1 && x1 > b.x0; })) row++;
      placed.push({ row: row, x0: x0, x1: x1 });
      text(f.svg, right ? x + 3 : x - 3, f.m.t + 11 + row * 13, label, { class: 'plc-marker-label', fill: p[2], 'text-anchor': right ? 'start' : 'end' });
    });
    if (over > 0) text(f.svg, f.m.l + f.iw, f.height - 3, over + ' value(s) above p99.5 not drawn', { 'text-anchor': 'end', class: 'plc-note' });
  };

  // ---------------------------------------------------------------- waterfall (one bar per transfer)
  C.gantt = function (container, opts) {
    let rows = (opts.rows || []).slice().sort(function (a, b) { return a.start - b.start; });
    if (!rows.length) return emptyState(container, opts.empty);
    const maxRows = opts.maxRows || 400;
    const truncated = rows.length > maxRows ? rows.length - maxRows : 0;
    if (truncated) rows = rows.slice(0, maxRows);
    const rowH = rows.length > 150 ? 4 : rows.length > 60 ? 7 : 12;
    const gap = rowH > 6 ? 3 : 1;
    const f = frame(container, Object.assign({}, opts, { height: rows.length * (rowH + gap) + 50, legendItems: opts.legendItems }));
    let xmin = opts.xMin !== undefined ? opts.xMin : rows[0].start;
    let xmax = xmin;
    rows.forEach(function (r) { xmax = Math.max(xmax, r.end); });
    if (xmax <= xmin) xmax = xmin + 1;
    const X = function (v) { return f.m.l + (v - xmin) / (xmax - xmin) * f.iw; };
    (opts.bands || []).forEach(function (b, bi) {
      const x0 = Math.max(f.m.l, X(b.x0)), x1 = Math.min(f.m.l + f.iw, X(b.x1));
      if (x1 > x0) s('rect', { x: x0, y: f.m.t, width: x1 - x0, height: rows.length * (rowH + gap), class: 'plc-band' + (bi % 2 ? ' alt' : '') }, f.svg);
    });
    const gx = s('g', { class: 'plc-axis' }, f.svg);
    const bottom = f.m.t + rows.length * (rowH + gap);
    timeTicks(xmin, xmax, false).forEach(function (v) {
      const x = X(v);
      s('line', { x1: x, x2: x, y1: f.m.t, y2: bottom, class: 'plc-grid' }, gx);
      text(gx, x, bottom + 16, relLabel(v), { 'text-anchor': 'middle' });
    });
    if (opts.xLabel) text(gx, f.m.l + f.iw / 2, bottom + 32, opts.xLabel, { 'text-anchor': 'middle', class: 'plc-axis-label' });
    rows.forEach(function (r, i) {
      const y = f.m.t + i * (rowH + gap);
      const x0 = X(r.start), x1 = Math.max(x0 + 1.5, X(r.end));
      if (r.mark !== undefined && r.mark > r.start) {
        s('rect', { x: x0, y: y, width: Math.max(1, X(r.mark) - x0), height: rowH, fill: r.color, opacity: 0.35, rx: rowH > 6 ? 2 : 0 }, f.svg);
        s('rect', { x: X(r.mark), y: y, width: Math.max(1, x1 - X(r.mark)), height: rowH, fill: r.color, rx: rowH > 6 ? 2 : 0 }, f.svg);
      }
      const hit = s('rect', { x: x0, y: y, width: x1 - x0, height: rowH, fill: r.mark !== undefined && r.mark > r.start ? 'transparent' : r.color, rx: rowH > 6 ? 2 : 0, class: 'plc-bar' }, f.svg);
      if (r.failed) s('rect', { x: x0, y: y, width: x1 - x0, height: rowH, fill: 'none', stroke: '#c8384a', 'stroke-width': 1.5 }, f.svg);
      hit.addEventListener('mousemove', function (ev) {
        const rect = f.svg.getBoundingClientRect();
        showTip(f, r.tip || PL.esc(r.label), (ev.clientX - rect.left) * (f.width / rect.width), (ev.clientY - rect.top) * (f.height / rect.height));
      });
      hit.addEventListener('mouseleave', function () { hideTip(f); });
      if (rowH >= 12 && opts.showLabels !== false) text(f.svg, f.m.l - 6, y + rowH - 2, r.label.length > 22 ? r.label.substring(0, 21) + '\u2026' : r.label, { 'text-anchor': 'end', class: 'plc-gantt-label' });
    });
    if (truncated) text(f.svg, f.m.l + f.iw, bottom + 32, truncated + ' more transfers not drawn', { 'text-anchor': 'end', class: 'plc-note' });
  };

  // ---------------------------------------------------------------- scatter
  C.scatter = function (container, opts) {
    const series = (opts.series || []).filter(function (x) { return x.points && x.points.length; });
    if (!series.length) return emptyState(container, opts.empty);
    series.forEach(function (sr, i) { sr.color = sr.color || C.palette[i % C.palette.length]; });
    const xo = opts.x || {}, yo = opts.y || {};
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    series.forEach(function (sr) {
      sr.points.forEach(function (p) {
        if (xo.log && p.x <= 0) return;
        if (yo.log && p.y <= 0) return;
        xmin = Math.min(xmin, p.x); xmax = Math.max(xmax, p.x); ymin = Math.min(ymin, p.y); ymax = Math.max(ymax, p.y);
      });
    });
    if (!isFinite(xmin)) return emptyState(container, opts.empty);
    const f = frame(container, Object.assign({}, opts, { legendItems: series.map(function (sr) { return { name: sr.name, color: sr.color }; }) }));
    let X, Y, xt, yt;
    if (xo.log) {
      const a = Math.log10(xmin) - 0.15, b = Math.log10(Math.max(xmax, xmin * 1.01)) + 0.15;
      X = function (v) { return f.m.l + (Math.log10(v) - a) / (b - a) * f.iw; };
      xt = logTicks(Math.pow(10, a), Math.pow(10, b), xo.kind);
    } else {
      const ns = nice(Math.min(0, xmin), xmax, 6);
      X = function (v) { return f.m.l + (v - ns.min) / (ns.max - ns.min) * f.iw; };
      xt = ns.ticks;
    }
    if (yo.log) {
      const a2 = Math.log10(ymin) - 0.15, b2 = Math.log10(Math.max(ymax, ymin * 1.01)) + 0.15;
      Y = function (v) { return f.m.t + f.ih - (Math.log10(v) - a2) / (b2 - a2) * f.ih; };
      yt = logTicks(Math.pow(10, a2), Math.pow(10, b2), yo.kind);
    } else {
      const ns2 = nice(Math.min(0, ymin), yo.integer ? ymax : ymax * 1.05, 5, yo.integer ? 1 : 0);
      Y = function (v) { return f.m.t + f.ih - (v - ns2.min) / (ns2.max - ns2.min) * f.ih; };
      yt = ns2.ticks;
    }
    const g = s('g', { class: 'plc-axis' }, f.svg);
    yt.forEach(function (v) {
      const y = Y(v);
      if (y < f.m.t - 1 || y > f.m.t + f.ih + 1) return;
      s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: y, y2: y, class: 'plc-grid' }, g);
      text(g, f.m.l - 8, y + 4, yo.format ? yo.format(v) : String(v), { 'text-anchor': 'end' });
    });
    xt.forEach(function (v) {
      const x = X(v);
      if (x < f.m.l - 1 || x > f.m.l + f.iw + 1) return;
      s('line', { x1: x, x2: x, y1: f.m.t, y2: f.m.t + f.ih, class: 'plc-grid' }, g);
      text(g, x, f.m.t + f.ih + 17, xo.format ? xo.format(v) : String(v), { 'text-anchor': 'middle' });
    });
    if (xo.label) text(g, f.m.l + f.iw / 2, f.height - 3, xo.label, { 'text-anchor': 'middle', class: 'plc-axis-label' });
    if (yo.label) text(g, 12, f.m.t + f.ih / 2, yo.label, { transform: 'rotate(-90 12 ' + (f.m.t + f.ih / 2) + ')', 'text-anchor': 'middle', class: 'plc-axis-label' });
    series.forEach(function (sr) {
      const pts = sr.points.length > 4000 ? sr.points.filter(function (p, i) { return i % Math.ceil(sr.points.length / 4000) === 0; }) : sr.points;
      pts.forEach(function (p) {
        if ((xo.log && p.x <= 0) || (yo.log && p.y <= 0)) return;
        const c = s('circle', { cx: X(p.x), cy: Y(p.y), r: opts.r || 3.4, fill: sr.color, 'fill-opacity': 0.55, stroke: sr.color, 'stroke-width': 1 }, f.svg);
        if (p.tip) {
          c.addEventListener('mousemove', function (ev) {
            const rect = f.svg.getBoundingClientRect();
            showTip(f, p.tip, (ev.clientX - rect.left) * (f.width / rect.width), (ev.clientY - rect.top) * (f.height / rect.height));
          });
          c.addEventListener('mouseleave', function () { hideTip(f); });
        }
      });
    });
  };

  // ---------------------------------------------------------------- cumulative distribution (log x)
  // One step curve per series: the share of its values at or below x, on a logarithmic x axis. Dashed guides mark the
  // median and p95; the hover line reads every curve at the same x.
  C.cdf = function (container, opts) {
    const series = (opts.series || []).map(function (sr, i) {
      const v = (sr.values || []).filter(function (x) { return x > 0 && isFinite(x); }).sort(function (p, q) { return p - q; });
      return { name: sr.name, color: sr.color || C.palette[i % C.palette.length], v: v };
    }).filter(function (sr) { return sr.v.length; });
    if (!series.length) return emptyState(container, opts.empty);
    const xo = opts.x || {};
    let xmin = Infinity, xmax = -Infinity;
    series.forEach(function (sr) { xmin = Math.min(xmin, sr.v[0]); xmax = Math.max(xmax, sr.v[sr.v.length - 1]); });
    const f = frame(container, Object.assign({}, opts, { margin: Object.assign({ l: 50 }, opts.margin || {}), legendItems: series.map(function (sr) { return { name: sr.name, color: sr.color }; }) }));
    const a = Math.log10(xmin) - 0.06, b = Math.log10(Math.max(xmax, xmin * 1.01)) + 0.06;
    const X = function (v) { return f.m.l + (Math.log10(v) - a) / (b - a) * f.iw; };
    const Y = function (p) { return f.m.t + f.ih - p * f.ih; };
    const g = s('g', { class: 'plc-axis' }, f.svg);
    [0, 0.25, 0.5, 0.75, 1].forEach(function (p) {
      const y = Y(p);
      s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: y, y2: y, class: 'plc-grid' }, g);
      text(g, f.m.l - 8, y + 4, Math.round(p * 100) + '%', { 'text-anchor': 'end' });
    });
    logTicks(Math.pow(10, a), Math.pow(10, b), xo.kind).forEach(function (v) {
      const x = X(v);
      if (x < f.m.l - 1 || x > f.m.l + f.iw + 1) return;
      s('line', { x1: x, x2: x, y1: f.m.t, y2: f.m.t + f.ih, class: 'plc-grid' }, g);
      text(g, x, f.m.t + f.ih + 17, xo.format ? xo.format(v) : String(v), { 'text-anchor': 'middle' });
    });
    s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: f.m.t + f.ih, y2: f.m.t + f.ih, class: 'plc-baseline' }, g);
    if (xo.label) text(g, f.m.l + f.iw / 2, f.height - 3, xo.label, { 'text-anchor': 'middle', class: 'plc-axis-label' });
    [[0.5, 'p50'], [0.95, 'p95']].forEach(function (q) {
      const y = Y(q[0]);
      s('line', { x1: f.m.l, x2: f.m.l + f.iw, y1: y, y2: y, stroke: '#8593aa', 'stroke-width': 1, 'stroke-dasharray': '3 4' }, f.svg);
      text(f.svg, f.m.l + 4, y - 4, q[1], { class: 'plc-marker-label', fill: '#5c6b85' });
    });
    series.forEach(function (sr) {
      // At most about 1,500 steps are drawn: each step is the last value of a block of equal size.
      const n = sr.v.length, step = Math.max(1, Math.ceil(n / 1500));
      let d = 'M' + X(sr.v[0]).toFixed(1) + ',' + Y(0).toFixed(1), prev = 0;
      for (let k = Math.min(step, n) - 1; ; k = Math.min(k + step, n - 1)) {
        const x = X(sr.v[k]).toFixed(1);
        d += 'L' + x + ',' + Y(prev).toFixed(1) + 'L' + x + ',' + Y((k + 1) / n).toFixed(1);
        prev = (k + 1) / n;
        if (k >= n - 1) break;
      }
      s('path', { d: d, fill: 'none', stroke: sr.color, 'stroke-width': 2.2, 'stroke-linejoin': 'round', class: 'plc-cdf' }, f.svg);
    });
    const upto = function (arr, x) { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= x) lo = mid + 1; else hi = mid; } return lo; };
    const cross = s('line', { x1: 0, x2: 0, y1: f.m.t, y2: f.m.t + f.ih, class: 'plc-cross', visibility: 'hidden' }, f.svg);
    const overlay = s('rect', { x: f.m.l, y: f.m.t, width: f.iw, height: f.ih, fill: 'transparent' }, f.svg);
    overlay.addEventListener('mousemove', function (ev) {
      const rect = f.svg.getBoundingClientRect();
      const px = (ev.clientX - rect.left) * (f.width / rect.width);
      const xv = Math.pow(10, a + (px - f.m.l) / f.iw * (b - a));
      cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
      let html = '<div class="plc-tip-h">At most ' + PL.esc(xo.format ? xo.format(xv) : PL.num(xv, 1)) + '</div>';
      series.forEach(function (sr) { html += '<div class="plc-tip-r"><i style="background:' + sr.color + '"></i>' + PL.esc(sr.name) + '<b>' + PL.esc(PL.pct(100 * upto(sr.v, xv) / sr.v.length, 0)) + '</b></div>'; });
      showTip(f, html, px, (ev.clientY - rect.top) * (f.height / rect.height));
    });
    overlay.addEventListener('mouseleave', function () { hideTip(f); cross.setAttribute('visibility', 'hidden'); });
  };

  // ---------------------------------------------------------------- donut
  C.donut = function (container, opts) {
    const items = (opts.items || []).filter(function (x) { return x.value > 0; });
    PL.clear(container);
    container.classList.add('plc');
    if (!items.length) return emptyState(container, opts.empty);
    const total = PL.sum(items, function (x) { return x.value; });
    const size = opts.size || 170, r = size / 2, ir = r * 0.6;
    const wrap = PL.h('div', { class: 'plc-donut' });
    const svg = s('svg', { width: size, height: size, viewBox: '0 0 ' + size + ' ' + size }, null);
    wrap.appendChild(svg);
    let a0 = -Math.PI / 2;
    items.forEach(function (it, i) {
      it.color = it.color || C.palette[i % C.palette.length];
      const frac = it.value / total;
      const a1 = a0 + frac * Math.PI * 2;
      if (frac >= 0.9999) {
        s('circle', { cx: r, cy: r, r: (r + ir) / 2, fill: 'none', stroke: it.color, 'stroke-width': r - ir }, svg);
      } else {
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const p = function (rad, a) { return (r + rad * Math.cos(a)).toFixed(2) + ',' + (r + rad * Math.sin(a)).toFixed(2); };
        s('path', { d: 'M' + p(r, a0) + 'A' + r + ',' + r + ' 0 ' + large + ' 1 ' + p(r, a1) + 'L' + p(ir, a1) + 'A' + ir + ',' + ir + ' 0 ' + large + ' 0 ' + p(ir, a0) + 'Z', fill: it.color, stroke: '#fff', 'stroke-width': 1.5 }, svg);
      }
      if (frac >= 0.06) {
        const am = (a0 + a1) / 2, rm = (r + ir) / 2;
        text(svg, r + rm * Math.cos(am), r + rm * Math.sin(am) + 4, Math.round(frac * 100) + '%', { 'text-anchor': 'middle', class: 'plc-donut-pct' });
      }
      a0 = a1;
    });
    if (opts.center) {
      text(svg, r, r - 2, opts.center.value, { 'text-anchor': 'middle', class: 'plc-donut-value' });
      text(svg, r, r + 15, opts.center.label || '', { 'text-anchor': 'middle', class: 'plc-donut-label' });
    }
    const key = PL.h('div', { class: 'plc-donut-key' });
    items.forEach(function (it) {
      key.appendChild(PL.h('div', { class: 'plc-donut-row' }, PL.h('i', { style: { background: it.color } }), PL.h('span', { class: 'k' }, it.label),
        PL.h('b', null, opts.format ? opts.format(it.value) : PL.int(it.value)), PL.h('span', { class: 'p' }, PL.pct(100 * it.value / total))));
    });
    wrap.appendChild(key);
    container.appendChild(wrap);
  };

  C.relLabel = relLabel;
  global.PLC = C;
})(window);
