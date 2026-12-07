// Azure Storage Performance Analyzer - test plan model and the measurement runner.
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace BlobPerfLab
{
    public sealed class WorkItem
    {
        public int index;
        public string op;          // download: the read-only edition only reads existing blobs and files
        public string path;        // file-system file to read (on-premises target)
        public string blob;        // blob name (Azure target)
        public string name;
        public long size = -1;
    }

    public sealed class VuPlan
    {
        public int index;
        public string name;
        public int concurrency = 1;
        public List<WorkItem> items = new List<WorkItem>();
    }

    public sealed class Plan
    {
        public const long MiB = 1024L * 1024L;
        public string name;
        public string testCase;
        public string description;
        public string mode = "files";        // files | iops | latency
        public List<VuPlan> vus = new List<VuPlan>();
        public int iterations = 1;
        public int pauseSec;
        public bool align = true;
        public bool warmup = true;
        public long singleShot = 32 * MiB;
        public long blockSize = 8 * MiB;
        public int blockPar = 4;
        public long rangeThreshold;           // 0 = single GET per blob
        public long rangeSize = 8 * MiB;
        public int rangePar = 4;
        public int retries = 3;
        public int timeoutSec = 300;
        public bool verify = true;
        public bool postVerify = true;
        public string sink = "memory";        // memory | disk
        public string downloadDir;
        public bool preload;
        public string prefix = "perflab";
        public bool flat;                     // transfer layout: blobs keep their names under prefix, downloads keep their names
        public bool overwrite;                // transfer layout: replace existing blobs / local files (default: never)
        public bool cleanup;
        public int durationSec = 30;
        public int objectBytes = 4096;
        public int readPct = 50;
        public int concurrency = 16;
        public int opsCount = 200;
        public int poolSize = 64;
        public string operatorName;
        public string clientLocation;
        public string notes;
        public string customer;
        public string fsCache = "bypass";      // on-premises reads: bypass (unbuffered, from the storage) | use (through the Windows cache)
        public string sweep = "";            // "" | concurrency | blockSize: one iteration per value in sweepValues
        public List<double> sweepValues = new List<double>();
        public Dictionary<string, object> planning;   // linkMbps, migrateTB, loadMultiplier from Settings, for the report's estimates
        public Dictionary<string, object> targets;    // optional acceptance targets from Settings

        public double SweepAt(int it) { return sweep.Length > 0 && it >= 1 && it <= sweepValues.Count ? sweepValues[it - 1] : double.NaN; }
        public int ConcurrencyAt(int it, int fallback) { return sweep == "concurrency" && it >= 1 && it <= sweepValues.Count ? (int)sweepValues[it - 1] : fallback; }
        public long BlockSizeAt(int it) { return sweep == "blockSize" && it >= 1 && it <= sweepValues.Count ? (long)(sweepValues[it - 1] * MiB) : blockSize; }
        public string SweepLabel(int it)
        {
            double v = SweepAt(it);
            if (double.IsNaN(v)) return "";
            if (sweep == "blockSize") return v.ToString("0.##", CultureInfo.InvariantCulture) + " MiB blocks";
            return v.ToString("0", CultureInfo.InvariantCulture) + (mode == "iops" ? " parallel workers" : " parallel transfers");
        }

        static Dictionary<string, object> Positive(Dictionary<string, object> src, params string[] keys)
        {
            if (src == null) return null;
            var r = new Dictionary<string, object>();
            foreach (var k in keys)
            {
                double v = Json.Num(src, k, double.NaN);
                if (!double.IsNaN(v) && !double.IsInfinity(v) && v > 0) r[k] = v;
            }
            return r.Count > 0 ? r : null;
        }

        static string NameOf(string pathOrBlob)
        {
            if (string.IsNullOrEmpty(pathOrBlob)) return "item";
            string s = pathOrBlob.Replace('\\', '/');
            int i = s.LastIndexOf('/');
            return i >= 0 && i < s.Length - 1 ? s.Substring(i + 1) : s;
        }

        static long Clamp(long v, long lo, long hi) { return v < lo ? lo : (v > hi ? hi : v); }
        static int Clamp(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }

        // A destination folder chosen by the user: any characters a blob name allows, '/' separated, with empty,
        // '.' and '..' segments, control characters and trailing dots removed. "" is the container root.
        public static string CleanFolder(string raw)
        {
            var parts = new List<string>();
            foreach (var seg in (raw ?? "").Replace('\\', '/').Split('/'))
            {
                string s = new string(seg.Where(ch => !char.IsControl(ch)).ToArray()).Trim().TrimEnd('.');
                if (s.Length == 0) continue;
                parts.Add(s);
            }
            string r = string.Join("/", parts.ToArray());
            if (r.Length > 700) throw new ArgumentException("The destination folder is too long (at most 700 characters).");
            return r;
        }

        // Blob names: 1-1024 characters, no control characters, no empty segments, no segment ending in '.'.
        public static string CheckBlobName(string name)
        {
            if (string.IsNullOrEmpty(name)) return "Empty blob name.";
            if (name.Length > 1024) return "Blob name longer than 1024 characters: " + name.Substring(0, 60) + "...";
            if (name.Any(char.IsControl)) return "Blob name contains control characters: " + name;
            foreach (var seg in name.Split('/'))
                if (seg.Length == 0 || seg.EndsWith(".", StringComparison.Ordinal)) return "Blob name has an empty segment or a segment ending in '.': " + name;
            return null;
        }

        public static Plan FromJson(Dictionary<string, object> d)
        {
            var p = new Plan();
            p.name = Json.Str(d, "name", "Untitled test");
            p.testCase = Json.Str(d, "testCase", "CUSTOM");
            p.description = Json.Str(d, "description", "");
            p.mode = Json.Str(d, "mode", "files");
            if (p.mode != "files" && p.mode != "iops" && p.mode != "latency") p.mode = "files";
            p.iterations = Clamp(Json.Int(d, "iterations", 1), 1, 50);
            p.pauseSec = Clamp(Json.Int(d, "pauseSec", 0), 0, 3600);
            p.align = Json.Bool(d, "align", true);
            p.warmup = Json.Bool(d, "warmup", true);
            p.singleShot = Clamp((long)(Json.Num(d, "singleShotMiB", 32) * MiB), 0, 5000 * MiB);
            p.blockSize = Clamp((long)(Json.Num(d, "blockMiB", 8) * MiB), 64 * 1024, 1024 * MiB);
            p.blockPar = Clamp(Json.Int(d, "blockParallel", 4), 1, 64);
            p.rangeThreshold = Clamp((long)(Json.Num(d, "rangeThresholdMiB", 0) * MiB), 0, long.MaxValue / 2);
            p.rangeSize = Clamp((long)(Json.Num(d, "rangeMiB", 8) * MiB), MiB, 1024 * MiB);
            p.rangePar = Clamp(Json.Int(d, "rangeParallel", 4), 1, 64);
            p.retries = Clamp(Json.Int(d, "retries", 3), 0, 10);
            p.timeoutSec = Clamp(Json.Int(d, "timeoutSec", 300), 5, 7200);
            p.verify = Json.Bool(d, "verify", true);
            p.postVerify = Json.Bool(d, "postVerify", true);
            p.sink = Json.Str(d, "sink", "memory") == "disk" ? "disk" : "memory";
            p.downloadDir = Json.Str(d, "downloadDir", null);
            p.preload = Json.Bool(d, "preload", false);
            p.flat = Json.Str(d, "layout", "") == "flat";
            p.overwrite = p.flat && Json.Bool(d, "overwrite", false);
            if (p.flat)
            {
                p.prefix = CleanFolder(Json.Str(d, "prefix", ""));
                p.iterations = 1;
            }
            else
            {
                p.prefix = Regex.Replace(Json.Str(d, "prefix", "perflab").Trim('/', ' '), "[^A-Za-z0-9._/-]", "_");
                if (p.prefix.Length == 0) p.prefix = "perflab";
            }
            p.cleanup = Json.Bool(d, "cleanup", false);
            p.durationSec = Clamp(Json.Int(d, "durationSec", 30), 5, 3600);
            p.objectBytes = Clamp((int)(Json.Num(d, "objectKiB", 4) * 1024), 1, 64 * 1024 * 1024);
            p.readPct = Clamp(Json.Int(d, "readPct", 50), 0, 100);
            p.concurrency = Clamp(Json.Int(d, "concurrency", 16), 1, 512);
            p.opsCount = Clamp(Json.Int(d, "opsCount", 200), 1, 100000);
            p.poolSize = Clamp(Json.Int(d, "poolSize", 64), 1, 5000);
            p.operatorName = Json.Str(d, "operator", "");
            p.clientLocation = Json.Str(d, "clientLocation", "");
            p.notes = Json.Str(d, "notes", "");
            p.customer = Json.Str(d, "customer", "");
            p.fsCache = Json.Str(d, "fsCache", "bypass") == "use" ? "use" : "bypass";
            p.planning = Positive(Json.Obj(Json.Get(d, "planning")), "linkMbps", "migrateTB", "loadMultiplier");
            p.targets = Positive(Json.Obj(Json.Get(d, "targets")), "uploadMiBps", "downloadMiBps", "latencyP95Ms", "iopsMin");
            p.sweep = p.flat ? "" : Json.Str(d, "sweep", "");
            if (p.sweep != "concurrency" && p.sweep != "blockSize") p.sweep = "";
            if (p.sweep == "blockSize" && p.mode != "files") throw new ArgumentException("A block size sweep needs file uploads.");
            if (p.sweep == "concurrency" && p.mode == "latency") throw new ArgumentException("The latency test sends one request at a time, so it cannot sweep parallelism.");
            if (p.sweep.Length > 0)
            {
                var sv = Json.Arr(Json.Get(d, "sweepValues"));
                if (sv != null)
                    foreach (var o in sv)
                    {
                        if (!(o is double)) continue;
                        double v = (double)o;
                        if (double.IsNaN(v) || double.IsInfinity(v)) continue;
                        v = p.sweep == "concurrency" ? Math.Round(Math.Max(1, Math.Min(v, p.mode == "iops" ? 512 : 256))) : Math.Max(0.25, Math.Min(v, 1024));
                        if (!p.sweepValues.Contains(v)) p.sweepValues.Add(v);
                    }
                p.sweepValues.Sort();
                if (p.sweepValues.Count > 12) p.sweepValues.RemoveRange(12, p.sweepValues.Count - 12);
                if (p.sweepValues.Count < 2) throw new ArgumentException("A sweep needs at least two different values.");
                p.iterations = p.sweepValues.Count;
                if (p.sweep == "blockSize") p.singleShot = 0;   // every upload uses Put Block, so the block size applies
            }

            int fileIndex = 0;
            var vus = Json.Arr(Json.Get(d, "vus"));
            if (vus != null)
            {
                foreach (var vo in vus)
                {
                    var vd = Json.Obj(vo);
                    if (vd == null) continue;
                    var v = new VuPlan();
                    v.index = p.vus.Count + 1;
                    v.name = Json.Str(vd, "name", "User " + v.index);
                    v.concurrency = Clamp(Json.Int(vd, "concurrency", 1), 1, 256);
                    var items = Json.Arr(Json.Get(vd, "items"));
                    if (items != null)
                    {
                        foreach (var io in items)
                        {
                            var id = Json.Obj(io);
                            if (id == null) continue;
                            var w = new WorkItem();
                            w.index = ++fileIndex;
                            w.op = Json.Str(id, "op", "download");
                            w.path = Json.Str(id, "path", null);
                            w.blob = Json.Str(id, "blob", null);
                            w.size = Json.Long(id, "size", -1);
                            w.name = Json.Str(id, "name", null) ?? NameOf(w.path ?? w.blob);
                            v.items.Add(w);
                        }
                    }
                    p.vus.Add(v);
                    if (p.vus.Count >= 32) break;
                }
            }
            return p;
        }

        // Read-only edition: only plans that read existing blobs or files are accepted.
        public void EnsureReadOnly()
        {
            if (vus.Any(v => v.items.Any(x => x.op != "download")))
                throw new ReadOnlyException("Uploads, writes and round trips are not available. " + ReadOnly.Notice + " Choose existing blobs or files to read.");
            if (cleanup) throw new ReadOnlyException("Clean-up would delete data. " + ReadOnly.Notice);
            if (sink != "memory" || !string.IsNullOrWhiteSpace(downloadDir)) throw new ReadOnlyException("Downloads are measured in memory and never saved. " + ReadOnly.Notice);
            if (sweep == "blockSize") throw new ReadOnlyException("The block size sweep measures uploads. " + ReadOnly.Notice);
            if (mode != "files" && vus.Sum(v => v.items.Count) == 0)
                throw new ArgumentException("Select the blobs (or the files on the share) to read: the " + (mode == "iops" ? "IOPS" : "latency") + " test reads small ranges of them.");
            preload = false;
            postVerify = false;
            overwrite = false;
            readPct = 100;
        }

        public Dictionary<string, object> Describe()
        {
            var d = new Dictionary<string, object>();
            d["readOnly"] = true;
            d["mode"] = mode;
            d["iterations"] = iterations;
            d["pauseSec"] = pauseSec;
            d["alignToMinute"] = align;
            d["warmup"] = warmup;
            d["rangeThresholdMiB"] = rangeThreshold / (double)MiB;
            d["rangeMiB"] = rangeSize / (double)MiB;
            d["rangeParallel"] = rangePar;
            d["retries"] = retries;
            d["timeoutSec"] = timeoutSec;
            d["verifyIntegrity"] = verify;
            d["downloadSink"] = sink;
            if (flat) d["layout"] = "transfer (names kept)";
            d["cleanup"] = false;
            if (mode == "iops") { d["durationSec"] = durationSec; d["objectBytes"] = objectBytes; d["readPct"] = readPct; d["concurrency"] = concurrency; }
            if (mode == "latency") { d["objectBytes"] = objectBytes; d["opsCount"] = opsCount; }
            if (sweep.Length > 0) { d["sweep"] = sweep; d["sweepValues"] = sweepValues; }
            if (planning != null) d["planning"] = planning;
            if (targets != null) d["targets"] = targets;
            var vl = new List<object>();
            foreach (var v in vus)
            {
                var vd = new Dictionary<string, object>();
                vd["index"] = v.index;
                vd["name"] = v.name;
                vd["concurrency"] = v.concurrency;
                vd["items"] = v.items.Count;
                vd["downloads"] = v.items.Count;
                vd["bytes"] = v.items.Sum(x => Math.Max(0, x.size));
                vl.Add(vd);
            }
            d["virtualUsers"] = vl;
            return d;
        }
    }

    public sealed class MinuteBucket
    {
        public string minute;
        public int requests;
        public int errors;
        public long bytesUp;
        public long bytesDown;
        public Dictionary<string, int> byOp = new Dictionary<string, int>();
        public Dictionary<string, int> byPhase = new Dictionary<string, int>();
    }

    public sealed class RunContext
    {
        public string runId;
        public string dir;
        public string crPrefix;
        public Plan plan;
        public TargetInfo target;
        public BlobRest blob;
        public RunClock clock;
        public readonly CancellationTokenSource cts = new CancellationTokenSource();
        public CancellationToken ct { get { return cts.Token; } }
        public volatile string status = "starting";
        public volatile string phase = "prepare";
        public volatile string message = "";
        public volatile int iter;
        public long wireUp, wireDown, opsDone, retries, errors, throttled, bytesDone;
        public int inflight, seq, filesDone, filesFailed, filesTotal;
        public long bytesTotal;
        public readonly object sync = new object();
        public readonly List<FileRecord> files = new List<FileRecord>();
        public readonly List<OpRecord> ops = new List<OpRecord>();
        public readonly List<Sample> samples = new List<Sample>();
        public readonly List<LogLine> log = new List<LogLine>();
        public readonly List<IterationWindow> windows = new List<IterationWindow>();
        public readonly Dictionary<string, List<double>> opMs = new Dictionary<string, List<double>>();
        public readonly Dictionary<string, List<double>> opTtfb = new Dictionary<string, List<double>>();
        public readonly Dictionary<string, int[]> opCounts = new Dictionary<string, int[]>(); // count, failed, retried
        public readonly Dictionary<string, long> opBytes = new Dictionary<string, long>();
        public readonly Dictionary<string, Dictionary<int, double[]>> opSpan = new Dictionary<string, Dictionary<int, double[]>>(); // op -> iteration -> [first t0, last t1]
        public readonly SortedDictionary<long, MinuteBucket> minutes = new SortedDictionary<long, MinuteBucket>();
        public long opsTotal;
        public long measuredOps;
        public long opsTruncated;
        public int maxOps = 100000;
        public ProbeResult probe;
        public string envJson;
        public Dictionary<string, object> azure;
        public SystemSampler sampler;
        public OnPremMonitor onprem;          // Windows performance counters of an on-premises target
        public volatile bool fsCacheFallback; // the storage refused unbuffered reads, so reads went through the Windows cache
        public string startUtc, endUtc, error;
        public readonly List<WorkItem> readSet = new List<WorkItem>();   // blobs or files the small-object modes read
        public readonly List<string> warnings = new List<string>();
        public string runJsonSha256;
        public bool finished;

        public void Log(string level, string msg)
        {
            double t = clock != null ? clock.Ms() : 0;
            var l = new LogLine();
            l.t = t;
            l.utc = clock != null ? clock.IsoAt(t) : Clock.Iso(DateTime.UtcNow);
            l.level = level;
            l.msg = msg;
            lock (sync)
            {
                if (log.Count < 5000) log.Add(l);
            }
            if (level == "warn") lock (sync) { if (warnings.Count < 200) warnings.Add(msg); }
        }

        public void AddOp(OpRecord r, bool isDownload)
        {
            bool measured = r.phase == "measure";
            bool ok = r.status >= 200 && r.status < 300;
            lock (sync)
            {
                opsTotal++;
                if (measured) measuredOps++;
                if (ops.Count < maxOps) ops.Add(r); else opsTruncated++;
                if (measured)
                {
                    List<double> l;
                    if (!opMs.TryGetValue(r.op, out l)) { l = new List<double>(); opMs[r.op] = l; }
                    l.Add(r.ms);
                    if (isDownload && r.tHdr >= 0 && ok)
                    {
                        if (!opTtfb.TryGetValue(r.op, out l)) { l = new List<double>(); opTtfb[r.op] = l; }
                        l.Add(Clock.R3(r.tHdr - r.t0));
                    }
                    int[] cnt;
                    if (!opCounts.TryGetValue(r.op, out cnt)) { cnt = new int[3]; opCounts[r.op] = cnt; }
                    cnt[0]++;
                    if (!ok) cnt[1]++;
                    if (r.attempt > 1) cnt[2]++;
                    long b;
                    opBytes.TryGetValue(r.op, out b);
                    opBytes[r.op] = b + (ok ? r.bytes : 0);
                    Dictionary<int, double[]> spans;
                    if (!opSpan.TryGetValue(r.op, out spans)) { spans = new Dictionary<int, double[]>(); opSpan[r.op] = spans; }
                    double[] span;
                    if (!spans.TryGetValue(r.iter, out span)) spans[r.iter] = new double[] { r.t0, r.t1 };
                    else { if (r.t0 < span[0]) span[0] = r.t0; if (r.t1 > span[1]) span[1] = r.t1; }
                }
                long key = clock.UtcAt(r.t0).Ticks / TimeSpan.TicksPerMinute;
                MinuteBucket mb;
                if (!minutes.TryGetValue(key, out mb))
                {
                    mb = new MinuteBucket();
                    mb.minute = Clock.Iso(new DateTime(key * TimeSpan.TicksPerMinute, DateTimeKind.Utc));
                    minutes[key] = mb;
                }
                mb.requests++;
                if (!ok) mb.errors++;
                if (isDownload) mb.bytesDown += r.bytes; else mb.bytesUp += r.bytes;
                int c;
                mb.byOp.TryGetValue(r.op, out c);
                mb.byOp[r.op] = c + 1;
                mb.byPhase.TryGetValue(r.phase, out c);
                mb.byPhase[r.phase] = c + 1;
            }
            Interlocked.Increment(ref opsDone);
        }

        public void AddFile(FileRecord f)
        {
            lock (sync)
            {
                files.Add(f);
                filesDone++;
                if (!f.ok) filesFailed++;
                else bytesDone += f.bytes;
            }
        }
    }

    public static class Runner
    {
        static readonly Random Jitter = new Random();

        public static async Task RunAsync(RunContext c)
        {
            var samplerCts = new CancellationTokenSource();
            Task samplerTask = null;
            try
            {
                c.startUtc = c.clock.IsoAt(0);
                c.Log("info", "Run " + c.runId + " started: " + c.plan.name + " [" + c.plan.testCase + ", mode " + c.plan.mode + "] against " + Describe(c.target));
                c.phase = "prepare";
                await Prepare(c).ConfigureAwait(false);

                c.phase = "probe";
                c.message = c.target.kind == "fs" ? "Checking the target volume" : "Measuring network path (DNS, TCP, TLS, HTTP round trip) and clock offset (NTP)";
                c.probe = await Probe.RunAsync(c.target, c.blob, c.clock, false, c, c.ct).ConfigureAwait(false);
                c.sampler = new SystemSampler(c.probe != null ? c.probe.localAddress : null);
                if (c.probe != null)
                {
                    c.probe.nicName = c.sampler.NicName;
                    c.probe.nicDescription = c.sampler.NicDescription;
                    c.probe.nicSpeedBps = c.sampler.NicSpeedBps;
                }
                samplerTask = SampleLoop(c, samplerCts.Token);
                if (c.target.kind == "fs") { StartCounters(c); ReserveThreads(c); }

                if (c.plan.warmup && c.plan.mode != "latency")
                {
                    c.phase = "warmup";
                    await Warmup(c).ConfigureAwait(false);
                }

                for (int it = 1; it <= c.plan.iterations; it++)
                {
                    c.ct.ThrowIfCancellationRequested();
                    if (it > 1 && c.plan.pauseSec > 0)
                    {
                        c.phase = "pause";
                        c.message = "Pause of " + c.plan.pauseSec + " s between iterations";
                        await Task.Delay(TimeSpan.FromSeconds(c.plan.pauseSec), c.ct).ConfigureAwait(false);
                    }
                    if (c.plan.align)
                    {
                        c.phase = "align";
                        DateTime now = Clock.UtcNowPrecise();
                        DateTime next = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0, DateTimeKind.Utc).AddMinutes(1);
                        c.message = "Waiting for the UTC minute boundary " + next.ToString("HH:mm:ss", CultureInfo.InvariantCulture) + "Z so iteration " + it + " starts in a clean Azure Monitor 1-minute bucket";
                        double wait = (next - now).TotalMilliseconds;
                        if (wait > 0) await Task.Delay(TimeSpan.FromMilliseconds(wait), c.ct).ConfigureAwait(false);
                    }
                    c.iter = it;
                    c.phase = "measure";
                    string swept = c.plan.SweepLabel(it);
                    c.message = "Iteration " + it + " of " + c.plan.iterations + " running" + (swept.Length > 0 ? " (" + swept + ")" : "");
                    var w = new IterationWindow();
                    w.iter = it;
                    long opsBefore;
                    lock (c.sync) opsBefore = c.measuredOps;
                    w.t0 = c.clock.Ms();
                    w.startUtc = c.clock.IsoAt(w.t0);
                    c.Log("info", "Iteration " + it + " measurement window opened at " + w.startUtc + (swept.Length > 0 ? " (" + swept + ")" : ""));
                    if (c.plan.mode == "iops") await RunIops(c, it).ConfigureAwait(false);
                    else if (c.plan.mode == "latency") await RunLatency(c, it).ConfigureAwait(false);
                    else await RunFiles(c, it).ConfigureAwait(false);
                    w.t1 = c.clock.Ms();
                    w.endUtc = c.clock.IsoAt(w.t1);
                    lock (c.sync)
                    {
                        foreach (var f in c.files) if (f.iter == it) { w.files++; if (f.ok) w.bytes += f.bytes; }
                        w.ops = c.measuredOps - opsBefore;
                        c.windows.Add(w);
                    }
                    c.Log("info", "Iteration " + it + " window closed at " + w.endUtc + " (" + (w.t1 - w.t0).ToString("0.0", CultureInfo.InvariantCulture) + " ms)");
                }
                c.status = "completed";
            }
            catch (OperationCanceledException)
            {
                c.status = "cancelled";
                c.Log("warn", "Run cancelled by operator during phase '" + c.phase + "'");
            }
            catch (Exception ex)
            {
                c.status = "failed";
                c.error = BlobRest.Flatten(ex);
                c.Log("error", "Run failed during phase '" + c.phase + "': " + c.error);
            }

            samplerCts.Cancel();
            if (samplerTask != null)
            {
                try { await samplerTask.ConfigureAwait(false); }
                catch { }
            }
            if (c.onprem != null)
            {
                try { c.onprem.Stop(); }
                catch { }
                if (c.onprem.error != null) c.Log("warn", c.onprem.error);
            }
            c.endUtc = c.clock.IsoAt(c.clock.Ms());
            c.phase = "done";
            c.message = "Run " + c.status;
            c.Log("info", "Run " + c.status + " at " + c.endUtc);
        }

        public static string Describe(TargetInfo t)
        {
            if (t == null) return "(none)";
            if (t.kind == "fs") return (t.fsInfo != null ? t.fsInfo.Noun() + " " : "file system path ") + t.fsPath;
            return "Azure Blob " + t.accountName + "/" + t.container + " (" + t.authMode + ")";
        }

        // On-premises storage: the Windows performance counters of the volume or share, every 0.5 s for the whole run.
        static void StartCounters(RunContext c)
        {
            var info = c.probe != null ? c.probe.fsInfo : null;
            if (info == null) return;
            c.target.fsInfo = info;
            try
            {
                var mon = new OnPremMonitor(info, c.clock, 500, false);
                mon.Start();
                c.onprem = mon;
                var sets = mon.Counters().Where(d => d.set != null).Select(d => d.set).Distinct().ToArray();
                c.Log("info", "Recording Windows performance counters every 0.5 s for the " + info.Noun() + ": " + string.Join(", ", sets));
            }
            catch (Exception ex) { c.Log("warn", "Windows performance counters could not be recorded: " + BlobRest.Flatten(ex)); }
            c.Log("info", c.plan.fsCache == "use"
                ? "Reads go through the Windows file cache (as chosen): data read before can come from memory instead of the storage."
                : "Reads bypass the Windows file cache (unbuffered, 4 KiB aligned), so the data comes from the storage itself.");
        }

        // Synchronous unbuffered reads (older runtimes, see AsyncUnbuffered) take a pool thread each while they run. The
        // pool adds threads beyond its minimum only slowly, which would hold back a test with more parallel reads than
        // that, so the minimum is raised to the run's parallelism (up to 512 IOPS workers) before it starts; .NET
        // Framework then makes threads at once, as they are needed.
        static void ReserveThreads(RunContext c)
        {
            var p = c.plan;
            if (AsyncUnbuffered || p.fsCache == "use") return;
            int top = p.sweep == "concurrency" && p.sweepValues.Count > 0 ? (int)p.sweepValues.Max() : 0;
            int n = 1;
            if (p.mode == "iops") n = top > 0 ? top : p.concurrency;
            else if (p.mode != "latency") foreach (var v in p.vus) n += top > 0 ? top : v.concurrency;
            int need = Math.Min(n + 64, IntPtr.Size == 8 ? 1100 : 320);
            int w, io;
            ThreadPool.GetMinThreads(out w, out io);
            if (w < need) ThreadPool.SetMinThreads(need, io);
        }

        static async Task SampleLoop(RunContext c, CancellationToken token)
        {
            while (!token.IsCancellationRequested)
            {
                TakeSample(c);
                try { await Task.Delay(250, token).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
            }
            TakeSample(c);
        }

        static void TakeSample(RunContext c)
        {
            var s = new Sample();
            s.t = c.clock.Ms();
            s.up = Interlocked.Read(ref c.wireUp);
            s.down = Interlocked.Read(ref c.wireDown);
            s.inflight = Volatile.Read(ref c.inflight);
            s.files = Volatile.Read(ref c.filesDone);
            s.ops = Interlocked.Read(ref c.opsDone);
            double cpu, proc;
            long tx, rx;
            c.sampler.Sample(out cpu, out proc, out tx, out rx);
            s.cpu = cpu;
            s.proc = proc;
            s.nicTx = tx;
            s.nicRx = rx;
            lock (c.sync) { if (c.samples.Count < 40000) c.samples.Add(s); }
        }

        // ---------------- Preparation: sizes of the chosen blobs and files; nothing is created ----------------
        static async Task Prepare(RunContext c)
        {
            var p = c.plan;
            if (c.target.kind == "fs" && p.flat) throw new ArgumentException("Transfers need an Azure Blob target.");
            var all = p.vus.SelectMany(v => v.items).ToList();
            int done = 0;
            foreach (var w in all)
            {
                c.ct.ThrowIfCancellationRequested();
                done++;
                if (c.target.kind == "fs")
                {
                    if (string.IsNullOrEmpty(w.path) || !File.Exists(w.path)) throw new FileNotFoundException("File not found: " + w.path);
                    w.size = new FileInfo(w.path).Length;
                }
                else
                {
                    if (string.IsNullOrEmpty(w.blob)) throw new ArgumentException("Item " + w.index + " has no blob name.");
                    if (w.size < 0)
                    {
                        c.message = "Reading the size of blob " + done + " of " + all.Count + " (Get Blob Properties; not timed)";
                        var o = await SimpleOp(c, "GetBlobProperties", w.blob, "prepare", (crid) => c.blob.HeadBlobRequest(w.blob, crid)).ConfigureAwait(false);
                        if (!o.Ok) throw new InvalidOperationException("Cannot read properties of blob " + w.blob + ": " + o.Error);
                        w.size = o.ContentLength;
                    }
                }
            }
            if (p.mode == "files")
            {
                c.filesTotal = all.Count * p.iterations;
                c.bytesTotal = all.Sum(w => Math.Max(0, w.size)) * p.iterations;
                c.Log("info", "Prepared " + all.Count + " item(s) to read (" + c.filesTotal + " transfers over " + p.iterations + " iteration(s), " + c.bytesTotal + " bytes).");
                return;
            }
            foreach (var w in all) if (w.size > 0) c.readSet.Add(w);
            if (c.readSet.Count < all.Count) c.Log("warn", (all.Count - c.readSet.Count) + " empty object(s) left out: there is nothing to read in them.");
            if (c.readSet.Count == 0) throw new InvalidOperationException("All chosen objects are empty; choose blobs or files that hold data.");
            c.Log("info", "Prepared " + p.mode + " test: reads of up to " + p.objectBytes + " bytes from " + c.readSet.Count + " existing object(s).");
        }

        // ---------------- Warm-up ----------------
        static async Task Warmup(RunContext c)
        {
            int n = 1;
            int top = c.plan.sweep == "concurrency" ? (int)c.plan.sweepValues.Max() : 0;
            if (c.plan.mode == "iops") n = top > 0 ? top : c.plan.concurrency;
            else foreach (var v in c.plan.vus) n += (top > 0 ? top : v.concurrency) * (c.plan.rangeThreshold > 0 ? c.plan.rangePar : 1);
            n = Math.Max(1, Math.Min(n, 64));
            c.message = "Warming up " + n + " connection(s) so TCP/TLS set-up is not inside the measurement window";
            if (c.target.kind == "fs")
            {
                await Task.Run(() => { Directory.Exists(c.target.fsPath); }).ConfigureAwait(false);
                return;
            }
            var tasks = new List<Task>();
            for (int i = 0; i < n; i++)
            {
                tasks.Add(SimpleOp(c, "ListBlobs", "(warm-up)", "warmup", (crid) => c.blob.ListRequest((c.plan.prefix.Length > 0 ? c.plan.prefix + "/" : "") + c.runId + "/", null, 1, false, crid)));
            }
            await Task.WhenAll(tasks).ConfigureAwait(false);
            c.Log("info", "Warm-up complete: " + n + " parallel request(s) issued before the measurement window.");
        }

        // One request without retries, recorded in the ledger with the given phase.
        public static async Task<HttpOutcome> SimpleOp(RunContext c, string op, string name, string phase, Func<string, HttpRequestMessage> build)
        {
            int seq = Interlocked.Increment(ref c.seq);
            string crid = c.crPrefix + "-" + seq.ToString("D7", CultureInfo.InvariantCulture);
            var req = build(crid);
            Interlocked.Increment(ref c.inflight);
            HttpOutcome o;
            try
            {
                o = await c.blob.SendAsync(req, null, c.clock, c.ct, c.plan.timeoutSec * 1000, n => Interlocked.Add(ref c.wireDown, n)).ConfigureAwait(false);
            }
            finally { Interlocked.Decrement(ref c.inflight); }
            c.AddOp(Rec(seq, phase, c.iter, 0, -1, op, name, o.Bytes, 0, o, 1, crid), true);
            return o;
        }

        static OpRecord Rec(int seq, string phase, int iter, int vu, int file, string op, string name, long bytes, long offset, HttpOutcome o, int attempt, string crid)
        {
            var r = new OpRecord();
            r.seq = seq;
            r.phase = phase;
            r.iter = iter;
            r.vu = vu;
            r.file = file;
            r.op = op;
            r.name = name;
            r.bytes = bytes;
            r.offset = offset;
            r.t0 = o.T0;
            r.tSent = o.TSent;
            r.tHdr = o.THdr;
            r.t1 = o.T1;
            r.ms = Clock.R3(o.T1 - o.T0);
            r.status = o.Status;
            r.code = o.Code;
            r.err = o.Ok ? null : o.Error;
            r.attempt = attempt;
            r.crid = crid;
            r.rid = o.RequestId;
            r.date = o.Date;
            return r;
        }

        // Issues a request with bounded exponential back-off; every attempt is a separate ledger row.
        static async Task<HttpOutcome> WithRetry(RunContext c, FileRecord fr, int vuIndex, string op, string name, long bytes, long offset, bool isDownload,
            Func<string, Task<HttpOutcome>> send)
        {
            HttpOutcome last = null;
            for (int attempt = 1; attempt <= c.plan.retries + 1; attempt++)
            {
                c.ct.ThrowIfCancellationRequested();
                int seq = Interlocked.Increment(ref c.seq);
                string crid = c.crPrefix + "-" + seq.ToString("D7", CultureInfo.InvariantCulture);
                Interlocked.Increment(ref c.inflight);
                HttpOutcome o;
                try { o = await send(crid).ConfigureAwait(false); }
                finally { Interlocked.Decrement(ref c.inflight); }
                var r = Rec(seq, c.phase == "measure" ? "measure" : c.phase, c.iter, vuIndex, fr != null ? fr.index : -1, op, name,
                    isDownload ? o.Bytes : bytes, offset, o, attempt, crid);
                c.AddOp(r, isDownload);
                if (fr != null) Interlocked.Increment(ref fr.requests);
                last = o;
                if (o.Ok) return o;
                if (o.Cancelled) throw new OperationCanceledException();
                if (o.Throttled) Interlocked.Increment(ref c.throttled);
                if (!o.Transient || attempt > c.plan.retries) break;
                if (fr != null) Interlocked.Increment(ref fr.retries);
                Interlocked.Increment(ref c.retries);
                int backoff;
                lock (Jitter) backoff = (int)Math.Min(30000, 500 * Math.Pow(2, attempt - 1)) + Jitter.Next(0, 250);
                c.Log("warn", op + " " + name + " attempt " + attempt + " failed (" + o.Error + "); retrying in " + backoff + " ms");
                await Task.Delay(backoff, c.ct).ConfigureAwait(false);
            }
            Interlocked.Increment(ref c.errors);
            return last;
        }

        // ---------------- File transfers (downloads of existing blobs, reads of existing files) ----------------
        static async Task RunFiles(RunContext c, int it)
        {
            var tasks = new List<Task>();
            foreach (var vu in c.plan.vus) tasks.Add(RunVu(c, vu, it));
            await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        static async Task RunVu(RunContext c, VuPlan vu, int it)
        {
            var queue = new ConcurrentQueue<WorkItem>(vu.items);
            int workers = Math.Max(1, Math.Min(c.plan.ConcurrencyAt(it, vu.concurrency), vu.items.Count));
            var tasks = new Task[workers];
            for (int i = 0; i < workers; i++)
            {
                tasks[i] = Task.Run(async () =>
                {
                    WorkItem item;
                    while (!c.ct.IsCancellationRequested && queue.TryDequeue(out item))
                        await TransferDown(c, vu, item, it, c.target.kind == "fs" ? item.path : item.blob).ConfigureAwait(false);
                });
            }
            await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        static FileRecord NewFile(RunContext c, VuPlan vu, WorkItem w, int it, string direction)
        {
            var f = new FileRecord();
            f.index = w.index;
            f.iter = it;
            f.vu = vu.index;
            f.vuName = vu.name;
            f.direction = direction;
            f.name = w.name;
            f.bytes = Math.Max(0, w.size);
            return f;
        }

        static void Finish(RunContext c, FileRecord f, bool ok, string error)
        {
            f.t1 = c.clock.Ms();
            f.ms = Clock.R3(f.t1 - f.t0);
            f.ok = ok;
            if (!ok && f.error == null) f.error = error ?? "failed";
            f.mibps = ok && f.ms > 0 ? Math.Round(f.bytes / (double)Plan.MiB / (f.ms / 1000.0), 3) : 0;
            f.startUtc = c.clock.IsoAt(f.t0);
            f.endUtc = c.clock.IsoAt(f.t1);
            c.AddFile(f);
        }

        static async Task<FileRecord> TransferDown(RunContext c, VuPlan vu, WorkItem w, int it, string source)
        {
            if (c.target.kind == "fs") return await FsRead(c, vu, w, it, source).ConfigureAwait(false);
            var p = c.plan;
            var f = NewFile(c, vu, w, it, "download");
            f.source = source;
            int timeout = p.timeoutSec * 1000;
            f.dest = "(memory, discarded after hashing)";
            bool ok;
            string err = null;
            f.t0 = c.clock.Ms();
            try
            {
                if (p.rangeThreshold > 0 && w.size > p.rangeThreshold)
                {
                    int ranges = (int)((w.size + p.rangeSize - 1) / p.rangeSize);
                    f.mode = ranges + " x ranged Get Blob (" + (p.rangeSize / (double)Plan.MiB).ToString("0.##", CultureInfo.InvariantCulture) + " MiB, " + p.rangePar + " parallel)";
                    var sem = new SemaphoreSlim(p.rangePar);
                    var rtasks = new Task<HttpOutcome>[ranges];
                    for (int r = 0; r < ranges; r++)
                    {
                        long off = (long)r * p.rangeSize;
                        long len = Math.Min(p.rangeSize, w.size - off);
                        rtasks[r] = Task.Run(async () =>
                        {
                            await sem.WaitAsync(c.ct).ConfigureAwait(false);
                            try
                            {
                                return await WithRetry(c, f, vu.index, "GetBlobRange", source, len, off, true, async (crid) =>
                                {
                                    using (var sink = new StreamSink(false))
                                    {
                                        var o = await c.blob.SendAsync(c.blob.GetBlobRequest(source, crid, off, len), sink, c.clock, c.ct, timeout,
                                            n => Interlocked.Add(ref c.wireDown, n)).ConfigureAwait(false);
                                        sink.Complete();
                                        if (o.Ok && o.Bytes != len) { o.Status = 0; o.Error = "short range read: " + o.Bytes + " of " + len + " bytes"; o.Transient = true; }
                                        return o;
                                    }
                                }).ConfigureAwait(false);
                            }
                            finally { sem.Release(); }
                        });
                    }
                    var results = await Task.WhenAll(rtasks).ConfigureAwait(false);
                    var bad = results.FirstOrDefault(x => !x.Ok);
                    ok = bad == null;
                    if (!ok) err = bad.Error;
                    else
                    {
                        f.tFirst = results.Min(x => x.THdr);
                        f.rid = results[0].RequestId;
                        f.etag = results[0].ETag;
                        f.remoteSha256 = results[0].MetaSha256;
                    }
                    f.integrity = "not-checked (parallel ranges)";
                }
                else
                {
                    f.mode = "single Get Blob";
                    string sha = null;
                    var o = await WithRetry(c, f, vu.index, "GetBlob", source, w.size, 0, true, async (crid) =>
                    {
                        using (var sink = new StreamSink(p.verify))
                        {
                            var res = await c.blob.SendAsync(c.blob.GetBlobRequest(source, crid, 0, 0), sink, c.clock, c.ct, timeout,
                                n => Interlocked.Add(ref c.wireDown, n)).ConfigureAwait(false);
                            sink.Complete();
                            if (res.Ok && res.ContentLength >= 0 && res.Bytes != res.ContentLength)
                            {
                                res.Status = 0;
                                res.Error = "connection closed early: " + res.Bytes + " of " + res.ContentLength + " bytes";
                                res.Transient = true;
                            }
                            if (res.Ok) sha = sink.Sha256;
                            return res;
                        }
                    }).ConfigureAwait(false);
                    ok = o.Ok;
                    err = o.Error;
                    if (ok)
                    {
                        f.bytes = o.Bytes;
                        f.tFirst = o.THdr;
                        f.rid = o.RequestId;
                        f.etag = o.ETag;
                        f.lastModified = o.LastModified;
                        f.remoteSha256 = o.MetaSha256;
                        f.sha256 = sha;
                        if (!p.verify) f.integrity = "not-checked";
                        else if (string.IsNullOrEmpty(o.MetaSha256)) f.integrity = "hashed (no reference SHA-256 on blob)";
                        else if (string.Equals(o.MetaSha256, sha, StringComparison.OrdinalIgnoreCase)) f.integrity = "verified (SHA-256 matches the blob's sha256 metadata)";
                        else f.integrity = "mismatch (SHA-256 differs)";
                    }
                }
            }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { ok = false; err = BlobRest.Flatten(ex); }
            Finish(c, f, ok, err);
            return f;
        }

        // ---------------- File-system (on-premises storage): existing files are read, never written ----------------
        // Unbuffered reads (FILE_FLAG_NO_BUFFERING) skip the Windows file cache, so every byte comes from the storage,
        // as with Azure, where nothing is cached on the client. They need sector-aligned offsets, lengths and memory.
        // .NET 6 and later (PowerShell 7.2+) read asynchronously: FileStream asks for whole sectors and Windows returns
        // what the file holds. Older runtimes (.NET Framework, so Windows PowerShell 5.1) cut an asynchronous read that
        // passes the end of the file down to the bytes left, which are then not whole sectors and are refused; there the
        // reads are synchronous, on a pool thread whose minimum the run raises to its parallelism (ReserveThreads).
        const FileOptions NoBuffering = (FileOptions)0x20000000;
        const int Sector = 4096;
        static readonly bool AsyncUnbuffered = Environment.Version.Major >= 6;

        sealed class AlignedBuffer : IDisposable
        {
            public readonly byte[] Buf;
            public readonly int Offset;
            System.Runtime.InteropServices.GCHandle pin;

            public AlignedBuffer(int size)
            {
                Buf = new byte[size + Sector];
                pin = System.Runtime.InteropServices.GCHandle.Alloc(Buf, System.Runtime.InteropServices.GCHandleType.Pinned);
                long a = pin.AddrOfPinnedObject().ToInt64();
                Offset = (int)((Sector - a % Sector) % Sector);
            }

            public void Dispose() { if (pin.IsAllocated) pin.Free(); }
        }

        static bool Unbuffered(RunContext c) { return c.plan.fsCache != "use" && !c.fsCacheFallback; }

        // Counts n bytes just read unbuffered. False when a short read before the end (the file changed) left the
        // position off a sector: the rest is then read through the cache.
        static bool Took(RunContext c, StreamSink sink, AlignedBuffer ab, int n, HttpOutcome o, long length)
        {
            if (o.THdr < 0) o.THdr = c.clock.Ms();
            sink.Write(ab.Buf, ab.Offset, n);
            o.Bytes += n;
            Interlocked.Add(ref c.wireDown, n);
            return o.Bytes >= length || o.Bytes % Sector == 0;
        }

        static void SmallTook(RunContext c, HttpOutcome o, int n, long length)
        {
            if (n <= 0) return;
            o.THdr = c.clock.Ms();
            o.Bytes = Math.Min(n, length);
        }

        // ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, ERROR_INVALID_FUNCTION: the file system does not do unbuffered reads.
        static bool RefusesUnbuffered(Exception ex)
        {
            int hr = ex.HResult;
            return ex is ArgumentException || ex is NotSupportedException || hr == unchecked((int)0x80070057) || hr == unchecked((int)0x80070032) || hr == unchecked((int)0x80070001);
        }

        static void CacheFallback(RunContext c, Exception ex)
        {
            lock (c.sync)
            {
                if (c.fsCacheFallback) return;
                c.fsCacheFallback = true;
            }
            c.Log("warn", "This storage does not accept unbuffered reads (" + BlobRest.Flatten(ex) + "), so the test reads through the Windows file cache: data read before can come from memory instead of the storage.");
        }

        static async Task<string> ReadWhole(RunContext c, string source, HttpOutcome o, bool direct)
        {
            const int chunk = 1 << 20;
            using (var sink = new StreamSink(c.plan.verify))
            {
                long tail = -1;
                if (direct && AsyncUnbuffered)
                {
                    using (var ab = new AlignedBuffer(chunk))
                    using (var src = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1, FileOptions.Asynchronous | FileOptions.SequentialScan | NoBuffering))
                    {
                        long length = src.Length;
                        while (o.Bytes < length)
                        {
                            int n = await src.ReadAsync(ab.Buf, ab.Offset, chunk, c.ct).ConfigureAwait(false);
                            if (n <= 0) break;
                            if (!Took(c, sink, ab, n, o, length)) { tail = o.Bytes; break; }
                        }
                    }
                }
                else if (direct)
                {
                    await Task.Run(() =>
                    {
                        using (var ab = new AlignedBuffer(chunk))
                        using (var src = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1, FileOptions.SequentialScan | NoBuffering))
                        {
                            long length = src.Length;
                            while (o.Bytes < length)
                            {
                                c.ct.ThrowIfCancellationRequested();
                                int n = src.Read(ab.Buf, ab.Offset, chunk);
                                if (n <= 0) break;
                                if (!Took(c, sink, ab, n, o, length)) { tail = o.Bytes; break; }
                            }
                        }
                    }, c.ct).ConfigureAwait(false);
                }
                if (!direct || tail >= 0)
                {
                    var buf = new byte[chunk];
                    using (var src = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, chunk, FileOptions.Asynchronous | FileOptions.SequentialScan))
                    {
                        if (tail > 0) src.Position = tail;
                        int n;
                        while ((n = await src.ReadAsync(buf, 0, buf.Length, c.ct).ConfigureAwait(false)) > 0)
                        {
                            if (o.THdr < 0) o.THdr = c.clock.Ms();
                            sink.Write(buf, 0, n);
                            o.Bytes += n;
                            Interlocked.Add(ref c.wireDown, n);
                        }
                    }
                }
                sink.Complete();
                return sink.Sha256;
            }
        }

        static async Task<FileRecord> FsRead(RunContext c, VuPlan vu, WorkItem w, int it, string source)
        {
            var f = NewFile(c, vu, w, it, "read");
            f.source = source;
            f.dest = "(memory, discarded after hashing)";
            bool direct = Unbuffered(c);
            int seq = Interlocked.Increment(ref c.seq);
            var o = new HttpOutcome();
            Interlocked.Increment(ref c.inflight);
            f.t0 = c.clock.Ms();
            o.T0 = f.t0;
            string sha = null;
            try
            {
                Exception refused = null;
                try { sha = await ReadWhole(c, source, o, direct).ConfigureAwait(false); }
                catch (OperationCanceledException) { throw; }
                catch (Exception ex)
                {
                    if (!direct || o.Bytes > 0 || !RefusesUnbuffered(ex)) throw;
                    refused = ex;
                }
                if (refused != null)
                {
                    CacheFallback(c, refused);
                    direct = false;
                    sha = await ReadWhole(c, source, o, false).ConfigureAwait(false);
                }
                o.Status = 200;
            }
            catch (OperationCanceledException) { Interlocked.Decrement(ref c.inflight); throw; }
            catch (Exception ex) { o.Status = 0; o.Error = BlobRest.Flatten(ex); }
            f.mode = direct ? "sequential read, unbuffered (Windows cache bypassed)" : "sequential read (through the Windows cache)";
            o.T1 = c.clock.Ms();
            Interlocked.Decrement(ref c.inflight);
            c.AddOp(Rec(seq, "measure", it, vu.index, w.index, "FsRead", source, o.Bytes, 0, o, 1, null), true);
            f.requests = 1;
            f.bytes = o.Bytes;
            f.tFirst = o.THdr;
            f.sha256 = sha;
            f.integrity = o.Ok ? (c.plan.verify ? "hashed (SHA-256 of bytes read)" : "not-checked") : "not-checked";
            Finish(c, f, o.Ok, o.Error);
            return f;
        }

        // ---------------- Small-object modes: small reads from the blobs or files the user chose ----------------
        static async Task RunIops(RunContext c, int it)
        {
            var p = c.plan;
            double end = c.clock.Ms() + p.durationSec * 1000.0;
            int workers = p.ConcurrencyAt(it, p.concurrency);
            var tasks = new Task[workers];
            for (int wi = 0; wi < workers; wi++)
            {
                int worker = wi;
                tasks[wi] = Task.Run(async () =>
                {
                    var rnd = new Random(unchecked(Environment.TickCount * 31 + worker * 7919 + it));
                    while (!c.ct.IsCancellationRequested && c.clock.Ms() < end)
                        await SmallRead(c, c.readSet[rnd.Next(c.readSet.Count)], worker + 1, rnd).ConfigureAwait(false);
                });
            }
            await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        // One request at a time: first the properties (a metadata round trip), then a small read of the same objects.
        static async Task RunLatency(RunContext c, int it)
        {
            var p = c.plan;
            var rnd = new Random(unchecked(Environment.TickCount + it));
            for (int i = 0; i < p.opsCount && !c.ct.IsCancellationRequested; i++) await SmallProperties(c, c.readSet[i % c.readSet.Count], 1).ConfigureAwait(false);
            for (int i = 0; i < p.opsCount && !c.ct.IsCancellationRequested; i++) await SmallRead(c, c.readSet[i % c.readSet.Count], 1, rnd).ConfigureAwait(false);
        }

        // A 4 KiB aligned offset with room for one object of the configured size (0 for small objects).
        static long RandomOffset(long size, long length, Random rnd)
        {
            long slots = (size - length) / 4096;
            if (slots <= 0) return 0;
            double r;
            lock (rnd) r = rnd.NextDouble();
            return Math.Min(slots, (long)(r * (slots + 1))) * 4096;
        }

        static async Task SmallRead(RunContext c, WorkItem w, int worker, Random rnd)
        {
            long len = Math.Min(c.plan.objectBytes, w.size);
            long off = RandomOffset(w.size, len, rnd);
            if (c.target.kind == "fs") { await FsSmall(c, "FsRead", w.path, worker, off, len).ConfigureAwait(false); return; }
            await WithRetry(c, null, worker, "GetBlob", w.blob, len, off, true, async (crid) =>
            {
                using (var sink = new StreamSink(false))
                {
                    return await c.blob.SendAsync(c.blob.GetBlobRequest(w.blob, crid, off, len), sink, c.clock, c.ct, c.plan.timeoutSec * 1000,
                        x => Interlocked.Add(ref c.wireDown, x)).ConfigureAwait(false);
                }
            }).ConfigureAwait(false);
        }

        static async Task SmallProperties(RunContext c, WorkItem w, int worker)
        {
            if (c.target.kind == "fs") { await FsSmall(c, "FsGetAttributes", w.path, worker, 0, 0).ConfigureAwait(false); return; }
            await WithRetry(c, null, worker, "GetBlobProperties", w.blob, 0, 0, true, (crid) =>
                c.blob.SendAsync(c.blob.HeadBlobRequest(w.blob, crid), null, c.clock, c.ct, c.plan.timeoutSec * 1000, null)).ConfigureAwait(false);
        }

        // One small read at a 4 KiB aligned offset. Unbuffered, the length asked of the storage is rounded up to whole
        // sectors (a file that ends sooner returns what it holds); the bytes counted are the object size.
        static async Task SmallReadOnce(RunContext c, string path, long offset, long length, HttpOutcome o, bool direct)
        {
            if (direct)
            {
                int alen = (int)((length + Sector - 1) / Sector * Sector);
                if (AsyncUnbuffered)
                {
                    using (var ab = new AlignedBuffer(alen))
                    using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1, FileOptions.Asynchronous | FileOptions.RandomAccess | NoBuffering))
                    {
                        fs.Position = offset;
                        SmallTook(c, o, await fs.ReadAsync(ab.Buf, ab.Offset, alen, c.ct).ConfigureAwait(false), length);
                    }
                    return;
                }
                await Task.Run(() =>
                {
                    using (var ab = new AlignedBuffer(alen))
                    using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1, FileOptions.RandomAccess | NoBuffering))
                    {
                        fs.Position = offset;
                        SmallTook(c, o, fs.Read(ab.Buf, ab.Offset, alen), length);
                    }
                }, c.ct).ConfigureAwait(false);
                return;
            }
            var buf = new byte[length];
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 4096, FileOptions.Asynchronous | FileOptions.RandomAccess))
            {
                fs.Position = offset;
                int n;
                while (o.Bytes < length && (n = await fs.ReadAsync(buf, (int)o.Bytes, (int)(length - o.Bytes), c.ct).ConfigureAwait(false)) > 0)
                {
                    if (o.THdr < 0) o.THdr = c.clock.Ms();
                    o.Bytes += n;
                }
            }
        }

        // length 0: read the file's attributes only (a metadata round trip on a share).
        static async Task<bool> FsSmall(RunContext c, string op, string path, int worker, long offset, long length)
        {
            int seq = Interlocked.Increment(ref c.seq);
            var o = new HttpOutcome();
            Interlocked.Increment(ref c.inflight);
            o.T0 = c.clock.Ms();
            try
            {
                if (length <= 0)
                {
                    await Task.Run(() => { var fi = new FileInfo(path); fi.Refresh(); if (!fi.Exists) throw new FileNotFoundException("File not found: " + path); }).ConfigureAwait(false);
                    o.THdr = c.clock.Ms();
                }
                else
                {
                    bool direct = Unbuffered(c);
                    Exception refused = null;
                    try { await SmallReadOnce(c, path, offset, length, o, direct).ConfigureAwait(false); }
                    catch (OperationCanceledException) { throw; }
                    catch (Exception ex)
                    {
                        if (!direct || o.Bytes > 0 || !RefusesUnbuffered(ex)) throw;
                        refused = ex;
                    }
                    if (refused != null)
                    {
                        CacheFallback(c, refused);
                        await SmallReadOnce(c, path, offset, length, o, false).ConfigureAwait(false);
                    }
                    Interlocked.Add(ref c.wireDown, o.Bytes);
                }
                o.Status = 200;
            }
            catch (OperationCanceledException) { Interlocked.Decrement(ref c.inflight); throw; }
            catch (Exception ex) { o.Status = 0; o.Error = BlobRest.Flatten(ex); }
            o.T1 = c.clock.Ms();
            Interlocked.Decrement(ref c.inflight);
            c.AddOp(Rec(seq, c.phase == "measure" ? "measure" : c.phase, c.iter, worker, -1, op, path, o.Bytes, offset, o, 1, null), true);
            if (!o.Ok) Interlocked.Increment(ref c.errors);
            return o.Ok;
        }

        // ---------------- Statistics ----------------
        public static Stats ComputeStats(RunContext c)
        {
            var s = new Stats();
            List<FileRecord> files;
            List<Sample> samples;
            List<IterationWindow> windows;
            lock (c.sync)
            {
                files = c.files.ToList();
                samples = c.samples.ToList();
                windows = c.windows.ToList();
            }
            s.files = files.Count;
            s.filesOk = files.Count(f => f.ok);
            s.filesFailed = s.files - s.filesOk;
            s.bytes = files.Where(f => f.ok).Sum(f => f.bytes);
            s.windowMs = Clock.R3(windows.Sum(w => w.t1 - w.t0));
            s.integrityVerified = files.Count(f => f.integrity != null && f.integrity.StartsWith("verified", StringComparison.Ordinal));
            s.integrityMismatch = files.Count(f => f.integrity != null && (f.integrity.StartsWith("mismatch", StringComparison.Ordinal) || f.integrity == "missing"));
            lock (c.sync)
            {
                foreach (var kv in c.opCounts)
                {
                    s.requests += kv.Value[0];
                    s.requestErrors += kv.Value[1];
                }
                foreach (var kv in c.opMs)
                {
                    var os = new OpStats();
                    os.op = kv.Key;
                    int[] cnt = c.opCounts[kv.Key];
                    os.count = cnt[0];
                    os.failed = cnt[1];
                    os.retried = cnt[2];
                    long b;
                    c.opBytes.TryGetValue(kv.Key, out b);
                    os.bytes = b;
                    Dictionary<int, double[]> spans;
                    double activeMs = 0;
                    if (c.opSpan.TryGetValue(kv.Key, out spans)) foreach (var sp in spans.Values) activeMs += Math.Max(0, sp[1] - sp[0]);
                    os.activeMs = Clock.R3(activeMs);
                    os.perSec = activeMs > 0 ? Math.Round(os.count / (activeMs / 1000.0), 2) : (s.windowMs > 0 ? Math.Round(os.count / (s.windowMs / 1000.0), 2) : 0);
                    os.ms = Dist.Of(kv.Value);
                    List<double> tt;
                    if (c.opTtfb.TryGetValue(kv.Key, out tt)) os.ttfbMs = Dist.Of(tt);
                    s.operations.Add(os);
                }
            }
            s.retries = Interlocked.Read(ref c.retries);
            s.throttled = Interlocked.Read(ref c.throttled);
            s.opsPerSec = s.windowMs > 0 ? Math.Round(s.requests / (s.windowMs / 1000.0), 2) : 0;

            if (c.plan.mode != "files" && s.bytes == 0)
            {
                lock (c.sync) s.bytes = c.opBytes.Values.Sum();
            }
            s.mibps = s.windowMs > 0 ? Math.Round(s.bytes / (double)Plan.MiB / (s.windowMs / 1000.0), 3) : 0;
            s.mbps = s.windowMs > 0 ? Math.Round(s.bytes * 8.0 / 1e6 / (s.windowMs / 1000.0), 3) : 0;

            foreach (var dir in files.Select(f => f.direction).Distinct())
            {
                var df = files.Where(f => f.direction == dir).ToList();
                var ds = new DirStats();
                ds.direction = dir;
                ds.files = df.Count;
                ds.ok = df.Count(f => f.ok);
                ds.failed = ds.files - ds.ok;
                ds.bytes = df.Where(f => f.ok).Sum(f => f.bytes);
                double win = 0;
                foreach (var g in df.GroupBy(f => f.iter)) win += g.Max(f => f.t1) - g.Min(f => f.t0);
                ds.windowMs = Clock.R3(win);
                ds.mibps = win > 0 ? Math.Round(ds.bytes / (double)Plan.MiB / (win / 1000.0), 3) : 0;
                ds.mbps = win > 0 ? Math.Round(ds.bytes * 8.0 / 1e6 / (win / 1000.0), 3) : 0;
                ds.filesPerSec = win > 0 ? Math.Round(ds.ok / (win / 1000.0), 3) : 0;
                ds.fileMs = Dist.Of(df.Where(f => f.ok).Select(f => f.ms).ToList());
                ds.fileMiBps = Dist.Of(df.Where(f => f.ok && f.bytes > 0).Select(f => f.mibps).ToList());
                ds.ttfbMs = Dist.Of(df.Where(f => f.ok && f.tFirst >= 0 && (dir == "download" || dir == "read")).Select(f => Clock.R3(f.tFirst - f.t0)).ToList());
                s.directions.Add(ds);

                var bucketDefs = new[] {
                    new KeyValuePair<string, long>("<= 100 KiB", 100L * 1024),
                    new KeyValuePair<string, long>("100 KiB - 1 MiB", Plan.MiB),
                    new KeyValuePair<string, long>("1 - 10 MiB", 10 * Plan.MiB),
                    new KeyValuePair<string, long>("10 - 100 MiB", 100 * Plan.MiB),
                    new KeyValuePair<string, long>("> 100 MiB", long.MaxValue) };
                long lo = -1;
                foreach (var bd in bucketDefs)
                {
                    long lower = lo;
                    var bf = df.Where(f => f.ok && f.bytes > lower && f.bytes <= bd.Value).ToList();
                    lo = bd.Value;
                    if (bf.Count == 0) continue;
                    var bs = new BucketStats();
                    bs.bucket = bd.Key;
                    bs.direction = dir;
                    bs.files = bf.Count;
                    bs.bytes = bf.Sum(f => f.bytes);
                    bs.meanMiBps = Math.Round(bf.Average(f => f.mibps), 3);
                    bs.fileMs = Dist.Of(bf.Select(f => f.ms).ToList());
                    s.buckets.Add(bs);
                }
            }

            foreach (var w in windows)
            {
                var its = new IterStats();
                its.iter = w.iter;
                its.startUtc = w.startUtc;
                its.endUtc = w.endUtc;
                its.windowMs = Clock.R3(w.t1 - w.t0);
                var wf = files.Where(f => f.iter == w.iter).ToList();
                its.files = wf.Count;
                its.failed = wf.Count(f => !f.ok);
                its.bytes = wf.Where(f => f.ok).Sum(f => f.bytes);
                long opsInWindow;
                lock (c.sync) opsInWindow = c.ops.Count(o => o.phase == "measure" && o.iter == w.iter);
                if (c.plan.mode != "files" && its.bytes == 0)
                    lock (c.sync) its.bytes = c.ops.Where(o => o.phase == "measure" && o.iter == w.iter && o.status >= 200 && o.status < 300).Sum(o => o.bytes);
                its.mibps = its.windowMs > 0 ? Math.Round(its.bytes / (double)Plan.MiB / (its.windowMs / 1000.0), 3) : 0;
                its.opsPerSec = its.windowMs > 0 ? Math.Round(opsInWindow / (its.windowMs / 1000.0), 2) : 0;
                its.sweepValue = c.plan.SweepAt(w.iter);
                if (c.plan.mode == "iops") its.workers = c.plan.ConcurrencyAt(w.iter, c.plan.concurrency);
                else if (c.plan.mode == "latency") its.workers = 1;
                else its.workers = c.plan.vus.Sum(v => Math.Max(1, Math.Min(c.plan.ConcurrencyAt(w.iter, v.concurrency), v.items.Count)));
                its.fileMs = Dist.Of(wf.Where(f => f.ok).Select(f => f.ms).ToList());
                if (c.plan.mode != "files")
                    lock (c.sync) its.opMs = Dist.Of(c.ops.Where(o => o.phase == "measure" && o.iter == w.iter && o.status >= 200 && o.status < 300).Select(o => o.ms).ToList());
                s.iterations.Add(its);
            }

            var inWin = samples.Where(x => windows.Any(w => x.t >= w.t0 && x.t <= w.t1)).ToList();
            if (inWin.Count > 0)
            {
                s.avgInflight = Math.Round(inWin.Average(x => (double)x.inflight), 2);
                s.peakInflight = inWin.Max(x => x.inflight);
                var cpus = inWin.Where(x => x.cpu >= 0).ToList();
                if (cpus.Count > 0) { s.cpuAvg = Math.Round(cpus.Average(x => x.cpu), 1); s.cpuMax = cpus.Max(x => x.cpu); }
                var procs = inWin.Where(x => x.proc >= 0).ToList();
                if (procs.Count > 0) s.procCpuAvg = Math.Round(procs.Average(x => x.proc), 1);
            }
            double peak = 0;
            int j = 0;
            for (int i = 0; i < samples.Count; i++)
            {
                while (j < i && samples[i].t - samples[j + 1].t >= 1000) j++;
                double dt = samples[i].t - samples[j].t;
                if (dt >= 900)
                {
                    double rate = ((samples[i].up + samples[i].down) - (samples[j].up + samples[j].down)) / (double)Plan.MiB / (dt / 1000.0);
                    if (rate > peak) peak = rate;
                }
            }
            s.peakMiBps1s = Math.Round(peak, 3);
            return s;
        }
    }
}
