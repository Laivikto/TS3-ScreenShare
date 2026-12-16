/*
 * TS3-ScreenShare V1.1 TS3 信令分片协议（纯逻辑，不依赖 TS3 SDK / Win32）
 *
 * 用于在 TeamSpeak 插件命令（每条约 1000 字节的 TSS1 封装）上可靠传输
 * WebRTC 的完整 SDP（offer/answer）。所有校验均在接收端完成：
 *   - 分片：k(offer/answer)、id(消息 ID)、gen(协商代次)、seq、n、off、len、sum(CRC32)、p(数据 base64url)
 *   - 接收端按 seq/off 重组，支持乱序、重复；冲突（同 seq 数据不同）丢弃该片并报告
 *   - 完整后校验总长度与 CRC32，只交付一次；已交付的消息 ID 再次到达返回 ALREADY_DELIVERED
 *   - 定时器驱动 NACK（有限次补发请求）与超时清理
 *   - 每条消息硬上限 24 KiB、128 片；每个重组器最多 2 条并发消息、16 条已交付记录
 */
#ifndef TS3SS_SIG_PROTO_H
#define TS3SS_SIG_PROTO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SIG_MAX_CHUNKS     128
#define SIG_MAX_MESSAGE    24576
#define SIG_ASM_ENTRIES    4
#define SIG_ASM_DELIVERED  16
#define SIG_MAX_PAYLOAD    1024

/* CRC32（zlib 兼容多项式 0xEDB88320） */
void     sig_crc_init(void);
uint32_t sig_crc32(uint32_t crc, const void* data, size_t len);

/* 发送端分片规划：
 *   max_cmd_len  : 最终 TSS1|base64url JSON 命令的字节上限（含前缀）
 *   base_cmd_len : 用空数据片构造出的完整命令长度
 * 返回每片原始数据最大字节数（>=1）或 0（无法分片） */
int sig_chunk_capacity(int max_cmd_len, int base_cmd_len);
int sig_chunk_count(int len, int cap);

/* 构造分片 d JSON 对象文本（不含外层 TSS1 包装）。
 * 返回写入字节数，或 -1（缓冲不足/参数非法）。 */
int sig_build_chunk_json(char* out, size_t outsz, const char* k, const char* id, int seq, int n, int off, int len, uint32_t sum,
                         int gen, const char* reqId, const char* peer, const unsigned char* payload, int payload_len);

/* 构造完整的 TS3 插件命令 JSON 文本（外层 TSS1 封装之前的 JSON），
 * 即：{"v":1,"t":"SIG","mid":"...","ts":...,"s":"...","c":"...","sid":"...",<分片字段>,"reqId":...,"peer":...}
 * 返回写入字节数，或 -1。payload_b64 为已编码的 base64url 分片数据（可为空串）。 */
int sig_build_sig_json(char* out, size_t outsz, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid,
                       const char* k, const char* id, int seq, int n, int off, int len, uint32_t sum, int gen, const char* reqId,
                       const char* peer, const char* payload_b64);

/* 构造 SIG_CTRL 控制消息 JSON（ready/nack/ack/bye/restart），
 * 即：{"v":1,"t":"SIG_CTRL","mid":"...","ts":...,"s":"...","c":"...","sid":"...","ctrl":"...","gen":...,"id":"...",
 *     "reqId":...,"peer":...,"missing":[..]}
 * 返回写入字节数，或 -1。id/reqId/peer 与 missing 可为 NULL/空。 */
int sig_build_ctrl_json(char* out, size_t outsz, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid,
                        const char* ctrl, const char* id, int gen, const char* reqId, const char* peer, const int* missing,
                        int missing_count);

/* 计算最终 TSS1|base64url(JSON) 命令的字节长度（len 为 JSON 字节数） */
int sig_cmd_len(int json_len);

/* 在 1..SIG_MAX_PAYLOAD 内找出使最终命令 <= max_cmd_len 的最大分片载荷字节数；
 * 用“最坏情况”字段长度（id/reqId/peer 等）构造消息后测量，保证任意片都不超限。
 * 返回 0 表示无法容纳。 */
int sig_max_chunk_for(int max_cmd_len, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid, const char* k,
                      const char* id, int gen, const char* reqId, const char* peer);

typedef struct {
    char                 k[16];
    char                 id[40];
    int                  gen;
    int                  seq;
    int                  n;
    int                  off;
    int                  len;
    uint32_t             sum;
    const unsigned char* data;
    size_t               data_len;
} SigChunk;

typedef struct {
    char                 id[40];
    char                 k[16];
    int                  gen;
    const unsigned char* data;
    int                  len;
} SigComplete;

enum {
    SIG_ADD_ACCEPTED          = 0,
    SIG_ADD_COMPLETE          = 1,
    SIG_ADD_DUPLICATE         = 2,
    SIG_ADD_ALREADY_DELIVERED = 3,
    SIG_ADD_CONFLICT          = 4,
    SIG_ADD_INVALID           = 5,
    SIG_ADD_FULL              = 6
};

typedef struct {
    int            used;
    int            complete;
    int            delivered;
    char           id[40];
    char           k[16];
    int            gen;
    int            n;
    int            len;
    uint32_t       sum;
    unsigned char* buf;
    int            got[SIG_MAX_CHUNKS];
    int            offs[SIG_MAX_CHUNKS];
    int            lens[SIG_MAX_CHUNKS];
    int            got_count;
    int            nack_count;
    uint64_t       first_tick;
    uint64_t       last_tick;
} SigEntry;

typedef struct {
    SigEntry e[SIG_ASM_ENTRIES];
    struct {
        char     id[40];
        int      gen;
        uint64_t tick;
    } done[SIG_ASM_DELIVERED];
    int      done_idx;
    int      done_count;
} SigAssembler;

typedef struct {
    char                 id[40];
    char                 k[16];
    int                  gen;
    int                  missing[SIG_MAX_CHUNKS];
    int                  missing_count;
    int                  timed_out;
} SigTickEvent;

typedef void (*sig_tick_cb)(void* ctx, const SigTickEvent* ev);

void sig_asm_init(SigAssembler* a);
void sig_asm_clear(SigAssembler* a);

/* 添加分片。返回 SIG_ADD_*。
 * 当返回 SIG_ADD_COMPLETE 时，out 填充完成消息（data 指向条目内部缓冲，
 * 有效期至该条目被回收/覆盖或下一次 sig_asm_add/sig_asm_tick 之前）。 */
int sig_asm_add(SigAssembler* a, const SigChunk* c, uint64_t now_tick, SigComplete* out);

/* 定时驱动：对未完成条目发出 NACK（最多 max_nack 次，间隔 nack_after_ms），
 * 超过 expire_ms 则清理并报告 TIMEOUT；已交付条目在 keep_done_ms 后回收缓冲。 */
int sig_asm_tick(SigAssembler* a, uint64_t now_tick, uint64_t nack_after_ms, uint64_t expire_ms, int max_nack, uint64_t keep_done_ms,
                 sig_tick_cb cb, void* ctx);

#ifdef __cplusplus
}
#endif

#endif
