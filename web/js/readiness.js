/* Azure Storage Performance Analyzer - account readiness and scalability headroom.
   The storage account's configuration against good practice, and the peak load a test put on the account against the
   scalability targets Azure publishes for it. It reads only what a run already holds: the account and blob service
   properties saved with the Azure Monitor metrics or by the configuration check, the tool's ledger, the request logs of a
   capture and Azure Monitor's per-minute totals. */
(function (global) {
  'use strict';
  const R = global.PLR, h = PL.h;
  const n = function (v) { const x = Number(v); return v === null || v === undefined || v === '' || isNaN(x) ? NaN : x; };
  const LEARN = {
    standard: 'https://learn.microsoft.com/azure/storage/common/scalability-targets-standard-account',
    blob: 'https://learn.microsoft.com/azure/storage/blobs/scalability-targets',
    premium: 'https://learn.microsoft.com/azure/storage/blobs/scalability-targets-premium-block-blobs'
  };
  // Microsoft Learn, "Scalability and performance targets for standard storage accounts" (checked 1 December 2026):
  // general-purpose v2 and Blob Storage accounts in these regions get 40,000 requests/s, 60 Gbps ingress and 200 Gbps
  // egress by default; in every other region 20,000 requests/s, 25 Gbps and 50 Gbps.
  const BIG = ['brazilsouth', 'canadacentral', 'centralus', 'eastus', 'eastus2', 'northcentralus', 'southcentralus', 'westus', 'westus2', 'westus3',
    'australiaeast', 'centralindia', 'chinaeast2', 'chinanorth3', 'eastasia', 'japaneast', 'jioindiawest', 'koreacentral', 'southeastasia',
    'francecentral', 'germanywestcentral', 'northeurope', 'norwayeast', 'swedencentral', 'uksouth', 'westeurope', 'southafricanorth', 'usgovarizona', 'usgovvirginia'];
  const US = /^(east|west|central|northcentral|southcentral|westcentral)us\d?$|^usgov/;
  const BLOCK_BLOB_RPS = 3000;   // "Target request rate for a single block blob: up to 3,000 requests per second"
  const GBIT = 1e9 / 8;          // bytes per second in 1 Gbit/s
  const CHECKED = '1 December 2026';
  R.LIMITS = { bigRegions: BIG, blockBlobRps: BLOCK_BLOB_RPS, learn: LEARN, checked: CHECKED };

  function accountOf(b) { return (b && ((b.azureResource && b.azureResource.account) || (b.azureMetrics && b.azureMetrics.account))) || null; }
  function blobServiceOf(b) { return (b && ((b.azureResource && b.azureResource.blobService) || (b.azureMetrics && b.azureMetrics.blobService))) || null; }

  // The default targets of an account (null: not a storage account record). Premium accounts have no fixed published target.
  function limits(acct) {
    if (!acct || !acct.kind) return null;
    const sku = String((acct.sku && acct.sku.name) || ''), loc = String(acct.location || '').toLowerCase().replace(/\s+/g, '');
    const base = { kind: acct.kind, sku: sku, location: loc };
    if (/^Premium/i.test(sku) || acct.kind === 'BlockBlobStorage' || acct.kind === 'FileStorage') return Object.assign(base, { premium: true, source: LEARN.premium,
      basis: 'Premium accounts scale with the application: Azure publishes no fixed request or bandwidth target for them, and asks for a support request beyond hundreds of thousands of requests per second.' });
    if (acct.kind === 'Storage') {
      const us = US.test(loc), geo = /GRS|GZRS/i.test(sku);
      return Object.assign(base, { gpv1: true, rps: 20000, ingressGbps: 10, egressGbps: us ? (geo ? 20 : 30) : (geo ? 10 : 15), source: LEARN.standard,
        basis: 'General-purpose v1 in a' + (us ? ' US' : ' non-US') + ' region with ' + (geo ? 'geo-redundant' : 'locally or zone-redundant') + ' storage.' });
    }
    const big = BIG.indexOf(loc) >= 0;
    return Object.assign(base, { big: big, rps: big ? 40000 : 20000, ingressGbps: big ? 60 : 25, egressGbps: big ? 200 : 50, source: LEARN.standard,
      basis: (acct.kind === 'BlobStorage' ? 'Blob Storage account' : 'General-purpose v2') + ' in ' + (loc || 'an unknown region') + ', ' + (big ? 'one of the regions with the higher defaults.' : 'a region with the standard defaults (the higher defaults apply only in the largest regions).') });
  }
  R.accountLimits = limits;

  // The peak load a run put on the account: per second from the run's own records (the tool's ledger, or a capture's
  // request logs), and for every caller from Azure Monitor's busiest minute. Null for an on-premises target.
  function peakLoad(bundle) {
    const run = (bundle && bundle.run) || {};
    if (run.kind === 'recorder' || (run.target && run.target.kind === 'fs')) return null;
    const L = { run: run, rps: NaN, egress: NaN, ingress: NaN, hot: null, acct: null, how: '' };
    if (run.kind === 'capture') {
      const D = R.captureData(bundle);
      if (D && D.requests > 0) {
        const dv = D.derived || {}, bin = Math.max(1, n(D.act && D.act.binSec) || 1);
        let bi = 0, bo = 0;
        (D.series || []).forEach(function (r) { bi = Math.max(bi, n(r.BytesIn) || 0); bo = Math.max(bo, n(r.BytesOut) || 0); });
        L.rps = n(dv.peakOpsPerSec);
        L.ingress = bi / bin;
        L.egress = bo / bin;
        L.how = 'the application\'s busiest second' + (bin > 1 ? ' (bandwidth: busiest ' + bin + ' s)' : '') + ' in the request logs';
        const top = (D.hotBlobs || [])[0];
        if (top && n(top.Peak) > 0) L.hot = { name: String(top.ObjectKey || ''), peak: n(top.Peak) };
        L.hotKnown = !!D.hasHot;
      }
    } else {
      const st = run.stats || {};
      const ops = (run.ops || []).filter(function (o) { return o.phase === 'measure' && o.status > 0 && o.t1 >= 0; });
      if (ops.length && !run.opsTruncated) {
        const sec = {}, blob = {};
        ops.forEach(function (o) {
          const s = Math.floor(o.t1 / 1000);
          sec[s] = (sec[s] || 0) + 1;
          if (o.name && o.name.charAt(0) !== '(') { const k = o.name + '\u0000' + s; blob[k] = (blob[k] || 0) + 1; }
        });
        L.rps = Math.max.apply(null, Object.keys(sec).map(function (k) { return sec[k]; }));
        let best = null;
        Object.keys(blob).forEach(function (k) { if (!best || blob[k] > best.peak) best = { name: k.split('\u0000')[0], peak: blob[k] }; });
        L.hot = best;
        L.hotKnown = true;
        L.how = 'this test\'s busiest second in the tool\'s ledger';
      } else if (n(st.opsPerSec) > 0) { L.rps = n(st.opsPerSec); L.how = 'this test\'s average (the ledger was capped)'; }
      const up = (st.directions || []).some(function (d) { return d.direction === 'upload'; }), down = (st.directions || []).some(function (d) { return d.direction === 'download'; });
      if (n(st.peakMiBps1s) > 0) { if (up && !down) L.ingress = st.peakMiBps1s * PL.MiB; else L.egress = st.peakMiBps1s * PL.MiB; }
    }
    // Every caller of the account, from Azure Monitor (minute grain: the busiest minute's average per second).
    const series = PL.metricSeries(bundle.azureMetrics).filter(function (x) { return !x.split; });
    const busiest = function (metric) {
      let best = NaN;
      series.filter(function (x) { return x.metric === metric; }).forEach(function (x) { x.points.forEach(function (p) { if (n(p.total) >= 0 && !(best >= p.total)) best = n(p.total); }); });
      return best / 60;
    };
    if (series.length) L.acct = { rps: busiest('Transactions'), ingress: busiest('Ingress'), egress: busiest('Egress') };
    return L;
  }
  R.peakLoad = peakLoad;

  function band(pct) { return !(pct >= 0) ? 'na' : pct < 50 ? 'ok' : pct <= 80 ? 'warn' : 'bad'; }
  const BAND = { ok: 'Comfortable', warn: 'Watch', bad: 'At risk', na: 'Not rated' };
  function gbps(bps) { return PL.num(bps / GBIT, bps / GBIT >= 10 ? 0 : bps / GBIT >= 1 ? 1 : bps / GBIT >= 0.1 ? 2 : 3) + ' Gbps'; }
  function bw(bps) { return isNaN(bps) ? '-' : PL.mibps(bps / PL.MiB) + ' (' + gbps(bps) + ')'; }
  function rate(v) { return isNaN(v) ? '-' : PL.num(v, v >= 100 || Math.round(v) === v ? 0 : 1) + '/s'; }
  function maxOf(list) { const v = list.filter(function (x) { return x >= 0; }); return v.length ? Math.max.apply(null, v) : NaN; }

  // The load against the targets: one row per measure, with the run's own peak, the account's busiest minute and the
  // projection at the expected production load. mult = Settings > Planning "Expected production load".
  function headroom(lim, loads, mult) {
    const own = function (k) { return maxOf(loads.map(function (L) { return L[k]; })); };
    const acc = function (k) { return maxOf(loads.map(function (L) { return L.acct ? L.acct[k] : NaN; })); };
    const rows = [];
    const add = function (label, k, target, fmt, unitTarget) {
      const a = own(k), b = acc(k), peak = maxOf([a, b]);
      if (isNaN(peak)) return;
      const pct = target > 0 ? 100 * peak * mult / target : NaN;
      rows.push({ label: label, own: a, acct: b, projected: peak * mult, target: target, targetText: target > 0 ? unitTarget(target) : lim ? 'no published target' : 'not known (account not read)', pct: pct, band: band(pct), fmt: fmt });
    };
    add('Requests per second', 'rps', lim && !lim.premium ? lim.rps : NaN, rate, function (t) { return PL.int(t) + ' requests/s'; });
    add('Egress (reads out of Azure)', 'egress', lim && !lim.premium ? lim.egressGbps * GBIT : NaN, bw, function (t) { return gbps(t); });
    add('Ingress (writes into Azure)', 'ingress', lim && !lim.premium ? lim.ingressGbps * GBIT : NaN, bw, function (t) { return gbps(t); });
    const hot = loads.map(function (L) { return L.hot; }).filter(Boolean).sort(function (x, y) { return y.peak - x.peak; })[0];
    if (hot) {
      const pct = 100 * hot.peak * mult / BLOCK_BLOB_RPS;
      rows.push({ label: 'Busiest single blob', sub: hot.name, own: hot.peak, acct: NaN, projected: hot.peak * mult, target: BLOCK_BLOB_RPS, targetText: PL.int(BLOCK_BLOB_RPS) + ' requests/s (one block blob)', pct: pct, band: band(pct), fmt: rate });
    }
    return rows;
  }

  const REDUNDANCY = {
    LRS: ['info', 'Locally redundant: three copies in one datacentre. A datacentre or zone outage makes the data unavailable; production data usually warrants zone-redundant (ZRS) or geo-redundant storage.'],
    ZRS: ['ok', 'Zone-redundant: copies in three availability zones of the region.'],
    GRS: ['ok', 'Geo-redundant: three copies here and three in the paired region (readable there after a failover).'],
    RAGRS: ['ok', 'Read-access geo-redundant: a readable copy in the paired region.'],
    GZRS: ['ok', 'Geo-zone-redundant: three zones here and a copy in the paired region.'],
    RAGZRS: ['ok', 'Read-access geo-zone-redundant: three zones here and a readable copy in the paired region.']
  };
  // The account's configuration against good practice; svc = the blob service (soft delete, versioning), run = the run (its
  // network path).
  function checks(acct, svc, run) {
    if (!acct) return [];
    const p = acct.properties || {}, sku = String((acct.sku && acct.sku.name) || ''), out = [];
    const add = function (tone, label, text) { out.push({ tone: tone, label: label, text: text }); };
    if (acct.kind === 'Storage') add('warn', 'Account kind', 'General-purpose v1, which Microsoft is retiring: upgrade it to general-purpose v2 (no downtime and no data copy).');
    else if (acct.kind === 'BlobStorage') add('info', 'Account kind', 'Legacy Blob Storage account: upgrade it to general-purpose v2 for the current features.');
    else if (acct.kind === 'BlockBlobStorage') add('ok', 'Account kind', 'Premium block blob (SSD): low, consistent latency and high transaction rates.');
    else add('ok', 'Account kind', (acct.kind === 'StorageV2' ? 'General-purpose v2' : acct.kind) + (sku ? ' (' + sku + ')' : '') + '.');
    const red = REDUNDANCY[sku.replace(/^(Standard|Premium)_/i, '').toUpperCase()];
    if (red) add(red[0], 'Redundancy', sku + ': ' + red[1]);
    add(p.supportsHttpsTrafficOnly === false ? 'warn' : 'ok', 'Secure transfer', p.supportsHttpsTrafficOnly === false ? 'HTTP is allowed: require secure transfer (HTTPS only).' : 'HTTPS only.');
    const tls = String(p.minimumTlsVersion || '');
    if (/^TLS1_[01]$/.test(tls)) add('warn', 'Minimum TLS version', tls.replace('TLS1_', 'TLS 1.') + ': Microsoft is retiring TLS 1.0 and 1.1 for Azure Storage. Set the minimum to TLS 1.2.');
    else if (tls) add('ok', 'Minimum TLS version', tls.replace('TLS1_', 'TLS 1.') + '.');
    if (p.allowBlobPublicAccess === true) add('warn', 'Anonymous access', 'Allowed: a container can be made public. Disallow it unless a public container is needed.');
    else if (p.allowBlobPublicAccess === false) add('ok', 'Anonymous access', 'Disallowed on the account.');
    add(p.allowSharedKeyAccess === false ? 'ok' : 'info', 'Authorization', p.allowSharedKeyAccess === false ? 'Shared Key is disallowed: Microsoft Entra ID only.' : 'Shared Key (account keys, and SAS signed with them) is allowed. Microsoft recommends Microsoft Entra ID and disallowing Shared Key.');
    const acl = p.networkAcls || {}, pe = (p.privateEndpointConnections || []).length;
    const peText = pe ? ', ' + PL.int(pe) + ' private endpoint' + (pe === 1 ? '' : 's') : '';
    if (String(p.publicNetworkAccess) === 'Disabled') add('ok', 'Network access', 'Public network access is disabled' + peText + '.');
    else if (acl.defaultAction === 'Deny') add('ok', 'Network access', 'Firewall: selected networks only (' + PL.int((acl.ipRules || []).length) + ' IP rules, ' + PL.int((acl.virtualNetworkRules || []).length) + ' virtual networks)' + peText + '.');
    else add('info', 'Network access', 'Reachable from all networks' + peText + ': consider private endpoints or firewall rules for production.');
    const cls = run && run.probe && run.probe.addressClass;
    if (cls) add(cls === 'private' ? 'ok' : 'info', 'Path of this test', cls === 'private' ? 'Through a private address (a private endpoint).' : 'Through the public endpoint of the account.');
    if (p.isHnsEnabled) add('info', 'Hierarchical namespace', 'On (Azure Data Lake Storage).');
    if (p.accessTier) add('info', 'Default access tier', p.accessTier + '.');
    const s = svc && svc.properties;
    if (s) {
      const dr = s.deleteRetentionPolicy || {}, cr = s.containerDeleteRetentionPolicy || {};
      add(dr.enabled ? 'ok' : 'info', 'Soft delete for blobs', dr.enabled ? PL.int(dr.days) + ' days.' : 'Off: a deleted or overwritten blob cannot be recovered.');
      add(cr.enabled ? 'ok' : 'info', 'Soft delete for containers', cr.enabled ? PL.int(cr.days) + ' days.' : 'Off: a deleted container cannot be recovered.');
      add(s.isVersioningEnabled ? 'ok' : 'info', 'Versioning', s.isVersioningEnabled ? 'On: earlier versions of each blob are kept.' : 'Off.');
      if (s.changeFeed && s.changeFeed.enabled) add('info', 'Change feed', 'On.');
    } else add('info', 'Data protection', 'Soft delete and versioning were not read: fetch the Azure Monitor metrics again, or run the configuration check on the Azure monitoring set-up page.');
    return out;
  }
  R.accountChecks = checks;

  // One card with the headroom table and the checklist, for one run or for every evidence run of a scorecard. Null when
  // there is nothing to say (an on-premises target, or no account record and no load).
  // The readiness figures of one run, or of the evidence runs of a scorecard: the account, its targets, the load against
  // them and the configuration checklist. Null when there is nothing to say (an on-premises target, or no account record
  // and no load).
  R.readiness = function (bundles, ctx) {
    ctx = ctx || {};
    bundles = (Array.isArray(bundles) ? bundles : [bundles]).filter(function (b) { return b && b.run; });
    const withAcct = bundles.find(function (b) { return accountOf(b); });
    const acct = accountOf(withAcct), svcB = bundles.find(function (b) { return blobServiceOf(b); });
    const loads = bundles.map(peakLoad).filter(Boolean);
    const has = loads.some(function (L) { return L.rps >= 0 || L.egress >= 0 || L.ingress >= 0 || L.acct; });
    if (!acct && !has) return null;
    const lim = limits(acct);
    const planned = maxOf(bundles.map(function (b) { return n(((b.run.plan || {}).planning || {}).loadMultiplier); }));
    const mult = planned > 0 ? planned : n((ctx.settings || {}).loadMultiplier) > 0 ? n(ctx.settings.loadMultiplier) : 1;
    const rows = has ? headroom(lim, loads, mult) : [];
    const rated = rows.filter(function (r) { return r.pct >= 0; });
    const worst = rated.slice().sort(function (a, b) { return b.pct - a.pct; })[0];
    const x = mult !== 1 ? ' at ' + PL.num(mult, mult % 1 ? 1 : 0) + ' times the test\'s load' : '';
    const prem = lim && lim.premium ? 'Premium account: Azure publishes no fixed request or bandwidth target for it.' : '';
    let lead;
    if (!has) lead = ['info', 'No load figures in this evidence yet: the headroom appears when the run has its ledger, request logs or Azure Monitor metrics.'];
    else if (!acct) lead = ['info', 'The account\'s kind and region are not in this evidence, so its targets are unknown: fetch the Azure Monitor metrics, which read them too.'];
    else if (!rated.length) lead = ['info', prem || 'No measure of this evidence has a published target to compare with.'];
    else lead = [worst.band === 'bad' ? 'bad' : worst.band === 'warn' ? 'warn' : 'ok', (prem ? prem + ' ' : '') + 'Closest to its target: ' + worst.label.toLowerCase() + ', at ' + PL.pct(worst.pct, worst.pct < 10 ? 1 : 0) + ' of it' + x + ' (' + BAND[worst.band].toLowerCase() + ').' +
      (worst.band === 'bad' ? ' Plan for it: spread the load over more blobs or accounts, or ask Azure Support for higher limits.' : worst.band === 'warn' ? ' Keep an eye on it as the load grows.' : '')];
    return {
      acct: acct, lim: lim, loads: loads, has: has, mult: mult, rows: rows, worst: worst, lead: lead, bandText: BAND,
      how: loads.map(function (L) { return L.how; }).filter(Boolean)[0] || 'not measured',
      hotPending: loads.some(function (L) { return L.run.kind === 'capture' && !L.hotKnown; }),
      checks: checks(acct, blobServiceOf(svcB), (withAcct || bundles[0] || {}).run)
    };
  };

  // One card with the headroom table and the checklist.
  R.readinessCard = function (bundles, ctx) {
    const Z = R.readiness(bundles, ctx);
    if (!Z) return null;
    const mult = Z.mult, rows = Z.rows, lim = Z.lim, lead = Z.lead;
    const box = h('div', { class: 'rpt-card rpt-ready' }, h('h3', null, R.ico ? R.ico('gauge', 16) : null, ' Account readiness and scalability headroom'));
    box.appendChild(h('ul', { class: 'rpt-findings' }, h('li', { class: lead[0] }, lead[1])));
    if (rows.length) {
      box.appendChild(R.table([
        { label: 'Measure', value: function (r) { return r.label; }, render: function (r) { return [h('b', null, r.label), r.sub ? h('div', { class: 'rpt-small mono' }, r.sub) : null]; } },
        { label: 'This test (busiest second)', value: function (r) { return r.own; }, render: function (r) { return r.fmt(r.own); }, num: true },
        { label: 'Account, every caller (busiest minute)', value: function (r) { return r.acct; }, render: function (r) { return r.fmt(r.acct); }, num: true },
        { label: mult !== 1 ? 'Projected (\u00d7' + PL.num(mult, mult % 1 ? 1 : 0) + ')' : 'Peak', value: function (r) { return r.projected; }, render: function (r) { return r.fmt(r.projected); }, num: true },
        { label: 'Azure target', value: function (r) { return r.target; }, render: function (r) { return r.targetText; } },
        { label: 'Share of target', value: function (r) { return r.pct; }, render: function (r) { return r.pct >= 0 ? PL.pct(r.pct, r.pct < 10 ? 1 : 0) : '-'; }, num: true },
        { label: 'Headroom', value: function (r) { return r.pct; }, render: function (r) { return h('span', { class: 'rpt-rate ' + (r.band === 'ok' ? 'r-good' : r.band === 'warn' ? 'r-fair' : r.band === 'bad' ? 'r-poor' : 'r-na') }, BAND[r.band]); } }
      ], rows, { compact: true, sortable: false }));
      box.appendChild(h('p', { class: 'rpt-small' }, 'This test: ' + Z.how + '. Account: Azure Monitor\'s busiest minute for every caller, as an average per second (bursts inside the minute are higher). Comfortable below 50% of the target, watch from 50% to 80%, at risk above 80%.' +
        (Z.hotPending ? ' The busiest single blob appears after the capture is analysed again.' : '')));
    }
    if (lim) box.appendChild(h('p', { class: 'rpt-small' }, h('b', null, 'Targets: '), lim.basis + (lim.premium ? '' : ' Defaults: Azure Support can raise the ingress and egress limits on request.')));
    const list = Z.checks;
    if (list.length) box.appendChild(h('ul', { class: 'rpt-checks' }, list.map(function (c) { return h('li', { class: c.tone }, h('b', null, c.label), h('span', null, c.text)); })));
    box.appendChild(h('p', { class: 'rpt-small' }, 'Sources (Microsoft Learn, checked ' + CHECKED + '): ',
      h('a', { href: LEARN.standard, target: '_blank', rel: 'noopener noreferrer' }, 'standard account targets'), ', ',
      h('a', { href: LEARN.blob, target: '_blank', rel: 'noopener noreferrer' }, 'Blob Storage targets'), ', ',
      h('a', { href: LEARN.premium, target: '_blank', rel: 'noopener noreferrer' }, 'premium block blob accounts'), '.'));
    return box;
  };
})(window);
