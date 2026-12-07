// Azure Storage Performance Analyzer - on-premises storage. What a folder path is (a local disk, an SMB share, an NFS
// share or another network file system), the Windows performance counters for it (PDH: the API behind Performance
// Monitor, read with English counter names so any display language works), and the file-change notifications of a
// folder an application works in. Everything here only reads: volume information, counters and change notifications.
// Nothing is written to the storage. Written for C# 5 (Windows PowerShell 5.1) and C# 7+ (PowerShell 7).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace BlobPerfLab
{
    // A folder on on-premises storage, as the tool found it. kind: local | smb | nfs | network | removable | other.
    public sealed class OnPremInfo
    {
        public string path;
        public string kind;
        public string kindText;
        public string provider;          // the Windows network provider of a network path (Microsoft Windows Network = SMB)
        public string root;              // D:\ or \\server\share
        public string unc;               // \\server\share of a network path or a mapped drive
        public string server;
        public string share;
        public string drive;             // D: (local or mapped)
        public string mount;             // the folder a volume is mounted in (D:\Mounts\Data\), when it is not a drive root
        public string volumeDevice;      // HarddiskVolume5: how counters name a volume without a drive letter
        public List<int> disks;          // the physical disk number(s) the volume lies on
        public string fileSystem;        // NTFS, ReFS, FAT32, exFAT, CSVFS, NFS...
        public string volumeLabel;
        public long totalBytes = -1;
        public long freeBytes = -1;
        public string logicalInstance;   // LogicalDisk counter instance (D:)
        public string physicalInstance;  // PhysicalDisk counter instance (1 D:), found when the counters are read
        public string smbInstance;       // SMB Client Shares counter instance, found when the counters are read
        public string nicName;           // the network adapter that reaches the server
        public string nicDescription;
        public string nicInstance;       // its Network Interface counter instance name
        public long nicSpeedBps;
        public string localAddress;
        public string remoteAddress;
        public int port;
        public double connectMs = -1;    // one TCP connect to the file server's SMB or NFS port: a network round trip
        public RawJson detail;           // from the PowerShell host: disk model, bus and media, cluster size, SMB client settings
        public string describedUtc;
        public List<string> notes = new List<string>();

        public bool Network() { return kind == "smb" || kind == "nfs" || kind == "network"; }

        // For a sentence: "local disk", "SMB share", ...
        public string Noun()
        {
            return kind == "local" ? "local disk" : kind == "smb" ? "SMB share" : kind == "nfs" ? "NFS share" : kind == "network" ? "network share" : kind == "removable" ? "removable drive" : "drive";
        }

        [DllImport("mpr.dll", CharSet = CharSet.Unicode)]
        static extern int WNetGetResourceInformationW(NetResource resource, IntPtr buffer, ref int size, out IntPtr system);

        [DllImport("mpr.dll", CharSet = CharSet.Unicode)]
        static extern int WNetGetConnectionW(string localName, StringBuilder remoteName, ref int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetVolumeInformationW(string root, StringBuilder volumeName, int volumeNameSize, out uint serial, out uint maxComponent, out uint flags, StringBuilder fsName, int fsNameSize);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetDiskFreeSpaceEx(string directory, out ulong freeAvailable, out ulong total, out ulong totalFree);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetVolumePathNameW(string fileName, StringBuilder volumePath, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetVolumeNameForVolumeMountPointW(string mountPoint, StringBuilder volumeName, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern int QueryDosDeviceW(string device, StringBuilder target, int length);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool DeviceIoControl(Microsoft.Win32.SafeHandles.SafeFileHandle device, uint code, IntPtr input, int inputSize, byte[] output, int outputSize, out int returned, IntPtr overlapped);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        sealed class NetResource
        {
            public int dwScope;
            public int dwType;
            public int dwDisplayType;
            public int dwUsage;
            public string lpLocalName;
            public string lpRemoteName;
            public string lpComment;
            public string lpProvider;
        }

        // Reads what the path is; network calls are bounded (provider lookup, one TCP connect of at most 3 s).
        // A bare drive ("D:") is its root: to Windows "D:" alone is the current folder on that drive.
        static string FullPath(string p)
        {
            if (p.Length == 2 && p[1] == ':' && char.IsLetter(p[0])) p += "\\";
            return Path.GetFullPath(p);
        }

        public static OnPremInfo Describe(string rawPath, bool network)
        {
            var i = new OnPremInfo();
            string p = (rawPath ?? "").Trim();
            if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) p = @"\\" + p.Substring(8);
            else if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) p = p.Substring(4);
            if (p.StartsWith(@"\\.\", StringComparison.Ordinal)) throw new ArgumentException("Enter a folder path: a device path is not a folder.");
            if (p.Length == 0) throw new ArgumentException("Enter a folder path (local, mapped drive or UNC share).");
            i.path = FullPath(p);
            i.describedUtc = Clock.Iso(DateTime.UtcNow);
            if (i.path.StartsWith(@"\\", StringComparison.Ordinal))
            {
                var parts = i.path.Substring(2).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length < 2) throw new ArgumentException(@"A network path needs a server and a share: \\server\share\folder.");
                i.server = parts[0];
                i.share = parts[1];
                i.unc = @"\\" + parts[0] + @"\" + parts[1];
                i.root = i.unc;
                i.provider = Provider(i.unc);
                Classify(i);
            }
            else
            {
                i.root = Path.GetPathRoot(i.path);
                i.drive = i.root.Length >= 2 && i.root[1] == ':' ? char.ToUpperInvariant(i.root[0]) + ":" : null;
                DriveType dt = DriveType.Unknown;
                try { dt = new DriveInfo(i.root).DriveType; }
                catch { }
                if (dt == DriveType.Network)
                {
                    i.unc = i.drive != null ? MappedUnc(i.drive) : null;
                    if (i.unc != null)
                    {
                        var parts = i.unc.Substring(2).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
                        if (parts.Length >= 2) { i.server = parts[0]; i.share = parts[1]; }
                        i.provider = Provider(i.unc);
                    }
                    else i.notes.Add("Mapped network drive " + i.drive + ": the share behind it could not be read.");
                    Classify(i);
                    if (i.unc != null) i.kindText += " (mapped as " + i.drive + ")";
                }
                else if (dt == DriveType.Fixed) { i.kind = "local"; i.kindText = "Local disk"; }
                else if (dt == DriveType.Removable) { i.kind = "removable"; i.kindText = "Removable drive"; }
                else { i.kind = "other"; i.kindText = (dt == DriveType.CDRom ? "Optical" : dt == DriveType.Ram ? "RAM" : "Unknown") + " drive"; }
                if (i.kind == "local" || i.kind == "removable") Volume(i);
            }
            try
            {
                var vn = new StringBuilder(261);
                var fsn = new StringBuilder(261);
                uint serial, maxc, flags;
                string vroot = i.root.EndsWith(@"\", StringComparison.Ordinal) ? i.root : i.root + @"\";
                if (GetVolumeInformationW(vroot, vn, vn.Capacity, out serial, out maxc, out flags, fsn, fsn.Capacity))
                {
                    i.fileSystem = fsn.ToString();
                    i.volumeLabel = vn.ToString();
                }
            }
            catch { }
            try
            {
                ulong free, total, totalFree;
                if (GetDiskFreeSpaceEx(i.path, out free, out total, out totalFree)) { i.freeBytes = (long)free; i.totalBytes = (long)total; }
            }
            catch { }
            if (network && i.Network()) Reach(i);
            return i;
        }

        // The volume of a local folder: a drive root or a folder another volume is mounted in (D:\Mounts\Data), the device
        // name counters use for it, and the disk(s) it lies on (IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS on a handle opened
        // without any access right, which needs no administrator rights).
        static void Volume(OnPremInfo i)
        {
            string vp = null;
            try
            {
                var sb = new StringBuilder(1024);
                if (GetVolumePathNameW(i.path, sb, sb.Capacity)) vp = sb.ToString();
            }
            catch { }
            if (vp != null)
            {
                if (!vp.EndsWith(@"\", StringComparison.Ordinal)) vp += @"\";
                if (!string.Equals(vp, i.root, StringComparison.OrdinalIgnoreCase)) { i.mount = vp; i.root = vp; }
            }
            i.logicalInstance = i.mount != null ? i.mount.TrimEnd('\\') : i.drive;
            string guid = null;
            try
            {
                var sb = new StringBuilder(260);
                if (GetVolumeNameForVolumeMountPointW(i.root, sb, sb.Capacity) && sb.ToString().StartsWith(@"\\?\", StringComparison.Ordinal))
                    guid = sb.ToString().TrimEnd('\\');
            }
            catch { }
            if (guid != null)
            {
                try
                {
                    var sb = new StringBuilder(1024);
                    if (QueryDosDeviceW(guid.Substring(4), sb, sb.Capacity) > 0)
                    {
                        string dev = sb.ToString().Split('\0')[0];
                        int k = dev.LastIndexOf('\\');
                        if (k >= 0 && k < dev.Length - 1) i.volumeDevice = dev.Substring(k + 1);
                    }
                }
                catch { }
            }
            string open = guid ?? (i.drive != null ? @"\\.\" + i.drive : null);
            if (open == null) return;
            try
            {
                using (var h = CreateFileW(open, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
                {
                    if (h.IsInvalid) return;
                    var buf = new byte[8 + 24 * 32];
                    int got;
                    if (!DeviceIoControl(h, 0x00560000, IntPtr.Zero, 0, buf, buf.Length, out got, IntPtr.Zero) || got < 8) return;
                    int n = BitConverter.ToInt32(buf, 0);
                    var disks = new List<int>();
                    for (int k = 0; k < n && 8 + k * 24 + 4 <= got; k++)
                    {
                        int d = BitConverter.ToInt32(buf, 8 + k * 24);
                        if (!disks.Contains(d)) disks.Add(d);
                    }
                    if (disks.Count > 0) i.disks = disks;
                    if (disks.Count > 1) i.notes.Add("The volume spans " + disks.Count + " disks (" + string.Join(", ", disks.Select(d => d.ToString(CultureInfo.InvariantCulture)).ToArray()) + "); the disk counters are read for disk " + disks[0] + ".");
                }
            }
            catch { }
        }

        // Describe with a time limit: Windows calls on a share whose server does not answer can block for a long time.
        public static OnPremInfo DescribeWithin(string rawPath, bool network, int timeoutMs)
        {
            var task = Task.Run(() => Describe(rawPath, network));
            try
            {
                if (task.Wait(timeoutMs)) return task.Result;
            }
            catch (AggregateException ex) { throw ex.InnerException ?? ex; }
            var i = new OnPremInfo();
            i.path = FullPath(rawPath.Trim());
            i.describedUtc = Clock.Iso(DateTime.UtcNow);
            if (i.path.StartsWith(@"\\", StringComparison.Ordinal))
            {
                var parts = i.path.Substring(2).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length >= 2) { i.server = parts[0]; i.share = parts[1]; i.unc = @"\\" + parts[0] + @"\" + parts[1]; i.root = i.unc; }
                i.kind = "smb";
                i.kindText = "SMB share";
            }
            else
            {
                i.root = Path.GetPathRoot(i.path);
                i.drive = i.root.Length >= 2 && i.root[1] == ':' ? char.ToUpperInvariant(i.root[0]) + ":" : null;
                i.kind = "other";
                i.kindText = "Drive";
            }
            i.notes.Add("The path did not answer within " + (timeoutMs / 1000) + " s, so what it is was not checked; Windows may still be trying to reach the server.");
            return i;
        }

        static void Classify(OnPremInfo i)
        {
            string pv = i.provider ?? "";
            if (pv.IndexOf("NFS", StringComparison.OrdinalIgnoreCase) >= 0) { i.kind = "nfs"; i.kindText = "NFS share"; }
            else if (pv.Length == 0 || pv.IndexOf("Microsoft Windows Network", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                i.kind = "smb";
                i.kindText = "SMB share";
                if (pv.Length == 0) i.notes.Add("Windows did not name the network provider of this path; it is treated as an SMB share.");
            }
            else { i.kind = "network"; i.kindText = "Network share (" + pv + ")"; }
        }

        // The Windows network provider of a UNC path: "Microsoft Windows Network" (SMB), "NFS Network", ...
        static string Provider(string unc)
        {
            try
            {
                var nr = new NetResource();
                nr.dwType = 1; // RESOURCETYPE_DISK
                nr.lpRemoteName = unc;
                int size = 4096;
                for (int attempt = 0; attempt < 2; attempt++)
                {
                    IntPtr buf = Marshal.AllocHGlobal(size);
                    try
                    {
                        IntPtr sys;
                        int rc = WNetGetResourceInformationW(nr, buf, ref size, out sys);
                        if (rc == 0)
                        {
                            var o = (NetResource)Marshal.PtrToStructure(buf, typeof(NetResource));
                            return string.IsNullOrEmpty(o.lpProvider) ? null : o.lpProvider;
                        }
                        if (rc != 234) return null; // ERROR_MORE_DATA: try again with the size Windows asked for
                    }
                    finally { Marshal.FreeHGlobal(buf); }
                }
            }
            catch { }
            return null;
        }

        static string MappedUnc(string drive)
        {
            try
            {
                var sb = new StringBuilder(1024);
                int len = sb.Capacity;
                if (WNetGetConnectionW(drive, sb, ref len) == 0 && sb.ToString().StartsWith(@"\\", StringComparison.Ordinal)) return sb.ToString().TrimEnd('\\');
            }
            catch { }
            return null;
        }

        // Which network adapter reaches the server: the route Windows picks (a UDP "connect", which sends nothing), and for
        // SMB and NFS one timed TCP connect to the server's port (445 or 2049), which also shows whether the port answers.
        static void Reach(OnPremInfo i)
        {
            if (string.IsNullOrEmpty(i.server)) return;
            bool known = i.kind == "smb" || i.kind == "nfs";
            IPAddress ip = null;
            try
            {
                IPAddress[] addrs = IPAddress.TryParse(i.server, out ip) ? new[] { ip } : Dns.GetHostAddresses(i.server);
                ip = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs.FirstOrDefault();
            }
            catch (Exception ex)
            {
                ip = null;
                if (known) i.notes.Add("The name " + i.server + " could not be resolved (" + BlobRest.Flatten(ex) + "), so the network adapter that reaches it is not known.");
            }
            if (ip == null) return;
            i.remoteAddress = ip.ToString();
            int port = i.kind == "nfs" ? 2049 : 445;
            IPAddress local = null;
            try
            {
                using (var s = new Socket(ip.AddressFamily, SocketType.Dgram, ProtocolType.Udp))
                {
                    s.Connect(ip, port);
                    var le = s.LocalEndPoint as IPEndPoint;
                    if (le != null) local = le.Address;
                }
            }
            catch { }
            if (known)
            {
                i.port = port;
                try
                {
                    using (var tc = new TcpClient(ip.AddressFamily))
                    {
                        var sw = Stopwatch.StartNew();
                        var task = tc.ConnectAsync(ip, port);
                        if (task.Wait(3000) && tc.Connected)
                        {
                            i.connectMs = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                            var le = tc.Client.LocalEndPoint as IPEndPoint;
                            if (le != null) local = le.Address;
                        }
                        else i.notes.Add("TCP port " + port + " of " + i.server + " did not answer within 3 s.");
                    }
                }
                catch (Exception ex) { i.notes.Add("TCP port " + port + " of " + i.server + " could not be reached: " + BlobRest.Flatten(ex)); }
            }
            if (local == null) return;
            i.localAddress = local.ToString();
            if (IPAddress.IsLoopback(local))
            {
                i.notes.Add("The share is on this computer (loopback), so no network adapter carries its traffic.");
                return;
            }
            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (!ua.Address.Equals(local)) continue;
                        i.nicName = ni.Name;
                        i.nicDescription = ni.Description;
                        i.nicSpeedBps = ni.Speed;
                        i.nicInstance = PdhName(ni.Description);
                        return;
                    }
                }
            }
            catch { }
        }

        // Performance counters name a network adapter after its description, with ( ) # / \ replaced.
        public static string PdhName(string description)
        {
            return (description ?? "").Replace('(', '[').Replace(')', ']').Replace('#', '_').Replace('/', '_').Replace('\\', '_');
        }
    }

    // One recorded counter (or file-event rate). unit: /s (per second), B/s, s (seconds), % , n (a count or length),
    // MB, bps (bits per second).
    public sealed class CounterDef
    {
        public string id;
        public string group;      // volume | disk | smb | nic | tcp | cache | system | files
        public string set;
        public string counter;
        public string instance;   // the instance read; null while it is not found (a share not yet connected)
        public string unit;
        internal string path;
        internal bool wildcard;
        internal IntPtr handle;
    }

    // Windows performance counters through PDH. Reading counters of the local computer needs no administrator rights.
    sealed class PdhQuery : IDisposable
    {
        const uint FmtDouble = 0x00000200, FmtNoCap100 = 0x00008000, MoreData = 0x800007D2;

        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        static extern uint PdhOpenQueryW(string source, IntPtr user, out IntPtr query);

        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);

        [DllImport("pdh.dll")]
        static extern uint PdhCollectQueryData(IntPtr query);

        [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
        static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint bytes, out uint count, IntPtr buffer);

        [DllImport("pdh.dll")]
        static extern uint PdhGetFormattedCounterValue(IntPtr counter, uint format, IntPtr type, out PdhValue value);

        [DllImport("pdh.dll")]
        static extern uint PdhCloseQuery(IntPtr query);

        [StructLayout(LayoutKind.Explicit)]
        struct PdhValue
        {
            [FieldOffset(0)] public uint status;
            [FieldOffset(8)] public double value;
        }

        IntPtr q;

        public PdhQuery()
        {
            uint s = PdhOpenQueryW(null, IntPtr.Zero, out q);
            if (s != 0) throw new InvalidOperationException("PdhOpenQuery failed (0x" + s.ToString("X8", CultureInfo.InvariantCulture) + ")");
        }

        public uint Add(string path, out IntPtr counter)
        {
            return PdhAddEnglishCounterW(q, path, IntPtr.Zero, out counter);
        }

        public uint Collect() { return PdhCollectQueryData(q); }

        public double One(IntPtr counter)
        {
            PdhValue v;
            if (PdhGetFormattedCounterValue(counter, FmtDouble | FmtNoCap100, IntPtr.Zero, out v) != 0) return double.NaN;
            return v.status <= 1 ? v.value : double.NaN;
        }

        // Every instance of a wildcard counter: name -> value (PDH_FMT_COUNTERVALUE_ITEM_W is 24 bytes on 32 and 64 bits:
        // the name pointer at 0, the status at 8 and the value at 16).
        public Dictionary<string, double> All(IntPtr counter)
        {
            var d = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
            uint size = 0, count;
            if (PdhGetFormattedCounterArrayW(counter, FmtDouble | FmtNoCap100, ref size, out count, IntPtr.Zero) != MoreData || size == 0) return d;
            IntPtr buf = Marshal.AllocHGlobal((int)size);
            try
            {
                if (PdhGetFormattedCounterArrayW(counter, FmtDouble | FmtNoCap100, ref size, out count, buf) != 0) return d;
                for (int k = 0; k < count; k++)
                {
                    string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buf, k * 24)) ?? "";
                    int st = Marshal.ReadInt32(buf, k * 24 + 8);
                    if (st == 0 || st == 1) d[name] = BitConverter.Int64BitsToDouble(Marshal.ReadInt64(buf, k * 24 + 16));
                }
            }
            finally { Marshal.FreeHGlobal(buf); }
            return d;
        }

        public void Dispose()
        {
            if (q != IntPtr.Zero) { PdhCloseQuery(q); q = IntPtr.Zero; }
        }
    }

    // File-change notifications of a folder and its sub-folders (FileSystemWatcher): files created, changed, renamed
    // and deleted, as the storage tells Windows. Reads are not notified. No file is opened or read for an event (that
    // would add requests to the storage under test), so directories are told apart from files by their names: a folder
    // is above another event (only a name without an extension the watcher has not met is checked, once), and its own
    // "changed" notifications (a new or removed entry) are left out.
    // Temporary files (~$x, x.tmp, .~lock.x, x.swp, x~) are counted on their own; an application's "save via a
    // temporary file" (write tmp, rename over the document) counts as a change of the document. A change is new content
    // (size or last-write time); a change of attributes alone is not counted.
    sealed class FileWatch : IDisposable
    {
        public sealed class Evt
        {
            public long seq;
            public double t;
            public string k;      // new | change | rename | delete
            public string p;      // path relative to the watched folder
            public string o;      // old path of a rename
            public bool tmp;
        }

        const int MaxEvents = 20000;
        readonly FileSystemWatcher w;
        readonly RunClock clock;
        readonly string root;
        readonly string skip;
        readonly object sync = new object();
        readonly long[] total = new long[5];   // new, change, rename, delete, temporary
        readonly long[] tick = new long[5];
        readonly Dictionary<string, double> lastChange = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, double> episode = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, double> created = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        readonly Dictionary<string, double> gone = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        readonly HashSet<string> dirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        readonly List<Evt> events = new List<Evt>();
        long seq, rawChanges, dirChanges, overflow, kept;
        public string status;
        public string error;

        public FileWatch(string path, RunClock clock)
        {
            this.clock = clock;
            root = Path.GetFullPath(path).TrimEnd('\\') + "\\";
            skip = ReadOnly.DataRoot;
            dirs.Add("");
            try
            {
                // a drive's root keeps its backslash: "D:" alone would be the current folder on drive D
                w = new FileSystemWatcher(root.Length == 3 && root[1] == ':' ? root : root.TrimEnd('\\'));
                w.IncludeSubdirectories = true;
                w.InternalBufferSize = 65536;
                // Content and names only: Windows also reports an attribute change for a file the next time it is
                // opened after a write (it updates the folder's copy of the file's details then), which would count
                // a file that is only read as changed again.
                w.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size;
                w.Created += delegate (object s, FileSystemEventArgs e) { On("new", e.FullPath, null); };
                w.Changed += delegate (object s, FileSystemEventArgs e) { On("change", e.FullPath, null); };
                w.Deleted += delegate (object s, FileSystemEventArgs e) { On("delete", e.FullPath, null); };
                w.Renamed += delegate (object s, RenamedEventArgs e) { On("rename", e.FullPath, e.OldFullPath); };
                w.Error += delegate (object s, ErrorEventArgs e)
                {
                    var ex = e.GetException();
                    lock (sync)
                    {
                        if (ex is InternalBufferOverflowException) overflow++;
                        else error = ex != null ? ex.Message : "unknown error";
                    }
                };
                w.EnableRaisingEvents = true;
                status = "watching";
            }
            catch (Exception ex)
            {
                status = "unavailable";
                error = "Windows cannot watch this folder for changes (" + BlobRest.Flatten(ex) + "); file counts are not available, the counters still are.";
                if (w != null) { try { w.Dispose(); } catch { } w = null; }
            }
        }

        public static bool IsTemp(string name)
        {
            string n = Path.GetFileName(name ?? "") ?? "";
            if (n.Length == 0) return false;
            string l = n.ToLowerInvariant();
            return l.StartsWith("~$", StringComparison.Ordinal) || l.StartsWith(".~lock.", StringComparison.Ordinal) || l.EndsWith(".tmp", StringComparison.Ordinal)
                || l.EndsWith(".temp", StringComparison.Ordinal) || l.EndsWith(".swp", StringComparison.Ordinal) || l.EndsWith("~", StringComparison.Ordinal)
                || l.EndsWith(".crdownload", StringComparison.Ordinal) || l.EndsWith(".partial", StringComparison.Ordinal);
        }

        string Rel(string full)
        {
            if (full == null) return null;
            return full.StartsWith(root, StringComparison.OrdinalIgnoreCase) ? full.Substring(root.Length) : full;
        }

        static string Parent(string rel)
        {
            int k = rel.LastIndexOf('\\');
            return k < 0 ? "" : rel.Substring(0, k);
        }

        // The folders above a file the watcher has seen (they are not files).
        void AddFolders(string rel)
        {
            for (string d = Parent(rel); dirs.Add(d) && d.Length > 0; d = Parent(d)) { }
        }

        readonly HashSet<string> looked = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // A change notified for a name without an extension that the watcher knows nothing about may be a folder (a
        // sub-folder was added or removed in it): asked once, so the storage sees one extra query at most per name.
        bool IsNewFolder(string p, string full)
        {
            lock (sync)
            {
                if (string.IsNullOrEmpty(p) || dirs.Contains(p) || created.ContainsKey(p) || lastChange.ContainsKey(p) || looked.Count > 4096) return false;
                if (Path.GetExtension(p).Length > 0 || !looked.Add(p)) return false;
            }
            try { return Directory.Exists(full); } catch { return false; }
        }

        void On(string kind, string full, string oldFull)
        {
            if (skip != null && full != null && full.StartsWith(skip, StringComparison.OrdinalIgnoreCase)) return;
            double t = clock.Ms();
            string p = Rel(full), o = Rel(oldFull);
            bool folder = kind == "change" && IsNewFolder(p, full);
            lock (sync)
            {
                if (kind != "change") AddFolders(p);
                if (kind == "rename" && o != null) AddFolders(o);
                if (folder) dirs.Add(p);
                bool tmp = IsTemp(p);
                if (kind == "change")
                {
                    rawChanges++;
                    // A folder's own notification (an entry added or removed) is not a file change. Windows notifies one
                    // save several times (again when the lazy writer puts the data on disk), so changes are counted per
                    // episode: a notification after 5 s of quiet starts a new one, and a file written without pause
                    // counts again every 30 s.
                    if (dirs.Contains(p)) { dirChanges++; return; }
                    double last, start;
                    bool quiet = !lastChange.TryGetValue(p, out last) || t - last >= 5000;
                    lastChange[p] = t;
                    if (created.TryGetValue(p, out start) && t - start < 5000) return;
                    if (!quiet && episode.TryGetValue(p, out start) && t - start < 30000) return;
                    episode[p] = t;
                }
                if (kind == "rename" && !tmp && o != null && IsTemp(o))
                {
                    // a save through a temporary file: the document was replaced (or written for the first time)
                    double g;
                    bool existed = gone.TryGetValue(p, out g) && t - g < 10000;
                    kind = existed ? "change" : "new";
                    o = null;
                    lastChange[p] = t;
                    episode[p] = t;
                    if (!existed) created[p] = t;
                }
                else if (kind == "rename" && tmp && o != null && !IsTemp(o)) { gone[o] = t; tmp = true; }
                if (kind == "new" && !tmp)
                {
                    // the document came back moments after it was renamed away or deleted: a save that replaced it
                    double g;
                    if (gone.TryGetValue(p, out g) && t - g < 10000) { kind = "change"; gone.Remove(p); lastChange[p] = t; }
                    episode[p] = t;
                }
                if (kind == "new") created[p] = t;
                if (kind == "delete") gone[p] = t;
                int slot = tmp ? 4 : kind == "new" ? 0 : kind == "change" ? 1 : kind == "rename" ? 2 : 3;
                total[slot]++;
                tick[slot]++;
                var e = new Evt();
                e.seq = ++seq;
                e.t = Clock.R3(t);
                e.k = kind;
                e.p = p;
                e.o = o;
                e.tmp = tmp;
                if (events.Count < MaxEvents) events.Add(e);
                else { kept++; Recent.Add(e); if (Recent.Count > 400) Recent.RemoveRange(0, 200); }
            }
        }

        // Events past the stored list (only the latest are kept for the live view).
        readonly List<Evt> Recent = new List<Evt>();

        // Counts since the previous tick: new, change, rename, delete, temporary.
        public long[] TakeTick()
        {
            lock (sync)
            {
                var r = (long[])tick.Clone();
                Array.Clear(tick, 0, tick.Length);
                double now = clock.Ms();
                foreach (var d in new[] { lastChange, created, gone, episode })
                {
                    if (d.Count < 4096) continue;
                    double keep = d == episode ? 60000 : 15000;
                    foreach (var k in d.Where(kv => now - kv.Value > keep).Select(kv => kv.Key).ToList()) d.Remove(k);
                }
                return r;
            }
        }

        public List<Evt> Since(long after, int max)
        {
            lock (sync)
            {
                var src = events.Count < MaxEvents ? events : events.Concat(Recent).ToList();
                var list = src.Where(e => e.seq > after).ToList();
                return list.Skip(Math.Max(0, list.Count - max)).ToList();
            }
        }

        public Dictionary<string, object> Totals()
        {
            var d = new Dictionary<string, object>();
            lock (sync)
            {
                d["status"] = status;
                d["error"] = error;
                d["created"] = total[0];
                d["changed"] = total[1];
                d["renamed"] = total[2];
                d["deleted"] = total[3];
                d["temporary"] = total[4];
                d["notifications"] = rawChanges;
                d["folderChanges"] = dirChanges;
                d["overflow"] = overflow;
                d["lastSeq"] = seq;
            }
            return d;
        }

        public Dictionary<string, object> ToJson()
        {
            var d = Totals();
            lock (sync)
            {
                d["events"] = events.ToList();
                d["eventsNotKept"] = kept;
                d["root"] = root;
            }
            return d;
        }

        public void Dispose()
        {
            if (w == null) return;
            try { w.EnableRaisingEvents = false; } catch { }
            try { w.Dispose(); } catch { }
        }
    }

    // Records the counters of an on-premises folder every interval on a background thread, like Performance Monitor:
    // the volume and the physical disk behind a local folder, the SMB client's view of a share, the network adapter
    // and TCP retransmissions for a network share, the file cache and this computer's CPU and memory; and, for a
    // capture, the file events of the folder as rates. Rows: [t, value per counter]; t in ms of the run's clock. Long
    // recordings keep at most MaxRows rows: older pairs are averaged, halving the resolution each time.
    public sealed class OnPremMonitor
    {
        const int MaxRows = 7200;
        public readonly OnPremInfo info;
        public readonly int intervalMs;
        readonly RunClock clock;
        readonly bool watchFiles;
        readonly List<CounterDef> defs = new List<CounterDef>();
        readonly List<double[]> rows = new List<double[]>();
        readonly Dictionary<string, string> chosen = new Dictionary<string, string>();
        readonly object sync = new object();
        readonly ManualResetEvent stopped = new ManualResetEvent(false);
        Thread thread;
        volatile bool stopping;
        int res = 1, gen, accTicks;
        double[] acc;
        int[] accN;
        double lastT = -1;
        FileWatch watch;
        public string error;
        public readonly List<string> notes = new List<string>();
        public double startT = -1, endT = -1;

        public OnPremMonitor(OnPremInfo info, RunClock clock, int intervalMs, bool watchFiles)
        {
            this.info = info;
            this.clock = clock;
            this.intervalMs = Math.Max(250, intervalMs);
            this.watchFiles = watchFiles;
            Plan();
        }

        void Def(string group, string id, string set, string counter, string unit, string instance, bool wildcard)
        {
            var d = new CounterDef();
            d.group = group;
            d.id = id;
            d.set = set;
            d.counter = counter;
            d.unit = unit;
            d.wildcard = wildcard;
            d.instance = wildcard ? null : instance;
            d.path = set == null ? null : "\\" + set + (wildcard ? "(*)" : instance != null ? "(" + instance + ")" : "") + "\\" + counter;
            defs.Add(d);
        }

        void Plan()
        {
            if (info.kind == "local" || info.kind == "removable")
            {
                Def("volume", "vol.rd", "LogicalDisk", "Disk Reads/sec", "/s", null, true);
                Def("volume", "vol.wr", "LogicalDisk", "Disk Writes/sec", "/s", null, true);
                Def("volume", "vol.rb", "LogicalDisk", "Disk Read Bytes/sec", "B/s", null, true);
                Def("volume", "vol.wb", "LogicalDisk", "Disk Write Bytes/sec", "B/s", null, true);
                Def("volume", "vol.lr", "LogicalDisk", "Avg. Disk sec/Read", "s", null, true);
                Def("volume", "vol.lw", "LogicalDisk", "Avg. Disk sec/Write", "s", null, true);
                Def("volume", "vol.q", "LogicalDisk", "Current Disk Queue Length", "n", null, true);
                Def("volume", "vol.aq", "LogicalDisk", "Avg. Disk Queue Length", "n", null, true);
                Def("volume", "vol.idle", "LogicalDisk", "% Idle Time", "%", null, true);
                Def("volume", "vol.split", "LogicalDisk", "Split IO/Sec", "/s", null, true);
                Def("volume", "vol.free", "LogicalDisk", "% Free Space", "%", null, true);
                Def("disk", "disk.tr", "PhysicalDisk", "Disk Transfers/sec", "/s", null, true);
                Def("disk", "disk.b", "PhysicalDisk", "Disk Bytes/sec", "B/s", null, true);
                Def("disk", "disk.l", "PhysicalDisk", "Avg. Disk sec/Transfer", "s", null, true);
                Def("disk", "disk.q", "PhysicalDisk", "Current Disk Queue Length", "n", null, true);
                Def("disk", "disk.idle", "PhysicalDisk", "% Idle Time", "%", null, true);
            }
            if (info.kind == "smb")
            {
                Def("smb", "smb.rd", "SMB Client Shares", "Read Requests/sec", "/s", null, true);
                Def("smb", "smb.wr", "SMB Client Shares", "Write Requests/sec", "/s", null, true);
                Def("smb", "smb.rb", "SMB Client Shares", "Read Bytes/sec", "B/s", null, true);
                Def("smb", "smb.wb", "SMB Client Shares", "Write Bytes/sec", "B/s", null, true);
                Def("smb", "smb.lr", "SMB Client Shares", "Avg. sec/Read", "s", null, true);
                Def("smb", "smb.lw", "SMB Client Shares", "Avg. sec/Write", "s", null, true);
                Def("smb", "smb.ld", "SMB Client Shares", "Avg. sec/Data Request", "s", null, true);
                Def("smb", "smb.q", "SMB Client Shares", "Current Data Queue Length", "n", null, true);
                Def("smb", "smb.aq", "SMB Client Shares", "Avg. Data Queue Length", "n", null, true);
                Def("smb", "smb.meta", "SMB Client Shares", "Metadata Requests/sec", "/s", null, true);
                Def("smb", "smb.stall", "SMB Client Shares", "Credit Stalls/sec", "/s", null, true);
            }
            if (info.Network())
            {
                if (!string.IsNullOrEmpty(info.nicInstance))
                {
                    Def("nic", "nic.rx", "Network Interface", "Bytes Received/sec", "B/s", null, true);
                    Def("nic", "nic.tx", "Network Interface", "Bytes Sent/sec", "B/s", null, true);
                    Def("nic", "nic.oq", "Network Interface", "Output Queue Length", "n", null, true);
                    Def("nic", "nic.bw", "Network Interface", "Current Bandwidth", "bps", null, true);
                }
                bool v6 = info.remoteAddress != null && info.remoteAddress.IndexOf(':') >= 0;
                Def("tcp", "tcp.sent", v6 ? "TCPv6" : "TCPv4", "Segments Sent/sec", "/s", null, false);
                Def("tcp", "tcp.retr", v6 ? "TCPv6" : "TCPv4", "Segments Retransmitted/sec", "/s", null, false);
            }
            Def("cache", "cache.reads", "Cache", "Copy Reads/sec", "/s", null, false);
            Def("cache", "cache.hits", "Cache", "Copy Read Hits %", "%", null, false);
            Def("system", "sys.cpu", "Processor", "% Processor Time", "%", "_Total", false);
            Def("system", "sys.mem", "Memory", "Available MBytes", "MB", null, false);
            if (watchFiles)
            {
                Def("files", "fs.new", null, "Files created/sec", "/s", null, false);
                Def("files", "fs.chg", null, "Files changed/sec", "/s", null, false);
                Def("files", "fs.ren", null, "Files renamed/sec", "/s", null, false);
                Def("files", "fs.del", null, "Files deleted/sec", "/s", null, false);
                Def("files", "fs.tmp", null, "Temporary-file events/sec", "/s", null, false);
            }
        }

        // The instance of a wildcard counter that belongs to this folder, from the instance names Windows lists.
        string Pick(string set, ICollection<string> names)
        {
            if (names.Count == 0) return null;
            if (set == "LogicalDisk")
            {
                foreach (var want in new[] { info.logicalInstance, info.volumeDevice })
                {
                    if (string.IsNullOrEmpty(want)) continue;
                    var hit = names.FirstOrDefault(n => string.Equals(n, want, StringComparison.OrdinalIgnoreCase));
                    if (hit != null) return hit;
                }
                return null;
            }
            if (set == "PhysicalDisk")
            {
                // "1 D: E:": the disk number, then the drive letters on it
                if (info.disks != null && info.disks.Count > 0)
                {
                    string num = info.disks[0].ToString(CultureInfo.InvariantCulture);
                    var hit = names.FirstOrDefault(n => n != "_Total" && n.Split(' ')[0] == num);
                    if (hit != null) return hit;
                }
                if (info.drive == null || info.mount != null) return null;
                foreach (var n in names)
                {
                    if (n == "_Total") continue;
                    foreach (var tok in n.Split(' ')) if (string.Equals(tok, info.drive, StringComparison.OrdinalIgnoreCase)) return n;
                }
                return null;
            }
            if (set == "Network Interface")
            {
                string want = info.nicInstance ?? "";
                return names.FirstOrDefault(n => string.Equals(n, want, StringComparison.OrdinalIgnoreCase))
                    ?? names.FirstOrDefault(n => n.StartsWith(want, StringComparison.OrdinalIgnoreCase) && want.Length > 6);
            }
            if (set == "SMB Client Shares") return SmbInstance(info, names);
            return null;
        }

        // SMB Client Shares names a share "\server\share" (the server as the client connected to it: short name, fully
        // qualified name or address). The share name must match; the server by name, first DNS label or address.
        public static string SmbInstance(OnPremInfo info, IEnumerable<string> names)
        {
            if (string.IsNullOrEmpty(info.share) || string.IsNullOrEmpty(info.server)) return null;
            string srv = info.server.ToLowerInvariant(), label = srv.Split('.')[0];
            var hits = new List<KeyValuePair<string, int>>();
            foreach (var n in names)
            {
                if (n == "_Total") continue;
                string s = n.TrimStart('\\');
                int k = s.LastIndexOf('\\');
                if (k <= 0) continue;
                string host = s.Substring(0, k).ToLowerInvariant(), share = s.Substring(k + 1);
                if (!string.Equals(share, info.share, StringComparison.OrdinalIgnoreCase)) continue;
                int score = host == srv ? 3 : host.Split('.')[0] == label ? 2 : info.remoteAddress != null && host == info.remoteAddress.ToLowerInvariant() ? 2 : 0;
                hits.Add(new KeyValuePair<string, int>(n, score));
            }
            if (hits.Count == 0) return null;
            var best = hits.OrderByDescending(h => h.Value).First();
            return best.Value > 0 || hits.Count == 1 ? best.Key : null;
        }

        public void Start()
        {
            if (watchFiles)
            {
                watch = new FileWatch(info.path, clock);
                if (watch.error != null) notes.Add(watch.error);
            }
            thread = new Thread(Run);
            thread.IsBackground = true;
            thread.Name = "on-premises counters";
            thread.Priority = ThreadPriority.AboveNormal;
            thread.Start();
        }

        public void Stop()
        {
            stopping = true;
            if (thread != null) thread.Join(5000);
            if (watch != null) watch.Dispose();
        }

        public bool Running { get { return thread != null && !stopping; } }

        void Run()
        {
            PdhQuery q = null;
            try
            {
                q = new PdhQuery();
                var failed = new List<string>();
                foreach (var d in defs)
                {
                    if (d.path == null) continue;
                    IntPtr h;
                    uint s = q.Add(d.path, out h);
                    if (s == 0) d.handle = h;
                    else if (!failed.Contains(d.set)) failed.Add(d.set);
                }
                foreach (var f in failed) notes.Add("Windows has no \"" + f + "\" counters on this computer" + (f == "SMB Client Shares" ? " (they need Windows 8 or Windows Server 2012 and later)" : "") + ".");
                q.Collect();
            }
            catch (Exception ex)
            {
                error = "Windows performance counters are not available: " + BlobRest.Flatten(ex);
                if (q != null) { q.Dispose(); q = null; }
            }
            var sw = Stopwatch.StartNew();
            lastT = clock.Ms();
            startT = Clock.R3(lastT);
            long k = 0;
            try
            {
                while (true)
                {
                    k++;
                    long due = k * intervalMs;
                    while (!stopping)
                    {
                        long left = due - sw.ElapsedMilliseconds;
                        if (left <= 0) break;
                        Thread.Sleep((int)Math.Min(left, 50));
                    }
                    bool last = stopping;
                    Tick(q, last);
                    if (last) break;
                }
            }
            catch (Exception ex) { error = "The counters stopped: " + BlobRest.Flatten(ex); }
            finally
            {
                endT = Clock.R3(clock.Ms());
                if (q != null) q.Dispose();
                stopped.Set();
            }
        }

        void Tick(PdhQuery q, bool flush)
        {
            if (q != null) q.Collect();
            double t = clock.Ms();
            int n = defs.Count;
            var v = new double[n];
            var cache = new Dictionary<string, Dictionary<string, double>>();
            for (int i = 0; i < n; i++)
            {
                var d = defs[i];
                v[i] = double.NaN;
                if (q == null || d.handle == IntPtr.Zero) continue;
                if (!d.wildcard) { v[i] = q.One(d.handle); continue; }
                Dictionary<string, double> all;
                if (!cache.TryGetValue(d.set + "|" + d.counter, out all)) { all = q.All(d.handle); cache[d.set + "|" + d.counter] = all; }
                string inst;
                lock (sync)
                {
                    if (!chosen.TryGetValue(d.set, out inst) || inst == null)
                    {
                        inst = Pick(d.set, all.Keys);
                        if (inst != null) chosen[d.set] = inst;
                    }
                }
                if (inst == null) continue;
                d.instance = inst;
                double x;
                if (all.TryGetValue(inst, out x)) v[i] = x;
            }
            if (watch != null)
            {
                var c = watch.TakeTick();
                double secs = Math.Max(0.001, (t - lastT) / 1000.0);
                for (int i = 0; i < n; i++)
                {
                    var id = defs[i].id;
                    int slot = id == "fs.new" ? 0 : id == "fs.chg" ? 1 : id == "fs.ren" ? 2 : id == "fs.del" ? 3 : id == "fs.tmp" ? 4 : -1;
                    if (slot >= 0) v[i] = c[slot] / secs;
                }
            }
            lastT = t;
            lock (sync)
            {
                if (chosen.ContainsKey("LogicalDisk")) info.logicalInstance = chosen["LogicalDisk"];
                if (chosen.ContainsKey("PhysicalDisk")) info.physicalInstance = chosen["PhysicalDisk"];
                if (chosen.ContainsKey("SMB Client Shares")) info.smbInstance = chosen["SMB Client Shares"];
                if (acc == null) { acc = new double[n]; accN = new int[n]; }
                for (int i = 0; i < n; i++) if (!double.IsNaN(v[i]) && !double.IsInfinity(v[i])) { acc[i] += v[i]; accN[i]++; }
                accTicks++;
                if (accTicks >= res || flush)
                {
                    var row = new double[n + 1];
                    row[0] = Clock.R3(t);
                    for (int i = 0; i < n; i++) row[i + 1] = accN[i] > 0 ? Round(defs[i].unit, acc[i] / accN[i]) : double.NaN;
                    rows.Add(row);
                    Array.Clear(acc, 0, n);
                    Array.Clear(accN, 0, n);
                    accTicks = 0;
                    if (rows.Count >= MaxRows) Coalesce();
                }
            }
        }

        void Coalesce()
        {
            var merged = new List<double[]>(rows.Count / 2 + 1);
            for (int i = 0; i + 1 < rows.Count; i += 2)
            {
                var a = rows[i];
                var b = rows[i + 1];
                var m = new double[a.Length];
                m[0] = b[0];
                for (int j = 1; j < a.Length; j++)
                {
                    bool fa = !double.IsNaN(a[j]), fb = !double.IsNaN(b[j]);
                    m[j] = fa && fb ? Round(defs[j - 1].unit, (a[j] + b[j]) / 2) : fa ? a[j] : fb ? b[j] : double.NaN;
                }
                merged.Add(m);
            }
            if (rows.Count % 2 == 1) merged.Add(rows[rows.Count - 1]);
            rows.Clear();
            rows.AddRange(merged);
            res *= 2;
            gen++;
        }

        static double Round(string unit, double v)
        {
            if (double.IsNaN(v) || double.IsInfinity(v)) return double.NaN;
            int digits = unit == "s" ? 7 : unit == "B/s" || unit == "bps" || unit == "MB" ? 0 : unit == "%" ? 2 : 3;
            return Math.Round(v, digits);
        }

        public List<CounterDef> Counters()
        {
            lock (sync) return defs.ToList();
        }

        // The latest row, for the live view of a run.
        public Dictionary<string, object> Latest()
        {
            var d = new Dictionary<string, object>();
            lock (sync)
            {
                d["ids"] = defs.Select(x => x.id).ToList();
                d["row"] = rows.Count > 0 ? rows[rows.Count - 1] : null;
                d["resolutionMs"] = intervalMs * res;
            }
            d["kind"] = info.kind;
            d["error"] = error;
            return d;
        }

        // Rows (and, for a capture, file events) since the caller's last call; all rows again after a coalescing.
        public Dictionary<string, object> Live(int sinceRow, int sinceGen, long sinceEvent)
        {
            var d = new Dictionary<string, object>();
            lock (sync)
            {
                bool reset = sinceGen != gen || sinceRow > rows.Count;
                int from = reset ? 0 : Math.Max(0, sinceRow);
                d["gen"] = gen;
                d["reset"] = reset;
                d["resolutionMs"] = intervalMs * res;
                d["rows"] = rows.Skip(from).ToList();
                d["next"] = rows.Count;
                if (reset || sinceRow == 0) d["counters"] = defs.ToList();
            }
            d["info"] = info;
            d["error"] = error;
            d["notes"] = notes.ToList();
            if (watch != null)
            {
                d["files"] = watch.Totals();
                d["events"] = watch.Since(sinceEvent, 200);
            }
            return d;
        }

        public Dictionary<string, object> ToJson()
        {
            var d = new Dictionary<string, object>();
            d["schema"] = "blobperflab.onprem/1";
            d["info"] = info;
            d["anchorUtc"] = Clock.Iso(clock.Utc0);
            d["intervalMs"] = intervalMs;
            lock (sync)
            {
                d["resolutionMs"] = intervalMs * res;
                d["counters"] = defs.ToList();
                d["rows"] = rows.ToList();
            }
            d["startT"] = startT;
            d["endT"] = endT;
            d["error"] = error;
            d["notes"] = notes.ToList();
            if (watch != null) d["files"] = watch.ToJson();
            return d;
        }

        // Which counters Windows can give for this folder now: two readings 300 ms apart, per counter set.
        public static List<Dictionary<string, object>> Check(OnPremInfo info)
        {
            var list = new List<Dictionary<string, object>>();
            var m = new OnPremMonitor(info, new RunClock(), 1000, false);
            try
            {
                using (var q = new PdhQuery())
                {
                    foreach (var d in m.defs) { IntPtr h; if (q.Add(d.path, out h) == 0) d.handle = h; }
                    q.Collect();
                    Thread.Sleep(300);
                    q.Collect();
                    foreach (var g in m.defs.GroupBy(x => x.set))
                    {
                        var first = g.First();
                        var e = new Dictionary<string, object>();
                        e["set"] = g.Key;
                        e["group"] = first.group;
                        e["counters"] = g.Count();
                        string inst = first.wildcard ? null : first.instance ?? "";
                        bool ok = false;
                        if (first.handle != IntPtr.Zero)
                        {
                            if (first.wildcard)
                            {
                                var all = q.All(first.handle);
                                inst = m.Pick(g.Key, all.Keys);
                                ok = inst != null;
                                if (!ok) e["available"] = all.Keys.Where(k => k != "_Total").Take(12).ToList();
                            }
                            else ok = !double.IsNaN(q.One(first.handle));
                        }
                        e["instance"] = inst;
                        e["ok"] = ok;
                        if (!ok) e["note"] = first.handle == IntPtr.Zero ? "Windows has no such counters here"
                            : g.Key == "SMB Client Shares" ? "no counters for this share yet: Windows lists a share once it is in use"
                            : g.Key == "PhysicalDisk" ? "Windows does not name the disk of " + (info.mount ?? info.drive ?? "this volume")
                            : g.Key == "LogicalDisk" ? "Windows does not name this volume (" + (info.logicalInstance ?? info.volumeDevice ?? "no drive letter") + ")"
                            : g.Key == "Network Interface" ? "the adapter " + (info.nicDescription ?? "") + " is not listed"
                            : "no value";
                        list.Add(e);
                    }
                }
            }
            catch (Exception ex)
            {
                var e = new Dictionary<string, object>();
                e["set"] = "Windows performance counters";
                e["ok"] = false;
                e["note"] = BlobRest.Flatten(ex);
                list.Add(e);
            }
            return list;
        }
    }
}
