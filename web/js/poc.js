/* Azure Storage Performance Analyzer - PoC plan and sign-off scorecard.
   A proof of concept is accepted test case by test case. Each case names the test that proves it (an app-driven sub-test of
   an activity capture, or a tool-driven test), its acceptance criteria and the saved runs that are its evidence. Every case
   is evaluated here from the linked runs' own data - the same figures their reports show - in the app and in the exported
   scorecard alike, so the two always agree. */
(function (global) {
  'use strict';
  const R = global.PLR, h = PL.h, X = R._;

  // ---------------------------------------------------------------- measures and tests
  // The figures a criterion can test; "op" is the usual direction (more throughput is better, less time is better).
  const METRICS = {
    downloadMiBps: { label: 'Download throughput', op: '>=', unit: 'MiB/s', step: 0.1, fmt: function (v) { return PL.mibps(v); } },
    uploadMiBps: { label: 'Upload throughput', op: '>=', unit: 'MiB/s', step: 0.1, fmt: function (v) { return PL.mibps(v); } },
    p95Ms: { label: 'p95 time', op: '<=', unit: 'ms', step: 1, fmt: function (v) { return PL.ms(v); } },
    opsPerSec: { label: 'Requests per second', op: '>=', unit: 'per second', step: 1, fmt: function (v) { return PL.num(v, v >= 100 ? 0 : 1) + '/s'; } },
    errorPct: { label: 'Failed requests', op: '<=', unit: '%', step: 0.1, fmt: function (v) { return v === 0 ? '0%' : PL.pct(v, v < 1 ? 2 : 1); } },
    throttled: { label: 'Throttled requests', op: '<=', unit: 'requests', step: 1, fmt: function (v) { return PL.int(v); } },
    plannedPct: { label: 'Planned items logged', op: '>=', unit: '%', step: 1, fmt: function (v) { return PL.pct(v, 0); } },
    stablePct: { label: 'Time at target', op: '>=', unit: '% of the test', step: 1, fmt: function (v) { return PL.pct(v, 0); } }
  };
  const HINT = {
    downloadMiBps: 'Tool tests: the read throughput (the best setting of a parallelism sweep). App-driven: the application\'s download throughput, for documents of 64 KiB or more when it read any.',
    uploadMiBps: 'App-driven uploads: the application\'s upload throughput, for documents of 64 KiB or more when it wrote any.',
    p95Ms: '19 of 20 were faster. Per file for transfers and app-driven uploads; per save for Bulk modify, per rename for Bulk rename, per document for Bulk delete; per request for latency and IOPS tests (the slowest request type) and the other app-driven sub-tests.',
    opsPerSec: 'Tool tests: operations per second (the best setting of an IOPS sweep). App-driven: the peak requests per second the application made.',
    errorPct: 'Failed requests as a share of every request of the test; for app-driven sub-tests, of its own kind of request (of the saves, renames or document deletes for Bulk modify, Bulk rename and Bulk delete).',
    throttled: 'Requests Azure Storage throttled (HTTP 503 or 500).',
    plannedPct: 'App-driven uploads, downloads, modifications, renames and deletes: the files or documents Azure logged, as a share of the number planned on the capture page.',
    stablePct: 'Tool tests that measured for a minute or more: the share of their 10-second slices (30 s or 60 s for long tests) at or above the case\'s throughput or operations-per-second criterion (or the target in Settings).'
  };
  const STATUS = {
    passed: { label: 'Passed', tone: 'ok', rank: 1 },
    failed: { label: 'Failed', tone: 'bad', rank: 0 },
    measured: { label: 'Measured', tone: 'info', rank: 2 },
    check: { label: 'Needs attention', tone: 'warn', rank: 3 },
    notcarried: { label: 'Not carried out', tone: 'warn', rank: 4 },
    pending: { label: 'Waiting for evidence', tone: 'info', rank: 5 },
    notrun: { label: 'Not run yet', tone: 'na', rank: 6 },
    waived: { label: 'Waived', tone: 'na', rank: 7 },
    na: { label: 'Not applicable', tone: 'na', rank: 8 }
  };
  const RUN_STATE = {
    measured: 'Measured', pending: 'Waiting for the Azure logs', notrun: 'Not carried out', outside: 'Outside the capture window',
    filter: 'Left out by the filter', nolog: 'Not in the request logs', incomplete: 'Did not complete', mismatch: 'Another test',
    missing: 'No longer in the data folder', error: 'Could not be evaluated'
  };
  const DECISION = {
    approved: { label: 'Approved', tone: 'ok' }, conditional: { label: 'Approved with conditions', tone: 'warn' },
    rejected: { label: 'Rejected', tone: 'bad' }, '': { label: 'Pending', tone: 'na' }
  };
  const TOOL_TESTS = ['BULK', 'MULTI', 'SINGLE', 'THR', 'LAT', 'IOPS', 'SCALE', 'IOPSCALE', 'DOWNLOAD'];

  function testTitle(source, test) {
    if (source === 'capture') return (R.TC_CAP[test] || {}).title || test;
    return (R.TC_RO[test] || R.TC[test] || {}).title || test;
  }
  function testLabel(c) { return (c.source === 'capture' ? 'App-driven: ' : 'Tool test: ') + testTitle(c.source, c.test); }
  function critText(k) {
    const m = METRICS[k.metric];
    return m ? m.label + (k.op === '<=' ? ' at most ' : ' at least ') + m.fmt(k.value) : k.metric;
  }
  // Every test a case can name: the app-driven sub-tests first, then the tool-driven tests.
  function tests() {
    return R.CAP_SUBS.map(function (k) { return { source: 'capture', test: k, title: testTitle('capture', k) }; })
      .concat(TOOL_TESTS.map(function (k) { return { source: 'tool', test: k, title: testTitle('tool', k) }; }));
  }
  // A run proves a case when it is a capture with the sub-test ticked, or a tool-driven run of the test. Works on a run and on
  // the summary in the run list alike.
  // Tool-driven cases are about Azure Storage: a run on the on-premises baseline (a folder or a share) is a comparison,
  // not evidence for the case. Likewise an app-driven capture of on-premises storage only (a capture of both storages is
  // evaluated on its Azure side).
  function onPrem(run) { return !!(run && ((run.target && run.target.kind && run.target.kind !== 'azure') || (run.kind === 'capture' && run.storage === 'onprem'))); }
  function eligible(c, run) {
    if (!c || !run) return false;
    if (c.source === 'capture') return run.kind === 'capture' && !onPrem(run) && R.capSubTests(run).indexOf(c.test) >= 0;
    return run.kind !== 'capture' && run.kind !== 'recorder' && !onPrem(run) && String(run.testCase || '').toUpperCase() === c.test;
  }
  // The measures a test produces: a criterion on any other could never be met.
  function metricsFor(source, test) {
    const base = ['p95Ms', 'opsPerSec', 'errorPct', 'throttled'];
    if (source === 'capture') {
      if (test === 'UPLOAD') return ['uploadMiBps'].concat(base, ['plannedPct']);
      if (test === 'DOWNLOAD') return ['downloadMiBps'].concat(base, ['plannedPct']);
      return ['DEL', 'MODIFY', 'RENAME'].indexOf(test) >= 0 ? base.concat(['plannedPct']) : base;
    }
    if (['LAT', 'IOPSCALE'].indexOf(test) >= 0) return base;
    if (test === 'IOPS') return base.concat(['stablePct']);
    return ['downloadMiBps'].concat(base, test === 'SCALE' ? [] : ['stablePct']);
  }

  // ---------------------------------------------------------------- evaluation
  // A tool-driven run's figures, from its own statistics (a sweep counts with its best setting).
  function toolFigures(run) {
    const st = run.stats || {}, m = {}, basis = {};
    const put = function (k, v, why) { if (typeof v === 'number' && isFinite(v)) { m[k] = v; if (why) basis[k] = why; } };
    let sw = null, dv = null;
    try { dv = R.derive(run); sw = R.sweepInfo(run, dv); } catch (e) { sw = null; }
    (st.directions || []).forEach(function (d) {
      if (d.direction === 'download' || d.direction === 'read') put('downloadMiBps', d.mibps, d.direction === 'read' ? 'reads from the on-premises storage' : 'every file read');
      else if (d.direction === 'upload' || d.direction === 'write') put('uploadMiBps', d.mibps, d.direction === 'write' ? 'writes to the on-premises storage' : 'every file written');
    });
    if (sw && !sw.iops && !sw.block) put('downloadMiBps', sw.max, 'the best setting: ' + sw.setting(sw.best));
    const d0 = (st.directions || [])[0];
    if (run.mode === 'files' && d0 && d0.fileMs) put('p95Ms', d0.fileMs.p95, 'time per file');
    else {
      const ops = (st.operations || []).filter(function (o) { return o.ms && o.count > 0; }).sort(function (a, b) { return b.ms.p95 - a.ms.p95; });
      if (ops.length) put('p95Ms', ops[0].ms.p95, 'per request: ' + R.opLabel(ops[0].op) + (ops.length > 1 ? ', the slowest request type' : ''));
    }
    if (sw && sw.iops) put('opsPerSec', sw.max, 'the best setting: ' + sw.setting(sw.best));
    else put('opsPerSec', st.opsPerSec, run.mode === 'iops' ? 'operations per second' : 'requests per second over the test');
    if (st.requests > 0) put('errorPct', 100 * (st.requestErrors || 0) / st.requests, 'of ' + PL.int(st.requests) + ' requests, retried ones included');
    put('throttled', st.throttled || 0, 'HTTP 503 or 500, retried by the tool');
    let stab = null;
    try { stab = dv ? R.stability(run, dv) : null; } catch (e) { stab = null; }
    return { metrics: m, basis: basis, stability: stab };
  }

  // One linked run, evaluated for a case: its figures, or why it measured nothing.
  function evalRun(c, b) {
    const run = b.run || {};
    const base = { id: b.runId || run.runId, b: b, run: run, name: run.name || run.runId || b.runId, startUtc: run.startUtc, sha: b.runSha256 || '', verified: b.verified };
    if (!eligible(c, run)) return Object.assign(base, { state: 'mismatch', text: onPrem(run) ? (run.kind === 'capture' ? 'This capture recorded on-premises storage, not Azure Storage: it is a comparison (Results & reports, Compare selected), not evidence for the case.' : 'This run read the on-premises baseline, not Azure Storage: it is a comparison, not evidence for the case.') : 'This run is ' + (run.kind === 'capture' ? 'a capture without the sub-test ' + testTitle('capture', c.test) : 'not a ' + testTitle(c.source, c.test) + ' test') + '.' });
    if (c.source === 'capture') {
      const copy = Object.assign({}, b, { run: Object.assign({}, run, { subTests: [c.test], testCase: c.test }) });
      let A;
      try { A = R.captureAssess(copy); }
      catch (e) { return Object.assign(base, { state: 'error', text: 'The capture could not be evaluated: ' + (e && e.message || e) + '.' }); }
      const sr = (A.subResults || [])[0];
      if (!sr) {
        const act = b.azureActivity;
        return Object.assign(base, act && act.tableMissing ? { state: 'nolog', text: A.verdict.text } : { state: 'pending', text: 'The capture has not been analysed yet: open it, or wait while the tool reads the Azure request logs.' });
      }
      if (sr.seen) return Object.assign(base, { state: 'measured', metrics: sr.metrics || {}, basis: sr.metricBasis || {}, value: sr.value, text: sr.meaning, provisional: !(A.evidence && A.evidence.settled) });
      return Object.assign(base, { state: sr.state || 'notrun', value: sr.value, text: sr.meaning });
    }
    if (run.status !== 'completed') return Object.assign(base, { state: 'incomplete', text: 'The run did not complete (' + (run.status || 'unknown') + ').' });
    const f = toolFigures(run);
    return Object.assign(base, { state: 'measured', metrics: f.metrics, basis: f.basis, stability: f.stability, text: '' });
  }

  // Time at target: the share of the test's slices at or above the case's own throughput (or operations-per-second)
  // criterion, else the target the run carried from Settings.
  function stableCheck(crit, ev) {
    const S = ev && ev.stability;
    if (!S) return { value: NaN, basis: ev ? 'the test measured for less than a minute (or is a sweep), so it has no slices' : '' };
    const own = (crit || []).find(function (k) { return k.op === '>=' && (S.key === 'ops' ? k.metric === 'opsPerSec' : k.metric === (S.key === 'up' ? 'uploadMiBps' : 'downloadMiBps')); });
    const thr = own ? own.value : S.target;
    if (!(thr > 0)) return { value: NaN, basis: 'no throughput criterion or target to compare the slices with' };
    return { value: S.share(thr), basis: PL.int(S.n) + ' slices of ' + S.sliceText + ' at or above ' + S.fmt(thr) };
  }

  function checks(crit, ev) {
    return (crit || []).map(function (k) {
      const def = METRICS[k.metric] || { label: k.metric, fmt: String };
      const sc = k.metric === 'stablePct' ? stableCheck(crit, ev) : null;
      const v = sc ? sc.value : ev && ev.metrics ? ev.metrics[k.metric] : undefined;
      const has = typeof v === 'number' && isFinite(v);
      return { k: k, def: def, value: has ? v : NaN, met: has ? (k.op === '<=' ? v <= k.value : v >= k.value) : null, basis: sc ? sc.basis : (ev && ev.basis && ev.basis[k.metric]) || '' };
    });
  }
  // A run in a sentence: its name and when it started (the time zone is given with the evidence).
  function when(iso) { return PL.local(iso, false).replace(/ \([^)]*\)$/, ''); }
  function runRef(x) { return x.run ? '"' + x.name + '" (' + when(x.startUtc) + ')' : 'run ' + x.id; }
  function figure(x) { return x.def.label + ' ' + (isNaN(x.value) ? 'not measured' : x.def.fmt(x.value)) + ' (' + (x.k.op === '<=' ? 'at most ' : 'at least ') + x.def.fmt(x.k.value) + ')'; }
  // The figures a run measured, for a case without criteria.
  function keyFigures(ev) {
    const m = (ev && ev.metrics) || {};
    return ['downloadMiBps', 'uploadMiBps', 'p95Ms', 'opsPerSec', 'errorPct'].filter(function (k) { return k in m; }).slice(0, 3)
      .map(function (k) { return METRICS[k].label.toLowerCase() + ' ' + METRICS[k].fmt(m[k]); }).join(', ');
  }

  // A case evaluated: the most recent linked run with a measurement decides; a decision of the PoC team overrides it.
  function evaluate(c, bundles) {
    bundles = bundles || {};
    const runs = (c.runs || []).map(function (id) {
      const b = bundles[id];
      return b && b.run ? evalRun(c, b) : { id: id, state: 'missing', text: 'Run ' + id + ' is no longer in the data folder.' };
    });
    // Most recent first; two analyses of the same window: the later one (run IDs start with their creation time).
    const time = function (x) { return Date.parse((x.run && x.run.startUtc) || '') || 0; };
    runs.sort(function (a, b) { return (time(b) - time(a)) || String(b.id).localeCompare(String(a.id)); });
    const decisive = runs.find(function (x) { return x.state === 'measured'; }) || null, latest = runs[0] || null;
    const r = { c: c, runs: runs, decisive: decisive, latest: latest, checks: checks(c.criteria, decisive) };
    let auto;
    if (!runs.length) auto = 'notrun';
    else if (decisive) {
      if (!r.checks.length) auto = 'measured';
      else if (r.checks.some(function (x) { return x.met === false; })) auto = 'failed';
      else if (r.checks.some(function (x) { return x.met === null; })) auto = 'check';
      else auto = 'passed';
    } else auto = latest.state === 'pending' ? 'pending' : latest.state === 'notrun' ? 'notcarried' : 'check';
    r.auto = auto;
    r.manual = ['passed', 'failed', 'waived', 'na'].indexOf(c.status) >= 0;
    r.status = r.manual ? c.status : auto;
    r.provisional = !!(decisive && decisive.provisional);
    r.why = whyText(r);
    return r;
  }

  function whyText(r) {
    const c = r.c, d = r.decisive, l = r.latest;
    const reason = String(c.statusNote || '').trim();
    const note = reason ? ': ' + reason + (/[.!?]$/.test(reason) ? '' : '.') : '.';
    if (r.manual) {
      const lead = r.status === 'waived' ? 'Waived by the PoC team' : r.status === 'na' ? 'Not applicable to this proof of concept' : 'Decided ' + STATUS[r.status].label.toLowerCase() + ' by the PoC team';
      return lead + note + (r.auto !== r.status && r.auto !== 'notrun' ? ' The evidence alone gives: ' + STATUS[r.auto].label.toLowerCase() + '.' : '');
    }
    const late = r.provisional ? ' The request logs may still be arriving: open the capture again 20 minutes after it ended.' : '';
    switch (r.status) {
      case 'notrun': return 'No run is linked yet: run the test, then link it here.';
      case 'passed': return 'Every criterion met by ' + runRef(d) + ': ' + r.checks.map(figure).join('; ') + '.' + late;
      case 'failed': {
        const miss = r.checks.filter(function (x) { return x.met === false; }), ok = r.checks.filter(function (x) { return x.met === true; });
        return 'Not met by ' + runRef(d) + ': ' + miss.map(figure).join('; ') + '.' + (ok.length ? ' Met: ' + ok.map(figure).join('; ') + '.' : '') + late;
      }
      case 'measured': return 'Measured by ' + runRef(d) + (keyFigures(d) ? ': ' + keyFigures(d) : '') + '. No acceptance criteria: add them to rate the case.' + late;
      case 'check':
        if (d) {
          const un = r.checks.filter(function (x) { return x.met === null; });
          return 'Measured by ' + runRef(d) + ', but it does not measure ' + un.map(function (x) { return x.def.label.toLowerCase(); }).join(', ') + ' for this test: choose criteria it measures, or link a run that does.' + late;
        }
        return (l.run ? runRef(l) + ': ' : '') + l.text;
      default: return (l.run ? runRef(l) + ': ' : '') + l.text;
    }
  }

  function signoffState(poc) {
    const list = ((poc && poc.signoff) || []).filter(function (s) { return s.decision; });
    const who = function (s) { return (s.name || 'unnamed') + (s.role ? ' (' + s.role + ')' : ''); };
    const rej = list.filter(function (s) { return s.decision === 'rejected'; }), cond = list.filter(function (s) { return s.decision === 'conditional'; });
    if (!list.length) return { tone: 'na', label: 'Not signed off', text: 'Nobody has signed off yet.' };
    if (rej.length) return { tone: 'bad', label: 'Rejected', text: 'Rejected by ' + rej.map(who).join(', ') + '.' };
    if (cond.length) return { tone: 'warn', label: 'Approved with conditions', text: 'Approved by ' + list.map(who).join(', ') + ', with conditions.' };
    return { tone: 'ok', label: 'Approved', text: 'Approved by ' + list.map(who).join(', ') + '.' };
  }

  function summary(results, poc) {
    const count = {};
    Object.keys(STATUS).forEach(function (k) { count[k] = 0; });
    results.forEach(function (r) { count[r.status]++; });
    const scope = results.length - count.waived - count.na;
    const open = count.notrun + count.pending + count.check + count.notcarried;
    const ids = function (st) { return results.filter(function (r) { return r.status === st; }).map(function (r) { return r.c.id; }); };
    const sign = signoffState(poc);
    const plural = function (k, w) { return PL.int(k) + ' ' + w + (k === 1 ? '' : 's'); };
    let v;
    if (!results.length) v = { tone: 'warn', label: 'No test cases', title: 'The PoC plan has no test cases yet', text: 'Add the test cases the proof of concept has to pass, with their acceptance criteria, then link the runs that prove them.' };
    else if (!scope) v = { tone: 'warn', label: 'Nothing in scope', title: 'Every test case is waived or not applicable', text: 'Bring at least one test case back into scope to evaluate the proof of concept.' };
    else if (count.failed) v = { tone: 'bad', label: 'Criteria not met', title: PL.int(count.failed) + ' of ' + plural(scope, 'test case') + ' failed',
      text: 'Failed: ' + ids('failed').join(', ') + '. Passed: ' + PL.int(count.passed) + (open ? '; still open: ' + PL.int(open) : '') + '. ' + sign.text };
    else if (open) v = { tone: 'warn', label: 'In progress', title: PL.int(count.passed) + ' of ' + plural(scope, 'test case') + ' passed so far',
      text: 'Still open: ' + Object.keys(STATUS).filter(function (k) { return ['notrun', 'pending', 'check', 'notcarried'].indexOf(k) >= 0 && count[k]; }).map(function (k) { return STATUS[k].label.toLowerCase() + ' ' + ids(k).join(', '); }).join('; ') + '. No test case has failed. ' + sign.text };
    else v = { tone: 'ok', label: 'Criteria met', title: count.measured ? PL.int(count.passed) + ' passed, ' + PL.int(count.measured) + ' measured without criteria' : 'All ' + plural(scope, 'test case') + ' passed',
      text: 'Every test case in scope ' + (count.measured ? 'with acceptance criteria ' : '') + 'met them on its most recent linked run' + (count.waived + count.na ? ' (' + PL.int(count.waived + count.na) + ' waived or not applicable)' : '') + '. ' + sign.text };
    return { count: count, scope: scope, open: open, verdict: v, sign: sign };
  }

  // ---------------------------------------------------------------- scorecard
  function statusChip(st, title) { const s = STATUS[st] || STATUS.notrun; return h('span', { class: 'rpt-rate ' + X.toneCls(s.tone), title: title || null }, s.label); }
  function decisionChip(d) { const s = DECISION[d || ''] || DECISION['']; return h('span', { class: 'rpt-rate ' + X.toneCls(s.tone) }, s.label); }
  function liTone(st) { const t = (STATUS[st] || STATUS.notrun).tone; return t === 'na' ? 'info' : t; }
  function kindText(run) { return run.kind === 'capture' ? 'App-driven capture' : run.kind === 'recorder' ? 'Recorder session' : 'Tool-driven test'; }
  function targetText(run) {
    const t = run.target || {};
    return t.kind === 'fs' ? (t.label || 'On-premises') + ' ' + (t.fsPath || '') : [t.accountName, t.container].filter(Boolean).join(' / ');
  }
  function shaCell(x) {
    if (!x.sha) return '-';
    return [h('span', { class: 'mono rpt-poc-sha', title: x.sha }, x.sha.substring(0, 16) + '\u2026'),
      x.verified === true ? X.badge('verified', 'ok') : x.verified === false ? X.badge('does not match', 'bad') : null];
  }

  R.renderScorecard = function (root, poc, bundles, ctx) {
    ctx = ctx || {};
    R._charts = [];
    R._secNo = 0;
    PL.clear(root);
    poc = poc || { cases: [], signoff: [] };
    bundles = bundles || {};
    const doc = h('div', { class: 'rpt rpt-poc' });
    root.appendChild(doc);
    const results = (poc.cases || []).map(function (c) { return evaluate(c, bundles); });
    const S = summary(results, poc);
    // Every linked run once, most recent first, with the cases it is evidence for.
    const used = {}, missing = [];
    results.forEach(function (r) {
      r.runs.forEach(function (x) {
        if (x.state === 'missing') { if (missing.indexOf(x.id) < 0) missing.push(x.id); return; }
        (used[x.id] = used[x.id] || { x: x, cases: [], decides: [] }).cases.push(r.c.id);
        if (r.decisive === x) used[x.id].decides.push(r.c.id);
      });
    });
    const evidence = Object.keys(used).map(function (k) { return used[k]; }).sort(function (a, b) { return String(b.x.startUtc).localeCompare(String(a.x.startUtc)); });
    const caps = evidence.filter(function (e) { return e.x.run.kind === 'capture'; }).length;

    doc.appendChild(X.cover({
      customer: poc.customer, eyebrow: 'Proof of concept \u00b7 Acceptance scorecard', title: poc.name || 'PoC scorecard',
      subtitle: poc.objective || 'The acceptance test cases of the proof of concept, the runs that prove them, and the sign-off.', generated: ctx.generatedUtc,
      meta: [['Customer', poc.customer || '-'], ['Storage account', poc.account || '-'], ['Test cases', PL.int(results.length)],
        ['Passed', PL.int(S.count.passed) + ' of ' + PL.int(S.scope)], ['Evidence runs', PL.int(evidence.length)], ['Plan saved', poc.updatedUtc ? PL.local(poc.updatedUtc) : '-']]
    }));
    if (ctx.toolbar) doc.appendChild(ctx.toolbar);
    const chip = function (text, tone) { return { text: text, cls: X.toneCls(tone) }; };
    const cards = [
      { label: 'Test cases passed', icon: 'goal', value: PL.int(S.count.passed) + ' of ' + PL.int(S.scope), sub: (S.count.measured ? PL.int(S.count.measured) + ' measured without criteria' : 'in scope') + (S.count.waived + S.count.na ? ' \u00b7 ' + PL.int(S.count.waived + S.count.na) + ' waived or not applicable' : ''), chip: chip(S.verdict.label, S.verdict.tone), why: S.verdict.title },
      { label: 'Failed', icon: 'shield', value: PL.int(S.count.failed), sub: S.count.failed ? results.filter(function (r) { return r.status === 'failed'; }).map(function (r) { return r.c.id; }).join(', ') : 'no test case failed', chip: S.count.failed ? chip('Failed', 'bad') : chip('None', 'ok') },
      { label: 'Open', icon: 'hourglass', value: PL.int(S.open), sub: 'not run, waiting or needing attention', chip: S.open ? chip('Open', 'warn') : chip('None', 'ok') },
      { label: 'Evidence', icon: 'integrity', value: PL.int(evidence.length) + ' run' + (evidence.length === 1 ? '' : 's'), sub: PL.int(caps) + ' app-driven, ' + PL.int(evidence.length - caps) + ' tool-driven' + (missing.length ? ' \u00b7 ' + PL.int(missing.length) + ' missing' : ''), chip: missing.length ? chip('Missing runs', 'warn') : chip('SHA-256', 'info'), why: 'Each run is identified by the SHA-256 of its run.json.' },
      { label: 'Sign-off', icon: 'report', value: S.sign.label, sub: S.sign.text, chip: chip(S.sign.label, S.sign.tone) }
    ];
    const points = results.filter(function (r) { return r.status !== 'passed'; }).slice(0, 12).map(function (r) { return [liTone(r.status), r.c.id + ' ' + (r.c.title || testTitle(r.c.source, r.c.test)) + ' - ' + STATUS[r.status].label + ': ' + r.why]; });
    if (S.count.passed) points.unshift(['ok', 'Passed: ' + results.filter(function (r) { return r.status === 'passed'; }).map(function (r) { return r.c.id + ' ' + (r.c.title || testTitle(r.c.source, r.c.test)); }).join(', ') + '.']);
    doc.appendChild(R.summaryBlock({ verdict: S.verdict, cards: cards, points: points }));

    // 1. the matrix
    const s1 = X.section('1', 'Acceptance results', 'Every test case with its acceptance criteria, the figures its evidence measured and the result. When several runs are linked, the most recent one with a measurement decides; a decision of the PoC team is marked as such.', 'goal');
    const critCell = function (r) { return (r.c.criteria || []).length ? h('ul', { class: 'rpt-poc-list' }, r.c.criteria.map(function (k) { return h('li', null, critText(k)); })) : h('span', { class: 'rpt-small' }, 'None: measured only'); };
    const measCell = function (r) {
      if (!r.decisive) return h('span', { class: 'rpt-small' }, r.latest ? RUN_STATE[r.latest.state] : '-');
      if (!r.checks.length) return h('span', { class: 'rpt-small' }, keyFigures(r.decisive) || 'measured');
      return h('ul', { class: 'rpt-poc-list' }, r.checks.map(function (x) { return h('li', { class: x.met === false ? 'bad' : x.met === null ? 'warn' : 'ok' }, isNaN(x.value) ? 'not measured' : x.def.fmt(x.value)); }));
    };
    const evCell = function (r) {
      const x = r.decisive || r.latest;
      if (!x) return '-';
      return [x.run ? h('div', null, x.name) : h('div', { class: 'mono' }, x.id), h('div', { class: 'rpt-small' }, (x.run ? PL.local(x.startUtc) : 'missing') + (r.runs.length > 1 ? ' \u00b7 ' + PL.int(r.runs.length) + ' runs linked' : ''))];
    };
    s1.appendChild(X.table([
      { label: 'Case', value: function (r) { return r.c.id; }, cls: 'mono' },
      { label: 'Test case', value: function (r) { return r.c.title; }, render: function (r) { return [h('b', null, r.c.title || testTitle(r.c.source, r.c.test)), h('div', { class: 'rpt-small' }, testLabel(r.c))]; } },
      { label: 'Acceptance criteria', value: function (r) { return (r.c.criteria || []).length; }, render: critCell },
      { label: 'Measured', value: function (r) { return r.decisive ? 1 : 0; }, render: measCell },
      { label: 'Result', value: function (r) { return STATUS[r.status].rank; }, render: function (r) { return [statusChip(r.status, r.why), r.manual ? h('div', { class: 'rpt-small' }, 'PoC team decision') : null]; } },
      { label: 'Evidence', value: function (r) { return r.decisive ? r.decisive.startUtc : ''; }, render: evCell }
    ], results));
    if (!results.length) s1.appendChild(R.note('The plan has no test cases yet.', 'warn'));
    doc.appendChild(s1);

    // 2. one card per case
    const s2 = X.section('2', 'Results by test case', 'What each test case had to show, what its evidence measured, and where the evidence is.', 'report');
    results.forEach(function (r) {
      const c = r.c, body = [];
      body.push(h('div', { class: 'rpt-poc-case-h' }, h('span', { class: 'rpt-poc-id' }, c.id), h('h3', null, c.title || testTitle(c.source, c.test)), statusChip(r.status)));
      body.push(h('p', { class: 'rpt-small rpt-poc-meta' }, testLabel(c) + (c.owner ? ' \u00b7 owner: ' + c.owner : '') + (r.manual ? ' \u00b7 decided by the PoC team' : '')));
      body.push(h('ul', { class: 'rpt-findings' }, h('li', { class: liTone(r.status) }, r.why)));
      if (r.checks.length && r.decisive) {
        body.push(X.table([
          { label: 'Measure', value: function (x) { return x.def.label; } },
          { label: 'Criterion', value: function (x) { return critText(x.k); }, render: function (x) { return (x.k.op === '<=' ? 'at most ' : 'at least ') + x.def.fmt(x.k.value); } },
          { label: 'Measured', value: function (x) { return x.value; }, render: function (x) { return isNaN(x.value) ? 'not measured' : x.def.fmt(x.value); }, num: true },
          { label: 'Based on', value: function (x) { return x.basis; }, render: function (x) { return x.basis ? h('span', { class: 'rpt-small' }, x.basis) : '-'; } },
          { label: 'Result', value: function (x) { return x.met === true ? 1 : x.met === false ? 0 : 2; }, render: function (x) { return x.met === true ? X.badge('met', 'ok') : x.met === false ? X.badge('not met', 'bad') : X.badge('not measured', 'warn'); } }
        ], r.checks, { compact: true, sortable: false }));
      } else if (r.checks.length) body.push(h('div', { class: 'rpt-small rpt-poc-others' }, h('b', null, 'Acceptance criteria: '), r.c.criteria.map(critText).join('; ') + '.'));
      const d = r.decisive;
      if (d) body.push(X.kv([['Evidence', d.name + ' (' + d.id + ')'], ['Kind', kindText(d.run) + ' \u00b7 ' + (d.run.kind === 'capture' ? testTitle('capture', c.test) : testTitle('tool', String(d.run.testCase || '').toUpperCase()))],
        ['Started', PL.local(d.startUtc)], ['Target', targetText(d.run)], [d.run.kind === 'capture' ? 'Analysed on' : 'Client', (d.run.environment && d.run.environment.computerName) || '-'],
        ['SHA-256 of run.json', shaCell(d)]]));
      const others = r.runs.filter(function (x) { return x !== d; });
      if (others.length) body.push(h('div', { class: 'rpt-small rpt-poc-others' }, h('b', null, d ? 'Other linked runs: ' : 'Linked runs: '),
        others.map(function (x, i) { return [i ? '; ' : '', x.run ? x.name + ' (' + PL.local(x.startUtc) + ')' : x.id, ' - ', RUN_STATE[x.state] || x.state]; })));
      if (c.notes) body.push(h('p', { class: 'rpt-poc-notes' }, h('b', null, 'Notes: '), c.notes));
      s2.appendChild(h('div', { class: 'rpt-card rpt-poc-case' }, body));
    });
    if (!results.length) s2.appendChild(R.note('No test cases.', 'info'));
    doc.appendChild(s2);

    // 3. evidence and method
    const s3 = X.section('3', 'Evidence and method', 'The saved runs the results come from. Each is a complete record of its own and has its own report; the SHA-256 identifies its run.json.', 'integrity');
    if (evidence.length) {
      s3.appendChild(X.table([
        { label: 'Run', value: function (e) { return e.x.name; }, render: function (e) { return [h('b', null, e.x.name), h('div', { class: 'rpt-small mono' }, e.x.id)]; } },
        { label: 'Kind', value: function (e) { return kindText(e.x.run); } },
        { label: 'Started', value: function (e) { return e.x.startUtc; }, render: function (e) { return PL.local(e.x.startUtc); } },
        { label: 'Target', value: function (e) { return targetText(e.x.run); } },
        { label: 'Evidence for', value: function (e) { return e.cases.join(', '); }, render: function (e) { return e.cases.map(function (id) { return e.decides.indexOf(id) >= 0 ? h('b', { title: 'Decides this case' }, id + ' ') : id + ' '; }); } },
        { label: 'SHA-256 of run.json', value: function (e) { return e.x.sha; }, render: function (e) { return shaCell(e.x); } }
      ], evidence));
    } else s3.appendChild(R.note('No run is linked to the test cases yet.', 'info'));
    if (missing.length) s3.appendChild(R.note('Linked runs no longer in the data folder: ' + missing.join(', ') + '. Unlink them, or restore their folders.', 'warn'));
    const ready = R.readinessCard ? R.readinessCard(evidence.map(function (e) { return e.x.b; }), ctx) : null;
    if (ready) s3.appendChild(ready);
    // Who ran the evidence and when its Azure evidence was read, from the tool's activity log (audit.log).
    const trail = ((ctx.data && ctx.data.audit) || []).filter(function (e) { return e && e.runId && used[e.runId] && !/^report\.|^aipack\./.test(e.action); })
      .sort(function (a, b) { return String(a.utc).localeCompare(String(b.utc)); });
    if (trail.length) {
      s3.appendChild(X.card('Activity record of the evidence', [
        h('p', { class: 'rpt-small' }, 'From the activity log of the tool (audit.log in its data folder): when each evidence run was started and finished or analysed, by which Windows user on which computer, and when its Azure evidence was read.' + (trail.length > 300 ? ' The first 300 of ' + PL.int(trail.length) + ' entries.' : '')),
        X.table([
          { label: 'When', value: function (e) { return e.utc; }, render: function (e) { return PL.local(e.utc); } },
          { label: 'Run', value: function (e) { return e.runId; }, render: function (e) { return h('span', { class: 'mono' }, e.runId); } },
          { label: 'Action', value: function (e) { return (R.AUDIT_LABELS || {})[e.action] || e.action; } },
          { label: 'Detail', value: function (e) { return e.detail || ''; } },
          { label: 'User and computer', value: function (e) { return (e.user || '') + (e.machine ? ' on ' + e.machine : ''); } }
        ], trail.slice(0, 300), { compact: true })]));
    }
    s3.appendChild(X.card('How the scorecard is evaluated', h('ul', { class: 'rpt-poc-method' },
      h('li', null, 'App-driven test cases are measured from Azure\'s own request logs of the activity capture (StorageBlobLogs in Log Analytics), for the sub-test the case names: the same analysis as the capture report.'),
      h('li', null, 'Tool-driven test cases are measured by the tool on the client computer, from the run\'s own statistics.'),
      h('li', null, 'When several runs are linked to a case, the most recent one with a measurement decides; the others are listed with their state.'),
      h('li', null, 'A criterion the evidence does not measure is not counted as met: the case needs attention until a run measures it.'),
      h('li', null, 'Decisions of the PoC team (passed, failed, waived, not applicable) are shown as such, with the result of the evidence beside them.'),
      h('li', null, 'The exported scorecard holds every linked run and recomputes the SHA-256 of each run.json when it opens.'))));
    doc.appendChild(s3);

    // 4. findings and recommendations
    const s4 = X.section('4', 'Findings and recommendations', 'What is still needed before the proof of concept can be signed off.', 'tune');
    const recs = [];
    const where = function (c) { return c.source === 'capture' ? 'in the application while an activity capture runs (step 5, App-driven tests)' : c.test === 'DOWNLOAD' ? 'with the Download test' : 'with Run a test (step 4)'; };
    results.forEach(function (r) {
      const c = r.c, name = c.id + ' ' + (c.title || testTitle(c.source, c.test));
      if (r.manual) return;
      if (r.status === 'failed') recs.push(['bad', name + ': ' + r.why + ' Open the report of the run for the cause, fix it and repeat the test; link the new run (the most recent measurement decides).']);
      else if (r.status === 'check') recs.push(['warn', name + ': ' + r.why]);
      else if (r.status === 'notcarried') recs.push(['warn', name + ': the linked capture holds no ' + testTitle('capture', c.test).toLowerCase() + ' by the application. Carry it out ' + where(c) + ', then link that capture.']);
      else if (r.status === 'pending') recs.push(['info', name + ': waiting for the Azure request logs (usually 2 to 15 minutes after the capture). Open the capture to analyse it; the scorecard follows.']);
      else if (r.status === 'notrun') recs.push(['info', name + ': run ' + testTitle(c.source, c.test) + ' ' + where(c) + ', then link the run to the case.']);
      else if (r.status === 'measured') recs.push(['info', name + ': add acceptance criteria so the case is rated.']);
      if (r.provisional) recs.push(['info', name + ': the request logs of its capture may still be arriving; open the capture again 20 minutes after it ended.']);
    });
    if (missing.length) recs.push(['warn', 'Unlink or restore the runs that are no longer in the data folder: ' + missing.join(', ') + '.']);
    if (results.length && !S.open && !S.count.failed && S.sign.tone !== 'ok') recs.push(['ok', 'Every test case is closed: ask the stakeholders to review this scorecard and sign off (section 5).']);
    if (!recs.length) recs.push(['ok', S.sign.tone === 'ok' ? 'Nothing open: every test case is closed and the proof of concept is signed off.' : 'Nothing open.']);
    s4.appendChild(X.card(null, h('ol', { class: 'rpt-recs' }, recs.map(function (x) { return h('li', { class: x[0] }, x[1]); }))));
    doc.appendChild(s4);

    // 5. sign-off
    const s5 = X.section('5', 'Sign-off', 'Who reviewed the results and their decision. Printed copies have room for signatures.', 'shield');
    const sign = (poc.signoff || []).length ? poc.signoff : [{ role: 'Customer', name: '', date: '', decision: '', comment: '' }, { role: 'Microsoft or partner', name: '', date: '', decision: '', comment: '' }];
    s5.appendChild(X.table([
      { label: 'Role', value: function (s) { return s.role; } },
      { label: 'Name', value: function (s) { return s.name; } },
      { label: 'Date', value: function (s) { return s.date; } },
      { label: 'Decision', value: function (s) { return s.decision; }, render: function (s) { return decisionChip(s.decision); } },
      { label: 'Comment', value: function (s) { return s.comment; } },
      { label: 'Signature', value: function () { return ''; }, render: function () { return h('span', { class: 'rpt-poc-sign' }, '\u00a0'); } }
    ], sign, { sortable: false }));
    doc.appendChild(s5);
    doc.appendChild(X.footer(ctx.data));
    return { results: results, summary: S };
  };

  R.POC_METRICS = METRICS;
  R.POC_HINT = HINT;
  R.POC_STATUS = STATUS;
  R.POC_DECISION = DECISION;
  R.POC_RUN_STATE = RUN_STATE;
  R.pocTests = tests;
  R.pocTestTitle = testTitle;
  R.pocTestLabel = testLabel;
  R.pocCritText = critText;
  R.pocEligible = eligible;
  R.pocMetricsFor = metricsFor;
  R.pocEvaluate = evaluate;
  R.pocSummary = summary;
  R.pocStatusChip = statusChip;
})(window);
