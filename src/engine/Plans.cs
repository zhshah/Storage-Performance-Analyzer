// Azure Storage Performance Analyzer - saved test plans and the pass/fail verdict of a run.
// A saved plan is the exact plan the Run page submits (test type, parameters and the blobs or files to read), kept in
// data/plans/<slug>.json so the same test can be repeated from the page or unattended (Start-StoragePerformanceAnalyzer.ps1
// -RunPlan). Every plan is checked like a test start: read-only, with something to read.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace BlobPerfLab
{
    public sealed partial class Engine
    {
        static readonly Regex PlanSlugRx = new Regex("^[a-z0-9][a-z0-9-]{0,47}$", RegexOptions.CultureInvariant);
        const int PlanMaxChars = 4 * 1024 * 1024;
        const int PlanMaxCount = 200;

        string PlansRoot { get { return Path.Combine(DataRoot, "plans"); } }

        ApiResponse RoutePlans(string m, string path, string body)
        {
            if (m == "GET" && path == "/api/plans") return Ok(ListPlans());
            if (m == "POST" && path == "/api/plans/save") return Ok(SavePlan(body));
            if (m == "POST" && path == "/api/plans/delete") return Ok(DeletePlan(Json.Str(Body(body), "slug", "")));
            if (m == "GET" && path.StartsWith("/api/plans/", StringComparison.Ordinal)) return Ok(ReadPlan(path.Substring(11)));
            return null;
        }

        // "Nightly throughput - Doha" -> "nightly-throughput-doha"
        public static string PlanSlug(string name)
        {
            string s = Regex.Replace((name ?? "").ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
            if (s.Length > 48) s = s.Substring(0, 48).TrimEnd('-');
            return s.Length == 0 ? "plan" : s;
        }

        string PlanFile(string slug)
        {
            if (!PlanSlugRx.IsMatch(slug ?? "")) throw new ApiError(400, "Invalid plan name.");
            return Path.Combine(PlansRoot, slug + ".json");
        }

        // The saved plan with this slug (its file as saved).
        public string ReadPlan(string slug)
        {
            string f = PlanFile(slug);
            if (!File.Exists(f)) throw new ApiError(404, "No saved plan named " + slug + ".");
            return File.ReadAllText(f, Encoding.UTF8);
        }

        string ListPlans()
        {
            var list = new List<Dictionary<string, object>>();
            if (Directory.Exists(PlansRoot))
            {
                foreach (var f in Directory.GetFiles(PlansRoot, "*.json"))
                {
                    var doc = Json.Obj(TryParse(ReadText(f) ?? ""));
                    var plan = Json.Obj(Json.Get(doc, "plan"));
                    if (doc == null || plan == null) continue;
                    var s = new Dictionary<string, object>();
                    s["slug"] = Path.GetFileNameWithoutExtension(f);
                    s["name"] = Json.Str(doc, "name", s["slug"].ToString());
                    s["savedUtc"] = Json.Str(doc, "savedUtc", "");
                    s["testCase"] = Json.Str(plan, "testCase", "");
                    s["target"] = Json.Str(plan, "target", "azure");
                    s["mode"] = Json.Str(plan, "mode", "files");
                    int items = 0;
                    double bytes = 0;
                    foreach (var v in Json.Arr(Json.Get(plan, "vus")) ?? new List<object>())
                        foreach (var it in Json.Arr(Json.Get(Json.Obj(v), "items")) ?? new List<object>())
                        {
                            items++;
                            bytes += Math.Max(0, Json.Num(Json.Obj(it), "size", 0));
                        }
                    s["items"] = items;
                    s["bytes"] = bytes;
                    s["source"] = Json.Get(doc, "source");
                    list.Add(s);
                }
            }
            return Json.Serialize(list.OrderBy(x => (string)x["name"], StringComparer.OrdinalIgnoreCase).ToList());
        }

        string SavePlan(string body)
        {
            if (body != null && body.Length > PlanMaxChars) throw new ApiError(400, "The plan is larger than 4 MB: select fewer files.");
            var b = Body(body);
            string name = (Json.Str(b, "name", "") ?? "").Trim();
            if (name.Length == 0 || name.Length > 80) throw new ApiError(400, "Give the plan a name of 1 to 80 characters.");
            var plan = Json.Obj(Json.Get(b, "plan"));
            if (plan == null) throw new ApiError(400, "The plan is missing.");
            foreach (var k in plan.Keys.ToList())
                if (Regex.IsMatch(k, "(key|sas|token|secret|password)", RegexOptions.IgnoreCase)) plan.Remove(k);
            string target = Json.Str(plan, "target", "azure");
            if (target != "azure" && target != "fs") throw new ApiError(400, "The plan's target must be azure or fs.");
            Plan p;
            try { p = Plan.FromJson(plan); p.EnsureReadOnly(); }
            catch (ArgumentException ex) { throw new ApiError(400, ex.Message); }
            int count = p.vus.Sum(v => v.items.Count);
            if (count == 0) throw new ApiError(400, "The plan has no blobs or files to read.");
            if (p.vus.Any(v => v.items.Any(x => target == "azure" ? string.IsNullOrEmpty(x.blob) : string.IsNullOrEmpty(x.path))))
                throw new ApiError(400, "Every item of the plan needs a " + (target == "azure" ? "blob name." : "file path."));
            string slug = PlanSlug(name);
            string file = PlanFile(slug);
            ReadOnly.LocalWrite(file);
            Directory.CreateDirectory(PlansRoot);
            if (!File.Exists(file) && Directory.GetFiles(PlansRoot, "*.json").Length >= PlanMaxCount) throw new ApiError(400, "At most " + PlanMaxCount + " saved plans: delete some first.");
            var doc = new Dictionary<string, object>();
            doc["schema"] = "blobperflab.plan/1";
            doc["name"] = name;
            doc["slug"] = slug;
            doc["savedUtc"] = Clock.Iso(DateTime.UtcNow);
            doc["toolVersion"] = Version;
            // The target the plan's blobs or files belong to (no credentials).
            var src = new Dictionary<string, object>();
            lock (gate)
            {
                var t = target == "fs" ? fs : azure;
                if (t != null)
                {
                    src["kind"] = t.kind;
                    if (t.kind == "fs") src["fsPath"] = t.fsPath;
                    else { src["accountName"] = t.accountName; src["container"] = t.container; src["authMode"] = t.authMode; }
                }
            }
            doc["source"] = src.Count > 0 ? src : null;
            doc["plan"] = plan;
            File.WriteAllText(file, Json.Serialize(doc), new UTF8Encoding(false));
            var r = new Dictionary<string, object>();
            r["slug"] = slug;
            r["name"] = name;
            r["items"] = count;
            r["savedUtc"] = doc["savedUtc"];
            return Json.Serialize(r);
        }

        string DeletePlan(string slug)
        {
            string file = PlanFile(slug);
            ReadOnly.LocalWrite(file);
            bool had = File.Exists(file);
            if (had) File.Delete(file);
            return "{\"deleted\":" + (had ? "true" : "false") + "}";
        }

        // ---------------- verdict ----------------
        // Pass or fail against the acceptance targets the run carried from Settings, as the report rates them: throughput per
        // direction (the best setting of a sweep), operations per second, and the p95 time of the main read and write requests
        // of latency and IOPS tests (of the recommended setting of an IOPS sweep). exitCode: 0 = completed and every target
        // met (or none set), 1 = a target missed or a transfer failed, 2 = the run did not complete.
        static Dictionary<string, object> RunVerdict(Dictionary<string, object> plan, Stats st, string status)
        {
            var checks = new List<object>();
            Action<string, double, double, bool> add = (name, target, actual, atLeast) =>
            {
                var c = new Dictionary<string, object>();
                c["name"] = name;
                c["target"] = target;
                c["actual"] = actual;
                c["atLeast"] = atLeast;
                c["met"] = !double.IsNaN(actual) && (atLeast ? actual >= target : actual <= target);
                checks.Add(c);
            };
            var tg = Json.Obj(Json.Get(plan, "targets"));
            string mode = Json.Str(plan, "mode", "files");
            if (tg != null && st != null)
            {
                double down = Json.Num(tg, "downloadMiBps", 0), up = Json.Num(tg, "uploadMiBps", 0), iops = Json.Num(tg, "iopsMin", 0), p95 = Json.Num(tg, "latencyP95Ms", 0);
                Func<string, double> dirTarget = dir => dir == "upload" || dir == "write" ? up : down;
                Func<string, string> dirName = dir => dir.Length == 0 ? dir : char.ToUpperInvariant(dir[0]) + dir.Substring(1);
                var its = st.iterations.Where(x => !double.IsNaN(x.sweepValue)).OrderBy(x => x.sweepValue).ToList();
                if (!string.IsNullOrEmpty(Json.Str(plan, "sweep", "")) && its.Count >= 2)
                {
                    bool isIops = mode == "iops";
                    Func<IterStats, double> metric = x => isIops ? x.opsPerSec : x.mibps;
                    var best = its[0];
                    foreach (var x in its) if (metric(x) > metric(best)) best = x;
                    double max = metric(best);
                    if (isIops)
                    {
                        if (iops > 0) add("Operations per second", iops, max, true);
                        var first = its[0]; var last = its[its.Count - 1]; var prev = its[its.Count - 2];
                        bool flat = metric(first) >= 0.8 * max;
                        bool rising = !flat && last == best && metric(prev) > 0 && metric(last) >= 1.15 * metric(prev);
                        var knee = rising ? best : (its.FirstOrDefault(x => metric(x) >= 0.9 * max) ?? best);
                        if (p95 > 0 && knee.opMs != null) add("Request latency p95 with " + knee.sweepValue.ToString("0", CultureInfo.InvariantCulture) + " parallel workers", p95, knee.opMs.p95, false);
                    }
                    else
                    {
                        var main = st.directions.FirstOrDefault(x => x.direction == "upload" || x.direction == "write") ?? st.directions.FirstOrDefault();
                        string dir = main != null ? main.direction : "upload";
                        if (dirTarget(dir) > 0) add(dirName(dir) + " throughput (best setting)", dirTarget(dir), max, true);
                    }
                }
                else if (mode == "files")
                {
                    foreach (var d in st.directions) if (dirTarget(d.direction) > 0) add(dirName(d.direction) + " throughput", dirTarget(d.direction), d.mibps, true);
                }
                else
                {
                    if (mode == "iops" && iops > 0) add("Operations per second", iops, st.opsPerSec, true);
                    if (p95 > 0)
                        foreach (var o in st.operations)
                            if (o.ms != null && (o.op == "PutBlob" || o.op == "GetBlob" || o.op == "FsWrite" || o.op == "FsRead")) add(o.op + " p95 latency", p95, o.ms.p95, false);
                }
            }
            int failed = st != null ? st.filesFailed : 0;
            // Latency and IOPS tests have no files: a read that failed for good is an attempt that was not retried
            // (every retry follows a failed attempt), so failed - retried per operation, as the report counts it.
            long opsFailed = st != null && mode != "files" ? st.operations.Sum(o => (long)Math.Max(0, o.failed - o.retried)) : 0;
            int mismatch = st != null ? st.integrityMismatch : 0;
            bool met = checks.All(x => (bool)((Dictionary<string, object>)x)["met"]);
            bool done = status == "completed";
            var v = new Dictionary<string, object>();
            v["status"] = status;
            v["checks"] = checks;
            v["targetsMet"] = met;
            v["filesFailed"] = failed;
            v["requestsFailed"] = opsFailed;
            v["integrityMismatch"] = mismatch;
            v["result"] = !done ? "incomplete" : mismatch > 0 ? "integrity" : failed > 0 || opsFailed > 0 ? "failures" : !met ? "below-target" : checks.Count > 0 ? "targets-met" : "completed";
            v["exitCode"] = !done ? 2 : (mismatch > 0 || failed > 0 || opsFailed > 0 || !met) ? 1 : 0;
            return v;
        }
    }
}
