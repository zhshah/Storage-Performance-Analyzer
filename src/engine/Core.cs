// Azure Storage Performance Analyzer - core types: read-only guard, clocks, hashing, statistics, system sampler and record DTOs.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace BlobPerfLab
{
    public sealed class ReadOnlyException : Exception
    {
        public ReadOnlyException(string message) : base(message) { }
    }

    // The one place that decides what this tool may do. Azure Storage: GET and HEAD only. Azure Resource Manager
    // and Log Analytics: GET, and POST only for the read-only Resource Graph and Log Analytics queries. This
    // computer: files are written only inside the tool's own data folder (its settings, runs and reports).
    public static class ReadOnly
    {
        public const string Notice = "This tool is read-only: it never creates, changes or deletes anything in Azure or on-premises.";
        static string dataRoot;
        static readonly Regex QueryUrl = new Regex(@"^https://(management\.azure\.com/providers/Microsoft\.ResourceGraph/resources\?api-version=[0-9a-z-]+|api\.loganalytics\.azure\.com/v1/workspaces/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/query)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

        public static string DataRoot { get { return dataRoot; } }

        public static void SetDataRoot(string path)
        {
            dataRoot = Path.GetFullPath(path).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        }

        public static void Storage(HttpMethod method, string what)
        {
            if (method == HttpMethod.Get || method == HttpMethod.Head) return;
            throw new ReadOnlyException("Blocked " + method.Method + " " + what + ". " + Notice);
        }

        public static void Azure(HttpMethod method, string url)
        {
            if (method == HttpMethod.Get) return;
            if (method == HttpMethod.Post && QueryUrl.IsMatch(url ?? "")) return;
            string shown = url ?? "";
            int q = shown.IndexOf('?');
            throw new ReadOnlyException("Blocked " + method.Method + " " + (q > 0 ? shown.Substring(0, q) : shown) + ". " + Notice);
        }

        public static void LocalWrite(string path)
        {
            string full = Path.GetFullPath(path);
            if (dataRoot != null && full.StartsWith(dataRoot, StringComparison.OrdinalIgnoreCase)) return;
            throw new ReadOnlyException("Blocked writing " + full + ". " + Notice + " It writes only its own results in " + (dataRoot ?? "its data folder") + ".");
        }
    }

    // Every call the engine makes to another computer, counted per service, with the latest ones kept for the live view
    // of a capture: what the tool itself did while the application was being measured. Addresses are kept without their
    // query string, so no SAS token is ever stored. Storage requests are listed only while Detail is on (a capture runs).
    public static class Outbound
    {
        static readonly object Sync = new object();
        static readonly List<Dictionary<string, object>> Ring = new List<Dictionary<string, object>>();
        static readonly Dictionary<string, long> Counts = new Dictionary<string, long>();
        static long seq;
        public static volatile bool Detail;

        public static long Seq { get { lock (Sync) return seq; } }

        public static Dictionary<string, long> Totals()
        {
            lock (Sync) return new Dictionary<string, long>(Counts);
        }

        public static List<Dictionary<string, object>> Since(long fromSeq, int max)
        {
            lock (Sync)
            {
                var list = Ring.Where(e => (long)e["seq"] > fromSeq).ToList();
                return list.Skip(Math.Max(0, list.Count - max)).ToList();
            }
        }

        public static void Azure(string method, string url, int status, double ms)
        {
            Uri u;
            if (!Uri.TryCreate(url ?? "", UriKind.Absolute, out u)) return;
            string path = u.AbsolutePath, service, what;
            if (u.Host.IndexOf("loganalytics", StringComparison.OrdinalIgnoreCase) >= 0) { service = "logs"; what = "Log Analytics query (request logs)"; }
            else if (path.IndexOf("/Microsoft.Insights/metrics", StringComparison.OrdinalIgnoreCase) >= 0) { service = "monitor"; what = "Azure Monitor metrics"; }
            else if (path.IndexOf("/Microsoft.Insights/diagnosticSettings", StringComparison.OrdinalIgnoreCase) >= 0) { service = "monitor"; what = "Diagnostic settings"; }
            else if (path.IndexOf("Microsoft.ResourceGraph", StringComparison.OrdinalIgnoreCase) >= 0) { service = "arm"; what = "Azure Resource Graph query"; }
            else if (path.IndexOf("/Microsoft.OperationalInsights/", StringComparison.OrdinalIgnoreCase) >= 0) { service = "arm"; what = "Log Analytics workspace"; }
            else { service = "arm"; what = "Azure Resource Manager read"; }
            int p = path.IndexOf("/providers/", StringComparison.OrdinalIgnoreCase);
            Add(service, method, u.Host, p >= 0 && path.Length - p > 90 ? "\u2026" + path.Substring(path.Length - 90) : path, what, status, ms);
        }

        public static void Storage(string method, Uri u, int status, double ms)
        {
            if (u == null) return;
            if (!Detail) { lock (Sync) Bump("storage"); return; }
            string q = u.Query ?? "";
            string what = q.IndexOf("comp=list", StringComparison.OrdinalIgnoreCase) >= 0 ? "List Blobs" : q.IndexOf("comp=properties", StringComparison.OrdinalIgnoreCase) >= 0 ? "Get Blob Service Properties" : method == "HEAD" ? "Get Blob Properties" : "Get Blob";
            Add("storage", method, u.Host, u.AbsolutePath, what, status, ms);
        }

        public static void TimeCheck(string host, double ms, bool ok)
        {
            Add("clock", "UDP", host, ":123", "SNTP time check", ok ? 1 : 0, ms);
        }

        static void Bump(string service)
        {
            long n;
            Counts.TryGetValue(service, out n);
            Counts[service] = n + 1;
        }

        static void Add(string service, string method, string host, string path, string what, int status, double ms)
        {
            var e = new Dictionary<string, object>();
            e["utc"] = Clock.Iso(DateTime.UtcNow);
            e["service"] = service;
            e["method"] = method;
            e["host"] = host;
            e["path"] = path;
            e["what"] = what;
            e["status"] = status;
            e["ms"] = Math.Round(ms, 1);
            lock (Sync)
            {
                Bump(service);
                e["seq"] = ++seq;
                Ring.Add(e);
                if (Ring.Count > 600) Ring.RemoveRange(0, Ring.Count - 600);
            }
        }
    }

    public static class Clock
    {
        static readonly Stopwatch Sw = Stopwatch.StartNew();
        static bool precise = true;

        [DllImport("kernel32.dll")]
        static extern void GetSystemTimePreciseAsFileTime(out long fileTime);

        public static long Ticks { get { return Sw.ElapsedTicks; } }

        public static double ToMs(long ticks) { return ticks * 1000.0 / Stopwatch.Frequency; }

        // Sub-microsecond wall clock where the OS supports it (Windows 8 / Server 2012 and later).
        public static DateTime UtcNowPrecise()
        {
            if (precise)
            {
                try
                {
                    long ft;
                    GetSystemTimePreciseAsFileTime(out ft);
                    return DateTime.FromFileTimeUtc(ft);
                }
                catch { precise = false; }
            }
            return DateTime.UtcNow;
        }

        public static string Iso(DateTime utc)
        {
            return utc.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        }

        public static double R3(double v) { return Math.Round(v, 3); }
    }

    // Monotonic run clock anchored to one precise UTC reading: every timestamp in a run is
    // derived from the same Stopwatch, so durations never jump when the system clock is adjusted.
    public sealed class RunClock
    {
        public readonly long T0;
        public readonly DateTime Utc0;

        public RunClock()
        {
            Utc0 = Clock.UtcNowPrecise();
            T0 = Clock.Ticks;
        }

        public double Ms() { return Clock.R3(Clock.ToMs(Clock.Ticks - T0)); }
        public DateTime UtcAt(double ms) { return Utc0.AddTicks((long)(ms * 10000.0)); }
        public string IsoAt(double ms) { return Clock.Iso(UtcAt(ms)); }
    }

    public static class Hashing
    {
        public static HashAlgorithm NewSha256()
        {
            try { return SHA256.Create(); }
            catch { return new SHA256CryptoServiceProvider(); }
        }

        // MD5 is optional: it is refused on hosts that enforce FIPS mode, in which case uploads
        // simply omit Content-MD5 and integrity relies on SHA-256.
        public static HashAlgorithm TryNewMd5()
        {
            try { return MD5.Create(); }
            catch { return null; }
        }

        public static string Hex(byte[] b)
        {
            if (b == null) return null;
            var sb = new StringBuilder(b.Length * 2);
            foreach (var x in b) sb.Append(x.ToString("x2", CultureInfo.InvariantCulture));
            return sb.ToString();
        }

        public static string Sha256Hex(byte[] data)
        {
            using (var h = NewSha256()) return Hex(h.ComputeHash(data));
        }
    }

    public sealed class Dist
    {
        public int n;
        public double min;
        public double mean;
        public double p50;
        public double p90;
        public double p95;
        public double p99;
        public double max;
        public double stdev;

        // Percentiles use linear interpolation between closest ranks (same as Excel PERCENTILE.INC).
        public static Dist Of(IList<double> values)
        {
            if (values == null || values.Count == 0) return null;
            var a = values.ToArray();
            Array.Sort(a);
            double sum = 0;
            foreach (var x in a) sum += x;
            double mean = sum / a.Length;
            double ss = 0;
            foreach (var x in a) ss += (x - mean) * (x - mean);
            var d = new Dist();
            d.n = a.Length;
            d.min = Clock.R3(a[0]);
            d.max = Clock.R3(a[a.Length - 1]);
            d.mean = Clock.R3(mean);
            d.stdev = Clock.R3(a.Length > 1 ? Math.Sqrt(ss / (a.Length - 1)) : 0);
            d.p50 = Clock.R3(Pct(a, 0.50));
            d.p90 = Clock.R3(Pct(a, 0.90));
            d.p95 = Clock.R3(Pct(a, 0.95));
            d.p99 = Clock.R3(Pct(a, 0.99));
            return d;
        }

        public static double Pct(double[] sorted, double p)
        {
            if (sorted.Length == 1) return sorted[0];
            double rank = p * (sorted.Length - 1);
            int lo = (int)Math.Floor(rank);
            int hi = (int)Math.Ceiling(rank);
            return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
        }
    }

    // Samples whole-machine CPU (GetSystemTimes), this process' CPU and NIC byte counters.
    public sealed class SystemSampler
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetSystemTimes(out long idle, out long kernel, out long user);

        long pIdle, pKernel, pUser, pWall;
        TimeSpan pProc;
        readonly List<NetworkInterface> nics = new List<NetworkInterface>();
        long pTx, pRx;
        long txTotal, rxTotal;
        public string NicName;
        public string NicDescription;
        public long NicSpeedBps;
        public bool NicMatched;
        readonly Process proc = Process.GetCurrentProcess();

        public SystemSampler(string localAddress)
        {
            try
            {
                IPAddress local = null;
                if (!string.IsNullOrEmpty(localAddress)) IPAddress.TryParse(localAddress, out local);
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    if (local != null)
                    {
                        foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                        {
                            if (ua.Address.Equals(local)) { nics.Clear(); nics.Add(ni); NicMatched = true; break; }
                        }
                        if (NicMatched) break;
                    }
                    nics.Add(ni);
                }
                if (nics.Count > 0)
                {
                    if (NicMatched)
                    {
                        NicName = nics[0].Name;
                        NicDescription = nics[0].Description;
                        NicSpeedBps = nics[0].Speed;
                    }
                    else
                    {
                        NicName = "all active interfaces (" + nics.Count + ")";
                        NicDescription = string.Join("; ", nics.Select(n => n.Name).ToArray());
                    }
                }
            }
            catch { }
            Prime();
        }

        void ReadNic(out long tx, out long rx)
        {
            tx = 0; rx = 0;
            foreach (var ni in nics)
            {
                try
                {
                    var st = ni.GetIPv4Statistics();
                    tx += st.BytesSent;
                    rx += st.BytesReceived;
                }
                catch { }
            }
        }

        void Prime()
        {
            try { GetSystemTimes(out pIdle, out pKernel, out pUser); }
            catch { }
            try { proc.Refresh(); pProc = proc.TotalProcessorTime; }
            catch { }
            pWall = Clock.Ticks;
            ReadNic(out pTx, out pRx);
        }

        public void Sample(out double cpu, out double procCpu, out long nicTx, out long nicRx)
        {
            cpu = -1; procCpu = -1;
            try
            {
                long idle, kernel, user;
                if (GetSystemTimes(out idle, out kernel, out user))
                {
                    long di = idle - pIdle, dk = kernel - pKernel, du = user - pUser;
                    long total = dk + du;
                    if (total > 0) cpu = Math.Round(100.0 * (total - di) / total, 1);
                    pIdle = idle; pKernel = kernel; pUser = user;
                }
            }
            catch { }
            long wall = Clock.Ticks;
            try
            {
                proc.Refresh();
                var pt = proc.TotalProcessorTime;
                double wallMs = Clock.ToMs(wall - pWall);
                if (wallMs > 0) procCpu = Math.Round(100.0 * (pt - pProc).TotalMilliseconds / (wallMs * Environment.ProcessorCount), 1);
                pProc = pt;
            }
            catch { }
            pWall = wall;
            long tx, rx;
            ReadNic(out tx, out rx);
            long dtx = tx - pTx, drx = rx - pRx;
            if (dtx < 0) dtx += 4294967296L;   // 32-bit counters on .NET Framework wrap at 4 GiB
            if (drx < 0) drx += 4294967296L;
            txTotal += dtx; rxTotal += drx;
            pTx = tx; pRx = rx;
            nicTx = txTotal; nicRx = rxTotal;
        }
    }

    public static class Net
    {
        public static bool IsPrivate(IPAddress ip)
        {
            if (ip.AddressFamily == AddressFamily.InterNetwork)
            {
                byte[] b = ip.GetAddressBytes();
                if (b[0] == 10) return true;
                if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;
                if (b[0] == 192 && b[1] == 168) return true;
                if (b[0] == 100 && b[1] >= 64 && b[1] <= 127) return true; // CGNAT
                if (b[0] == 127) return true;
                return false;
            }
            if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            {
                if (IPAddress.IsLoopback(ip) || ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal) return true;
                byte[] b = ip.GetAddressBytes();
                return (b[0] & 0xfe) == 0xfc; // unique local fc00::/7
            }
            return false;
        }
    }

    // ---------------- Records ----------------
    public sealed class OpRecord
    {
        public int seq;
        public string phase;      // warmup | measure | verify | cleanup | prepare
        public int iter;
        public int vu;
        public int file = -1;
        public string op;         // PutBlob, PutBlock, PutBlockList, GetBlob, GetBlobRange, GetBlobProperties, ListBlobs, DeleteBlob, FsWrite, FsRead
        public string name;
        public long bytes;
        public long offset;
        public double t0;         // ms since run start: request issued
        public double tSent = -1; // request body fully handed to the network stack (uploads)
        public double tHdr = -1;  // response headers received
        public double t1;         // last byte processed
        public double ms;
        public int status;
        public string code;
        public string err;
        public int attempt;
        public string crid;       // x-ms-client-request-id sent by this tool
        public string rid;        // x-ms-request-id returned by Azure Storage
        public string date;       // HTTP Date header returned by the server
    }

    public sealed class FileRecord
    {
        public int index;
        public int iter;
        public int vu;
        public string vuName;
        public string direction;  // upload | download (Azure) / write | read (file system)
        public string name;
        public string source;
        public string dest;
        public long bytes;
        public double t0;
        public double tFirst = -1;
        public double t1;
        public double ms;
        public double mibps;
        public int requests;
        public int retries;
        public bool ok;
        public string error;
        public string sha256;
        public string remoteSha256;
        public string md5;
        public string integrity;  // verified | mismatch | sent-md5 | size-only | not-checked
        public string etag;
        public string rid;
        public string lastModified;
        public string startUtc;
        public string endUtc;
        public string mode;       // single | blocks:N | ranges:N
    }

    public sealed class Sample
    {
        public double t;
        public long up;           // bytes written to the network by this tool (all attempts)
        public long down;         // bytes read from the network by this tool
        public int inflight;
        public int files;
        public long ops;
        public double cpu;
        public double proc;
        public long nicTx;
        public long nicRx;
    }

    public sealed class IterationWindow
    {
        public int iter;
        public double t0;
        public double t1;
        public string startUtc;
        public string endUtc;
        public int files;
        public long bytes;
        public long ops;
    }

    public sealed class LogLine
    {
        public double t;
        public string utc;
        public string level;
        public string msg;
    }

    public sealed class Job
    {
        public string id;
        public string kind;
        public string status = "running";
        public double progress;
        public string message;
        public RawJson result;
        public string error;
        public string startedUtc;
        public string endedUtc;
    }

    // ---------------- Statistics ----------------
    public sealed class DirStats
    {
        public string direction;
        public int files;
        public int ok;
        public int failed;
        public long bytes;
        public double windowMs;
        public double mibps;      // aggregate: successful bytes / (last end - first start)
        public double mbps;
        public double filesPerSec;
        public Dist fileMs;
        public Dist fileMiBps;
        public Dist ttfbMs;
    }

    public sealed class OpStats
    {
        public string op;
        public int count;
        public int failed;
        public int retried;
        public long bytes;
        public double perSec;     // count / time this operation was active (first start to last end, per iteration)
        public double activeMs;
        public Dist ms;
        public Dist ttfbMs;
    }

    public sealed class IterStats
    {
        public int iter;
        public string startUtc;
        public string endUtc;
        public double windowMs;
        public int files;
        public int failed;
        public long bytes;
        public double mibps;
        public double opsPerSec;
        public double sweepValue = double.NaN;  // swept setting of this iteration (parallel transfers or block MiB); null without a sweep
        public int workers;                     // parallel transfers or workers actually running
        public Dist fileMs;
        public Dist opMs;                       // request times (small-object modes)
    }

    public sealed class BucketStats
    {
        public string bucket;
        public string direction;
        public int files;
        public long bytes;
        public double meanMiBps;
        public Dist fileMs;
    }

    public sealed class Stats
    {
        public long bytes;
        public double windowMs;
        public double mibps;
        public double mbps;
        public int files;
        public int filesOk;
        public int filesFailed;
        public long requests;
        public long requestErrors;
        public long retries;
        public long throttled;
        public int integrityVerified;
        public int integrityMismatch;
        public double peakMiBps1s;
        public double avgInflight;
        public int peakInflight;
        public double cpuAvg;
        public double cpuMax;
        public double procCpuAvg;
        public double opsPerSec;
        public List<DirStats> directions = new List<DirStats>();
        public List<OpStats> operations = new List<OpStats>();
        public List<IterStats> iterations = new List<IterStats>();
        public List<BucketStats> buckets = new List<BucketStats>();
    }
}
