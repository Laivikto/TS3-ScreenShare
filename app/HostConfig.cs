using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization.Metadata;
using System.Text.RegularExpressions;

namespace Ts3ScreenShare;

/// <summary>辅助程序配置：JSON 保存在当前用户应用数据目录。
/// V1.1.2：只允许 TS3 插件消息信令 + 免费公共 STUN 的纯 P2P；不再接受/保存 TURN、独立信令服务器等配置。</summary>
internal sealed class HostConfig
{
    public const string Version = "1.2.5";
    public static readonly JsonSerializerOptions JsonOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = false,
        TypeInfoResolver = new DefaultJsonTypeInfoResolver()
    };
    private static readonly JsonSerializerOptions JsonWriteOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
        WriteIndented = true,
        TypeInfoResolver = new DefaultJsonTypeInfoResolver()
    };

    private readonly string _path;
    private JsonObject _root;

    // 允许用户修改并持久化的字段（白名单，防止旧版或伪造消息重新注入 TURN/独立信令配置）
    private static readonly string[] AllowedKeys =
    {
        "quality", "custom", "shareAudio", "stunServers", "connectTimeoutSec", "maxViewers", "autoAccept", "locale", "theme"
    };
    // V1.1.1 及更早版本存在、V1.1.2 必须移除的字段
    private static readonly string[] LegacyKeys =
    {
        "turnUrl", "turnUser", "turnPass", "signalMode", "signalUrl", "allowP2P"
    };
    private static readonly Regex StunUrlRe = new(@"^stuns?:[a-z0-9.\-\[\]:]+$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private const string OldDefaultStun = "stun:stun.l.google.com:19302";

    public HostConfig()
    {
        _path = Path.Combine(Logger.AppDataDir, "config.json");
        _root = Load();
        // 旧版含 TURN 密码/独立信令地址的配置：迁移后立即落盘清理，不把旧凭据留在磁盘上
        if (_root.ContainsKey("_migratedV112") || _root.ContainsKey("_firstRun")) Save();
    }

    public string ToJson() => _root.ToJsonString(JsonOpts);

    /// <summary>读取并清除一次性的迁移/首次运行提示，供宿主发送给页面。</summary>
    public string ConsumeNotice()
    {
        string notice = "";
        if (_root.ContainsKey("_migratedV112")) { notice = "migrated_v112"; _root.Remove("_migratedV112"); }
        else if (_root.ContainsKey("_firstRun")) { notice = "first_run_ts3"; _root.Remove("_firstRun"); }
        if (notice.Length > 0) Save();
        return notice;
    }

    private static JsonObject Defaults() => new()
    {
        ["quality"] = "standard",
        ["custom"] = new JsonObject { ["width"] = 1280, ["height"] = 720, ["fps"] = 30, ["maxKbps"] = 2500 },
        ["shareAudio"] = false,
        // 空数组 = 自动公共 STUN 池（由辅助程序前端按检测结果选择）；用户自定义节点则保存在这里
        ["stunServers"] = new JsonArray(),
        ["connectTimeoutSec"] = 12,
        ["maxViewers"] = 3,
        ["autoAccept"] = false,
        ["locale"] = "zh-CN",
        ["theme"] = "dark"
    };

    private static bool TryBool(JsonNode? n, out bool v)
    {
        v = false;
        return n is JsonValue jv && jv.TryGetValue(out v);
    }
    private static bool TryInt(JsonNode? n, out int v)
    {
        v = 0;
        if (n is not JsonValue jv) return false;
        if (jv.TryGetValue(out int i)) { v = i; return true; }
        if (jv.TryGetValue(out long l) && l >= int.MinValue && l <= int.MaxValue) { v = (int)l; return true; }
        return false;
    }
    private static string Str(JsonNode? n)
    {
        if (n is JsonValue jv && jv.TryGetValue(out string? s)) return s ?? "";
        return "";
    }

    /// <summary>规范化 STUN 自定义列表：仅 stun:/stuns:，去重，最多 8 个；空返回自动。</summary>
    private static JsonArray NormalizeStunList(JsonNode? node, bool migrateOldDefault)
    {
        var items = new List<string>();
        if (node is JsonArray arr)
        {
            foreach (var it in arr) items.Add(Str(it));
        }
        else if (node is JsonValue)
        {
            items.AddRange(Str(node).Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries));
        }
        var result = new JsonArray();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in items)
        {
            string u = (raw ?? "").Trim();
            if (u.Length == 0 || u.Length > 128 || !StunUrlRe.IsMatch(u)) continue;
            u = u.ToLowerInvariant();
            if (migrateOldDefault && u == OldDefaultStun) continue; // 旧版唯一默认值迁移为“自动 STUN 池”
            if (seen.Add(u) && result.Count < 8) result.Add(u);
        }
        return result;
    }

    private static int ClampInt(int v, int lo, int hi, int def) => v < lo || v > hi ? def : v;

    private JsonObject Load()
    {
        var d = Defaults();
        JsonObject? parsed = null;
        try
        {
            if (File.Exists(_path))
            {
                parsed = JsonNode.Parse(File.ReadAllText(_path, Encoding.UTF8)) as JsonObject;
            }
        }
        catch
        {
            parsed = null; // 配置损坏时使用默认值
        }
        if (parsed == null)
        {
            // 新安装：默认 TS3 信令 + 自动 STUN（免后台）
            d["_firstRun"] = true;
            return d;
        }

        bool hadLegacy = false;
        foreach (var k in LegacyKeys)
        {
            if (parsed.ContainsKey(k)) { hadLegacy = true; break; }
        }
        // 画质/界面
        string quality = Str(parsed["quality"]);
        if (quality is "low" or "standard" or "hd" or "smooth" or "custom") d["quality"] = quality;
        if (parsed["custom"] is JsonObject cu)
        {
            var c = new JsonObject
            {
                ["width"] = ClampInt(TryInt(cu["width"], out int w) ? w : 0, 320, 3840, 1280),
                ["height"] = ClampInt(TryInt(cu["height"], out int h) ? h : 0, 240, 2160, 720),
                ["fps"] = ClampInt(TryInt(cu["fps"], out int f) ? f : 0, 1, 60, 30),
                ["maxKbps"] = ClampInt(TryInt(cu["maxKbps"], out int k) ? k : 0, 200, 20000, 2500)
            };
            d["custom"] = c;
        }
        if (TryBool(parsed["shareAudio"], out bool sa)) d["shareAudio"] = sa;
        // 网络设置：只保留超时、人数、自动接受、自定义 STUN；旧版 TURN/信令地址/仅中转全部丢弃
        if (TryInt(parsed["connectTimeoutSec"], out int ct)) d["connectTimeoutSec"] = ClampInt(ct, 5, 60, 12);
        if (TryInt(parsed["maxViewers"], out int mv)) d["maxViewers"] = ClampInt(mv, 1, 16, 3);
        d["autoAccept"] = false;
        if (parsed.ContainsKey("stunServers")) d["stunServers"] = NormalizeStunList(parsed["stunServers"], true);
        else d["stunServers"] = new JsonArray();
        string locale = Str(parsed["locale"]);
        if (locale is "zh-CN" or "en-US") d["locale"] = locale;
        string theme = Str(parsed["theme"]);
        if (theme is "dark" or "light") d["theme"] = theme;

        if (hadLegacy) d["_migratedV112"] = true;
        return d;
    }

    public string MergeFromJson(string json)
    {
        try
        {
            if (json.Length > 32768) return ToJson();
            if (JsonNode.Parse(json) is not JsonObject incoming) return ToJson();
            foreach (var key in AllowedKeys)
            {
                if (!incoming.TryGetPropertyValue(key, out var val) || val == null) continue;
                switch (key)
                {
                    case "quality":
                    {
                        string q = Str(val);
                        if (q is "low" or "standard" or "hd" or "smooth" or "custom") _root[key] = q;
                        break;
                    }
                    case "custom":
                    {
                        if (val is JsonObject cu)
                        {
                            _root["custom"] = new JsonObject
                            {
                                ["width"] = ClampInt(TryInt(cu["width"], out int w) ? w : 0, 320, 3840, 1280),
                                ["height"] = ClampInt(TryInt(cu["height"], out int h) ? h : 0, 240, 2160, 720),
                                ["fps"] = ClampInt(TryInt(cu["fps"], out int f) ? f : 0, 1, 60, 30),
                                ["maxKbps"] = ClampInt(TryInt(cu["maxKbps"], out int k) ? k : 0, 200, 20000, 2500)
                            };
                        }
                        break;
                    }
                    case "shareAudio":
                        if (TryBool(val, out bool sa)) _root[key] = sa;
                        break;
                    case "stunServers":
                        _root[key] = NormalizeStunList(val, false);
                        break;
                    case "connectTimeoutSec":
                        if (TryInt(val, out int ct)) _root[key] = ClampInt(ct, 5, 60, 12);
                        break;
                    case "maxViewers":
                        if (TryInt(val, out int mv)) _root[key] = ClampInt(mv, 1, 16, 3);
                        break;
                    case "autoAccept":
                        _root[key] = false;
                        break;
                    case "locale":
                    {
                        string loc = Str(val);
                        if (loc is "zh-CN" or "en-US") _root[key] = loc;
                        break;
                    }
                    case "theme":
                    {
                        string th = Str(val);
                        if (th is "dark" or "light") _root[key] = th;
                        break;
                    }
                }
            }
            // 防御：合并后若仍存在旧字段（不应发生），移除之
            foreach (var k in LegacyKeys) _root.Remove(k);
            Save();
        }
        catch
        {
            // 非法配置忽略
        }
        return ToJson();
    }

    private void Save()
    {
        try
        {
            string tmp = _path + ".tmp";
            File.WriteAllText(tmp, _root.ToJsonString(JsonWriteOpts), new UTF8Encoding(false));
            File.Move(tmp, _path, true);
        }
        catch
        {
            // 保存失败时保留内存配置
        }
    }
}
