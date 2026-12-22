using System.Text;
using System.Text.Json.Nodes;
using Ts3ScreenShare;

int pass = 0, fail = 0;
void Check(string name, bool ok, string detail = "")
{
    if (ok) { pass++; Console.WriteLine("PASS " + name); }
    else { fail++; Console.Error.WriteLine("FAIL " + name + " :: " + detail); }
}
string temp = Path.Combine(Path.GetTempPath(), "ts3ss-config-test-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(temp);
Logger.AppDataDir = temp;
try
{
    string configPath = Path.Combine(temp, "config.json");

    // 1. 新安装默认
    var fresh = new HostConfig();
    var fj = JsonNode.Parse(fresh.ToJson())!.AsObject();
    Check("新安装默认 quality=standard", (string?)fj["quality"] == "standard");
    Check("新安装默认 STUN=自动（空数组）", fj["stunServers"] is JsonArray fa && fa.Count == 0);
    Check("新安装默认无 TURN/独立信令字段", !fj.ContainsKey("turnUrl") && !fj.ContainsKey("turnUser") && !fj.ContainsKey("turnPass") && !fj.ContainsKey("signalMode") && !fj.ContainsKey("signalUrl") && !fj.ContainsKey("allowP2P"));
    Check("新安装首次提示", fresh.ConsumeNotice() == "first_run_ts3");

    // 2. V1.1.1 旧配置迁移：保留个人设置，移除 TURN/独立信令
    string old = """
    {
      "quality":"hd",
      "custom":{"width":1600,"height":900,"fps":45,"maxKbps":5000},
      "shareAudio":true,
      "stunServers":["stun:stun.l.google.com:19302"],
      "turnUrl":"turn:turn.example.com:3478",
      "turnUser":"user-secret",
      "turnPass":"pass-secret",
      "signalMode":"ws",
      "signalUrl":"wss://signal.example.com",
      "connectTimeoutSec":20,
      "maxViewers":5,
      "allowP2P":false,
      "autoAccept":true,
      "locale":"en-US",
      "theme":"dark"
    }
    """;
    File.WriteAllText(configPath, old, new UTF8Encoding(false));
    var migrated = new HostConfig();
    var mj = JsonNode.Parse(migrated.ToJson())!.AsObject();
    Check("迁移保留 quality=hd", (string?)mj["quality"] == "hd");
    Check("迁移保留 custom", (int?)mj["custom"]!["width"] == 1600 && (int?)mj["custom"]!["fps"] == 45 && (int?)mj["custom"]!["maxKbps"] == 5000);
    Check("迁移关闭自动允许并保留声音、语言和主题", (bool?)mj["shareAudio"] == true && (bool?)mj["autoAccept"] == false && (string?)mj["locale"] == "en-US" && (string?)mj["theme"] == "dark");
    Check("迁移保留 timeout/maxViewers", (int?)mj["connectTimeoutSec"] == 20 && (int?)mj["maxViewers"] == 5);
    Check("旧默认 Google STUN 迁移为自动（空）", mj["stunServers"] is JsonArray ma && ma.Count == 0);
    Check("迁移移除旧 TURN/独立信令/仅中转字段", !mj.ContainsKey("turnUrl") && !mj.ContainsKey("turnUser") && !mj.ContainsKey("turnPass") && !mj.ContainsKey("signalMode") && !mj.ContainsKey("signalUrl") && !mj.ContainsKey("allowP2P"));
    Check("迁移不落盘旧凭据", !File.ReadAllText(configPath, Encoding.UTF8).Contains("pass-secret"));
    string notice = migrated.ConsumeNotice();
    Check("旧配置迁移提示一次", notice == "migrated_v112");
    var reloaded = new HostConfig();
    Check("迁移提示只出现一次", reloaded.ConsumeNotice() == "");
    Check("迁移后保存的文件已清理旧字段", !File.ReadAllText(configPath, Encoding.UTF8).Contains("turnPass"));

    // 3. 自定义 STUN 保留
    File.WriteAllText(configPath, """{"signalMode":"auto","stunServers":["STUN:stun.my-custom.example:3478","bad"],"quality":"low"}""", new UTF8Encoding(false));
    var cu = new HostConfig();
    var cj = JsonNode.Parse(cu.ToJson())!.AsObject();
    Check("自定义 STUN 迁移保留并规范化", cj["stunServers"] is JsonArray ca && ca.Count == 1 && (string?)ca[0] == "stun:stun.my-custom.example:3478");
    Check("自定义 STUN 配置也无旧字段", !cj.ContainsKey("signalMode"));

    // 4. 合并白名单/过滤/限值
    var mc = new HostConfig();
    string merged = mc.MergeFromJson("""
    {
      "quality":"custom",
      "custom":{"width":99999,"height":10,"fps":0,"maxKbps":999999},
      "stunServers":["stun:a.example:3478","TURN:evil.example:3478","stun:b.example:3478","stun:c.example:3478","stun:d.example:3478","stun:e.example:3478","stun:f.example:3478","stun:g.example:3478","stun:h.example:3478","stun:i.example:3478","stun:j.example:3478"],
      "connectTimeoutSec":999,
      "maxViewers":0,
      "autoAccept":true,
      "turnUrl":"turn:evil.example:3478","turnUser":"x","turnPass":"y",
      "signalMode":"ws","signalUrl":"wss://evil.example","allowP2P":false,
      "_internal":"hack",
      "evil":"value"
    }
    """);
    var oj = JsonNode.Parse(merged)!.AsObject();
    Check("合并白名单保留 quality=custom", (string?)oj["quality"] == "custom");
    Check("合并拒绝越界 custom 并回退默认值", (int?)oj["custom"]!["width"] == 1280 && (int?)oj["custom"]!["height"] == 720 && (int?)oj["custom"]!["fps"] == 30 && (int?)oj["custom"]!["maxKbps"] == 2500);
    Check("合并拒绝 TURN/非 STUN URL 并最多保留 8 个", oj["stunServers"] is JsonArray oa && oa.Count == 8 && oa.All(x => ((string?)x ?? "").StartsWith("stun:")));
    Check("合并限制 timeout/maxViewers", (int?)oj["connectTimeoutSec"] == 12 && (int?)oj["maxViewers"] == 3);
    Check("合并拒绝旧 TURN/独立信令/仅中转/未知字段", !oj.ContainsKey("turnUrl") && !oj.ContainsKey("turnUser") && !oj.ContainsKey("turnPass") && !oj.ContainsKey("signalMode") && !oj.ContainsKey("signalUrl") && !oj.ContainsKey("allowP2P") && !oj.ContainsKey("evil") && !oj.ContainsKey("_internal"));
    Check("合并拒绝启用自动允许", (bool?)oj["autoAccept"] == false);
    var afterMerge = new HostConfig();
    Check("被拒绝字段不会写回磁盘", !File.ReadAllText(configPath, Encoding.UTF8).Contains("evil.example") && !File.ReadAllText(configPath, Encoding.UTF8).Contains("Turn") && !File.ReadAllText(configPath, Encoding.UTF8).Contains("signalUrl"));

    // 5. 损坏配置回退默认
    File.WriteAllText(configPath, "{not-json", new UTF8Encoding(false));
    var broken = new HostConfig();
    var bj = JsonNode.Parse(broken.ToJson())!.AsObject();
    Check("损坏配置回退默认值并标记首次运行", (string?)bj["quality"] == "standard" && broken.ConsumeNotice() == "first_run_ts3");

    Console.WriteLine($"SUMMARY: PASS={pass} FAIL={fail}");
    return fail == 0 ? 0 : 1;
}
finally
{
    try { Directory.Delete(temp, true); } catch { }
}
