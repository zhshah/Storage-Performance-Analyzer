// Azure Storage Performance Analyzer - minimal JSON writer/reader.
// Written for C# 5 so it compiles with Windows PowerShell 5.1 (Add-Type/csc) and PowerShell 7+ (Roslyn).
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using System.Text;

namespace BlobPerfLab
{
    // Pre-serialized JSON that is embedded verbatim.
    public sealed class RawJson
    {
        public readonly string Text;
        public RawJson(string text) { Text = string.IsNullOrEmpty(text) ? "null" : text; }
    }

    public static class Json
    {
        static readonly ConcurrentDictionary<Type, MemberInfo[]> MemberCache = new ConcurrentDictionary<Type, MemberInfo[]>();

        public static string Serialize(object value)
        {
            var sb = new StringBuilder(512);
            Write(sb, value, 0);
            return sb.ToString();
        }

        static MemberInfo[] MembersOf(Type t)
        {
            return MemberCache.GetOrAdd(t, delegate (Type x)
            {
                var list = new List<MemberInfo>();
                foreach (var f in x.GetFields(BindingFlags.Public | BindingFlags.Instance)) list.Add(f);
                foreach (var p in x.GetProperties(BindingFlags.Public | BindingFlags.Instance))
                {
                    if (p.CanRead && p.GetIndexParameters().Length == 0) list.Add(p);
                }
                return list.ToArray();
            });
        }

        static void Write(StringBuilder sb, object v, int depth)
        {
            if (depth > 64 || v == null || v is DBNull) { sb.Append("null"); return; }
            var raw = v as RawJson;
            if (raw != null) { sb.Append(raw.Text); return; }
            var s = v as string;
            if (s != null) { WriteString(sb, s); return; }
            if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
            if (v is double) { WriteDouble(sb, (double)v); return; }
            if (v is float) { WriteDouble(sb, (float)v); return; }
            if (v is decimal) { sb.Append(((decimal)v).ToString(CultureInfo.InvariantCulture)); return; }
            if (v is int || v is long || v is short || v is byte || v is uint || v is ulong || v is ushort || v is sbyte)
            {
                sb.Append(Convert.ToString(v, CultureInfo.InvariantCulture));
                return;
            }
            if (v is DateTime) { WriteString(sb, Clock.Iso(((DateTime)v).ToUniversalTime())); return; }
            if (v is DateTimeOffset) { WriteString(sb, Clock.Iso(((DateTimeOffset)v).UtcDateTime)); return; }
            if (v is Guid || v is char || v is Enum || v is Uri || v is TimeSpan) { WriteString(sb, Convert.ToString(v, CultureInfo.InvariantCulture)); return; }

            Type t = v.GetType();
            if (t.FullName == "System.Management.Automation.PSObject") { WritePsObject(sb, v, t, depth); return; }

            var dict = v as IDictionary;
            if (dict != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (DictionaryEntry e in dict)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, Convert.ToString(e.Key, CultureInfo.InvariantCulture));
                    sb.Append(':');
                    Write(sb, e.Value, depth + 1);
                }
                sb.Append('}');
                return;
            }
            var en = v as IEnumerable;
            if (en != null)
            {
                sb.Append('[');
                bool first = true;
                foreach (var item in en)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Write(sb, item, depth + 1);
                }
                sb.Append(']');
                return;
            }

            sb.Append('{');
            bool firstMember = true;
            foreach (var m in MembersOf(t))
            {
                object mv;
                var f = m as FieldInfo;
                if (f != null) mv = f.GetValue(v);
                else
                {
                    try { mv = ((PropertyInfo)m).GetValue(v, null); }
                    catch { continue; }
                }
                if (mv == null) continue;
                if (!firstMember) sb.Append(',');
                firstMember = false;
                WriteString(sb, m.Name);
                sb.Append(':');
                Write(sb, mv, depth + 1);
            }
            sb.Append('}');
        }

        static void WritePsObject(StringBuilder sb, object v, Type t, int depth)
        {
            object baseObj = null;
            try { baseObj = t.GetProperty("BaseObject").GetValue(v, null); }
            catch { }
            if (baseObj != null && baseObj.GetType().FullName != "System.Management.Automation.PSCustomObject")
            {
                Write(sb, baseObj, depth + 1);
                return;
            }
            sb.Append('{');
            bool first = true;
            var props = t.GetProperty("Properties").GetValue(v, null) as IEnumerable;
            if (props != null)
            {
                foreach (var p in props)
                {
                    var pt = p.GetType();
                    string name = Convert.ToString(pt.GetProperty("Name").GetValue(p, null), CultureInfo.InvariantCulture);
                    object pv = null;
                    try { pv = pt.GetProperty("Value").GetValue(p, null); }
                    catch { }
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, name);
                    sb.Append(':');
                    Write(sb, pv, depth + 1);
                }
            }
            sb.Append('}');
        }

        static void WriteDouble(StringBuilder sb, double d)
        {
            if (double.IsNaN(d) || double.IsInfinity(d)) { sb.Append("null"); return; }
            sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
        }

        // Output is pure ASCII: non-ASCII and HTML-sensitive characters are \u-escaped so the text
        // can be embedded in an HTML <script> block and served with any encoding.
        public static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    default:
                        if (c < 0x20 || c > 0x7e || c == '<' || c == '>' || c == '&')
                            sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else
                            sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }

        public static string Quote(string s)
        {
            var sb = new StringBuilder(s == null ? 4 : s.Length + 8);
            if (s == null) return "null";
            WriteString(sb, s);
            return sb.ToString();
        }

        // ---------------- Parser ----------------
        public static object Parse(string text)
        {
            if (text == null) return null;
            int i = 0;
            SkipWs(text, ref i);
            if (i >= text.Length) return null;
            object v = ParseValue(text, ref i, 0);
            SkipWs(text, ref i);
            if (i != text.Length) throw new FormatException("Unexpected characters after JSON value at position " + i);
            return v;
        }

        static void SkipWs(string s, ref int i)
        {
            while (i < s.Length)
            {
                char c = s[i];
                if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\uFEFF') i++;
                else break;
            }
        }

        static void Expect(string s, ref int i, char c)
        {
            SkipWs(s, ref i);
            if (i >= s.Length || s[i] != c) throw new FormatException("Expected '" + c + "' at position " + i);
            i++;
        }

        static object ParseValue(string s, ref int i, int depth)
        {
            if (depth > 256) throw new FormatException("JSON nesting too deep");
            SkipWs(s, ref i);
            if (i >= s.Length) throw new FormatException("Unexpected end of JSON");
            char c = s[i];
            if (c == '{')
            {
                i++;
                var d = new Dictionary<string, object>(StringComparer.Ordinal);
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == '}') { i++; return d; }
                while (true)
                {
                    SkipWs(s, ref i);
                    if (i >= s.Length || s[i] != '"') throw new FormatException("Expected property name at position " + i);
                    string key = ParseString(s, ref i);
                    Expect(s, ref i, ':');
                    d[key] = ParseValue(s, ref i, depth + 1);
                    SkipWs(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    Expect(s, ref i, '}');
                    return d;
                }
            }
            if (c == '[')
            {
                i++;
                var list = new List<object>();
                SkipWs(s, ref i);
                if (i < s.Length && s[i] == ']') { i++; return list; }
                while (true)
                {
                    list.Add(ParseValue(s, ref i, depth + 1));
                    SkipWs(s, ref i);
                    if (i < s.Length && s[i] == ',') { i++; continue; }
                    Expect(s, ref i, ']');
                    return list;
                }
            }
            if (c == '"') return ParseString(s, ref i);
            if (c == 't') { Word(s, ref i, "true"); return true; }
            if (c == 'f') { Word(s, ref i, "false"); return false; }
            if (c == 'n') { Word(s, ref i, "null"); return null; }
            return ParseNumber(s, ref i);
        }

        static void Word(string s, ref int i, string w)
        {
            if (i + w.Length > s.Length || string.CompareOrdinal(s, i, w, 0, w.Length) != 0)
                throw new FormatException("Invalid literal at position " + i);
            i += w.Length;
        }

        static string ParseString(string s, ref int i)
        {
            i++; // opening quote
            var sb = new StringBuilder();
            while (i < s.Length)
            {
                char c = s[i++];
                if (c == '"') return sb.ToString();
                if (c != '\\') { sb.Append(c); continue; }
                if (i >= s.Length) break;
                char e = s[i++];
                switch (e)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 > s.Length) throw new FormatException("Bad unicode escape");
                        sb.Append((char)int.Parse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                        i += 4;
                        break;
                    default: throw new FormatException("Bad escape at position " + i);
                }
            }
            throw new FormatException("Unterminated string");
        }

        static object ParseNumber(string s, ref int i)
        {
            int start = i;
            while (i < s.Length)
            {
                char c = s[i];
                if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E') i++;
                else break;
            }
            if (i == start) throw new FormatException("Unexpected character '" + s[i] + "' at position " + i);
            return double.Parse(s.Substring(start, i - start), NumberStyles.Float, CultureInfo.InvariantCulture);
        }

        // ---------------- Accessors for parsed values ----------------
        public static Dictionary<string, object> Obj(object o) { return o as Dictionary<string, object>; }
        public static List<object> Arr(object o) { return o as List<object>; }

        public static object Get(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && key != null && d.TryGetValue(key, out v)) return v;
            return null;
        }

        public static string Str(Dictionary<string, object> d, string key, string def)
        {
            object v = Get(d, key);
            if (v == null) return def;
            var s = v as string;
            if (s != null) return s;
            if (v is double) return ((double)v).ToString("R", CultureInfo.InvariantCulture);
            if (v is bool) return (bool)v ? "true" : "false";
            return def;
        }

        public static double Num(Dictionary<string, object> d, string key, double def)
        {
            object v = Get(d, key);
            if (v is double) return (double)v;
            if (v is bool) return (bool)v ? 1 : 0;
            var s = v as string;
            double r;
            if (s != null && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out r)) return r;
            return def;
        }

        public static long Long(Dictionary<string, object> d, string key, long def)
        {
            double x = Num(d, key, double.NaN);
            return double.IsNaN(x) ? def : (long)Math.Round(x);
        }

        public static int Int(Dictionary<string, object> d, string key, int def)
        {
            double x = Num(d, key, double.NaN);
            if (double.IsNaN(x)) return def;
            if (x > int.MaxValue) return int.MaxValue;
            if (x < int.MinValue) return int.MinValue;
            return (int)Math.Round(x);
        }

        public static bool Bool(Dictionary<string, object> d, string key, bool def)
        {
            object v = Get(d, key);
            if (v is bool) return (bool)v;
            if (v is double) return (double)v != 0;
            var s = v as string;
            if (s != null)
            {
                if (s.Equals("true", StringComparison.OrdinalIgnoreCase) || s == "1" || s.Equals("on", StringComparison.OrdinalIgnoreCase)) return true;
                if (s.Equals("false", StringComparison.OrdinalIgnoreCase) || s == "0" || s.Equals("off", StringComparison.OrdinalIgnoreCase)) return false;
            }
            return def;
        }
    }
}
