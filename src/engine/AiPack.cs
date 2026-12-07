// Azure Storage Performance Analyzer - AI analysis pack: one zip with everything about a run, for further analysis with
// an AI assistant (GitHub Copilot, Microsoft 365 Copilot): the report as HTML and PDF, the run's original files, and the
// prompt, analysis context and CSV tables that the app builds from the same data.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace BlobPerfLab
{
    public static class AiPack
    {
        public const string ZipName = "ai-pack.zip";
        public const string ListPlaceholder = "@@PACK_FILES@@";
        const int MaxClientFiles = 60;
        public static readonly object Gate = new object();
        static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
        // Pack paths from the app: up to four levels of plain names (no drive, no root, no "..").
        static readonly Regex PathRx = new Regex(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(/[A-Za-z0-9][A-Za-z0-9._-]{0,99}){0,3}$", RegexOptions.CultureInvariant);
        // The run's own files, copied byte for byte under data/, with what each one is.
        static readonly string[][] RunFiles =
        {
            new[] { "run.json", "The complete raw record of the run: settings, environment, network probe, every file, request and sample. The source of every other file." },
            new[] { "summary.json", "The short summary the tool keeps for its list of runs." },
            new[] { "run.log", "The run log as text." },
            new[] { "notes.json", "The tester's notes and verdict." },
            new[] { "azure-metrics.json", "Azure Monitor metrics of the storage account for the test minutes, as returned by Azure." },
            new[] { "azure-logs.json", "Azure Storage request logs (StorageBlobLogs, from Log Analytics), as returned by Azure." },
            new[] { "azure-classic-logs.json", "Azure Storage request logs (Storage Analytics logs, read from the $logs container), as parsed by the tool." },
            new[] { "azure-resource.json", "Configuration of the storage account and its diagnostic settings, as read from Azure Resource Manager." },
            new[] { "azure-activity.json", "Application activity capture: the KQL the tool ran against StorageBlobLogs for the window, and every result table it returned (operations, minutes, callers, errors, uploads, sizes)." },
            new[] { "onprem.json", "On-premises storage recorded during an application capture: what the folder is (local disk, SMB or NFS share, volume, disk, server), the Windows performance counters every second and the file events of the folder." }
        };

        public sealed class Entry
        {
            public readonly string Name;
            public byte[] Bytes;
            public readonly string About;
            public Entry(string name, byte[] bytes, string about) { Name = name; Bytes = bytes; About = about; }
        }

        public static string DownloadName(string runId) { return "Azure-Storage-Performance-AI-Pack-" + runId + ".zip"; }

        // The text files the app made (prompt, context, README, CSV tables): checked before the job starts.
        public static List<Entry> FromClient(Dictionary<string, object> body)
        {
            var files = Json.Arr(Json.Get(body, "files"));
            if (files == null || files.Count == 0) throw new ArgumentException("The request has no files for the pack. Reload the page and try again.");
            if (files.Count > MaxClientFiles) throw new ArgumentException("Too many files for one pack (" + files.Count + ").");
            var list = new List<Entry>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var o in files)
            {
                var f = Json.Obj(o);
                string name = f == null ? null : Json.Str(f, "path", null);
                if (name == null || !PathRx.IsMatch(name) || name.Contains("..") || Reserved(name)) throw new ArgumentException("Invalid file name for the pack: " + (name ?? "(none)"));
                if (!seen.Add(name)) throw new ArgumentException("The same file is in the pack twice: " + name);
                list.Add(new Entry(name, Utf8.GetBytes(Json.Str(f, "text", "") ?? ""), Json.Str(f, "about", null)));
            }
            return list;
        }

        static bool Reserved(string name)
        {
            return name.Equals("manifest.json", StringComparison.OrdinalIgnoreCase) || name.StartsWith("report/", StringComparison.OrdinalIgnoreCase)
                || RunFiles.Any(f => name.Equals("data/" + f[0], StringComparison.OrdinalIgnoreCase));
        }

        public static IEnumerable<Entry> RunEntries(string runDir)
        {
            foreach (var f in RunFiles)
            {
                string p = Path.Combine(runDir, f[0]);
                if (File.Exists(p)) yield return new Entry("data/" + f[0], File.ReadAllBytes(p), f[1]);
            }
        }

        // Fills in the file list (README and prompt), adds manifest.json and compresses everything.
        public static byte[] Build(List<Entry> entries, string runId, string runSha256, bool pdfIncluded, string pdfNote, string toolVersion)
        {
            var listed = entries.OrderBy(x => Order(x.Name)).ThenBy(x => x.Name, StringComparer.Ordinal).ToList();
            const string ManifestAbout = "Size and SHA-256 of every file in this pack, as created.";
            // Files that carry the list get it filled in below, so their own size is left out of the list.
            var withList = new HashSet<Entry>(listed.Where(e => IsText(e.Name) && Utf8.GetString(e.Bytes).IndexOf(ListPlaceholder, StringComparison.Ordinal) >= 0));
            var lines = new StringBuilder();
            foreach (var e in listed.Concat(new[] { new Entry("manifest.json", new byte[0], ManifestAbout) }))
            {
                bool noSize = withList.Contains(e) || e.Name == "manifest.json";
                lines.Append("  ").Append(noSize ? e.Name : e.Name.PadRight(36) + " " + Size(e.Bytes.LongLength)).Append("\r\n");
                if (!string.IsNullOrEmpty(e.About)) lines.Append("      ").Append(e.About).Append("\r\n");
            }
            string listing = lines.ToString().TrimEnd('\r', '\n');
            foreach (var e in withList) e.Bytes = Utf8.GetBytes(Utf8.GetString(e.Bytes).Replace(ListPlaceholder, listing));

            var files = new List<object>();
            foreach (var e in listed)
            {
                var m = new Dictionary<string, object>();
                m["path"] = e.Name;
                m["bytes"] = e.Bytes.LongLength;
                m["sha256"] = Hashing.Sha256Hex(e.Bytes);
                files.Add(m);
            }
            var pdf = new Dictionary<string, object>();
            pdf["included"] = pdfIncluded;
            pdf["note"] = pdfNote;
            var man = new Dictionary<string, object>();
            man["schema"] = "blobperflab.aipack/1";
            man["tool"] = Engine.ToolName;
            man["toolVersion"] = toolVersion;
            man["generatedUtc"] = Clock.Iso(DateTime.UtcNow);
            man["runId"] = runId;
            man["runSha256"] = runSha256;
            man["toolEdition"] = "read-only";
            man["pdf"] = pdf;
            man["files"] = files;
            var all = new List<Entry>(listed);
            all.Add(new Entry("manifest.json", Utf8.GetBytes(Json.Serialize(man)), ManifestAbout));

            using (var ms = new MemoryStream())
            {
                using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, true))
                {
                    foreach (var e in all)
                    {
                        var ze = zip.CreateEntry(e.Name, CompressionLevel.Optimal);
                        using (var s = ze.Open()) s.Write(e.Bytes, 0, e.Bytes.Length);
                    }
                }
                return ms.ToArray();
            }
        }

        static bool IsText(string name)
        {
            return name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".md", StringComparison.OrdinalIgnoreCase);
        }

        // Top-level guides first, then the report, then the data.
        static int Order(string name)
        {
            if (name.Equals("README.txt", StringComparison.OrdinalIgnoreCase)) return 0;
            if (name.Equals("AI-ANALYSIS-PROMPT.txt", StringComparison.OrdinalIgnoreCase)) return 1;
            if (name.IndexOf('/') < 0 && name != "manifest.json") return 2;
            if (name.StartsWith("report/", StringComparison.OrdinalIgnoreCase)) return 3;
            if (name.StartsWith("data/csv/", StringComparison.OrdinalIgnoreCase)) return 5;
            if (name.StartsWith("data/", StringComparison.OrdinalIgnoreCase)) return 4;
            return name == "manifest.json" ? 7 : 6;
        }

        public static string Size(long n)
        {
            if (n < 1024) return n.ToString(CultureInfo.InvariantCulture) + " B";
            double v = n / 1024.0;
            string[] u = { "KiB", "MiB", "GiB" };
            int i = 0;
            while (v >= 1024 && i < u.Length - 1) { v /= 1024; i++; }
            return v.ToString(v >= 100 ? "0" : v >= 10 ? "0.0" : "0.00", CultureInfo.InvariantCulture) + " " + u[i];
        }

        // ---------------- PDF: the report printed by Microsoft Edge (or Google Chrome) in headless mode ----------------
        public static string FindBrowser()
        {
            var roots = new[] { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) };
            foreach (var rel in new[] { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" })
                foreach (var root in roots)
                {
                    if (string.IsNullOrEmpty(root)) continue;
                    string p = Path.Combine(root, rel);
                    if (File.Exists(p)) return p;
                }
            return null;
        }

        // The HTML copy, the browser's temporary profile and the PDF stay in a work folder inside the tool's data folder,
        // which is removed afterwards. The report has a Content-Security-Policy that blocks every network request.
        public static byte[] RenderPdf(string html, string workDir, out string note)
        {
            note = null;
            const string Fallback = " Open report/report.html in a browser and print it to PDF if you need one.";
            string browser = FindBrowser();
            if (browser == null) { note = "Microsoft Edge or Google Chrome was not found on this computer, so the pack has no PDF." + Fallback; return null; }
            ReadOnly.LocalWrite(workDir);
            DeleteDir(workDir);
            Directory.CreateDirectory(workDir);
            try
            {
                string htmlPath = Path.Combine(workDir, "report.html"), pdfPath = Path.Combine(workDir, "report.pdf");
                File.WriteAllText(htmlPath, html, Utf8);
                var args = new[]
                {
                    "--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
                    "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--mute-audio", "--hide-scrollbars",
                    Quote("--user-data-dir=" + Path.Combine(workDir, "profile")), "--run-all-compositor-stages-before-draw", "--virtual-time-budget=30000",
                    "--no-pdf-header-footer", Quote("--print-to-pdf=" + pdfPath), Quote(new Uri(htmlPath).AbsoluteUri)
                };
                var psi = new ProcessStartInfo(browser, string.Join(" ", args));
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.WorkingDirectory = workDir;
                using (var p = Process.Start(psi))
                {
                    p.OutputDataReceived += delegate { };
                    p.ErrorDataReceived += delegate { };
                    p.BeginOutputReadLine();
                    p.BeginErrorReadLine();
                    if (!p.WaitForExit(180000))
                    {
                        try { p.Kill(); } catch { }
                        note = "The browser did not finish the PDF within 3 minutes, so the pack has no PDF." + Fallback;
                        return null;
                    }
                    p.WaitForExit();
                }
                var fi = new FileInfo(pdfPath);
                if (fi.Exists && fi.Length > 1000)
                {
                    byte[] pdf = File.ReadAllBytes(pdfPath);
                    if (pdf[0] == '%' && pdf[1] == 'P' && pdf[2] == 'D' && pdf[3] == 'F') return pdf;
                }
                note = "The browser did not produce a PDF (headless mode may be turned off by a policy on this computer), so the pack has no PDF." + Fallback;
                return null;
            }
            catch (Exception e)
            {
                note = "The PDF could not be made (" + e.Message + "), so the pack has no PDF." + Fallback;
                return null;
            }
            finally { DeleteDir(workDir); }
        }

        static string Quote(string s) { return "\"" + s + "\""; }

        // The browser's helper processes can hold files of the profile for a moment after it exits.
        public static void DeleteDir(string dir)
        {
            for (int i = 0; i < 20 && Directory.Exists(dir); i++)
            {
                try { Directory.Delete(dir, true); }
                catch (IOException) { Thread.Sleep(250); }
                catch (UnauthorizedAccessException) { Thread.Sleep(250); }
            }
        }

        // Work folders left behind by an interrupted pack (for example when the tool was stopped meanwhile).
        public static void CleanStale(string tmpRoot)
        {
            try
            {
                if (!Directory.Exists(tmpRoot)) return;
                foreach (var d in Directory.GetDirectories(tmpRoot, "ai-pack-*"))
                    if (Directory.GetLastWriteTimeUtc(d) < DateTime.UtcNow.AddMinutes(-15)) DeleteDir(d);
            }
            catch { }
        }
    }
}
