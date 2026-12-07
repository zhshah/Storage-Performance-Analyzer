// Azure Storage Performance Analyzer - Azure Blob Storage REST client (Shared Key, SAS or Entra ID bearer).
// Requests are issued directly against the Blob service REST API so every request, its timing and
// its x-ms-request-id can be recorded; no SDK retry or buffering hides what happened on the wire.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;

namespace BlobPerfLab
{
    // Serializable target description. Secrets live only in Credentials and are never written to disk.
    public sealed class TargetInfo
    {
        public string kind;          // azure | fs
        public string label;
        public string accountName;
        public string container;
        public string endpoint;      // blob endpoint, e.g. https://acct.blob.core.windows.net (or a private endpoint FQDN)
        public string authMode;      // sharedkey | sas | bearer
        public bool bypassProxy;
        public string sasInfo;       // non-secret SAS fields (sp, se, sv, spr, sr) for evidence; the signature is dropped
        public string fsPath;
        public OnPremInfo fsInfo;    // what the on-premises folder is: local disk, SMB or NFS share, its volume and server
        public string configuredUtc;
    }

    public sealed class Credentials
    {
        public string AccountKey;
        public string SasToken;
        public string BearerToken;
        public DateTime BearerExpiresUtc;
    }

    public sealed class BlobItem
    {
        public string name;
        public long size;
        public string lastModified;
        public string creationTime;
        public string etag;
        public string contentType;
        public string md5;
        public string sha256;
    }

    public interface IResponseSink
    {
        Task WriteAsync(byte[] buffer, int count, CancellationToken ct);
    }

    // Receives a download in memory: counts the bytes and optionally hashes them (SHA-256). Nothing is saved.
    public sealed class StreamSink : IResponseSink, IDisposable
    {
        readonly HashAlgorithm hash;
        public long Bytes;
        public string Sha256;

        public StreamSink(bool computeHash)
        {
            if (computeHash) hash = Hashing.NewSha256();
        }

        public Task WriteAsync(byte[] buffer, int count, CancellationToken ct)
        {
            Write(buffer, 0, count);
            return Task.FromResult(0);
        }

        public void Write(byte[] buffer, int offset, int count)
        {
            if (hash != null) hash.TransformBlock(buffer, offset, count, null, 0);
            Bytes += count;
        }

        public void Complete()
        {
            if (hash != null && Sha256 == null)
            {
                hash.TransformFinalBlock(new byte[0], 0, 0);
                Sha256 = Hashing.Hex(hash.Hash);
            }
        }

        public void Dispose()
        {
            if (hash != null) hash.Dispose();
        }
    }

    public sealed class HttpOutcome
    {
        public int Status;
        public string Code;
        public string Error;
        public string RequestId;
        public string Date;
        public string ETag;
        public string LastModified;
        public string CreationTime;
        public string MetaSha256;
        public string ContentMd5;
        public long ContentLength = -1;
        public string BodyText;
        public double T0;
        public double TSent = -1;
        public double THdr = -1;
        public double T1;
        public long Bytes;
        public bool Transient;
        public bool Throttled;
        public bool Cancelled;
        public DateTime SendUtc;
        public DateTime HeadersUtc;

        public bool Ok { get { return Status >= 200 && Status < 300; } }
    }

    public sealed class BlobRest : IDisposable
    {
        public const string ApiVersion = "2023-11-03";
        public static readonly string UserAgent = "AzureStoragePerformanceAnalyzer/" + Engine.Version;

        readonly TargetInfo target;
        readonly Credentials creds;
        readonly byte[] key;
        readonly HttpClient http;
        public readonly string BaseUrl;
        public readonly Uri ServiceUri;
        public readonly string Host;
        public readonly int Port;
        public string ProxyInfo;

        static BlobRest()
        {
            try
            {
                if (ServicePointManager.DefaultConnectionLimit < 1024) ServicePointManager.DefaultConnectionLimit = 1024;
                ServicePointManager.Expect100Continue = false;
                ServicePointManager.UseNagleAlgorithm = false;
                var sp = ServicePointManager.SecurityProtocol;
                // Keep the OS default (0 = SystemDefault) so TLS 1.3 stays available; only add TLS 1.2 to legacy masks.
                if ((int)sp != 0 && (sp & SecurityProtocolType.Tls12) == 0) ServicePointManager.SecurityProtocol = sp | SecurityProtocolType.Tls12;
            }
            catch { }
        }

        public static string ValidateTarget(TargetInfo t, Credentials c)
        {
            if (t == null) return "No Azure target configured.";
            if (string.IsNullOrWhiteSpace(t.accountName) || !Regex.IsMatch(t.accountName, "^[a-z0-9]{3,24}$"))
                return "Storage account name must be 3-24 lowercase letters or digits.";
            if (string.IsNullOrWhiteSpace(t.container) || !Regex.IsMatch(t.container, "^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$"))
                return "Container name must be 3-63 lowercase letters, digits or single hyphens.";
            if (!string.IsNullOrWhiteSpace(t.endpoint))
            {
                Uri u;
                if (!Uri.TryCreate(t.endpoint.Trim(), UriKind.Absolute, out u)) return "Blob endpoint is not a valid absolute URL.";
                if (!string.IsNullOrEmpty(u.Query) || !string.IsNullOrEmpty(u.Fragment)) return "Blob endpoint must not contain a query string; put SAS tokens in the SAS field.";
                if (u.Scheme == "http" && !u.IsLoopback) return "Plain HTTP is only allowed for a local emulator (localhost). Use https.";
                if (u.Scheme != "http" && u.Scheme != "https") return "Blob endpoint must use https.";
            }
            if (t.authMode == "sharedkey")
            {
                if (c == null || string.IsNullOrWhiteSpace(c.AccountKey)) return "Account key is required for Shared Key authorization.";
                try { Convert.FromBase64String(c.AccountKey.Trim()); }
                catch { return "Account key is not valid base64."; }
            }
            else if (t.authMode == "sas")
            {
                if (c == null || string.IsNullOrWhiteSpace(c.SasToken) || c.SasToken.IndexOf("sig=", StringComparison.OrdinalIgnoreCase) < 0)
                    return "SAS token must contain a signature (sig=...).";
            }
            else if (t.authMode == "bearer")
            {
                if (c == null || string.IsNullOrWhiteSpace(c.BearerToken)) return "No Microsoft Entra ID token for https://storage.azure.com/ is available. Sign in with Azure CLI or Az PowerShell first.";
            }
            else return "Unknown authorization mode '" + t.authMode + "'.";
            return null;
        }

        // Non-secret SAS fields kept for the evidence trail (permissions, expiry, version, protocol).
        public static string DescribeSas(string sas)
        {
            if (string.IsNullOrEmpty(sas)) return null;
            var keep = new List<string>();
            foreach (var part in sas.TrimStart('?').Split('&'))
            {
                int eq = part.IndexOf('=');
                if (eq <= 0) continue;
                string k = part.Substring(0, eq).ToLowerInvariant();
                if (k == "sp" || k == "se" || k == "st" || k == "sv" || k == "spr" || k == "sr" || k == "ss" || k == "srt" || k == "skoid" || k == "sktid")
                    keep.Add(k + "=" + Uri.UnescapeDataString(part.Substring(eq + 1)));
            }
            return string.Join("; ", keep.ToArray());
        }

        public BlobRest(TargetInfo t, Credentials c)
        {
            target = t;
            creds = c ?? new Credentials();
            string ep = string.IsNullOrWhiteSpace(t.endpoint) ? ("https://" + t.accountName + ".blob.core.windows.net") : t.endpoint.Trim().TrimEnd('/');
            ServiceUri = new Uri(ep + "/");
            Host = ServiceUri.Host;
            Port = ServiceUri.Port;
            BaseUrl = ep + "/" + t.container;
            if (t.authMode == "sharedkey") key = Convert.FromBase64String(creds.AccountKey.Trim());

            var handler = new HttpClientHandler();
            handler.AllowAutoRedirect = false;
            handler.UseCookies = false;
            handler.AutomaticDecompression = DecompressionMethods.None;
            handler.UseProxy = !t.bypassProxy;
            TrySetProperty(handler, "MaxConnectionsPerServer", 1024);
            http = new HttpClient(handler);
            http.Timeout = Timeout.InfiniteTimeSpan;
            http.DefaultRequestHeaders.ExpectContinue = false;
            ProxyInfo = DetectProxy(ServiceUri, t.bypassProxy);
        }

        static void TrySetProperty(object o, string name, object value)
        {
            try
            {
                var p = o.GetType().GetProperty(name);
                if (p != null && p.CanWrite) p.SetValue(o, value, null);
            }
            catch { }
        }

        public static string DetectProxy(Uri uri, bool bypass)
        {
            if (bypass) return "bypassed (direct connection forced)";
            try
            {
                IWebProxy proxy = null;
                var dp = typeof(HttpClient).GetProperty("DefaultProxy", BindingFlags.Public | BindingFlags.Static);
                if (dp != null) proxy = dp.GetValue(null, null) as IWebProxy;
                if (proxy == null) proxy = WebRequest.DefaultWebProxy;
                if (proxy == null) return "none (direct)";
                if (proxy.IsBypassed(uri)) return "none (direct)";
                Uri p = proxy.GetProxy(uri);
                if (p == null || p.Equals(uri)) return "none (direct)";
                return p.GetLeftPart(UriPartial.Authority);
            }
            catch (Exception ex) { return "unknown (" + ex.GetType().Name + ")"; }
        }

        public static string EncodePath(string name)
        {
            var parts = name.Split('/');
            for (int i = 0; i < parts.Length; i++) parts[i] = Uri.EscapeDataString(parts[i]);
            return string.Join("/", parts);
        }

        public HttpRequestMessage NewRequest(HttpMethod method, string blobName, string query, string clientRequestId)
        {
            return BuildRequest(BaseUrl, method, blobName, query, clientRequestId);
        }

        // Requests outside the configured container: the account itself (container "") or another container such as $logs.
        public HttpRequestMessage NewRequestIn(string container, HttpMethod method, string blobName, string query, string clientRequestId)
        {
            string root = ServiceUri.AbsoluteUri.TrimEnd('/');
            return BuildRequest(string.IsNullOrEmpty(container) ? root + "/" : root + "/" + container, method, blobName, query, clientRequestId);
        }

        HttpRequestMessage BuildRequest(string baseUrl, HttpMethod method, string blobName, string query, string clientRequestId)
        {
            ReadOnly.Storage(method, blobName ?? baseUrl);
            string url = blobName == null ? baseUrl : baseUrl.TrimEnd('/') + "/" + EncodePath(blobName);
            string q = query ?? "";
            if (target.authMode == "sas")
            {
                string sas = creds.SasToken.Trim().TrimStart('?');
                q = q.Length == 0 ? sas : q + "&" + sas;
            }
            if (q.Length > 0) url += "?" + q;
            var req = new HttpRequestMessage(method, new Uri(url));
            req.Headers.TryAddWithoutValidation("x-ms-version", ApiVersion);
            req.Headers.TryAddWithoutValidation("x-ms-date", DateTime.UtcNow.ToString("R", CultureInfo.InvariantCulture));
            if (clientRequestId != null) req.Headers.TryAddWithoutValidation("x-ms-client-request-id", clientRequestId);
            req.Headers.TryAddWithoutValidation("User-Agent", UserAgent);
            return req;
        }

        public void UpdateBearer(string token, DateTime expiresUtc)
        {
            creds.BearerToken = token;
            creds.BearerExpiresUtc = expiresUtc;
        }

        void Authorize(HttpRequestMessage req, long contentLength)
        {
            if (target.authMode == "sharedkey")
            {
                string sts = StringToSign(req, contentLength);
                string sig;
                using (var h = new HMACSHA256(key)) sig = Convert.ToBase64String(h.ComputeHash(Encoding.UTF8.GetBytes(sts)));
                req.Headers.TryAddWithoutValidation("Authorization", "SharedKey " + target.accountName + ":" + sig);
            }
            else if (target.authMode == "bearer")
            {
                req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + creds.BearerToken);
            }
        }

        static string ReqHeader(HttpRequestMessage req, string name)
        {
            IEnumerable<string> v;
            if (req.Headers.TryGetValues(name, out v)) return string.Join(",", v);
            if (req.Content != null && req.Content.Headers.TryGetValues(name, out v)) return string.Join(",", v);
            return "";
        }

        // https://learn.microsoft.com/rest/api/storageservices/authorize-with-shared-key (version 2015-02-21+ rules)
        string StringToSign(HttpRequestMessage req, long contentLength)
        {
            var sb = new StringBuilder(512);
            sb.Append(req.Method.Method.ToUpperInvariant()).Append('\n');
            sb.Append(ReqHeader(req, "Content-Encoding")).Append('\n');
            sb.Append(ReqHeader(req, "Content-Language")).Append('\n');
            sb.Append(contentLength > 0 ? contentLength.ToString(CultureInfo.InvariantCulture) : "").Append('\n');
            string md5 = "";
            if (req.Content != null && req.Content.Headers.ContentMD5 != null) md5 = Convert.ToBase64String(req.Content.Headers.ContentMD5);
            sb.Append(md5).Append('\n');
            string ct = "";
            if (req.Content != null && req.Content.Headers.ContentType != null) ct = req.Content.Headers.ContentType.ToString();
            sb.Append(ct).Append('\n');
            sb.Append('\n'); // Date: empty because x-ms-date is sent
            sb.Append(ReqHeader(req, "If-Modified-Since")).Append('\n');
            sb.Append(ReqHeader(req, "If-Match")).Append('\n');
            sb.Append(ReqHeader(req, "If-None-Match")).Append('\n');
            sb.Append(ReqHeader(req, "If-Unmodified-Since")).Append('\n');
            sb.Append(ReqHeader(req, "Range")).Append('\n');

            var xms = new List<KeyValuePair<string, string>>();
            foreach (var h in req.Headers)
            {
                if (h.Key.StartsWith("x-ms-", StringComparison.OrdinalIgnoreCase))
                    xms.Add(new KeyValuePair<string, string>(h.Key.ToLowerInvariant(), string.Join(",", h.Value).Trim()));
            }
            xms.Sort((a, b) => string.CompareOrdinal(a.Key, b.Key));
            foreach (var kv in xms) sb.Append(kv.Key).Append(':').Append(kv.Value).Append('\n');

            sb.Append('/').Append(target.accountName).Append(req.RequestUri.AbsolutePath);
            string query = req.RequestUri.Query;
            if (!string.IsNullOrEmpty(query))
            {
                var map = new SortedDictionary<string, List<string>>(StringComparer.Ordinal);
                foreach (var part in query.TrimStart('?').Split('&'))
                {
                    if (part.Length == 0) continue;
                    int eq = part.IndexOf('=');
                    string k = Uri.UnescapeDataString(eq < 0 ? part : part.Substring(0, eq)).ToLowerInvariant();
                    string v = eq < 0 ? "" : Uri.UnescapeDataString(part.Substring(eq + 1));
                    List<string> list;
                    if (!map.TryGetValue(k, out list)) { list = new List<string>(); map[k] = list; }
                    list.Add(v);
                }
                foreach (var kv in map)
                {
                    kv.Value.Sort(StringComparer.Ordinal);
                    sb.Append('\n').Append(kv.Key).Append(':').Append(string.Join(",", kv.Value.ToArray()));
                }
            }
            return sb.ToString();
        }

        static string RespHeader(HttpResponseMessage r, string name)
        {
            IEnumerable<string> v;
            if (r.Headers.TryGetValues(name, out v)) return string.Join(",", v);
            if (r.Content != null && r.Content.Headers.TryGetValues(name, out v)) return string.Join(",", v);
            return null;
        }

        public async Task<HttpOutcome> SendAsync(HttpRequestMessage req, IResponseSink sink, RunClock clock, CancellationToken ct, int timeoutMs, Action<long> onDownBytes)
        {
            var o = new HttpOutcome();
            ReadOnly.Storage(req.Method, req.RequestUri.AbsolutePath);
            if (req.Content != null) throw new ReadOnlyException("Blocked a request body to " + req.RequestUri.AbsolutePath + ". " + ReadOnly.Notice);
            Authorize(req, 0);
            HttpResponseMessage resp = null;
            using (var linked = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                if (timeoutMs > 0) linked.CancelAfter(timeoutMs);
                o.SendUtc = Clock.UtcNowPrecise();
                o.T0 = clock.Ms();
                try
                {
                    resp = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, linked.Token).ConfigureAwait(false);
                    o.THdr = clock.Ms();
                    o.HeadersUtc = Clock.UtcNowPrecise();
                    o.Status = (int)resp.StatusCode;
                    o.RequestId = RespHeader(resp, "x-ms-request-id");
                    o.Date = RespHeader(resp, "Date");
                    o.ETag = RespHeader(resp, "ETag");
                    o.LastModified = RespHeader(resp, "Last-Modified");
                    o.CreationTime = RespHeader(resp, "x-ms-creation-time");
                    o.MetaSha256 = RespHeader(resp, "x-ms-meta-sha256");
                    o.ContentMd5 = RespHeader(resp, "Content-MD5");
                    o.Code = RespHeader(resp, "x-ms-error-code");
                    long cl;
                    string cls = RespHeader(resp, "Content-Length");
                    if (cls != null && long.TryParse(cls, NumberStyles.Integer, CultureInfo.InvariantCulture, out cl)) o.ContentLength = cl;

                    if (o.Ok && sink != null)
                    {
                        using (var s = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false))
                        {
                            var buf = new byte[256 * 1024];
                            int n;
                            while ((n = await s.ReadAsync(buf, 0, buf.Length, linked.Token).ConfigureAwait(false)) > 0)
                            {
                                await sink.WriteAsync(buf, n, linked.Token).ConfigureAwait(false);
                                o.Bytes += n;
                                if (onDownBytes != null) onDownBytes(n);
                            }
                        }
                    }
                    else if (req.Method != HttpMethod.Head)
                    {
                        byte[] body = await resp.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                        o.Bytes = body.Length;
                        if (onDownBytes != null && body.Length > 0) onDownBytes(body.Length);
                        o.BodyText = Encoding.UTF8.GetString(body);
                        if (o.BodyText.Length > 0 && o.BodyText[0] == '\uFEFF') o.BodyText = o.BodyText.Substring(1);
                        if (!o.Ok) ParseError(o);
                    }
                    o.T1 = clock.Ms();
                }
                catch (OperationCanceledException)
                {
                    o.T1 = clock.Ms();
                    if (ct.IsCancellationRequested) { o.Cancelled = true; o.Error = "cancelled by operator"; }
                    else { o.Transient = true; o.Error = "client timeout after " + timeoutMs + " ms"; o.Code = "ClientTimeout"; }
                }
                catch (Exception ex)
                {
                    o.T1 = clock.Ms();
                    o.Transient = true;
                    o.Error = Flatten(ex);
                    o.Code = "NetworkError";
                }
                finally
                {
                    if (resp != null) resp.Dispose();
                }
            }
            Outbound.Storage(req.Method.Method, req.RequestUri, o.Status, o.T1 - o.T0);
            if (o.Status == 408 || o.Status == 429 || o.Status == 500 || o.Status == 502 || o.Status == 503 || o.Status == 504) o.Transient = true;
            if (o.Status == 503 || o.Status == 429 || (o.Status == 500 && o.Code == "OperationTimedOut")) o.Throttled = true;
            if (!o.Ok && o.Error == null && o.Status > 0) o.Error = "HTTP " + o.Status + (o.Code != null ? " " + o.Code : "");
            return o;
        }

        static void ParseError(HttpOutcome o)
        {
            if (string.IsNullOrEmpty(o.BodyText)) return;
            try
            {
                var m = Regex.Match(o.BodyText, "<Code>([^<]*)</Code>");
                if (m.Success && o.Code == null) o.Code = m.Groups[1].Value;
                var msg = Regex.Match(o.BodyText, "<Message>([^<]*)</Message>");
                if (msg.Success)
                {
                    string text = msg.Groups[1].Value;
                    int nl = text.IndexOf('\n');
                    if (nl > 0) text = text.Substring(0, nl);
                    o.Error = "HTTP " + o.Status + " " + (o.Code ?? "") + ": " + text.Trim();
                }
            }
            catch { }
        }

        public static string Flatten(Exception ex)
        {
            var parts = new List<string>();
            var e = ex;
            int guard = 0;
            while (e != null && guard++ < 6)
            {
                var agg = e as AggregateException;
                if (agg != null && agg.InnerExceptions.Count > 0) { e = agg.InnerExceptions[0]; continue; }
                if (!parts.Contains(e.Message)) parts.Add(e.Message);
                e = e.InnerException;
            }
            return string.Join(" -> ", parts.ToArray());
        }

        // ---------------- Operations (read-only: Get Blob, Get Blob Properties, List Blobs, Get Blob Service Properties) ----------------
        public HttpRequestMessage GetBlobRequest(string name, string crid, long offset, long count)
        {
            var req = NewRequest(HttpMethod.Get, name, null, crid);
            if (count > 0)
                req.Headers.TryAddWithoutValidation("x-ms-range", "bytes=" + offset.ToString(CultureInfo.InvariantCulture) + "-" + (offset + count - 1).ToString(CultureInfo.InvariantCulture));
            return req;
        }

        public HttpRequestMessage HeadBlobRequest(string name, string crid)
        {
            return NewRequest(HttpMethod.Head, name, null, crid);
        }

        public HttpRequestMessage ListRequest(string prefix, string marker, int max, bool includeMetadata, string crid)
        {
            return ListRequestIn(null, prefix, null, marker, max, includeMetadata, crid);
        }

        // container null = the configured container. A delimiter ("/") also returns the virtual folders (BlobPrefix).
        public HttpRequestMessage ListRequestIn(string container, string prefix, string delimiter, string marker, int max, bool includeMetadata, string crid)
        {
            var q = new StringBuilder("restype=container&comp=list&maxresults=" + max.ToString(CultureInfo.InvariantCulture));
            if (!string.IsNullOrEmpty(prefix)) q.Append("&prefix=").Append(Uri.EscapeDataString(prefix));
            if (!string.IsNullOrEmpty(delimiter)) q.Append("&delimiter=").Append(Uri.EscapeDataString(delimiter));
            if (!string.IsNullOrEmpty(marker)) q.Append("&marker=").Append(Uri.EscapeDataString(marker));
            if (includeMetadata) q.Append("&include=metadata");
            return container == null ? NewRequest(HttpMethod.Get, null, q.ToString(), crid) : NewRequestIn(container, HttpMethod.Get, null, q.ToString(), crid);
        }

        // ---------------- Storage Analytics (classic) logging: the setting is read, never changed ----------------
        public HttpRequestMessage ServicePropertiesRequest(string crid)
        {
            return NewRequestIn("", HttpMethod.Get, null, "restype=service&comp=properties", crid);
        }

        public static Dictionary<string, object> ParseLogging(string xml)
        {
            var d = new Dictionary<string, object>();
            var lg = LoadXml(xml).SelectSingleNode("/StorageServiceProperties/Logging");
            if (lg == null) { d["enabled"] = false; d["present"] = false; return d; }
            bool r = IsTrue(lg, "Read"), w = IsTrue(lg, "Write"), del = IsTrue(lg, "Delete");
            d["present"] = true;
            d["version"] = Inner(lg, "Version");
            d["read"] = r;
            d["write"] = w;
            d["delete"] = del;
            d["enabled"] = r || w || del;
            var rp = lg["RetentionPolicy"];
            bool rpe = rp != null && IsTrue(rp, "Enabled");
            d["retentionEnabled"] = rpe;
            int days;
            if (rpe && rp["Days"] != null && int.TryParse(rp["Days"].InnerText, NumberStyles.Integer, CultureInfo.InvariantCulture, out days)) d["retentionDays"] = days;
            return d;
        }

        static bool IsTrue(XmlNode parent, string name)
        {
            var n = parent[name];
            return n != null && string.Equals(n.InnerText.Trim(), "true", StringComparison.OrdinalIgnoreCase);
        }

        static XmlDocument LoadXml(string xml)
        {
            xml = (xml ?? "").TrimStart('\uFEFF', ' ', '\t', '\r', '\n');
            var settings = new XmlReaderSettings();
            settings.DtdProcessing = DtdProcessing.Prohibit;
            settings.XmlResolver = null;
            var doc = new XmlDocument();
            doc.XmlResolver = null;
            using (var sr = new StringReader(xml))
            using (var xr = XmlReader.Create(sr, settings)) doc.Load(xr);
            return doc;
        }

        // Names with characters that are invalid in XML come back URL-encoded with Encoded="true".
        static string NameText(XmlNode n)
        {
            if (n == null) return "";
            var enc = n.Attributes != null ? n.Attributes["Encoded"] : null;
            if (enc != null && string.Equals(enc.Value, "true", StringComparison.OrdinalIgnoreCase))
            {
                try { return Uri.UnescapeDataString(n.InnerText); }
                catch { }
            }
            return n.InnerText;
        }

        public static List<BlobItem> ParseList(string xml, out string nextMarker)
        {
            return ParseList(xml, out nextMarker, null, null);
        }

        // prefixes (optional) receives the virtual folders of a delimiter listing; meta (optional) every metadata pair per blob name.
        public static List<BlobItem> ParseList(string xml, out string nextMarker, List<string> prefixes, Dictionary<string, Dictionary<string, string>> meta)
        {
            nextMarker = null;
            var items = new List<BlobItem>();
            var doc = LoadXml(xml);
            if (prefixes != null)
            {
                var pn = doc.SelectNodes("/EnumerationResults/Blobs/BlobPrefix");
                if (pn != null) foreach (XmlNode bp in pn) prefixes.Add(NameText(bp["Name"]));
            }
            var nodes = doc.SelectNodes("/EnumerationResults/Blobs/Blob");
            if (nodes != null)
            {
                foreach (XmlNode b in nodes)
                {
                    var it = new BlobItem();
                    it.name = NameText(b["Name"]);
                    var p = b["Properties"];
                    if (p != null)
                    {
                        long len;
                        var lenNode = p["Content-Length"];
                        if (lenNode != null && long.TryParse(lenNode.InnerText, NumberStyles.Integer, CultureInfo.InvariantCulture, out len)) it.size = len;
                        it.lastModified = Inner(p, "Last-Modified");
                        it.creationTime = Inner(p, "Creation-Time");
                        it.etag = Inner(p, "Etag");
                        it.contentType = Inner(p, "Content-Type");
                        it.md5 = Inner(p, "Content-MD5");
                    }
                    var md = b["Metadata"];
                    if (md != null)
                    {
                        Dictionary<string, string> all = null;
                        if (meta != null) { all = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase); meta[it.name] = all; }
                        foreach (XmlNode m in md.ChildNodes)
                        {
                            if (m.NodeType != XmlNodeType.Element) continue;
                            if (string.Equals(m.Name, "sha256", StringComparison.OrdinalIgnoreCase)) it.sha256 = m.InnerText;
                            if (all != null) all[m.Name] = m.InnerText;
                        }
                    }
                    items.Add(it);
                }
            }
            var nm = doc.SelectSingleNode("/EnumerationResults/NextMarker");
            if (nm != null && !string.IsNullOrEmpty(nm.InnerText)) nextMarker = nm.InnerText;
            return items;
        }

        static string Inner(XmlNode parent, string name)
        {
            var n = parent[name];
            return n == null || string.IsNullOrEmpty(n.InnerText) ? null : n.InnerText;
        }

        public void Dispose()
        {
            http.Dispose();
        }
    }

    // One line of a Storage Analytics (classic) log blob, format 1.0 / 2.0:
    // https://learn.microsoft.com/rest/api/storageservices/storage-analytics-log-format
    // Rows use the StorageBlobLogs column names so the reports treat both sources alike.
    public static class ClassicLog
    {
        public static readonly string[] Columns =
        {
            "TimeGenerated", "RequestStartTime", "OperationName", "StatusCode", "StatusText", "DurationMs", "ServerLatencyMs",
            "RequestHeaderSize", "RequestBodySize", "ResponseHeaderSize", "ResponseBodySize", "ClientRequestId", "CorrelationId",
            "CallerIpAddress", "AuthenticationType", "TlsVersion", "Protocol", "UserAgentHeader", "ObjectKey", "MetricResponseType", "LogVersion"
        };

        // Fields are ';'-separated; values that may contain ';' are enclosed in double quotes (inner quotes appear as &quot;).
        public static List<string> Split(string line)
        {
            var fields = new List<string>(40);
            var sb = new StringBuilder(64);
            bool quoted = false;
            foreach (char ch in line)
            {
                if (ch == '"') { quoted = !quoted; continue; }
                if (ch == ';' && !quoted) { fields.Add(sb.ToString()); sb.Length = 0; continue; }
                sb.Append(ch);
            }
            fields.Add(sb.ToString());
            return fields;
        }

        static long Num(string s)
        {
            long v;
            return long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : 0;
        }

        // TimeGenerated is set to request-start-time + end-to-end latency, the completion time, to match how
        // StorageBlobLogs.TimeGenerated behaves; RequestStartTime keeps the logged start.
        public static object[] ToRow(string line, out DateTime start, out string clientRequestId)
        {
            start = DateTime.MinValue;
            clientRequestId = null;
            if (string.IsNullOrWhiteSpace(line)) return null;
            var f = Split(line.TrimEnd('\r'));
            if (f.Count < 30 || (f[0] != "1.0" && f[0] != "2.0")) return null;
            if (!DateTime.TryParse(f[1], CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out start)) return null;
            long e2e = Num(f[5]), srv = Num(f[6]);
            string status = f[3];
            string url = f[11];
            clientRequestId = f[29].Replace("&quot;", "\"");
            var row = new object[Columns.Length];
            row[0] = start.AddTicks(e2e * TimeSpan.TicksPerMillisecond).ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", CultureInfo.InvariantCulture);
            row[1] = start.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", CultureInfo.InvariantCulture);
            row[2] = f[2];
            row[3] = f[4];
            row[4] = status;
            row[5] = e2e;
            row[6] = srv;
            row[7] = Num(f[17]);
            row[8] = Num(f[18]);
            row[9] = Num(f[19]);
            row[10] = Num(f[20]);
            row[11] = clientRequestId;
            row[12] = f[13];
            row[13] = f[15];
            row[14] = f[7];
            row[15] = "";
            row[16] = url.StartsWith("https:", StringComparison.OrdinalIgnoreCase) ? "HTTPS" : (url.StartsWith("http:", StringComparison.OrdinalIgnoreCase) ? "HTTP" : "");
            row[17] = f[27].Replace("&quot;", "\"");
            row[18] = f[12];
            row[19] = status.EndsWith("Success", StringComparison.Ordinal) ? "Success" : status;
            row[20] = f[0];
            return row;
        }
    }
}
