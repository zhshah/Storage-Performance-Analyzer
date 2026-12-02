// Azure Storage Performance Analyzer - PoC plan and sign-off scorecard: the acceptance test cases of a proof of concept,
// the saved runs that prove each one, and who signed off. The plan is one file in the data folder (data/poc.json); the
// browser evaluates every case from the linked runs' own data (web/js/poc.js), in the app and in the exported scorecard.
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
        const int PocMaxChars = 256 * 1024;
        static readonly Regex PocCaseIdRx = new Regex("^[A-Za-z0-9_-]{1,24}$", RegexOptions.CultureInvariant);
        static readonly Regex PocTestRx = new Regex("^[A-Z0-9]{2,12}$", RegexOptions.CultureInvariant);
        static readonly Regex PocDateRx = new Regex(@"^(\d{4}-\d{2}-\d{2})?$", RegexOptions.CultureInvariant);
        static readonly string[] PocMetrics = { "downloadMiBps", "uploadMiBps", "p95Ms", "opsPerSec", "errorPct", "throttled", "plannedPct", "stablePct" };
        static readonly string[] PocSources = { "capture", "tool" };
        static readonly string[] PocStatuses = { "", "passed", "failed", "waived", "na" };
        static readonly string[] PocDecisions = { "", "approved", "conditional", "rejected" };

        string PocPath { get { return Path.Combine(DataRoot, "poc.json"); } }

        ApiResponse RoutePoc(string m, string path, string body)
        {
            if (path == "/api/poc")
            {
                if (m == "GET") return Ok(ReadPocText() ?? "null");
                if (m == "POST") return Ok(SavePoc(body));
            }
            if (m == "POST" && path == "/api/poc/delete") return Ok(DeletePoc());
            if (m == "POST" && path == "/api/poc/report") return PocReport();
            return null;
        }

        // The saved plan as JSON text, or null when there is none; a file that is not a JSON object is reported, not served.
        string ReadPocText()
        {
            string text = ReadText(PocPath);
            if (string.IsNullOrWhiteSpace(text)) return null;
            if (Json.Obj(TryParse(text)) == null) throw new ApiError(500, "The saved PoC plan (" + PocPath + ") is not valid JSON. Start a new plan: the damaged file is kept next to it.");
            return text;
        }

        static object TryParse(string text)
        {
            try { return Json.Parse(text); }
            catch (Exception) { return null; }
        }

        // The plan is rebuilt from known fields only, each checked: nothing else from the request is stored.
        string SavePoc(string body)
        {
            if (body != null && body.Length > PocMaxChars) throw new ApiError(400, "The PoC plan is larger than 256 KB.");
            var b = Body(body);
            var d = new Dictionary<string, object>();
            d["schema"] = "blobperflab.poc/1";
            d["updatedUtc"] = Clock.Iso(DateTime.UtcNow);
            d["name"] = LimitText(Json.Str(b, "name", ""), 120, "The PoC name");
            d["customer"] = LimitText(Json.Str(b, "customer", ""), 120, "The customer name");
            d["account"] = LimitText(Json.Str(b, "account", ""), 120, "The storage account");
            d["objective"] = LimitText(Json.Str(b, "objective", ""), 4000, "The objective");

            var cases = Json.Arr(Json.Get(b, "cases")) ?? new List<object>();
            if (cases.Count > 60) throw new ApiError(400, "A PoC plan can have at most 60 test cases.");
            var outCases = new List<object>();
            var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var x in cases)
            {
                var c = Json.Obj(x);
                if (c == null) throw new ApiError(400, "Each test case must be an object.");
                string id = Json.Str(c, "id", "");
                if (!PocCaseIdRx.IsMatch(id)) throw new ApiError(400, "A test case ID holds letters, digits, _ and - (at most 24 characters): \"" + Clip(id, 40) + "\".");
                if (!ids.Add(id)) throw new ApiError(400, "Two test cases have the ID " + id + ".");
                string what = "Test case " + id;
                var o = new Dictionary<string, object>();
                o["id"] = id;
                o["title"] = LimitText(Json.Str(c, "title", ""), 120, what + ": the title");
                string source = Json.Str(c, "source", "");
                if (Array.IndexOf(PocSources, source) < 0) throw new ApiError(400, what + ": the source must be capture or tool.");
                o["source"] = source;
                string test = Json.Str(c, "test", "");
                if (!PocTestRx.IsMatch(test)) throw new ApiError(400, what + ": unknown test \"" + Clip(test, 20) + "\".");
                o["test"] = test;

                var crit = Json.Arr(Json.Get(c, "criteria")) ?? new List<object>();
                if (crit.Count > 8) throw new ApiError(400, what + ": at most 8 acceptance criteria.");
                var outCrit = new List<object>();
                foreach (var y in crit)
                {
                    var k = Json.Obj(y);
                    if (k == null) throw new ApiError(400, what + ": each acceptance criterion must be an object.");
                    string metric = Json.Str(k, "metric", "");
                    if (Array.IndexOf(PocMetrics, metric) < 0) throw new ApiError(400, what + ": unknown measure \"" + Clip(metric, 30) + "\".");
                    string op = Json.Str(k, "op", "");
                    if (op != ">=" && op != "<=") throw new ApiError(400, what + ": a criterion compares with >= (at least) or <= (at most).");
                    double v = Json.Num(k, "value", double.NaN);
                    if (double.IsNaN(v) || double.IsInfinity(v) || v < 0 || v > 1e12) throw new ApiError(400, what + ": the target of a criterion must be a number of 0 or more.");
                    var co = new Dictionary<string, object>();
                    co["metric"] = metric;
                    co["op"] = op;
                    co["value"] = v;
                    outCrit.Add(co);
                }
                o["criteria"] = outCrit;

                var runs = Json.Arr(Json.Get(c, "runs")) ?? new List<object>();
                if (runs.Count > 50) throw new ApiError(400, what + ": at most 50 linked runs.");
                var outRuns = new List<object>();
                foreach (var r in runs)
                {
                    string rid = Convert.ToString(r, CultureInfo.InvariantCulture) ?? "";
                    if (!RunIdRx.IsMatch(rid)) throw new ApiError(400, what + ": invalid run ID \"" + Clip(rid, 90) + "\".");
                    if (!outRuns.Contains(rid)) outRuns.Add(rid);
                }
                o["runs"] = outRuns;
                o["owner"] = LimitText(Json.Str(c, "owner", ""), 80, what + ": the owner");
                o["notes"] = LimitText(Json.Str(c, "notes", ""), 2000, what + ": the notes");
                string status = Json.Str(c, "status", "");
                if (Array.IndexOf(PocStatuses, status) < 0) throw new ApiError(400, what + ": the decision must be empty, passed, failed, waived or na.");
                o["status"] = status;
                o["statusNote"] = LimitText(Json.Str(c, "statusNote", ""), 400, what + ": the reason for the decision");
                outCases.Add(o);
            }
            d["cases"] = outCases;

            var signoff = Json.Arr(Json.Get(b, "signoff")) ?? new List<object>();
            if (signoff.Count > 10) throw new ApiError(400, "At most 10 sign-off entries.");
            var outSign = new List<object>();
            foreach (var x in signoff)
            {
                var s = Json.Obj(x);
                if (s == null) throw new ApiError(400, "Each sign-off entry must be an object.");
                var o = new Dictionary<string, object>();
                o["role"] = LimitText(Json.Str(s, "role", ""), 80, "A sign-off role");
                o["name"] = LimitText(Json.Str(s, "name", ""), 120, "A sign-off name");
                string date = Json.Str(s, "date", "");
                if (!PocDateRx.IsMatch(date)) throw new ApiError(400, "A sign-off date must be a date (YYYY-MM-DD).");
                o["date"] = date;
                string decision = Json.Str(s, "decision", "");
                if (Array.IndexOf(PocDecisions, decision) < 0) throw new ApiError(400, "A sign-off decision must be empty, approved, conditional or rejected.");
                o["decision"] = decision;
                o["comment"] = LimitText(Json.Str(s, "comment", ""), 400, "A sign-off comment");
                outSign.Add(o);
            }
            d["signoff"] = outSign;

            string json = Json.Serialize(d);
            string p = PocPath;
            ReadOnly.LocalWrite(p);
            KeepDamagedPoc(p);
            File.WriteAllText(p, json, new UTF8Encoding(false));
            return json;
        }

        // A plan file that does not read as JSON is renamed, not overwritten, so its text is never lost.
        static void KeepDamagedPoc(string p)
        {
            string old = ReadText(p);
            if (string.IsNullOrWhiteSpace(old) || Json.Obj(TryParse(old)) != null) return;
            string keep = p + ".damaged-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture);
            ReadOnly.LocalWrite(keep);
            File.Move(p, keep);
        }

        string DeletePoc()
        {
            string p = PocPath;
            ReadOnly.LocalWrite(p);
            bool had = File.Exists(p);
            if (had) File.Delete(p);
            return "{\"deleted\":" + (had ? "true" : "false") + "}";
        }

        // The scorecard as one self-contained HTML file: the saved plan and every linked run that still exists, with its
        // Azure evidence; runs that were deleted since are listed as missing.
        ApiResponse PocReport()
        {
            string text = ReadPocText();
            if (text == null) throw new ApiError(404, "There is no PoC plan yet: create one on the PoC scorecard page.");
            var poc = Json.Obj(Json.Parse(text));
            var ids = new List<string>();
            var missing = new List<string>();
            foreach (var x in Json.Arr(Json.Get(poc, "cases")) ?? new List<object>())
            {
                foreach (var r in Json.Arr(Json.Get(Json.Obj(x), "runs")) ?? new List<object>())
                {
                    string id = Convert.ToString(r, CultureInfo.InvariantCulture) ?? "";
                    if (ids.Contains(id) || missing.Contains(id)) continue;
                    if (RunIdRx.IsMatch(id) && File.Exists(Path.Combine(RunsRoot, id, "run.json"))) ids.Add(id);
                    else missing.Add(id);
                }
            }
            var resp = new ApiResponse();
            resp.ContentType = "text/html; charset=utf-8";
            resp.Body = BuildReport(ids, "scorecard", text, missing);
            resp.FileName = "Azure-Storage-PoC-Scorecard-" + DateTime.UtcNow.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + ".html";
            return resp;
        }
    }
}
