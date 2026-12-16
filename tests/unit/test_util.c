/* 协议工具单元测试：字符串缓冲、JSON 读取/转义、Base64URL、安全随机数 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "util.h"

static int g_pass = 0;
static int g_fail = 0;

#define CHECK(cond, msg) do { \
    if (cond) { g_pass++; printf("PASS: %s\n", msg); } \
    else { g_fail++; printf("FAIL: %s (line %d)\n", msg, __LINE__); } \
} while (0)

int main(void)
{
    /* 1. 字符串缓冲与 JSON 字符串转义 */
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "hello");
    sb_append(&sb, "world");
    sb_appendf(&sb, "-%d", 42);
    CHECK(strcmp(sb_cstr(&sb), "helloworld-42") == 0, "string builder append/appendf");
    sb_free(&sb);

    sb_init(&sb);
    sb_append_json_str(&sb, "a\"b\\c\nd");
    CHECK(strcmp(sb_cstr(&sb), "\"a\\\"b\\\\c\\nd\"") == 0, "json string escaping");
    sb_free(&sb);

    /* 2. JSON 字段读取 */
    const char* json = "{\"v\":1,\"t\":\"STATE\",\"name\":\"测试 \\\"引号\\\" \\\\ 斜杠\",\"ok\":true,\"neg\":-5,\"u\":\"\\u4e2d\\u6587\"}";
    char name[128] = "";
    char u[32] = "";
    int64_t v = 0, neg = 0;
    int ok = 0;
    CHECK(json_get_int64(json, "v", &v) && v == 1, "json_get_int64 v");
    CHECK(json_get_int64(json, "neg", &neg) && neg == -5, "json_get_int64 negative");
    CHECK(json_get_bool(json, "ok", &ok) && ok == 1, "json_get_bool true");
    CHECK(json_get_string(json, "t", name, sizeof(name)) && strcmp(name, "STATE") == 0, "json_get_string simple");
    CHECK(json_get_string(json, "name", name, sizeof(name)) && strcmp(name, "测试 \"引号\" \\ 斜杠") == 0, "json_get_string escaped/utf8");
    CHECK(json_get_string(json, "u", u, sizeof(u)) && strcmp(u, "中文") == 0, "json_get_string \\uXXXX");
    CHECK(!json_get_string(json, "missing", name, sizeof(name)), "json_get_string missing key");
    CHECK(json_get_int64("{", "v", &v) == 0, "json malformed input safe");

    /* 3. Base64URL 已知向量 */
    char b64[64];
    CHECK(b64url_encode((const unsigned char*)"hello", 5, b64, sizeof(b64)) == 7 && strcmp(b64, "aGVsbG8") == 0, "base64url known vector hello");
    unsigned char out[64];
    int n = b64url_decode("aGVsbG8", out, sizeof(out) - 1);
    CHECK(n == 5 && memcmp(out, "hello", 5) == 0, "base64url decode hello");
    CHECK(b64url_decode("!!!", out, sizeof(out)) < 0, "base64url rejects invalid chars");

    /* 4. 任意二进制往返 */
    unsigned char bin[256];
    for (int i = 0; i < 256; ++i) bin[i] = (unsigned char)i;
    char enc[512];
    int elen = b64url_encode(bin, sizeof(bin), enc, sizeof(enc));
    CHECK(elen > 0, "base64url encode 256 bytes");
    unsigned char dec[512];
    int dlen = b64url_decode(enc, dec, sizeof(dec));
    CHECK(dlen == 256 && memcmp(bin, dec, 256) == 0, "base64url binary roundtrip");
    CHECK(b64url_encode(bin, 256, enc, 8) < 0, "base64url output buffer bounds");

    /* 5. 安全随机十六进制 */
    char h1[33], h2[33];
    CHECK(random_hex(h1, 32) == 0 && strlen(h1) == 32, "random_hex length 32");
    int hexok = 1;
    for (int i = 0; i < 32; ++i) {
        char c = h1[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) hexok = 0;
    }
    CHECK(hexok, "random_hex charset");
    CHECK(random_hex(h2, 32) == 0 && strcmp(h1, h2) != 0, "random_hex distinct outputs");
    CHECK(random_hex(h1, 3) != 0, "random_hex rejects odd length");

    printf("\nSUMMARY: PASS=%d FAIL=%d\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
