/* TS3-ScreenShare V1.1 TS3 信令分片协议实现（纯逻辑，可单元测试） */
#include "sig_proto.h"
#include "util.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint32_t g_crc_table[256];
static int      g_crc_ready = 0;

void sig_crc_init(void)
{
    for (uint32_t i = 0; i < 256; ++i) {
        uint32_t c = i;
        for (int k = 0; k < 8; ++k) c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
        g_crc_table[i] = c;
    }
    g_crc_ready = 1;
}

uint32_t sig_crc32(uint32_t crc, const void* data, size_t len)
{
    if (!g_crc_ready) sig_crc_init();
    const unsigned char* p = (const unsigned char*)data;
    crc ^= 0xFFFFFFFFu;
    while (len--) crc = g_crc_table[(crc ^ *p++) & 0xFF] ^ (crc >> 8);
    return crc ^ 0xFFFFFFFFu;
}

int sig_chunk_capacity(int max_cmd_len, int base_cmd_len)
{
    if (max_cmd_len <= 5 || base_cmd_len < 0) return 0;
    /* 最终命令 = 5 + ceil(4*J/3) <= max_cmd_len，J 为外层 JSON 字节数（J = J0 + B，B 为 p 的 base64url 长度）。
     * J_max = floor((max_cmd_len - 5) * 3 / 4)。
     * base_cmd_len 是 p 为空时的命令长度，可反推 J0 的上界：J0 <= floor((base_cmd_len - 5) * 3 / 4)。
     * B = ceil(P/3)*4 <= J_max - J0 => P <= floor((J_max - J0)/4) * 3。 */
    int jmax = ((max_cmd_len - 5) * 3) / 4;
    int j0   = base_cmd_len > 5 ? ((base_cmd_len - 5) * 3) / 4 : 0;
    int room = jmax - j0;
    if (room < 4) return 0;
    int cap = (room / 4) * 3;
    if (cap > SIG_MAX_PAYLOAD) cap = SIG_MAX_PAYLOAD;
    if (cap > SIG_MAX_MESSAGE) cap = SIG_MAX_MESSAGE;
    if (cap < 1) return 0;
    return cap;
}

int sig_chunk_count(int len, int cap)
{
    if (len <= 0 || cap <= 0) return -1;
    if (len > SIG_MAX_MESSAGE) return -1;
    int n = (len + cap - 1) / cap;
    if (n > SIG_MAX_CHUNKS) return -1;
    return n;
}

int sig_build_chunk_json(char* out, size_t outsz, const char* k, const char* id, int seq, int n, int off, int len, uint32_t sum, int gen,
                         const char* reqId, const char* peer, const unsigned char* payload, int payload_len)
{
    if (!out || outsz == 0 || !k || !id || payload_len < 0) return -1;
    if (payload_len > SIG_MAX_PAYLOAD) return -1;
    if (payload_len > 0 && !payload) return -1;

    char b64[(SIG_MAX_PAYLOAD / 3 + 2) * 4 + 8];
    if (payload_len > 0) {
        if (b64url_encode(payload, (size_t)payload_len, b64, sizeof(b64)) < 0) return -1;
    } else {
        b64[0] = '\0';
    }

    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"k\":");
    sb_append_json_str(&sb, k);
    sb_append(&sb, ",\"id\":");
    sb_append_json_str(&sb, id);
    sb_append(&sb, ",\"seq\":");
    sb_appendf(&sb, "%d", seq);
    sb_append(&sb, ",\"n\":");
    sb_appendf(&sb, "%d", n);
    sb_append(&sb, ",\"off\":");
    sb_appendf(&sb, "%d", off);
    sb_append(&sb, ",\"len\":");
    sb_appendf(&sb, "%d", len);
    sb_appendf(&sb, ",\"sum\":\"%08x\"", (unsigned)sum);
    sb_append(&sb, ",\"gen\":");
    sb_appendf(&sb, "%d", gen);
    if (reqId && reqId[0]) {
        sb_append(&sb, ",\"reqId\":");
        sb_append_json_str(&sb, reqId);
    }
    if (peer && peer[0]) {
        sb_append(&sb, ",\"peer\":");
        sb_append_json_str(&sb, peer);
    }
    sb_append(&sb, ",\"p\":");
    sb_append_json_str(&sb, b64);
    sb_append(&sb, "}");
    if (sb.oom || sb.len + 1 > outsz) {
        sb_free(&sb);
        return -1;
    }
    memcpy(out, sb_cstr(&sb), sb.len + 1);
    int r = (int)sb.len;
    sb_free(&sb);
    return r;
}

int sig_cmd_len(int json_len)
{
    if (json_len < 0) return -1;
    /* 5 字节前缀 "TSS1|" + base64url 长度（无 padding） = (n*4+2)/3 */
    return 5 + (json_len * 4 + 2) / 3;
}

int sig_build_sig_json(char* out, size_t outsz, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid,
                       const char* k, const char* id, int seq, int n, int off, int len, uint32_t sum, int gen, const char* reqId,
                       const char* peer, const char* payload_b64)
{
    if (!out || outsz == 0 || !mid || !srvUid || !chStr || !sid || !k || !id || !payload_b64) return -1;
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"v\":1,\"t\":\"SIG\",\"mid\":");
    sb_append_json_str(&sb, mid);
    sb_appendf(&sb, ",\"ts\":%llu,\"s\":", (unsigned long long)ts);
    sb_append_json_str(&sb, srvUid);
    sb_append(&sb, ",\"c\":");
    sb_append_json_str(&sb, chStr);
    sb_append(&sb, ",\"sid\":");
    sb_append_json_str(&sb, sid);
    sb_append(&sb, ",\"k\":");
    sb_append_json_str(&sb, k);
    sb_append(&sb, ",\"id\":");
    sb_append_json_str(&sb, id);
    sb_appendf(&sb, ",\"seq\":%d,\"n\":%d,\"off\":%d,\"len\":%d,\"sum\":\"%08x\",\"gen\":%d", seq, n, off, len, (unsigned)sum, gen);
    if (reqId && reqId[0]) {
        sb_append(&sb, ",\"reqId\":");
        sb_append_json_str(&sb, reqId);
    }
    if (peer && peer[0]) {
        sb_append(&sb, ",\"peer\":");
        sb_append_json_str(&sb, peer);
    }
    sb_append(&sb, ",\"p\":");
    sb_append_json_str(&sb, payload_b64);
    sb_append(&sb, "}");
    if (sb.oom || sb.len + 1 > outsz) {
        sb_free(&sb);
        return -1;
    }
    memcpy(out, sb_cstr(&sb), sb.len + 1);
    int r = (int)sb.len;
    sb_free(&sb);
    return r;
}

int sig_build_ctrl_json(char* out, size_t outsz, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid,
                        const char* ctrl, const char* id, int gen, const char* reqId, const char* peer, const int* missing,
                        int missing_count)
{
    if (!out || outsz == 0 || !mid || !srvUid || !chStr || !sid || !ctrl) return -1;
    if (missing_count < 0 || missing_count > SIG_MAX_CHUNKS) return -1;
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"v\":1,\"t\":\"SIG_CTRL\",\"mid\":");
    sb_append_json_str(&sb, mid);
    sb_appendf(&sb, ",\"ts\":%llu,\"s\":", (unsigned long long)ts);
    sb_append_json_str(&sb, srvUid);
    sb_append(&sb, ",\"c\":");
    sb_append_json_str(&sb, chStr);
    sb_append(&sb, ",\"sid\":");
    sb_append_json_str(&sb, sid);
    sb_append(&sb, ",\"ctrl\":");
    sb_append_json_str(&sb, ctrl);
    sb_appendf(&sb, ",\"gen\":%d", gen);
    if (id && id[0]) {
        sb_append(&sb, ",\"id\":");
        sb_append_json_str(&sb, id);
    }
    if (reqId && reqId[0]) {
        sb_append(&sb, ",\"reqId\":");
        sb_append_json_str(&sb, reqId);
    }
    if (peer && peer[0]) {
        sb_append(&sb, ",\"peer\":");
        sb_append_json_str(&sb, peer);
    }
    if (missing_count > 0) {
        sb_append(&sb, ",\"missing\":[");
        for (int i = 0; i < missing_count && i < 64; ++i) sb_appendf(&sb, "%s%d", i ? "," : "", missing[i]);
        sb_append(&sb, "]");
    }
    sb_append(&sb, "}");
    if (sb.oom || sb.len + 1 > outsz) {
        sb_free(&sb);
        return -1;
    }
    memcpy(out, sb_cstr(&sb), sb.len + 1);
    int r = (int)sb.len;
    sb_free(&sb);
    return r;
}

int sig_max_chunk_for(int max_cmd_len, const char* mid, uint64_t ts, const char* srvUid, const char* chStr, const char* sid, const char* k,
                      const char* id, int gen, const char* reqId, const char* peer)
{
    char json[4096];
    char b64[2048];
    unsigned char payload[SIG_MAX_PAYLOAD];
    memset(payload, 0xAB, sizeof(payload));
    int lo = 1, hi = SIG_MAX_PAYLOAD, best = 0;
    while (lo <= hi) {
        int midcap = (lo + hi) / 2;
        int b = b64url_encode(payload, (size_t)midcap, b64, sizeof(b64));
        if (b < 0) {
            hi = midcap - 1;
            continue;
        }
        int jn = sig_build_sig_json(json, sizeof(json), mid, ts, srvUid, chStr, sid, k, id, 999, 999, 99999, SIG_MAX_MESSAGE, 0xFFFFFFFFu, gen,
                                    reqId, peer, b64);
        if (jn > 0 && sig_cmd_len(jn) <= max_cmd_len) {
            best = midcap;
            lo = midcap + 1;
        } else {
            hi = midcap - 1;
        }
    }
    return sig_chunk_count(SIG_MAX_MESSAGE, best) > 0 ? best : 0;
}

static void entry_free_buf(SigEntry* e)
{
    if (e->buf) {
        free(e->buf);
        e->buf = NULL;
    }
}

static void entry_reset(SigEntry* e)
{
    entry_free_buf(e);
    memset(e, 0, sizeof(*e));
}

void sig_asm_init(SigAssembler* a)
{
    if (!a) return;
    memset(a, 0, sizeof(*a));
}

void sig_asm_clear(SigAssembler* a)
{
    if (!a) return;
    for (int i = 0; i < SIG_ASM_ENTRIES; ++i) entry_reset(&a->e[i]);
    memset(a->done, 0, sizeof(a->done));
    a->done_idx = 0;
    a->done_count = 0;
}

static void done_record(SigAssembler* a, const char* id, int gen, uint64_t now_tick)
{
    int slot = a->done_idx % SIG_ASM_DELIVERED;
    memset(&a->done[slot], 0, sizeof(a->done[slot]));
    snprintf(a->done[slot].id, sizeof(a->done[slot].id), "%s", id);
    a->done[slot].gen = gen;
    a->done[slot].tick = now_tick;
    a->done_idx = (slot + 1) % SIG_ASM_DELIVERED;
    if (a->done_count < SIG_ASM_DELIVERED) a->done_count++;
}

static int done_contains(const SigAssembler* a, const char* id)
{
    for (int i = 0; i < SIG_ASM_DELIVERED; ++i)
        if (a->done[i].id[0] && strcmp(a->done[i].id, id) == 0) return 1;
    return 0;
}

int sig_asm_add(SigAssembler* a, const SigChunk* c, uint64_t now_tick, SigComplete* out)
{
    if (!a || !c || !out) return SIG_ADD_INVALID;
    memset(out, 0, sizeof(*out));
    if (c->n < 1 || c->n > SIG_MAX_CHUNKS || c->seq < 0 || c->seq >= c->n) return SIG_ADD_INVALID;
    if (c->len <= 0 || c->len > SIG_MAX_MESSAGE) return SIG_ADD_INVALID;
    if (c->off < 0 || c->off + (int)c->data_len > c->len) return SIG_ADD_INVALID;
    if (!c->data || c->data_len == 0 || c->data_len > SIG_MAX_PAYLOAD) return SIG_ADD_INVALID;
    if (strlen(c->id) < 8 || strlen(c->id) > 36 || !c->k[0] || strlen(c->k) > 12) return SIG_ADD_INVALID;

    if (done_contains(a, c->id)) return SIG_ADD_ALREADY_DELIVERED;

    SigEntry* e = NULL;
    for (int i = 0; i < SIG_ASM_ENTRIES; ++i) {
        if (a->e[i].used && !a->e[i].delivered && strcmp(a->e[i].id, c->id) == 0) {
            e = &a->e[i];
            break;
        }
    }
    if (!e) {
        for (int i = 0; i < SIG_ASM_ENTRIES; ++i) {
            if (!a->e[i].used) {
                e = &a->e[i];
                break;
            }
        }
        if (!e) {
            /* 回收已交付条目（保底：已交付数据只在输出期间有效） */
            for (int i = 0; i < SIG_ASM_ENTRIES; ++i) {
                if (a->e[i].used && a->e[i].delivered) {
                    e = &a->e[i];
                    break;
                }
            }
        }
        if (!e) return SIG_ADD_FULL;
        entry_reset(e);
        e->used = 1;
        e->buf = (unsigned char*)malloc((size_t)c->len);
        if (!e->buf) {
            memset(e, 0, sizeof(*e));
            return SIG_ADD_FULL;
        }
        snprintf(e->id, sizeof(e->id), "%s", c->id);
        snprintf(e->k, sizeof(e->k), "%s", c->k);
        e->gen = c->gen;
        e->n = c->n;
        e->len = c->len;
        e->sum = c->sum;
        e->first_tick = e->last_tick = now_tick;
    } else {
        if (e->gen != c->gen || strcmp(e->k, c->k) != 0 || e->n != c->n || e->len != c->len || e->sum != c->sum) return SIG_ADD_CONFLICT;
        if (e->got[c->seq]) {
            if (e->offs[c->seq] != c->off || e->lens[c->seq] != (int)c->data_len) return SIG_ADD_CONFLICT;
            if (memcmp(e->buf + e->offs[c->seq], c->data, c->data_len) != 0) return SIG_ADD_CONFLICT;
            return SIG_ADD_DUPLICATE;
        }
    }

    memcpy(e->buf + c->off, c->data, c->data_len);
    e->got[c->seq] = 1;
    e->offs[c->seq] = c->off;
    e->lens[c->seq] = (int)c->data_len;
    e->got_count++;
    e->last_tick = now_tick;

    if (e->got_count < e->n) return SIG_ADD_ACCEPTED;

    /* 完整：校验 CRC 与长度（所有片偏移覆盖与未覆盖区不做强制，但 CRC 能发现篡改/缺片） */
    uint32_t calc = sig_crc32(0, e->buf, (size_t)e->len);
    if (calc != e->sum) {
        entry_reset(e);
        return SIG_ADD_CONFLICT;
    }
    e->complete = 1;
    e->delivered = 1;
    done_record(a, e->id, e->gen, now_tick);
    snprintf(out->id, sizeof(out->id), "%s", e->id);
    snprintf(out->k, sizeof(out->k), "%s", e->k);
    out->gen = e->gen;
    out->data = e->buf;
    out->len = e->len;
    return SIG_ADD_COMPLETE;
}

int sig_asm_tick(SigAssembler* a, uint64_t now_tick, uint64_t nack_after_ms, uint64_t expire_ms, int max_nack, uint64_t keep_done_ms,
                 sig_tick_cb cb, void* ctx)
{
    if (!a) return 0;
    int events = 0;
    for (int i = 0; i < SIG_ASM_ENTRIES; ++i) {
        SigEntry* e = &a->e[i];
        if (!e->used) continue;
        if (e->delivered) {
            if (now_tick >= e->last_tick && now_tick - e->last_tick >= keep_done_ms) entry_reset(e);
            continue;
        }
        if (now_tick >= e->first_tick && now_tick - e->first_tick >= expire_ms) {
            SigTickEvent ev;
            memset(&ev, 0, sizeof(ev));
            snprintf(ev.id, sizeof(ev.id), "%s", e->id);
            snprintf(ev.k, sizeof(ev.k), "%s", e->k);
            ev.gen = e->gen;
            ev.timed_out = 1;
            for (int s = 0; s < e->n && ev.missing_count < SIG_MAX_CHUNKS; ++s)
                if (!e->got[s]) ev.missing[ev.missing_count++] = s;
            entry_reset(e);
            if (cb) cb(ctx, &ev);
            events++;
            continue;
        }
        if (now_tick >= e->last_tick && now_tick - e->last_tick >= nack_after_ms && e->nack_count < max_nack) {
            e->nack_count++;
            e->last_tick = now_tick;
            SigTickEvent ev;
            memset(&ev, 0, sizeof(ev));
            snprintf(ev.id, sizeof(ev.id), "%s", e->id);
            snprintf(ev.k, sizeof(ev.k), "%s", e->k);
            ev.gen = e->gen;
            ev.timed_out = 0;
            for (int s = 0; s < e->n && ev.missing_count < SIG_MAX_CHUNKS; ++s)
                if (!e->got[s]) ev.missing[ev.missing_count++] = s;
            if (cb) cb(ctx, &ev);
            events++;
        }
    }
    return events;
}
