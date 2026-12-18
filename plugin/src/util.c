/* TS3-ScreenShare 插件通用工具实现 */
#ifdef _WIN32
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <shlobj.h>
#include <bcrypt.h>
#else
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>
#endif
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "util.h"

#ifndef BCRYPT_USE_SYSTEM_PREFERRED_RNG
#define BCRYPT_USE_SYSTEM_PREFERRED_RNG 0x00000002
#endif

void sb_init(sb_t* sb)
{
    sb->cap  = 256;
    sb->len  = 0;
    sb->oom  = 0;
    sb->data = (char*)malloc(sb->cap);
    if (!sb->data) {
        sb->cap = 0;
        sb->oom = 1;
        return;
    }
    sb->data[0] = '\0';
}

void sb_free(sb_t* sb)
{
    free(sb->data);
    sb->data = NULL;
    sb->len = sb->cap = 0;
}

static int sb_reserve(sb_t* sb, size_t extra)
{
    if (sb->oom) return 0;
    if (sb->len + extra + 1 <= sb->cap) return 1;
    size_t ncap = sb->cap ? sb->cap * 2 : 256;
    while (ncap < sb->len + extra + 1) ncap *= 2;
    char* nd = (char*)realloc(sb->data, ncap);
    if (!nd) {
        sb->oom = 1;
        return 0;
    }
    sb->data = nd;
    sb->cap  = ncap;
    return 1;
}

void sb_appendn(sb_t* sb, const char* s, size_t n)
{
    if (!s || !n) return;
    if (!sb_reserve(sb, n)) return;
    memcpy(sb->data + sb->len, s, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

void sb_append(sb_t* sb, const char* s)
{
    if (!s) return;
    sb_appendn(sb, s, strlen(s));
}

void sb_appendf(sb_t* sb, const char* fmt, ...)
{
    char    tmp[1024];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(tmp, sizeof(tmp), fmt, ap);
    va_end(ap);
    if (n < 0) return;
    if ((size_t)n >= sizeof(tmp)) n = (int)sizeof(tmp) - 1;
    sb_appendn(sb, tmp, (size_t)n);
}

void sb_append_json_str(sb_t* sb, const char* s)
{
    sb_append(sb, "\"");
    if (s) {
        for (const unsigned char* p = (const unsigned char*)s; *p; ++p) {
            unsigned char c = *p;
            switch (c) {
                case '"': sb_append(sb, "\\\""); break;
                case '\\': sb_append(sb, "\\\\"); break;
                case '\b': sb_append(sb, "\\b"); break;
                case '\f': sb_append(sb, "\\f"); break;
                case '\n': sb_append(sb, "\\n"); break;
                case '\r': sb_append(sb, "\\r"); break;
                case '\t': sb_append(sb, "\\t"); break;
                default:
                    if (c < 0x20) sb_appendf(sb, "\\u%04x", c);
                    else sb_appendn(sb, (const char*)p, 1);
            }
        }
    }
    sb_append(sb, "\"");
}

const char* sb_cstr(const sb_t* sb)
{
    return sb->data ? sb->data : "";
}

/* ---------- 极简 JSON 读取 ---------- */

/* 查找 "key" 后的冒号位置，失败返回 NULL */
static const char* json_find_value(const char* json, const char* key)
{
    if (!json || !key) return NULL;
    char pat[96];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char* p = strstr(json, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != ':') return NULL;
    p++;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    return p;
}

static int hexval(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int append_utf8(char* out, size_t outsz, size_t* pos, unsigned cp)
{
    if (cp < 0x80) {
        if (*pos + 1 >= outsz) return 0;
        out[(*pos)++] = (char)cp;
    } else if (cp < 0x800) {
        if (*pos + 2 >= outsz) return 0;
        out[(*pos)++] = (char)(0xC0 | (cp >> 6));
        out[(*pos)++] = (char)(0x80 | (cp & 0x3F));
    } else if (cp < 0x10000) {
        if (*pos + 3 >= outsz) return 0;
        out[(*pos)++] = (char)(0xE0 | (cp >> 12));
        out[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[(*pos)++] = (char)(0x80 | (cp & 0x3F));
    } else {
        if (*pos + 4 >= outsz) return 0;
        out[(*pos)++] = (char)(0xF0 | (cp >> 18));
        out[(*pos)++] = (char)(0x80 | ((cp >> 12) & 0x3F));
        out[(*pos)++] = (char)(0x80 | ((cp >> 6) & 0x3F));
        out[(*pos)++] = (char)(0x80 | (cp & 0x3F));
    }
    return 1;
}

int json_get_string(const char* json, const char* key, char* out, size_t outsz)
{
    if (!out || outsz == 0) return 0;
    out[0] = '\0';
    const char* p = json_find_value(json, key);
    if (!p || *p != '"') return 0;
    p++;
    size_t pos = 0;
    while (*p && *p != '"') {
        unsigned char c = (unsigned char)*p++;
        if (c == '\\') {
            char e = *p++;
            switch (e) {
                case '"': c = '"'; break;
                case '\\': c = '\\'; break;
                case '/': c = '/'; break;
                case 'b': c = '\b'; break;
                case 'f': c = '\f'; break;
                case 'n': c = '\n'; break;
                case 'r': c = '\r'; break;
                case 't': c = '\t'; break;
                case 'u': {
                    unsigned cp = 0;
                    for (int i = 0; i < 4; ++i) {
                        int h = hexval(p[i]);
                        if (h < 0) { cp = 0xFFFD; break; }
                        cp = (cp << 4) | (unsigned)h;
                    }
                    p += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF) {
                        /* 代理对 */
                        if (p[0] == '\\' && p[1] == 'u') {
                            unsigned lo = 0;
                            for (int i = 0; i < 4; ++i) {
                                int h = hexval(p[2 + i]);
                                if (h < 0) { lo = 0; break; }
                                lo = (lo << 4) | (unsigned)h;
                            }
                            if (lo >= 0xDC00 && lo <= 0xDFFF) {
                                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                                p += 6;
                            }
                        }
                    }
                    if (!append_utf8(out, outsz, &pos, cp)) return 0;
                    continue;
                }
                default: c = (unsigned char)e;
            }
        }
        if (pos + 1 >= outsz) return 0;
        out[pos++] = (char)c;
    }
    if (*p != '"') return 0;
    out[pos] = '\0';
    return 1;
}

int json_get_int64(const char* json, const char* key, int64_t* out)
{
    const char* p = json_find_value(json, key);
    if (!p) return 0;
    if (*p != '-' && (*p < '0' || *p > '9')) return 0;
    char* end = NULL;
    long long v = strtoll(p, &end, 10);
    if (end == p) return 0;
    if (out) *out = (int64_t)v;
    return 1;
}

int json_get_bool(const char* json, const char* key, int* out)
{
    const char* p = json_find_value(json, key);
    if (!p) return 0;
    if (strncmp(p, "true", 4) == 0) { if (out) *out = 1; return 1; }
    if (strncmp(p, "false", 5) == 0) { if (out) *out = 0; return 1; }
    if (*p == '1' || *p == '0') { if (out) *out = (*p == '1'); return 1; }
    return 0;
}

/* ---------- Base64URL ---------- */

static const char B64URL[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

int b64url_encode(const unsigned char* in, size_t inlen, char* out, size_t outsz)
{
    if (!out || outsz == 0) return -1;
    size_t o = 0;
    size_t i = 0;
    while (i + 2 < inlen) {
        if (o + 4 >= outsz) return -1;
        unsigned v = ((unsigned)in[i] << 16) | ((unsigned)in[i + 1] << 8) | in[i + 2];
        out[o++] = B64URL[(v >> 18) & 63];
        out[o++] = B64URL[(v >> 12) & 63];
        out[o++] = B64URL[(v >> 6) & 63];
        out[o++] = B64URL[v & 63];
        i += 3;
    }
    if (i < inlen) {
        if (o + 3 >= outsz) return -1;
        unsigned v = (unsigned)in[i] << 16;
        if (i + 1 < inlen) v |= (unsigned)in[i + 1] << 8;
        out[o++] = B64URL[(v >> 18) & 63];
        out[o++] = B64URL[(v >> 12) & 63];
        if (i + 1 < inlen) out[o++] = B64URL[(v >> 6) & 63];
    }
    out[o] = '\0';
    return (int)o;
}

static int b64val(char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '-') return 62;
    if (c == '_') return 63;
    return -1;
}

int b64url_decode(const char* in, unsigned char* out, size_t outsz)
{
    if (!in || !out) return -1;
    size_t len = strlen(in);
    size_t o = 0;
    unsigned acc = 0;
    int bits = 0;
    for (size_t i = 0; i < len; ++i) {
        char c = in[i];
        if (c == '=' || c == '\r' || c == '\n') continue;
        int v = b64val(c);
        if (v < 0) return -1;
        acc = (acc << 6) | (unsigned)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o >= outsz) return -1;
            out[o++] = (unsigned char)((acc >> bits) & 0xFF);
        }
    }
    if (o >= outsz) return -1;
    out[o] = '\0';
    return (int)o;
}

/* ---------- 随机数与时间 ---------- */

int random_hex(char* out, size_t len)
{
    if (!out || len < 2 || (len & 1)) return -1;
    unsigned char raw[64];
    if (len / 2 > sizeof(raw)) return -1;
#ifdef _WIN32
    if (BCryptGenRandom(NULL, raw, (ULONG)(len / 2), BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return -1;
#else
    {
        size_t got = 0;
        while (got < len / 2) {
            ssize_t r = getrandom(raw + got, len / 2 - got, 0);
            if (r < 0) {
                if (errno == EINTR) continue;
                return -1;
            }
            got += (size_t)r;
        }
    }
#endif
    static const char H[] = "0123456789abcdef";
    for (size_t i = 0; i < len / 2; ++i) {
        out[i * 2]     = H[(raw[i] >> 4) & 0xF];
        out[i * 2 + 1] = H[raw[i] & 0xF];
    }
    out[len] = '\0';
    return 0;
}

uint64_t now_ms(void)
{
#ifdef _WIN32
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    ULARGE_INTEGER u;
    u.LowPart  = ft.dwLowDateTime;
    u.HighPart = ft.dwHighDateTime;
    /* 100ns 间隔，自 1601 起；减去 1970 差值 */
    return (u.QuadPart - 116444736000000000ULL) / 10000ULL;
#else
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000);
#endif
}

uint64_t now_tick_ms(void)
{
#ifdef _WIN32
    return (uint64_t)GetTickCount64();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000);
#endif
}

#ifdef _WIN32
/* ---------- 编码转换 ---------- */

int utf8_to_wide(const char* utf8, wchar_t* out, size_t outChars)
{
    if (!out || outChars == 0) return -1;
    out[0] = L'\0';
    if (!utf8) return 0;
    int n = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, out, (int)outChars);
    if (n <= 0) {
        out[outChars - 1] = L'\0';
        return -1;
    }
    return 0;
}

int wide_to_utf8(const wchar_t* wide, char* out, size_t outBytes)
{
    if (!out || outBytes == 0) return -1;
    out[0] = '\0';
    if (!wide) return 0;
    int n = WideCharToMultiByte(CP_UTF8, 0, wide, -1, out, (int)outBytes, NULL, NULL);
    if (n <= 0) {
        out[outBytes - 1] = '\0';
        return -1;
    }
    return 0;
}

/* ---------- 路径与日志 ---------- */

static void ensure_dir_tree(const wchar_t* dir)
{
    wchar_t tmp[MAX_PATH];
    size_t  n = wcslen(dir);
    if (n >= MAX_PATH) return;
    wcscpy(tmp, dir);
    for (size_t i = 0; i < n; ++i) {
        if (tmp[i] == L'\\' || tmp[i] == L'/') {
            if (i == 0 || (i == 2 && tmp[1] == L':')) continue;
            wchar_t saved = tmp[i];
            tmp[i] = L'\0';
            CreateDirectoryW(tmp, NULL);
            tmp[i] = saved;
        }
    }
    /* 创建最后一级目录本身 */
    CreateDirectoryW(tmp, NULL);
}

int get_appdata_dir(char* out, size_t outsz)
{
    if (!out || outsz == 0) return -1;
    out[0] = '\0';
    wchar_t dir[MAX_PATH];
    dir[0] = L'\0';

    /* 开发/测试覆盖：TS3SS_DATA_DIR 指定数据目录（生产环境默认使用 %APPDATA%\TS3ScreenShare） */
    wchar_t overrideDir[MAX_PATH];
    DWORD   on = GetEnvironmentVariableW(L"TS3SS_DATA_DIR", overrideDir, MAX_PATH);
    if (on > 0 && on < MAX_PATH) {
        wcsncpy(dir, overrideDir, MAX_PATH - 1);
        dir[MAX_PATH - 1] = L'\0';
    } else {
        wchar_t appdata[MAX_PATH];
        DWORD   n = GetEnvironmentVariableW(L"APPDATA", appdata, MAX_PATH);
        if (n == 0 || n >= MAX_PATH) {
            /* 退化：使用用户目录 */
            if (FAILED(SHGetFolderPathW(NULL, 0x001a /*CSIDL_APPDATA*/, NULL, 0, appdata))) return -1;
        }
        _snwprintf(dir, MAX_PATH, L"%s\\TS3ScreenShare", appdata);
        dir[MAX_PATH - 1] = L'\0';
    }
    ensure_dir_tree(dir);
    return wide_to_utf8(dir, out, outsz);
}

void plugin_log(const char* level, const char* fmt, ...)
{
    char dir[1024];
    if (get_appdata_dir(dir, sizeof(dir)) != 0) return;
    char path[1200];
    snprintf(path, sizeof(path), "%s\\logs\\plugin.log", dir);

    char logdir[1200];
    snprintf(logdir, sizeof(logdir), "%s\\logs", dir);
    wchar_t wlog[1200];
    if (utf8_to_wide(logdir, wlog, 1200) == 0) ensure_dir_tree(wlog);

    char line[2048];
    SYSTEMTIME st;
    GetLocalTime(&st);
    int prefix = snprintf(line, sizeof(line), "[%04d-%02d-%02d %02d:%02d:%02d.%03d][%s] ", st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond,
                          st.wMilliseconds, level ? level : "INFO");
    if (prefix < 0) prefix = 0;
    if ((size_t)prefix >= sizeof(line)) prefix = (int)sizeof(line) - 1;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line + prefix, sizeof(line) - (size_t)prefix, fmt, ap);
    va_end(ap);
    size_t len = strlen(line);
    if (len + 2 < sizeof(line)) {
        line[len++] = '\r';
        line[len++] = '\n';
        line[len]   = '\0';
    }
    FILE* f = fopen(path, "ab");
    if (f) {
        fwrite(line, 1, len, f);
        fclose(f);
    }
}
#else /* POSIX */
/* ---------- 编码转换（UTF-8 <-> UTF-32，Linux wchar_t 为 32 位） ---------- */

int utf8_to_wide(const char* utf8, wchar_t* out, size_t outChars)
{
    if (!out || outChars == 0) return -1;
    out[0] = L'\0';
    if (!utf8) return 0;
    const unsigned char* p = (const unsigned char*)utf8;
    size_t o = 0;
    while (*p) {
        uint32_t cp;
        int extra;
        if (*p < 0x80) {
            cp = *p;
            extra = 0;
        } else if ((*p & 0xE0) == 0xC0) {
            cp = *p & 0x1F;
            extra = 1;
        } else if ((*p & 0xF0) == 0xE0) {
            cp = *p & 0x0F;
            extra = 2;
        } else if ((*p & 0xF8) == 0xF0) {
            cp = *p & 0x07;
            extra = 3;
        } else {
            return -1;
        }
        p++;
        for (int i = 0; i < extra; ++i) {
            if ((*p & 0xC0) != 0x80) return -1;
            cp = (cp << 6) | (*p & 0x3F);
            p++;
        }
        if (cp == 0 || o + 1 >= outChars) {
            out[outChars - 1] = L'\0';
            return -1;
        }
        out[o++] = (wchar_t)cp;
    }
    out[o] = L'\0';
    return 0;
}

int wide_to_utf8(const wchar_t* wide, char* out, size_t outBytes)
{
    if (!out || outBytes == 0) return -1;
    out[0] = '\0';
    if (!wide) return 0;
    size_t o = 0;
    for (size_t i = 0; wide[i]; ++i) {
        uint32_t cp = (uint32_t)wide[i];
        unsigned char buf[4];
        size_t n;
        if (cp < 0x80) {
            buf[0] = (unsigned char)cp;
            n = 1;
        } else if (cp < 0x800) {
            buf[0] = (unsigned char)(0xC0 | (cp >> 6));
            buf[1] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 2;
        } else if (cp < 0x10000) {
            buf[0] = (unsigned char)(0xE0 | (cp >> 12));
            buf[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
            buf[2] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 3;
        } else {
            buf[0] = (unsigned char)(0xF0 | (cp >> 18));
            buf[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
            buf[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
            buf[3] = (unsigned char)(0x80 | (cp & 0x3F));
            n = 4;
        }
        if (o + n >= outBytes) {
            out[outBytes - 1] = '\0';
            return -1;
        }
        memcpy(out + o, buf, n);
        o += n;
    }
    out[o] = '\0';
    return 0;
}

/* ---------- 路径与日志 ---------- */

static void ensure_dir_tree(const char* dir)
{
    char tmp[PATH_MAX];
    size_t n = strlen(dir);
    if (n == 0 || n >= sizeof(tmp)) return;
    memcpy(tmp, dir, n + 1);
    for (size_t i = 1; i < n; ++i) {
        if (tmp[i] == '/') {
            tmp[i] = '\0';
            mkdir(tmp, 0700);
            tmp[i] = '/';
        }
    }
    mkdir(tmp, 0700);
}

int get_appdata_dir(char* out, size_t outsz)
{
    if (!out || outsz == 0) return -1;
    out[0] = '\0';
    char dir[PATH_MAX];
    const char* override_dir = getenv("TS3SS_DATA_DIR");
    if (override_dir && *override_dir) {
        snprintf(dir, sizeof(dir), "%s", override_dir);
    } else {
        const char* xdg = getenv("XDG_CONFIG_HOME");
        if (xdg && *xdg) {
            snprintf(dir, sizeof(dir), "%s/TS3ScreenShare", xdg);
        } else {
            const char* home = getenv("HOME");
            if (!home || !*home) return -1;
            snprintf(dir, sizeof(dir), "%s/.config/TS3ScreenShare", home);
        }
    }
    ensure_dir_tree(dir);
    if (strlen(dir) + 1 > outsz) return -1;
    memcpy(out, dir, strlen(dir) + 1);
    return 0;
}

void plugin_log(const char* level, const char* fmt, ...)
{
    char dir[PATH_MAX];
    if (get_appdata_dir(dir, sizeof(dir)) != 0) return;
    char logdir[PATH_MAX + 16];
    size_t dirlen = strlen(dir);
    if (dirlen + 6 > sizeof(logdir)) return;
    memcpy(logdir, dir, dirlen);
    memcpy(logdir + dirlen, "/logs", 6);
    ensure_dir_tree(logdir);
    char path[PATH_MAX * 2 + 64];
    size_t loglen = strlen(logdir);
    if (loglen + 12 > sizeof(path)) return;
    memcpy(path, logdir, loglen);
    memcpy(path + loglen, "/plugin.log", 12);

    char line[2048];
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    struct tm tm;
    localtime_r(&ts.tv_sec, &tm);
    int prefix = snprintf(line, sizeof(line), "[%04d-%02d-%02d %02d:%02d:%02d.%03d][%s] ", tm.tm_year + 1900, tm.tm_mon + 1,
                          tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec, (int)(ts.tv_nsec / 1000000), level ? level : "INFO");
    if (prefix < 0) prefix = 0;
    if ((size_t)prefix >= sizeof(line)) prefix = (int)sizeof(line) - 1;
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(line + prefix, sizeof(line) - (size_t)prefix, fmt, ap);
    va_end(ap);
    size_t len = strlen(line);
    if (len + 2 < sizeof(line)) {
        line[len++] = '\n';
        line[len] = '\0';
    }
    FILE* f = fopen(path, "ab");
    if (f) {
        fwrite(line, 1, len, f);
        fclose(f);
    }
}
#endif
