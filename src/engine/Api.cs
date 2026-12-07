// Azure Storage Performance Analyzer - engine facade: HTTP API dispatch, persistence, Azure Monitor and
// Log Analytics collection, and self-contained report generation.
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace BlobPerfLab
{
    public sealed class ApiResponse
    {
        public int Status = 200;
        public string ContentType = "application/json; charset=utf-8";
        public string Body = "{}";
        public string FileName;
        public byte[] Bytes;      // binary downloads (the AI analysis pack); sent as an attachment instead of Body
    }

    public sealed class ApiError : Exception
    {
        public readonly int Status;
        public ApiError(int status, string message) : base(message) { Status = status; }
    }

    public sealed partial class Engine
    {
        public const string Version = "1.7.0";
        public const string ToolName = "Azure Storage Performance Analyzer";
        public static Engine Current;

        public readonly string DataRoot;
        public readonly string WebRoot;
        public readonly string RunsRoot;
        readonly object gate = new object();
        TargetInfo azure;
        Credentials azureCreds;
        BlobRest azureClient;
        TargetInfo fs;
        RunContext active;
        Recorder recorder;
        readonly ConcurrentDictionary<string, Job> jobs = new ConcurrentDictionary<string, Job>();
        static readonly HttpClient Arm = new HttpClient { Timeout = TimeSpan.FromSeconds(120) };
        static readonly Regex RunIdRx = new Regex("^[A-Za-z0-9_-]{6,80}$");

        public Engine(string dataRoot, string webRoot)
        {
            DataRoot = Path.GetFullPath(dataRoot);
            WebRoot = Path.GetFullPath(webRoot);
            RunsRoot = Path.Combine(DataRoot, "runs");
            ReadOnly.SetDataRoot(DataRoot);
            Directory.CreateDirectory(RunsRoot);
            int w, io;
            ThreadPool.GetMinThreads(out w, out io);
            ThreadPool.SetMinThreads(Math.Max(w, 128), Math.Max(io, 128));
            Current = this;
        }

        // ---------------- Entry points used by the PowerShell host ----------------
        public ApiResponse Dispatch(string method, string path, string query, string body, IDictionary extras)
        {
            try
            {
                string m = method.ToUpperInvariant();
                string before = AuditBefore(m, path);
                var r = Route(m, path, ParseQuery(query), body ?? "", extras ?? new Hashtable());
                if (r.Status < 400) AuditAfter(m, path, body, r, before);
                return r;
            }
            catch (ApiError e) { return Error(e.Status, e.Message); }
            catch (ReadOnlyException e) { return Error(403, e.Message); }
            catch (FileNotFoundException e) { return Error(404, e.Message); }
            catch (DirectoryNotFoundException e) { return Error(404, e.Message); }
            catch (UnauthorizedAccessException e) { return Error(403, e.Message); }
            catch (FormatException e) { return Error(400, "Invalid request: " + e.Message); }
            catch (ArgumentException e) { return Error(400, e.Message); }
            catch (Exception e) { return Error(500, BlobRest.Flatten(e)); }
        }

        public bool NeedsStorageToken()
        {
            lock (gate)
            {
                if (azure == null || azure.authMode != "bearer" || azureCreds == null) return false;
                return azureCreds.BearerExpiresUtc < DateTime.UtcNow.AddMinutes(10);
            }
        }

        public void UpdateStorageToken(string token, DateTime expiresUtc)
        {
            lock (gate)
            {
                if (azureCreds == null || azureClient == null) return;
                azureClient.UpdateBearer(token, expiresUtc);
            }
        }

        public string AzureHost()
        {
            lock (gate) return azureClient != null ? azureClient.Host : null;
        }

        public bool IsBusy()
        {
            lock (gate) return (active != null && !active.finished) || (recorder != null && recorder.status == "recording");
        }

        static ApiResponse Ok(string json)
        {
            var r = new ApiResponse();
            r.Body = json;
            return r;
        }

        static ApiResponse Error(int status, string message)
        {
            var r = new ApiResponse();
            r.Status = status;
            r.Body = "{\"error\":" + Json.Quote(message) + "}";
            return r;
        }

        static Dictionary<string, string> ParseQuery(string q)
        {
            var d = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(q)) return d;
            foreach (var part in q.TrimStart('?').Split('&'))
            {
                if (part.Length == 0) continue;
                int eq = part.IndexOf('=');
                string k = Uri.UnescapeDataString(eq < 0 ? part : part.Substring(0, eq));
                string v = eq < 0 ? "" : Uri.UnescapeDataString(part.Substring(eq + 1).Replace('+', ' '));
                d[k] = v;
            }
            return d;
        }

        static int QInt(Dictionary<string, string> q, string k, int def)
        {
            string v;
            int r;
            if (q.TryGetValue(k, out v) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out r)) return r;
            return def;
        }

        static Dictionary<string, object> Body(string body)
        {
            if (string.IsNullOrWhiteSpace(body)) return new Dictionary<string, object>();
            var d = Json.Obj(Json.Parse(body));
            if (d == null) throw new ApiError(400, "Request body must be a JSON object.");
            return d;
        }

        static string Extra(IDictionary extras, string key)
        {
            if (extras == null || !extras.Contains(key)) return null;
            var v = extras[key];
            return v == null ? null : Convert.ToString(v, CultureInfo.InvariantCulture);
        }

        ApiResponse Route(string m, string path, Dictionary<string, string> q, string body, IDictionary extras)
        {
            var captured = RouteCapture(m, path, q, body, extras);
            if (captured != null) return captured;
            var poc = RoutePoc(m, path, body);
            if (poc != null) return poc;
            var plans = RoutePlans(m, path, body);
            if (plans != null) return plans;
            if (m == "GET" && path == "/api/engine") return Ok(EngineInfo());
            if (m == "GET" && path == "/api/audit") return Ok(ReadAudit(QInt(q, "limit", 200)));
            if (path == "/api/settings") return m == "GET" ? Ok(ReadText(Path.Combine(DataRoot, "settings.json")) ?? "{}") : Ok(SaveSettings(body));
            if (m == "GET" && path == "/api/targets") return Ok(TargetsJson());
            if (m == "POST" && path == "/api/targets/azure") return Ok(ConfigureAzure(Body(body), extras));
            if (m == "POST" && path == "/api/targets/fs") return Ok(ConfigureFs(Body(body), extras));
            if (m == "POST" && path == "/api/targets/clear") return Ok(ClearTarget(Json.Str(Body(body), "kind", "")));
            if (m == "POST" && path == "/api/targets/test") return Ok(JobJson(TestTarget(Json.Str(Body(body), "kind", "azure"))));
            if (m == "POST" && path == "/api/files/list")
            {
                var b = Body(body);
                return Ok(FileTools.ListDirectory(Json.Str(b, "path", ""), Json.Bool(b, "recursive", false), Math.Max(1, Math.Min(20000, Json.Int(b, "max", 5000)))));
            }
            if (m == "POST" && path == "/api/blobs/list") return Ok(JobJson(ListBlobsJob(Body(body))));
            if (path == "/api/azure/classic-logging")
            {
                if (m == "GET") return Ok(JobJson(ClassicLoggingJob()));
                throw new ReadOnlyException("Changing the Storage Analytics logging setting is not available. " + ReadOnly.Notice);
            }
            if (m == "POST" && path == "/api/run/start") return Ok(StartRun(Body(body), Extra(extras, "envJson")));
            if (m == "GET" && path == "/api/run/status") return Ok(RunStatus(QInt(q, "files", 0), QInt(q, "samples", 0), QInt(q, "log", 0), q.ContainsKey("orow") ? QInt(q, "orow", 0) : -1, QInt(q, "ogen", 0)));
            if (m == "POST" && path == "/api/run/cancel") return Ok(CancelRun());
            if (m == "GET" && path == "/api/runs") return Ok(ListRuns());
            if (m == "POST" && path == "/api/tags") return Ok(BulkTags(Body(body)));
            if (m == "POST" && path == "/api/compare/report")
            {
                var ids = Json.Arr(Json.Get(Body(body), "ids"));
                if (ids == null || ids.Count < 1) throw new ApiError(400, "Select at least one run.");
                var html = BuildReport(ids.Select(x => Convert.ToString(x, CultureInfo.InvariantCulture)).ToList(), "compare");
                var r = new ApiResponse();
                r.ContentType = "text/html; charset=utf-8";
                r.Body = html;
                r.FileName = "Azure-Storage-Performance-Comparison-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + ".html";
                return r;
            }
            if (m == "POST" && path == "/api/azure/inspect") return Ok(JobJson(InspectJob(Body(body), Extra(extras, "armToken"))));
            if (m == "POST" && path == "/api/azure/locate") return Ok(JobJson(LocateJob(Body(body), Extra(extras, "armToken"))));
            if (m == "POST" && path == "/api/azure/readiness") return Ok(JobJson(ReadinessJob(Body(body), Extra(extras, "armToken"), Extra(extras, "laToken"))));
            if (m == "POST" && path == "/api/recorder/start") return Ok(StartRecorder(Body(body), Extra(extras, "envJson")));
            if (m == "POST" && path == "/api/recorder/event") return Ok(RecorderEvent(Body(body)));
            if (m == "GET" && path == "/api/recorder/status") return Ok(RecorderStatus(QInt(q, "blobs", 0)));
            if (m == "POST" && path == "/api/recorder/stop") return Ok(StopRecorder(true));
            if (m == "POST" && path == "/api/recorder/discard") return Ok(StopRecorder(false));
            if (m == "GET" && path.StartsWith("/api/jobs/", StringComparison.Ordinal))
            {
                Job j;
                if (!jobs.TryGetValue(path.Substring(10), out j)) throw new ApiError(404, "Unknown job.");
                return Ok(Json.Serialize(j));
            }
            if (path.StartsWith("/api/runs/", StringComparison.Ordinal))
            {
                string rest = path.Substring(10);
                string id = rest, action = "";
                int slash = rest.IndexOf('/');
                if (slash > 0) { id = rest.Substring(0, slash); action = rest.Substring(slash + 1); }
                string dir = RunDir(id);
                if (m == "GET" && action == "") return Ok(RunBundle(id, dir));
                if (m == "GET" && action == "report")
                {
                    var r = new ApiResponse();
                    r.ContentType = "text/html; charset=utf-8";
                    r.Body = BuildReport(new List<string> { id }, "run");
                    r.FileName = "Azure-Storage-Performance-Report-" + id + ".html";
                    return r;
                }
                if (m == "POST" && action == "delete") return Ok(DeleteRun(id, dir));
                if (m == "POST" && action == "notes") return Ok(SaveNotes(dir, Body(body)));
                if (m == "POST" && action == "import") return Ok(ImportAzure(dir, Body(body)));
                if (m == "POST" && action == "azure-metrics") return Ok(JobJson(MetricsJob(id, dir, Body(body), Extra(extras, "armToken"))));
                if (m == "POST" && action == "azure-logs") return Ok(JobJson(LogsJob(id, dir, Body(body), Extra(extras, "laToken"))));
                if (m == "POST" && action == "azure-activity") return Ok(JobJson(ActivityJob(id, dir, Body(body), Extra(extras, "laToken"))));
                if (m == "POST" && action == "classic-logs") return Ok(JobJson(ClassicLogsJob(id, dir)));
                if (m == "POST" && action == "azure-clear") return Ok(ClearAzure(dir, Json.Str(Body(body), "kind", "")));
                if (m == "POST" && action == "ai-pack") return Ok(JobJson(AiPackJob(id, dir, Body(body))));
                if (m == "GET" && action == "ai-pack") return AiPackFile(id, dir);
            }
            throw new ApiError(404, "No API route for " + m + " " + path);
        }

        string EngineInfo()
        {
            var d = new Dictionary<string, object>();
            d["tool"] = ToolName;
            d["version"] = Version;
            d["runtime"] = RuntimeProperty("FrameworkDescription") ?? (".NET CLR " + Environment.Version);
            d["os"] = RuntimeProperty("OSDescription") ?? Environment.OSVersion.VersionString;
            d["processors"] = Environment.ProcessorCount;
            d["machine"] = Environment.MachineName;
            d["user"] = Environment.UserDomainName + "\\" + Environment.UserName;
            d["dataRoot"] = DataRoot;
            d["runsRoot"] = RunsRoot;
            d["md5Available"] = Hashing.TryNewMd5() != null;
            d["stopwatchHighRes"] = System.Diagnostics.Stopwatch.IsHighResolution;
            d["stopwatchFrequency"] = System.Diagnostics.Stopwatch.Frequency;
            d["busy"] = IsBusy();
            return Json.Serialize(d);
        }

        public static string RuntimeProperty(string name)
        {
            try
            {
                var t = Type.GetType("System.Runtime.InteropServices.RuntimeInformation, System.Runtime.InteropServices.RuntimeInformation", false)
                    ?? Type.GetType("System.Runtime.InteropServices.RuntimeInformation", false);
                if (t == null) return null;
                var p = t.GetProperty(name);
                return p == null ? null : Convert.ToString(p.GetValue(null, null), CultureInfo.InvariantCulture);
            }
            catch { return null; }
        }

        string SaveSettings(string body)
        {
            var d = Body(body);
            foreach (var k in d.Keys.ToList())
            {
                if (Regex.IsMatch(k, "(key|sas|token|secret|password)", RegexOptions.IgnoreCase)) d.Remove(k);
            }
            string json = Json.Serialize(d);
            File.WriteAllText(Path.Combine(DataRoot, "settings.json"), json, new UTF8Encoding(false));
            return json;
        }

        static string ReadText(string path)
        {
            return File.Exists(path) ? File.ReadAllText(path, Encoding.UTF8) : null;
        }

        string TargetsJson()
        {
            var d = new Dictionary<string, object>();
            lock (gate)
            {
                d["azure"] = azure;
                d["fs"] = fs;
                if (azure != null && azure.authMode == "bearer" && azureCreds != null) d["azureTokenExpiresUtc"] = Clock.Iso(azureCreds.BearerExpiresUtc);
            }
            return Json.Serialize(d);
        }

        string ConfigureAzure(Dictionary<string, object> b, IDictionary extras)
        {
            if (IsBusy()) throw new ApiError(409, "A test or recording is in progress.");
            var t = new TargetInfo();
            t.kind = "azure";
            t.label = Json.Str(b, "label", "Azure Blob (Premium)");
            t.accountName = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            t.container = (Json.Str(b, "container", "") ?? "").Trim().ToLowerInvariant();
            t.endpoint = (Json.Str(b, "endpoint", "") ?? "").Trim();
            t.authMode = Json.Str(b, "authMode", "sharedkey");
            t.bypassProxy = Json.Bool(b, "bypassProxy", false);
            t.configuredUtc = Clock.Iso(DateTime.UtcNow);
            var c = new Credentials();
            c.AccountKey = Json.Str(b, "accountKey", null);
            c.SasToken = Json.Str(b, "sasToken", null);
            if (c.SasToken != null)
            {
                c.SasToken = c.SasToken.Trim();
                int qi = c.SasToken.IndexOf('?');
                if (c.SasToken.StartsWith("http", StringComparison.OrdinalIgnoreCase) && qi > 0) c.SasToken = c.SasToken.Substring(qi + 1);
            }
            if (t.authMode == "bearer")
            {
                c.BearerToken = Extra(extras, "storageToken");
                DateTime exp;
                c.BearerExpiresUtc = DateTime.TryParse(Extra(extras, "storageTokenExpiresUtc"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out exp) ? exp : DateTime.UtcNow.AddMinutes(30);
            }
            string err = BlobRest.ValidateTarget(t, c);
            if (err != null) throw new ApiError(400, err);
            if (t.authMode == "sas") t.sasInfo = BlobRest.DescribeSas(c.SasToken);
            if (string.IsNullOrWhiteSpace(t.endpoint)) t.endpoint = "https://" + t.accountName + ".blob.core.windows.net";
            var client = new BlobRest(t, c);
            lock (gate)
            {
                if (azureClient != null) azureClient.Dispose();
                azure = t;
                azureCreds = c;
                azureClient = client;
            }
            return TargetsJson();
        }

        string ConfigureFs(Dictionary<string, object> b, IDictionary extras)
        {
            if (IsBusy()) throw new ApiError(409, "A test or recording is in progress.");
            string p = (Json.Str(b, "fsPath", "") ?? "").Trim();
            if (p.Length == 0) throw new ApiError(400, "Enter a folder path (local, mapped drive or UNC share).");
            if (p.IndexOfAny(Path.GetInvalidPathChars()) >= 0) throw new ApiError(400, "The path contains invalid characters.");
            var info = OnPremInfo.DescribeWithin(p, false, 8000);
            string detail = Extra(extras, "onpremJson");
            if (!string.IsNullOrWhiteSpace(detail)) info.detail = new RawJson(detail);
            var t = new TargetInfo();
            t.kind = "fs";
            t.label = Json.Str(b, "label", "On-premises storage");
            t.fsPath = info.path;
            t.fsInfo = info;
            t.configuredUtc = Clock.Iso(DateTime.UtcNow);
            lock (gate) fs = t;
            return TargetsJson();
        }

        string ClearTarget(string kind)
        {
            if (IsBusy()) throw new ApiError(409, "A test or recording is in progress.");
            lock (gate)
            {
                if (kind == "azure")
                {
                    if (azureClient != null) azureClient.Dispose();
                    azure = null; azureCreds = null; azureClient = null;
                }
                else if (kind == "fs") fs = null;
            }
            return TargetsJson();
        }

        // ---------------- Jobs ----------------
        Job StartJob(string kind, Func<Job, Task<string>> work)
        {
            var job = new Job();
            job.id = Guid.NewGuid().ToString("N").Substring(0, 16);
            job.kind = kind;
            job.startedUtc = Clock.Iso(DateTime.UtcNow);
            jobs[job.id] = job;
            if (jobs.Count > 300)
            {
                foreach (var old in jobs.Values.Where(x => x.status != "running").OrderBy(x => x.startedUtc).Take(100).ToList())
                {
                    Job removed;
                    jobs.TryRemove(old.id, out removed);
                }
            }
            Task.Run(async () =>
            {
                try
                {
                    string res = await work(job).ConfigureAwait(false);
                    job.result = new RawJson(res);
                    job.status = "done";
                }
                catch (Exception ex)
                {
                    job.error = BlobRest.Flatten(ex);
                    job.status = "failed";
                }
                job.progress = 1;
                job.endedUtc = Clock.Iso(DateTime.UtcNow);
            });
            return job;
        }

        static string JobJson(Job j)
        {
            return "{\"jobId\":" + Json.Quote(j.id) + "}";
        }

        Job TestTarget(string kind)
        {
            TargetInfo t;
            BlobRest client;
            lock (gate)
            {
                t = kind == "fs" ? fs : azure;
                client = kind == "fs" ? null : azureClient;
            }
            if (t == null) throw new ApiError(400, "Configure the " + (kind == "fs" ? "file-system" : "Azure") + " target first.");
            return StartJob("probe", async (job) =>
            {
                job.message = "Probing " + Runner.Describe(t);
                var res = await Probe.RunAsync(t, client, new RunClock(), true, null, CancellationToken.None).ConfigureAwait(false);
                if (client != null)
                {
                    var sampler = new SystemSampler(res.localAddress);
                    res.nicName = sampler.NicName;
                    res.nicDescription = sampler.NicDescription;
                    res.nicSpeedBps = sampler.NicSpeedBps;
                }
                return Json.Serialize(res);
            });
        }

        Job ListBlobsJob(Dictionary<string, object> b)
        {
            BlobRest client;
            lock (gate) client = azureClient;
            if (client == null) throw new ApiError(400, "Configure the Azure target first.");
            string prefix = Json.Str(b, "prefix", "") ?? "";
            bool folders = Json.Bool(b, "delimiter", false);
            int max = Math.Max(1, Math.Min(50000, Json.Int(b, "max", 5000)));
            return StartJob("list-blobs", async (job) =>
            {
                var all = new List<BlobItem>();
                var prefixes = folders ? new List<string>() : null;
                string marker = null;
                var clock = new RunClock();
                bool truncated = false;
                do
                {
                    int listed = all.Count + (prefixes != null ? prefixes.Count : 0);
                    var o = await client.SendAsync(client.ListRequestIn(null, prefix, folders ? "/" : null, marker, Math.Max(1, Math.Min(5000, max - listed)), true, "plab-list-" + Guid.NewGuid().ToString("N").Substring(0, 10)),
                        null, clock, CancellationToken.None, 60000, null).ConfigureAwait(false);
                    if (!o.Ok) throw new InvalidOperationException("List Blobs failed: " + o.Error);
                    string next;
                    all.AddRange(BlobRest.ParseList(o.BodyText, out next, prefixes, null));
                    marker = next;
                    job.message = "Listed " + all.Count + " blob(s)" + (folders ? " and " + prefixes.Count + " folder(s)" : "");
                    if (all.Count + (prefixes != null ? prefixes.Count : 0) >= max && marker != null) { truncated = true; break; }
                } while (marker != null);
                var d = new Dictionary<string, object>();
                d["prefix"] = prefix;
                if (folders) d["prefixes"] = prefixes;
                d["blobs"] = all;
                d["truncated"] = truncated;
                return Json.Serialize(d);
            });
        }

        // ---------------- Storage Analytics (classic) logs: Azure-side evidence with the account key ----------------
        static string Crid(string prefix) { return prefix + Guid.NewGuid().ToString("N").Substring(0, 10); }

        static string AccessHint(HttpOutcome o, TargetInfo t)
        {
            if (o.Status != 403 || t == null) return "";
            if (t.authMode == "sas") return " A container SAS cannot read account settings or the $logs container: connect with the account key, or a SAS for the whole account (service and container resource types).";
            if (t.authMode == "bearer") return " Your Microsoft Entra ID sign-in needs a role that allows this: Storage Blob Data Reader on the account to read $logs; to read the logging setting, use the account key or the Azure portal.";
            return " Check that shared key access is allowed on the storage account and that the key is current.";
        }

        // Reads the current setting; this tool never changes it.
        Job ClassicLoggingJob()
        {
            BlobRest client;
            TargetInfo t;
            lock (gate) { client = azureClient; t = azure; }
            if (client == null) throw new ApiError(400, "Connect the storage account first.");
            return StartJob("classic-logging", async (job) =>
            {
                var clock = new RunClock();
                job.message = "Reading the blob service logging setting";
                var get = await client.SendAsync(client.ServicePropertiesRequest(Crid("plab-logging-")), null, clock, CancellationToken.None, 60000, null).ConfigureAwait(false);
                if (!get.Ok) throw new InvalidOperationException("Get Blob Service Properties failed: " + get.Error + AccessHint(get, t));
                var d = BlobRest.ParseLogging(get.BodyText);
                d["account"] = t.accountName;
                d["checkedUtc"] = Clock.Iso(DateTime.UtcNow);
                return Json.Serialize(d);
            });
        }

        static bool MetaUtc(Dictionary<string, string> md, string key, out DateTime v)
        {
            v = DateTime.MinValue;
            string s;
            return md != null && md.TryGetValue(key, out s) && DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out v);
        }

        // Reads $logs/blob/YYYY/MM/DD/hh00/*.log for the hours around a run and keeps this run's requests (its
        // x-ms-client-request-id prefix) or, for an application session, every request in the session window.
        Job ClassicLogsJob(string id, string dir)
        {
            BlobRest client;
            TargetInfo t;
            lock (gate) { client = azureClient; t = azure; }
            if (client == null) throw new ApiError(400, "Connect the storage account first: reading the $logs container needs the account key (or an account SAS or Microsoft Entra ID role that covers $logs).");
            var sum = Json.Obj(Json.Parse(File.ReadAllText(Path.Combine(dir, "summary.json"), Encoding.UTF8)));
            string account = Json.Str(Json.Obj(Json.Get(sum, "target")), "accountName", "") ?? "";
            if (!string.Equals(account, t.accountName, StringComparison.OrdinalIgnoreCase))
                throw new ApiError(400, "This run used storage account '" + account + "'. Connect that account to read its Storage Analytics logs.");
            string mode = Json.Str(sum, "kind", "synthetic") == "recorder" ? "window" : "run";
            DateTime from = ParseUtc(Json.Str(sum, "startUtc", null)).AddMinutes(-1);
            DateTime to = ParseUtc(Json.Str(sum, "endUtc", null) ?? Json.Str(sum, "startUtc", null)).AddMinutes(2);
            string ws0 = Json.Str(sum, "windowStartUtc", null), ws1 = Json.Str(sum, "windowEndUtc", null);
            if (mode == "window" && !string.IsNullOrEmpty(ws0) && !string.IsNullOrEmpty(ws1)) { from = ParseUtc(ws0).AddSeconds(-30); to = ParseUtc(ws1).AddSeconds(60); }
            if ((to - from).TotalHours > 24) to = from.AddHours(24);
            string cridPrefix = "plab-" + id;
            return StartJob("classic-logs", async (job) =>
            {
                var clock = new RunClock();
                var rows = new List<object[]>();
                var notes = new List<string>();
                int blobsListed = 0, blobsRead = 0, lines = 0;
                long bytesRead = 0;
                bool noContainer = false, capped = false;
                // The hour folder of an entry is not guaranteed to be the hour of its request: scan one hour either side
                // and skip blobs whose StartTime/EndTime metadata cannot overlap the window.
                DateTime h0 = new DateTime(from.Year, from.Month, from.Day, from.Hour, 0, 0, DateTimeKind.Utc).AddHours(-1);
                DateTime h1 = new DateTime(to.Year, to.Month, to.Day, to.Hour, 0, 0, DateTimeKind.Utc).AddHours(1);
                for (var hr = h0; hr <= h1 && !noContainer && !capped; hr = hr.AddHours(1))
                {
                    if (hr > DateTime.UtcNow.AddHours(1)) break;
                    string prefix = "blob/" + hr.ToString("yyyy'/'MM'/'dd'/'HH", CultureInfo.InvariantCulture) + "00/";
                    string marker = null;
                    do
                    {
                        job.message = "Listing $logs/" + prefix;
                        var meta = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
                        var lo = await client.SendAsync(client.ListRequestIn("$logs", prefix, null, marker, 5000, true, Crid("plab-classiclogs-")), null, clock, CancellationToken.None, 60000, null).ConfigureAwait(false);
                        if (lo.Status == 404) { noContainer = true; break; }
                        if (!lo.Ok) throw new InvalidOperationException("Listing the $logs container failed: " + lo.Error + AccessHint(lo, t));
                        string next;
                        var items = BlobRest.ParseList(lo.BodyText, out next, null, meta);
                        marker = next;
                        foreach (var it in items)
                        {
                            blobsListed++;
                            Dictionary<string, string> md;
                            meta.TryGetValue(it.name, out md);
                            DateTime s0, s1;
                            if (MetaUtc(md, "StartTime", out s0) && MetaUtc(md, "EndTime", out s1) && (s1 < from.AddMinutes(-1) || s0 > to.AddMinutes(1))) continue;
                            if (it.size > 512L * 1024 * 1024 || bytesRead > 2048L * 1024 * 1024)
                            {
                                notes.Add("$logs/" + it.name + " (" + it.size + " bytes) was not read: the size limit of this tool was reached. Download it with the commands shown and search it for the client request IDs.");
                                continue;
                            }
                            job.message = "Reading $logs/" + it.name + " (" + rows.Count + " matching entries so far)";
                            var g = await client.SendAsync(client.NewRequestIn("$logs", HttpMethod.Get, it.name, null, Crid("plab-classiclogs-")), null, clock, CancellationToken.None, 300000, null).ConfigureAwait(false);
                            if (!g.Ok) throw new InvalidOperationException("Reading $logs/" + it.name + " failed: " + g.Error + AccessHint(g, t));
                            blobsRead++;
                            bytesRead += g.Bytes;
                            foreach (var line in (g.BodyText ?? "").Split('\n'))
                            {
                                DateTime start;
                                string cr;
                                var row = ClassicLog.ToRow(line, out start, out cr);
                                if (row == null) continue;
                                lines++;
                                bool keep = mode == "run" ? (cr != null && cr.StartsWith(cridPrefix, StringComparison.Ordinal)) : (start >= from && start <= to);
                                if (!keep) continue;
                                if (rows.Count >= LogRowLimit) { capped = true; break; }
                                rows.Add(row);
                            }
                        }
                    } while (marker != null && !capped);
                }
                rows.Sort((a, b) => string.CompareOrdinal((string)a[0], (string)b[0]));
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.classiclogs/1";
                doc["source"] = "storage-analytics";
                doc["account"] = t.accountName;
                doc["mode"] = mode;
                doc["from"] = Clock.Iso(from);
                doc["to"] = Clock.Iso(to);
                doc["filter"] = mode == "run" ? "client-request-id starts with " + cridPrefix : "request-start-time between " + Clock.Iso(from) + " and " + Clock.Iso(to);
                doc["rowLimit"] = LogRowLimit;
                doc["logBlobsListed"] = blobsListed;
                doc["logBlobsRead"] = blobsRead;
                doc["logBytesRead"] = bytesRead;
                doc["logLines"] = lines;
                doc["containerMissing"] = noContainer;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                if (notes.Count > 0) doc["notes"] = notes;
                var table = new Dictionary<string, object>();
                table["name"] = "PrimaryResult";
                table["columns"] = ClassicLog.Columns.Select(cn => (object)new Dictionary<string, object> { { "name", cn }, { "type", "string" } }).ToList();
                table["rows"] = rows;
                doc["response"] = new Dictionary<string, object> { { "tables", new List<object> { table } } };
                File.WriteAllText(Path.Combine(dir, "azure-classic-logs.json"), Json.Serialize(doc), new UTF8Encoding(false));
                return "{\"saved\":\"azure-classic-logs.json\",\"rows\":" + rows.Count + ",\"logBlobs\":" + blobsRead + ",\"logLines\":" + lines + ",\"containerMissing\":" + (noContainer ? "true" : "false") + "}";
            });
        }

        // ---------------- Runs ----------------
        static readonly Regex AccountIdRx = new Regex("^/subscriptions/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/resourceGroups/[^/\"'`$<>\\s]{1,90}/providers/Microsoft\\.Storage/storageAccounts/([a-z0-9]{3,24})$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        static readonly Regex GuidRx = new Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", RegexOptions.CultureInvariant);

        // Optional Azure context recorded with a run so its report can pre-fill evidence commands.
        // Values are validated; a resource ID is kept only when it names the target account.
        static Dictionary<string, object> AzureRefFrom(Dictionary<string, object> b, TargetInfo t)
        {
            if (t == null || t.kind != "azure") return null;
            var d = new Dictionary<string, object>();
            string rid = (Json.Str(b, "azureResourceId", "") ?? "").Trim();
            var m = AccountIdRx.Match(rid);
            if (m.Success && string.Equals(m.Groups[1].Value, t.accountName, StringComparison.OrdinalIgnoreCase)) d["resourceId"] = rid;
            string ws = (Json.Str(b, "workspaceId", "") ?? "").Trim();
            if (GuidRx.IsMatch(ws)) d["workspaceId"] = ws.ToLowerInvariant();
            return d.Count > 0 ? d : null;
        }

        string StartRun(Dictionary<string, object> b, string envJson)
        {
            TargetInfo t;
            BlobRest client;
            string kind = Json.Str(b, "target", "azure");
            lock (gate)
            {
                if (active != null && !active.finished) throw new ApiError(409, "A test is already running.");
                if (recorder != null && recorder.status == "recording") throw new ApiError(409, "Stop the application recorder session first.");
                t = kind == "fs" ? fs : azure;
                client = kind == "fs" ? null : azureClient;
            }
            if (t == null) throw new ApiError(400, "Configure the " + (kind == "fs" ? "on-premises (file-system)" : "Azure Blob") + " target first.");
            var plan = Plan.FromJson(b);
            plan.EnsureReadOnly();
            if (plan.mode == "files" && plan.vus.Sum(v => v.items.Count) == 0) throw new ApiError(400, "Select at least one file for the test.");
            if (plan.mode == "files" && kind == "azure" && plan.vus.Any(v => v.items.Any(x => x.op == "download" && string.IsNullOrEmpty(x.blob))))
                throw new ApiError(400, "Every download item needs a blob name.");
            var c = new RunContext();
            string tc = Regex.Replace((plan.testCase ?? "custom").ToLowerInvariant(), "[^a-z0-9]", "");
            if (tc.Length == 0) tc = "custom";
            if (tc.Length > 12) tc = tc.Substring(0, 12);
            c.runId = DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-" + tc + "-" + Guid.NewGuid().ToString("N").Substring(0, 4);
            c.crPrefix = "plab-" + c.runId;
            c.dir = Path.Combine(RunsRoot, c.runId);
            ReadOnly.LocalWrite(c.dir);
            Directory.CreateDirectory(c.dir);
            c.plan = plan;
            c.target = t;
            c.azure = AzureRefFrom(b, t);
            c.blob = client;
            c.envJson = envJson;
            c.clock = new RunClock();
            lock (gate) active = c;
            Task.Run(async () =>
            {
                await Runner.RunAsync(c).ConfigureAwait(false);
                Dictionary<string, object> verdict = null;
                try { verdict = Persist(c); }
                catch (Exception ex) { c.Log("error", "Could not save results: " + BlobRest.Flatten(ex)); }
                c.finished = true;
                Audit("run.end", c.runId, "Run " + c.status + (verdict != null ? ": " + verdict["result"] + " (exit code " + verdict["exitCode"] + ")" : ""));
            });
            return "{\"runId\":" + Json.Quote(c.runId) + "}";
        }

        string CancelRun()
        {
            RunContext c;
            lock (gate) c = active;
            if (c == null || c.finished) return "{\"cancelled\":false}";
            c.cts.Cancel();
            return "{\"cancelled\":true}";
        }

        // sinceRow < 0: the caller did not ask for the on-premises counters (orow), so the recording is left out: it
        // grows to thousands of rows, and the header, series and unattended polls only need the run's state.
        string RunStatus(int sinceFiles, int sinceSamples, int sinceLog, int sinceRow, int sinceGen)
        {
            RunContext c;
            lock (gate) c = active;
            var d = new Dictionary<string, object>();
            if (c == null) { d["active"] = false; return Json.Serialize(d); }
            var mon = c.onprem;
            if (mon != null && sinceRow >= 0) d["onprem"] = mon.Live(sinceRow, sinceGen, 0);
            d["active"] = !c.finished;
            d["finished"] = c.finished;
            d["runId"] = c.runId;
            d["name"] = c.plan.name;
            d["testCase"] = c.plan.testCase;
            d["mode"] = c.plan.mode;
            d["targetKind"] = c.target.kind;
            d["status"] = c.status;
            d["phase"] = c.phase;
            d["message"] = c.message;
            d["iter"] = c.iter;
            d["iterations"] = c.plan.iterations;
            d["durationSec"] = c.plan.durationSec;
            d["startUtc"] = c.startUtc;
            d["elapsedMs"] = c.clock.Ms();
            d["filesTotal"] = c.filesTotal;
            d["filesDone"] = Volatile.Read(ref c.filesDone);
            d["filesFailed"] = Volatile.Read(ref c.filesFailed);
            d["bytesTotal"] = c.bytesTotal;
            d["bytesDone"] = Interlocked.Read(ref c.bytesDone);
            d["wireUp"] = Interlocked.Read(ref c.wireUp);
            d["wireDown"] = Interlocked.Read(ref c.wireDown);
            d["inflight"] = Volatile.Read(ref c.inflight);
            d["opsDone"] = Interlocked.Read(ref c.opsDone);
            d["retries"] = Interlocked.Read(ref c.retries);
            d["errors"] = Interlocked.Read(ref c.errors);
            d["throttled"] = Interlocked.Read(ref c.throttled);
            d["error"] = c.error;
            lock (c.sync)
            {
                d["files"] = c.files.Skip(Math.Max(0, sinceFiles)).Take(2000).ToList();
                d["nextFiles"] = Math.Min(c.files.Count, Math.Max(0, sinceFiles) + 2000);
                d["samples"] = c.samples.Skip(Math.Max(0, sinceSamples)).ToList();
                d["nextSamples"] = c.samples.Count;
                d["log"] = c.log.Skip(Math.Max(0, sinceLog)).ToList();
                d["nextLog"] = c.log.Count;
                d["windows"] = c.windows.ToList();
            }
            return Json.Serialize(d);
        }

        Dictionary<string, object> Persist(RunContext c)
        {
            var stats = Runner.ComputeStats(c);
            var doc = new Dictionary<string, object>();
            doc["schema"] = "blobperflab.run/1";
            doc["tool"] = ToolName;
            doc["toolVersion"] = Version;
            doc["kind"] = "synthetic";
            doc["runId"] = c.runId;
            doc["name"] = c.plan.name;
            doc["testCase"] = c.plan.testCase;
            doc["description"] = c.plan.description;
            doc["mode"] = c.plan.mode;
            doc["status"] = c.status;
            doc["error"] = c.error;
            doc["startUtc"] = c.startUtc;
            doc["endUtc"] = c.endUtc;
            doc["durationMs"] = c.clock.Ms();
            doc["customer"] = c.plan.customer;
            doc["operator"] = c.plan.operatorName;
            doc["clientLocation"] = c.plan.clientLocation;
            doc["notes"] = c.plan.notes;
            doc["target"] = c.target;
            doc["azure"] = c.azure;
            var planDoc = c.plan.Describe();
            if (c.target.kind == "fs")
            {
                planDoc["fsCache"] = c.plan.fsCache;
                if (c.fsCacheFallback) planDoc["fsCacheFallback"] = true;
            }
            doc["plan"] = planDoc;
            doc["environment"] = new RawJson(string.IsNullOrWhiteSpace(c.envJson) ? "null" : c.envJson);
            doc["probe"] = c.probe;
            if (c.onprem != null) doc["onprem"] = c.onprem.ToJson();
            var meas = new Dictionary<string, object>();
            meas["clock"] = "System.Diagnostics.Stopwatch (QueryPerformanceCounter); all times are milliseconds since the run anchor and absolute UTC = anchor + offset";
            meas["anchorUtc"] = Clock.Iso(c.clock.Utc0);
            meas["stopwatchFrequency"] = System.Diagnostics.Stopwatch.Frequency;
            meas["clientRequestIdPrefix"] = c.crPrefix;
            meas["apiVersion"] = BlobRest.ApiVersion;
            meas["userAgent"] = BlobRest.UserAgent;
            meas["percentiles"] = "linear interpolation between closest ranks (Excel PERCENTILE.INC)";
            meas["throughput"] = "aggregate MiB/s = bytes of successful transfers / measurement window; window = first transfer start to last transfer end, summed over iterations";
            meas["units"] = "MiB = 1,048,576 bytes; Mbps = 1,000,000 bits per second";
            doc["measurement"] = meas;
            lock (c.sync)
            {
                doc["windows"] = c.windows.ToList();
                doc["stats"] = stats;
                doc["minutes"] = c.minutes.Values.ToList();
                doc["files"] = c.files.OrderBy(f => f.t0).ToList();
                doc["opsTotal"] = c.opsTotal;
                doc["opsTruncated"] = c.opsTruncated;
                doc["ops"] = c.ops.OrderBy(o => o.t0).ToList();
                doc["samples"] = c.samples.ToList();
                doc["log"] = c.log.ToList();
                doc["warnings"] = c.warnings.ToList();
            }
            string json = Json.Serialize(doc);
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            File.WriteAllBytes(Path.Combine(c.dir, "run.json"), bytes);
            c.runJsonSha256 = Hashing.Sha256Hex(bytes);
            var verdict = WriteSummary(c.dir, doc, stats, c.runJsonSha256);
            var sb = new StringBuilder();
            lock (c.sync) foreach (var l in c.log) sb.Append(l.utc).Append(" [").Append(l.level).Append("] ").Append(l.msg).Append("\r\n");
            sb.Append(Clock.Iso(DateTime.UtcNow)).Append(" [info] run.json SHA-256 ").Append(c.runJsonSha256).Append("\r\n");
            File.WriteAllText(Path.Combine(c.dir, "run.log"), sb.ToString(), new UTF8Encoding(false));
            return verdict;
        }

        static Dictionary<string, object> WriteSummary(string dir, Dictionary<string, object> doc, Stats stats, string sha)
        {
            var s = new Dictionary<string, object>();
            foreach (var k in new[] { "runId", "kind", "name", "testCase", "mode", "status", "error", "startUtc", "endUtc", "customer", "operator", "clientLocation", "azure" })
                s[k] = doc.ContainsKey(k) ? doc[k] : null;
            var t = doc["target"] as TargetInfo;
            if (t != null)
            {
                var td = new Dictionary<string, object>();
                td["kind"] = t.kind;
                td["label"] = t.label;
                td["accountName"] = t.accountName;
                td["container"] = t.container;
                td["fsPath"] = t.fsPath;
                if (t.fsInfo != null) { td["fsKind"] = t.fsInfo.kind; td["fsKindText"] = t.fsInfo.kindText; }
                td["authMode"] = t.authMode;
                s["target"] = td;
            }
            var windows = doc.ContainsKey("windows") ? doc["windows"] as List<IterationWindow> : null;
            if (windows != null && windows.Count > 0)
            {
                s["windowStartUtc"] = windows[0].startUtc;
                s["windowEndUtc"] = windows[windows.Count - 1].endUtc;
            }
            else
            {
                s["windowStartUtc"] = doc.ContainsKey("startUtc") ? doc["startUtc"] : null;
                s["windowEndUtc"] = doc.ContainsKey("endUtc") ? doc["endUtc"] : null;
            }
            if (stats != null)
            {
                s["files"] = stats.files;
                s["filesOk"] = stats.filesOk;
                s["filesFailed"] = stats.filesFailed;
                s["bytes"] = stats.bytes;
                s["mibps"] = stats.mibps;
                s["mbps"] = stats.mbps;
                s["windowMs"] = stats.windowMs;
                s["requests"] = stats.requests;
                s["requestErrors"] = stats.requestErrors;
                s["retries"] = stats.retries;
                s["opsPerSec"] = stats.opsPerSec;
                s["directions"] = stats.directions.Select(x => new Dictionary<string, object> { { "direction", x.direction }, { "mibps", x.mibps }, { "ok", x.ok }, { "files", x.files }, { "p50", x.fileMs != null ? x.fileMs.p50 : 0 }, { "p95", x.fileMs != null ? x.fileMs.p95 : 0 } }).ToList();
                s["operations"] = stats.operations.Select(x => new Dictionary<string, object> { { "op", x.op }, { "count", x.count }, { "p50", x.ms != null ? x.ms.p50 : 0 }, { "p95", x.ms != null ? x.ms.p95 : 0 }, { "perSec", x.perSec } }).ToList();
            }
            s["runJsonSha256"] = sha;
            Dictionary<string, object> verdict = null;
            if (stats != null && doc.ContainsKey("plan"))
            {
                verdict = RunVerdict(doc["plan"] as Dictionary<string, object>, stats, Convert.ToString(doc["status"], CultureInfo.InvariantCulture));
                // The most frequent failure of the measurement, so an unattended run can say why it failed.
                var ops = doc.ContainsKey("ops") ? doc["ops"] as List<OpRecord> : null;
                var top = ops == null ? null : ops.Where(o => o.phase == "measure" && (o.status < 200 || o.status >= 300))
                    .GroupBy(o => (o.status > 0 ? o.status.ToString(CultureInfo.InvariantCulture) + " " : "") + (o.code ?? Clip(o.err ?? "", 120)))
                    .OrderByDescending(g => g.Count()).FirstOrDefault();
                if (top != null) verdict["topError"] = top.Key.Trim() + " (" + top.Count().ToString(CultureInfo.InvariantCulture) + "x)";
                s["verdict"] = verdict;
            }
            File.WriteAllText(Path.Combine(dir, "summary.json"), Json.Serialize(s), new UTF8Encoding(false));
            return verdict;
        }

        string RunDir(string id)
        {
            if (id == null || !RunIdRx.IsMatch(id)) throw new ApiError(400, "Invalid run id.");
            string dir = Path.Combine(RunsRoot, id);
            if (!Directory.Exists(dir)) throw new ApiError(404, "Run " + id + " not found.");
            return dir;
        }

        string ListRuns()
        {
            var items = new List<KeyValuePair<string, string>>();
            foreach (var d in Directory.GetDirectories(RunsRoot))
            {
                string sum = Path.Combine(d, "summary.json");
                if (!File.Exists(sum)) continue;
                string id = Path.GetFileName(d);
                var sb = new StringBuilder();
                sb.Append("{\"summary\":").Append(File.ReadAllText(sum, Encoding.UTF8));
                sb.Append(",\"hasMetrics\":").Append(File.Exists(Path.Combine(d, "azure-metrics.json")) ? "true" : "false");
                sb.Append(",\"hasLogs\":").Append(File.Exists(Path.Combine(d, "azure-logs.json")) ? "true" : "false");
                sb.Append(",\"hasClassicLogs\":").Append(File.Exists(Path.Combine(d, "azure-classic-logs.json")) ? "true" : "false");
                sb.Append(",\"hasActivity\":").Append(File.Exists(Path.Combine(d, "azure-activity.json")) ? "true" : "false");
                sb.Append(",\"hasOnprem\":").Append(File.Exists(Path.Combine(d, "onprem.json")) ? "true" : "false");
                sb.Append(",\"hasReport\":").Append(File.Exists(Path.Combine(d, "report.html")) ? "true" : "false");
                sb.Append(",\"hasPack\":").Append(File.Exists(Path.Combine(d, "ai-pack.zip")) ? "true" : "false");
                var notes = ReadNotes(d);
                if (notes != null)
                {
                    var ns = new Dictionary<string, object>();
                    ns["verdict"] = Json.Str(notes, "verdict", "");
                    ns["tags"] = CleanTags(Json.Get(notes, "tags"), false);
                    ns["hasText"] = !string.IsNullOrWhiteSpace(Json.Str(notes, "text", ""));
                    sb.Append(",\"notes\":").Append(Json.Serialize(ns));
                }
                sb.Append(",\"dir\":").Append(Json.Quote(d)).Append('}');
                items.Add(new KeyValuePair<string, string>(id, sb.ToString()));
            }
            var ordered = items.OrderByDescending(x => x.Key, StringComparer.Ordinal).Select(x => x.Value).ToArray();
            return "[" + string.Join(",", ordered) + "]";
        }

        string RunBundle(string id, string dir)
        {
            string runPath = Path.Combine(dir, "run.json");
            if (!File.Exists(runPath)) throw new ApiError(404, "run.json missing for " + id);
            byte[] bytes = File.ReadAllBytes(runPath);
            var sb = new StringBuilder(bytes.Length + 4096);
            sb.Append("{\"runId\":").Append(Json.Quote(id));
            sb.Append(",\"runSha256\":").Append(Json.Quote(Hashing.Sha256Hex(bytes)));
            sb.Append(",\"dir\":").Append(Json.Quote(dir));
            sb.Append(",\"run\":").Append(Encoding.UTF8.GetString(bytes));
            foreach (var part in new[] { "azureMetrics:azure-metrics.json", "azureLogs:azure-logs.json", "classicLogs:azure-classic-logs.json", "notes:notes.json", "azureResource:azure-resource.json", "azureActivity:azure-activity.json", "onprem:onprem.json" })
            {
                var kv = part.Split(':');
                string text = ReadText(Path.Combine(dir, kv[1]));
                sb.Append(",\"").Append(kv[0]).Append("\":").Append(string.IsNullOrWhiteSpace(text) ? "null" : text);
            }
            sb.Append('}');
            return sb.ToString();
        }

        string DeleteRun(string id, string dir)
        {
            lock (gate)
            {
                if (active != null && active.runId == id && !active.finished) throw new ApiError(409, "This run is still in progress.");
            }
            // Only a saved run of this tool, in its own data folder, can be removed.
            ReadOnly.LocalWrite(dir);
            Directory.Delete(dir, true);
            return "{\"deleted\":" + Json.Quote(id) + "}";
        }

        string SaveNotes(string dir, Dictionary<string, object> b)
        {
            var old = ReadNotes(dir);
            var d = new Dictionary<string, object>();
            d["updatedUtc"] = Clock.Iso(DateTime.UtcNow);
            d["author"] = LimitText(Json.Str(b, "author", ""), 120, "The analyst name");
            d["text"] = LimitText(Json.Str(b, "text", ""), 20000, "The notes");
            d["verdict"] = LimitText(Json.Str(b, "verdict", ""), 120, "The verdict");
            d["tags"] = b.ContainsKey("tags") ? CleanTags(Json.Get(b, "tags"), true) : CleanTags(Json.Get(old, "tags"), false);
            WriteNotes(dir, d);
            return Json.Serialize(d);
        }

        static readonly Regex TagRx = new Regex(@"^[A-Za-z0-9 ._:-]{1,32}$", RegexOptions.CultureInvariant);

        // Up to 10 short labels, given as a list or as comma-separated text; strict = refuse an invalid tag instead of skipping it.
        static List<string> CleanTags(object v, bool strict)
        {
            var raw = new List<string>();
            var list = Json.Arr(v);
            if (list != null) foreach (var x in list) raw.Add(Convert.ToString(x, CultureInfo.InvariantCulture));
            else if (v is string) raw.AddRange(((string)v).Split(','));
            var tags = new List<string>();
            foreach (var r in raw)
            {
                string t = (r ?? "").Trim();
                if (t.Length == 0) continue;
                if (!TagRx.IsMatch(t))
                {
                    if (strict) throw new ApiError(400, "A tag may hold letters, digits, spaces and . _ : - (at most 32 characters): " + t);
                    continue;
                }
                if (!tags.Any(x => string.Equals(x, t, StringComparison.OrdinalIgnoreCase))) tags.Add(t);
            }
            if (tags.Count > 10)
            {
                if (strict) throw new ApiError(400, "A run can have at most 10 tags.");
                tags = tags.Take(10).ToList();
            }
            return tags;
        }

        static string LimitText(string s, int max, string what)
        {
            s = s ?? "";
            if (s.Length > max) throw new ApiError(400, what + " is longer than " + max + " characters.");
            return s;
        }

        static Dictionary<string, object> ReadNotes(string dir)
        {
            string text = ReadText(Path.Combine(dir, "notes.json"));
            if (string.IsNullOrWhiteSpace(text)) return null;
            try { return Json.Obj(Json.Parse(text)); }
            catch (Exception) { return null; }
        }

        static void WriteNotes(string dir, Dictionary<string, object> d)
        {
            string p = Path.Combine(dir, "notes.json");
            ReadOnly.LocalWrite(p);
            File.WriteAllText(p, Json.Serialize(d), new UTF8Encoding(false));
        }

        // Add or remove tags on several runs at once; their notes and verdicts stay as they are. Nothing is written unless
        // every run exists and keeps at most 10 tags.
        string BulkTags(Dictionary<string, object> b)
        {
            var ids = Json.Arr(Json.Get(b, "ids"));
            if (ids == null || ids.Count == 0) throw new ApiError(400, "Select at least one run.");
            if (ids.Count > 500) throw new ApiError(400, "Select at most 500 runs.");
            var add = CleanTags(Json.Get(b, "add"), true);
            var remove = CleanTags(Json.Get(b, "remove"), true);
            if (add.Count == 0 && remove.Count == 0) throw new ApiError(400, "Give the tags to add or to remove.");
            var updates = new List<KeyValuePair<string, Dictionary<string, object>>>();
            foreach (var x in ids)
            {
                string id = Convert.ToString(x, CultureInfo.InvariantCulture);
                string dir = RunDir(id);
                var d = ReadNotes(dir) ?? new Dictionary<string, object>();
                var tags = CleanTags(Json.Get(d, "tags"), false);
                tags.RemoveAll(t => remove.Any(r => string.Equals(r, t, StringComparison.OrdinalIgnoreCase)));
                foreach (var t in add) if (!tags.Any(y => string.Equals(y, t, StringComparison.OrdinalIgnoreCase))) tags.Add(t);
                if (tags.Count > 10) throw new ApiError(400, "Run " + id + " would have more than 10 tags.");
                d["tags"] = tags;
                d["updatedUtc"] = Clock.Iso(DateTime.UtcNow);
                updates.Add(new KeyValuePair<string, Dictionary<string, object>>(dir, d));
            }
            foreach (var u in updates) WriteNotes(u.Key, u.Value);
            return "{\"updated\":" + updates.Count.ToString(CultureInfo.InvariantCulture) + "}";
        }

        string ClearAzure(string dir, string kind)
        {
            string file = kind == "logs" ? "azure-logs.json" : kind == "classic" ? "azure-classic-logs.json" : kind == "resource" ? "azure-resource.json" : kind == "activity" ? "azure-activity.json" : "azure-metrics.json";
            string p = Path.Combine(dir, file);
            ReadOnly.LocalWrite(p);
            if (File.Exists(p)) File.Delete(p);
            return "{\"cleared\":" + Json.Quote(file) + "}";
        }

        // Imported files come from the commands the tool generates for the infrastructure team
        // (az monitor metrics list / Invoke-AzRestMethod / az monitor log-analytics query).
        string ImportAzure(string dir, Dictionary<string, object> b)
        {
            string kind = Json.Str(b, "kind", "metrics");
            string fileName = Path.GetFileName(Json.Str(b, "fileName", "imported.json") ?? "imported.json");
            string text = Json.Str(b, "text", "");
            object parsed;
            try { parsed = Json.Parse(text); }
            catch (Exception ex) { throw new ApiError(400, fileName + " is not valid JSON: " + ex.Message); }
            if (kind == "metrics")
            {
                var po = Json.Obj(parsed);
                if (po == null || Json.Arr(Json.Get(po, "value")) == null) throw new ApiError(400, fileName + " does not look like Azure Monitor metrics output (no 'value' array).");
                string path = Path.Combine(dir, "azure-metrics.json");
                var doc = File.Exists(path) ? Json.Obj(Json.Parse(File.ReadAllText(path, Encoding.UTF8))) : null;
                List<object> queries;
                if (doc == null || Json.Str(doc, "source", "") != "import")
                {
                    doc = new Dictionary<string, object>();
                    doc["schema"] = "blobperflab.azuremetrics/1";
                    doc["source"] = "import";
                    queries = new List<object>();
                }
                else queries = Json.Arr(Json.Get(doc, "queries")) ?? new List<object>();
                queries.RemoveAll(x => Json.Str(Json.Obj(x), "name", "") == fileName);
                var q = new Dictionary<string, object>();
                q["name"] = fileName;
                q["status"] = 200.0;
                q["importedUtc"] = Clock.Iso(DateTime.UtcNow);
                q["response"] = parsed;
                queries.Add(q);
                doc["queries"] = queries;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                File.WriteAllText(path, Json.Serialize(doc), new UTF8Encoding(false));
                return "{\"imported\":" + Json.Quote(fileName) + ",\"queries\":" + queries.Count + "}";
            }
            if (kind == "logs")
            {
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azurelogs/1";
                doc["source"] = "import";
                doc["fileName"] = fileName;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["response"] = parsed;
                File.WriteAllText(Path.Combine(dir, "azure-logs.json"), Json.Serialize(doc), new UTF8Encoding(false));
                return "{\"imported\":" + Json.Quote(fileName) + "}";
            }
            throw new ApiError(400, "Unknown import kind.");
        }

        // ---------------- Azure Monitor / Log Analytics ----------------
        static async Task<KeyValuePair<int, string>> AzureCall(HttpMethod method, string url, string token, string jsonBody)
        {
            ReadOnly.Azure(method, url);
            var req = new HttpRequestMessage(method, url);
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            req.Headers.TryAddWithoutValidation("User-Agent", BlobRest.UserAgent);
            if (jsonBody != null) req.Content = new StringContent(jsonBody, Encoding.UTF8, "application/json");
            var sw = System.Diagnostics.Stopwatch.StartNew();
            int status = 0;
            try
            {
                using (var resp = await Arm.SendAsync(req).ConfigureAwait(false))
                {
                    status = (int)resp.StatusCode;
                    string text = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
                    return new KeyValuePair<int, string>(status, text);
                }
            }
            finally { Outbound.Azure(method.Method, url, status, sw.Elapsed.TotalMilliseconds); }
        }

        static string Esc(string s) { return Uri.EscapeDataString(s); }

        static string NormalizeAccountId(string resourceId)
        {
            if (string.IsNullOrWhiteSpace(resourceId)) throw new ApiError(400, "Enter the storage account resource ID (/subscriptions/.../storageAccounts/<name>).");
            string id = resourceId.Trim().TrimEnd('/');
            int bs = id.IndexOf("/blobServices", StringComparison.OrdinalIgnoreCase);
            if (bs > 0) id = id.Substring(0, bs);
            if (!Regex.IsMatch(id, "^/subscriptions/[0-9a-fA-F-]{36}/resourceGroups/[^/]+/providers/Microsoft\\.Storage/storageAccounts/[a-z0-9]{3,24}$", RegexOptions.IgnoreCase))
                throw new ApiError(400, "Not a storage account resource ID: " + resourceId);
            return id;
        }

        static string RequireToken(string token, string audience)
        {
            if (string.IsNullOrEmpty(token)) throw new ApiError(401, "No Azure token for " + audience + ". Sign in with 'az login' (or Connect-AzAccount) on this machine, or use the generated commands and import the JSON.");
            return token;
        }

        static DateTime ParseUtc(string s)
        {
            return DateTime.Parse(s, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal);
        }

        static void RunWindow(string dir, out DateTime from, out DateTime to)
        {
            var sum = Json.Obj(Json.Parse(File.ReadAllText(Path.Combine(dir, "summary.json"), Encoding.UTF8)));
            DateTime a = ParseUtc(Json.Str(sum, "windowStartUtc", null) ?? Json.Str(sum, "startUtc", null));
            DateTime b = ParseUtc(Json.Str(sum, "windowEndUtc", null) ?? Json.Str(sum, "endUtc", null));
            from = new DateTime(a.Year, a.Month, a.Day, a.Hour, a.Minute, 0, DateTimeKind.Utc).AddMinutes(-2);
            to = new DateTime(b.Year, b.Month, b.Day, b.Hour, b.Minute, 0, DateTimeKind.Utc).AddMinutes(3);
            if ((to - from).TotalHours > 24) to = from.AddHours(24);
        }

        sealed class MetricQuery
        {
            public string Name, Metrics, Aggregations, Filter;
            public int Top;
            public MetricQuery(string n, string m, string a, string f, int top) { Name = n; Metrics = m; Aggregations = a; Filter = f; Top = top; }
        }

        Job MetricsJob(string id, string dir, Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Azure Resource Manager");
            string accountId = NormalizeAccountId(Json.Str(b, "resourceId", null));
            string blobId = accountId + "/blobServices/default";
            DateTime from, to;
            RunWindow(dir, out from, out to);
            var queries = new[]
            {
                new MetricQuery("ingressEgressByApi", "Ingress,Egress", "Total", "ApiName eq '*'", 100),
                new MetricQuery("transactionsByApiResponse", "Transactions", "Total", "ApiName eq '*' and ResponseType eq '*'", 200),
                new MetricQuery("latencyByApi", "SuccessServerLatency,SuccessE2ELatency", "Average,Maximum,Minimum", "ApiName eq '*'", 100),
                new MetricQuery("accountTotals", "Ingress,Egress,Transactions", "Total", null, 10),
                new MetricQuery("latencyTotals", "SuccessServerLatency,SuccessE2ELatency,Availability", "Average,Maximum,Minimum", null, 10)
            };
            return StartJob("azure-metrics", async (job) =>
            {
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azuremetrics/1";
                doc["source"] = "arm-rest";
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["resourceId"] = blobId;
                doc["from"] = Clock.Iso(from);
                doc["to"] = Clock.Iso(to);
                doc["interval"] = "PT1M";
                var list = new List<object>();
                int okCount = 0;
                foreach (var mq in queries)
                {
                    job.message = "Azure Monitor: " + mq.Name;
                    string url = "https://management.azure.com" + blobId + "/providers/Microsoft.Insights/metrics?api-version=2023-10-01"
                        + "&metricnamespace=" + Esc("Microsoft.Storage/storageAccounts/blobServices")
                        + "&timespan=" + Esc(Clock.Iso(from) + "/" + Clock.Iso(to))
                        + "&interval=PT1M&metricnames=" + Esc(mq.Metrics) + "&aggregation=" + Esc(mq.Aggregations)
                        + (mq.Filter != null ? "&$filter=" + Esc(mq.Filter) : "") + "&top=" + mq.Top;
                    var res = await AzureCall(HttpMethod.Get, url, token, null).ConfigureAwait(false);
                    var q = new Dictionary<string, object>();
                    q["name"] = mq.Name;
                    q["metrics"] = mq.Metrics;
                    q["aggregation"] = mq.Aggregations;
                    q["filter"] = mq.Filter;
                    q["url"] = url;
                    q["status"] = res.Key;
                    if (res.Key == 200) { q["response"] = new RawJson(res.Value); okCount++; }
                    else q["error"] = res.Value.Length > 2000 ? res.Value.Substring(0, 2000) : res.Value;
                    list.Add(q);
                }
                doc["queries"] = list;
                if (okCount == 0) throw new InvalidOperationException("Azure Monitor returned no data: " + Json.Serialize(((Dictionary<string, object>)list[0])["error"]));
                job.message = "Reading storage account properties";
                var acct = await AzureCall(HttpMethod.Get, "https://management.azure.com" + accountId + "?api-version=2023-05-01", token, null).ConfigureAwait(false);
                if (acct.Key == 200) doc["account"] = new RawJson(acct.Value);
                else doc["accountError"] = "HTTP " + acct.Key;
                // Soft delete, versioning and change feed: the data-protection part of the readiness checklist.
                var blobSvc = await AzureCall(HttpMethod.Get, "https://management.azure.com" + blobId + "?api-version=2023-05-01", token, null).ConfigureAwait(false);
                if (blobSvc.Key == 200) doc["blobService"] = new RawJson(blobSvc.Value);
                string json = Json.Serialize(doc);
                File.WriteAllText(Path.Combine(dir, "azure-metrics.json"), json, new UTF8Encoding(false));
                return "{\"saved\":\"azure-metrics.json\",\"queries\":" + list.Count + ",\"ok\":" + okCount + "}";
            });
        }

        public const int LogRowLimit = 30000;

        public static string BuildKql(string mode, string accountName, string runId, DateTime from, DateTime to, DateTime focusFrom, DateTime focusTo)
        {
            if (!Regex.IsMatch(accountName ?? "", "^[a-z0-9]{3,24}$")) throw new ApiError(400, "Invalid storage account name.");
            if (!RunIdRx.IsMatch(runId ?? "")) throw new ApiError(400, "Invalid run id.");
            var sb = new StringBuilder();
            sb.Append("StorageBlobLogs\n");
            sb.Append("| where TimeGenerated between (datetime(").Append(Clock.Iso(from)).Append(") .. datetime(").Append(Clock.Iso(to)).Append("))\n");
            sb.Append("| where AccountName =~ \"").Append(accountName).Append("\"\n");
            if (mode == "run") sb.Append("| where ClientRequestId startswith \"plab-").Append(runId).Append("\"\n");
            sb.Append("| project TimeGenerated, OperationName, StatusCode, StatusText, DurationMs, ServerLatencyMs, RequestHeaderSize, RequestBodySize, ResponseHeaderSize, ResponseBodySize, ClientRequestId, CorrelationId, CallerIpAddress, AuthenticationType, TlsVersion, Protocol, UserAgentHeader, ObjectKey, MetricResponseType\n");
            if (mode == "run" && focusTo > focusFrom)
            {
                // Requests inside the measurement windows first, so the row limit drops preparation/clean-up rows rather than measured ones.
                sb.Append("| extend inWindow = TimeGenerated between (datetime(").Append(Clock.Iso(focusFrom.AddSeconds(-2))).Append(") .. datetime(").Append(Clock.Iso(focusTo.AddSeconds(2))).Append("))\n");
                sb.Append("| order by inWindow desc, TimeGenerated asc\n");
                sb.Append("| take ").Append(LogRowLimit).Append("\n");
                sb.Append("| project-away inWindow\n");
                sb.Append("| order by TimeGenerated asc");
            }
            else
            {
                sb.Append("| order by TimeGenerated asc\n");
                sb.Append("| take ").Append(LogRowLimit);
            }
            return sb.ToString();
        }

        Job LogsJob(string id, string dir, Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Log Analytics");
            var sum = Json.Obj(Json.Parse(File.ReadAllText(Path.Combine(dir, "summary.json"), Encoding.UTF8)));
            string kind = Json.Str(sum, "kind", "synthetic");
            if (kind == "capture") return CaptureLogsJob(dir, b, token);
            string ws = (Json.Str(b, "workspaceId", "") ?? "").Trim();
            if (!Regex.IsMatch(ws, "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"))
                throw new ApiError(400, "Enter the Log Analytics workspace ID (the GUID 'Workspace ID' / customerId, not the resource ID).");
            string account = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            string mode = Json.Str(b, "mode", kind == "recorder" ? "window" : "run");
            DateTime from, to;
            RunWindow(dir, out from, out to);
            DateTime focusFrom = DateTime.MinValue, focusTo = DateTime.MinValue;
            string ws0 = Json.Str(sum, "windowStartUtc", null), ws1 = Json.Str(sum, "windowEndUtc", null);
            if (!string.IsNullOrEmpty(ws0) && !string.IsNullOrEmpty(ws1)) { focusFrom = ParseUtc(ws0); focusTo = ParseUtc(ws1); }
            // Window mode returns every caller's requests, so keep it to the session itself (minute padding would pull in
            // neighbouring test runs): 30 s before, and 60 s after for requests still completing.
            if (mode == "window" && focusTo > focusFrom) { from = focusFrom.AddSeconds(-30); to = focusTo.AddSeconds(60); }
            string kql = BuildKql(mode, account, id, from, to, focusFrom, focusTo);
            return StartJob("azure-logs", async (job) =>
            {
                job.message = "Querying StorageBlobLogs";
                var body = new Dictionary<string, object>();
                body["query"] = kql;
                body["timespan"] = Clock.Iso(from.AddMinutes(-5)) + "/" + Clock.Iso(to.AddMinutes(30));
                var res = await AzureCall(HttpMethod.Post, "https://api.loganalytics.azure.com/v1/workspaces/" + ws + "/query", token, Json.Serialize(body)).ConfigureAwait(false);
                if (res.Key != 200) throw new InvalidOperationException("Log Analytics query failed (HTTP " + res.Key + "): " + (res.Value.Length > 600 ? res.Value.Substring(0, 600) : res.Value));
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azurelogs/1";
                doc["source"] = "loganalytics-rest";
                doc["workspaceId"] = ws;
                doc["mode"] = mode;
                doc["query"] = kql;
                doc["rowLimit"] = LogRowLimit;
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["response"] = new RawJson(res.Value);
                File.WriteAllText(Path.Combine(dir, "azure-logs.json"), Json.Serialize(doc), new UTF8Encoding(false));
                int rows = 0;
                var parsed = Json.Obj(Json.Parse(res.Value));
                var tables = Json.Arr(Json.Get(parsed, "tables"));
                if (tables != null && tables.Count > 0) rows = (Json.Arr(Json.Get(Json.Obj(tables[0]), "rows")) ?? new List<object>()).Count;
                return "{\"saved\":\"azure-logs.json\",\"rows\":" + rows + "}";
            });
        }

        Job InspectJob(Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Azure Resource Manager");
            string accountId = NormalizeAccountId(Json.Str(b, "resourceId", null));
            string runId = Json.Str(b, "runId", null);
            return StartJob("azure-inspect", async (job) =>
            {
                var doc = new Dictionary<string, object>();
                doc["schema"] = "blobperflab.azureresource/1";
                doc["fetchedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["resourceId"] = accountId;
                job.message = "Reading storage account properties";
                var acct = await AzureCall(HttpMethod.Get, "https://management.azure.com" + accountId + "?api-version=2023-05-01", token, null).ConfigureAwait(false);
                if (acct.Key != 200) throw new InvalidOperationException("Cannot read the storage account (HTTP " + acct.Key + "): " + (acct.Value.Length > 500 ? acct.Value.Substring(0, 500) : acct.Value));
                doc["account"] = new RawJson(acct.Value);
                job.message = "Reading blob service settings";
                var blobSvc = await AzureCall(HttpMethod.Get, "https://management.azure.com" + accountId + "/blobServices/default?api-version=2023-05-01", token, null).ConfigureAwait(false);
                doc["blobServiceStatus"] = blobSvc.Key;
                if (blobSvc.Key == 200) doc["blobService"] = new RawJson(blobSvc.Value);
                job.message = "Reading diagnostic settings";
                var diag = await AzureCall(HttpMethod.Get, "https://management.azure.com" + accountId + "/blobServices/default/providers/Microsoft.Insights/diagnosticSettings?api-version=2021-05-01-preview", token, null).ConfigureAwait(false);
                doc["diagnosticSettingsStatus"] = diag.Key;
                if (diag.Key == 200) doc["diagnosticSettings"] = new RawJson(diag.Value);
                var workspaces = new List<object>();
                if (diag.Key == 200)
                {
                    var dv = Json.Arr(Json.Get(Json.Obj(Json.Parse(diag.Value)), "value")) ?? new List<object>();
                    foreach (var s in dv)
                    {
                        string wsId = Json.Str(Json.Obj(Json.Get(Json.Obj(s), "properties")), "workspaceId", null);
                        if (string.IsNullOrEmpty(wsId)) continue;
                        var ws = await AzureCall(HttpMethod.Get, "https://management.azure.com" + wsId + "?api-version=2022-10-01", token, null).ConfigureAwait(false);
                        var w = new Dictionary<string, object>();
                        w["id"] = wsId;
                        w["status"] = ws.Key;
                        if (ws.Key == 200) w["workspace"] = new RawJson(ws.Value);
                        workspaces.Add(w);
                    }
                }
                doc["workspaces"] = workspaces;
                string json = Json.Serialize(doc);
                File.WriteAllText(Path.Combine(DataRoot, "azure-resource.json"), json, new UTF8Encoding(false));
                if (!string.IsNullOrEmpty(runId) && RunIdRx.IsMatch(runId) && Directory.Exists(Path.Combine(RunsRoot, runId)))
                    File.WriteAllText(Path.Combine(RunsRoot, runId, "azure-resource.json"), json, new UTF8Encoding(false));
                return json;
            });
        }

        Job LocateJob(Dictionary<string, object> b, string token)
        {
            RequireToken(token, "Azure Resource Manager");
            string name = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            if (!Regex.IsMatch(name, "^[a-z0-9]{3,24}$")) throw new ApiError(400, "Invalid storage account name.");
            return StartJob("azure-locate", async (job) =>
            {
                var body = new Dictionary<string, object>();
                body["query"] = "resources | where type =~ 'microsoft.storage/storageaccounts' and name =~ '" + name + "' | project id, name, location, kind, sku = tostring(sku.name), subscriptionId, resourceGroup";
                var res = await AzureCall(HttpMethod.Post, "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01", token, Json.Serialize(body)).ConfigureAwait(false);
                if (res.Key != 200) throw new InvalidOperationException("Azure Resource Graph lookup failed (HTTP " + res.Key + "): " + (res.Value.Length > 400 ? res.Value.Substring(0, 400) : res.Value));
                return res.Value;
            });
        }

        // ---------------- Azure-side evidence: readiness (read-only) ----------------
        const string DiagApi = "?api-version=2021-05-01-preview";
        const string WorkspaceApi = "?api-version=2022-10-01";

        static Dictionary<string, object> TryObj(string text)
        {
            try { return Json.Obj(Json.Parse(text)); }
            catch { return null; }
        }

        static string AzureError(KeyValuePair<int, string> r)
        {
            var e = Json.Obj(Json.Get(TryObj(r.Value), "error"));
            string msg = e != null ? (Json.Str(e, "code", "") + ": " + Json.Str(e, "message", "")).Trim(' ', ':') : ("HTTP " + r.Key + (string.IsNullOrWhiteSpace(r.Value) ? "" : ": " + r.Value.Trim()));
            // Log Analytics puts the useful detail in the innermost "innererror".
            var inner = Json.Obj(Json.Get(e, "innererror"));
            for (int i = 0; inner != null && i < 5; i++)
            {
                var next = Json.Obj(Json.Get(inner, "innererror"));
                if (next == null) { string im = Json.Str(inner, "message", null); if (!string.IsNullOrEmpty(im)) msg += " (" + im + ")"; }
                inner = next;
            }
            if (msg.Length == 0) msg = "HTTP " + r.Key;
            return msg.Length > 500 ? msg.Substring(0, 500) : msg;
        }

        static double SumMetricTotal(string json)
        {
            double sum = 0;
            foreach (var m in Json.Arr(Json.Get(TryObj(json), "value")) ?? new List<object>())
                foreach (var ts in Json.Arr(Json.Get(Json.Obj(m), "timeseries")) ?? new List<object>())
                    foreach (var p in Json.Arr(Json.Get(Json.Obj(ts), "data")) ?? new List<object>())
                        sum += Json.Num(Json.Obj(p), "total", 0);
            return sum;
        }

        static bool HasCategory(List<object> cats, string name)
        {
            return cats.Any(x => string.Equals(x as string, name, StringComparison.OrdinalIgnoreCase) || string.Equals(x as string, "allLogs", StringComparison.OrdinalIgnoreCase));
        }

        // Read-only: the account, Azure Monitor metrics access, a diagnostic setting that sends the blob logs to
        // Log Analytics, query access to that workspace and whether records arrive.
        Job ReadinessJob(Dictionary<string, object> b, string armToken, string laToken)
        {
            RequireToken(armToken, "Azure Resource Manager");
            string name = (Json.Str(b, "accountName", "") ?? "").Trim().ToLowerInvariant();
            if (!Regex.IsMatch(name, "^[a-z0-9]{3,24}$")) throw new ApiError(400, "Invalid storage account name.");
            string given = (Json.Str(b, "resourceId", "") ?? "").Trim();
            return StartJob("azure-readiness", async (job) =>
            {
                var doc = new Dictionary<string, object>();
                doc["checkedUtc"] = Clock.Iso(DateTime.UtcNow);
                doc["accountName"] = name;
                var a = new Dictionary<string, object>();
                doc["account"] = a;
                string accountId = null;
                var acct = new KeyValuePair<int, string>(0, "");
                var gm = AccountIdRx.Match(given);
                if (gm.Success && string.Equals(gm.Groups[1].Value, name, StringComparison.OrdinalIgnoreCase))
                {
                    job.message = "Reading the storage account";
                    acct = await AzureCall(HttpMethod.Get, "https://management.azure.com" + given + "?api-version=2023-05-01", armToken, null).ConfigureAwait(false);
                    if (acct.Key == 200) accountId = given;
                }
                if (accountId == null)
                {
                    job.message = "Looking the account up with Azure Resource Graph";
                    var q = new Dictionary<string, object>();
                    q["query"] = "resources | where type =~ 'microsoft.storage/storageaccounts' and name =~ '" + name + "' | project id";
                    var found = await AzureCall(HttpMethod.Post, "https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01", armToken, Json.Serialize(q)).ConfigureAwait(false);
                    var rows = found.Key == 200 ? Json.Arr(Json.Get(TryObj(found.Value), "data")) : null;
                    string id = rows != null && rows.Count == 1 ? Json.Str(Json.Obj(rows[0]), "id", null) : null;
                    if (id != null && AccountIdRx.IsMatch(id))
                    {
                        acct = await AzureCall(HttpMethod.Get, "https://management.azure.com" + id + "?api-version=2023-05-01", armToken, null).ConfigureAwait(false);
                        if (acct.Key == 200) { accountId = id; a["resolved"] = true; }
                    }
                    if (accountId == null)
                    {
                        a["ok"] = false;
                        a["status"] = acct.Key != 0 ? acct.Key : found.Key;
                        a["error"] = rows == null ? "Azure Resource Graph lookup failed: " + AzureError(found)
                            : rows.Count == 0 ? "No storage account named " + name + " is visible to this sign-in (another tenant, or no access to its subscription)."
                            : "The storage account could not be read: " + AzureError(acct);
                        return Json.Serialize(doc);
                    }
                }
                var ad = TryObj(acct.Value);
                var idm = Regex.Match(accountId, "^/subscriptions/([^/]+)/resourceGroups/([^/]+)/", RegexOptions.IgnoreCase);
                a["ok"] = true;
                a["id"] = accountId;
                a["subscriptionId"] = idm.Groups[1].Value;
                a["resourceGroup"] = idm.Groups[2].Value;
                a["kind"] = Json.Str(ad, "kind", null);
                a["sku"] = Json.Str(Json.Obj(Json.Get(ad, "sku")), "name", null);
                a["location"] = Json.Str(ad, "location", null);
                string blobId = accountId + "/blobServices/default";

                job.message = "Checking Azure Monitor metrics";
                var now = DateTime.UtcNow;
                string murl = "https://management.azure.com" + blobId + "/providers/Microsoft.Insights/metrics?api-version=2023-10-01&metricnamespace=" + Esc("Microsoft.Storage/storageAccounts/blobServices")
                    + "&timespan=" + Esc(Clock.Iso(now.AddHours(-1)) + "/" + Clock.Iso(now)) + "&interval=PT1H&metricnames=Transactions&aggregation=Total";
                var mr = await AzureCall(HttpMethod.Get, murl, armToken, null).ConfigureAwait(false);
                var md = new Dictionary<string, object>();
                md["status"] = mr.Key;
                md["ok"] = mr.Key >= 200 && mr.Key < 300;
                if (mr.Key >= 200 && mr.Key < 300) md["transactionsLastHour"] = SumMetricTotal(mr.Value);
                else md["error"] = AzureError(mr);
                doc["metrics"] = md;

                job.message = "Reading the diagnostic settings of the blob service";
                var dr = await AzureCall(HttpMethod.Get, "https://management.azure.com" + blobId + "/providers/Microsoft.Insights/diagnosticSettings" + DiagApi, armToken, null).ConfigureAwait(false);
                var dd = new Dictionary<string, object>();
                dd["status"] = dr.Key;
                var list = new List<object>();
                string goodWs = null;
                if (dr.Key == 200)
                {
                    foreach (var item in Json.Arr(Json.Get(TryObj(dr.Value), "value")) ?? new List<object>())
                    {
                        var s = Json.Obj(item);
                        var p = Json.Obj(Json.Get(s, "properties"));
                        var cats = new List<object>();
                        foreach (var l in Json.Arr(Json.Get(p, "logs")) ?? new List<object>())
                        {
                            var ld = Json.Obj(l);
                            string c = Json.Str(ld, "category", null) ?? Json.Str(ld, "categoryGroup", null);
                            if (c != null && Json.Bool(ld, "enabled", false)) cats.Add(c);
                        }
                        var e = new Dictionary<string, object>();
                        e["name"] = Json.Str(s, "name", "");
                        e["workspaceId"] = Json.Str(p, "workspaceId", null);
                        e["storageAccountId"] = Json.Str(p, "storageAccountId", null);
                        e["eventHub"] = Json.Str(p, "eventHubAuthorizationRuleId", null);
                        e["categories"] = cats;
                        var sys = Json.Obj(Json.Get(s, "systemData"));
                        if (sys != null) { e["createdBy"] = Json.Str(sys, "createdBy", null); e["createdAt"] = Json.Str(sys, "createdAt", null); }
                        bool complete = HasCategory(cats, "StorageRead") && HasCategory(cats, "StorageWrite");
                        e["complete"] = complete;
                        string wid = e["workspaceId"] as string;
                        if (goodWs == null && complete && !string.IsNullOrEmpty(wid)) { goodWs = wid; dd["good"] = e["name"]; }
                        list.Add(e);
                    }
                }
                else dd["error"] = AzureError(dr);
                dd["settings"] = list;
                doc["diagnostics"] = dd;

                string wsArm = goodWs;
                if (wsArm != null)
                {
                    job.message = "Reading the Log Analytics workspace";
                    var wr = await AzureCall(HttpMethod.Get, "https://management.azure.com" + wsArm + WorkspaceApi, armToken, null).ConfigureAwait(false);
                    var w = new Dictionary<string, object>();
                    w["id"] = wsArm;
                    w["status"] = wr.Key;
                    w["receivesLogs"] = goodWs != null;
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
                    }
                    else w["error"] = AzureError(wr);
                    doc["workspace"] = w;
                    if (goodWs != null && cid != null && GuidRx.IsMatch(cid))
                    {
                        var l = new Dictionary<string, object>();
                        if (string.IsNullOrEmpty(laToken)) { l["ok"] = false; l["error"] = "No Log Analytics token for this sign-in."; }
                        else
                        {
                            job.message = "Querying StorageBlobLogs";
                            var qb = new Dictionary<string, object>();
                            qb["query"] = "StorageBlobLogs | where TimeGenerated > ago(1d) | where AccountName =~ \"" + name + "\" | summarize Records = count(), Latest = max(TimeGenerated)";
                            qb["timespan"] = "P1D";
                            var lr = await AzureCall(HttpMethod.Post, "https://api.loganalytics.azure.com/v1/workspaces/" + cid + "/query", laToken, Json.Serialize(qb)).ConfigureAwait(false);
                            l["status"] = lr.Key;
                            if (lr.Key == 200)
                            {
                                var tables = Json.Arr(Json.Get(TryObj(lr.Value), "tables"));
                                var rows = tables != null && tables.Count > 0 ? Json.Arr(Json.Get(Json.Obj(tables[0]), "rows")) : null;
                                var row = rows != null && rows.Count > 0 ? Json.Arr(rows[0]) : null;
                                l["ok"] = true;
                                l["records24h"] = row != null && row.Count > 0 && row[0] is double ? (double)row[0] : 0;
                                l["lastRecordUtc"] = row != null && row.Count > 1 ? row[1] as string : null;
                            }
                            // The table only exists after the first record arrived.
                            else if ((lr.Value ?? "").IndexOf("Failed to resolve table", StringComparison.OrdinalIgnoreCase) >= 0) { l["ok"] = true; l["records24h"] = 0; l["tableMissing"] = true; }
                            else { l["ok"] = false; l["error"] = AzureError(lr); }
                        }
                        doc["logs"] = l;
                    }
                }
                return Json.Serialize(doc);
            });
        }

        // ---------------- Application recorder ----------------
        string StartRecorder(Dictionary<string, object> b, string envJson)
        {
            BlobRest client;
            TargetInfo t;
            lock (gate)
            {
                if (active != null && !active.finished) throw new ApiError(409, "A synthetic test is running.");
                if (recorder != null && recorder.status == "recording") throw new ApiError(409, "A recorder session is already active.");
                client = azureClient;
                t = azure;
            }
            var r = new Recorder();
            r.clock = new RunClock();
            r.startUtc = r.clock.IsoAt(0);
            string tc = Regex.Replace((Json.Str(b, "testCase", "app") ?? "app").ToLowerInvariant(), "[^a-z0-9]", "");
            if (tc.Length == 0) tc = "app";
            r.runId = DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + "-rec" + (tc.Length > 8 ? tc.Substring(0, 8) : tc) + "-" + Guid.NewGuid().ToString("N").Substring(0, 4);
            r.name = Json.Str(b, "name", "Application test");
            r.testCase = Json.Str(b, "testCase", "OTHER");
            r.operatorName = Json.Str(b, "operator", "");
            r.clientLocation = Json.Str(b, "clientLocation", "");
            r.customer = Json.Str(b, "customer", "");
            r.application = Json.Str(b, "application", "");
            r.notes = Json.Str(b, "notes", "");
            r.users = Math.Max(1, Json.Int(b, "users", 1));
            r.envJson = envJson;
            r.target = t;
            r.azure = AzureRefFrom(b, t);
            bool watch = Json.Bool(b, "watch", true) && client != null;
            if (watch)
            {
                r.probe = Probe.RunAsync(t, client, r.clock, false, null, CancellationToken.None).GetAwaiter().GetResult();
                r.StartWatch(client, Json.Str(b, "prefix", ""), (int)(Json.Num(b, "intervalSec", 2) * 1000));
            }
            lock (gate) recorder = r;
            return r.Snapshot(0, 0);
        }

        string RecorderEvent(Dictionary<string, object> b)
        {
            Recorder r;
            lock (gate) r = recorder;
            if (r == null || r.status != "recording") throw new ApiError(409, "No active recorder session.");
            if (Json.Str(b, "type", "") == "remove")
            {
                r.RemoveEvent(Json.Int(b, "seq", -1));
                return r.Snapshot(0, 0);
            }
            return Json.Serialize(r.AddEvent(b));
        }

        string RecorderStatus(int sinceBlobs)
        {
            Recorder r;
            lock (gate) r = recorder;
            if (r == null) return "{\"active\":false}";
            return r.Snapshot(0, sinceBlobs);
        }

        string StopRecorder(bool save)
        {
            Recorder r;
            lock (gate) r = recorder;
            if (r == null || r.status != "recording") throw new ApiError(409, "No active recorder session.");
            r.StopAsync().GetAwaiter().GetResult();
            lock (gate) recorder = null;
            if (!save) return "{\"discarded\":true}";
            string dir = Path.Combine(RunsRoot, r.runId);
            ReadOnly.LocalWrite(dir);
            Directory.CreateDirectory(dir);
            var doc = r.Document();
            string json = Json.Serialize(doc);
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            File.WriteAllBytes(Path.Combine(dir, "run.json"), bytes);
            string sha = Hashing.Sha256Hex(bytes);
            var s = new Dictionary<string, object>();
            foreach (var k in new[] { "runId", "kind", "name", "testCase", "mode", "status", "startUtc", "endUtc", "customer", "application", "operator", "clientLocation" }) s[k] = doc[k];
            s["windowStartUtc"] = doc["startUtc"];
            s["windowEndUtc"] = doc["endUtc"];
            s["events"] = r.events.Count;
            s["blobEvents"] = r.blobEvents.Count;
            s["users"] = r.users;
            s["azure"] = r.azure;
            if (r.target != null)
            {
                var td = new Dictionary<string, object>();
                td["kind"] = r.target.kind;
                td["label"] = r.target.label;
                td["accountName"] = r.target.accountName;
                td["container"] = r.target.container;
                s["target"] = td;
            }
            s["runJsonSha256"] = sha;
            File.WriteAllText(Path.Combine(dir, "summary.json"), Json.Serialize(s), new UTF8Encoding(false));
            return "{\"runId\":" + Json.Quote(r.runId) + "}";
        }

        // ---------------- AI analysis pack ----------------
        // The app sends the text files it built from the run (prompt, analysis context, README, CSV tables); the engine adds
        // the report (HTML and PDF), the run's original files and manifest.json, and keeps the zip in the run folder.
        Job AiPackJob(string id, string dir, Dictionary<string, object> b)
        {
            if (IsBusy()) throw new ApiError(409, "A test or recording is in progress. Create the pack when it has finished, so that printing the PDF does not disturb the measurement.");
            if (!File.Exists(Path.Combine(dir, "run.json"))) throw new ApiError(404, "run.json missing for " + id);
            var client = AiPack.FromClient(b);
            bool wantPdf = Json.Bool(b, "pdf", true);
            return StartJob("ai-pack", job => Task.FromResult(AiPackBuild(job, id, dir, client, wantPdf)));
        }

        string AiPackBuild(Job job, string id, string dir, List<AiPack.Entry> client, bool wantPdf)
        {
            lock (AiPack.Gate)
            {
                string tmpRoot = Path.Combine(DataRoot, "tmp");
                AiPack.CleanStale(tmpRoot);
                job.message = "Building the report";
                job.progress = 0.1;
                string html = BuildReport(new List<string> { id }, "run");
                var entries = new List<AiPack.Entry>(client);
                entries.Add(new AiPack.Entry("report/report.html", new UTF8Encoding(false).GetBytes(html), "The report the tool produced, with its charts. Open it in Microsoft Edge or Google Chrome."));
                string pdfNote = null;
                bool pdfIncluded = false;
                if (wantPdf)
                {
                    job.message = "Printing the report to PDF";
                    job.progress = 0.3;
                    byte[] pdf = AiPack.RenderPdf(html, Path.Combine(tmpRoot, "ai-pack-" + job.id), out pdfNote);
                    if (pdf != null) { entries.Add(new AiPack.Entry("report/report.pdf", pdf, "The same report as a PDF.")); pdfIncluded = true; }
                }
                else pdfNote = "The PDF was left out when the pack was created. Open report/report.html in a browser and print it to PDF if you need one.";
                job.message = "Adding the run files";
                job.progress = 0.75;
                entries.AddRange(AiPack.RunEntries(dir));
                byte[] runBytes = entries.First(e => e.Name == "data/run.json").Bytes;
                job.message = "Compressing the pack";
                job.progress = 0.85;
                byte[] zip = AiPack.Build(entries, id, Hashing.Sha256Hex(runBytes), pdfIncluded, pdfNote, Version);
                string path = Path.Combine(dir, AiPack.ZipName), tmp = path + ".tmp";
                ReadOnly.LocalWrite(path);
                File.WriteAllBytes(tmp, zip);
                if (File.Exists(path)) File.Delete(path);
                File.Move(tmp, path);
                var r = new StringBuilder();
                r.Append("{\"file\":").Append(Json.Quote(AiPack.DownloadName(id)));
                r.Append(",\"bytes\":").Append(zip.LongLength.ToString(CultureInfo.InvariantCulture));
                r.Append(",\"entries\":").Append((entries.Count + 1).ToString(CultureInfo.InvariantCulture));
                r.Append(",\"pdf\":").Append(pdfIncluded ? "true" : "false");
                r.Append(",\"pdfNote\":").Append(pdfNote == null ? "null" : Json.Quote(pdfNote));
                r.Append(",\"path\":").Append(Json.Quote(path)).Append('}');
                return r.ToString();
            }
        }

        ApiResponse AiPackFile(string id, string dir)
        {
            string path = Path.Combine(dir, AiPack.ZipName);
            if (!File.Exists(path)) throw new ApiError(404, "No AI analysis pack has been made for this run yet.");
            var r = new ApiResponse();
            r.ContentType = "application/zip";
            r.Bytes = File.ReadAllBytes(path);
            r.Body = null;
            r.FileName = AiPack.DownloadName(id);
            return r;
        }

        // ---------------- Reports ----------------
        static string ScriptSafeJson(string json)
        {
            return string.IsNullOrWhiteSpace(json) ? "null" : json.Replace("<", "\\u003c").Replace(">", "\\u003e").Replace("&", "\\u0026");
        }

        static byte[] Gzip(byte[] data)
        {
            using (var ms = new MemoryStream())
            {
                using (var gz = new System.IO.Compression.GZipStream(ms, System.IO.Compression.CompressionLevel.Optimal, true)) gz.Write(data, 0, data.Length);
                return ms.ToArray();
            }
        }

        // kind: run, compare or scorecard (pocJson = the saved PoC plan, missing = its linked runs that no longer exist).
        public string BuildReport(List<string> ids, string kind, string pocJson = null, List<string> missing = null)
        {
            var runs = new StringBuilder();
            var titles = new List<string>();
            foreach (var id in ids)
            {
                string dir = RunDir(id);
                byte[] bytes = File.ReadAllBytes(Path.Combine(dir, "run.json"));
                if (runs.Length > 0) runs.Append(',');
                runs.Append("{\"runId\":").Append(Json.Quote(id));
                runs.Append(",\"runSha256\":").Append(Json.Quote(Hashing.Sha256Hex(bytes)));
                // Base64 of gzip keeps large ledgers (IOPS runs) small enough to e-mail; the report un-gzips and re-checks the SHA-256 of the original bytes.
                runs.Append(",\"runGzB64\":\"").Append(Convert.ToBase64String(Gzip(bytes))).Append('"');
                foreach (var part in new[] { "azureMetrics:azure-metrics.json", "azureLogs:azure-logs.json", "classicLogs:azure-classic-logs.json", "notes:notes.json", "azureResource:azure-resource.json", "azureActivity:azure-activity.json", "onprem:onprem.json" })
                {
                    var kv = part.Split(':');
                    string text = ReadText(Path.Combine(dir, kv[1]));
                    if ((kv[0] == "azureLogs" || kv[0] == "classicLogs" || kv[0] == "azureActivity" || kv[0] == "onprem") && !string.IsNullOrWhiteSpace(text))
                        runs.Append(",\"").Append(kv[0]).Append("GzB64\":\"").Append(Convert.ToBase64String(Gzip(new UTF8Encoding(false).GetBytes(text)))).Append('"');
                    else
                        runs.Append(",\"").Append(kv[0]).Append("\":").Append(ScriptSafeJson(text));
                }
                runs.Append('}');
                titles.Add(id);
            }
            var data = new StringBuilder();
            data.Append("{\"kind\":").Append(Json.Quote(kind));
            data.Append(",\"generatedUtc\":").Append(Json.Quote(Clock.Iso(DateTime.UtcNow)));
            data.Append(",\"tool\":").Append(Json.Quote(ToolName));
            data.Append(",\"toolVersion\":").Append(Json.Quote(Version));
            data.Append(",\"generatedOn\":").Append(Json.Quote(Environment.MachineName));
            if (kind == "scorecard")
            {
                data.Append(",\"poc\":").Append(ScriptSafeJson(pocJson));
                data.Append(",\"missing\":").Append(ScriptSafeJson(Json.Serialize(missing ?? new List<string>())));
                data.Append(",\"audit\":").Append(ScriptSafeJson(AuditForRuns(ids)));
            }
            data.Append(",\"runs\":[").Append(runs).Append("]}");

            string template = File.ReadAllText(Path.Combine(WebRoot, "report-template.html"), Encoding.UTF8);
            var css = new StringBuilder();
            foreach (var f in new[] { "css/report.css" }) css.Append(File.ReadAllText(Path.Combine(WebRoot, f), Encoding.UTF8)).Append('\n');
            var js = new StringBuilder();
            var jsFiles = new List<string> { "js/util.js", "js/icons.js", "js/charts.js", "js/commands.js", "js/report.js", "js/capture.js", "js/onprem.js", "js/readiness.js" };
            if (kind == "scorecard") jsFiles.Add("js/poc.js");
            foreach (var f in jsFiles) js.Append(File.ReadAllText(Path.Combine(WebRoot, f), Encoding.UTF8)).Append('\n');
            js.Append(EmbeddedIcons());
            string title = kind == "scorecard" ? "PoC scorecard - " + (Json.Str(Json.Obj(TryParse(pocJson ?? "")), "name", "") ?? "")
                : (kind == "compare" ? "Comparison report - " : "Performance report - ") + string.Join(", ", titles.ToArray());
            string html = template
                .Replace("@@TITLE@@", System.Net.WebUtility.HtmlEncode(title))
                .Replace("/*@@CSS@@*/", css.ToString().Replace("</style", "<\\/style"))
                .Replace("/*@@JS@@*/", js.ToString().Replace("</script", "<\\/script"))
                .Replace("@@DATA@@", data.ToString());
            if (kind == "run")
                File.WriteAllText(Path.Combine(RunDir(ids[0]), "report.html"), html, new UTF8Encoding(false));
            return html;
        }

        // The report's Content-Security-Policy allows data: images only, so the icons travel inside the file.
        string EmbeddedIcons()
        {
            var sb = new StringBuilder("PLI.embed({");
            bool first = true;
            foreach (var sub in new[] { "azure", "icons" })
            {
                string dir = Path.Combine(WebRoot, "img", sub);
                if (!Directory.Exists(dir)) continue;
                foreach (var file in Directory.GetFiles(dir, "*.svg").OrderBy(x => x, StringComparer.Ordinal))
                {
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append(Json.Quote(Path.GetFileNameWithoutExtension(file))).Append(':')
                      .Append(Json.Quote("data:image/svg+xml;base64," + Convert.ToBase64String(File.ReadAllBytes(file))));
                }
            }
            return sb.Append("});\n").ToString();
        }
    }
}
