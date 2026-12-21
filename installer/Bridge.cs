// Just enough JSON for the bridge between the C# host and the page.
//
// System.Text.Json does not exist in the .NET Framework that ships with
// Windows, and pulling a package in would make the installer depend on
// something that has to be assembled at build time. The messages here are
// shallow objects of strings, numbers and booleans, so a small writer and
// reader cover them exactly and leave nothing to version.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using System.Text;

namespace AuroraInstaller
{
    internal static class Bridge
    {
        // ------------------------------------------------------------ write
        /// <summary>
        /// Serialise anonymous objects (and plain values) to JSON. Properties
        /// are taken in declaration order, which keeps the output predictable
        /// and therefore easy to diff.
        /// </summary>
        public static string Write(object value)
        {
            var builder = new StringBuilder(256);
            WriteValue(builder, value);
            return builder.ToString();
        }

        private static void WriteValue(StringBuilder builder, object value)
        {
            if (value == null) { builder.Append("null"); return; }

            var text = value as string;
            if (text != null) { WriteString(builder, text); return; }

            if (value is bool) { builder.Append(((bool)value) ? "true" : "false"); return; }

            if (value is double)
            {
                // A double that holds a whole number still has to look like a
                // number, not like "7" — but trailing zeros are noise.
                builder.Append(((double)value).ToString("R", CultureInfo.InvariantCulture));
                return;
            }

            if (value is float)
            {
                builder.Append(((float)value).ToString("R", CultureInfo.InvariantCulture));
                return;
            }
            if (value is int || value is long || value is short || value is byte ||
                value is uint || value is ulong || value is ushort || value is sbyte)
            {
                builder.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
                return;
            }

            if (value is IDictionary<string, object>)
            {
                var map = (IDictionary<string, object>)value;
                builder.Append('{');
                var first = true;
                foreach (var pair in map)
                {
                    if (!first) builder.Append(',');
                    first = false;
                    WriteString(builder, pair.Key);
                    builder.Append(':');
                    WriteValue(builder, pair.Value);
                }
                builder.Append('}');
                return;
            }

            var list = value as IEnumerable;
            if (list != null && !(value is string))
            {
                builder.Append('[');
                var first = true;
                foreach (var item in list)
                {
                    if (!first) builder.Append(',');
                    first = false;
                    WriteValue(builder, item);
                }
                builder.Append(']');
                return;
            }

            // Any other object: treat its public properties as the object.
            builder.Append('{');
            var properties = value.GetType().GetProperties(BindingFlags.Public | BindingFlags.Instance);
            var firstProperty = true;
            foreach (var property in properties)
            {
                if (!firstProperty) builder.Append(',');
                firstProperty = false;
                // JSON is case sensitive and the page reads `message.type`, so
                // PascalCase C# properties must be written camelCase. Without
                // this every field arrives undefined and the UI silently does
                // nothing at all.
                WriteString(builder, CamelCase(property.Name));
                builder.Append(':');
                WriteValue(builder, property.GetValue(value, null));
            }
            builder.Append('}');
        }

        /// <summary>Lower-case the first character, leaving the rest alone.</summary>
        private static string CamelCase(string name)
        {
            if (string.IsNullOrEmpty(name)) return name;
            if (char.IsLower(name[0])) return name;
            return char.ToLowerInvariant(name[0]) + name.Substring(1);
        }

        private static void WriteString(StringBuilder builder, string text)
        {
            builder.Append('"');
            foreach (var c in text)
            {
                switch (c)
                {
                    case '"': builder.Append("\\\""); break;
                    case '\\': builder.Append("\\\\"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        // Control characters must be escaped; everything else,
                        // Cyrillic included, is valid UTF-8 as it stands.
                        if (c < 0x20) builder.Append("\\u").Append(((int)c).ToString("x4"));
                        else builder.Append(c);
                        break;
                }
            }
            builder.Append('"');
        }

        // ------------------------------------------------------------- read
        /// <summary>
        /// Parse a JSON object into a flat dictionary. Values come back as
        /// string, bool, double or null — everything the page sends fits.
        /// </summary>
        public static Dictionary<string, object> ReadObject(string json)
        {
            var index = 0;
            var result = ParseObject(json, ref index);
            return result ?? new Dictionary<string, object>(StringComparer.Ordinal);
        }

        private static Dictionary<string, object> ParseObject(string s, ref int i)
        {
            SkipWhitespace(s, ref i);
            if (i >= s.Length || s[i] != '{') return null;
            i++;

            var map = new Dictionary<string, object>(StringComparer.Ordinal);
            SkipWhitespace(s, ref i);
            if (i < s.Length && s[i] == '}') { i++; return map; }

            while (i < s.Length)
            {
                SkipWhitespace(s, ref i);
                var key = ParseString(s, ref i);
                if (key == null) return map;

                SkipWhitespace(s, ref i);
                if (i < s.Length && s[i] == ':') i++;

                SkipWhitespace(s, ref i);
                map[key] = ParseValue(s, ref i);

                SkipWhitespace(s, ref i);
                if (i < s.Length && s[i] == ',') { i++; continue; }
                if (i < s.Length && s[i] == '}') { i++; }
                return map;
            }
            return map;
        }

        private static object ParseValue(string s, ref int i)
        {
            if (i >= s.Length) return null;
            switch (s[i])
            {
                case '"': return ParseString(s, ref i);
                case '{': return ParseObject(s, ref i);
                case 't':
                    if (string.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
                    break;
                case 'f':
                    if (string.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return false; }
                    break;
                case 'n':
                    if (string.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return null; }
                    break;
                case '[':
                    // Arrays are not used by the bridge; skip them safely.
                    var depth = 0;
                    while (i < s.Length)
                    {
                        if (s[i] == '[') depth++;
                        else if (s[i] == ']') { depth--; if (depth == 0) { i++; break; } }
                        i++;
                    }
                    return null;
            }

            // A number, possibly negative or fractional.
            var start = i;
            while (i < s.Length && (char.IsDigit(s[i]) || s[i] == '-' || s[i] == '+' || s[i] == '.' || s[i] == 'e' || s[i] == 'E')) i++;
            var slice = s.Substring(start, i - start);
            double number;
            if (double.TryParse(slice, NumberStyles.Float, CultureInfo.InvariantCulture, out number))
                return number;
            return null;
        }

        private static string ParseString(string s, ref int i)
        {
            if (i >= s.Length || s[i] != '"') return null;
            i++;
            var builder = new StringBuilder();
            while (i < s.Length)
            {
                var c = s[i++];
                if (c == '"') return builder.ToString();
                if (c != '\\') { builder.Append(c); continue; }

                if (i >= s.Length) break;
                var escape = s[i++];
                switch (escape)
                {
                    case '"': builder.Append('"'); break;
                    case '\\': builder.Append('\\'); break;
                    case '/': builder.Append('/'); break;
                    case 'b': builder.Append('\b'); break;
                    case 'f': builder.Append('\f'); break;
                    case 'n': builder.Append('\n'); break;
                    case 'r': builder.Append('\r'); break;
                    case 't': builder.Append('\t'); break;
                    case 'u':
                        if (i + 4 <= s.Length)
                        {
                            int code;
                            if (int.TryParse(s.Substring(i, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out code))
                                builder.Append((char)code);
                            i += 4;
                        }
                        break;
                    default: builder.Append(escape); break;
                }
            }
            return builder.ToString();
        }

        private static void SkipWhitespace(string s, ref int i)
        {
            while (i < s.Length && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r')) i++;
        }

        // ---------------------------------------------------------- helpers
        public static string String(IDictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? value as string : null;
        }

        public static bool Bool(IDictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value)) return false;
            if (value is bool) return (bool)value;
            return false;
        }

        /// <summary>A number, or null when the key is absent or not numeric.</summary>
        public static double? Number(IDictionary<string, object> map, string key)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value)) return null;
            if (value is double) return (double)value;
            return null;
        }
    }
}