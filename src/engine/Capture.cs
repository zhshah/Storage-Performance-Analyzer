// Azure Storage Performance Analyzer - application activity capture.
// A capture is a time window in which another application (the one under test) used the storage account. The tool
// sends nothing to the storage account: it reads what Azure recorded for the window - Azure Monitor metrics and the
// StorageBlobLogs request logs in Log Analytics - and analyses it. Also: the Azure Monitor configuration inventory
// of an account (diagnostic settings of every scope and their workspaces), a scan that finds busy periods, and a
// short metrics preview while a capture runs. Everything here only reads.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace BlobPerfLab
{
    // Which requests of the window count as the application's. Every value is validated before it goes into KQL:
    // IP addresses, ranges and identities by pattern; free text only as a KQL verbatim string without control characters.
    public sealed class CaptureFilter
    {
        public List<string> ips = new List<string>();
        public string userAgent = "";
        public string identity = "";
        public string authType = "";
        public string container = "";
        public string prefix = "";
        public bool excludeTool = true;
        // Azure's own services: the storage resource provider (user agent SRP/...) reading the account settings, for example
        // for the Azure portal, and Microsoft Defender for Cloud probing the account. Never the application. Captures saved
        // before this option counted them, so it is off when not given.
        public bool excludeAzure;

        static readonly Regex Ipv4 = new Regex(@"^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$", RegexOptions.CultureInvariant);
        static readonly Regex Ipv4Cidr = new Regex(@"^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}/([0-9]|[12]\d|3[0-2])$", RegexOptions.CultureInvariant);
        static readonly Regex Ipv4Prefix = new Regex(@"^((25[0-5]|2[0-4]\d|1?\d?\d)\.){1,3}$", RegexOptions.CultureInvariant);
        static readonly Regex Ipv6 = new Regex(@"^[0-9a-fA-F:]{2,39}$", RegexOptions.CultureInvariant);
        static readonly Regex Ident = new Regex(@"^[A-Za-z0-9@._+\-]{3,200}$", RegexOptions.CultureInvariant);
        static readonly Regex ContainerRx = new Regex(@"^(\$root|\$web|\$logs|[a-z0-9]([a-z0-9]|-(?!-)){1,61}[a-z0-9])$", RegexOptions.CultureInvariant);
        static readonly string[] AuthTypes = { "OAuth", "AccountKey", "SAS", "Anonymous" };

        public static CaptureFilter From(Dictionary<string, object> d)
        {
            var f = new CaptureFilter();
            if (d == null) return f;
            var tokens = new List<string>();
            var list = Json.Arr(Json.Get(d, "ips"));
            if (list != null) foreach (var x in list) tokens.Add(Convert.ToString(x, CultureInfo.InvariantCulture));
            else tokens.Add(Json.Str(d, "ips", "") ?? "");
            foreach (var raw in tokens)
            {
                foreach (var t0 in Regex.Split(raw ?? "", @"[\s,;]+"))
                {
                    string t = t0.Trim();
                    if (t.Length == 0) continue;
                    if (!(Ipv4.IsMatch(t) || Ipv4Cidr.IsMatch(t) || Ipv4Prefix.IsMatch(t) || (t.IndexOf(':') >= 0 && Ipv6.IsMatch(t))))
                        throw new ArgumentException("Not an IP address, address prefix (for example 10.1.) or IPv4 range (for example 10.1.0.0/16): " + t);
                    if (!f.ips.Contains(t)) f.ips.Add(t);
                }
            }
            if (f.ips.Count > 20) throw new ArgumentException("Enter at most 20 IP addresses, prefixes or ranges.");
            f.userAgent = Text(Json.Str(d, "userAgent", ""), 200, "The user agent text");
            f.identity = (Json.Str(d, "identity", "") ?? "").Trim();
            if (f.identity.Length > 0 && !Ident.IsMatch(f.identity)) throw new ArgumentException("The identity must be an object ID, an application (client) ID or a user principal name.");
            string auth = (Json.Str(d, "authType", "") ?? "").Trim();
            if (auth.Length > 0)
            {
                f.authType = AuthTypes.FirstOrDefault(a => string.Equals(a, auth, StringComparison.OrdinalIgnoreCase));
                if (f.authType == null) throw new ArgumentException("Unknown authentication type: " + auth);
            }
            f.container = (Json.Str(d, "container", "") ?? "").Trim();
            if (f.container.Length > 0 && !ContainerRx.IsMatch(f.container)) throw new ArgumentException("Not a valid container name: " + f.container);
            f.prefix = Text(Json.Str(d, "prefix", ""), 1024, "The blob path prefix").TrimStart('/');
            if (f.prefix.Length > 0 && f.container.Length == 0) throw new ArgumentException("Enter the container for the blob path prefix.");
            f.excludeTool = Json.Bool(d, "excludeTool", true);
            f.excludeAzure = Json.Bool(d, "excludeAzure", false);
            return f;
        }

        static string Text(string s, int max, string what)
        {
            s = (s ?? "").Trim();
            if (s.Length > max) throw new ArgumentException(what + " is longer than " + max + " characters.");
            foreach (char c in s) if (c < 0x20 || c == 0x7f) throw new ArgumentException(what + " contains a control character.");
            return s;
        }

        // KQL verbatim string: only the double quote needs escaping, by doubling it.
        public static string V(string s) { return "@\"" + (s ?? "").Replace("\"", "\"\"") + "\""; }

        public bool Narrow { get { return ips.Count > 0 || userAgent.Length > 0 || identity.Length > 0 || authType.Length > 0 || container.Length > 0; } }

        // Boolean KQL over the columns of the capture query (Ip and Tool are computed there).
        public string Kql(string account)
        {
            var c = new List<string>();
            if (excludeTool) c.Add("not(Tool)");
            if (excludeAzure) c.Add("not(AzureSvc)");
            if (ips.Count > 0)
            {
                var o = ips.Select(t => Ipv4Cidr.IsMatch(t) ? "ipv4_is_in_range(Ip, \"" + t + "\")" : Ipv4Prefix.IsMatch(t) ? "Ip startswith \"" + t + "\"" : t.IndexOf(':') >= 0 ? "Ip =~ \"" + t + "\"" : "Ip == \"" + t + "\"");
                c.Add("(" + string.Join(" or ", o.ToArray()) + ")");
            }
            if (userAgent.Length > 0) c.Add("UserAgentHeader contains " + V(userAgent));
            if (identity.Length > 0) c.Add("(RequesterObjectId =~ \"" + identity + "\" or RequesterAppId =~ \"" + identity + "\" or RequesterUpn =~ \"" + identity + "\")");
            if (authType.Length > 0) c.Add("AuthenticationType =~ \"" + authType + "\"");
            if (container.Length > 0)
            {
                string root = "/" + account + "/" + container;
                if (prefix.Length > 0) c.Add("ObjectKey startswith " + V(root + "/" + prefix));
                else c.Add("(ObjectKey startswith " + V(root + "/") + " or ObjectKey =~ " + V(root) + ")");
            }
            return c.Count == 0 ? "true" : string.Join(" and ", c.ToArray());
        }

        public string Describe()
        {
            var p = new List<string>();
            if (ips.Count > 0) p.Add("caller IP " + string.Join(", ", ips.ToArray()));
            if (userAgent.Length > 0) p.Add("user agent contains \"" + userAgent + "\"");
            if (identity.Length > 0) p.Add("identity " + identity);
            if (authType.Length > 0) p.Add("authentication " + authType);
            if (container.Length > 0) p.Add("container " + container + (prefix.Length > 0 ? ", blobs starting with " + prefix : ""));
            string who = p.Count > 0 ? "Requests with " + string.Join("; ", p.ToArray()) : "Every caller of the account";
            string left = excludeTool && excludeAzure ? "this tool's own requests and Azure's own service requests" : excludeTool ? "this tool's own requests" : excludeAzure ? "Azure's own service requests" : "";
            return who + (left.Length > 0 ? " (" + left + " left out)" : "");
        }

        public Dictionary<string, object> ToDict()
        {
            var d = new Dictionary<string, object>();
            d["ips"] = ips.ToList();
            d["userAgent"] = userAgent;
            d["identity"] = identity;
            d["authType"] = authType;
            d["container"] = container;
            d["prefix"] = prefix;
            d["excludeTool"] = excludeTool;
            d["excludeAzure"] = excludeAzure;
            d["text"] = Describe();
            return d;
        }
    }

    public sealed class CaptureSession
    {
        public string runId, name, testCase, account, resourceId, workspaceId, operatorName, clientLocation, customer, application, notes, envJson;
        public string storage = "azure";   // azure | onprem | both: what the capture records
        public string onpremPath;
        public bool watchFiles = true;
        public OnPremInfo onpremInfo;
        public OnPremMonitor onprem;       // Windows counters and file events of the on-premises folder while the capture runs
        public CaptureFilter filter;
        public RunClock clock;
        public ProbeResult probe;
        public Dictionary<string, object> plan;
        public readonly List<string> subTests = new List<string>();
        public readonly List<Dictionary<string, object>> markers = new List<Dictionary<string, object>>();
        // How many files or documents the testers plan per sub-test (optional): the live view shows progress against it.
        public readonly Dictionary<string, int> planned = new Dictionary<string, int>();
        // The tool's own outbound calls when the capture started, to show and save what it did during the window.
        public long outboundSeq0;
        public Dictionary<string, long> outbound0;
        public Job liveJob;
        public int livePolls;
        public readonly object sync = new object();
    }

    public sealed partial class Engine
    {
        CaptureSession capture;
        static readonly Regex AccountNameRx = new Regex("^[a-z0-9]{3,24}$", RegexOptions.CultureInvariant);
        static readonly Regex CaseRx = new Regex("^[A-Z0-9]{1,8}$", RegexOptions.CultureInvariant);
        public const int CaptureRowLimit = 10000;
        public const int CaptureMaxHours = 24;
        // Operation names as StorageBlobLogs records them, for the blob endpoint and (hierarchical namespace) the Data Lake endpoint.
        const string UploadOps = "\"PutBlob\", \"PutBlock\", \"PutBlockList\", \"AppendBlock\", \"PutPage\", \"PutBlockFromURL\", \"PutBlobFromURL\", \"CopyBlob\", \"CopyBlobFromURL\", \"CreatePathFile\", \"AppendFile\", \"FlushFile\"";
        const string CommitOps = "\"PutBlob\", \"PutBlockList\", \"PutBlobFromURL\", \"CopyBlob\", \"CopyBlobFromURL\", \"FlushFile\"";
        const string PartOps = "\"PutBlock\", \"PutBlockFromURL\", \"AppendBlock\", \"PutPage\", \"AppendFile\"";
        const string ReadOps = "\"GetBlob\", \"QueryBlobContents\", \"ReadFile\"";
        const string CopyOps = "\"CopyBlob\", \"CopyBlobFromURL\", \"PutBlobFromURL\"";
        const string DeleteOps = "\"DeleteBlob\", \"DeleteFile\"";
        const string PropReadOps = "\"GetBlobProperties\", \"GetBlobMetadata\", \"GetBlobTags\", \"GetFileProperties\", \"GetPathStatus\"";
        const string PropWriteOps = "\"SetBlobMetadata\", \"SetBlobProperties\", \"SetBlobTags\", \"SetFileProperties\"";
        // Azure's own records of a copy, written next to the copy request: not requests (Azure Monitor does not count them),
        // and the source record holds the whole source URL.
        const string InternalOps = "\"CopyBlobSource\", \"CopyBlobDestination\"";
        static readonly string[] ActivityTables = { "scope", "overview", "operations", "minutes", "series", "seconds", "topSeconds", "callers", "errors", "uploads", "uploadFiles", "sizes", "slowest", "containers", "connections", "metricRange", "busy", "flight", "blobCounts", "kindScope", "leftOut", "nearby", "hotBlobs", "docOps", "renames" };
        // How far before and after the window the analysis looks for the application's requests (a test run before Start or after Stop).
        const int NearbyMinutes = 60;
        // How far back the analysis looks for an earlier trace of a document the application writes, to tell an update
        // from a new upload; the live view looks back one day.
        const int ExistLookbackDays = 7;
        const int LiveExistLookbackHours = 24;

        ApiResponse RouteCapture(string m, string path, Dictionary<string, string> q, string body, IDictionary extras)
        {
            if (m == "POST" && path == "/api/capture/start") return Ok(StartCapture(Body(body), Extra(extras, "envJson"), Extra(extras, "onpremJson")));
            if (m == "POST" && path == "/api/capture/create") return Ok(CreateCapture(Body(body), Extra(extras, "envJson")));
            if (m == "POST" && path == "/api/capture/marker") return Ok(CaptureMarker(Body(body)));
            if (m == "POST" && path == "/api/capture/planned") return Ok(CapturePlanned(Body(body)));
            if (m == "POST" && path == "/api/capture/live") return Ok(JobJson(CaptureLiveJob(Body(body), Extra(extras, "armToken"), Extra(extras, "laToken"))));
            if (m == "GET" && path == "/api/capture/status") return Ok(CaptureStatus());
            if (m == "GET" && path == "/api/capture/onprem") return Ok(CaptureOnprem(QInt(q, "orow", 0), QInt(q, "ogen", 0), QInt(q, "ev", 0)));
            if (m == "POST" && path == "/api/capture/stop") return Ok(StopCapture(true));
            if (m == "POST" && path == "/api/capture/discard") return Ok(StopCapture(false));
            if (m == "POST" && path == "/api/azure/activity-scan") return Ok(JobJson(ActivityScanJob(Body(body), Extra(extras, "laToken"))));
            if (m == "POST" && path == "/api/azure/monitoring") return Ok(JobJson(MonitoringJob(Body(body), Extra(extras, "armToken"), Extra(extras, "laToken"))));
            if (m == "POST" && path == "/api/azure/metrics-peek") return Ok(JobJson(MetricsPeekJob(Body(body), Extra(extras, "armToken"))));
            return null;
        }

        // ---------------- capture definition ----------------
        CaptureSession NewCapture(Dictionary<string, object> b, string envJson)
        {
            var s = new CaptureSession();
            string storage = (Json.Str(b, "storage", "azure") ?? "azure").Trim().ToLowerInvariant();
            s.storage = storage == "onprem" || storage == "both" ? storage : "azure";
            s.account = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            if (s.storage == "onprem") s.account = "";
            else if (!AccountNameRx.IsMatch(s.account)) throw new ApiError(400, "Enter the name of the storage account the application uses.");
            if (s.storage != "azure")
            {
                string op = (Json.Str(b, "onpremPath", "") ?? "").Trim();
                if (op.Length == 0) throw new ApiError(400, @"Enter the folder the application works in: a local folder (D:\Data), a mapped drive or a share (\\server\share\folder).");
                if (op.IndexOfAny(Path.GetInvalidPathChars()) >= 0) throw new ApiError(400, "The folder path contains invalid characters.");
                s.onpremPath = op;
                s.watchFiles = Json.Bool(b, "watchFiles", true);
            }
            string rid = (Json.Str(b, "resourceId", "") ?? "").Trim();
            var m = AccountIdRx.Match(rid);
            s.resourceId = m.Success && string.Equals(m.Groups[1].Value, s.account, StringComparison.OrdinalIgnoreCase) ? rid : null;
            string ws = (Json.Str(b, "workspaceId", "") ?? "").Trim();
            s.workspaceId = GuidRx.IsMatch(ws) ? ws.ToLowerInvariant() : null;
            s.filter = CaptureFilter.From(Json.Obj(Json.Get(b, "filter")));
            string tc = (Json.Str(b, "testCase", "MIX") ?? "MIX").Trim().ToUpperInvariant();
            s.testCase = CaseRx.IsMatch(tc) ? tc : "OTHER";
            var subs = Json.Arr(Json.Get(b, "subTests"));
            if (subs != null)
                foreach (var x in subs)
                {
                    string v = (Convert.ToString(x, CultureInfo.InvariantCulture) ?? "").Trim().ToUpperInvariant();
                    if (CaseRx.IsMatch(v) && !s.subTests.Contains(v) && s.subTests.Count < 12) s.subTests.Add(v);
                }
            SetPlanned(s, Json.Obj(Json.Get(b, "planned")));
            s.name = Clip(Json.Str(b, "name", ""), 200);
            s.operatorName = Clip(Json.Str(b, "operator", ""), 200);
            s.clientLocation = Clip(Json.Str(b, "clientLocation", ""), 300);
            s.customer = Clip(Json.Str(b, "customer", ""), 200);
            s.application = Clip(Json.Str(b, "application", ""), 200);
            if (s.name.Length == 0) s.name = (s.application.Length > 0 ? s.application : "Application") + " activity";
            s.notes = Clip(Json.Str(b, "notes", ""), 4000);
            s.envJson = envJson;
            s.plan = PlanExtras(Json.Obj(Json.Get(b, "plan")));
            return s;
        }

        static string Clip(string s, int max)
        {
            s = (s ?? "").Trim();
            return s.Length > max ? s.Substring(0, max) : s;
        }

        // Planned files or documents per sub-test: whole numbers up to a million, 0 or empty removes one.
        static void SetPlanned(CaptureSession s, Dictionary<string, object> p)
        {
            if (p == null) return;
            lock (s.sync)
            {
                foreach (var kv in p)
                {
                    string k = (kv.Key ?? "").Trim().ToUpperInvariant();
                    if (!CaseRx.IsMatch(k) || (s.subTests.Count > 0 && !s.subTests.Contains(k))) throw new ApiError(400, "Not a sub-test of this capture: " + kv.Key);
                    double v = 0;
                    if (kv.Value != null && !(kv.Value is string && ((string)kv.Value).Trim().Length == 0))
                    {
                        try { v = Convert.ToDouble(kv.Value, CultureInfo.InvariantCulture); }
                        catch (FormatException) { throw new ApiError(400, "The planned number must be a whole number."); }
                    }
                    if (double.IsNaN(v) || v < 0 || v > 1000000 || Math.Floor(v) != v) throw new ApiError(400, "The planned number must be a whole number from 0 to 1,000,000.");
                    if (v == 0) s.planned.Remove(k);
                    else s.planned[k] = (int)v;
                }
            }
        }

        string CapturePlanned(Dictionary<string, object> b)
        {
            CaptureSession s;
            lock (gate) s = capture;
            if (s == null) throw new ApiError(409, "No capture is running.");
            SetPlanned(s, Json.Obj(Json.Get(b, "planned")));
            return CaptureStatus();
        }

        // What the tool itself called since the capture started, per service (storage = Azure Storage requests).
        static Dictionary<string, object> ToolCalls(CaptureSession s)
        {
            var now = Outbound.Totals();
            var d = new Dictionary<string, object>();
            foreach (var k in new[] { "storage", "monitor", "logs", "arm", "clock" })
            {
                long a, b0 = 0;
                now.TryGetValue(k, out a);
                if (s.outbound0 != null) s.outbound0.TryGetValue(k, out b0);
                d[k] = Math.Max(0, a - b0);
            }
            return d;
        }

        // Targets and planning figures from Settings, positive numbers only.
        static Dictionary<string, object> PlanExtras(Dictionary<string, object> p)
        {
            var plan = new Dictionary<string, object>();
            plan["readOnly"] = true;
            foreach (var part in new[] { new[] { "targets", "uploadMiBps", "downloadMiBps", "latencyP95Ms", "iopsMin" }, new[] { "planning", "linkMbps", "migrateTB", "loadMultiplier" } })
            {
                var src = Json.Obj(Json.Get(p, part[0]));
                var dst = new Dictionary<string, object>();
                for (int i = 1; i < part.Length; i++)
                {
                    double v = Json.Num(src, part[i], 0);
                    if (v > 0 && !double.IsInfinity(v) && v < 1e12) dst[part[i]] = v;
                }
                if (dst.Count > 0) plan[part[0]] = dst;
            }
            return plan;
        }

        static string CaptureRunId(string testCase)
        {
            string tc = testCase.ToLowerInvariant();
            return DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-cap" + tc + "-" + Guid.NewGuid().ToString("N").Substring(0, 4);
        }

        string StartCapture(Dictionary<string, object> b, string envJson, string onpremJson)
        {
            var s = NewCapture(b, envJson);
            lock (gate) { if (capture != null) throw new ApiError(409, "A capture is already running. Stop it first."); }
            if (s.storage != "azure")
            {
                var info = OnPremInfo.DescribeWithin(s.onpremPath, true, 15000);
                var exists = Task.Run(() => Directory.Exists(info.path));
                if (!exists.Wait(10000)) throw new ApiError(400, "The folder " + info.path + " did not answer within 10 s.");
                if (!exists.Result) throw new ApiError(400, "The folder " + info.path + " does not exist, or " + Environment.UserDomainName + "\\" + Environment.UserName + " cannot open it.");
                if (!string.IsNullOrWhiteSpace(onpremJson)) info.detail = new RawJson(onpremJson);
                s.onpremInfo = info;
            }
            s.outboundSeq0 = Outbound.Seq;
            s.outbound0 = Outbound.Totals();
            s.probe = Probe.ClockOnly();
            s.clock = new RunClock();
            s.runId = CaptureRunId(s.testCase);
            if (s.onpremInfo != null)
            {
                s.onprem = new OnPremMonitor(s.onpremInfo, s.clock, 1000, s.watchFiles);
                s.onprem.Start();
            }
            lock (gate)
            {
                if (capture == null)
                {
                    capture = s;
                    Outbound.Detail = true;
                    s = null;
                }
            }
            if (s != null)
            {
                if (s.onprem != null) s.onprem.Stop();
                throw new ApiError(409, "A capture is already running. Stop it first.");
            }
            return CaptureStatus();
        }

        // The on-premises side of the running capture: counter rows and file events since the caller's last call.
        string CaptureOnprem(int sinceRow, int sinceGen, long sinceEvent)
        {
            CaptureSession s;
            lock (gate) s = capture;
            if (s == null) return "{\"active\":false}";
            if (s.onprem == null) return "{\"active\":true,\"onprem\":false}";
            var d = s.onprem.Live(sinceRow, sinceGen, sinceEvent);
            d["active"] = true;
            d["elapsedMs"] = s.clock.Ms();
            return Json.Serialize(d);
        }

        string CaptureMarker(Dictionary<string, object> b)
        {
            CaptureSession s;
            lock (gate) s = capture;
            if (s == null) throw new ApiError(409, "No capture is running.");
            var mk = new Dictionary<string, object>();
            double t = s.clock.Ms();
            mk["t"] = t;
            mk["clientUtc"] = s.clock.IsoAt(t);
            mk["utc"] = Clock.Iso(AzureTime(s, s.clock.UtcAt(t)));
            mk["label"] = Clip(Json.Str(b, "label", "Marker"), 120);
            mk["text"] = Clip(Json.Str(b, "text", ""), 500);
            lock (s.sync)
            {
                if (s.markers.Count >= 500) throw new ApiError(400, "At most 500 markers per capture.");
                mk["seq"] = s.markers.Count + 1;
                s.markers.Add(mk);
            }
            return CaptureStatus();
        }

        // Client time corrected to UTC with the SNTP offset measured at the start (positive = UTC ahead of this computer).
        static DateTime AzureTime(CaptureSession s, DateTime clientUtc)
        {
            return s.probe != null && s.probe.clockSource == "ntp" ? clientUtc.AddMilliseconds(s.probe.clockOffsetMs) : clientUtc;
        }

        string CaptureStatus()
        {
            CaptureSession s;
            lock (gate) s = capture;
            if (s == null) return "{\"active\":false}";
            var d = new Dictionary<string, object>();
            d["active"] = true;
            d["runId"] = s.runId;
            d["name"] = s.name;
            d["testCase"] = s.testCase;
            d["subTests"] = s.subTests;
            d["storage"] = s.storage;
            d["accountName"] = s.account;
            if (s.onpremInfo != null)
            {
                d["onpremPath"] = s.onpremInfo.path;
                d["onpremKind"] = s.onpremInfo.kind;
                d["onpremKindText"] = s.onpremInfo.kindText;
                d["watchFiles"] = s.watchFiles;
            }
            d["workspaceId"] = s.workspaceId;
            d["resourceId"] = s.resourceId;
            d["filter"] = s.filter.ToDict();
            d["startUtc"] = Clock.Iso(AzureTime(s, s.clock.Utc0));
            d["elapsedMs"] = s.clock.Ms();
            d["clock"] = ClockText(s.probe);
            d["toolCalls"] = ToolCalls(s);
            lock (s.sync)
            {
                d["markers"] = s.markers.ToList();
                d["planned"] = new Dictionary<string, int>(s.planned);
            }
            return Json.Serialize(d);
        }

        static string ClockText(ProbeResult p)
        {
            if (p == null) return "not measured";
            if (p.clockSource == "ntp") return "this computer's clock is " + Math.Abs(p.clockOffsetMs).ToString("0", CultureInfo.InvariantCulture) + " ms " + (p.clockOffsetMs >= 0 ? "behind" : "ahead of") + " UTC (SNTP, +/-" + p.clockUncertaintyMs.ToString("0", CultureInfo.InvariantCulture) + " ms); the window is corrected for it";
            return "not measured (" + (p.ntpError ?? "SNTP unavailable") + "); the window uses this computer's clock";
        }

        string StopCapture(bool save)
        {
            CaptureSession s;
            lock (gate) { s = capture; capture = null; Outbound.Detail = false; }
            if (s == null) throw new ApiError(409, "No capture is running.");
            if (s.onprem != null) s.onprem.Stop();
            if (!save) return "{\"discarded\":true}";
            double ms = s.clock.Ms();
            DateTime from = AzureTime(s, s.clock.Utc0), to = AzureTime(s, s.clock.UtcAt(ms));
            if ((to - from).TotalHours > CaptureMaxHours) to = from.AddHours(CaptureMaxHours);
            var extra = new Dictionary<string, object>();
            extra["clientStartUtc"] = Clock.Iso(s.clock.Utc0);
            extra["clientEndUtc"] = s.clock.IsoAt(ms);
            // The tool's own calls during the window: none of them goes to the storage account of the application.
            var tool = ToolCalls(s);
            tool["livePolls"] = s.livePolls;
            extra["toolCalls"] = tool;
            return SaveCapture(s, from, to, "live", extra);
        }

        string CreateCapture(Dictionary<string, object> b, string envJson)
        {
            var s = NewCapture(b, envJson);
            if (s.storage != "azure") throw new ApiError(400, "On-premises storage is recorded while a capture runs (Windows keeps no history of its counters), so a past window can only be analyzed for Azure. Start a live capture instead.");
            DateTime from, to;
            try { from = ParseUtc(Json.Str(b, "fromUtc", "")); to = ParseUtc(Json.Str(b, "toUtc", "")); }
            catch (FormatException) { throw new ApiError(400, "Enter the start and the end of the time window."); }
            if (to <= from) throw new ApiError(400, "The end of the window must be after its start.");
            if ((to - from).TotalHours > CaptureMaxHours) throw new ApiError(400, "A window can be at most " + CaptureMaxHours + " hours long. Split longer periods into several captures.");
            if (to > DateTime.UtcNow.AddMinutes(2)) throw new ApiError(400, "The window ends in the future. Use a live capture, or end the window now or earlier.");
            if (from < DateTime.UtcNow.AddDays(-730)) throw new ApiError(400, "The window is more than two years ago.");
            s.probe = null;
            s.runId = CaptureRunId(s.testCase);
            return SaveCapture(s, from, to, "window", null);
        }

        string SaveCapture(CaptureSession s, DateTime from, DateTime to, string source, Dictionary<string, object> extra)
        {
            string dir = Path.Combine(RunsRoot, s.runId);
            ReadOnly.LocalWrite(dir);
            Directory.CreateDirectory(dir);
            var target = new Dictionary<string, object>();
            if (s.storage == "onprem")
            {
                target["kind"] = "fs";
                target["label"] = "On-premises storage (observed)";
                target["fsPath"] = s.onpremInfo != null ? s.onpremInfo.path : s.onpremPath;
                if (s.onpremInfo != null) { target["fsKind"] = s.onpremInfo.kind; target["fsKindText"] = s.onpremInfo.kindText; }
            }
            else
            {
                target["kind"] = "azure";
                target["label"] = "Azure Blob Storage (observed)";
                target["accountName"] = s.account;
                target["container"] = s.filter.container.Length > 0 ? s.filter.container : null;
            }
            Dictionary<string, object> onpremDoc = null, onpremBrief = null;
            if (s.onprem != null)
            {
                onpremDoc = s.onprem.ToJson();
                onpremBrief = new Dictionary<string, object>();
                onpremBrief["path"] = s.onpremInfo.path;
                onpremBrief["kind"] = s.onpremInfo.kind;
                onpremBrief["kindText"] = s.onpremInfo.kindText;
                onpremBrief["server"] = s.onpremInfo.server;
                onpremBrief["share"] = s.onpremInfo.share;
                onpremBrief["fileSystem"] = s.onpremInfo.fileSystem;
                onpremBrief["watchFiles"] = s.watchFiles;
                onpremBrief["counters"] = s.onprem.Counters().Count;
                var fd = onpremDoc.ContainsKey("files") ? onpremDoc["files"] as Dictionary<string, object> : null;
                if (fd != null)
                {
                    var ft = new Dictionary<string, object>();
                    foreach (var k in new[] { "created", "changed", "renamed", "deleted", "temporary", "overflow", "status" }) if (fd.ContainsKey(k)) ft[k] = fd[k];
                    onpremBrief["files"] = ft;
                }
                onpremBrief["saved"] = "onprem.json";
            }
            var az = new Dictionary<string, object>();
            if (s.resourceId != null) az["resourceId"] = s.resourceId;
            if (s.workspaceId != null) az["workspaceId"] = s.workspaceId;
            var win = new Dictionary<string, object>();
            win["source"] = source;
            win["startUtc"] = Clock.Iso(from);
            win["endUtc"] = Clock.Iso(to);
            if (extra != null) foreach (var kv in extra) win[kv.Key] = kv.Value;
            if (s.probe != null) win["clock"] = ClockText(s.probe);

            var d = new Dictionary<string, object>();
            d["schema"] = "blobperflab.run/1";
            d["tool"] = ToolName;
            d["toolVersion"] = Version;
            d["kind"] = "capture";
            d["runId"] = s.runId;
            d["name"] = s.name;
            d["testCase"] = s.testCase;
            d["subTests"] = s.subTests.Count > 0 ? s.subTests : null;
            d["mode"] = "capture";
            d["status"] = "completed";
            d["startUtc"] = Clock.Iso(from);
            d["endUtc"] = Clock.Iso(to);
            d["durationMs"] = Math.Round((to - from).TotalMilliseconds, 3);
            d["createdUtc"] = Clock.Iso(DateTime.UtcNow);
            d["customer"] = s.customer;
            d["application"] = s.application;
            d["operator"] = s.operatorName;
            d["clientLocation"] = s.clientLocation;
            d["notes"] = s.notes;
            d["target"] = target;
            d["storage"] = s.storage;
            if (onpremBrief != null) d["onprem"] = onpremBrief;
            d["azure"] = az.Count > 0 ? az : null;
            d["window"] = win;
            d["filter"] = s.filter.ToDict();
            d["plan"] = s.plan;
            lock (s.sync)
            {
                d["markers"] = s.markers.ToList();
                d["planned"] = s.planned.Count > 0 ? new Dictionary<string, int>(s.planned) : null;
            }
            d["probe"] = s.probe;
            d["environment"] = new RawJson(s.envJson);
            string json = Json.Serialize(d);
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            File.WriteAllBytes(Path.Combine(dir, "run.json"), bytes);
            if (onpremDoc != null) File.WriteAllText(Path.Combine(dir, "onprem.json"), Json.Serialize(onpremDoc), new UTF8Encoding(false));

            var sm = new Dictionary<string, object>();
            foreach (var k in new[] { "runId", "kind", "name", "testCase", "mode", "status", "startUtc", "endUtc", "customer", "application", "operator", "clientLocation" }) sm[k] = d[k];
            sm["windowStartUtc"] = d["startUtc"];
            sm["windowEndUtc"] = d["endUtc"];
            sm["subTests"] = d["subTests"];
            sm["source"] = source;
            sm["storage"] = s.storage;
            if (onpremBrief != null) sm["onprem"] = onpremBrief;
            sm["filterText"] = s.filter.Describe();
            sm["markers"] = s.markers.Count;
            sm["azure"] = d["azure"];
            sm["target"] = target;
            sm["runJsonSha256"] = Hashing.Sha256Hex(bytes);
            File.WriteAllText(Path.Combine(dir, "summary.json"), Json.Serialize(sm), new UTF8Encoding(false));
            return "{\"runId\":" + Json.Quote(s.runId) + "}";
        }

        // ---------------- KQL ----------------
        // Columns added to every StorageBlobLogs row: caller IP without the port, this tool's own requests, Azure's own
        // services, and the kind of request.
        static string Classify()
        {
            var sb = new StringBuilder();
            sb.Append(@"| extend Ip = iff(CallerIpAddress startswith ""["", extract(@""^\[([^\]]+)\]"", 1, CallerIpAddress), tostring(split(CallerIpAddress, "":"")[0]))").Append('\n');
            sb.Append("| extend Tool = ClientRequestId startswith \"plab-\" or UserAgentHeader has \"AzureStoragePerformanceAnalyzer\", AzureSvc = UserAgentHeader startswith \"SRP/\" or UserAgentHeader startswith \"MicrosoftDefenderForCloud\"\n");
            sb.Append("| extend Kind = case(OperationName in (").Append(ReadOps).Append("), \"Download\", OperationName in (").Append(UploadOps).Append("), \"Upload\", Category == \"StorageDelete\", \"Delete\", Category == \"StorageWrite\", \"Change\", \"Lookup\")");
            return sb.ToString();
        }

        static string KqlPrelude(string account, DateTime from, DateTime to, string match)
        {
            var sb = new StringBuilder();
            sb.Append("let t0 = datetime(").Append(Clock.Iso(from)).Append(");\n");
            sb.Append("let t1 = datetime(").Append(Clock.Iso(to)).Append(");\n");
            sb.Append("let all = StorageBlobLogs\n");
            sb.Append("| where TimeGenerated between (t0 .. t1)\n");
            sb.Append("| where AccountName =~ \"").Append(account).Append("\"\n");
            sb.Append("| where OperationName !in (").Append(InternalOps).Append(")\n");
            sb.Append(Classify()).Append(";\n");
            sb.Append("let base = all\n");
            sb.Append("| where ").Append(match).Append('\n');
            sb.Append("| extend Sc = toint(StatusCode)\n");
            sb.Append("| extend Failed = isnull(Sc) or Sc >= 400, Throttled = MetricResponseType contains \"Throttl\" or MetricResponseType == \"ServerBusyError\";\n");
            return sb.ToString();
        }

        static int SeriesBinSeconds(double windowSec)
        {
            int[] nice = { 1, 2, 5, 10, 15, 30, 60, 120, 300, 600 };
            double want = windowSec / 900.0;
            foreach (int n in nice) if (n >= want) return n;
            return 900;
        }

        // ---------------- document operations ----------------
        // The application's requests on documents (blobs), grouped into the operations an application team names: a new
        // document (uploaded or copied), a read (download or view: the same request to Azure Storage), properties read, an
        // update (new content for a document that was there before, or new properties or metadata), a request on an earlier
        // version or snapshot, a delete and a rename. A write is an update when the document was there before it: the latest
        // successful request on it before the write started (any caller, in the window or up to lookbackHours before) was not
        // a delete, or the write was conditioned on the document's ETag (If-Match). Blocks and appends belong to the commit
        // that follows them. A rename is a native rename (hierarchical namespace) or a copy to a new name followed by a delete
        // of the original within 15 minutes: Azure's own CopyBlobSource record of the copy (same correlation ID) names the
        // source, of which only the account and the decoded path are kept, never the URL. Defines dOps (one row per document
        // operation: Op, Detail, ObjectKey, T0, T1, Requests, Bytes, OpFailed, DurMs) and dRen (the renames).
        static string DocLets(string account, int lookbackHours)
        {
            string acct = "\"" + account + "\"", ver = "(Uri contains \"versionid=\" or Uri contains \"snapshot=\")";
            var sb = new StringBuilder();
            sb.Append("let dKey = (u: string) { strcat(\"/\", tostring(split(tostring(parse_url(u).Host), \".\")[0]), url_decode(tostring(parse_url(u).Path))) };\n");
            sb.Append("let dk = materialize(base\n| where array_length(split(ObjectKey, \"/\")) > 3 and OperationName != \"BlobPreflightRequest\"\n");
            sb.Append("| lookup kind=leftouter (StorageBlobLogs | where TimeGenerated between (t0 .. t1) and AccountName =~ ").Append(acct).Append(" and OperationName == \"CopyBlobSource\" and isnotempty(CorrelationId) | summarize SrcUrl = take_any(ObjectKey) by CorrelationId) on CorrelationId\n");
            sb.Append("| extend S0 = TimeGenerated - coalesce(DurationMs, 0.0) * 1ms, Src = iff(isnotempty(SrcUrl), dKey(SrcUrl), \"\")\n");
            sb.Append("| extend Ver = ").Append(ver).Append(" or SrcUrl contains \"versionid=\" or SrcUrl contains \"snapshot=\" or OperationName in (\"SnapshotBlob\", \"UndeleteBlob\")\n");
            sb.Append("| project TimeGenerated, S0, OperationName, ObjectKey, Src, ConditionsUsed, Sc, Failed, Ver, DurationMs, RequestBodySize, ResponseBodySize, Ip);\n");
            sb.Append("let dRen = materialize(union\n  (dk | where OperationName in (").Append(CopyOps).Append(") and not(Failed) and not(Ver) and isnotempty(Src) and Src != ObjectKey\n");
            sb.Append("    | project CT = TimeGenerated, CS = S0, Dest = ObjectKey, Src\n");
            sb.Append("    | join kind=inner (dk | where OperationName in (").Append(DeleteOps).Append(") and not(Failed) and not(Ver) | project DT = TimeGenerated, Src = ObjectKey) on Src\n");
            sb.Append("    | where DT >= CS and DT <= CT + 15m\n    | summarize End = min(DT) by Src, Dest, CT, Start = CS\n    | extend Native = false),\n");
            sb.Append("  (dk | where OperationName startswith \"RenamePath\" and not(Failed) | project Src = \"\", Dest = ObjectKey, CT = datetime(null), Start = S0, End = TimeGenerated, Native = true));\n");
            sb.Append("let dW = materialize(dk\n| where not(Ver) and OperationName in (").Append(UploadOps).Append(")\n");
            sb.Append("| extend Commit = not(Failed) and OperationName in (").Append(CommitOps).Append(")\n");
            sb.Append("| order by ObjectKey asc, TimeGenerated asc\n| extend Sess = row_cumsum(iff(Commit, 1, 0), ObjectKey != prev(ObjectKey)) - iff(Commit, 1, 0)\n");
            sb.Append("| summarize Start = min(S0), W = maxif(TimeGenerated, Commit), WS = maxif(S0, Commit), Last = max(TimeGenerated), Requests = count(), Parts = countif(OperationName in (").Append(PartOps).Append(")), Bytes = sum(RequestBodySize), FailedReq = countif(Failed), Commits = countif(Commit), IfMatch = countif(ConditionsUsed contains \"If-Match\") > 0, Copy = countif(Commit and OperationName in (").Append(CopyOps).Append(")) > 0, Ip = take_any(Ip) by ObjectKey, Sess);\n");
            sb.Append("let dWk = dW | where Commits > 0 | distinct ObjectKey;\n");
            sb.Append("let dEv = union (all | where ObjectKey in (dWk)), (StorageBlobLogs | where TimeGenerated between ((t0 - ").Append(lookbackHours).Append("h) .. t0) | where AccountName =~ ").Append(acct).Append(" | where ObjectKey in (dWk))\n");
            sb.Append("| where toint(StatusCode) between (200 .. 399) and OperationName !in (\"PutBlock\", \"PutBlockFromURL\", \"AppendFile\", \"CreatePathFile\", \"GetBlockList\", \"BlobPreflightRequest\", ").Append(InternalOps).Append(") and not").Append(ver).Append('\n');
            sb.Append("| project ET = TimeGenerated, ObjectKey, Del = OperationName in (").Append(DeleteOps).Append(");\n");
            sb.Append("let dEx = dW | where Commits > 0 | project ObjectKey, W, WS | join kind=inner dEv on ObjectKey | where ET < WS | summarize arg_max(ET, Del) by ObjectKey, W | project ObjectKey, W, Existed = not(Del);\n");
            sb.Append("let dWs = dW\n| join kind=leftouter dEx on ObjectKey, W\n| join kind=leftouter (dRen | where not(Native) | project ObjectKey = Dest, W = CT, Ren = true) on ObjectKey, W\n");
            sb.Append("| project ObjectKey, Start, W, Last, Requests, Parts, Bytes, FailedReq, Commits, Copy, Ip, Upd = IfMatch or coalesce(Existed, false), Ren = coalesce(Ren, false);\n");
            sb.Append("let dRd = dRen | where not(Native) | project ObjectKey = Src, TimeGenerated = End, RenDel = true;\n");
            string cols = "ObjectKey, T0 = S0, T1 = TimeGenerated, Requests = tolong(1)";
            sb.Append("let dOps = union\n");
            sb.Append("  (dWs | where not(Ren) and (Commits > 0 or FailedReq > 0) | project Op = iff(Upd, \"Update\", \"Upload\"), Detail = case(Upd, \"Content replaced\", Copy, \"Copy of another document\", \"New document\"), ObjectKey, T0 = Start, T1 = Last, Requests = tolong(Requests), Bytes = tolong(Bytes), OpFailed = Commits == 0, DurMs = iff(Commits > 0, (W - Start) / 1ms, real(null))),\n");
            sb.Append("  (dk | where not(Ver) and OperationName in (").Append(ReadOps).Append(") | project Op = \"Read\", Detail = \"Content (download or view)\", ").Append(cols).Append(", Bytes = tolong(ResponseBodySize), OpFailed = Failed, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (dk | where not(Ver) and OperationName in (").Append(PropReadOps).Append(") | project Op = \"Read\", Detail = iff(Sc == 404, \"Existence check (not found)\", \"Properties only\"), ").Append(cols).Append(", Bytes = tolong(ResponseBodySize), OpFailed = Failed and Sc != 404, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (dk | where not(Ver) and OperationName in (").Append(PropWriteOps).Append(") | project Op = \"Update\", Detail = \"Properties or metadata\", ").Append(cols).Append(", Bytes = tolong(RequestBodySize), OpFailed = Failed, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (dk | where not(Ver) and OperationName in (").Append(DeleteOps).Append(") | join kind=leftouter dRd on ObjectKey, TimeGenerated | where not(coalesce(RenDel, false)) | project Op = \"Delete\", Detail = \"Document deleted\", ").Append(cols).Append(", Bytes = tolong(0), OpFailed = Failed, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (dk | where Ver | project Op = \"Version\", Detail = case(OperationName == \"SnapshotBlob\", \"Snapshot created\", OperationName == \"UndeleteBlob\", \"Deleted document restored\", OperationName in (").Append(CopyOps).Append("), \"Earlier version restored\", OperationName in (").Append(ReadOps).Append("), \"Earlier version read\", OperationName in (").Append(PropReadOps).Append("), \"Earlier version: properties read\", OperationName in (").Append(DeleteOps).Append("), \"Earlier version deleted\", \"Other request on an earlier version\"), ").Append(cols).Append(", Bytes = tolong(RequestBodySize + ResponseBodySize), OpFailed = Failed, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (base | where OperationName == \"ListBlobs\" and Uri contains \"include=\" and (Uri contains \"versions\" or Uri contains \"snapshots\") | project Op = \"Version\", Detail = \"Versions listed\", ObjectKey, T0 = TimeGenerated - DurationMs * 1ms, T1 = TimeGenerated, Requests = tolong(1), Bytes = tolong(ResponseBodySize), OpFailed = Failed, DurMs = todouble(DurationMs)),\n");
            sb.Append("  (dRen | project Op = \"Rename\", Detail = iff(Native, \"Renamed in place\", \"Copied to the new name, original deleted\"), ObjectKey = Dest, T0 = Start, T1 = End, Requests = tolong(iff(Native, 1, 2)), Bytes = tolong(0), OpFailed = false, DurMs = (End - Start) / 1ms),\n");
            sb.Append("  (dk | where OperationName startswith \"RenamePath\" and Failed | project Op = \"Rename\", Detail = \"Renamed in place\", ").Append(cols).Append(", Bytes = tolong(0), OpFailed = true, DurMs = todouble(DurationMs));\n");
            return sb.ToString();
        }

        // Per operation and detail, and per operation ("*": its documents counted once across the details). DocsOk: documents
        // with at least one successful operation.
        const string DocOpsAggs = "Ops = count(), Requests = sum(Requests), Docs = dcount(ObjectKey), DocsOk = dcountif(ObjectKey, not(OpFailed)), Bytes = sum(Bytes), Failed = countif(OpFailed), Dur50 = percentile(DurMs, 50), Dur95 = percentile(DurMs, 95), DurMax = max(DurMs), First = min(T0), Last = max(T1)";
        const string DocOpsSummary = "dOps | summarize " + DocOpsAggs + " by Op, Detail | union (dOps | summarize " + DocOpsAggs + " by Op | extend Detail = \"*\") | order by Op asc, Detail asc";

        static int BusyStepMs(double windowSec)
        {
            return windowSec <= 7200 ? 250 : windowSec <= 43200 ? 1000 : 5000;
        }

        static string ActivityKql(string account, DateTime from, DateTime to, CaptureFilter f, int binSec, DateTime m0, DateTime m1)
        {
            const string Pcts = "E2E50 = percentile(DurationMs, 50), E2E95 = percentile(DurationMs, 95), E2E99 = percentile(DurationMs, 99)";
            int stepMs = BusyStepMs((to - from).TotalSeconds);
            var sb = new StringBuilder(KqlPrelude(account, from, to, f.Kql(account)));
            // Each request spread over the time slices it was running in, with the milliseconds it ran in each (Ov): requests in
            // flight per slice = sum(Ov) / slice length, so a 5 ms request counts for 5 ms of a slice, not the whole slice.
            sb.Append("let bins = materialize(base\n| extend S0 = TimeGenerated - coalesce(DurationMs, 0.0) * 1ms, Doc = not(Failed) and ((Kind == \"Download\" and ResponseBodySize >= 65536) or (Kind == \"Upload\" and RequestBodySize >= 65536))\n| extend B0 = bin(S0, ").Append(stepMs).Append("ms), B1 = bin(TimeGenerated, ").Append(stepMs).Append("ms)\n");
            sb.Append("| mv-expand B = range(B0, B1, ").Append(stepMs).Append("ms) to typeof(datetime)\n| extend Ov = max_of(0.0, (min_of(TimeGenerated, B + ").Append(stepMs).Append("ms) - max_of(S0, B)) / 1ms)\n| project B, Kind, Doc, Ov);\n");
            sb.Append(DocLets(account, ExistLookbackDays * 24));
            // One row per upload: the requests that save one version of a blob (its blocks, then the commit). A document
            // uploaded and later saved again counts twice; the copies of renames are not uploads.
            sb.Append("let files = dWs | where not(Ren)\n");
            sb.Append("| project ObjectKey, Start, End = Last, Committed = W, Requests, Parts, Bytes, FailedRequests = FailedReq, Ip, Update = Upd, DurMs = iff(isnull(W), real(null), (W - Start) / 1ms);\n");
            // 0 scope: everything in the window, before the filter
            sb.Append("all | summarize All = count(), Tool = countif(Tool), Azure = countif(AzureSvc), First = min(TimeGenerated), Last = max(TimeGenerated), LastIngest = max(ingestion_time());\n");
            // 1 overview
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), Throttled = countif(Throttled), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), First = min(TimeGenerated), Last = max(TimeGenerated), FirstStart = min(TimeGenerated - DurationMs * 1ms), BusyMs = sum(DurationMs), LastIngest = max(ingestion_time()), IngestAvgMs = avg((ingestion_time() - TimeGenerated) / 1ms), IngestMaxMs = max((ingestion_time() - TimeGenerated) / 1ms), Callers = dcount(Ip), Blobs = dcount(ObjectKey), ").Append(Pcts).Append(", E2EAvg = avg(DurationMs), Srv50 = percentile(ServerLatencyMs, 50), Srv95 = percentile(ServerLatencyMs, 95), SrvAvg = avg(ServerLatencyMs);\n");
            // 2 operations
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), Throttled = countif(Throttled), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), ").Append(Pcts).Append(", E2EAvg = avg(DurationMs), E2EMax = max(DurationMs), Srv50 = percentile(ServerLatencyMs, 50), Srv95 = percentile(ServerLatencyMs, 95), Srv99 = percentile(ServerLatencyMs, 99), SrvAvg = avg(ServerLatencyMs), Net50 = percentile(DurationMs - ServerLatencyMs, 50), Net95 = percentile(DurationMs - ServerLatencyMs, 95), BusyMs = sum(DurationMs), First = min(TimeGenerated - DurationMs * 1ms), Last = max(TimeGenerated) by Kind, OperationName | order by Requests desc;\n");
            // 3 minutes
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), Throttled = countif(Throttled), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), E2E95 = percentile(DurationMs, 95), E2EAvg = avg(DurationMs), SrvAvg = avg(ServerLatencyMs), BusyMs = sum(DurationMs) by Minute = bin(TimeGenerated, 1m), Kind | order by Minute asc;\n");
            // 4 series at binSec seconds
            sb.Append("base | summarize Requests = count(), Uploads = countif(Kind == \"Upload\"), Downloads = countif(Kind == \"Download\"), Lookups = countif(Kind == \"Lookup\"), Changes = countif(Kind in (\"Change\", \"Delete\")), Failed = countif(Failed), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), BusyMs = sum(DurationMs), UploadMs = sumif(DurationMs, Kind == \"Upload\"), DownloadMs = sumif(DurationMs, Kind == \"Download\"), LookupMs = sumif(DurationMs, Kind == \"Lookup\") by T = bin(TimeGenerated, ").Append(binSec).Append("s) | order by T asc;\n");
            // 5 requests per second, per kind and in total
            sb.Append("base | summarize N = count() by S = bin(TimeGenerated, 1s), Kind | summarize Peak = max(N), P99 = percentile(N, 99), P95 = percentile(N, 95), P50 = percentile(N, 50), ActiveSeconds = count(), Total = sum(N) by Kind | union (base | summarize N = count() by S = bin(TimeGenerated, 1s) | summarize Peak = max(N), P99 = percentile(N, 99), P95 = percentile(N, 95), P50 = percentile(N, 50), ActiveSeconds = count(), Total = sum(N) | extend Kind = \"All\");\n");
            // 6 busiest seconds
            sb.Append("base | summarize Requests = count(), Uploads = countif(Kind == \"Upload\"), Downloads = countif(Kind == \"Download\"), Failed = countif(Failed), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), E2E95 = percentile(DurationMs, 95) by S = bin(TimeGenerated, 1s) | top 12 by Requests desc;\n");
            // 7 callers
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), First = min(TimeGenerated), Last = max(TimeGenerated), Ops = make_set(OperationName, 12) by Ip, AuthenticationType, ObjectId = RequesterObjectId, AppId = RequesterAppId, Upn = RequesterUpn, UserAgent = substring(UserAgentHeader, 0, 200) | extend Ops = strcat_array(Ops, \", \") | top 50 by Requests desc;\n");
            // 8 errors
            sb.Append("base | where Failed or MetricResponseType != \"Success\" | summarize Requests = count(), First = min(TimeGenerated), Last = max(TimeGenerated), Example = take_any(ObjectKey) by OperationName, StatusCode, StatusText, MetricResponseType | top 50 by Requests desc;\n");
            // 9 uploads per file, aggregate; 10 the files
            sb.Append("files | summarize Files = count(), CommittedFiles = countif(isnotnull(Committed)), NewFiles = countif(isnotnull(Committed) and not(Update)), UpdatedFiles = countif(isnotnull(Committed) and Update), Documents = dcountif(ObjectKey, isnotnull(Committed)), Bytes = sum(Bytes), BytesCommitted = sumif(Bytes, isnotnull(Committed)), MultiPart = countif(Parts > 0), Dur50 = percentile(DurMs, 50), Dur95 = percentile(DurMs, 95), Dur99 = percentile(DurMs, 99), DurMax = max(DurMs), DurAvg = avg(DurMs), FirstStart = min(Start), LastCommit = max(Committed), FailedRequests = sum(FailedRequests);\n");
            sb.Append("files | order by Start asc | take 2000;\n");
            // 11 request sizes
            sb.Append("base | where Kind in (\"Upload\", \"Download\") and not(Failed) | extend Bytes = iff(Kind == \"Upload\", RequestBodySize, ResponseBodySize) | extend Bucket = case(Bytes < 65536, 1, Bytes < 1048576, 2, Bytes < 8388608, 3, Bytes < 67108864, 4, 5) | summarize Requests = count(), Bytes = sum(Bytes), SumMs = sum(DurationMs), E2E50 = percentile(DurationMs, 50), E2E95 = percentile(DurationMs, 95), Srv50 = percentile(ServerLatencyMs, 50) by Kind, OperationName, Bucket | order by Kind asc, OperationName asc, Bucket asc;\n");
            // 12 slowest data requests
            sb.Append("base | where Kind in (\"Upload\", \"Download\") | top 25 by DurationMs desc | project TimeGenerated, OperationName, StatusCode, DurationMs, ServerLatencyMs, RequestBodySize, ResponseBodySize, ObjectKey, Ip;\n");
            // 13 containers and top-level folders
            sb.Append("base | extend P = split(ObjectKey, \"/\") | extend Container = tostring(P[2]), Folder = iff(array_length(P) > 4, tostring(P[3]), \"\") | summarize Requests = count(), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), Blobs = dcount(ObjectKey) by Container, Folder | top 30 by Requests desc;\n");
            // 14 how the requests were made
            sb.Append("base | summarize Requests = count() by TlsVersion, AuthenticationType, Protocol, TrafficClassification | order by Requests desc;\n");
            // 15 every caller per operation over the Azure Monitor query range, to check the logs are complete
            sb.Append("StorageBlobLogs | where TimeGenerated >= datetime(").Append(Clock.Iso(m0)).Append(") and TimeGenerated < datetime(").Append(Clock.Iso(m1)).Append(") | where AccountName =~ \"").Append(account).Append("\" and OperationName !in (").Append(InternalOps).Append(") | summarize Requests = count() by OperationName | order by Requests desc;\n");
            // 16 busy time and requests in flight, per kind and in total. F = requests in flight averaged over a slice; busy time
            // counts each slice for the part of it that had a request running (at most the whole slice). UploadDoc/DownloadDoc:
            // successful transfers of 64 KiB or more (documents), so small reads mixed into a window do not dilute their rate.
            string perSlice = "summarize Slices = count(), BusyMs = sum(min_of(1.0, F)) * " + stepMs + ", SumMs = sum(F) * " + stepMs + ", Peak = max(F), P95 = percentile(F, 95)";
            sb.Append("bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B, Kind | ").Append(perSlice).Append(" by Kind | union (bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B | ").Append(perSlice).Append(" | extend Kind = \"All\") | union (bins | where Doc | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B, Kind | ").Append(perSlice).Append(" by Kind | extend Kind = strcat(Kind, \"Doc\")) | extend Avg = iff(BusyMs > 0, SumMs / BusyMs, 0.0), SliceMs = ").Append(stepMs).Append(";\n");
            // 17 requests in flight per timeline bin: average over the bin and the busiest slice in it
            sb.Append("bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B | summarize Peak = max(F), Total = sum(F) by T = bin(B, ").Append(binSec).Append("s) | extend Avg = Total * ").Append(stepMs).Append(" / ").Append(binSec * 1000).Append(".0 | project T, Avg, Peak | order by T asc;\n");
            // 18 distinct documents read (successful reads of 64 KiB or more) and distinct blobs deleted
            sb.Append("base | where not(Failed) and ((Kind == \"Download\" and ResponseBodySize >= 65536) or Kind == \"Delete\") | summarize by Kind, ObjectKey | summarize Blobs = count() by Kind;\n");
            string match = f.Kql(account);
            // 19 every request in the window by kind, and whether it was counted or left out (this tool, Azure's own services,
            // or a caller the filter does not match)
            sb.Append("all | summarize Requests = count(), First = min(TimeGenerated), Last = max(TimeGenerated) by Kind, Reason = case((").Append(match).Append("), \"Counted\", Tool, \"Tool\", AzureSvc, \"Azure\", \"Filter\");\n");
            // 20 the callers the filter leaves out, other than this tool and Azure's own services
            sb.Append("all | where not(").Append(match).Append(") and not(Tool) and not(AzureSvc) | summarize Requests = count(), Last = max(TimeGenerated), Kinds = make_set(Kind, 5) by Ip, AuthenticationType, UserAgent = substring(UserAgentHeader, 0, 160) | extend Kinds = strcat_array(Kinds, \", \") | top 10 by Requests desc;\n");
            // 21 requests that match the filter (not this tool, not Azure's own services) in the hour before and after the window,
            // by kind: a test that ran before Start or after Stop
            sb.Append("StorageBlobLogs\n| where TimeGenerated between ((t0 - ").Append(NearbyMinutes).Append("m) .. (t1 + ").Append(NearbyMinutes).Append("m)) and (TimeGenerated < t0 or TimeGenerated > t1)\n| where AccountName =~ \"").Append(account).Append("\" and OperationName !in (").Append(InternalOps).Append(")\n").Append(Classify()).Append('\n');
            sb.Append("| where (").Append(match).Append(") and not(Tool) and not(AzureSvc)\n");
            sb.Append("| summarize Requests = count(), First = min(TimeGenerated), Last = max(TimeGenerated), Callers = dcount(Ip), Example = take_any(strcat(Ip, \" \", substring(UserAgentHeader, 0, 80))) by Side = iff(TimeGenerated < t0, \"Before\", \"After\"), Kind;\n");
            // 22 the busiest single blobs: their peak requests in one second, against the target for a single blob
            sb.Append("base | where isnotempty(ObjectKey) | summarize N = count() by ObjectKey, S = bin(TimeGenerated, 1s) | summarize Peak = max(N), Requests = sum(N), Seconds = count() by ObjectKey | top 5 by Peak desc;\n");
            // 23 document operations: uploads of new documents, reads, updates, versions, deletes and renames
            sb.Append(DocOpsSummary).Append(";\n");
            // 24 the renames, oldest first
            sb.Append("dRen | top 500 by Start asc | project Src, Dest, Start, End, DurMs = (End - Start) / 1ms, Native");
            return sb.ToString();
        }

        static string CaptureRowsKql(string account, DateTime from, DateTime to, CaptureFilter f)
        {
            var sb = new StringBuilder(KqlPrelude(account, from, to, f.Kql(account)));
            // Failed requests first, so the row limit drops successful ones rather than the evidence of a problem.
            sb.Append("base\n| extend Pri = iff(Failed, 0, 1)\n| order by Pri asc, TimeGenerated asc\n| take ").Append(CaptureRowLimit).Append('\n');
            sb.Append("| project TimeGenerated, OperationName, StatusCode, StatusText, DurationMs, ServerLatencyMs, RequestHeaderSize, RequestBodySize, ResponseHeaderSize, ResponseBodySize, ClientRequestId, CorrelationId, CallerIpAddress, AuthenticationType, RequesterObjectId, RequesterAppId, RequesterUpn, TlsVersion, Protocol, UserAgentHeader, ObjectKey, MetricResponseType, Category\n");
            sb.Append("| order by TimeGenerated asc");
            return sb.ToString();
        }

        // The window and filter recorded in a capture's run.json (never changed afterwards).
        sealed class CaptureDef
        {
            public string account, workspaceId;
            public DateTime from, to;
            public CaptureFilter filter;
        }

        CaptureDef ReadCaptureDef(string dir)
        {
            var run = Json.Obj(Json.Parse(File.ReadAllText(Path.Combine(dir, "run.json"), Encoding.UTF8)));
            if (Json.Str(run, "kind", "") != "capture") throw new ApiError(400, "Not an application activity capture.");
            var c = new CaptureDef();
            c.account = Json.Str(Json.Obj(Json.Get(run, "target")), "accountName", "");
            if (!AccountNameRx.IsMatch(c.account ?? "")) throw new ApiError(400, "The capture has no valid storage account name.");
            c.from = ParseUtc(Json.Str(run, "startUtc", ""));
            c.to = ParseUtc(Json.Str(run, "endUtc", ""));
            c.filter = CaptureFilter.From(Json.Obj(Json.Get(run, "filter")));
            c.workspaceId = Json.Str(Json.Obj(Json.Get(run, "azure")), "workspaceId", null);
            return c;
        }

        static string WorkspaceFrom(Dictionary<string, object> b, string fallback)
        {
            string ws = (Json.Str(b, "workspaceId", "") ?? "").Trim();
            if (ws.Length == 0) ws = fallback ?? "";
            if (!GuidRx.IsMatch(ws)) throw new ApiError(400, "Enter the Log Analytics workspace ID (the GUID 'Workspace ID' / customerId, not the resource ID).");
            return ws.ToLowerInvariant();
        }

        static async Task<KeyValuePair<int, string>> LaQuery(string ws, string token, string kql, DateTime from, DateTime to)
        {
            var body = new Dictionary<string, object>();
            body["query"] = kql;
            body["timespan"] = Clock.Iso(from) + "/" + Clock.Iso(to);
            return await AzureCall(HttpMethod.Post, "https://api.loganalytics.azure.com/v1/workspaces/" + ws + "/query", token, Json.Serialize(body)).ConfigureAwait(false);
        }

        static bool TableMissing(KeyValuePair<int, string> r)
        {
            return r.Key != 200 && (r.Value ?? "").IndexOf("Failed to resolve table", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        // Tables of a Log Analytics response, as {columns: [names], types: [types], rows: [[...]]}.
        static List<Dictionary<string, object>> LaTables(string json)
        {
            var outList = new List<Dictionary<string, object>>();
            foreach (var t in Json.Arr(Json.Get(TryObj(json), "tables")) ?? new List<object>())
            {
                var td = Json.Obj(t);
                var cols = Json.Arr(Json.Get(td, "columns")) ?? new List<object>();
                var d = new Dictionary<string, object>();
                d["columns"] = cols.Select(c => (object)Json.Str(Json.Obj(c), "name", "")).ToList();
                d["types"] = cols.Select(c => (object)Json.Str(Json.Obj(c), "type", "")).ToList();
                d["rows"] = Json.Arr(Json.Get(td, "rows")) ?? new List<object>();
                outList.Add(d);
            }
            return outList;
        }

        static List<Dictionary<string, object>> TableRows(Dictionary<string, object> t)
        {
            var res = new List<Dictionary<string, object>>();
            if (t == null) return res;
            var cols = Json.Arr(Json.Get(t, "columns")) ?? new List<object>();
            foreach (var r in Json.Arr(Json.Get(t, "rows")) ?? new List<object>())
            {
                var row = Json.Arr(r);
                if (row == null) continue;
                var d = new Dictionary<string, object>();
                for (int i = 0; i < cols.Count && i < row.Count; i++) d[(string)cols[i]] = row[i];
                res.Add(d);
            }
            return res;
        }

        static DateTime? RowTime(Dictionary<string, object> r, string key)
        {
            string s = Json.Str(r, key, null);
            DateTime t;
            if (!string.IsNullOrEmpty(s) && DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) return t;
            return null;
        }

        // Rates and key figures derived once from the tables, used by the report and by the list of runs.
        // Busy time of a row of the busy table (older analyses: every touched slice counted whole).
        static double BusyMsOf(Dictionary<string, object> r)
        {
            double v = Json.Num(r, "BusyMs", double.NaN);
            return double.IsNaN(v) ? Json.Num(r, "Slices", 0) * Json.Num(r, "SliceMs", 0) : Math.Round(v, 1);
        }

        static Dictionary<string, object> Derive(Dictionary<string, Dictionary<string, object>> tables, DateTime from, DateTime to)
        {
            var d = new Dictionary<string, object>();
            var ops = TableRows(tables.ContainsKey("operations") ? tables["operations"] : null);
            var busy = TableRows(tables.ContainsKey("busy") ? tables["busy"] : null);
            var sizes = TableRows(tables.ContainsKey("sizes") ? tables["sizes"] : null);
            foreach (var kind in new[] { "Upload", "Download" })
            {
                var rows = ops.Where(r => Json.Str(r, "Kind", "") == kind).ToList();
                if (rows.Count == 0) continue;
                var k = new Dictionary<string, object>();
                double bytes = rows.Sum(r => Json.Num(r, kind == "Upload" ? "BytesIn" : "BytesOut", 0));
                var starts = rows.Select(r => RowTime(r, "First")).Where(x => x.HasValue).Select(x => x.Value).ToList();
                var ends = rows.Select(r => RowTime(r, "Last")).Where(x => x.HasValue).Select(x => x.Value).ToList();
                k["requests"] = rows.Sum(r => Json.Num(r, "Requests", 0));
                k["failed"] = rows.Sum(r => Json.Num(r, "Failed", 0));
                k["bytes"] = bytes;
                if (starts.Count > 0 && ends.Count > 0)
                {
                    DateTime a = starts.Min(), b = ends.Max();
                    double ms = (b - a).TotalMilliseconds;
                    k["startUtc"] = Clock.Iso(a);
                    k["endUtc"] = Clock.Iso(b);
                    k["spanMs"] = Math.Round(ms, 1);
                    if (ms > 0) k["spanMiBps"] = Math.Round(bytes / 1048576.0 / (ms / 1000.0), 4);
                }
                var bk = busy.FirstOrDefault(r => Json.Str(r, "Kind", "") == kind);
                if (bk != null)
                {
                    double busyMs = BusyMsOf(bk);
                    k["busyMs"] = busyMs;
                    k["peakInFlight"] = Math.Round(Json.Num(bk, "Peak", 0), 2);
                    if (busyMs > 0) k["mibps"] = Math.Round(bytes / 1048576.0 / (busyMs / 1000.0), 4);
                }
                if (!k.ContainsKey("mibps") && k.ContainsKey("spanMiBps")) k["mibps"] = k["spanMiBps"];
                // Documents: successful transfers of 64 KiB or more, over the time such transfers were running.
                var docRows = sizes.Where(r => Json.Str(r, "Kind", "") == kind && Json.Num(r, "Bucket", 1) >= 2).ToList();
                var bd = busy.FirstOrDefault(r => Json.Str(r, "Kind", "") == kind + "Doc");
                if (docRows.Count > 0 && bd != null)
                {
                    var doc = new Dictionary<string, object>();
                    double docBytes = docRows.Sum(r => Json.Num(r, "Bytes", 0)), docMs = BusyMsOf(bd);
                    doc["requests"] = docRows.Sum(r => Json.Num(r, "Requests", 0));
                    doc["bytes"] = docBytes;
                    doc["busyMs"] = docMs;
                    doc["peakInFlight"] = Math.Round(Json.Num(bd, "Peak", 0), 2);
                    if (docMs > 0) doc["mibps"] = Math.Round(docBytes / 1048576.0 / (docMs / 1000.0), 4);
                    k["docs"] = doc;
                }
                d[kind == "Upload" ? "upload" : "download"] = k;
            }
            var ball = busy.FirstOrDefault(r => Json.Str(r, "Kind", "") == "All");
            if (ball != null)
            {
                d["busyMs"] = BusyMsOf(ball);
                d["peakInFlight"] = Math.Round(Json.Num(ball, "Peak", 0), 2);
                d["p95InFlight"] = Math.Round(Json.Num(ball, "P95", 0), 2);
                d["sliceMs"] = Json.Num(ball, "SliceMs", 0);
            }
            var ov = TableRows(tables.ContainsKey("overview") ? tables["overview"] : null).FirstOrDefault();
            if (ov != null)
            {
                d["requests"] = Json.Num(ov, "Requests", 0);
                d["failed"] = Json.Num(ov, "Failed", 0);
                d["throttled"] = Json.Num(ov, "Throttled", 0);
                d["e2eP50"] = Json.Num(ov, "E2E50", double.NaN);
                d["e2eP95"] = Json.Num(ov, "E2E95", double.NaN);
                d["serverP95"] = Json.Num(ov, "Srv95", double.NaN);
                var a = RowTime(ov, "FirstStart");
                var b = RowTime(ov, "Last");
                if (a.HasValue && b.HasValue && b.Value > a.Value)
                {
                    double ms = (b.Value - a.Value).TotalMilliseconds;
                    d["activeMs"] = Math.Round(ms, 1);
                    d["opsPerSec"] = Math.Round(Json.Num(ov, "Requests", 0) / (ms / 1000.0), 3);
                    d["avgInFlight"] = Math.Round(Json.Num(ov, "BusyMs", 0) / ms, 3);
                }
            }
            var all = TableRows(tables.ContainsKey("seconds") ? tables["seconds"] : null).FirstOrDefault(r => Json.Str(r, "Kind", "") == "All");
            if (all != null)
            {
                d["peakOpsPerSec"] = Json.Num(all, "Peak", 0);
                d["p95OpsPerSec"] = Json.Num(all, "P95", 0);
                // Over the seconds with at least one request, like the peak and p95: a single 35 ms request is 1 per second, not 29.
                double secs = Json.Num(all, "ActiveSeconds", 0);
                if (secs > 0) d["opsPerSec"] = Math.Round(Json.Num(all, "Total", 0) / secs, 3);
            }
            var up = TableRows(tables.ContainsKey("uploads") ? tables["uploads"] : null).FirstOrDefault();
            if (up != null && Json.Num(up, "Files", 0) > 0)
            {
                d["filesUploaded"] = Json.Num(up, "CommittedFiles", 0);
                d["fileP50Ms"] = Json.Num(up, "Dur50", double.NaN);
                d["fileP95Ms"] = Json.Num(up, "Dur95", double.NaN);
            }
            foreach (var r in TableRows(tables.ContainsKey("blobCounts") ? tables["blobCounts"] : null))
            {
                string kind = Json.Str(r, "Kind", "");
                if (kind == "Download") d["documentsRead"] = Json.Num(r, "Blobs", 0);
                else if (kind == "Delete") d["blobsDeleted"] = Json.Num(r, "Blobs", 0);
            }
            // Documents per operation (each counted once across the details of the operation); renames are counted per rename.
            // Documents read: downloaded or viewed, of any size, each counted once (reads of an earlier version apart).
            if (tables.ContainsKey("docOps")) d["documentsRead"] = 0.0;
            foreach (var r in TableRows(tables.ContainsKey("docOps") ? tables["docOps"] : null))
            {
                string op = Json.Str(r, "Op", ""), detail = Json.Str(r, "Detail", "");
                if (op == "Read" && detail == "Content (download or view)") d["documentsRead"] = Json.Num(r, "DocsOk", 0);
                if (detail != "*") continue;
                if (op == "Upload") d["documentsUploaded"] = Json.Num(r, "DocsOk", 0);
                else if (op == "Update") d["documentsUpdated"] = Json.Num(r, "DocsOk", 0);
                else if (op == "Rename") d["documentsRenamed"] = Json.Num(r, "Ops", 0) - Json.Num(r, "Failed", 0);
                else if (op == "Delete") d["documentsDeleted"] = Json.Num(r, "DocsOk", 0);
            }
            d["windowMs"] = Math.Round((to - from).TotalMilliseconds, 1);
            return d;
        }

        // ---------------- analysis of a capture (Log Analytics) ----------------
        Job ActivityJob(string id, string dir, Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Log Analytics");
            var c = ReadCaptureDef(dir);
            string ws = WorkspaceFrom(b, c.workspaceId);
            int binSec = SeriesBinSeconds((c.to - c.from).TotalSeconds);
            DateTime m0 = new DateTime(c.from.Year, c.from.Month, c.from.Day, c.from.Hour, c.from.Minute, 0, DateTimeKind.Utc).AddMinutes(-2);
            DateTime m1 = new DateTime(c.to.Year, c.to.Month, c.to.Day, c.to.Hour, c.to.Minute, 0, DateTimeKind.Utc).AddMinutes(3);
            string kql = ActivityKql(c.account, c.from, c.to, c.filter, binSec, m0, m1);
            return StartJob("azure-activity", async (job) =>
            {
                job.message = "Querying StorageBlobLogs";
                job.progress = 0.2;
                var res = await LaQuery(ws, token, kql, c.from.AddDays(-ExistLookbackDays).AddMinutes(-1), c.to.AddMinutes(NearbyMinutes + 1)).ConfigureAwait(false);
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azureactivity/1";
                doc["source"] = "loganalytics-rest";
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["workspaceId"] = ws;
                doc["accountName"] = c.account;
                doc["from"] = Clock.Iso(c.from);
                doc["to"] = Clock.Iso(c.to);
                doc["metricFrom"] = Clock.Iso(m0);
                doc["metricTo"] = Clock.Iso(m1);
                doc["binSec"] = binSec;
                doc["filter"] = c.filter.ToDict();
                doc["query"] = kql;
                doc["settled"] = (DateTime.UtcNow - c.to).TotalMinutes >= 20;
                if (TableMissing(res))
                {
                    doc["tableMissing"] = true;
                    doc["tables"] = new Dictionary<string, object>();
                }
                else
                {
                    if (res.Key != 200) throw new InvalidOperationException("Log Analytics query failed: " + AzureError(res));
                    var list = LaTables(res.Value);
                    var tables = new Dictionary<string, Dictionary<string, object>>();
                    for (int i = 0; i < ActivityTables.Length && i < list.Count; i++) tables[ActivityTables[i]] = list[i];
                    if (list.Count != ActivityTables.Length) doc["warning"] = "Log Analytics returned " + list.Count + " result tables instead of " + ActivityTables.Length + ".";
                    doc["tables"] = tables;
                    doc["derived"] = Derive(tables, c.from, c.to);
                }
                string json = Json.Serialize(doc);
                string path = Path.Combine(dir, "azure-activity.json");
                ReadOnly.LocalWrite(path);
                File.WriteAllText(path, json, new UTF8Encoding(false));
                UpdateCaptureSummary(dir, doc);
                var derived = Json.Obj(Json.Get(doc, "derived"));
                return "{\"saved\":\"azure-activity.json\",\"requests\":" + Json.Num(derived, "requests", 0).ToString(CultureInfo.InvariantCulture) + ",\"tableMissing\":" + (doc.ContainsKey("tableMissing") ? "true" : "false") + ",\"settled\":" + ((bool)doc["settled"] ? "true" : "false") + "}";
            });
        }

        // A sample of the matching request rows themselves (failed requests first), for the report table and the AI pack.
        Job CaptureLogsJob(string dir, Dictionary<string, object> b, string token)
        {
            var c = ReadCaptureDef(dir);
            string ws = WorkspaceFrom(b, c.workspaceId);
            string kql = CaptureRowsKql(c.account, c.from, c.to, c.filter);
            return StartJob("azure-logs", async (job) =>
            {
                job.message = "Querying StorageBlobLogs";
                var res = await LaQuery(ws, token, kql, c.from.AddMinutes(-5), c.to.AddMinutes(5)).ConfigureAwait(false);
                if (res.Key != 200) throw new InvalidOperationException("Log Analytics query failed: " + AzureError(res));
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azurelogs/1";
                doc["source"] = "loganalytics-rest";
                doc["workspaceId"] = ws;
                doc["mode"] = "capture";
                doc["query"] = kql;
                doc["rowLimit"] = CaptureRowLimit;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["response"] = new RawJson(res.Value);
                string path = Path.Combine(dir, "azure-logs.json");
                ReadOnly.LocalWrite(path);
                File.WriteAllText(path, Json.Serialize(doc), new UTF8Encoding(false));
                var t = LaTables(res.Value).FirstOrDefault();
                int rows = t != null ? ((List<object>)t["rows"]).Count : 0;
                return "{\"saved\":\"azure-logs.json\",\"rows\":" + rows + "}";
            });
        }

        void UpdateCaptureSummary(string dir, Dictionary<string, object> doc)
        {
            string p = Path.Combine(dir, "summary.json");
            var sm = Json.Obj(Json.Parse(File.ReadAllText(p, Encoding.UTF8)));
            if (sm == null) return;
            var a = new Dictionary<string, object>();
            var derived = Json.Obj(Json.Get(doc, "derived")) ?? new Dictionary<string, object>();
            foreach (var k in new[] { "requests", "failed", "throttled", "peakOpsPerSec", "opsPerSec", "e2eP95", "filesUploaded" }) if (derived.ContainsKey(k)) a[k] = derived[k];
            var up = Json.Obj(Json.Get(derived, "upload"));
            var down = Json.Obj(Json.Get(derived, "download"));
            if (up != null) a["uploadMiBps"] = DocOrAllMiBps(up);
            if (down != null) a["downloadMiBps"] = DocOrAllMiBps(down);
            a["fetchedUtc"] = doc["fetchedUtc"];
            a["settled"] = doc["settled"];
            if (doc.ContainsKey("tableMissing")) a["tableMissing"] = true;
            sm["activity"] = a;
            ReadOnly.LocalWrite(p);
            File.WriteAllText(p, Json.Serialize(sm), new UTF8Encoding(false));
        }

        // The rate the report rates: documents of 64 KiB or more when the analysis has them, else every transfer.
        static double DocOrAllMiBps(Dictionary<string, object> k)
        {
            var docs = Json.Obj(Json.Get(k, "docs"));
            double v = docs != null ? Json.Num(docs, "mibps", 0) : 0;
            return v > 0 ? v : Json.Num(k, "mibps", 0);
        }

        // ---------------- busy periods of an account ----------------
        Job ActivityScanJob(Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Log Analytics");
            string account = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            if (!AccountNameRx.IsMatch(account)) throw new ApiError(400, "Invalid storage account name.");
            string ws = WorkspaceFrom(b, null);
            var f = CaptureFilter.From(Json.Obj(Json.Get(b, "filter")));
            double hours = Math.Max(0.25, Math.Min(24 * 7, Json.Num(b, "hours", 24)));
            DateTime to = DateTime.UtcNow, from = to.AddHours(-hours);
            int binMin = hours <= 24 ? 1 : hours <= 72 ? 2 : 5;
            var sb = new StringBuilder(KqlPrelude(account, from, to, f.Kql(account)));
            sb.Append("base | summarize Requests = count(), Uploads = countif(Kind == \"Upload\"), Downloads = countif(Kind == \"Download\"), Lookups = countif(Kind == \"Lookup\"), Changes = countif(Kind in (\"Change\", \"Delete\")), Failed = countif(Failed), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), Callers = dcount(Ip) by T = bin(TimeGenerated, ").Append(binMin).Append("m) | order by T asc;\n");
            sb.Append("base | summarize Requests = count(), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), First = min(TimeGenerated), Last = max(TimeGenerated), Ops = make_set(OperationName, 10) by Ip, AuthenticationType, ObjectId = RequesterObjectId, AppId = RequesterAppId, Upn = RequesterUpn, UserAgent = substring(UserAgentHeader, 0, 200) | extend Ops = strcat_array(Ops, \", \") | top 25 by Requests desc;\n");
            sb.Append("all | summarize All = count(), Tool = countif(Tool), Azure = countif(AzureSvc), Last = max(TimeGenerated), LastIngest = max(ingestion_time())");
            string kql = sb.ToString();
            return StartJob("azure-activity-scan", async (job) =>
            {
                job.message = "Scanning StorageBlobLogs";
                var res = await LaQuery(ws, token, kql, from.AddMinutes(-5), to.AddMinutes(5)).ConfigureAwait(false);
                var doc = new Dictionary<string, object>();
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["from"] = Clock.Iso(from);
                doc["to"] = Clock.Iso(to);
                doc["binMinutes"] = binMin;
                doc["filter"] = f.ToDict();
                if (TableMissing(res)) { doc["tableMissing"] = true; return Json.Serialize(doc); }
                if (res.Key != 200) throw new InvalidOperationException("Log Analytics query failed: " + AzureError(res));
                var list = LaTables(res.Value);
                doc["series"] = list.Count > 0 ? list[0] : null;
                doc["callers"] = list.Count > 1 ? list[1] : null;
                doc["scope"] = list.Count > 2 ? list[2] : null;
                return Json.Serialize(doc);
            });
        }

        // ---------------- live Azure Monitor preview while a capture runs ----------------
        Job MetricsPeekJob(Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Azure Resource Manager");
            string rid = NormalizeAccountId(Json.Str(b, "resourceId", null));
            int minutes = Math.Max(5, Math.Min(180, Json.Int(b, "minutes", 30)));
            return StartJob("azure-metrics-peek", async (job) =>
            {
                var now = DateTime.UtcNow;
                DateTime from = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0, DateTimeKind.Utc).AddMinutes(-minutes);
                string url = "https://management.azure.com" + rid + "/blobServices/default/providers/Microsoft.Insights/metrics?api-version=2023-10-01&metricnamespace=" + Esc("Microsoft.Storage/storageAccounts/blobServices")
                    + "&timespan=" + Esc(Clock.Iso(from) + "/" + Clock.Iso(now.AddMinutes(1))) + "&interval=PT1M&metricnames=" + Esc("Transactions,Ingress,Egress") + "&aggregation=Total";
                var r = await AzureCall(HttpMethod.Get, url, token, null).ConfigureAwait(false);
                if (r.Key < 200 || r.Key >= 300) throw new InvalidOperationException("Azure Monitor: " + AzureError(r));
                var points = new SortedDictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
                foreach (var m in Json.Arr(Json.Get(TryObj(r.Value), "value")) ?? new List<object>())
                {
                    string name = Json.Str(Json.Obj(Json.Get(Json.Obj(m), "name")), "value", "");
                    foreach (var ts in Json.Arr(Json.Get(Json.Obj(m), "timeseries")) ?? new List<object>())
                        foreach (var p in Json.Arr(Json.Get(Json.Obj(ts), "data")) ?? new List<object>())
                        {
                            var pd = Json.Obj(p);
                            string t = Json.Str(pd, "timeStamp", null);
                            if (t == null) continue;
                            Dictionary<string, object> row;
                            if (!points.TryGetValue(t, out row)) { row = new Dictionary<string, object>(); row["t"] = t; points[t] = row; }
                            if (pd.ContainsKey("total")) row[name] = Json.Num(pd, "total", 0);
                        }
                }
                var outDoc = new Dictionary<string, object>();
                outDoc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                outDoc["points"] = points.Values.ToList();
                return Json.Serialize(outDoc);
            });
        }

        // ---------------- live view of a running capture ----------------
        // What Azure has recorded so far for the running window: the request logs with the capture's filter (complete for
        // each request about one to a few minutes after it, as Log Analytics ingests them) and Azure Monitor transactions
        // per API for the whole account (each minute one to three minutes late). Both only read; neither touches the
        // storage account. The tool's own outbound calls since the start come with it.
        static readonly string[] LiveTables = { "scope", "kinds", "overall", "files", "blobs", "bins", "binAll", "seconds", "busy", "flight", "recent", "operations", "callers", "leftOut", "failed", "docOps", "docBins" };

        static int LiveBinSeconds(double windowSec)
        {
            int[] nice = { 5, 10, 15, 30, 60, 120, 300, 600, 900 };
            double want = windowSec / 60.0;
            foreach (int n in nice) if (n >= want) return n;
            return 1800;
        }

        static DateTime MinuteFloor(DateTime t) { return new DateTime(t.Year, t.Month, t.Day, t.Hour, t.Minute, 0, DateTimeKind.Utc); }

        static string LiveKql(string account, DateTime from, DateTime to, CaptureFilter f, int binSec, int stepMs)
        {
            string match = f.Kql(account);
            var sb = new StringBuilder(KqlPrelude(account, from, to, match));
            sb.Append("let docs = base | extend Doc = not(Failed) and ((Kind == \"Download\" and ResponseBodySize >= 65536) or (Kind == \"Upload\" and RequestBodySize >= 65536));\n");
            sb.Append("let bins = materialize(docs\n| extend S0 = TimeGenerated - coalesce(DurationMs, 0.0) * 1ms\n| extend B0 = bin(S0, ").Append(stepMs).Append("ms), B1 = bin(TimeGenerated, ").Append(stepMs).Append("ms)\n");
            sb.Append("| mv-expand B = range(B0, B1, ").Append(stepMs).Append("ms) to typeof(datetime)\n| extend Ov = max_of(0.0, (min_of(TimeGenerated, B + ").Append(stepMs).Append("ms) - max_of(S0, B)) / 1ms)\n| project B, Kind, Doc, Ov);\n");
            sb.Append("let secs = materialize(base | summarize N = count() by S = bin(TimeGenerated, 1s));\n");
            sb.Append(DocLets(account, LiveExistLookbackHours));
            // 0 every caller so far, and how late the records arrive
            sb.Append("all | summarize All = count(), Tool = countif(Tool), Azure = countif(AzureSvc), Last = max(TimeGenerated), LastIngest = max(ingestion_time()), IngestAvgMs = avg((ingestion_time() - TimeGenerated) / 1ms), IngestMaxMs = max((ingestion_time() - TimeGenerated) / 1ms);\n");
            // 1 per kind, with documents (successful transfers of 64 KiB or more) and small transfers
            sb.Append("docs | summarize Requests = count(), Failed = countif(Failed), Throttled = countif(Throttled), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), Docs = countif(Doc), DocBytes = sumif(iff(Kind == \"Upload\", RequestBodySize, ResponseBodySize), Doc), Small = countif(not(Failed) and not(Doc) and Kind in (\"Upload\", \"Download\")), E2E50 = percentile(DurationMs, 50), E2E95 = percentile(DurationMs, 95), Srv50 = percentile(ServerLatencyMs, 50), First = min(TimeGenerated - DurationMs * 1ms), Last = max(TimeGenerated) by Kind;\n");
            // 2 every request
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), Throttled = countif(Throttled), Callers = dcount(Ip), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize), E2E50 = percentile(DurationMs, 50), E2E95 = percentile(DurationMs, 95), E2E99 = percentile(DurationMs, 99), Srv50 = percentile(ServerLatencyMs, 50), Srv95 = percentile(ServerLatencyMs, 95), First = min(TimeGenerated - DurationMs * 1ms), Last = max(TimeGenerated);\n");
            // 3 uploads (one per saved version of a blob), committed ones, and of those new documents and updates
            sb.Append("dWs | where not(Ren) | summarize Files = count(), Committed = countif(Commits > 0), New = countif(Commits > 0 and not(Upd)), Updated = countif(Commits > 0 and Upd);\n");
            // 4 distinct documents read (64 KiB or more) and distinct blobs deleted
            sb.Append("docs | where (Kind == \"Download\" and Doc) or (Kind == \"Delete\" and not(Failed)) | summarize by Kind, ObjectKey | summarize Blobs = count() by Kind;\n");
            // 5 activity per interval and kind
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), BytesIn = sum(RequestBodySize), BytesOut = sum(ResponseBodySize) by T = bin(TimeGenerated, ").Append(binSec).Append("s), Kind | order by T asc;\n");
            // 6 every request per interval: typical and p95 time, busiest second
            sb.Append("base | summarize Requests = count(), E2E50 = percentile(DurationMs, 50), E2E95 = percentile(DurationMs, 95) by T = bin(TimeGenerated, ").Append(binSec).Append("s) | join kind=leftouter (secs | summarize PeakSec = max(N) by T = bin(S, ").Append(binSec).Append("s)) on T | project T, Requests, E2E50, E2E95, PeakSec | order by T asc;\n");
            // 7 requests per second
            sb.Append("secs | summarize Peak = max(N), P95 = percentile(N, 95), ActiveSeconds = count(), Total = sum(N);\n");
            // 8 busy time and requests in flight per kind, for documents and for every request (as in the analysis)
            string perSlice = "summarize BusyMs = sum(min_of(1.0, F)) * " + stepMs + ", Peak = max(F)";
            sb.Append("bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B, Kind | ").Append(perSlice).Append(" by Kind | union (bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B | ").Append(perSlice).Append(" | extend Kind = \"All\") | union (bins | where Doc | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B, Kind | ").Append(perSlice).Append(" by Kind | extend Kind = strcat(Kind, \"Doc\"));\n");
            // 9 requests in flight per interval
            sb.Append("bins | summarize F = sum(Ov) / ").Append(stepMs).Append(".0 by B | summarize Peak = max(F), Total = sum(F) by T = bin(B, ").Append(binSec).Append("s) | extend Avg = Total * ").Append(stepMs).Append(" / ").Append(binSec * 1000).Append(".0 | project T, Avg, Peak | order by T asc;\n");
            // 10 the latest requests
            sb.Append("base | top 40 by TimeGenerated desc | project TimeGenerated, OperationName, Kind, StatusCode, StatusText, DurationMs, ServerLatencyMs, RequestBodySize, ResponseBodySize, ObjectKey, Ip, AuthenticationType, UserAgent = substring(UserAgentHeader, 0, 160), Failed, Ingested = ingestion_time();\n");
            // 11 operations
            sb.Append("base | summarize Requests = count(), Failed = countif(Failed), E2E50 = percentile(DurationMs, 50) by Kind, OperationName | order by Requests desc;\n");
            // 12 callers counted
            sb.Append("base | summarize Requests = count(), Last = max(TimeGenerated) by Ip, AuthenticationType, UserAgent = substring(UserAgentHeader, 0, 160) | top 8 by Requests desc;\n");
            // 13 requests on the account the filter leaves out: this tool, Azure's own service, other callers
            sb.Append("all | where not(").Append(match).Append(") | summarize Requests = count(), Last = max(TimeGenerated), Ops = make_set(OperationName, 6) by Reason = case(Tool, \"Tool\", AzureSvc, \"Azure\", \"Other\"), Ip, UserAgent = substring(UserAgentHeader, 0, 160) | extend Ops = strcat_array(Ops, \", \") | top 8 by Requests desc;\n");
            // 14 the newest requests that did not succeed
            sb.Append("base | where Failed or Throttled | top 10 by TimeGenerated desc | project TimeGenerated, OperationName, Kind, StatusCode, StatusText, ObjectKey, Ip, UserAgent = substring(UserAgentHeader, 0, 160);\n");
            // 15 document operations so far; 16 per interval, for the lanes
            sb.Append(DocOpsSummary).Append(";\n");
            sb.Append("dOps | summarize Ops = count(), Docs = dcount(ObjectKey), Failed = countif(OpFailed) by T = bin(T1, ").Append(binSec).Append("s), Op | order by T asc");
            return sb.ToString();
        }

        Job CaptureLiveJob(Dictionary<string, object> b, string armToken, string laToken)
        {
            CaptureSession s;
            lock (gate) s = capture;
            if (s == null) throw new ApiError(409, "No capture is running.");
            if (s.storage == "onprem") throw new ApiError(400, "This capture records on-premises storage only; there is no Azure activity to query.");
            lock (s.sync) { if (s.liveJob != null && s.liveJob.status == "running") return s.liveJob; }
            string ws = s.workspaceId;
            if (ws == null)
            {
                string w = (Json.Str(b, "workspaceId", "") ?? "").Trim();
                if (GuidRx.IsMatch(w)) ws = w.ToLowerInvariant();
            }
            string rid = s.resourceId;
            if (rid == null)
            {
                string r = (Json.Str(b, "resourceId", "") ?? "").Trim();
                var m = AccountIdRx.Match(r);
                if (m.Success && string.Equals(m.Groups[1].Value, s.account, StringComparison.OrdinalIgnoreCase)) rid = r;
            }
            DateTime from = AzureTime(s, s.clock.Utc0), to = AzureTime(s, s.clock.UtcAt(s.clock.Ms()));
            double sec = Math.Max(1, (to - from).TotalSeconds);
            int binSec = LiveBinSeconds(sec), stepMs = BusyStepMs(sec);
            string kql = LiveKql(s.account, from, to, s.filter, binSec, stepMs);
            DateTime m0 = MinuteFloor(from).AddMinutes(-1), m1 = MinuteFloor(to).AddMinutes(2);
            string murl = rid == null ? null : "https://management.azure.com" + rid + "/blobServices/default/providers/Microsoft.Insights/metrics?api-version=2023-10-01&metricnamespace=" + Esc("Microsoft.Storage/storageAccounts/blobServices")
                + "&timespan=" + Esc(Clock.Iso(m0) + "/" + Clock.Iso(m1)) + "&interval=PT1M&metricnames=" + Esc("Transactions,Ingress,Egress") + "&aggregation=Total&$filter=" + Esc("ApiName eq '*'") + "&top=100";
            var job = StartJob("capture-live", async (j) =>
            {
                var doc = new Dictionary<string, object>();
                doc["from"] = Clock.Iso(from);
                doc["to"] = Clock.Iso(to);
                doc["binSec"] = binSec;
                doc["sliceMs"] = stepMs;
                doc["workspaceId"] = ws;
                Task<KeyValuePair<int, string>> la = laToken != null && ws != null ? LaQuery(ws, laToken, kql, from.AddHours(-LiveExistLookbackHours).AddMinutes(-10), to.AddMinutes(5)) : null;
                Task<KeyValuePair<int, string>> mon = armToken != null && murl != null ? AzureCall(HttpMethod.Get, murl, armToken, null) : null;
                var logs = new Dictionary<string, object>();
                if (la == null) logs["skipped"] = laToken == null ? "signin" : "workspace";
                else
                {
                    try
                    {
                        var res = await la.ConfigureAwait(false);
                        if (TableMissing(res)) logs["tableMissing"] = true;
                        else if (res.Key != 200) logs["error"] = "Log Analytics: " + AzureError(res);
                        else
                        {
                            var list = LaTables(res.Value);
                            var tables = new Dictionary<string, object>();
                            for (int i = 0; i < LiveTables.Length && i < list.Count; i++) tables[LiveTables[i]] = list[i];
                            logs["tables"] = tables;
                        }
                    }
                    catch (Exception ex) { logs["error"] = BlobRest.Flatten(ex); }
                }
                doc["logs"] = logs;
                var met = new Dictionary<string, object>();
                if (mon == null) met["skipped"] = armToken == null ? "signin" : "resource";
                else
                {
                    try
                    {
                        var r = await mon.ConfigureAwait(false);
                        if (r.Key < 200 || r.Key >= 300) met["error"] = "Azure Monitor: " + AzureError(r);
                        else ParseMetricsByApi(r.Value, from, met);
                    }
                    catch (Exception ex) { met["error"] = BlobRest.Flatten(ex); }
                }
                doc["metrics"] = met;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["toolCalls"] = ToolCalls(s);
                doc["toolLog"] = Outbound.Since(s.outboundSeq0, 60);
                return Json.Serialize(doc);
            });
            lock (s.sync) { s.liveJob = job; s.livePolls++; }
            return job;
        }

        // Azure Monitor transactions, ingress and egress per API (ApiName): totals since the capture started and per minute.
        static void ParseMetricsByApi(string json, DateTime from, Dictionary<string, object> met)
        {
            var apis = new SortedDictionary<string, Dictionary<string, double>>(StringComparer.Ordinal);
            var points = new SortedDictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            DateTime f0 = MinuteFloor(from);
            foreach (var m in Json.Arr(Json.Get(TryObj(json), "value")) ?? new List<object>())
            {
                string name = Json.Str(Json.Obj(Json.Get(Json.Obj(m), "name")), "value", "");
                foreach (var ts in Json.Arr(Json.Get(Json.Obj(m), "timeseries")) ?? new List<object>())
                {
                    string api = "";
                    foreach (var md in Json.Arr(Json.Get(Json.Obj(ts), "metadatavalues")) ?? new List<object>())
                    {
                        var mdd = Json.Obj(md);
                        if (string.Equals(Json.Str(Json.Obj(Json.Get(mdd, "name")), "value", ""), "apiname", StringComparison.OrdinalIgnoreCase)) api = Json.Str(mdd, "value", "");
                    }
                    foreach (var p in Json.Arr(Json.Get(Json.Obj(ts), "data")) ?? new List<object>())
                    {
                        var pd = Json.Obj(p);
                        string t = Json.Str(pd, "timeStamp", null);
                        if (t == null || !pd.ContainsKey("total")) continue;
                        double v = Json.Num(pd, "total", 0);
                        Dictionary<string, object> row;
                        if (!points.TryGetValue(t, out row)) { row = new Dictionary<string, object>(); row["t"] = t; points[t] = row; }
                        row[name] = Json.Num(row, name, 0) + v;
                        DateTime tt;
                        if (v > 0 && DateTime.TryParse(t, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out tt) && tt >= f0)
                        {
                            Dictionary<string, double> a;
                            if (!apis.TryGetValue(api, out a)) { a = new Dictionary<string, double>(); apis[api] = a; }
                            double old;
                            a.TryGetValue(name, out old);
                            a[name] = old + v;
                        }
                    }
                }
            }
            met["points"] = points.Values.ToList();
            met["apis"] = apis.Select(kv =>
            {
                var d = new Dictionary<string, object>();
                d["api"] = kv.Key;
                foreach (var x in kv.Value) d[x.Key] = x.Value;
                return (object)d;
            }).ToList();
        }

        // ---------------- Azure Monitor configuration of an account ----------------
        // Every diagnostic setting of the account and its four services, where each one sends what, the workspaces it
        // uses and whether blob request records arrive there - read with the signed-in identity, changing nothing.
        Job MonitoringJob(Dictionary<string, object> b, string armToken, string laToken)
        {
            RequireToken(armToken, "Azure Resource Manager");
            string name = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            if (!AccountNameRx.IsMatch(name)) throw new ApiError(400, "Invalid storage account name.");
            string given = (Json.Str(b, "resourceId", "") ?? "").Trim();
            return StartJob("azure-monitoring", async (job) =>
            {
                var doc = new Dictionary<string, object>();
                doc["checkedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["accountName"] = name;
                var a = new Dictionary<string, object>();
                doc["account"] = a;
                job.message = "Finding the storage account";
                string accountId = null;
                string acctJson = null;
                var gm = AccountIdRx.Match(given);
                if (gm.Success && string.Equals(gm.Groups[1].Value, name, StringComparison.OrdinalIgnoreCase))
                {
                    var r0 = await AzureCall(HttpMethod.Get, "https://management.azure.com" + given + "?api-version=2023-05-01", armToken, null).ConfigureAwait(false);
                    if (r0.Key == 200) { accountId = given; acctJson = r0.Value; }
                }
                if (accountId == null)
                {
                    var q = new Dictionary<string, object>();
                    q["query"] = "resources | where type =~ 'microsoft.storage/storageaccounts' and name =~ '" + name + "' | project id";
                    var found = await AzureCall(HttpMethod.Post, "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01", armToken, Json.Serialize(q)).ConfigureAwait(false);
                    var rows = found.Key == 200 ? Json.Arr(Json.Get(TryObj(found.Value), "data")) : null;
                    string id = rows != null && rows.Count == 1 ? Json.Str(Json.Obj(rows[0]), "id", null) : null;
                    if (id != null && AccountIdRx.IsMatch(id))
                    {
                        var r1 = await AzureCall(HttpMethod.Get, "https://management.azure.com" + id + "?api-version=2023-05-01", armToken, null).ConfigureAwait(false);
                        if (r1.Key == 200) { accountId = id; acctJson = r1.Value; a["resolved"] = true; }
                        else a["error"] = "The storage account could not be read: " + AzureError(r1);
                    }
                    else a["error"] = rows == null ? "Azure Resource Graph lookup failed: " + AzureError(found) : rows.Count == 0 ? "No storage account named " + name + " is visible to this sign-in (another tenant, or no access to its subscription)." : "More than one account matched.";
                }
                if (accountId == null) { a["ok"] = false; return Json.Serialize(doc); }
                var ad = TryObj(acctJson);
                var idm = Regex.Match(accountId, "^/subscriptions/([^/]+)/resourceGroups/([^/]+)/", RegexOptions.IgnoreCase);
                a["ok"] = true;
                a["id"] = accountId;
                a["subscriptionId"] = idm.Groups[1].Value;
                a["resourceGroup"] = idm.Groups[2].Value;
                a["kind"] = Json.Str(ad, "kind", null);
                a["sku"] = Json.Str(Json.Obj(Json.Get(ad, "sku")), "name", null);
                a["location"] = Json.Str(ad, "location", null);

                job.message = "Checking Azure Monitor metrics";
                var now = DateTime.UtcNow;
                var mr = await AzureCall(HttpMethod.Get, "https://management.azure.com" + accountId + "/blobServices/default/providers/Microsoft.Insights/metrics?api-version=2023-10-01&metricnamespace=" + Esc("Microsoft.Storage/storageAccounts/blobServices")
                    + "&timespan=" + Esc(Clock.Iso(now.AddHours(-1)) + "/" + Clock.Iso(now)) + "&interval=PT1H&metricnames=Transactions&aggregation=Total", armToken, null).ConfigureAwait(false);
                var md = new Dictionary<string, object>();
                md["ok"] = mr.Key >= 200 && mr.Key < 300;
                md["status"] = mr.Key;
                if ((bool)md["ok"]) md["transactionsLastHour"] = SumMetricTotal(mr.Value);
                else md["error"] = AzureError(mr);
                doc["metrics"] = md;

                var scopes = new List<object>();
                var wsIds = new List<string>();
                foreach (var sc in new[] { new[] { "account", "" }, new[] { "blob", "/blobServices/default" }, new[] { "file", "/fileServices/default" }, new[] { "queue", "/queueServices/default" }, new[] { "table", "/tableServices/default" } })
                {
                    job.message = "Reading the diagnostic settings (" + sc[0] + ")";
                    string rid = accountId + sc[1];
                    var dr = await AzureCall(HttpMethod.Get, "https://management.azure.com" + rid + "/providers/Microsoft.Insights/diagnosticSettings" + DiagApi, armToken, null).ConfigureAwait(false);
                    var s = new Dictionary<string, object>();
                    s["scope"] = sc[0];
                    s["resourceId"] = rid;
                    s["status"] = dr.Key;
                    var list = new List<object>();
                    if (dr.Key == 200)
                    {
                        foreach (var item in Json.Arr(Json.Get(TryObj(dr.Value), "value")) ?? new List<object>())
                        {
                            var st = Json.Obj(item);
                            var p = Json.Obj(Json.Get(st, "properties"));
                            var e = new Dictionary<string, object>();
                            e["name"] = Json.Str(st, "name", "");
                            e["workspaceId"] = Json.Str(p, "workspaceId", null);
                            e["storageAccountId"] = Json.Str(p, "storageAccountId", null);
                            e["eventHubRuleId"] = Json.Str(p, "eventHubAuthorizationRuleId", null);
                            e["eventHubName"] = Json.Str(p, "eventHubName", null);
                            e["partnerId"] = Json.Str(p, "marketplacePartnerId", null);
                            e["destinationType"] = Json.Str(p, "logAnalyticsDestinationType", null);
                            var logs = new List<object>();
                            foreach (var l in Json.Arr(Json.Get(p, "logs")) ?? new List<object>())
                            {
                                var ld = Json.Obj(l);
                                var x = new Dictionary<string, object>();
                                x["category"] = Json.Str(ld, "category", null) ?? Json.Str(ld, "categoryGroup", null);
                                x["group"] = Json.Get(ld, "categoryGroup") != null;
                                x["enabled"] = Json.Bool(ld, "enabled", false);
                                logs.Add(x);
                            }
                            e["logs"] = logs;
                            var mets = new List<object>();
                            foreach (var l in Json.Arr(Json.Get(p, "metrics")) ?? new List<object>())
                            {
                                var ld = Json.Obj(l);
                                var x = new Dictionary<string, object>();
                                x["category"] = Json.Str(ld, "category", null);
                                x["enabled"] = Json.Bool(ld, "enabled", false);
                                mets.Add(x);
                            }
                            e["metrics"] = mets;
                            var sys = Json.Obj(Json.Get(st, "systemData"));
                            if (sys != null)
                            {
                                e["createdBy"] = Json.Str(sys, "createdBy", null);
                                e["createdAt"] = Json.Str(sys, "createdAt", null);
                                e["lastModifiedBy"] = Json.Str(sys, "lastModifiedBy", null);
                                e["lastModifiedAt"] = Json.Str(sys, "lastModifiedAt", null);
                            }
                            string wid = e["workspaceId"] as string;
                            if (!string.IsNullOrEmpty(wid) && !wsIds.Any(w => string.Equals(w, wid, StringComparison.OrdinalIgnoreCase))) wsIds.Add(wid);
                            list.Add(e);
                        }
                    }
                    else s["error"] = AzureError(dr);
                    s["settings"] = list;
                    scopes.Add(s);
                }
                doc["scopes"] = scopes;

                var workspaces = new List<object>();
                foreach (var wid in wsIds)
                {
                    job.message = "Reading the Log Analytics workspace " + wid.Substring(wid.LastIndexOf('/') + 1);
                    var w = new Dictionary<string, object>();
                    w["id"] = wid;
                    var wm = Regex.Match(wid, "^/subscriptions/([^/]+)/resourceGroups/([^/]+)/providers/Microsoft\\.OperationalInsights/workspaces/([^/]+)$", RegexOptions.IgnoreCase);
                    if (wm.Success) { w["subscriptionId"] = wm.Groups[1].Value; w["resourceGroup"] = wm.Groups[2].Value; w["name"] = wm.Groups[3].Value; }
                    var wr = await AzureCall(HttpMethod.Get, "https://management.azure.com" + wid + WorkspaceApi, armToken, null).ConfigureAwait(false);
                    w["status"] = wr.Key;
                    string cid = null;
                    if (wr.Key == 200)
                    {
                        var wd = TryObj(wr.Value);
                        var wp = Json.Obj(Json.Get(wd, "properties"));
                        cid = Json.Str(wp, "customerId", null);
                        w["name"] = Json.Str(wd, "name", null);
                        w["location"] = Json.Str(wd, "location", null);
                        w["customerId"] = cid;
                        w["retentionDays"] = Json.Num(wp, "retentionInDays", 0);
                        w["sku"] = Json.Str(Json.Obj(Json.Get(wp, "sku")), "name", null);
                        w["queryAccess"] = Json.Str(wp, "publicNetworkAccessForQuery", null);
                        w["ingestionAccess"] = Json.Str(wp, "publicNetworkAccessForIngestion", null);
                    }
                    else w["error"] = AzureError(wr);
                    if (cid != null && GuidRx.IsMatch(cid))
                    {
                        var l = new Dictionary<string, object>();
                        if (string.IsNullOrEmpty(laToken)) { l["ok"] = false; l["error"] = "No Log Analytics token for this sign-in."; }
                        else
                        {
                            job.message = "Counting blob request records in " + (w["name"] ?? cid);
                            var lr = await LaQuery(cid, laToken, "StorageBlobLogs | where TimeGenerated > ago(1d) | where AccountName =~ \"" + name + "\" | summarize Records = count(), Latest = max(TimeGenerated) by Category | order by Category asc", now.AddDays(-1).AddMinutes(-5), now.AddMinutes(5)).ConfigureAwait(false);
                            l["status"] = lr.Key;
                            if (lr.Key == 200)
                            {
                                l["ok"] = true;
                                var t = LaTables(lr.Value).FirstOrDefault();
                                var cats = new List<object>();
                                double total = 0;
                                string latest = null;
                                foreach (var row in TableRows(t))
                                {
                                    var cd = new Dictionary<string, object>();
                                    cd["category"] = Json.Str(row, "Category", "");
                                    cd["records"] = Json.Num(row, "Records", 0);
                                    cd["latestUtc"] = Json.Str(row, "Latest", null);
                                    total += Json.Num(row, "Records", 0);
                                    string lt = Json.Str(row, "Latest", null);
                                    if (lt != null && (latest == null || string.CompareOrdinal(lt, latest) > 0)) latest = lt;
                                    cats.Add(cd);
                                }
                                l["categories"] = cats;
                                l["records24h"] = total;
                                l["lastRecordUtc"] = latest;
                            }
                            else if (TableMissing(lr)) { l["ok"] = true; l["records24h"] = 0; l["tableMissing"] = true; }
                            else { l["ok"] = false; l["error"] = AzureError(lr); }
                        }
                        w["logs"] = l;
                    }
                    workspaces.Add(w);
                }
                doc["workspaces"] = workspaces;
                return Json.Serialize(doc);
            });
        }
    }
}
