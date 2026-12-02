// Azure Storage Performance Analyzer - activity log: what this copy of the tool did, when and as whom. One JSON line per
// action in data/audit.log, moved to audit.1.log at 5 MB (one older file kept). Entries are built from known fields
// (names, IDs, counts, setting names), never copied from request bodies, and every entry is scrubbed for token, key and
// SAS signature patterns before it is written. Writing an entry never fails the action it records.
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
        const long AuditMaxBytes = 5L * 1024 * 1024;
        static readonly object AuditGate = new object();
        // JWTs (Microsoft Entra ID tokens), SAS signatures, connection-string keys and bare 88-character account keys.
        static readonly Regex AuditSecretRx = new Regex(@"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]*)?|\bsig=[^&\s""']+|AccountKey=[^;\s""']+|\b[A-Za-z0-9+/]{86}==", RegexOptions.CultureInvariant);
        static readonly Regex AuditRunRx = new Regex("^/api/runs/([A-Za-z0-9_-]{6,80})/([a-z-]+)$", RegexOptions.CultureInvariant);

        string AuditFile { get { return Path.Combine(DataRoot, "audit.log"); } }

        public static string AuditScrub(string s) { return AuditSecretRx.Replace(s ?? "", "[removed]"); }

        // Records one action. Never throws.
        public void Audit(string action, string runId, string detail)
        {
            try
            {
                var d = new Dictionary<string, object>();
                d["utc"] = Clock.Iso(DateTime.UtcNow);
                d["action"] = Clip(action ?? "", 40);
                d["runId"] = string.IsNullOrEmpty(runId) ? null : Clip(runId, 80);
                d["detail"] = Clip(AuditScrub(detail), 400);
                d["user"] = Environment.UserDomainName + "\\" + Environment.UserName;
                d["machine"] = Environment.MachineName;
                d["version"] = Version;
                string line = Json.Serialize(d) + "\n";
                lock (AuditGate)
                {
                    string f = AuditFile;
                    ReadOnly.LocalWrite(f);
                    var fi = new FileInfo(f);
                    if (fi.Exists && fi.Length + line.Length > AuditMaxBytes)
                    {
                        string old = Path.Combine(DataRoot, "audit.1.log");
                        ReadOnly.LocalWrite(old);
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(f, old);
                    }
                    File.AppendAllText(f, line, new UTF8Encoding(false));
                }
            }
            catch (Exception) { }
        }

        // The newest entries first, from audit.log and then audit.1.log.
        string ReadAudit(int limit)
        {
            limit = Math.Max(1, Math.Min(5000, limit));
            var lines = new List<string>();
            long size = 0;
            bool rotated = false;
            int total = 0;
            lock (AuditGate)
            {
                foreach (var name in new[] { "audit.log", "audit.1.log" })
                {
                    string f = Path.Combine(DataRoot, name);
                    if (!File.Exists(f)) continue;
                    if (name == "audit.1.log") rotated = true;
                    else size = new FileInfo(f).Length;
                    var all = File.ReadAllLines(f, Encoding.UTF8).Where(l => l.Trim().Length > 0).ToArray();
                    total += all.Length;
                    for (int i = all.Length - 1; i >= 0 && lines.Count < limit; i--) lines.Add(all[i]);
                }
            }
            var entries = new List<object>();
            foreach (var l in lines) { var o = Json.Obj(TryParse(l)); if (o != null) entries.Add(o); }
            var r = new Dictionary<string, object>();
            r["entries"] = entries;
            r["total"] = total;
            r["file"] = AuditFile;
            r["sizeBytes"] = size;
            r["rotated"] = rotated;
            return Json.Serialize(r);
        }

        // The activity entries of these runs, oldest first (at most the last 1,000), for the scorecard's record of its evidence.
        string AuditForRuns(IList<string> ids)
        {
            var want = new HashSet<string>(ids ?? new List<string>(), StringComparer.Ordinal);
            var list = new List<object>();
            lock (AuditGate)
            {
                foreach (var name in new[] { "audit.1.log", "audit.log" })
                {
                    string f = Path.Combine(DataRoot, name);
                    if (!File.Exists(f)) continue;
                    foreach (var l in File.ReadAllLines(f, Encoding.UTF8))
                    {
                        if (l.IndexOf("\"runId\":\"", StringComparison.Ordinal) < 0) continue;
                        var o = Json.Obj(TryParse(l));
                        string id = o != null ? Json.Str(o, "runId", null) : null;
                        if (id != null && want.Contains(id)) list.Add(o);
                    }
                }
            }
            if (list.Count > 1000) list = list.Skip(list.Count - 1000).ToList();
            return Json.Serialize(list);
        }

        // What an action needs from before it runs: the settings it replaces, or the session it ends.
        string AuditBefore(string m, string path)
        {
            if (m != "POST") return null;
            if (path == "/api/settings") return ReadText(Path.Combine(DataRoot, "settings.json")) ?? "{}";
            if (path == "/api/capture/discard") { lock (gate) return capture != null ? capture.runId : null; }
            if (path == "/api/recorder/discard") { lock (gate) return recorder != null ? recorder.runId : null; }
            if (path == "/api/run/cancel") { lock (gate) return active != null ? active.runId : null; }
            return null;
        }

        void AuditAfter(string m, string path, string body, ApiResponse r, string before)
        {
            try
            {
                if (m == "GET")
                {
                    var g = AuditRunRx.Match(path);
                    if (g.Success && g.Groups[2].Value == "report") Audit("report.build", g.Groups[1].Value, "Run report built (opened or downloaded)");
                    else if (g.Success && g.Groups[2].Value == "ai-pack") Audit("aipack.download", g.Groups[1].Value, "AI analysis pack downloaded");
                    return;
                }
                if (m != "POST") return;
                var res = Json.Obj(TryParse(r.Body ?? ""));
                string rid = res != null ? Json.Str(res, "runId", null) : null;
                Func<Dictionary<string, object>> b = () => Json.Obj(TryParse(body ?? "")) ?? new Dictionary<string, object>();
                switch (path)
                {
                    case "/api/targets/azure":
                        { var x = b(); Audit("target.connect", null, "Azure Blob " + Json.Str(x, "accountName", "") + "/" + Json.Str(x, "container", "") + " (" + Json.Str(x, "authMode", "sharedkey") + ")"); return; }
                    case "/api/targets/fs":
                        Audit("target.connect", null, "On-premises " + Json.Str(b(), "fsPath", "")); return;
                    case "/api/targets/clear":
                        Audit("target.clear", null, Json.Str(b(), "kind", "") == "fs" ? "On-premises target cleared" : "Azure target cleared"); return;
                    case "/api/run/start":
                        { var x = b(); Audit("run.start", rid, Json.Str(x, "testCase", "") + " - " + Json.Str(x, "name", "") + " (" + Json.Str(x, "target", "azure") + ", " + (Json.Arr(Json.Get(x, "vus")) ?? new List<object>()).Sum(v => (Json.Arr(Json.Get(Json.Obj(v), "items")) ?? new List<object>()).Count) + " item(s))"); return; }
                    case "/api/run/cancel":
                        if (res != null && Json.Bool(res, "cancelled", false)) Audit("run.cancel", before, "Run cancelled by the user");
                        return;
                    case "/api/capture/start":
                        Audit("capture.start", rid, "Live capture started on " + (res != null ? Json.Str(res, "accountName", "") : "")); return;
                    case "/api/capture/stop":
                        Audit("capture.stop", rid, "Live capture stopped and saved"); return;
                    case "/api/capture/discard":
                        Audit("capture.discard", before, "Live capture discarded"); return;
                    case "/api/capture/create":
                        { var x = b(); Audit("capture.create", rid, "Window " + Json.Str(x, "fromUtc", "") + " to " + Json.Str(x, "toUtc", "") + " on " + Json.Str(x, "accountName", "")); return; }
                    case "/api/recorder/start":
                        Audit("recorder.start", rid, "Application recorder started"); return;
                    case "/api/recorder/stop":
                        Audit("recorder.stop", rid, "Application recorder stopped and saved"); return;
                    case "/api/recorder/discard":
                        Audit("recorder.discard", before, "Application recorder discarded"); return;
                    case "/api/tags":
                        {
                            var x = b();
                            var ids = Json.Arr(Json.Get(x, "ids")) ?? new List<object>();
                            string add = string.Join(", ", CleanTags(Json.Get(x, "add"), false)), rem = string.Join(", ", CleanTags(Json.Get(x, "remove"), false));
                            Audit("tags.bulk", ids.Count == 1 ? Convert.ToString(ids[0], CultureInfo.InvariantCulture) : null, ids.Count + " run(s)" + (add.Length > 0 ? "; added " + add : "") + (rem.Length > 0 ? "; removed " + rem : ""));
                            return;
                        }
                    case "/api/compare/report":
                        { var ids = Json.Arr(Json.Get(b(), "ids")) ?? new List<object>(); Audit("report.compare", null, "Comparison report of " + ids.Count + " run(s): " + string.Join(", ", ids.Take(12).Select(x => Convert.ToString(x, CultureInfo.InvariantCulture)))); return; }
                    case "/api/poc":
                        { var x = b(); Audit("poc.save", null, "PoC plan \"" + Json.Str(x, "name", "") + "\" saved: " + (Json.Arr(Json.Get(x, "cases")) ?? new List<object>()).Count + " test case(s)"); return; }
                    case "/api/poc/delete":
                        Audit("poc.delete", null, "PoC plan deleted"); return;
                    case "/api/poc/report":
                        Audit("report.scorecard", null, "PoC scorecard built"); return;
                    case "/api/plans/save":
                        Audit("plan.save", null, "Saved plan \"" + (res != null ? Json.Str(res, "name", "") : "") + "\" (" + (res != null ? Json.Str(res, "slug", "") : "") + ", " + (res != null ? Json.Int(res, "items", 0) : 0) + " item(s))"); return;
                    case "/api/plans/delete":
                        if (res != null && Json.Bool(res, "deleted", false)) Audit("plan.delete", null, "Saved plan " + Json.Str(b(), "slug", "") + " deleted");
                        return;
                    case "/api/settings":
                        {
                            var old = Json.Obj(TryParse(before ?? "")) ?? new Dictionary<string, object>();
                            var now = res ?? new Dictionary<string, object>();
                            var changed = old.Keys.Union(now.Keys).Where(k => !old.ContainsKey(k) || !now.ContainsKey(k) || Json.Serialize(old[k]) != Json.Serialize(now[k])).OrderBy(k => k, StringComparer.Ordinal).ToList();
                            if (changed.Count > 0) Audit("settings.save", null, "Changed: " + string.Join(", ", changed));
                            return;
                        }
                    case "/api/azure/inspect":
                        { string acct = Regex.Match(Json.Str(b(), "resourceId", "") ?? "", "storageAccounts/([a-z0-9]{3,24})$", RegexOptions.IgnoreCase).Groups[1].Value; Audit("azure.inspect", Json.Str(b(), "runId", null), "Storage account properties read: " + acct); return; }
                }
                var mr = AuditRunRx.Match(path);
                if (!mr.Success) return;
                string id = mr.Groups[1].Value, action = mr.Groups[2].Value;
                switch (action)
                {
                    case "azure-metrics": Audit("evidence.request", id, "Azure Monitor metrics requested"); break;
                    case "azure-logs": Audit("evidence.request", id, "Request logs (StorageBlobLogs) requested"); break;
                    case "azure-activity": Audit("evidence.request", id, "Activity analysis of the request logs requested"); break;
                    case "classic-logs": Audit("evidence.request", id, "Storage Analytics logs requested"); break;
                    case "import": Audit("evidence.import", id, "Imported: " + Json.Str(b(), "kind", "")); break;
                    case "azure-clear": Audit("evidence.clear", id, "Cleared: " + Json.Str(b(), "kind", "")); break;
                    case "notes":
                        {
                            var x = b();
                            Audit("notes.save", id, "Notes saved" + (Json.Str(x, "verdict", "") != "" ? "; verdict " + Json.Str(x, "verdict", "") : "") + (res != null ? "; " + (Json.Arr(Json.Get(res, "tags")) ?? new List<object>()).Count + " tag(s)" : ""));
                            break;
                        }
                    case "delete": Audit("run.delete", id, "Run and its files deleted"); break;
                    case "ai-pack": Audit("aipack.build", id, "AI analysis pack requested"); break;
                }
            }
            catch (Exception) { }
        }
    }
}
