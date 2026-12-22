/*
 * TS3-ScreenShare 插件通用工具：字符串缓冲、JSON 读写、Base64URL、安全随机数、路径与日志
 */
#ifndef TS3SS_UTIL_H
#define TS3SS_UTIL_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    char*  data;
    size_t len;
    size_t cap;
    int    oom;
} sb_t;

void sb_init(sb_t* sb);
void sb_free(sb_t* sb);
void sb_append(sb_t* sb, const char* s);
void sb_appendn(sb_t* sb, const char* s, size_t n);
void sb_appendf(sb_t* sb, const char* fmt, ...);
void sb_append_json_str(sb_t* sb, const char* s);
const char* sb_cstr(const sb_t* sb);

/* 极简 JSON 字段读取（仅处理协议中固定结构；返回 1 表示找到） */
int json_get_string(const char* json, const char* key, char* out, size_t outsz);
int json_get_int64(const char* json, const char* key, int64_t* out);
int json_get_bool(const char* json, const char* key, int* out);

/* Base64URL（无 padding），输入为二进制，输出为 NUL 结尾字符串；返回值是输出长度或 -1 */
int b64url_encode(const unsigned char* in, size_t inlen, char* out, size_t outsz);
int b64url_decode(const char* in, unsigned char* out, size_t outsz);

/* 安全随机十六进制字符串（len 为字符数，偶数），返回 0 成功 */
int random_hex(char* out, size_t len);
uint64_t now_ms(void);
uint64_t now_tick_ms(void);

/* UTF-8 <-> UTF-16 */
int utf8_to_wide(const char* utf8, wchar_t* out, size_t outChars);
int wide_to_utf8(const wchar_t* wide, char* out, size_t outBytes);

/* 获取 %APPDATA%\TS3ScreenShare 目录（UTF-8），自动创建 */
int get_appdata_dir(char* out, size_t outsz);
void plugin_log(const char* level, const char* fmt, ...);

#ifdef __cplusplus
}
#endif

#endif
