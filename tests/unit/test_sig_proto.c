/* TS3 信令分片协议单元测试：容量边界、分片/重组、乱序、重复、缺片、冲突、超时、重放、并发、NACK */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "sig_proto.h"
#include "util.h"

static int g_pass = 0, g_fail = 0;
#define CHECK(cond, msg) do { if (cond) { g_pass++; printf("PASS: %s\n", msg); } else { g_fail++; printf("FAIL: %s (line %d)\n", msg, __LINE__); } } while (0)

typedef struct {
    int nack_calls;
    int timeout_calls;
    char last_id[40];
    int  last_missing;
} TickCtx;

static void tick_cb(void* ctx, const SigTickEvent* ev)
{
    TickCtx* t = (TickCtx*)ctx;
    if (ev->timed_out) t->timeout_calls++;
    else {
        t->nack_calls++;
        t->last_missing = ev->missing_count;
    }
    snprintf(t->last_id, sizeof(t->last_id), "%s", ev->id);
}

static SigChunk make_chunk(const char* k, const char* id, int gen, int seq, int n, int off, int len, uint32_t sum,
                           const unsigned char* data, int dlen)
{
    SigChunk c;
    memset(&c, 0, sizeof(c));
    snprintf(c.k, sizeof(c.k), "%s", k);
    snprintf(c.id, sizeof(c.id), "%s", id);
    c.gen = gen; c.seq = seq; c.n = n; c.off = off; c.len = len; c.sum = sum; c.data = data; c.data_len = (size_t)dlen;
    return c;
}

int main(void)
{
    sig_crc_init();

    /* 1. CRC32 标准向量 */
    CHECK(sig_crc32(0, "123456789", 9) == 0xCBF43926u, "crc32 standard vector");

    /* 2. 命令长度与容量（V1.1：sig_max_chunk_for 动态计算，含 reqId/peer） */
    {
        char json[4096];
        int jn = sig_build_sig_json(json, sizeof(json), "0123456789abcdef", 1700000000000ULL, "srvuid", "123", "0123456789abcdef",
                                    "o", "0123456789abcdef", 1, 2, 0, 100, 0xABCDEF01u, 1, "req12345678", "peer0123456789", "AAAA");
        CHECK(jn > 0, "sig_build_sig_json ok");
        int cl = sig_cmd_len(jn);
        CHECK(cl == 5 + (jn * 4 + 2) / 3, "sig_cmd_len matches base64url formula");
        int cap = sig_max_chunk_for(1000, "0123456789abcdef", 1700000000000ULL, "srvuid", "123", "0123456789abcdef", "o",
                                    "0123456789abcdef0123", 1, "req12345678", "peer0123456789");
        CHECK(cap > 0 && cap <= 1024, "dynamic chunk capacity positive and bounded");
        /* 用真实容量构造全尺寸片（最终字段最坏长度），检查最终命令长度不超过 1000 */
        unsigned char payload[1024];
        for (int i = 0; i < 1024; ++i) payload[i] = (unsigned char)(i * 37 + 11);
        char b64[1600];
        b64url_encode(payload, (size_t)cap, b64, sizeof(b64));
        int maxlen = sig_cmd_len(sig_build_sig_json(json, sizeof(json), "0123456789abcdef", 1700000000000ULL, "srvuid", "123", "0123456789abcdef",
                                                    "o", "0123456789abcdef0123", 999, 999, 99999, SIG_MAX_MESSAGE, 0xFFFFFFFFu, 1, "req12345678",
                                                    "peer0123456789", b64));
        CHECK(maxlen <= 1000, "chunk at capacity fits within 1000-byte command");
        char b64b[1600];
        b64url_encode(payload, (size_t)(cap + 64), b64b, sizeof(b64b));
        int overlen = sig_cmd_len(sig_build_sig_json(json, sizeof(json), "0123456789abcdef", 1700000000000ULL, "srvuid", "123", "0123456789abcdef",
                                                     "o", "0123456789abcdef0123", 999, 999, 99999, SIG_MAX_MESSAGE, 0xFFFFFFFFu, 1, "req12345678",
                                                     "peer0123456789", b64b));
        CHECK(overlen > 1000, "64 bytes over capacity exceeds limit");
        CHECK(sig_chunk_capacity(1000, 1000) == 0 && sig_chunk_capacity(1000, 1200) == 0, "capacity rejects no room");
        CHECK(sig_chunk_count(0, 100) <= 0 && sig_chunk_count(24577, 100) <= 0, "chunk count rejects invalid len");
        CHECK(sig_chunk_count(24576, 200) <= SIG_MAX_CHUNKS && sig_chunk_count(24576, 200) > 0, "chunk count accepts max message");
    }

    /* 3. 往返：真实大小 SDP（约 6 KB）分片 → 乱序 + 重复 → 完整且只交付一次 */
    {
        int len = 6300;
        unsigned char* msg = (unsigned char*)malloc((size_t)len);
        for (int i = 0; i < len; ++i) msg[i] = (unsigned char)((i * 131 + 7) & 0xFF);
        uint32_t sum = sig_crc32(0, msg, (size_t)len);
        int cap = 200; /* 模拟每片 200 字节（实际约 550） */
        int n = sig_chunk_count(len, cap);
        CHECK(n > 1 && n <= SIG_MAX_CHUNKS, "message splits into chunks");

        SigAssembler a; sig_asm_init(&a);
        SigComplete done; int st = -1;
        int delivered = 0;
        /* 先送偶数片，再乱序送奇数片，并穿插重复 */
        for (int pass = 0; pass < 2; ++pass) {
            for (int s = pass == 0 ? 0 : 1; s < n; s += 2) {
                int off = s * cap, clen = (off + cap <= len) ? cap : (len - off);
                SigChunk c = make_chunk("o", "0123456789abcdef0123", 3, s, n, off, len, sum, msg + off, clen);
                st = sig_asm_add(&a, &c, 1000, &done);
                if (st == SIG_ADD_COMPLETE) {
                    delivered++;
                    CHECK(done.len == len && memcmp(done.data, msg, (size_t)len) == 0, "reassembled message matches");
                    CHECK(strcmp(done.id, "0123456789abcdef0123") == 0 && done.gen == 3 && strcmp(done.k, "o") == 0, "complete metadata");
                }
            }
        }
        CHECK(delivered == 1, "delivered exactly once");
        /* 重放所有片：都不应再次交付 */
        int replay_complete = 0;
        for (int s = 0; s < n; ++s) {
            int off = s * cap, clen = (off + cap <= len) ? cap : (len - off);
            SigChunk c = make_chunk("o", "0123456789abcdef0123", 3, s, n, off, len, sum, msg + off, clen);
            if (sig_asm_add(&a, &c, 1500, &done) == SIG_ADD_COMPLETE) replay_complete++;
        }
        CHECK(replay_complete == 0, "replayed chunks never deliver twice");
        free(msg);
    }

    /* 4. 重复片不增加计数；冲突片拒绝且不破坏已收数据 */
    {
        int len = 1000, cap = 100, n = 10;
        unsigned char* msg = (unsigned char*)malloc((size_t)len);
        memset(msg, 0x5A, (size_t)len);
        uint32_t sum = sig_crc32(0, msg, (size_t)len);
        SigAssembler a; sig_asm_init(&a);
        SigComplete done;
        SigChunk c0 = make_chunk("a", "aaaaaaaaaaaaaaaa", 1, 0, n, 0, len, sum, msg, cap);
        CHECK(sig_asm_add(&a, &c0, 100, &done) == SIG_ADD_ACCEPTED, "first chunk accepted");
        CHECK(sig_asm_add(&a, &c0, 110, &done) == SIG_ADD_DUPLICATE, "duplicate chunk detected");
        unsigned char bad[100]; memset(bad, 0x00, sizeof(bad));
        SigChunk cbad = make_chunk("a", "aaaaaaaaaaaaaaaa", 1, 0, n, 0, len, sum, bad, cap);
        CHECK(sig_asm_add(&a, &cbad, 120, &done) == SIG_ADD_CONFLICT, "conflicting chunk rejected");
        SigChunk cmeta = make_chunk("a", "aaaaaaaaaaaaaaaa", 2, 1, n, 100, len, sum, msg + 100, cap);
        CHECK(sig_asm_add(&a, &cmeta, 130, &done) == SIG_ADD_CONFLICT, "generation mismatch rejected");
        /* 完成其余分片仍能正确交付 */
        for (int s = 1; s < n; ++s) {
            SigChunk c = make_chunk("a", "aaaaaaaaaaaaaaaa", 1, s, n, s * cap, len, sum, msg + s * cap, cap);
            int st2 = sig_asm_add(&a, &c, 140 + s, &done);
            if (s == n - 1) CHECK(st2 == SIG_ADD_COMPLETE, "completes after conflict/duplicate");
        }
        free(msg);
    }

    /* 5. 缺片时 NACK 与超时 */
    {
        int len = 1000, cap = 100, n = 10;
        unsigned char* msg = (unsigned char*)malloc((size_t)len);
        for (int i = 0; i < len; ++i) msg[i] = (unsigned char)i;
        uint32_t sum = sig_crc32(0, msg, (size_t)len);
        SigAssembler a; sig_asm_init(&a);
        SigComplete done;
        TickCtx tc; memset(&tc, 0, sizeof(tc));
        SigChunk c0 = make_chunk("o", "bbbbbbbbbbbbbbbb", 1, 0, n, 0, len, sum, msg, cap);
        sig_asm_add(&a, &c0, 1000, &done);
        /* 未到 NACK 间隔：无事件 */
        CHECK(sig_asm_tick(&a, 1000 + 500, 1500, 9000, 2, 10000, tick_cb, &tc) == 0, "no tick event before nack interval");
        /* 到达间隔：NACK，缺失 9 片 */
        CHECK(sig_asm_tick(&a, 1000 + 1500, 1500, 9000, 2, 10000, tick_cb, &tc) == 1, "nack emitted");
        CHECK(tc.nack_calls == 1 && tc.last_missing == 9, "nack reports 9 missing chunks");
        /* 第二次 NACK */
        CHECK(sig_asm_tick(&a, 1000 + 3000, 1500, 9000, 2, 10000, tick_cb, &tc) == 1, "second nack emitted");
        CHECK(tc.nack_calls == 2, "two nacks total");
        /* 超过 max_nack 后不再 NACK */
        CHECK(sig_asm_tick(&a, 1000 + 4500, 1500, 9000, 2, 10000, tick_cb, &tc) == 0, "no more nack after max_nack");
        /* 超过 expire 超时清理 */
        CHECK(sig_asm_tick(&a, 1000 + 9500, 1500, 9000, 2, 10000, tick_cb, &tc) == 1 && tc.timeout_calls == 1, "timeout event after expire");
        CHECK(a.e[0].used == 0, "timed out entry released");
        /* 超时后到达的旧分片作为新消息重新开始（交由上层 gen 过滤），不会完成 */
        int st2 = sig_asm_add(&a, &c0, 20000, &done);
        CHECK(st2 == SIG_ADD_ACCEPTED, "late chunk after timeout starts fresh entry");
        free(msg);
    }

    /* 6. 坏 CRC：完整后校验失败，拒绝交付并清理 */
    {
        int len = 300, cap = 100, n = 3;
        unsigned char msg[300];
        for (int i = 0; i < len; ++i) msg[i] = (unsigned char)(i ^ 0x55);
        uint32_t sum = sig_crc32(0, msg, (size_t)len) ^ 0x1u; /* 故意错误 */
        SigAssembler a; sig_asm_init(&a);
        SigComplete done;
        int last = -1;
        for (int s = 0; s < n; ++s) {
            SigChunk c = make_chunk("o", "cccccccccccccccc", 1, s, n, s * cap, len, sum, msg + s * cap, cap);
            last = sig_asm_add(&a, &c, 100 + s, &done);
        }
        CHECK(last == SIG_ADD_CONFLICT, "bad crc rejected");
        CHECK(a.e[0].used == 0, "bad crc entry released");
        /* 同样消息 ID 重新以正确 sum 发送仍可交付 */
        uint32_t goodsum = sig_crc32(0, msg, (size_t)len);
        for (int s = 0; s < n; ++s) {
            SigChunk c = make_chunk("o", "cccccccccccccccc", 1, s, n, s * cap, len, goodsum, msg + s * cap, cap);
            last = sig_asm_add(&a, &c, 200 + s, &done);
        }
        CHECK(last == SIG_ADD_COMPLETE, "resend with correct crc completes");
    }

    /* 7. 并发 4 个消息（V1.1.2 Trickle：SDP/候选/控制并发）互不干扰；第 5 个占满返回 FULL */
    {
        int len = 500, cap = 100, n = 5;
        unsigned char m[4][500];
        uint32_t sm[4];
        char ids[4][24] = { "1111111111111111", "2222222222222222", "3333333333333333", "4444444444444444" };
        for (int k = 0; k < 4; ++k) {
            for (int i = 0; i < len; ++i) m[k][i] = (unsigned char)(i * (k + 1) + k);
            sm[k] = sig_crc32(0, m[k], (size_t)len);
        }
        SigAssembler a; sig_asm_init(&a);
        SigComplete done;
        /* 4 个消息各加入第 1 片 */
        for (int k = 0; k < 4; ++k) {
            SigChunk c = make_chunk("o", ids[k], 1, 0, n, 0, len, sm[k], m[k], cap);
            CHECK(sig_asm_add(&a, &c, 100 + k, &done) == SIG_ADD_ACCEPTED, "concurrent message chunk accepted");
        }
        /* 第五条消息：重组器已满（4 槽） */
        unsigned char m5[500];
        for (int i = 0; i < len; ++i) m5[i] = (unsigned char)(i * 7);
        uint32_t s5 = sig_crc32(0, m5, (size_t)len);
        SigChunk c5 = make_chunk("o", "5555555555555555", 1, 0, n, 0, len, s5, m5, cap);
        CHECK(sig_asm_add(&a, &c5, 100, &done) == SIG_ADD_FULL, "fifth concurrent message rejected as full");
        /* 交替放完 4 条消息的剩余片，确认互不干扰 */
        int completed[4] = {0, 0, 0, 0};
        for (int s = 1; s < n; ++s) {
            for (int k = 0; k < 4; ++k) {
                SigChunk c = make_chunk("o", ids[k], 1, s, n, s * cap, len, sm[k], m[k] + s * cap, cap);
                int st = sig_asm_add(&a, &c, 200 + s * 10 + k, &done);
                if (st == SIG_ADD_COMPLETE) {
                    completed[k] = 1;
                    CHECK(memcmp(done.data, m[k], (size_t)len) == 0, "concurrent payload correct");
                }
            }
        }
        CHECK(completed[0] == 1 && completed[1] == 1 && completed[2] == 1 && completed[3] == 1, "four concurrent messages complete independently");
    }

    /* 8. 参数边界 */
    {
        SigAssembler a; sig_asm_init(&a);
        SigComplete done;
        SigChunk c = make_chunk("o", "id", 1, 0, 1, 0, 10, 0, (const unsigned char*)"x", 1);
        CHECK(sig_asm_add(&a, &c, 0, &done) == SIG_ADD_INVALID, "invalid id too short handled");
        c = make_chunk("o", "dddddddddddddddd", 1, 5, 2, 0, 10, 0, (const unsigned char*)"x", 1);
        CHECK(sig_asm_add(&a, &c, 0, &done) == SIG_ADD_INVALID, "seq out of range rejected");
        c = make_chunk("o", "dddddddddddddddd", 1, 0, 1, 100, 10, 0, (const unsigned char*)"x", 1);
        CHECK(sig_asm_add(&a, &c, 0, &done) == SIG_ADD_INVALID, "offset out of range rejected");
        c = make_chunk("o", "dddddddddddddddd", 1, 0, 999, 0, 10, 0, (const unsigned char*)"x", 1);
        CHECK(sig_asm_add(&a, &c, 0, &done) == SIG_ADD_INVALID, "too many chunks rejected");
    }

    printf("\nSUMMARY: PASS=%d FAIL=%d\n", g_pass, g_fail);
    return g_fail == 0 ? 0 : 1;
}
