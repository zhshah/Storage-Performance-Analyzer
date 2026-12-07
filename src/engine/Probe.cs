// Azure Storage Performance Analyzer - network path probe, file-system helpers, data generator and the
// application test recorder (manual timestamps + container watcher).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BlobPerfLab
{
    public sealed class PermCheck
    {
        public string check;
        public bool ok;
        public int status;
        public string code;
        public double ms;
        public string detail;
    }

    public sealed class ProbeResult
    {
        public string startUtc;
        public bool full;
        public string target;
        public string host;
        public int port;
        public List<string> addresses = new List<string>();
        public string addressClass;
        public double dnsMs = -1;
        public string proxy;
        public List<double> tcpMs = new List<double>();
        public string localAddress;
        public string remoteAddress;
        public double tlsMs = -1;
        public string tlsProtocol;
        public string tlsCipher;
        public string certSubject;
        public string certIssuer;
        public string certExpiresUtc;
        public List<double> httpMs = new List<double>();
        public string httpOp;
        public int httpStatus;
        public string httpError;
        public double clockOffsetMs;
        public double clockUncertaintyMs = -1;
        public int clockSamples;
        public string clockSource;            // ntp | http-date (positive offset = UTC/Azure ahead of this client)
        public double httpDateOffsetMs;
        public double httpDateUncertaintyMs = -1;
        public string ntpServer;
        public double ntpOffsetMs;
        public double ntpDelayMs = -1;
        public int ntpStratum;
        public string ntpError;
        public string nicName;
        public string nicDescription;
        public long nicSpeedBps;
        public List<PermCheck> permissions = new List<PermCheck>();
        public List<string> notes = new List<string>();
        public string fsPath;
        public bool fsExists;
        public string fsKind;
        public long fsFreeBytes = -1;
        public long fsTotalBytes = -1;
        public OnPremInfo fsInfo;
        public List<Dictionary<string, object>> fsCounters;   // which Windows counters exist for the folder (full probe)
    }

    public static class Probe
    {
        static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetDiskFreeSpaceEx(string directory, out ulong freeAvailable, out ulong total, out ulong totalFree);

        public static async Task<ProbeResult> RunAsync(TargetInfo t, BlobRest blob, RunClock clock, bool full, RunContext ctx, CancellationToken ct)
        {
            var r = new ProbeResult();
            r.startUtc = Clock.Iso(Clock.UtcNowPrecise());
            r.full = full;
            if (t.kind == "fs")
            {
                await Task.Run(() => FsProbe(t, r, full), ct).ConfigureAwait(false);
                return r;
            }
            r.host = blob.Host;
            r.port = blob.Port;
            r.target = blob.BaseUrl;
            r.proxy = blob.ProxyInfo;

            IPAddress[] addrs = null;
            var sw = Stopwatch.StartNew();
            try
            {
                addrs = await Dns.GetHostAddressesAsync(r.host).ConfigureAwait(false);
                r.dnsMs = Clock.R3(sw.Elapsed.TotalMilliseconds);
                int priv = 0;
                foreach (var a in addrs)
                {
                    r.addresses.Add(a.ToString());
                    if (Net.IsPrivate(a)) priv++;
                }
                r.addressClass = priv == 0 ? "public" : (priv == addrs.Length ? "private" : "mixed");
                if (priv > 0) r.notes.Add("The blob endpoint resolves to a private address: traffic uses a private endpoint / private connectivity (ExpressRoute or VPN).");
                else r.notes.Add("The blob endpoint resolves to a public Azure address: traffic uses the public endpoint (internet or Microsoft peering).");
            }
            catch (Exception ex) { r.notes.Add("DNS resolution failed: " + BlobRest.Flatten(ex)); }

            bool proxied = r.proxy != null && !r.proxy.StartsWith("none", StringComparison.Ordinal) && !r.proxy.StartsWith("bypassed", StringComparison.Ordinal);
            if (proxied) r.notes.Add("HTTP requests go through proxy " + r.proxy + "; the TCP/TLS probes below connect directly and may not reflect the proxied path.");

            if (addrs != null && addrs.Length > 0)
            {
                var ip = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs[0];
                r.remoteAddress = ip.ToString();
                int n = full ? 5 : 3;
                for (int i = 0; i < n; i++)
                {
                    ct.ThrowIfCancellationRequested();
                    using (var tc = new TcpClient(ip.AddressFamily))
                    {
                        tc.NoDelay = true;
                        var s2 = Stopwatch.StartNew();
                        var connect = tc.ConnectAsync(ip, r.port);
                        var done = await Task.WhenAny(connect, Task.Delay(5000, ct)).ConfigureAwait(false);
                        if (done != connect)
                        {
                            r.notes.Add("Direct TCP connect to " + ip + ":" + r.port + " timed out after 5 s.");
                            break;
                        }
                        try { await connect.ConfigureAwait(false); }
                        catch (Exception ex) { r.notes.Add("Direct TCP connect failed: " + BlobRest.Flatten(ex)); break; }
                        r.tcpMs.Add(Clock.R3(s2.Elapsed.TotalMilliseconds));
                        if (r.localAddress == null)
                        {
                            var le = tc.Client.LocalEndPoint as IPEndPoint;
                            if (le != null) r.localAddress = le.Address.ToString();
                        }
                    }
                }
                if (r.tcpMs.Count > 0 && blob.ServiceUri.Scheme == "https")
                {
                    try { await TlsProbe(r, ip, ct).ConfigureAwait(false); }
                    catch (Exception ex) { r.notes.Add("TLS handshake probe failed: " + BlobRest.Flatten(ex)); }
                }
            }

            // HTTP round trips (List Blobs, 1 result). Spaced so the server Date header is sampled at
            // different sub-second phases, which narrows the clock-offset estimate.
            r.httpOp = "List Blobs (maxresults=1)";
            int samples = full ? 12 : 8;
            double lo = double.NegativeInfinity, hi = double.PositiveInfinity;
            var mids = new List<double>();
            for (int i = 0; i < samples; i++)
            {
                ct.ThrowIfCancellationRequested();
                HttpOutcome o;
                if (ctx != null)
                    o = await Runner.SimpleOp(ctx, "ListBlobs", "(network probe)", "probe", (crid) => blob.ListRequest("perflab/_probe/", null, 1, false, crid)).ConfigureAwait(false);
                else
                    o = await blob.SendAsync(blob.ListRequest("perflab/_probe/", null, 1, false, "plab-probe-" + Guid.NewGuid().ToString("N").Substring(0, 12)), null, clock, ct, 15000, null).ConfigureAwait(false);
                if (o.Status > 0)
                {
                    r.httpStatus = o.Status;
                    r.httpMs.Add(Clock.R3(o.THdr - o.T0));
                    DateTime d;
                    if (o.Date != null && DateTime.TryParseExact(o.Date, "r", CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out d))
                    {
                        // The Date header has 1 s resolution and storage front ends refresh it about once a second, so a
                        // Date of D means the server time was in [D, D + 2 s). Measured: fresh connections disagreed by up
                        // to 1 s while NTP stayed steady - this is a coarse check only.
                        double send = (o.SendUtc - Epoch).TotalMilliseconds;
                        double recv = (o.HeadersUtc - Epoch).TotalMilliseconds;
                        double srv = (DateTime.SpecifyKind(d, DateTimeKind.Utc) - Epoch).TotalMilliseconds;
                        lo = Math.Max(lo, srv - recv);
                        hi = Math.Min(hi, srv + 2000 - send);
                        mids.Add(srv + 1000 - (send + recv) / 2);
                        r.clockSamples++;
                    }
                }
                if (!o.Ok && r.httpError == null) r.httpError = o.Error;
                if (i < samples - 1) await Task.Delay(97 + i * 13, ct).ConfigureAwait(false);
            }
            if (r.clockSamples > 0)
            {
                if (lo <= hi)
                {
                    r.httpDateOffsetMs = Clock.R3((lo + hi) / 2);
                    r.httpDateUncertaintyMs = Clock.R3((hi - lo) / 2);
                }
                else
                {
                    r.httpDateOffsetMs = Clock.R3(mids.Average());
                    r.httpDateUncertaintyMs = 1500;
                    r.notes.Add("Server Date samples were not mutually consistent; the HTTP Date check is reported with +/-1.5 s uncertainty.");
                }
            }
            await NtpProbe(r, ct).ConfigureAwait(false);
            if (r.ntpDelayMs >= 0)
            {
                r.clockSource = "ntp";
                r.clockOffsetMs = r.ntpOffsetMs;
                r.clockUncertaintyMs = Clock.R3(r.ntpDelayMs / 2 + 5);
                if (r.httpDateUncertaintyMs >= 0 && Math.Abs(r.ntpOffsetMs - r.httpDateOffsetMs) > r.httpDateUncertaintyMs + r.clockUncertaintyMs)
                    r.notes.Add("NTP and the storage Date headers disagree about the client clock by more than their uncertainty; check the time source of this machine.");
            }
            else if (r.httpDateUncertaintyMs >= 0)
            {
                r.clockSource = "http-date";
                r.clockOffsetMs = r.httpDateOffsetMs;
                r.clockUncertaintyMs = r.httpDateUncertaintyMs;
            }
            if (r.httpStatus == 403) r.notes.Add("List Blobs returned 403: the credential lacks list permission (SAS 'l'). Round-trip times are still valid.");

            if (full) await PermissionChecks(r, blob, clock, ct).ConfigureAwait(false);
            return r;
        }

        // Clock check only (SNTP), for captures, which make no storage requests of their own.
        public static ProbeResult ClockOnly()
        {
            var r = new ProbeResult();
            r.startUtc = Clock.Iso(Clock.UtcNowPrecise());
            var sw = Stopwatch.StartNew();
            try { NtpProbe(r, CancellationToken.None).GetAwaiter().GetResult(); }
            catch (Exception ex) { r.ntpError = BlobRest.Flatten(ex); }
            Outbound.TimeCheck(r.ntpServer ?? "time.windows.com", sw.Elapsed.TotalMilliseconds, r.ntpDelayMs >= 0 && r.ntpError == null);
            if (r.ntpDelayMs >= 0)
            {
                r.clockSource = "ntp";
                r.clockOffsetMs = r.ntpOffsetMs;
                r.clockUncertaintyMs = Clock.R3(r.ntpDelayMs / 2 + 5);
            }
            return r;
        }

        // SNTP (RFC 4330) query to the Windows time server: offset of UTC relative to this client, from the
        // sample with the shortest round trip. Azure servers keep UTC, so this is the offset to correlate with.
        static async Task NtpProbe(ProbeResult r, CancellationToken ct)
        {
            r.ntpServer = "time.windows.com";
            IPAddress ip;
            try
            {
                var addrs = await Dns.GetHostAddressesAsync(r.ntpServer).ConfigureAwait(false);
                ip = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork);
            }
            catch (Exception ex) { r.ntpError = "DNS lookup of " + r.ntpServer + " failed: " + BlobRest.Flatten(ex); return; }
            if (ip == null) { r.ntpError = r.ntpServer + " has no IPv4 address"; return; }
            double bestDelay = double.MaxValue, bestOffset = 0;
            int got = 0;
            for (int i = 0; i < 4; i++)
            {
                ct.ThrowIfCancellationRequested();
                using (var udp = new UdpClient(AddressFamily.InterNetwork))
                {
                    var pkt = new byte[48];
                    pkt[0] = 0x23; // LI 0, version 4, mode 3 (client)
                    Task<UdpReceiveResult> rx;
                    double c0, c3;
                    try
                    {
                        udp.Connect(ip, 123);
                        c0 = (Clock.UtcNowPrecise() - Epoch).TotalMilliseconds;
                        await udp.SendAsync(pkt, pkt.Length).ConfigureAwait(false);
                        rx = udp.ReceiveAsync();
                        rx.ContinueWith(t => { var ignored = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                        var done = await Task.WhenAny(rx, Task.Delay(1500, ct)).ConfigureAwait(false);
                        c3 = (Clock.UtcNowPrecise() - Epoch).TotalMilliseconds;
                        if (done != rx || rx.IsFaulted)
                        {
                            if (got == 0) { r.ntpError = "no reply from " + r.ntpServer + " (UDP 123) within 1.5 s - NTP may be blocked on this network"; return; }
                            break;
                        }
                    }
                    catch (Exception ex)
                    {
                        if (got == 0) { r.ntpError = "NTP query to " + r.ntpServer + " failed: " + BlobRest.Flatten(ex); return; }
                        break;
                    }
                    byte[] b = rx.Result.Buffer;
                    if (b.Length < 48 || (b[0] & 7) != 4 || b[1] == 0 || b[1] > 15) continue;
                    double t1 = NtpMs(b, 32), t2 = NtpMs(b, 40);
                    double delay = (c3 - c0) - (t2 - t1);
                    double offset = ((t1 - c0) + (t2 - c3)) / 2;
                    got++;
                    if (delay < bestDelay) { bestDelay = delay; bestOffset = offset; r.ntpStratum = b[1]; }
                }
                if (i < 3) await Task.Delay(120, ct).ConfigureAwait(false);
            }
            if (got == 0) { r.ntpError = "no valid NTP reply from " + r.ntpServer; return; }
            r.ntpOffsetMs = Clock.R3(bestOffset);
            r.ntpDelayMs = Clock.R3(Math.Max(0, bestDelay));
        }

        static double NtpMs(byte[] b, int at)
        {
            ulong sec = ((ulong)b[at] << 24) | ((ulong)b[at + 1] << 16) | ((ulong)b[at + 2] << 8) | b[at + 3];
            ulong frac = ((ulong)b[at + 4] << 24) | ((ulong)b[at + 5] << 16) | ((ulong)b[at + 6] << 8) | b[at + 7];
            return ((double)sec - 2208988800.0) * 1000.0 + frac * 1000.0 / 4294967296.0;
        }

        static async Task TlsProbe(ProbeResult r, IPAddress ip, CancellationToken ct)
        {
            using (var tc = new TcpClient(ip.AddressFamily))
            {
                await tc.ConnectAsync(ip, r.port).ConfigureAwait(false);
                using (var ssl = new SslStream(tc.GetStream(), false))
                {
                    var sw = Stopwatch.StartNew();
                    await ssl.AuthenticateAsClientAsync(r.host).ConfigureAwait(false);
                    r.tlsMs = Clock.R3(sw.Elapsed.TotalMilliseconds);
                    r.tlsProtocol = ssl.SslProtocol.ToString();
                    r.tlsCipher = DescribeCipher(ssl);
                    var cert = ssl.RemoteCertificate;
                    if (cert != null)
                    {
                        var c2 = new X509Certificate2(cert);
                        r.certSubject = c2.Subject;
                        r.certIssuer = c2.Issuer;
                        r.certExpiresUtc = Clock.Iso(c2.NotAfter.ToUniversalTime());
                        if (c2.Issuer.IndexOf("Microsoft", StringComparison.OrdinalIgnoreCase) < 0 && c2.Issuer.IndexOf("DigiCert", StringComparison.OrdinalIgnoreCase) < 0)
                            r.notes.Add("The TLS certificate is not issued by a Microsoft/DigiCert CA (" + c2.Issuer + "): a proxy or firewall may be inspecting TLS, which adds latency.");
                    }
                }
            }
        }

        static string DescribeCipher(SslStream ssl)
        {
            try
            {
                var p = ssl.GetType().GetProperty("NegotiatedCipherSuite");
                if (p != null) return Convert.ToString(p.GetValue(ssl, null), CultureInfo.InvariantCulture);
                var alg = ssl.GetType().GetProperty("CipherAlgorithm");
                var str = ssl.GetType().GetProperty("CipherStrength");
                var kx = ssl.GetType().GetProperty("KeyExchangeAlgorithm");
                return string.Format(CultureInfo.InvariantCulture, "{0} {1}-bit, key exchange {2}",
                    alg != null ? alg.GetValue(ssl, null) : "?", str != null ? str.GetValue(ssl, null) : "?", kx != null ? kx.GetValue(ssl, null) : "?");
            }
            catch { return null; }
        }

        // Read-only access checks: list the container, then read the first KiB of a blob that is already there.
        static async Task PermissionChecks(ProbeResult r, BlobRest blob, RunClock clock, CancellationToken ct)
        {
            Func<string, string> crid = (k) => "plab-check-" + k + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);

            var o = await blob.SendAsync(blob.ListRequest(null, null, 5, false, crid("list")), null, clock, ct, 15000, null).ConfigureAwait(false);
            r.permissions.Add(Check("List blobs", o));
            string next;
            var first = o.Ok ? BlobRest.ParseList(o.BodyText, out next).FirstOrDefault(b => b.size > 0) : null;
            if (first == null)
            {
                var skip = new PermCheck();
                skip.check = "Read blob";
                skip.detail = o.Ok ? "not checked: the container has no blob with data to read" : "not checked because listing failed";
                r.permissions.Add(skip);
                return;
            }
            using (var sink = new StreamSink(false))
            {
                o = await blob.SendAsync(blob.GetBlobRequest(first.name, crid("read"), 0, Math.Min(1024, first.size)), sink, clock, ct, 15000, null).ConfigureAwait(false);
                sink.Complete();
                r.permissions.Add(Check("Read blob (first KiB of " + first.name + ")", o));
            }
        }

        static PermCheck Check(string name, HttpOutcome o)
        {
            var p = new PermCheck();
            p.check = name;
            p.ok = o.Ok;
            p.status = o.Status;
            p.code = o.Code;
            p.ms = Clock.R3(o.T1 - o.T0);
            p.detail = o.Ok ? "HTTP " + o.Status : o.Error;
            return p;
        }

        static void FsProbe(TargetInfo t, ProbeResult r, bool full)
        {
            r.fsPath = t.fsPath;
            r.target = t.fsPath;
            OnPremInfo info = null;
            try { info = OnPremInfo.DescribeWithin(t.fsPath, true, 20000); }
            catch (Exception ex) { r.notes.Add("What the path is could not be read: " + BlobRest.Flatten(ex)); }
            if (info != null)
            {
                if (t.fsInfo != null && t.fsInfo.detail != null && string.Equals(t.fsInfo.path, info.path, StringComparison.OrdinalIgnoreCase)) info.detail = t.fsInfo.detail;
                r.fsInfo = info;
                r.fsKind = info.kindText + (string.IsNullOrEmpty(info.fileSystem) ? "" : " (" + info.fileSystem + ")");
                r.fsFreeBytes = info.freeBytes;
                r.fsTotalBytes = info.totalBytes;
                foreach (var n in info.notes) r.notes.Add(n);
            }
            r.fsExists = Directory.Exists(t.fsPath);
            if (!r.fsExists)
            {
                r.notes.Add("The path does not exist or is not accessible to " + Environment.UserDomainName + "\\" + Environment.UserName + ".");
                return;
            }
            if (r.fsFreeBytes < 0)
            {
                try
                {
                    ulong free, total, totalFree;
                    if (GetDiskFreeSpaceEx(t.fsPath, out free, out total, out totalFree)) { r.fsFreeBytes = (long)free; r.fsTotalBytes = (long)total; }
                }
                catch { }
            }
            if (info != null && (info.kind == "smb" || info.kind == "nfs") && !string.IsNullOrEmpty(info.server))
            {
                // The network path to the file server: name resolution, then TCP connects to its SMB (445) or NFS (2049) port.
                string host = info.server;
                int port = info.kind == "nfs" ? 2049 : 445;
                r.host = host;
                r.port = port;
                try
                {
                    var sw = Stopwatch.StartNew();
                    IPAddress parsed;
                    var addrs = IPAddress.TryParse(host, out parsed) ? new[] { parsed } : Dns.GetHostAddresses(host);
                    r.dnsMs = Clock.R3(sw.Elapsed.TotalMilliseconds);
                    foreach (var a in addrs) r.addresses.Add(a.ToString());
                    var ip = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs[0];
                    r.remoteAddress = ip.ToString();
                    for (int i = 0; i < (full ? 5 : 3); i++)
                    {
                        using (var tc = new TcpClient(ip.AddressFamily))
                        {
                            var s2 = Stopwatch.StartNew();
                            var task = tc.ConnectAsync(ip, port);
                            if (!task.Wait(5000)) { r.notes.Add("TCP " + port + " connect timed out."); break; }
                            r.tcpMs.Add(Clock.R3(s2.Elapsed.TotalMilliseconds));
                            var le = tc.Client.LocalEndPoint as IPEndPoint;
                            if (le != null && r.localAddress == null) r.localAddress = le.Address.ToString();
                        }
                    }
                }
                catch (Exception ex) { r.notes.Add((info.kind == "nfs" ? "NFS" : "SMB") + " server probe failed: " + BlobRest.Flatten(ex)); }
            }
            if (full && info != null) r.fsCounters = OnPremMonitor.Check(info);
            if (!full) return;
            // Read-only access checks: list the folder, then read the first 64 KiB of a file that is already there.
            var pl = new PermCheck();
            pl.check = "List folder";
            var swp = Stopwatch.StartNew();
            string sample = null;
            try
            {
                sample = Directory.EnumerateFiles(t.fsPath).FirstOrDefault(f => new FileInfo(f).Length > 0);
                pl.ok = true;
                pl.detail = "ok";
            }
            catch (Exception ex) { pl.detail = ex.Message; }
            pl.ms = Clock.R3(swp.Elapsed.TotalMilliseconds);
            r.permissions.Add(pl);
            var pr = new PermCheck();
            pr.check = sample == null ? "Read file" : "Read file (first 64 KiB of " + Path.GetFileName(sample) + ")";
            if (sample == null) { pr.detail = pl.ok ? "not checked: the folder has no file with data to read" : "not checked because listing failed"; r.permissions.Add(pr); return; }
            swp.Restart();
            try
            {
                var buf = new byte[64 * 1024];
                using (var fs = new FileStream(sample, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 4096))
                {
                    int n = fs.Read(buf, 0, buf.Length);
                    pr.ok = n > 0;
                    pr.detail = pr.ok ? "ok, " + n + " bytes (may be served from the Windows file cache)" : "no data read";
                }
            }
            catch (Exception ex) { pr.detail = ex.Message; }
            pr.ms = Clock.R3(swp.Elapsed.TotalMilliseconds);
            r.permissions.Add(pr);
        }
    }

    public static class FileTools
    {
        public static string ListDirectory(string path, bool recursive, int max)
        {
            var result = new Dictionary<string, object>();
            var dirs = new List<object>();
            var files = new List<object>();
            if (string.IsNullOrWhiteSpace(path))
            {
                foreach (var d in DriveInfo.GetDrives())
                {
                    try
                    {
                        if (!d.IsReady) continue;
                        var e = new Dictionary<string, object>();
                        e["name"] = d.Name + (string.IsNullOrEmpty(d.VolumeLabel) ? "" : " (" + d.VolumeLabel + ")");
                        e["path"] = d.RootDirectory.FullName;
                        e["kind"] = d.DriveType.ToString();
                        e["free"] = d.AvailableFreeSpace;
                        e["total"] = d.TotalSize;
                        dirs.Add(e);
                    }
                    catch { }
                }
                foreach (var sf in new[] { Environment.SpecialFolder.Desktop, Environment.SpecialFolder.MyDocuments })
                {
                    string p = Environment.GetFolderPath(sf);
                    if (string.IsNullOrEmpty(p)) continue;
                    var e = new Dictionary<string, object>();
                    e["name"] = Path.GetFileName(p);
                    e["path"] = p;
                    e["kind"] = "Folder";
                    dirs.Add(e);
                }
                result["path"] = "";
                result["dirs"] = dirs;
                result["files"] = files;
                return Json.Serialize(result);
            }
            var di = new DirectoryInfo(path);
            if (!di.Exists) throw new DirectoryNotFoundException("Folder not found or not accessible: " + path);
            result["path"] = di.FullName;
            result["parent"] = di.Parent != null ? di.Parent.FullName : "";
            try
            {
                foreach (var sub in di.EnumerateDirectories().OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase).Take(2000))
                {
                    var e = new Dictionary<string, object>();
                    e["name"] = sub.Name;
                    e["path"] = sub.FullName;
                    dirs.Add(e);
                }
            }
            catch (UnauthorizedAccessException) { }
            long total = 0;
            int count = 0;
            bool truncated = false;
            var stack = new Stack<DirectoryInfo>();
            stack.Push(di);
            while (stack.Count > 0)
            {
                var cur = stack.Pop();
                IEnumerable<FileInfo> fis;
                try { fis = cur.EnumerateFiles().ToList(); }
                catch { continue; }
                foreach (var fi in fis.OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase))
                {
                    // the generator's manifest describes the dataset; it is not a test document
                    if (string.Equals(fi.Name, "perflab-manifest.json", StringComparison.OrdinalIgnoreCase)) continue;
                    count++;
                    total += fi.Length;
                    if (files.Count >= max) { truncated = true; continue; }
                    var e = new Dictionary<string, object>();
                    e["name"] = fi.Name;
                    e["path"] = fi.FullName;
                    e["rel"] = fi.FullName.Substring(di.FullName.Length).TrimStart('\\', '/');
                    e["size"] = fi.Length;
                    e["modified"] = Clock.Iso(fi.LastWriteTimeUtc);
                    files.Add(e);
                }
                if (!recursive) break;
                try
                {
                    foreach (var sub in cur.EnumerateDirectories()) stack.Push(sub);
                }
                catch { }
                if (count > 200000) { truncated = true; break; }
            }
            result["dirs"] = dirs;
            result["files"] = files;
            result["fileCount"] = count;
            result["totalBytes"] = total;
            result["truncated"] = truncated;
            return Json.Serialize(result);
        }
    }

    // ---------------- Application test recorder ----------------
    public sealed class RecEvent
    {
        public int seq;
        public int attempt;
        public string type;       // start | ack | written | downloaded | error | retry | note | end
        public string label;
        public string testCase;
        public double t;
        public string utc;
        public string clientUtc;
        public string text;
        public int users;
        public int fileCount;
        public long totalBytes;
    }

    public sealed class BlobEvent
    {
        public int seq;
        public string kind;       // new | modified | deleted
        public string name;
        public long size;
        public string creationTime;
        public string lastModified;
        public string etag;
        public double t;
        public string firstSeenUtc;
        public string contentType;
    }

    public sealed class Recorder
    {
        public string runId;
        public string name;
        public string testCase;
        public string operatorName;
        public string clientLocation;
        public string customer;
        public string application;
        public string notes;
        public int users;
        public RunClock clock;
        public string startUtc;
        public string endUtc;
        public string status = "recording";
        public TargetInfo target;
        public string prefix;
        public int intervalMs;
        public bool watching;
        public int polls;
        public double lastPollMs;
        public double totalPollMs;
        public int baseline;
        public string lastError;
        public ProbeResult probe;
        public string envJson;
        public Dictionary<string, object> azure;
        public readonly List<RecEvent> events = new List<RecEvent>();
        public readonly List<BlobEvent> blobEvents = new List<BlobEvent>();
        readonly object sync = new object();
        int seq, bseq;
        BlobRest blob;
        CancellationTokenSource cts;
        Task loop;
        Dictionary<string, BlobItem> known;

        public void StartWatch(BlobRest b, string pfx, int interval)
        {
            blob = b;
            prefix = pfx ?? "";
            intervalMs = Math.Max(1000, Math.Min(60000, interval));
            watching = true;
            cts = new CancellationTokenSource();
            loop = Task.Run(() => WatchLoop(cts.Token));
        }

        async Task<Dictionary<string, BlobItem>> ListAll(CancellationToken ct)
        {
            var map = new Dictionary<string, BlobItem>(StringComparer.Ordinal);
            string marker = null;
            int pages = 0;
            do
            {
                var o = await blob.SendAsync(blob.ListRequest(prefix, marker, 5000, false, "plab-watch-" + runId + "-" + polls), null, clock, ct, 60000, null).ConfigureAwait(false);
                if (!o.Ok) throw new InvalidOperationException("List Blobs failed: " + o.Error);
                string next;
                foreach (var it in BlobRest.ParseList(o.BodyText, out next)) map[it.name] = it;
                marker = next;
                pages++;
            } while (marker != null && pages < 40);
            return map;
        }

        async Task WatchLoop(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                var sw = Stopwatch.StartNew();
                try
                {
                    var now = await ListAll(ct).ConfigureAwait(false);
                    double seen = clock.Ms();
                    lock (sync)
                    {
                        if (known == null)
                        {
                            known = now;
                            baseline = now.Count;
                        }
                        else
                        {
                            foreach (var kv in now)
                            {
                                BlobItem prev;
                                if (!known.TryGetValue(kv.Key, out prev)) Add("new", kv.Value, seen);
                                else if (prev.etag != kv.Value.etag) Add("modified", kv.Value, seen);
                            }
                            foreach (var kv in known)
                            {
                                if (!now.ContainsKey(kv.Key)) Add("deleted", kv.Value, seen);
                            }
                            known = now;
                        }
                        lastError = null;
                    }
                }
                catch (OperationCanceledException) { break; }
                catch (Exception ex) { lock (sync) lastError = BlobRest.Flatten(ex); }
                lastPollMs = Clock.R3(sw.Elapsed.TotalMilliseconds);
                totalPollMs += lastPollMs;
                polls++;
                try { await Task.Delay(intervalMs, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
            }
        }

        void Add(string kind, BlobItem it, double seen)
        {
            if (blobEvents.Count >= 20000) return;
            var e = new BlobEvent();
            e.seq = ++bseq;
            e.kind = kind;
            e.name = it.name;
            e.size = it.size;
            e.creationTime = it.creationTime;
            e.lastModified = it.lastModified;
            e.etag = it.etag;
            e.t = seen;
            e.firstSeenUtc = clock.IsoAt(seen);
            e.contentType = it.contentType;
            blobEvents.Add(e);
        }

        public RecEvent AddEvent(Dictionary<string, object> d)
        {
            var e = new RecEvent();
            e.t = clock.Ms();
            e.utc = clock.IsoAt(e.t);
            e.type = Json.Str(d, "type", "note");
            e.label = Json.Str(d, "label", e.type);
            e.attempt = Json.Int(d, "attempt", 1);
            e.testCase = Json.Str(d, "testCase", testCase);
            e.clientUtc = Json.Str(d, "clientUtc", null);
            e.text = Json.Str(d, "text", null);
            e.users = Json.Int(d, "users", users);
            e.fileCount = Json.Int(d, "fileCount", 0);
            e.totalBytes = Json.Long(d, "totalBytes", 0);
            lock (sync)
            {
                e.seq = ++seq;
                if (events.Count < 5000) events.Add(e);
            }
            return e;
        }

        public bool RemoveEvent(int s)
        {
            lock (sync) return events.RemoveAll(x => x.seq == s) > 0;
        }

        public async Task StopAsync()
        {
            if (cts != null) cts.Cancel();
            if (loop != null)
            {
                try { await loop.ConfigureAwait(false); }
                catch { }
            }
            watching = false;
            endUtc = clock.IsoAt(clock.Ms());
            status = "stopped";
        }

        public string Snapshot(int sinceEvents, int sinceBlobs)
        {
            var d = new Dictionary<string, object>();
            lock (sync)
            {
                d["active"] = status == "recording";
                d["runId"] = runId;
                d["name"] = name;
                d["testCase"] = testCase;
                d["users"] = users;
                d["startUtc"] = startUtc;
                d["elapsedMs"] = clock.Ms();
                d["watching"] = watching;
                d["prefix"] = prefix;
                d["intervalMs"] = intervalMs;
                d["polls"] = polls;
                d["lastPollMs"] = lastPollMs;
                d["baseline"] = baseline;
                d["lastError"] = lastError;
                d["events"] = events.ToList();
                d["blobEvents"] = blobEvents.Skip(Math.Max(0, sinceBlobs)).ToList();
                d["nextBlobs"] = blobEvents.Count;
            }
            return Json.Serialize(d);
        }

        public Dictionary<string, object> Document()
        {
            var d = new Dictionary<string, object>();
            d["schema"] = "blobperflab.run/1";
            d["tool"] = Engine.ToolName;
            d["toolVersion"] = Engine.Version;
            d["kind"] = "recorder";
            d["runId"] = runId;
            d["name"] = name;
            d["testCase"] = testCase;
            d["mode"] = "recorder";
            d["status"] = "completed";
            d["startUtc"] = startUtc;
            d["endUtc"] = endUtc;
            d["durationMs"] = clock.Ms();
            d["customer"] = customer;
            d["application"] = application;
            d["operator"] = operatorName;
            d["clientLocation"] = clientLocation;
            d["notes"] = notes;
            d["users"] = users;
            d["target"] = target;
            d["azure"] = azure;
            d["environment"] = new RawJson(envJson);
            d["probe"] = probe;
            var w = new Dictionary<string, object>();
            w["enabled"] = blob != null;
            w["prefix"] = prefix;
            w["intervalMs"] = intervalMs;
            w["polls"] = polls;
            w["avgPollMs"] = polls > 0 ? Math.Round(totalPollMs / polls, 1) : 0;
            w["baselineBlobs"] = baseline;
            w["lastError"] = lastError;
            d["watcher"] = w;
            lock (sync)
            {
                d["events"] = events.ToList();
                d["blobEvents"] = blobEvents.ToList();
            }
            return d;
        }
    }
}
