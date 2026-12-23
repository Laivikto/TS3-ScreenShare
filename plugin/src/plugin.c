/*
 * TS3-ScreenShare V1.0 TeamSpeak 3 客户端插件
 *
 * 职责（保持 DLL 轻量，不包含任何音视频处理）：
 *   - TS3 生命周期、菜单、快捷键、服务器/频道/成员状态读取
 *   - 同频道共享状态发现（官方插件命令，带版本/去重/过期/长度/身份校验）
 *   - 观看请求/授权/拒绝的中转与频道隔离
 *   - 通过本地 Named Pipe 与 ScreenShare.exe 通信，按需启动/关闭辅助程序
 */
#ifdef _WIN32
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#else
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#include <stdio.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "teamspeak/public_definitions.h"
#include "teamspeak/public_errors.h"
#include "teamspeak/public_rare_definitions.h"
#include "ts3_functions.h"

#include "compat.h"
#include "pipe_bridge.h"
#include "util.h"
#include "sig_proto.h"

#ifdef _WIN32
#define TS3SS_EXPORT __declspec(dllexport)
#else
#define TS3SS_EXPORT __attribute__((visibility("default")))
#endif
#define TS3SS_NAME "TS3 ScreenShare"
#ifndef TS3SS_VERSION
#define TS3SS_VERSION "1.2.5"
#endif
#define TS3SS_AUTHOR "TS3-ScreenShare Project"
#define TS3SS_DESCRIPTION "为 TeamSpeak 3 提供实时屏幕共享和多人观看功能（支持免后台 TS3 信令）。"
#define TS3SS_API_VERSION 26
#define TS3SS_PROTO_PREFIX "TSS1|"
#define TS3SS_MAX_TS3_CMD 1000
/* 协议版本 3：TS3 插件消息信令 + Trickle ICE（proto>=3 时双方启用；对旧版保持整 SDP 兼容） */
#define TS3SS_PROTO_VERSION 3
#define TS3SS_CAP_TS3_SIG 1

#define MAX_CONNS 8
#define MAX_SHARES 32
#define MAX_MEMBERS 64
#define MAX_PENDING_CMDS 8
#define MAX_PENDING_REQS 32
#define SEEN_MID_MAX 128
#define SHARE_EXPIRE_MS 35000

/* TS3 免后台信令：已批准会话 / 出站分片队列 */
#define MAX_SIG_SESSIONS 32
#define MAX_SIG_OUT 48
#define SIG_NACK_AFTER_MS 1200
#define SIG_EXPIRE_MS 15000
#define SIG_SESSION_IDLE_MS 120000
#define SIG_MAX_NACK 3
#define SIG_DONE_KEEP_MS 3000
#define SIG_MAX_RESEND 3
#define SIG_OUT_MAX_PER_SESSION 12
#define SIG_MAX_PENDING_SEQS (SIG_MAX_CHUNKS * 2)
#define TICK_MS 100

#ifdef _WIN32
static HINSTANCE        g_hmodule = NULL;
#else
#include <dlfcn.h>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <errno.h>
#include <sys/stat.h>
#include <sys/wait.h>
extern char** environ;
#endif
static struct TS3Functions ts3Functions;
static char*            pluginID = NULL;
static CRITICAL_SECTION g_lock;
static CRITICAL_SECTION g_helper_lock;
static int              g_inited = 0;

static char             g_pipe_name_u8[600];
#ifdef _WIN32
static wchar_t          g_pipe_name_w[300];
static wchar_t          g_helper_exe_w[MAX_PATH * 2];
static HANDLE           g_helper_proc = NULL;
static DWORD            g_helper_pid  = 0;
static HANDLE           g_stop_event  = NULL;
static HANDLE           g_ticker_thread = NULL;
#else
static char             g_helper_exe[PATH_MAX];
static pid_t            g_helper_pid  = 0;
static pthread_t        g_ticker_thread;
static int              g_ticker_started = 0;
#endif
static volatile LONG    g_running = 0;

typedef struct {
    anyID    id;
    uint64_t channelId;
    char     name[129];
    char     uid[96];
} Member;

typedef struct { anyID id; uint64_t seen; char uid[96]; char sid[33]; } RelayPeer;

typedef struct {
    uint64_t sch;
    int      status;
    char     serverUid[96];
    char     serverName[129];
    uint64_t channelId;
    char     channelName[129];
    anyID    selfId;
    char     selfName[129];
    char     selfUid[96];
    int      memberCount;
    Member   members[MAX_MEMBERS];
    RelayPeer relay[MAX_MEMBERS];
    char casting[33];
    uint64_t updatedTick;
} Conn;

typedef struct {
    int      used;
    uint64_t sch;
    anyID    clientId;
    char     clientUid[96];
    char     clientName[129];
    uint64_t channelId;
    char     serverUid[96];
    char     sid[80];
    int      active;
    int      paused;
    char     title[160];
    int      viewers;
    char     sigMode[8]; /* "ts3" / "ws"：该共享使用的信令模式 */
    int      proto;      /* 对端插件协议版本（2=支持 TS3 信令） */
    uint64_t updatedTick;
} Share;

typedef struct {
    int      used;
    char     reqId[80];
    uint64_t sch;
    anyID    viewerId;
    char     viewerUid[96];
    char     peer[80];
    char     sid[80];
    int      proto;
    int      approved; /* 1=已批准（TS3 信令模式等待 READY） */
    int      accepted;
    char     mode[8];
    int      gen;
    char     negId[40];
    uint64_t tick;
} PendingWatch;

/* 观看者侧：已发出但尚未得到 WATCH_ACCEPT/REJECT 的请求（用于创建观看者信令会话） */
typedef struct {
    int      used;
    uint64_t sch;
    char     sid[80];
    char     reqId[80];
    char     peer[80];
    anyID    targetId;
    char     targetUid[96];
    uint64_t tick;
} PendingViewer;

/* 已批准、处于 TS3 信令模式的会话（共享者侧或观看者侧各一条） */
typedef struct {
    int          used;
    uint64_t     sch;
    char         sid[80];
    char         reqId[80];
    char         peer[80]; /* 观看者随机 peerId */
    int          gen;      /* 协商代次 */
    int          role;     /* 1=本机是共享者(host)，2=本机是观看者(viewer) */
    anyID        hostId;
    char         hostUid[96];
    anyID        viewerId;
    char         viewerUid[96];
    uint64_t     tick;
    SigAssembler* asmp;    /* 接收重组器（动态分配，防止过大静态数据） */
} SigSession;

/* 出站分片消息（按会话限速、支持有限重传） */
typedef struct {
    int            used;
    int            sidx; /* 所在会话槽位 */
    uint64_t       sch;
    int            gen;
    char           k[16];
    char           id[40];
    int            n;
    int            cap;
    int            len;
    uint32_t       sum;
    unsigned char* payload;
    int            pending[SIG_MAX_PENDING_SEQS];
    int            pcnt;
    int            ppos;
    int            resend_count;
    uint64_t       last_tick;
    uint64_t       created_tick;
    uint64_t       order; /* 全局入队序号：同一会话严格 FIFO，避免 SDP/候选/控制消息乱序 */
} SigOut;

static Conn         g_conns[MAX_CONNS];
static Share        g_shares[MAX_SHARES];
static PendingWatch g_pending_reqs[MAX_PENDING_REQS];
static PendingViewer g_pending_viewers[MAX_PENDING_REQS];
static SigSession   g_sigs[MAX_SIG_SESSIONS];
static SigOut       g_sigout[MAX_SIG_OUT];
static char         g_seen_mid[SEEN_MID_MAX][24];
static int          g_seen_idx = 0;
static uint64_t     g_sig_log_tick = 0;
static uint64_t     g_sig_order = 0;

/* 允许的 TS3 信令载荷类型（均为经插件分片可靠传输的消息；旧版只认 o/a）：
 *   o SDP_OFFER / a SDP_ANSWER / c ICE_CANDIDATES 批量 / d ICE_COMPLETE
 *   r ICE_RESTART 及恢复请求 / s CONNECTION_STATE 与诊断 / x CONNECTION_CLOSE */
static int sig_k_valid(const char* k)
{
    if (!k || !k[0] || strlen(k) > 8) return 0;
    return !strcmp(k, "o") || !strcmp(k, "a") || !strcmp(k, "c") || !strcmp(k, "d") ||
           !strcmp(k, "r") || !strcmp(k, "s") || !strcmp(k, "x");
}

/* V1.1 TS3 信令内部函数前置声明（定义在 handle_plugin_command 之前以便复用） */
static void     sig_session_clear_locked(SigSession* s);
static void     sig_out_clear_slot_locked(SigOut* o);
static void     sig_out_clear_session_locked(int sidx);
static void     sig_sessions_clear_sch_locked(uint64_t sch);
static void     sig_sessions_clear_client_locked(uint64_t sch, anyID clientId, const char* uid);
static SigSession* sig_find_locked(uint64_t sch, const char* sid, const char* reqId, const char* peer);
static SigSession* sig_alloc_locked(uint64_t sch, const char* sid, const char* reqId, const char* peer, int gen, int role);
static int      sig_session_slot(SigSession* s);
static void     sig_send_ctrl_locked(SigSession* s, const char* ctrl, const char* id, int gen, const int* missing, int mcount);
static int      sig_out_send_seq_locked(SigOut* o, int seq);
static int      sig_pump_one_locked(void);
static void     sig_out_prune_locked(uint64_t now);
static SigOut*  sig_out_find_locked(uint64_t sch, const char* id);
static void     sig_out_nack_locked(SigOut* o, const int* missing, int mcount);
static int      sig_enqueue_payload_locked(SigSession* s, const char* k, const char* id, int gen, const unsigned char* data, int len);

/* 本机自己的共享状态（由辅助程序通过管道上报） */
static int      g_ownActive  = 0;
static int      g_ownPaused  = 0;
static uint64_t g_ownSch     = 0;
static char     g_ownSid[80];
static char     g_ownTitle[160];
static int      g_ownViewers = 0;
/* 本机当前共享的信令模式："ts3" 或 "ws"，随 share_state 上报 */
static char     g_ownSigMode[8] = "ts3";

/* 尚未连接辅助程序时暂存的命令 */
static char* g_pending_cmds[MAX_PENDING_CMDS];
static int   g_pending_count = 0;

/* 调试跟踪：仅当设置环境变量 TS3SS_TRACE 时向指定文件追加极简跟踪行（未设置时不产生任何输出） */
static void trace_dbg(const char* s)
{
#ifdef _WIN32
    char path[MAX_PATH];
    DWORD n = GetEnvironmentVariableA("TS3SS_TRACE", path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return;
    HANDLE h = CreateFileA(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h != INVALID_HANDLE_VALUE) {
        DWORD w = 0;
        WriteFile(h, s, (DWORD)strlen(s), &w, NULL);
        WriteFile(h, "\n", 1, &w, NULL);
        CloseHandle(h);
    }
#else
    const char* path = getenv("TS3SS_TRACE");
    if (!path || !*path) return;
    FILE* f = fopen(path, "ab");
    if (f) {
        fwrite(s, 1, strlen(s), f);
        fwrite("\n", 1, 1, f);
        fclose(f);
    }
#endif
}

static void LOGI(const char* fmt, ...)
{
    char    buf[1024];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    plugin_log("INFO", "%s", buf);
}
static void LOGE(const char* fmt, ...)
{
    char    buf[1024];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    plugin_log("ERROR", "%s", buf);
}

/* ---------- 连接/共享状态辅助 ---------- */

static int find_conn_idx(uint64_t sch)
{
    for (int i = 0; i < MAX_CONNS; ++i)
        if (g_conns[i].sch == sch && g_conns[i].status != STATUS_DISCONNECTED && g_conns[i].updatedTick != 0) return i;
    return -1;
}

static Conn* find_conn(uint64_t sch)
{
    int i = find_conn_idx(sch);
    return i >= 0 ? &g_conns[i] : NULL;
}

static int alloc_conn_slot(uint64_t sch)
{
    int i = find_conn_idx(sch);
    if (i >= 0) return i;
    /* 复用空槽（sch==0 或已断开） */
    for (i = 0; i < MAX_CONNS; ++i) {
        if (g_conns[i].sch == 0 || g_conns[i].status == STATUS_DISCONNECTED) {
            memset(&g_conns[i], 0, sizeof(Conn));
            g_conns[i].sch = sch;
            return i;
        }
    }
    return -1;
}

static void clear_conn_slot(uint64_t sch)
{
    for (int i = 0; i < MAX_CONNS; ++i) {
        if (g_conns[i].sch == sch) {
            memset(&g_conns[i], 0, sizeof(Conn));
            return;
        }
    }
}

static Conn* get_primary_conn(void)
{
    for (int i = 0; i < MAX_CONNS; ++i)
        if (g_conns[i].sch != 0 && g_conns[i].status == STATUS_CONNECTION_ESTABLISHED) return &g_conns[i];
    return NULL;
}

static void refresh_conn(uint64_t sch)
{
    Conn* c = find_conn(sch);
    if (!c) return;
    c->updatedTick = now_tick_ms();
    if (c->status != STATUS_CONNECTION_ESTABLISHED) return;

    char* s = NULL;
    anyID selfId = 0;
    if (ts3Functions.getClientID(sch, &selfId) != ERROR_ok) return;
    c->selfId = selfId;
    uint64_t chId = 0;
    if (ts3Functions.getChannelOfClient(sch, selfId, &chId) != ERROR_ok) return;

    if (ts3Functions.getServerVariableAsString(sch, VIRTUALSERVER_NAME, &s) == ERROR_ok && s) {
        snprintf(c->serverName, sizeof(c->serverName), "%s", s);
        ts3Functions.freeMemory(s);
    }
    s = NULL;
    if (ts3Functions.getServerVariableAsString(sch, VIRTUALSERVER_UNIQUE_IDENTIFIER, &s) == ERROR_ok && s) {
        snprintf(c->serverUid, sizeof(c->serverUid), "%s", s);
        ts3Functions.freeMemory(s);
    }
    s = NULL;
    if (ts3Functions.getClientSelfVariableAsString(sch, CLIENT_NICKNAME, &s) == ERROR_ok && s) {
        snprintf(c->selfName, sizeof(c->selfName), "%s", s);
        ts3Functions.freeMemory(s);
    }
    s = NULL;
    if (ts3Functions.getClientVariableAsString(sch, selfId, CLIENT_UNIQUE_IDENTIFIER, &s) == ERROR_ok && s) {
        snprintf(c->selfUid, sizeof(c->selfUid), "%s", s);
        ts3Functions.freeMemory(s);
    }
    s = NULL;
    if (ts3Functions.getChannelVariableAsString(sch, chId, CHANNEL_NAME, &s) == ERROR_ok && s) {
        snprintf(c->channelName, sizeof(c->channelName), "%s", s);
        ts3Functions.freeMemory(s);
    }
    c->channelId = chId;

    /* 频道成员列表 */
    c->memberCount = 0;
    anyID* ids = NULL;
    if (ts3Functions.getChannelClientList(sch, chId, &ids) == ERROR_ok && ids) {
        for (size_t i = 0; ids[i] != 0 && c->memberCount < MAX_MEMBERS; ++i) {
            anyID id = ids[i];
            Member* m = &c->members[c->memberCount];
            memset(m, 0, sizeof(*m));
            m->id = id;
            m->channelId = chId;
            char* vs = NULL;
            if (ts3Functions.getClientVariableAsString(sch, id, CLIENT_NICKNAME, &vs) == ERROR_ok && vs) {
                snprintf(m->name, sizeof(m->name), "%s", vs);
                ts3Functions.freeMemory(vs);
            }
            vs = NULL;
            if (ts3Functions.getClientVariableAsString(sch, id, CLIENT_UNIQUE_IDENTIFIER, &vs) == ERROR_ok && vs) {
                snprintf(m->uid, sizeof(m->uid), "%s", vs);
                ts3Functions.freeMemory(vs);
            }
            c->memberCount++;
        }
        ts3Functions.freeMemory(ids);
    }
}

/* ---------- 辅助程序 JSON 构建 ---------- */

/* Per-channel presence stores only session IDs, never the invitation secret. */
static int relay_key(const char* key) {
    return strlen(key) == 32 && strspn(key, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == 32;
}

static RelayPeer* relay_peer(Conn* c, anyID id, const char* uid, int create) {
    RelayPeer* slot = NULL;
    uint64_t now = now_tick_ms();
    for (int i = 0; i < MAX_MEMBERS; ++i) {
        RelayPeer* p = &c->relay[i];
        if (!p->id || now - p->seen > 45000) { slot = p; continue; }
        if (p->id == id && strcmp(p->uid, uid) == 0) return p;
    }
    if (!create || !slot) return NULL;
    memset(slot, 0, sizeof(*slot));
    slot->id = id;
    snprintf(slot->uid, sizeof(slot->uid), "%s", uid);
    return slot;
}

static void append_conn_json(sb_t* sb, Conn* c)
{
    sb_append(sb, "{\"sch\":");
    sb_appendf(sb, "%llu", (unsigned long long)c->sch);
    sb_append(sb, ",\"status\":\"");
    sb_append(sb, c->status == STATUS_CONNECTION_ESTABLISHED ? "connected" : (c->status == STATUS_DISCONNECTED ? "disconnected" : "connecting"));
    sb_append(sb, "\",\"serverUid\":");
    sb_append_json_str(sb, c->serverUid);
    sb_append(sb, ",\"serverName\":");
    sb_append_json_str(sb, c->serverName);
    sb_appendf(sb, ",\"channelId\":%llu,\"channelName\":", (unsigned long long)c->channelId);
    sb_append_json_str(sb, c->channelName);
    sb_appendf(sb, ",\"selfId\":%u,\"selfName\":", (unsigned)c->selfId);
    sb_append_json_str(sb, c->selfName);
    sb_append(sb, ",\"selfUid\":");
    sb_append_json_str(sb, c->selfUid);
    sb_append(sb, ",\"members\":[");
    for (int i = 0; i < c->memberCount; ++i) {
        const Member* m = &c->members[i];
        if (i) sb_append(sb, ",");
        sb_appendf(sb, "{\"id\":%u,\"name\":", (unsigned)m->id);
        sb_append_json_str(sb, m->name);
        sb_append(sb, ",\"uid\":");
        sb_append_json_str(sb, m->uid);
        RelayPeer* p = relay_peer(c,m->id,m->uid,0);
        sb_appendf(sb,",\"plugin\":%s,\"cast\":\"%s\"", m->id==c->selfId || p ? "true":"false",
                   m->id==c->selfId ? c->casting : (p ? p->sid : ""));
        sb_appendf(sb, ",\"channelId\":%llu}", (unsigned long long)m->channelId);
    }
    sb_append(sb, "]}");
}

static void append_share_json(sb_t* sb, const Share* sh)
{
    sb_append(sb, "{\"sch\":");
    sb_appendf(sb, "%llu", (unsigned long long)sh->sch);
    sb_append(sb, ",\"sid\":");
    sb_append_json_str(sb, sh->sid);
    sb_append(sb, ",\"clientUid\":");
    sb_append_json_str(sb, sh->clientUid);
    sb_appendf(sb, ",\"clientId\":%u,\"clientName\":", (unsigned)sh->clientId);
    sb_append_json_str(sb, sh->clientName);
    sb_appendf(sb, ",\"channelId\":%llu,\"serverUid\":", (unsigned long long)sh->channelId);
    sb_append_json_str(sb, sh->serverUid);
    sb_append(sb, ",\"state\":");
    sb_append_json_str(sb, sh->paused ? "paused" : "active");
    sb_append(sb, ",\"title\":");
    sb_append_json_str(sb, sh->title);
    sb_append(sb, ",\"sigMode\":");
    sb_append_json_str(sb, sh->sigMode[0] ? sh->sigMode : "ts3");
    sb_appendf(sb, ",\"proto\":%d,\"viewers\":%d,\"updatedAt\":%llu}", sh->proto ? sh->proto : 1, sh->viewers,
               (unsigned long long)sh->updatedTick);
}

static void push_state_locked(void)
{
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"type\":\"ts3_state\",\"connections\":[");
    int first = 1;
    for (int i = 0; i < MAX_CONNS; ++i) {
        if (g_conns[i].sch == 0 || g_conns[i].updatedTick == 0) continue;
        if (!first) sb_append(&sb, ",");
        first = 0;
        append_conn_json(&sb, &g_conns[i]);
    }
    sb_append(&sb, "],\"shares\":[");
    first = 1;
    for (int i = 0; i < MAX_SHARES; ++i) {
        if (!g_shares[i].used || !g_shares[i].active) continue;
        if (!first) sb_append(&sb, ",");
        first = 0;
        append_share_json(&sb, &g_shares[i]);
    }
    sb_append(&sb, "],\"own\":{\"active\":");
    sb_append(&sb, g_ownActive ? "true" : "false");
    sb_append(&sb, ",\"paused\":");
    sb_append(&sb, g_ownPaused ? "true" : "false");
    sb_appendf(&sb, ",\"sch\":%llu,\"sid\":", (unsigned long long)g_ownSch);
    sb_append_json_str(&sb, g_ownSid);
    sb_append(&sb, ",\"title\":");
    sb_append_json_str(&sb, g_ownTitle);
    sb_appendf(&sb, ",\"viewers\":%d,\"sigMode\":", g_ownViewers);
    sb_append_json_str(&sb, g_ownSigMode);
    sb_append(&sb, "}}");
    if (!sb.oom) pipe_bridge_send(sb_cstr(&sb));
    sb_free(&sb);
}

/* ---------- 辅助程序进程管理 ---------- */

#ifdef _WIN32
static int find_helper_exe(void)
{
    wchar_t mod[MAX_PATH];
    DWORD   n = GetModuleFileNameW(g_hmodule, mod, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return 0;
    wchar_t* slash = wcsrchr(mod, L'\\');
    if (slash) *slash = L'\0';
    wchar_t cand[MAX_PATH * 2];
    _snwprintf(cand, MAX_PATH * 2, L"%s\\TS3ScreenShare\\ScreenShare.exe", mod);
    cand[MAX_PATH * 2 - 1] = L'\0';
    if (GetFileAttributesW(cand) != INVALID_FILE_ATTRIBUTES) {
        wcscpy(g_helper_exe_w, cand);
        return 1;
    }
    wchar_t env[MAX_PATH * 2];
    DWORD en = GetEnvironmentVariableW(L"TS3SS_APP_PATH", env, MAX_PATH * 2);
    if (en > 0 && en < MAX_PATH * 2 && GetFileAttributesW(env) != INVALID_FILE_ATTRIBUTES) {
        wcscpy(g_helper_exe_w, env);
        return 1;
    }
    return 0;
}

static void ensure_helper(void)
{
    EnterCriticalSection(&g_helper_lock);
    if (!g_inited) { LeaveCriticalSection(&g_helper_lock); return; }
    if (g_helper_proc) {
        DWORD r = WaitForSingleObject(g_helper_proc, 0);
        if (r == WAIT_TIMEOUT) { LeaveCriticalSection(&g_helper_lock); return; } /* 仍在运行 */
        CloseHandle(g_helper_proc);
        g_helper_proc = NULL;
        g_helper_pid  = 0;
    }
    if (g_helper_exe_w[0] == L'\0' && !find_helper_exe()) {
        LOGE("找不到辅助程序 ScreenShare.exe（应位于 <插件目录>\\TS3ScreenShare\\ScreenShare.exe）");
        LeaveCriticalSection(&g_helper_lock);
        return;
    }
    wchar_t cmd[MAX_PATH * 4];
    _snwprintf(cmd, MAX_PATH * 4, L"\"%s\" --pipe \"%s\" --ts3pid %lu --background", g_helper_exe_w, g_pipe_name_w,
               (unsigned long)GetCurrentProcessId());
    cmd[MAX_PATH * 4 - 1] = L'\0';
    STARTUPINFOW        si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    wchar_t workdir[MAX_PATH * 2];
    wcscpy(workdir, g_helper_exe_w);
    wchar_t* slash = wcsrchr(workdir, L'\\');
    if (slash) *slash = L'\0';
    if (CreateProcessW(g_helper_exe_w, cmd, NULL, NULL, FALSE, 0, NULL, workdir, &si, &pi)) {
        g_helper_proc = pi.hProcess;
        g_helper_pid  = pi.dwProcessId;
        CloseHandle(pi.hThread);
        LOGI("已启动辅助程序 pid=%lu", (unsigned long)g_helper_pid);
    } else {
        LOGE("启动辅助程序失败 error=%lu exe=%ls", (unsigned long)GetLastError(), g_helper_exe_w);
    }
    LeaveCriticalSection(&g_helper_lock);
}
#else /* POSIX */
static int find_helper_exe(void)
{
    Dl_info info;
    char resolved[PATH_MAX];
    if (dladdr((void*)(uintptr_t)find_helper_exe, &info) && info.dli_fname) {
        if (realpath(info.dli_fname, resolved)) {
            char* slash = strrchr(resolved, '/');
            if (slash) {
                *slash = '\0';
                char cand[PATH_MAX + 64];
                int cn = snprintf(cand, sizeof(cand), "%s/TS3ScreenShare/screenshare", resolved);
                if (cn > 0 && (size_t)cn < sizeof(cand) && access(cand, X_OK) == 0) {
                    size_t cl = strlen(cand);
                    if (cl < sizeof(g_helper_exe)) {
                        memcpy(g_helper_exe, cand, cl + 1);
                        return 1;
                    }
                }
            }
        }
    }
    const char* env = getenv("TS3SS_APP_PATH");
    if (env && *env && access(env, X_OK) == 0) {
        int en = snprintf(g_helper_exe, sizeof(g_helper_exe), "%s", env);
        if (en > 0 && (size_t)en < sizeof(g_helper_exe)) return 1;
    }
    if (access("/opt/TS3ScreenShare/screenshare", X_OK) == 0) {
        int an = snprintf(g_helper_exe, sizeof(g_helper_exe), "%s", "/opt/TS3ScreenShare/screenshare");
        if (an > 0 && (size_t)an < sizeof(g_helper_exe)) return 1;
    }
    return 0;
}

static void ensure_helper(void)
{
    EnterCriticalSection(&g_helper_lock);
    if (!g_inited) { LeaveCriticalSection(&g_helper_lock); return; }
    if (g_helper_pid > 0) {
        int status = 0;
        pid_t r = waitpid(g_helper_pid, &status, WNOHANG);
        if (r == 0) { LeaveCriticalSection(&g_helper_lock); return; } /* still running */
        g_helper_pid = 0;
    }
    if (g_helper_exe[0] == '\0' && !find_helper_exe()) {
        LOGE("找不到辅助程序 screenshare（应位于 <插件目录>/TS3ScreenShare/screenshare，或设置 TS3SS_APP_PATH）");
        LeaveCriticalSection(&g_helper_lock);
        return;
    }
    char pidStr[32];
    int pn = snprintf(pidStr, sizeof(pidStr), "%lu", (unsigned long)GetCurrentProcessId());
    if (pn <= 0 || (size_t)pn >= sizeof(pidStr)) { LeaveCriticalSection(&g_helper_lock); return; }
    char* argv[] = { g_helper_exe, "--pipe", g_pipe_name_u8, "--ts3pid", pidStr, "--background", NULL };
    char* argv_root[] = { g_helper_exe, "--no-sandbox", "--pipe", g_pipe_name_u8, "--ts3pid", pidStr, "--background", NULL };
    posix_spawn_file_actions_t fa;
    if (posix_spawn_file_actions_init(&fa) != 0) { LeaveCriticalSection(&g_helper_lock); return; }
    posix_spawn_file_actions_addopen(&fa, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&fa, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen(&fa, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    pid_t pid = 0;
    /* root 运行时 Electron 必须在命令行带 --no-sandbox（Chromium 在主进程 JS 前检查），普通用户不带 */
    int rc = posix_spawn(&pid, g_helper_exe, &fa, NULL, geteuid() == 0 ? argv_root : argv, environ);
    posix_spawn_file_actions_destroy(&fa);
    if (rc == 0) {
        g_helper_pid = pid;
        LOGI("已启动辅助程序 pid=%d exe=%s", (int)pid, g_helper_exe);
    } else {
        LOGE("启动辅助程序失败 rc=%d exe=%s", rc, g_helper_exe);
    }
    LeaveCriticalSection(&g_helper_lock);
}
#endif

/* ---------- 向辅助程序发送命令 ---------- */

static void helper_send_raw_or_queue(char* line)
{
    if (pipe_bridge_is_connected()) {
        pipe_bridge_send(line);
        free(line);
        return;
    }
    /* 暂存，等管道连接后按顺序发送 */
    if (g_pending_count >= MAX_PENDING_CMDS) {
        free(g_pending_cmds[0]);
        memmove(&g_pending_cmds[0], &g_pending_cmds[1], sizeof(char*) * (MAX_PENDING_CMDS - 1));
        g_pending_count--;
    }
    g_pending_cmds[g_pending_count++] = line;
    ensure_helper();
}

static void flush_pending_cmds_locked(void)
{
    for (int i = 0; i < g_pending_count; ++i) {
        if (g_pending_cmds[i]) pipe_bridge_send(g_pending_cmds[i]);
        free(g_pending_cmds[i]);
        g_pending_cmds[i] = NULL;
    }
    g_pending_count = 0;
}

static void helper_action(const char* action, uint64_t sch, uint64_t channelId, anyID clientId, const char* clientUid, const char* name,
                          const char* extraFields)
{
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"type\":\"command\",\"action\":");
    sb_append_json_str(&sb, action);
    sb_appendf(&sb, ",\"sch\":%llu,\"channelId\":%llu,\"clientId\":%u,\"clientUid\":", (unsigned long long)sch,
               (unsigned long long)channelId, (unsigned)clientId);
    sb_append_json_str(&sb, clientUid ? clientUid : "");
    sb_append(&sb, ",\"name\":");
    sb_append_json_str(&sb, name ? name : "");
    if (extraFields && extraFields[0]) {
        sb_append(&sb, ",");
        sb_append(&sb, extraFields);
    }
    sb_append(&sb, "}");
    if (sb.oom) {
        sb_free(&sb);
        return;
    }
    char* line = strdup(sb_cstr(&sb));
    sb_free(&sb);
    if (!line) return;
    helper_send_raw_or_queue(line);
}

static void helper_peer_share(const char* action, const Share* sh)
{
    sb_t sb;
    sb_init(&sb);
    sb_append(&sb, "{\"type\":\"peer_share\",\"action\":");
    sb_append_json_str(&sb, action);
    sb_append(&sb, ",\"share\":");
    append_share_json(&sb, sh);
    sb_append(&sb, "}");
    if (!sb.oom) pipe_bridge_send(sb_cstr(&sb));
    sb_free(&sb);
}

static void helper_simple(const char* json)
{
    if (pipe_bridge_is_connected()) pipe_bridge_send(json);
}

static void ts3_notify(const char* msg)
{
    if (ts3Functions.printMessageToCurrentTab) ts3Functions.printMessageToCurrentTab(msg);
}

/* ---------- 插件命令发送 ---------- */

/* 构造并发送 TS3 插件控制消息。direct=1 时只发给 target（CLIENT 模式），否则发到当前频道。 */
static int ts3_send(uint64_t sch, const char* type, const char* sid, const char* title, const char* dJson, int direct, anyID target)
{
    if (!pluginID || !type) return -1;
    Conn* c = find_conn(sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED || c->serverUid[0] == '\0') {
        LOGI("跳过插件命令发送 type=%s（未连接或频道信息未知）", type);
        return -1;
    }

    char mid[24];
    if (random_hex(mid, 20) != 0) return -1;

    sb_t j;
    sb_init(&j);
    sb_append(&j, "{\"v\":1,\"t\":");
    sb_append_json_str(&j, type);
    sb_append(&j, ",\"mid\":");
    sb_append_json_str(&j, mid);
    sb_appendf(&j, ",\"ts\":%llu,\"s\":", (unsigned long long)now_ms());
    sb_append_json_str(&j, c->serverUid);
    sb_appendf(&j, ",\"c\":\"%llu\",\"sid\":", (unsigned long long)c->channelId);
    sb_append_json_str(&j, sid ? sid : "");
    sb_appendf(&j, ",\"proto\":%d", TS3SS_PROTO_VERSION);
    if (title && title[0]) {
        sb_append(&j, ",\"title\":");
        sb_append_json_str(&j, title);
    }
    if (dJson && dJson[0]) {
        sb_append(&j, ",\"d\":");
        sb_append(&j, dJson);
    }
    sb_append(&j, "}");
    if (j.oom) {
        sb_free(&j);
        return -1;
    }

    char b64[1600];
    int  blen = b64url_encode((const unsigned char*)sb_cstr(&j), j.len, b64, sizeof(b64));
    sb_free(&j);
    if (blen < 0) return -1;
    char cmd[1700];
    snprintf(cmd, sizeof(cmd), "%s%s", TS3SS_PROTO_PREFIX, b64);
    if (strlen(cmd) > TS3SS_MAX_TS3_CMD) {
        LOGE("TS3 插件命令超过长度限制(%u)，已拒绝发送 type=%s", (unsigned)strlen(cmd), type);
        return -1;
    }
    int mode = PluginCommandTarget_CURRENT_CHANNEL;
    anyID ids[2] = {0, 0};
    if (direct) {
        mode = PluginCommandTarget_CLIENT;
        ids[0] = target;
        ids[1] = 0;
    }
    ts3Functions.sendPluginCommand(sch, pluginID, cmd, mode, direct ? ids : NULL, NULL);
    if (strcmp(type, "STATE") != 0 && strcmp(type, "DISCOVER") != 0)
        LOGI("发送插件命令 type=%s direct=%d target=%u len=%u", type, direct, (unsigned)target, (unsigned)strlen(cmd));
    return 0;
}

/* 把完整 JSON 封装为 TSS1|base64url 并定向/广播发送。超长返回 -1。 */
static int ts3_send_json_raw(uint64_t sch, const char* json, int direct, anyID target, const char* logType)
{
    if (!pluginID || !json) return -1;
    Conn* c = find_conn(sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) return -1;
    char b64[1700];
    int  blen = b64url_encode((const unsigned char*)json, strlen(json), b64, sizeof(b64));
    if (blen < 0) return -1;
    char cmd[1800];
    snprintf(cmd, sizeof(cmd), "%s%s", TS3SS_PROTO_PREFIX, b64);
    size_t clen = strlen(cmd);
    if (clen > TS3SS_MAX_TS3_CMD) {
        LOGE("TS3 插件命令超过长度限制(%u)，已拒绝发送 type=%s", (unsigned)clen, logType ? logType : "");
        return -1;
    }
    int   mode = direct ? PluginCommandTarget_CLIENT : PluginCommandTarget_CURRENT_CHANNEL;
    anyID ids[2] = {0, 0};
    if (direct) ids[0] = target;
    ts3Functions.sendPluginCommand(sch, pluginID, cmd, mode, direct ? ids : NULL, NULL);
    return (int)clen;
}

static void broadcast_own_state_locked(int asType)
{
    if (!g_ownActive) return;
    const char* t = "STATE";
    if (asType == 1) t = "SHARE_START";
    else if (asType == 2) t = "SHARE_STOP";
    else if (asType == 3) t = "SHARE_PAUSE";
    else if (asType == 4) t = "SHARE_RESUME";
    char d[256];
    if (asType == 2) {
        snprintf(d, sizeof(d), "{\"on\":0}");
    } else {
        snprintf(d, sizeof(d), "{\"on\":1,\"state\":\"%s\",\"viewers\":%d,\"sigMode\":\"%s\",\"proto\":%d}", g_ownPaused ? "paused" : "active",
                 g_ownViewers, g_ownSigMode, TS3SS_PROTO_VERSION);
    }
    ts3_send(g_ownSch, t, g_ownSid, g_ownTitle, d, 0, 0);
}

/* ---------- 共享表 ---------- */

static Share* find_share_by_client_locked(uint64_t sch, anyID clientId)
{
    for (int i = 0; i < MAX_SHARES; ++i)
        if (g_shares[i].used && g_shares[i].sch == sch && g_shares[i].clientId == clientId) return &g_shares[i];
    return NULL;
}

static Share* find_share_by_uid_locked(uint64_t sch, const char* uid)
{
    if (!uid) return NULL;
    for (int i = 0; i < MAX_SHARES; ++i)
        if (g_shares[i].used && g_shares[i].sch == sch && strcmp(g_shares[i].clientUid, uid) == 0) return &g_shares[i];
    return NULL;
}

static Share* find_share_by_sid_locked(uint64_t sch, const char* sid)
{
    if (!sid || !sid[0]) return NULL;
    for (int i = 0; i < MAX_SHARES; ++i)
        if (g_shares[i].used && g_shares[i].sch == sch && strcmp(g_shares[i].sid, sid) == 0) return &g_shares[i];
    return NULL;
}

static int share_remove_locked(Share* sh)
{
    if (!sh) return 0;
    Share copy = *sh;
    memset(sh, 0, sizeof(Share));
    helper_peer_share("remove", &copy);
    return 1;
}

static void shares_remove_client_locked(uint64_t sch, anyID clientId)
{
    for (int i = 0; i < MAX_SHARES; ++i) {
        if (g_shares[i].used && g_shares[i].sch == sch && g_shares[i].clientId == clientId) share_remove_locked(&g_shares[i]);
    }
}

static void shares_clear_sch_locked(uint64_t sch)
{
    for (int i = 0; i < MAX_SHARES; ++i) {
        if (g_shares[i].used && g_shares[i].sch == sch) share_remove_locked(&g_shares[i]);
    }
    for (int i = 0; i < MAX_PENDING_REQS; ++i) {
        if (g_pending_reqs[i].used && g_pending_reqs[i].sch == sch) memset(&g_pending_reqs[i], 0, sizeof(PendingWatch));
        if (g_pending_viewers[i].used && g_pending_viewers[i].sch == sch) memset(&g_pending_viewers[i], 0, sizeof(PendingViewer));
    }
    sig_sessions_clear_sch_locked(sch);
}

/* ---------- 菜单/快捷键事件 ---------- */

enum {
    /* 全局“插件 → TS3 ScreenShare”菜单。TS3 SDK 的 PluginMenuItem 只支持扁平列表，没有嵌套子菜单 API，
       因此“插件管理”下的三个功能以“插件管理 · 查看版本 / 修复安装 / 卸载插件”扁平项呈现。 */
    MENU_G_OPEN = 101, MENU_G_START, MENU_G_SHARES, MENU_G_DIAG, MENU_G_SETTINGS,
    MENU_G_MANAGE_VERSION, MENU_G_REPAIR, MENU_G_UNINSTALL, MENU_G_ABOUT,
    MENU_C_START = 201, MENU_C_MEMBERS, MENU_C_STOP,
    MENU_U_WATCH = 301, MENU_U_STOPWATCH, MENU_U_STATUS
};

static void stop_own_share_local(const char* reason)
{
    EnterCriticalSection(&g_lock);
    if (g_ownActive) {
        /* 通知辅助程序停止采集/广播 */
        char extra[64];
        snprintf(extra, sizeof(extra), "\"reason\":\"%s\"", reason);
        helper_action("stop_share", g_ownSch, 0, 0, NULL, NULL, extra);
    }
    LeaveCriticalSection(&g_lock);
}

static void on_menu_action(uint64_t sch, enum PluginMenuType type, int menuItemID, uint64_t selectedItemID)
{
    char  sub[320];
    char* extra = NULL;
    snprintf(sub, sizeof(sub), "%s", "");
    EnterCriticalSection(&g_lock);
    Conn* c = find_conn(sch);
    uint64_t myCh = c ? c->channelId : 0;
    anyID    myId = c ? c->selfId : 0;
    uint64_t chId = c ? c->channelId : 0;
    char     chUid[96] = "";
    char     meName[129] = "";
    int      connected = 0;
    if (c) {
        snprintf(chUid, sizeof(chUid), "%s", c->serverUid);
        snprintf(meName, sizeof(meName), "%s", c->selfName);
        connected = (c->status == STATUS_CONNECTION_ESTABLISHED);
    }
    LeaveCriticalSection(&g_lock);

    switch (menuItemID) {
        case MENU_G_OPEN:
            helper_action("open", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_START:
            helper_action("start_share", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_C_START:
            if (type == PLUGIN_MENU_TYPE_CHANNEL) {
                if (!connected) {
                    ts3_notify("[TS3 ScreenShare] 请先连接到服务器并加入频道。");
                    break;
                }
                if (selectedItemID != myCh) {
                    ts3_notify("[TS3 ScreenShare] 只能在自己当前所在的频道发起屏幕共享。");
                    break;
                }
            }
            helper_action("start_share", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_C_STOP:
            helper_action("stop_share", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_SHARES:
        case MENU_C_MEMBERS:
            helper_action("open_members", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_SETTINGS:
            helper_action("open_settings", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_DIAG:
            helper_action("network_diag", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_MANAGE_VERSION:
            ts3_notify("[TS3 ScreenShare] 插件版本 " TS3SS_VERSION "（TS3 插件 API 26，纯 P2P 屏幕共享）。辅助程序/安装维护程序版本请在安装管理器“关于/高级选项”中查看。");
            break;
        case MENU_G_REPAIR:
            /* 由辅助程序启动本地安装管理器；管理器在 TS3 占用插件时等待 TS3 完全退出后继续修复 */
            helper_action("repair_install", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_UNINSTALL:
            helper_action("uninstall_plugin", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_G_ABOUT:
            helper_action("about", sch, chId, myId, chUid, meName, NULL);
            break;
        case MENU_U_WATCH: {
            if (!connected) {
                ts3_notify("[TS3 ScreenShare] 请先连接到服务器。");
                break;
            }
            if ((anyID)selectedItemID == myId) {
                ts3_notify("[TS3 ScreenShare] 不能通过此菜单观看自己的共享，请使用共享控制界面。");
                break;
            }
            EnterCriticalSection(&g_lock);
            Share* sh = find_share_by_client_locked(sch, (anyID)selectedItemID);
            if (!sh || !sh->active) {
                LeaveCriticalSection(&g_lock);
                ts3_notify("[TS3 ScreenShare] 该用户当前没有共享屏幕。");
                break;
            }
            char shSid[80], shName[129], shUid[96];
            anyID shId = sh->clientId;
            snprintf(shSid, sizeof(shSid), "%s", sh->sid);
            snprintf(shName, sizeof(shName), "%s", sh->clientName);
            snprintf(shUid, sizeof(shUid), "%s", sh->clientUid);
            LeaveCriticalSection(&g_lock);
            snprintf(sub, sizeof(sub), "\"sid\":\"%s\",\"targetUid\":\"%s\",\"targetClientId\":%u", shSid, shUid, (unsigned)shId);
            extra = strdup(sub);
            helper_action("watch", sch, chId, shId, shUid, shName, extra);
            free(extra);
            break;
        }
        case MENU_U_STOPWATCH: {
            char un[129] = "", uu[96] = "";
            if (c) {
                EnterCriticalSection(&g_lock);
                for (int i = 0; i < c->memberCount; ++i) {
                    if (c->members[i].id == (anyID)selectedItemID) {
                        snprintf(un, sizeof(un), "%s", c->members[i].name);
                        snprintf(uu, sizeof(uu), "%s", c->members[i].uid);
                        break;
                    }
                }
                LeaveCriticalSection(&g_lock);
            }
            helper_action("stop_watch", sch, chId, (anyID)selectedItemID, uu, un, NULL);
            break;
        }
        case MENU_U_STATUS: {
            char un[129] = "", uu[96] = "";
            if (c) {
                EnterCriticalSection(&g_lock);
                for (int i = 0; i < c->memberCount; ++i) {
                    if (c->members[i].id == (anyID)selectedItemID) {
                        snprintf(un, sizeof(un), "%s", c->members[i].name);
                        snprintf(uu, sizeof(uu), "%s", c->members[i].uid);
                        break;
                    }
                }
                LeaveCriticalSection(&g_lock);
            }
            helper_action("watch_status", sch, chId, (anyID)selectedItemID, uu, un, NULL);
            break;
        }
        default:
            break;
    }
}

static void on_hotkey(const char* keyword)
{
    if (!keyword) return;
    uint64_t sch = ts3Functions.getCurrentServerConnectionHandlerID ? ts3Functions.getCurrentServerConnectionHandlerID() : 0;
    EnterCriticalSection(&g_lock);
    Conn* c = find_conn(sch);
    uint64_t chId = c ? c->channelId : 0;
    anyID    myId = c ? c->selfId : 0;
    char     uid[96] = "", name[129] = "";
    if (c) {
        snprintf(uid, sizeof(uid), "%s", c->serverUid);
        snprintf(name, sizeof(name), "%s", c->selfName);
    }
    LeaveCriticalSection(&g_lock);
    const char* action = NULL;
    if (strcmp(keyword, "ts3ss_start") == 0) action = "start_share";
    else if (strcmp(keyword, "ts3ss_stop") == 0) action = "stop_share";
    else if (strcmp(keyword, "ts3ss_pause") == 0) action = "pause_resume";
    else if (strcmp(keyword, "ts3ss_open") == 0) action = "open_player";
    else if (strcmp(keyword, "ts3ss_fullscreen") == 0) action = "fullscreen";
    if (action) helper_action(action, sch, chId, myId, uid, name, NULL);
}

/* ---------- TS3 插件命令接收处理 ---------- */

static int seen_mid_check_add_locked(const char* mid)
{
    for (int i = 0; i < SEEN_MID_MAX; ++i)
        if (g_seen_mid[i][0] && strcmp(g_seen_mid[i], mid) == 0) return 1;
    snprintf(g_seen_mid[g_seen_idx], sizeof(g_seen_mid[0]), "%s", mid);
    g_seen_idx = (g_seen_idx + 1) % SEEN_MID_MAX;
    return 0;
}

static int valid_sid(const char* sid)
{
    if (!sid) return 0;
    size_t n = strlen(sid);
    if (n < 16 || n > 64) return 0;
    for (size_t i = 0; i < n; ++i) {
        char c = sid[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
    }
    return 1;
}

static int valid_peer(const char* p)
{
    if (!p) return 0;
    size_t n = strlen(p);
    if (n < 12 || n > 64) return 0;
    for (size_t i = 0; i < n; ++i) {
        char c = p[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F'))) return 0;
    }
    return 1;
}

/* 跨平台插件名白名单。TeamSpeak 对 pluginName 的参数不是统一 GUID：
 * Windows 1.2.2 的 TS3ScreenShare_win64.dll 回调为 "TS3ScreenShare"；Linux .so 回调为去掉
 * lib 前缀和 .so 后缀的基名。插件显示名和注册 GUID 则作为 SDK 文档兼容分支保留。 */
static int supported_plugin_name(const char* name)
{
    if (!name || !name[0]) return 0;
    if (strcmp(name, "TS3ScreenShare") == 0) return 1;
    if (strcmp(name, "TS3ScreenShare_linux64") == 0) return 1;
    if (strcmp(name, "TS3ScreenShare_win64") == 0) return 1;
    if (strcmp(name, TS3SS_NAME) == 0) return 1;
    if (pluginID && pluginID[0] && strcmp(name, pluginID) == 0) return 1;
    return 0;
}

static void handle_plugin_command(uint64_t sch, const char* pluginName, const char* cmd, anyID invokerId, const char* invokerName,
                                  const char* invokerUid)
{
    if (!cmd || strncmp(cmd, TS3SS_PROTO_PREFIX, 5) != 0) return;
    /* TS3 在 onPluginCommandEvent 中传入的是本机插件的文件基名（去掉 lib 前缀和扩展名）。
     * 不同平台/版本的客户端并不统一：Linux 实测为 "TS3ScreenShare_linux64"，
     * Windows 可能为 "TS3ScreenShare"（旧版）或 "TS3ScreenShare_win64"。
     * 仅接受下方明确列出的本插件名称/本插件注册 ID，不能用前缀匹配：
     * 同目录下其他以 TS3ScreenShare 开头的第三方插件不应被当作本插件。 */
    if (!supported_plugin_name(pluginName)) {
        LOGE("插件命令 pluginName 不匹配：%s (本插件 ID=%s)", pluginName ? pluginName : "(null)", pluginID ? pluginID : "(null)");
        return;
    }
    if (strlen(cmd) > 1400) return;

    char raw[1150];
    int  rdlen = b64url_decode(cmd + 5, (unsigned char*)raw, sizeof(raw) - 1);
    if (rdlen <= 0) return;
    raw[rdlen] = '\0';

    int64_t v = 0, ts = 0;
    if (!json_get_int64(raw, "v", &v) || v != 1) return;
    char type[40] = "", mid[24] = "", srvUid[96] = "", chStr[40] = "", sid[80] = "", title[160] = "";
    int  proto = 1;
    if (!json_get_string(raw, "t", type, sizeof(type))) return;
    if (!json_get_string(raw, "mid", mid, sizeof(mid)) || strlen(mid) < 8 || strlen(mid) > 22) return;
    if (!json_get_int64(raw, "ts", &ts)) return;
    int64_t diff = (int64_t)now_ms() - ts;
    if (diff < -30000 || diff > 30000) return; /* 过期或时间戳异常 */
    if (!json_get_string(raw, "s", srvUid, sizeof(srvUid))) return;
    if (!json_get_string(raw, "c", chStr, sizeof(chStr))) return;
    json_get_string(raw, "sid", sid, sizeof(sid));
    json_get_string(raw, "title", title, sizeof(title));

    EnterCriticalSection(&g_lock);
    if (!g_inited) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    Conn* c = find_conn(sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED || c->serverUid[0] == '\0') {
        LeaveCriticalSection(&g_lock);
        return;
    }
    if (strcmp(srvUid, c->serverUid) != 0) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    char myChStr[40];
    snprintf(myChStr, sizeof(myChStr), "%llu", (unsigned long long)c->channelId);
    if (strcmp(chStr, myChStr) != 0) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    /* 以 SDK 回调身份为准，校验发送者当前频道 == 本频道 */
    if (invokerId == 0 || invokerId == c->selfId || !invokerUid || !invokerUid[0]) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    {
        uint64_t invCh = 0;
        if (ts3Functions.getChannelOfClient(sch, invokerId, &invCh) != ERROR_ok || invCh != c->channelId) {
            LeaveCriticalSection(&g_lock);
            return;
        }
    }
    {
        int64_t proto64 = 1;
        json_get_int64(raw, "proto", &proto64);
        proto = (int)proto64;
    }
    if (seen_mid_check_add_locked(mid)) {
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "STATE") != 0 && strcmp(type, "DISCOVER") != 0)
        LOGI("收到插件命令 type=%s from=%u(%s)", type, (unsigned)invokerId, invokerName ? invokerName : "");

    if (!strcmp(type, "CAST_STATUS")) {
        RelayPeer* p = relay_peer(c, invokerId, invokerUid, 1);
        if (p && (!sid[0] || relay_key(sid))) {
            int changed = !p->seen || strcmp(p->sid, sid);
            p->seen = now_tick_ms();
            memcpy(p->sid, sid, strlen(sid)+1);
            if (sid[0] && changed && !pipe_bridge_is_connected()) ensure_helper();
            if (changed && pipe_bridge_is_connected()) push_state_locked();
        }
        LeaveCriticalSection(&g_lock);
        return;
    }
    if (!strcmp(type, "CAST_ASK") || !strcmp(type, "CAST_GRANT") || !strcmp(type, "CAST_DENY")) {
        if (relay_key(sid) && (!strcmp(type,"CAST_ASK") ? !strcmp(sid,c->casting) : 1)
            && (strcmp(type,"CAST_GRANT") || relay_key(title))) {
            sb_t h;
            sb_init(&h);
            sb_appendf(&h, "{\"type\":\"cast_message\",\"sch\":%llu,\"channelId\":%llu,\"id\":%u,\"uid\":",
                (unsigned long long)sch, (unsigned long long)c->channelId, (unsigned)invokerId);
            sb_append_json_str(&h, invokerUid);
            sb_appendf(&h, ",\"action\":\"%s\",\"sid\":\"%s\",\"key\":\"%s\"}", type, sid,
                       !strcmp(type,"CAST_GRANT") ? title : "");
            if (!h.oom) helper_simple(sb_cstr(&h));
            sb_free(&h);
        }
        LeaveCriticalSection(&g_lock);
        return;
    }
    if (strcmp(type, "DISCOVER") == 0) {
        ts3_send(sch,"CAST_STATUS",c->casting,NULL,NULL,1,invokerId);
        if (g_ownActive && g_ownSch == sch && strcmp(g_ownSid, sid) != 0) {
            /* 用自己会话继续 */
        }
        if (g_ownActive && g_ownSch == sch) {
            char d[256];
            snprintf(d, sizeof(d), "{\"on\":1,\"state\":\"%s\",\"viewers\":%d,\"sigMode\":\"%s\",\"proto\":%d}",
                     g_ownPaused ? "paused" : "active", g_ownViewers, g_ownSigMode, TS3SS_PROTO_VERSION);
            ts3_send(sch, "STATE", g_ownSid, g_ownTitle, d, 1, invokerId);
        }
    } else if (strcmp(type, "STATE") == 0 || strcmp(type, "SHARE_START") == 0 || strcmp(type, "SHARE_PAUSE") == 0 ||
               strcmp(type, "SHARE_RESUME") == 0 || strcmp(type, "SHARE_STOP") == 0 || strcmp(type, "SESSION_END") == 0) {
        int isStop = (strcmp(type, "SHARE_STOP") == 0 || strcmp(type, "SESSION_END") == 0);
        int64_t on = 1;
        char stateStr[24] = "", sigModeStr[8] = "";
        int64_t viewers = 0;
        json_get_int64(raw, "on", &on);
        json_get_string(raw, "state", stateStr, sizeof(stateStr));
        json_get_int64(raw, "viewers", &viewers);
        json_get_string(raw, "sigMode", sigModeStr, sizeof(sigModeStr));
        Share* sh = find_share_by_uid_locked(sch, invokerUid);
        if (isStop || (strcmp(type, "STATE") == 0 && on == 0)) {
            if (sh && (!sid[0] || strcmp(sh->sid, sid) == 0)) share_remove_locked(sh);
            else if (sh && strcmp(sh->sid, sid) != 0) { /* 旧会话停止消息，忽略 */ }
        } else {
            if (!valid_sid(sid)) {
                /* 非法会话 ID 丢弃 */
            } else {
                int isNew = 0;
                if (!sh) {
                    for (int i = 0; i < MAX_SHARES; ++i) {
                        if (!g_shares[i].used) {
                            sh = &g_shares[i];
                            memset(sh, 0, sizeof(Share));
                            break;
                        }
                    }
                    if (!sh) {
                        LeaveCriticalSection(&g_lock);
                        return;
                    }
                    sh->used = 1;
                    isNew = 1;
                }
                if (sh->used && sh->sid[0] && strcmp(sh->sid, sid) != 0) {
                    /* 同一用户开启新会话：替换 */
                    isNew = 1;
                }
                sh->sch = sch;
                sh->clientId = invokerId;
                snprintf(sh->clientUid, sizeof(sh->clientUid), "%s", invokerUid);
                snprintf(sh->clientName, sizeof(sh->clientName), "%s", invokerName ? invokerName : "");
                sh->channelId = c->channelId;
                snprintf(sh->serverUid, sizeof(sh->serverUid), "%s", c->serverUid);
                snprintf(sh->sid, sizeof(sh->sid), "%s", sid);
                snprintf(sh->title, sizeof(sh->title), "%s", title);
                sh->active = 1;
                if (strcmp(type, "SHARE_PAUSE") == 0) sh->paused = 1;
                else if (strcmp(type, "SHARE_RESUME") == 0) sh->paused = 0;
                else if (stateStr[0]) sh->paused = (strcmp(stateStr, "paused") == 0);
                if (viewers >= 0 && viewers < 1000) sh->viewers = (int)viewers;
                if (sigModeStr[0]) snprintf(sh->sigMode, sizeof(sh->sigMode), "%s", sigModeStr);
                sh->proto = proto;
                sh->updatedTick = now_tick_ms();
                (void)isNew;
                helper_peer_share("upsert", sh);
            }
        }
        push_state_locked();
    } else if (strcmp(type, "WATCH_REQUEST") == 0) {
        char reqId[80] = "", peer[80] = "";
        if (!json_get_string(raw, "reqId", reqId, sizeof(reqId)) || !json_get_string(raw, "peer", peer, sizeof(peer))) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        if (strlen(reqId) < 4 || strlen(reqId) > 64 || !valid_peer(peer)) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        int reqProto = 1;
        {
            int64_t p64 = 1;
            if (json_get_int64(raw, "proto", &p64)) reqProto = (int)p64;
        }
        if (!g_ownActive || g_ownSch != sch || !valid_sid(sid) || strcmp(sid, g_ownSid) != 0) {
            char d[160];
            snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"reason\":\"not_sharing\"}", reqId);
            ts3_send(sch, "WATCH_REJECT", sid, NULL, d, 1, invokerId);
            LeaveCriticalSection(&g_lock);
            return;
        }
        /* 观看者 proto：WATCH_REQUEST 自身从 raw 里读取（上面已解析） */
        /* 简单频率限制：同一观看者 500ms 内只接受一次 */
        static struct {
            anyID id;
            uint64_t tick;
        } rl[8] = {{0, 0}};
        uint64_t now = now_tick_ms();
        int      slot = -1;
        for (int i = 0; i < 8; ++i) {
            if (rl[i].id == invokerId) {
                slot = i;
                break;
            }
            if (slot < 0 && rl[i].id == 0) slot = i;
        }
        if (slot >= 0) {
            if (rl[slot].id == invokerId && now - rl[slot].tick < 500) {
                LeaveCriticalSection(&g_lock);
                return;
            }
            rl[slot].id = invokerId;
            rl[slot].tick = now;
        }
        /* 共享者侧记录待响应请求：等本机辅助程序返回 watch_decision 后，按 invokerId 定向回复观看者 */
        PendingWatch* pslot = NULL;
        for (int i = 0; i < MAX_PENDING_REQS; ++i) {
            if (!g_pending_reqs[i].used) {
                pslot = &g_pending_reqs[i];
                break;
            }
        }
        if (!pslot) {
            /* 待响应请求已满：直接拒绝，避免无限挂起 */
            char d[160];
            snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"reason\":\"busy\"}", reqId);
            ts3_send(sch, "WATCH_REJECT", sid, NULL, d, 1, invokerId);
            LeaveCriticalSection(&g_lock);
            return;
        }
        memset(pslot, 0, sizeof(*pslot));
        pslot->used = 1;
        snprintf(pslot->reqId, sizeof(pslot->reqId), "%s", reqId);
        pslot->sch = sch;
        pslot->viewerId = invokerId;
        snprintf(pslot->viewerUid, sizeof(pslot->viewerUid), "%s", invokerUid);
        snprintf(pslot->peer, sizeof(pslot->peer), "%s", peer);
        snprintf(pslot->sid, sizeof(pslot->sid), "%s", sid);
        pslot->proto = reqProto;
        pslot->tick = now;
        sb_t h;
        sb_init(&h);
        sb_append(&h, "{\"type\":\"incoming_watch\",\"reqId\":");
        sb_append_json_str(&h, reqId);
        sb_append(&h, ",\"sid\":");
        sb_append_json_str(&h, sid);
        sb_append(&h, ",\"peer\":");
        sb_append_json_str(&h, peer);
        sb_append(&h, ",\"fromUid\":");
        sb_append_json_str(&h, invokerUid);
        sb_append(&h, ",\"fromName\":");
        sb_append_json_str(&h, invokerName ? invokerName : "");
        sb_appendf(&h, ",\"fromClientId\":%u,\"sch\":%llu,\"proto\":%d}", (unsigned)invokerId, (unsigned long long)sch, reqProto);
        if (!h.oom) pipe_bridge_send(sb_cstr(&h));
        sb_free(&h);
    } else if (strcmp(type, "WATCH_ACCEPT") == 0 || strcmp(type, "WATCH_REJECT") == 0) {
        char reqId[80] = "", room[140] = "", token[140] = "", signalUrl[220] = "", reason[120] = "", peer[80] = "";
        char mode[8] = "", negId[40] = "", rejReason[40] = "rejected";
        int  accepted = (strcmp(type, "WATCH_ACCEPT") == 0);
        int  gen = 0, accProto = 1;
        if (!json_get_string(raw, "reqId", reqId, sizeof(reqId))) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        json_get_string(raw, "room", room, sizeof(room));
        json_get_string(raw, "token", token, sizeof(token));
        json_get_string(raw, "signalUrl", signalUrl, sizeof(signalUrl));
        json_get_string(raw, "reason", reason, sizeof(reason));
        json_get_string(raw, "peer", peer, sizeof(peer));
        json_get_string(raw, "mode", mode, sizeof(mode));
        {
            int64_t g64 = 0;
            json_get_int64(raw, "gen", &g64);
            gen = (int)g64;
        }
        {
            int64_t p64 = 0;
            if (json_get_int64(raw, "proto", &p64)) accProto = (int)p64;
        }
        json_get_string(raw, "negId", negId, sizeof(negId));
        json_get_string(raw, "rejReason", rejReason, sizeof(rejReason));
        /* 只接受当前已记录共享者（UID 与回调一致）的回复 */
        Share* sh = find_share_by_uid_locked(sch, invokerUid);
        if (!sh || strcmp(sh->sid, sid) != 0) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        Conn* c = find_conn(sch);
        if (!c) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        /* 继续使用上方已有的 Sch 校验上下文 */
        int isTs3Mode = (strcmp(mode, "ts3") == 0);
        if (accepted && isTs3Mode) {
            /* 必须存在对应的待响应请求且属于本机（防止伪造批准） */
            if (peer[0] && !valid_peer(peer)) {
                LeaveCriticalSection(&g_lock);
                return;
            }
            /* 兼容：若查看端未带 peer，则按 reqId 精确匹配 */
        }
        PendingViewer* pv = NULL;
        if (accepted && isTs3Mode) {
            for (int i = 0; i < MAX_PENDING_REQS; ++i) {
                if (g_pending_viewers[i].used && g_pending_viewers[i].sch == sch && strcmp(g_pending_viewers[i].sid, sid) == 0 &&
                    strcmp(g_pending_viewers[i].reqId, reqId) == 0 && strcmp(g_pending_viewers[i].peer, peer) == 0) {
                    pv = &g_pending_viewers[i];
                    break;
                }
            }
            if (!pv) {
                LOGI("忽略未匹配待响应请求的 WATCH_ACCEPT reqId=%s", reqId);
                LeaveCriticalSection(&g_lock);
                return;
            }
            char chStr2[32];
            snprintf(chStr2, sizeof(chStr2), "%llu", (unsigned long long)c->channelId);
            SigSession* s = sig_alloc_locked(sch, sid, reqId, peer, gen > 0 ? gen : 1, 2);
            if (!s) {
                char d[160];
                snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"sid\":\"%s\",\"reason\":\"busy\"}", reqId, sid);
                ts3_send(sch, "WATCH_REJECT", sid, NULL, d, 1, sh->clientId);
                memset(pv, 0, sizeof(PendingViewer));
                LeaveCriticalSection(&g_lock);
                return;
            }
            s->hostId = sh->clientId;
            snprintf(s->hostUid, sizeof(s->hostUid), "%s", invokerUid);
            s->viewerId = c->selfId;
            snprintf(s->viewerUid, sizeof(s->viewerUid), "%s", c->selfUid);
            s->tick = now_tick_ms();
            /* 向共享者插件发送 READY（带确认），然后通知本机辅助程序进入观看连接流程 */
            sig_send_ctrl_locked(s, "ready", "", s->gen, NULL, 0);
            memset(pv, 0, sizeof(PendingViewer));
            LOGI("TS3 信令会话建立（观看者）");
        }
        sb_t h;
        sb_init(&h);
        sb_append(&h, "{\"type\":\"watch_result\",\"reqId\":");
        sb_append_json_str(&h, reqId);
        sb_append(&h, ",\"sid\":");
        sb_append_json_str(&h, sid);
        sb_append(&h, ",\"accepted\":");
        sb_append(&h, accepted ? "true" : "false");
        sb_append(&h, ",\"mode\":");
        sb_append_json_str(&h, isTs3Mode ? "ts3" : "ws");
        sb_appendf(&h, ",\"gen\":%d,\"proto\":%d", gen, accProto);
        sb_append(&h, ",\"room\":");
        sb_append_json_str(&h, room);
        sb_append(&h, ",\"token\":");
        sb_append_json_str(&h, token);
        sb_append(&h, ",\"signalUrl\":");
        sb_append_json_str(&h, signalUrl);
        sb_append(&h, ",\"reason\":");
        sb_append_json_str(&h, reason);
        sb_append(&h, ",\"peer\":");
        sb_append_json_str(&h, peer);
        sb_append(&h, ",\"negId\":");
        sb_append_json_str(&h, negId);
        sb_append(&h, ",\"rejReason\":");
        sb_append_json_str(&h, rejReason);
        sb_append(&h, "}");
        if (!h.oom) pipe_bridge_send(sb_cstr(&h));
        sb_free(&h);
        (void)rejReason;
    } else if (strcmp(type, "SIG") == 0) {
        /* TS3 免后台信令分片（定向，已批准会话） */
        char k[16] = "", id[40] = "", pk[24] = "", outId[40] = "";
        int  seq = -1, n = 0, off = 0, len = 0, gen = 0;
        char sumHex[16] = "", reqId[80] = "", peer[80] = "";
        json_get_string(raw, "reqId", reqId, sizeof(reqId));
        json_get_string(raw, "peer", peer, sizeof(peer));
        json_get_string(raw, "k", k, sizeof(k));
        json_get_string(raw, "id", id, sizeof(id));
        {
            int64_t t64 = 0;
            json_get_int64(raw, "seq", &t64);
            seq = (int)t64;
            if (json_get_int64(raw, "n", &t64)) n = (int)t64;
            if (json_get_int64(raw, "off", &t64)) off = (int)t64;
            if (json_get_int64(raw, "len", &t64)) len = (int)t64;
            if (json_get_int64(raw, "gen", &t64)) gen = (int)t64;
        }
        json_get_string(raw, "sum", sumHex, sizeof(sumHex));
        uint32_t sum = 0;
        if (sscanf(sumHex, "%x", &sum) != 1) sum = 0;
        uint64_t ch64 = chStr[0] ? strtoull(chStr, NULL, 10) : 0;
        if (ch64 != c->channelId) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        if (!valid_sid(sid) || strlen(id) < 8 || strlen(id) > 36 || !sig_k_valid(k) || gen < 1) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        /* 找本机侧已批准会话：观看者发给共享者时本机是 host（共享中），共享者发给观看者时本机是 viewer（观看中） */
        SigSession* s = NULL;
        if (invokerName == NULL || invokerUid == NULL) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
            SigSession* cand = &g_sigs[i];
            if (!cand->used || cand->sch != sch || strcmp(cand->sid, sid) != 0) continue;
            if (strcmp(cand->reqId, reqId) != 0 || strcmp(cand->peer, peer) != 0) continue;
            anyID peerExpected = (cand->role == 1) ? cand->viewerId : cand->hostId;
            const char* uidExpected = (cand->role == 1) ? cand->viewerUid : cand->hostUid;
            if (invokerId != peerExpected) continue;
            if (uidExpected[0] && invokerUid && strcmp(uidExpected, invokerUid) != 0) continue;
            s = cand;
            break;
        }
        if (!s || gen < s->gen) {
            /* 非会话成员或旧代次：丢弃 */
            LeaveCriticalSection(&g_lock);
            return;
        }
        if (gen > s->gen) {
            s->gen = gen;
            if (s->asmp) sig_asm_clear(s->asmp);
            /* 对端已进入新代次：尚未发完的旧代次消息不再发送 */
            for (int oi = 0; oi < MAX_SIG_OUT; ++oi) {
                if (g_sigout[oi].used && g_sigout[oi].sidx == (int)(s - g_sigs) && g_sigout[oi].gen < gen)
                    sig_out_clear_slot_locked(&g_sigout[oi]);
            }
        }
        /* 解码分片载荷 */
        const char* p = strstr(raw, "\"p\":\"");
        if (!p) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        p += 5;
        const char* pend = strchr(p, '"');
        if (!pend) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        char pb64[1500];
        size_t plen = (size_t)(pend - p);
        if (plen >= sizeof(pb64)) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        memcpy(pb64, p, plen);
        pb64[plen] = '\0';
        unsigned char pdata[SIG_MAX_PAYLOAD + 4];
        int pdataLen = b64url_decode(pb64, pdata, sizeof(pdata));
        if (pdataLen <= 0) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        SigChunk ch;
        memset(&ch, 0, sizeof(ch));
        snprintf(ch.k, sizeof(ch.k), "%s", k);
        snprintf(ch.id, sizeof(ch.id), "%s", id);
        ch.gen = gen;
        ch.seq = seq;
        ch.n = n;
        ch.off = off;
        ch.len = len;
        ch.sum = sum;
        ch.data = pdata;
        ch.data_len = (size_t)pdataLen;
        SigComplete done;
        int st = sig_asm_add(s->asmp, &ch, now_tick_ms(), &done);
        if (st == SIG_ADD_COMPLETE) {
            s->tick = now_tick_ms();
            /* 分片完整：只交付一次给本机辅助程序（带 base64url 载荷） */
            if (s->role == 2) {
                /* 观看者收到共享者的 OFFER：无需操作，辅助程序按 k 处理 */
            }
            char* db64 = (char*)malloc((size_t)done.len * 2 + 64);
            if (db64) {
                int dbn = b64url_encode(done.data, (size_t)done.len, db64, (size_t)done.len * 2 + 64);
                if (dbn > 0) {
                    sb_t h;
                    sb_init(&h);
                    sb_append(&h, "{\"type\":\"sig_data\",\"sch\":");
                    sb_appendf(&h, "%llu,\"sid\":", (unsigned long long)sch);
                    sb_append_json_str(&h, sid);
                    sb_append(&h, ",\"reqId\":");
                    sb_append_json_str(&h, s->reqId);
                    sb_append(&h, ",\"peer\":");
                    sb_append_json_str(&h, s->peer);
                    sb_appendf(&h, ",\"gen\":%d,\"k\":", s->gen);
                    sb_append_json_str(&h, done.k);
                    sb_append(&h, ",\"id\":");
                    sb_append_json_str(&h, done.id);
                    sb_appendf(&h, ",\"len\":%d,\"p\":", done.len);
                    sb_append_json_str(&h, db64);
                    sb_append(&h, "}");
                    if (!h.oom) pipe_bridge_send(sb_cstr(&h));
                    sb_free(&h);
                }
                free(db64);
            }
            /* 通知发送端该消息 ID 已交付（汇总确认） */
            sig_send_ctrl_locked(s, "ack", done.id, s->gen, NULL, 0);
            LOGI("TS3 信令重组完成并交付 k=%s id=%s gen=%d len=%d", done.k, done.id, s->gen, done.len);
        } else if (st == SIG_ADD_CONFLICT || st == SIG_ADD_INVALID || st == SIG_ADD_FULL) {
            LOGI("TS3 信令分片被拒绝 status=%d k=%s id=%s seq=%d", st, k, id, seq);
        }
        (void)pk;
        (void)outId;
    } else if (strcmp(type, "SIG_CTRL") == 0) {
        char ctrl[16] = "", id[40] = "", reqId[80] = "", peer[80] = "";
        int  gen = 0;
        json_get_string(raw, "ctrl", ctrl, sizeof(ctrl));
        json_get_string(raw, "id", id, sizeof(id));
        json_get_string(raw, "reqId", reqId, sizeof(reqId));
        json_get_string(raw, "peer", peer, sizeof(peer));
        {
            int64_t g64 = 0;
            if (json_get_int64(raw, "gen", &g64)) gen = (int)g64;
        }
        if (!ctrl[0]) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        int64_t mvals[64];
        int mcount = 0;
        const char* ma = strstr(raw, "\"missing\":[");
        if (ma) {
            ma += 11;
            while (*ma && *ma != ']' && mcount < 64) {
                while (*ma == ' ' || *ma == ',') ma++;
                if (*ma == ']') break;
                char* end = NULL;
                long v = strtol(ma, &end, 10);
                if (end == ma) break;
                mvals[mcount++] = v;
                ma = end;
            }
        }
        int missing[64];
        for (int i = 0; i < mcount; ++i) missing[i] = (int)mvals[i];
        SigSession* s = NULL;
        if (strcmp(ctrl, "ready") == 0) {
            /* 共享者收到观看者 READY：创建/确认 host 侧会话（已批准请求需匹配回调身份） */
            SigSession* fs = sig_find_locked(sch, sid, reqId, peer);
            if (!fs) {
                int peerOk = 0;
                for (int i = 0; i < MAX_PENDING_REQS; ++i) {
                    if (g_pending_reqs[i].used && g_pending_reqs[i].approved && g_pending_reqs[i].sch == sch &&
                        strcmp(g_pending_reqs[i].sid, sid) == 0 && strcmp(g_pending_reqs[i].reqId, reqId) == 0 &&
                        strcmp(g_pending_reqs[i].peer, peer) == 0 && g_pending_reqs[i].viewerId == invokerId &&
                        strcmp(g_pending_reqs[i].viewerUid, invokerUid ? invokerUid : "") == 0) {
                        peerOk = 1;
                        break;
                    }
                }
                if (!peerOk) {
                    LeaveCriticalSection(&g_lock);
                    return;
                }
                fs = sig_alloc_locked(sch, sid, reqId, peer, gen > 0 ? gen : 1, 1);
                if (!fs) {
                    LeaveCriticalSection(&g_lock);
                    return;
                }
                fs->viewerId = invokerId;
                snprintf(fs->viewerUid, sizeof(fs->viewerUid), "%s", invokerUid);
                fs->hostId = c->selfId;
                snprintf(fs->hostUid, sizeof(fs->hostUid), "%s", c->selfUid);
                fs->gen = gen > 0 ? gen : 1;
                fs->tick = now_tick_ms();
                LOGI("TS3 信令会话建立（共享者）");
            } else {
                anyID peerExpected = (fs->role == 1) ? fs->viewerId : fs->hostId;
                if (invokerId != peerExpected) {
                    LeaveCriticalSection(&g_lock);
                    return;
                }
                if (gen > fs->gen) fs->gen = gen;
            }
            /* 清除已批准待响应记录（READY 已确认） */
            for (int i = 0; i < MAX_PENDING_REQS; ++i) {
                if (g_pending_reqs[i].used && g_pending_reqs[i].sch == sch && strcmp(g_pending_reqs[i].sid, sid) == 0 &&
                    strcmp(g_pending_reqs[i].reqId, reqId) == 0 && strcmp(g_pending_reqs[i].peer, peer) == 0) {
                    memset(&g_pending_reqs[i], 0, sizeof(PendingWatch));
                }
            }
            sb_t h;
            sb_init(&h);
            sb_append(&h, "{\"type\":\"sig_ready\",\"sch\":");
            sb_appendf(&h, "%llu,\"sid\":", (unsigned long long)sch);
            sb_append_json_str(&h, sid);
            sb_append(&h, ",\"reqId\":");
            sb_append_json_str(&h, reqId);
            sb_append(&h, ",\"peer\":");
            sb_append_json_str(&h, peer);
            sb_appendf(&h, ",\"gen\":%d}", fs->gen);
            if (!h.oom) pipe_bridge_send(sb_cstr(&h));
            sb_free(&h);
            LeaveCriticalSection(&g_lock);
            return;
        }
        /* 其它控制消息：按会话匹配（发送者必须是本会话对端） */
        for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
            SigSession* cand = &g_sigs[i];
            if (!cand->used || cand->sch != sch || strcmp(cand->sid, sid) != 0) continue;
            if (reqId[0] && strcmp(cand->reqId, reqId) != 0) continue;
            if (peer[0] && strcmp(cand->peer, peer) != 0) continue;
            anyID peerExpected = (cand->role == 1) ? cand->viewerId : cand->hostId;
            const char* uidExpected = (cand->role == 1) ? cand->viewerUid : cand->hostUid;
            if (invokerId != peerExpected) continue;
            if (uidExpected[0] && invokerUid && strcmp(uidExpected, invokerUid) != 0) continue;
            s = cand;
            break;
        }
        if (!s) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        if (strcmp(ctrl, "nack") == 0) {
            SigOut* o = sig_out_find_locked(sch, id);
            if (o && o->sidx == (int)(s - g_sigs)) {
                s->tick = now_tick_ms();
                sig_out_nack_locked(o, missing, mcount);
                LOGI("TS3 信令收到 NACK id=%s missing=%d", id, mcount);
            }
        } else if (strcmp(ctrl, "ack") == 0) {
            SigOut* o = sig_out_find_locked(sch, id);
            if (o && o->sidx == (int)(s - g_sigs)) {
                s->tick = now_tick_ms();
                sig_out_clear_slot_locked(o);
                LOGI("TS3 信令对方已确认 id=%s", id);
            }
        } else if (strcmp(ctrl, "bye") == 0) {
            /* 对端终止会话：清理插件状态并通知本机辅助程序停止/释放 */
            char origSid[80], origReq[80], origPeer[80];
            snprintf(origSid, sizeof(origSid), "%s", s->sid);
            snprintf(origReq, sizeof(origReq), "%s", s->reqId);
            snprintf(origPeer, sizeof(origPeer), "%s", s->peer);
            int origRole = s->role;
            sig_out_clear_session_locked((int)(s - g_sigs));
            sig_session_clear_locked(s);
            LOGI("TS3 信令会话结束（对端 bye）");
            {
                sb_t hb;
                sb_init(&hb);
                sb_append(&hb, "{\"type\":\"sig_peer_bye\",\"sch\":");
                sb_appendf(&hb, "%llu,\"sid\":", (unsigned long long)sch);
                sb_append_json_str(&hb, origSid);
                sb_append(&hb, ",\"reqId\":");
                sb_append_json_str(&hb, origReq);
                sb_append(&hb, ",\"peer\":");
                sb_append_json_str(&hb, origPeer);
                sb_appendf(&hb, ",\"role\":%d}", origRole);
                if (!hb.oom) pipe_bridge_send(sb_cstr(&hb));
                sb_free(&hb);
            }
        } else if (strcmp(ctrl, "restart") == 0) {
            /* 对端请求新的协商代次 */
            if (gen > s->gen) {
                s->tick = now_tick_ms();
                s->gen = gen;
                if (s->asmp) sig_asm_clear(s->asmp);
                sig_out_clear_session_locked((int)(s - g_sigs));
                LOGI("TS3 信令对端重启协商 gen=%d", gen);
            }
        } else if (strcmp(ctrl, "error") == 0) {
            char buf[256];
            snprintf(buf, sizeof(buf), "{\"type\":\"sig_failed\",\"reason\":\"peer_error\",\"k\":\"\",\"id\":\"\",\"gen\":%d}", gen);
            pipe_bridge_send(buf);
        }
    } else if (strcmp(type, "WATCH_STOP") == 0) {
        char peer[80] = "";
        json_get_string(raw, "peer", peer, sizeof(peer));
        if (g_ownActive && g_ownSch == sch && strcmp(sid, g_ownSid) == 0 && valid_peer(peer)) {
            /* 清理该观看者的 TS3 信令会话与出站队列 */
            for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
                if (g_sigs[i].used && g_sigs[i].sch == sch && strcmp(g_sigs[i].sid, sid) == 0 && strcmp(g_sigs[i].peer, peer) == 0) {
                    sig_out_clear_session_locked(i);
                    sig_session_clear_locked(&g_sigs[i]);
                }
            }
            sb_t h;
            sb_init(&h);
            sb_append(&h, "{\"type\":\"incoming_watch_cancel\",\"sid\":");
            sb_append_json_str(&h, sid);
            sb_append(&h, ",\"peer\":");
            sb_append_json_str(&h, peer);
            sb_append(&h, "}");
            if (!h.oom) pipe_bridge_send(sb_cstr(&h));
            sb_free(&h);
        }
    }
    LeaveCriticalSection(&g_lock);
}

/* ---------- 管道消息处理（辅助程序 -> 插件） ---------- */

static PendingWatch* find_pending_req_locked(const char* reqId, const char* peer)
{
    for (int i = 0; i < MAX_PENDING_REQS; ++i) {
        if (g_pending_reqs[i].used && strcmp(g_pending_reqs[i].reqId, reqId) == 0 && strcmp(g_pending_reqs[i].peer, peer) == 0)
            return &g_pending_reqs[i];
    }
    return NULL;
}

/* ---------- V1.1 TS3 免后台信令（已批准会话、分片出站、重组转发） ---------- */

static void sig_session_clear_locked(SigSession* s)
{
    if (!s) return;
    if (s->asmp) {
        sig_asm_clear(s->asmp);
        free(s->asmp);
    }
    memset(s, 0, sizeof(*s));
}

static void sig_out_clear_slot_locked(SigOut* o)
{
    if (!o) return;
    if (o->payload) free(o->payload);
    memset(o, 0, sizeof(*o));
}

static void sig_out_clear_session_locked(int sidx)
{
    for (int i = 0; i < MAX_SIG_OUT; ++i) {
        if (g_sigout[i].used && g_sigout[i].sidx == sidx) sig_out_clear_slot_locked(&g_sigout[i]);
    }
}

static void sig_sessions_clear_sch_locked(uint64_t sch)
{
    for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
        if (g_sigs[i].used && g_sigs[i].sch == sch) {
            sig_out_clear_session_locked(i);
            sig_session_clear_locked(&g_sigs[i]);
        }
    }
}

static void sig_sessions_clear_client_locked(uint64_t sch, anyID clientId, const char* uid)
{
    for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
        SigSession* s = &g_sigs[i];
        if (!s->used || s->sch != sch) continue;
        int match = 0;
        if (s->role == 1 && clientId != 0 && s->viewerId == clientId) match = 1;
        if (s->role == 2 && clientId != 0 && s->hostId == clientId) match = 1;
        if (!match && uid && uid[0]) {
            if (strcmp(s->viewerUid, uid) == 0 || strcmp(s->hostUid, uid) == 0) match = 1;
        }
        if (match) {
            sig_out_clear_session_locked(i);
            sig_session_clear_locked(s);
        }
    }
}

static SigSession* sig_find_locked(uint64_t sch, const char* sid, const char* reqId, const char* peer)
{
    for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
        SigSession* s = &g_sigs[i];
        if (!s->used || s->sch != sch) continue;
        if (sid && sid[0] && strcmp(s->sid, sid) != 0) continue;
        if (reqId && reqId[0] && strcmp(s->reqId, reqId) != 0) continue;
        if (peer && peer[0] && strcmp(s->peer, peer) != 0) continue;
        return s;
    }
    return NULL;
}

static SigSession* sig_alloc_locked(uint64_t sch, const char* sid, const char* reqId, const char* peer, int gen, int role)
{
    SigSession* s = sig_find_locked(sch, sid, reqId, peer);
    if (s) {
        if (s->gen != gen) {
            sig_out_clear_session_locked((int)(s - g_sigs));
        }
        s->gen = gen;
        s->role = role;
        s->tick = now_tick_ms();
        if (s->asmp) sig_asm_clear(s->asmp);
        return s;
    }
    for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
        if (!g_sigs[i].used) {
            s = &g_sigs[i];
            memset(s, 0, sizeof(*s));
            s->asmp = (SigAssembler*)calloc(1, sizeof(SigAssembler));
            if (!s->asmp) return NULL;
            sig_asm_init(s->asmp);
            s->used = 1;
            s->sch = sch;
            snprintf(s->sid, sizeof(s->sid), "%s", sid ? sid : "");
            snprintf(s->reqId, sizeof(s->reqId), "%s", reqId ? reqId : "");
            snprintf(s->peer, sizeof(s->peer), "%s", peer ? peer : "");
            s->gen = gen;
            s->role = role;
            s->tick = now_tick_ms();
            return s;
        }
    }
    return NULL;
}

static int sig_session_slot(SigSession* s)
{
    if (!s) return -1;
    return (int)(s - g_sigs);
}

static void sig_send_ctrl_locked(SigSession* s, const char* ctrl, const char* id, int gen, const int* missing, int mcount)
{
    if (!s || !s->used) return;
    Conn* c = find_conn(s->sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) return;
    char mid[24];
    if (random_hex(mid, 20) != 0) return;
    char chStr[32];
    snprintf(chStr, sizeof(chStr), "%llu", (unsigned long long)c->channelId);
    char json[2048];
    int  jn = sig_build_ctrl_json(json, sizeof(json), mid, now_ms(), c->serverUid, chStr, s->sid, ctrl, id, gen, s->reqId, s->peer, missing,
                                  mcount);
    if (jn < 0) return;
    anyID target = (s->role == 1) ? s->viewerId : s->hostId;
    char  entry[1024];
    int   en = sig_build_ctrl_json(entry, sizeof(entry), mid, now_ms(), c->serverUid, chStr, s->sid, ctrl, id, gen, s->reqId, s->peer,
                                   missing, mcount);
    if (en < 0) return;
    if (ts3_send_json_raw(s->sch, entry, 1, target, ctrl) < 0) {
        LOGI("TS3 信令控制发送超限 ctrl=%s", ctrl);
    }
}

/* 组装单个分片并定向发送。返回 0 成功，-1 失败。 */
static int sig_out_send_seq_locked(SigOut* o, int seq)
{
    if (!o || !o->used) return -1;
    SigSession* s = &g_sigs[o->sidx];
    if (!s->used || !s->asmp) return -1;
    Conn* c = find_conn(o->sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) return -1;
    if (seq < 0 || seq >= o->n) return -1;
    int off = seq * o->cap;
    int clen = o->len - off;
    if (clen > o->cap) clen = o->cap;
    if (clen <= 0) return -1;
    char b64[1600];
    if (b64url_encode(o->payload + off, (size_t)clen, b64, sizeof(b64)) < 0) return -1;
    char mid[24];
    if (random_hex(mid, 20) != 0) return -1;
    char chStr[32];
    snprintf(chStr, sizeof(chStr), "%llu", (unsigned long long)c->channelId);
    char json[4096];
    int  jn = sig_build_sig_json(json, sizeof(json), mid, now_ms(), c->serverUid, chStr, s->sid, o->k, o->id, seq, o->n, off, o->len, o->sum,
                                 o->gen, s->reqId, s->peer, b64);
    if (jn < 0) return -1;
    anyID target = (s->role == 1) ? s->viewerId : s->hostId;
    if (ts3_send_json_raw(o->sch, json, 1, target, "SIG") < 0) return -1;
    return 0;
}

/* 从出站队列取出下一个待发分片（每次调用最多发一片）。
 * 全局按入队顺序（FIFO）发送：同一条消息的分片天然连续，消息之间保持
 * SDP -> 候选批次 -> ICE_COMPLETE -> 状态 的因果顺序，避免乱序重组槽被占满。 */
static int sig_pump_one_locked(void)
{
    SigOut* best = NULL;
    for (int i = 0; i < MAX_SIG_OUT; ++i) {
        SigOut* o = &g_sigout[i];
        if (!o->used) continue;
        if (!g_sigs[o->sidx].used) {
            sig_out_clear_slot_locked(o);
            continue;
        }
        if (o->ppos >= o->pcnt) continue;
        if (!best || o->order < best->order) best = o;
    }
    if (!best) return 0;
    int seq = best->pending[best->ppos++];
    int sent = sig_out_send_seq_locked(best, seq) == 0;
    best->last_tick = now_tick_ms();
    return sent;
}

static void sig_out_prune_locked(uint64_t now)
{
    for (int i = 0; i < MAX_SIG_OUT; ++i) {
        SigOut* o = &g_sigout[i];
        if (!o->used) continue;
        if (!g_sigs[o->sidx].used) {
            sig_out_clear_slot_locked(o);
            continue;
        }
        if (now - o->created_tick > SIG_EXPIRE_MS) {
            char buf[256];
            snprintf(buf, sizeof(buf), "{\"type\":\"sig_failed\",\"reason\":\"send_timeout\",\"k\":\"%s\",\"id\":\"%s\",\"gen\":%d}", o->k, o->id,
                     o->gen);
            pipe_bridge_send(buf);
            LOGI("TS3 信令发送超时 k=%s id=%s gen=%d", o->k, o->id, o->gen);
            sig_out_clear_slot_locked(o);
        }
    }
}

static SigOut* sig_out_find_locked(uint64_t sch, const char* id)
{
    if (!id || !id[0]) return NULL;
    for (int i = 0; i < MAX_SIG_OUT; ++i)
        if (g_sigout[i].used && g_sigout[i].sch == sch && strcmp(g_sigout[i].id, id) == 0) return &g_sigout[i];
    return NULL;
}

/* 请求重传若干片（有限次数） */
static void sig_out_nack_locked(SigOut* o, const int* missing, int mcount)
{
    if (!o || !o->used) return;
    if (o->resend_count >= SIG_MAX_RESEND) {
        LOGI("TS3 信令重传已达上限 k=%s id=%s", o->k, o->id);
        return;
    }
    o->resend_count++;
    int list[SIG_MAX_CHUNKS];
    int n = 0;
    for (int i = 0; i < mcount && n < SIG_MAX_CHUNKS; ++i) {
        int seq = missing[i];
        if (seq < 0 || seq >= o->n) continue;
        int dup = 0;
        for (int j = o->ppos; j < o->pcnt; ++j)
            if (o->pending[j] == seq) {
                dup = 1;
                break;
            }
        if (dup) continue;
        list[n++] = seq;
    }
    if (n == 0) return;
    /* 重新排队：把缺失片插到当前 pending 队尾（后续发送） */
    for (int i = 0; i < n; ++i) {
        if (o->pcnt >= SIG_MAX_PENDING_SEQS) break;
        o->pending[o->pcnt++] = list[i];
    }
}

/* 重组器 tick 回调：发 NACK 或报告超时（在 g_lock 内调用） */
static void sig_asm_event_cb(void* ctx, const SigTickEvent* ev)
{
    int sidx = (int)(intptr_t)ctx;
    if (sidx < 0 || sidx >= MAX_SIG_SESSIONS) return;
    SigSession* s = &g_sigs[sidx];
    if (!s->used) return;
    if (!ev->timed_out) {
        int m[32];
        int mn = ev->missing_count > 32 ? 32 : ev->missing_count;
        for (int i = 0; i < mn; ++i) m[i] = ev->missing[i];
        sig_send_ctrl_locked(s, "nack", ev->id, ev->gen, m, mn);
        LOGI("TS3 信令重组请求补发 id=%s gen=%d missing=%d", ev->id, ev->gen, ev->missing_count);
    } else {
        char buf[256];
        snprintf(buf, sizeof(buf), "{\"type\":\"sig_failed\",\"reason\":\"reasm_timeout\",\"k\":\"%s\",\"id\":\"%s\",\"gen\":%d}", ev->k, ev->id,
                 ev->gen);
        pipe_bridge_send(buf);
        LOGI("TS3 信令重组超时 id=%s gen=%d", ev->id, ev->gen);
    }
}

/* 将 JS 提供的原始字节分片入队（在 g_lock 内调用） */
static int sig_enqueue_payload_locked(SigSession* s, const char* k, const char* id, int gen, const unsigned char* data, int len)
{
    if (!s || !s->used || !data || len <= 0 || len > SIG_MAX_MESSAGE) return -1;
    if (!id || strlen(id) < 8 || strlen(id) > 36) return -1;
    if (!sig_k_valid(k)) return -1;
    if (gen < 1 || gen < s->gen) return -1;
    Conn* c = find_conn(s->sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) return -1;
    /* 新的本地代次：清理同会话尚未发完的旧代次消息与旧重组（Trickle ICE Restart/重建） */
    if (gen > s->gen) {
        s->gen = gen;
        if (s->asmp) sig_asm_clear(s->asmp);
        sig_out_clear_session_locked(sig_session_slot(s));
    }
    /* 每个会话最多 12 条出站消息（Trickle 候选批次、完成、状态可能连续入队） */
    int count = 0;
    for (int i = 0; i < MAX_SIG_OUT; ++i) {
        if (g_sigout[i].used && g_sigout[i].sidx == sig_session_slot(s)) count++;
    }
    if (count >= SIG_OUT_MAX_PER_SESSION) return -1;
    SigOut* o = NULL;
    for (int i = 0; i < MAX_SIG_OUT; ++i) {
        if (!g_sigout[i].used) {
            o = &g_sigout[i];
            break;
        }
    }
    if (!o) return -1;
    memset(o, 0, sizeof(*o));
    char mid[24], chStr[32];
    if (random_hex(mid, 20) != 0) return -1;
    snprintf(chStr, sizeof(chStr), "%llu", (unsigned long long)c->channelId);
    int cap = sig_max_chunk_for(TS3SS_MAX_TS3_CMD, mid, now_ms(), c->serverUid, chStr, s->sid, k, id, gen, s->reqId, s->peer);
    if (cap <= 0) {
        LOGE("TS3 信令无法计算分片容量（字段过长）");
        return -1;
    }
    int n = sig_chunk_count(len, cap);
    if (n <= 0) return -1;
    o->payload = (unsigned char*)malloc((size_t)len);
    if (!o->payload) return -1;
    memcpy(o->payload, data, (size_t)len);
    o->used = 1;
    o->sidx = sig_session_slot(s);
    o->sch = s->sch;
    o->gen = gen;
    snprintf(o->k, sizeof(o->k), "%s", k);
    snprintf(o->id, sizeof(o->id), "%s", id);
    o->n = n;
    o->cap = cap;
    o->len = len;
    o->sum = sig_crc32(0, data, (size_t)len);
    o->created_tick = o->last_tick = now_tick_ms();
    o->order = ++g_sig_order;
    for (int i = 0; i < n; ++i) o->pending[i] = i;
    o->pcnt = n;
    o->ppos = 0;
    o->resend_count = 0;
    LOGI("TS3 信令入队 k=%s id=%s gen=%d len=%d cap=%d chunks=%d", k, id, gen, len, cap, n);
    return 0;
}

static void handle_helper_message(const char* line)
{
    if (!line || line[0] != '{') return;
    char type[40] = "";
    if (!json_get_string(line, "type", type, sizeof(type))) return;

    if (!strcmp(type,"cast_send")) {
        char action[24]="", sid[80]="", uid[96]="", key[80]="";
        int64_t sch=0, channel=0, target=0;
        if (!json_get_int64(line,"sch",&sch) || !json_get_int64(line,"channelId",&channel) ||
            !json_get_string(line,"action",action,sizeof(action))) return;
        json_get_string(line,"sid",sid,sizeof(sid));
        if (sid[0] && !relay_key(sid)) return;
        EnterCriticalSection(&g_lock);
        Conn* c = find_conn(sch);
        uint64_t current=0;
        if (c && c->channelId==(uint64_t)channel && ts3Functions.getChannelOfClient(sch,c->selfId,&current)==ERROR_ok && current==c->channelId) {
            if (!strcmp(action,"CAST_STATUS")) {
                memcpy(c->casting, sid, strlen(sid)+1);
                ts3_send(sch,action,sid,NULL,NULL,0,0);
                push_state_locked();
            } else if (sid[0] && json_get_int64(line,"id",&target) && target>0 && target<=65535 &&
                       json_get_string(line,"uid",uid,sizeof(uid)) && uid[0] &&
                       (!strcmp(action,"CAST_ASK") || ((!strcmp(action,"CAST_GRANT") || !strcmp(action,"CAST_DENY")) && !strcmp(c->casting,sid)))) {
                char* actual=NULL;
                if (ts3Functions.getChannelOfClient(sch,(anyID)target,&current)==ERROR_ok && current==c->channelId &&
                    ts3Functions.getClientVariableAsString(sch,(anyID)target,CLIENT_UNIQUE_IDENTIFIER,&actual)==ERROR_ok && actual) {
                    if (!strcmp(actual,uid) && (strcmp(action,"CAST_GRANT") ||
                        (json_get_string(line,"key",key,sizeof(key)) && relay_key(key))))
                        ts3_send(sch,action,sid,key,NULL,1,(anyID)target);
                    ts3Functions.freeMemory(actual);
                }
            }
        }
        LeaveCriticalSection(&g_lock);
        return;
    }
    if (strcmp(type, "hello") == 0 || strcmp(type, "get_state") == 0) {
        EnterCriticalSection(&g_lock);
        sb_t sb;
        sb_init(&sb);
        sb_append(&sb, "{\"type\":\"welcome\",\"pipe\":");
        sb_append_json_str(&sb, g_pipe_name_u8);
        sb_appendf(&sb, ",\"ts3Pid\":%lu,\"version\":\"%s\"}", (unsigned long)GetCurrentProcessId(), TS3SS_VERSION);
        if (!sb.oom) pipe_bridge_send(sb_cstr(&sb));
        sb_free(&sb);
        push_state_locked();
        LeaveCriticalSection(&g_lock);
        return;
    }
    if (strcmp(type, "log") == 0) {
        char msg[512] = "";
        json_get_string(line, "msg", msg, sizeof(msg));
        LOGI("helper: %s", msg);
        return;
    }

    if (strcmp(type, "sig_info") == 0) {
        /* 辅助程序上报：当前 TS3 信令会话统计（只记录，不改状态） */
        char sid[80] = "", peer[80] = "", k[16] = "", id[40] = "";
        int  gen = 0, len = 0, chunks = 0;
        int64_t sch64 = 0;
        json_get_int64(line, "sch", &sch64);
        {
            int64_t v = 0;
            if (json_get_int64(line, "gen", &v)) gen = (int)v;
            if (json_get_int64(line, "len", &v)) len = (int)v;
            if (json_get_int64(line, "chunks", &v)) chunks = (int)v;
        }
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "peer", peer, sizeof(peer));
        json_get_string(line, "k", k, sizeof(k));
        json_get_string(line, "id", id, sizeof(id));
        (void)sch64;
        LOGI("TS3 信令状态 gen=%d k=%s len=%d chunks=%d", gen, k, len, chunks);
        return;
    }
    if (strcmp(type, "closing") == 0) {
        LOGI("辅助程序正在退出");
        return;
    }

    if (strcmp(type, "share_state") == 0 || strcmp(type, "stop_share") == 0) {
        int64_t sch64 = 0;
        char    state[24] = "stopped", sid[80] = "", title[160] = "", sigMode[8] = "";
        int64_t viewers = 0;
        json_get_int64(line, "sch", &sch64);
        json_get_string(line, "state", state, sizeof(state));
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "title", title, sizeof(title));
        json_get_int64(line, "viewers", &viewers);
        json_get_string(line, "sigMode", sigMode, sizeof(sigMode));
        uint64_t sch = (uint64_t)sch64;
        int      stopping = (strcmp(type, "stop_share") == 0 || strcmp(state, "stopped") == 0);
        EnterCriticalSection(&g_lock);
        Conn* c = find_conn(sch);
        if (stopping) {
            if (g_ownActive && g_ownSch == sch && (!sid[0] || strcmp(sid, g_ownSid) == 0)) {
                /* 停止：清理本机发起的所有 TS3 信令会话与出站队列 */
                for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
                    if (g_sigs[i].used && g_sigs[i].sch == sch && g_sigs[i].role == 1) {
                        for (int j = 0; j < MAX_PENDING_REQS; ++j) {
                            if (g_pending_reqs[j].used && g_pending_reqs[j].sch == sch &&
                                strcmp(g_pending_reqs[j].sid, g_sigs[i].sid) == 0 && strcmp(g_pending_reqs[j].peer, g_sigs[i].peer) == 0) {
                                memset(&g_pending_reqs[j], 0, sizeof(PendingWatch));
                            }
                        }
                        sig_out_clear_session_locked(i);
                        sig_session_clear_locked(&g_sigs[i]);
                    }
                }
                broadcast_own_state_locked(2);
                g_ownActive = 0;
                g_ownPaused = 0;
                g_ownSid[0] = '\0';
                g_ownTitle[0] = '\0';
                g_ownViewers = 0;
            }
        } else if (c && c->status == STATUS_CONNECTION_ESTABLISHED && valid_sid(sid)) {
            int wasActive = g_ownActive && g_ownSch == sch && strcmp(sid, g_ownSid) == 0;
            int newPaused = (strcmp(state, "paused") == 0);
            if (sigMode[0]) snprintf(g_ownSigMode, sizeof(g_ownSigMode), "%s", sigMode);
            if (!wasActive) {
                g_ownActive = 1;
                g_ownSch = sch;
                snprintf(g_ownSid, sizeof(g_ownSid), "%s", sid);
                snprintf(g_ownTitle, sizeof(g_ownTitle), "%s", title);
                g_ownViewers = (viewers >= 0 && viewers < 1000) ? (int)viewers : 0;
                g_ownPaused = newPaused;
                broadcast_own_state_locked(1);
            } else {
                int wasPaused = g_ownPaused;
                g_ownPaused = newPaused;
                if (viewers >= 0 && viewers < 1000) g_ownViewers = (int)viewers;
                snprintf(g_ownTitle, sizeof(g_ownTitle), "%s", title);
                if (wasPaused != newPaused) broadcast_own_state_locked(newPaused ? 3 : 4);
                else broadcast_own_state_locked(0);
            }
            push_state_locked();
        }
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "watch_request") == 0) {
        int64_t  sch64 = 0;
        char     sid[80] = "", reqId[80] = "", peer[80] = "";
        json_get_int64(line, "sch", &sch64);
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "reqId", reqId, sizeof(reqId));
        json_get_string(line, "peer", peer, sizeof(peer));
        char wantMode[8] = "ts3";
        json_get_string(line, "mode", wantMode, sizeof(wantMode));
        (void)wantMode;
        uint64_t sch = (uint64_t)sch64;
        if (!valid_sid(sid) || strlen(reqId) < 4 || !valid_peer(peer)) return;
        EnterCriticalSection(&g_lock);
        Conn* c = find_conn(sch);
        if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        Share* sh = find_share_by_sid_locked(sch, sid);
        if (!sh || !sh->active) {
            sb_t h;
            sb_init(&h);
            sb_append(&h, "{\"type\":\"watch_result\",\"reqId\":");
            sb_append_json_str(&h, reqId);
            sb_append(&h, ",\"sid\":");
            sb_append_json_str(&h, sid);
            sb_append(&h, ",\"accepted\":false,\"reason\":\"not_sharing\"}");
            if (!h.oom) pipe_bridge_send(sb_cstr(&h));
            sb_free(&h);
            LeaveCriticalSection(&g_lock);
            return;
        }
        /* 记录观看者侧待响应请求：批准时创建观看者信令会话 */
        PendingViewer* pv = NULL;
        for (int i = 0; i < MAX_PENDING_REQS; ++i) {
            if (!g_pending_viewers[i].used) {
                pv = &g_pending_viewers[i];
                break;
            }
        }
        if (!pv) {
            sb_t h;
            sb_init(&h);
            sb_append(&h, "{\"type\":\"watch_result\",\"reqId\":");
            sb_append_json_str(&h, reqId);
            sb_append(&h, ",\"sid\":");
            sb_append_json_str(&h, sid);
            sb_append(&h, ",\"accepted\":false,\"reason\":\"busy\"}");
            if (!h.oom) pipe_bridge_send(sb_cstr(&h));
            sb_free(&h);
            LeaveCriticalSection(&g_lock);
            return;
        }
        memset(pv, 0, sizeof(*pv));
        pv->used = 1;
        pv->sch = sch;
        snprintf(pv->sid, sizeof(pv->sid), "%s", sid);
        snprintf(pv->reqId, sizeof(pv->reqId), "%s", reqId);
        snprintf(pv->peer, sizeof(pv->peer), "%s", peer);
        pv->targetId = sh->clientId;
        snprintf(pv->targetUid, sizeof(pv->targetUid), "%s", sh->clientUid);
        pv->tick = now_tick_ms();
        /* 观看者请求：直接发往共享者客户端；等待其 WATCH_ACCEPT/WATCH_REJECT 回到本机辅助程序 */
        char selfName[129] = "";
        int  selfProto = TS3SS_PROTO_VERSION;
        if (c) snprintf(selfName, sizeof(selfName), "%s", c->selfName);
        char d[400];
        snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"sid\":\"%s\",\"peer\":\"%s\",\"name\":\"%s\",\"proto\":%d}", reqId, sid, peer, selfName,
                 selfProto);
        ts3_send(sch, "WATCH_REQUEST", sid, NULL, d, 1, sh->clientId);
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "watch_stop") == 0) {
        int64_t sch64 = 0;
        char    sid[80] = "", peer[80] = "";
        anyID   target = 0;
        json_get_int64(line, "sch", &sch64);
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "peer", peer, sizeof(peer));
        uint64_t sch = (uint64_t)sch64;
        EnterCriticalSection(&g_lock);
        /* 清理本机观看者侧会话与该 sid/peer 的待响应请求，并通知共享者 */
        Share* sh = find_share_by_sid_locked(sch, sid);
        if (sh && sh->active) {
            target = sh->clientId;
            char d[200];
            snprintf(d, sizeof(d), "{\"sid\":\"%s\",\"peer\":\"%s\"}", sid, valid_peer(peer) ? peer : "");
            ts3_send(sch, "WATCH_STOP", sid, NULL, d, 1, target);
        }
        for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
            if (g_sigs[i].used && g_sigs[i].sch == sch && strcmp(g_sigs[i].sid, sid) == 0 &&
                (!peer[0] || strcmp(g_sigs[i].peer, peer) == 0)) {
                if (g_sigs[i].role == 2) {
                    sig_send_ctrl_locked(&g_sigs[i], "bye", "", g_sigs[i].gen, NULL, 0);
                }
                sig_out_clear_session_locked(i);
                sig_session_clear_locked(&g_sigs[i]);
            }
        }
        for (int i = 0; i < MAX_PENDING_REQS; ++i) {
            if (g_pending_reqs[i].used && g_pending_reqs[i].sch == sch && strcmp(g_pending_reqs[i].sid, sid) == 0 &&
                strcmp(g_pending_reqs[i].peer, peer) == 0)
                memset(&g_pending_reqs[i], 0, sizeof(PendingWatch));
            if (g_pending_viewers[i].used && g_pending_viewers[i].sch == sch && strcmp(g_pending_viewers[i].sid, sid) == 0 &&
                strcmp(g_pending_viewers[i].peer, peer) == 0)
                memset(&g_pending_viewers[i], 0, sizeof(PendingViewer));
        }
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "watch_decision") == 0) {
        int64_t sch64 = 0;
        char    reqId[80] = "", sid[80] = "", peer[80] = "", room[140] = "", token[140] = "", signalUrl[220] = "", reason[120] = "";
        char    sigMode[8] = "ws", negId[40] = "";
        int     accept = 0, gen = 1;
        json_get_int64(line, "sch", &sch64);
        json_get_string(line, "reqId", reqId, sizeof(reqId));
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "peer", peer, sizeof(peer));
        json_get_string(line, "room", room, sizeof(room));
        json_get_string(line, "token", token, sizeof(token));
        json_get_string(line, "signalUrl", signalUrl, sizeof(signalUrl));
        json_get_string(line, "reason", reason, sizeof(reason));
        json_get_string(line, "mode", sigMode, sizeof(sigMode));
        json_get_string(line, "negId", negId, sizeof(negId));
        json_get_bool(line, "accept", &accept);
        {
            int64_t g64 = 1;
            if (json_get_int64(line, "gen", &g64)) gen = (int)g64;
        }
        uint64_t sch = (uint64_t)sch64;
        int isTs3 = (strcmp(sigMode, "ts3") == 0);
        EnterCriticalSection(&g_lock);
        PendingWatch* pr = find_pending_req_locked(reqId, peer);
        if (!pr || pr->sch != sch) {
            LeaveCriticalSection(&g_lock);
            return;
        }
        char d[800];
        /* 协议版本与模式锁定校验：双方都支持 V2 时才能用 ts3 模式 */
        int viewerProto = pr->proto;
        int hostProto = TS3SS_PROTO_VERSION;
        int useTs3 = isTs3 && viewerProto >= 2 && hostProto >= 2;
        if (accept && isTs3 && !useTs3) {
            /* 旧版观看者：明确要求升级或使用兼容 WS 模式 */
            accept = 0;
            snprintf(reason, sizeof(reason), "%s", "need_upgrade");
        }
        if (accept && useTs3) {
            if (!valid_peer(peer) || gen < 1 || gen > 99999) {
                accept = 0;
                snprintf(reason, sizeof(reason), "%s", "internal_error");
            }
        } else if (accept) {
            if (room[0] == '\0' || token[0] == '\0' || signalUrl[0] == '\0' || strlen(room) > 128 || strlen(token) > 128 ||
                strlen(signalUrl) > 200) {
                accept = 0;
                snprintf(reason, sizeof(reason), "%s", "internal_error");
            }
        }
        if (accept) {
            if (useTs3) {
                /* TS3 模式：批准后保留待响应条目直到收到观看者 READY；携带协商代次与协议版本 */
                pr->approved = 1;
                pr->accepted = 1;
                pr->gen = gen;
                snprintf(pr->mode, sizeof(pr->mode), "%s", "ts3");
                snprintf(pr->negId, sizeof(pr->negId), "%s", negId);
                pr->tick = now_tick_ms();
                SigSession* s = sig_alloc_locked(sch, sid, reqId, peer, gen, 1);
                if (s) {
                    s->viewerId = pr->viewerId;
                    snprintf(s->viewerUid, sizeof(s->viewerUid), "%s", pr->viewerUid);
                    Conn* cc = find_conn(sch);
                    if (cc) {
                        s->hostId = cc->selfId;
                        snprintf(s->hostUid, sizeof(s->hostUid), "%s", cc->selfUid);
                    }
                    s->gen = gen;
                    s->tick = now_tick_ms();
                }
                snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"sid\":\"%s\",\"peer\":\"%s\",\"mode\":\"ts3\",\"gen\":%d,\"proto\":%d}", reqId, sid,
                         peer, gen, TS3SS_PROTO_VERSION);
                ts3_send(sch, "WATCH_ACCEPT", sid, NULL, d, 1, pr->viewerId);
            } else {
                snprintf(d, sizeof(d),
                         "{\"reqId\":\"%s\",\"sid\":\"%s\",\"peer\":\"%s\",\"mode\":\"ws\",\"proto\":%d,\"room\":\"%s\",\"token\":\"%s\",\"signalUrl\":\"%s\"}",
                         reqId, sid, peer, TS3SS_PROTO_VERSION, room, token, signalUrl);
                ts3_send(sch, "WATCH_ACCEPT", sid, NULL, d, 1, pr->viewerId);
                memset(pr, 0, sizeof(PendingWatch));
            }
        } else {
            if (reason[0] == '\0') snprintf(reason, sizeof(reason), "%s", "rejected");
            snprintf(d, sizeof(d), "{\"reqId\":\"%s\",\"sid\":\"%s\",\"reason\":\"%s\",\"rejReason\":\"%s\"}", reqId, sid, reason,
                     useTs3 ? "rejected" : reason);
            ts3_send(sch, "WATCH_REJECT", sid, NULL, d, 1, pr->viewerId);
            memset(pr, 0, sizeof(PendingWatch));
        }
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "sig_send") == 0) {
        /* 辅助程序 → 插件：携带原始分片载荷（base64url），由插件按会话分片并限速发送 */
        int64_t sch64 = 0;
        int     gen = 0;
        char    reqId[80] = "", peer[80] = "", k[16] = "", id[40] = "";
        json_get_int64(line, "sch", &sch64);
        {
            int64_t g64 = 0;
            json_get_int64(line, "gen", &g64);
            gen = (int)g64;
        }
        json_get_string(line, "reqId", reqId, sizeof(reqId));
        json_get_string(line, "peer", peer, sizeof(peer));
        json_get_string(line, "k", k, sizeof(k));
        json_get_string(line, "id", id, sizeof(id));
        uint64_t sch = (uint64_t)sch64;
        const char* pb = strstr(line, "\"p\":\"");
        if (!pb) return;
        pb += 5;
        const char* pend = strchr(pb, '"');
        if (!pend) return;
        size_t blen = (size_t)(pend - pb);
        if (blen == 0 || blen > 32768) return;
        char* pb64 = (char*)malloc(blen + 1);
        if (!pb64) return;
        memcpy(pb64, pb, blen);
        pb64[blen] = '\0';
        unsigned char* rawdata = (unsigned char*)malloc(blen + 4);
        if (!rawdata) {
            free(pb64);
            return;
        }
        int dlen = b64url_decode(pb64, rawdata, blen + 4);
        free(pb64);
        if (dlen <= 0) {
            free(rawdata);
            return;
        }
        EnterCriticalSection(&g_lock);
        SigSession* s = sig_find_locked(sch, NULL, reqId, peer);
        if (!s) {
            LeaveCriticalSection(&g_lock);
            free(rawdata);
            return;
        }
        if (id[0] == '\0') {
            if (random_hex(id, 12) != 0) {
                LeaveCriticalSection(&g_lock);
                free(rawdata);
                return;
            }
        }
        int rc = sig_enqueue_payload_locked(s, k, id, gen > 0 ? gen : s->gen, rawdata, dlen);
        if (rc == 0) s->tick = now_tick_ms();
        LeaveCriticalSection(&g_lock);
        free(rawdata);
        if (rc != 0) {
            char buf[200];
            snprintf(buf, sizeof(buf), "{\"type\":\"sig_failed\",\"reason\":\"queue_failed\",\"k\":\"%s\",\"id\":\"%s\",\"gen\":%d}", k, id, gen);
            pipe_bridge_send(buf);
        }
        return;
    }

    if (strcmp(type, "sig_ctrl") == 0) {
        /* 辅助程序 → 插件：发送控制消息（bye / restart / ready 重发 等） */
        int64_t sch64 = 0;
        char    sid[80] = "", reqId[80] = "", peer[80] = "", ctrl[16] = "";
        int     gen = 1;
        json_get_int64(line, "sch", &sch64);
        json_get_string(line, "sid", sid, sizeof(sid));
        json_get_string(line, "reqId", reqId, sizeof(reqId));
        json_get_string(line, "peer", peer, sizeof(peer));
        json_get_string(line, "ctrl", ctrl, sizeof(ctrl));
        {
            int64_t g64 = 1;
            if (json_get_int64(line, "gen", &g64)) gen = (int)g64;
        }
        uint64_t sch = (uint64_t)sch64;
        if (!ctrl[0]) return;
        if (strcmp(ctrl, "bye") != 0 && strcmp(ctrl, "restart") != 0 && strcmp(ctrl, "keep") != 0) return;
        if (!sid[0] || !reqId[0] || !peer[0]) return;
        EnterCriticalSection(&g_lock);
        SigSession* s = sig_find_locked(sch, sid[0] ? sid : NULL, reqId[0] ? reqId : NULL, peer[0] ? peer : NULL);
        if (s) {
            if (strcmp(ctrl, "keep") == 0) {
                s->tick = now_tick_ms(); /* 本机辅助程序仍在使用，不发送 TS3 消息。 */
            } else if (strcmp(ctrl, "bye") == 0) {
                sig_send_ctrl_locked(s, "bye", "", s->gen, NULL, 0);
                sig_out_clear_session_locked((int)(s - g_sigs));
                sig_session_clear_locked(s);
            } else {
                if (gen > s->gen) {
                    s->gen = gen;
                    if (s->asmp) sig_asm_clear(s->asmp);
                    sig_out_clear_session_locked((int)(s - g_sigs));
                }
                sig_send_ctrl_locked(s, "restart", "", s->gen, NULL, 0);
            }
        }
        LeaveCriticalSection(&g_lock);
        return;
    }

    if (strcmp(type, "sig_start") == 0) {
        /* 辅助程序请求启动/重启某会话的协商代次（TS3 模式） */
        int64_t sch64 = 0;
        int     gen = 0;
        char    reqId[80] = "", peer[80] = "", sid[80] = "";
        json_get_int64(line, "sch", &sch64);
        {
            int64_t g64 = 0;
            json_get_int64(line, "gen", &g64);
            gen = (int)g64;
        }
        json_get_string(line, "reqId", reqId, sizeof(reqId));
        json_get_string(line, "peer", peer, sizeof(peer));
        json_get_string(line, "sid", sid, sizeof(sid));
        uint64_t sch = (uint64_t)sch64;
        EnterCriticalSection(&g_lock);
        SigSession* s = sig_find_locked(sch, sid, reqId, peer);
        if (s) {
            if (gen > s->gen) {
                s->gen = gen;
                if (s->asmp) sig_asm_clear(s->asmp);
                sig_out_clear_session_locked((int)(s - g_sigs));
                sig_send_ctrl_locked(s, "restart", "", s->gen, NULL, 0);
            }
        } else {
            /* 共享者：若存在待响应且已批准请求，则创建会话 */
            for (int i = 0; i < MAX_PENDING_REQS; ++i) {
                PendingWatch* pr = &g_pending_reqs[i];
                if (pr->used && pr->sch == sch && strcmp(pr->reqId, reqId) == 0 && strcmp(pr->peer, peer) == 0 && pr->approved) {
                    s = sig_alloc_locked(sch, sid, reqId, peer, gen > 0 ? gen : pr->gen, 1);
                    if (s) {
                        s->viewerId = pr->viewerId;
                        snprintf(s->viewerUid, sizeof(s->viewerUid), "%s", pr->viewerUid);
                        Conn* cc = find_conn(sch);
                        if (cc) {
                            s->hostId = cc->selfId;
                            snprintf(s->hostUid, sizeof(s->hostUid), "%s", cc->selfUid);
                        }
                    }
                    break;
                }
            }
        }
        LeaveCriticalSection(&g_lock);
        return;
    }
}

/* ---------- 管道回调 ---------- */

static void on_pipe_line(const char* line)
{
    handle_helper_message(line);
}

static void on_pipe_conn(int connected)
{
    if (connected) {
        LOGI("辅助程序已连接本地管道");
        /* 辅助程序重连后清理可能残留的本机共享状态（旧状态已失效） */
        EnterCriticalSection(&g_lock);
        if (g_ownActive) {
            broadcast_own_state_locked(2);
            g_ownActive = 0;
            g_ownPaused = 0;
            g_ownSid[0] = '\0';
            g_ownTitle[0] = '\0';
            g_ownViewers = 0;
        }
        LeaveCriticalSection(&g_lock);
        EnterCriticalSection(&g_lock);
        sb_t sb;
        sb_init(&sb);
        sb_append(&sb, "{\"type\":\"welcome\",\"pipe\":");
        sb_append_json_str(&sb, g_pipe_name_u8);
        sb_appendf(&sb, ",\"ts3Pid\":%lu,\"version\":\"%s\"}", (unsigned long)GetCurrentProcessId(), TS3SS_VERSION);
        if (!sb.oom) pipe_bridge_send(sb_cstr(&sb));
        sb_free(&sb);
        push_state_locked();
        flush_pending_cmds_locked();
        LeaveCriticalSection(&g_lock);
    } else {
        LOGI("辅助程序已断开本地管道");
        EnterCriticalSection(&g_lock);
        for (int i=0; i<MAX_CONNS; ++i) {
            Conn* c=&g_conns[i];
            if (c->casting[0]) {
                c->casting[0]=0;
                ts3_send(c->sch,"CAST_STATUS","",NULL,NULL,0,0);
            }
        }
        if (g_ownActive) {
            /* 辅助程序异常退出/被关闭：立即向频道广播停止共享并清理状态 */
            broadcast_own_state_locked(2);
            g_ownActive = 0;
            g_ownPaused = 0;
            g_ownSid[0] = '\0';
            g_ownTitle[0] = '\0';
            g_ownViewers = 0;
        }
        for (int i = 0; i < MAX_PENDING_REQS; ++i) {
            memset(&g_pending_reqs[i], 0, sizeof(PendingWatch));
            memset(&g_pending_viewers[i], 0, sizeof(PendingViewer));
        }
        /* 辅助程序断开：所有 TS3 信令会话与出站队列全部作废 */
        for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
            sig_out_clear_session_locked(i);
            sig_session_clear_locked(&g_sigs[i]);
        }
        LeaveCriticalSection(&g_lock);
    }
}

/* ---------- 定时器线程：刷新 STATE / 清理过期共享 ---------- */

#ifdef _WIN32
static DWORD WINAPI ticker_thread(LPVOID param)
#else
static void* ticker_thread(void* param)
#endif
{
    (void)param;
    int  ticks = 0;
    DWORD interval = 1000;
    while (InterlockedCompareExchange(&g_running, 1, 1)) {
#ifdef _WIN32
        DWORD w = WaitForSingleObject(g_stop_event, interval);
        if (w != WAIT_TIMEOUT) break;
#else
        int remaining = (int)interval;
        while (remaining > 0 && InterlockedCompareExchange(&g_running, 1, 1)) {
            int step = remaining > 100 ? 100 : remaining;
            usleep((useconds_t)step * 1000);
            remaining -= step;
        }
        if (!InterlockedCompareExchange(&g_running, 1, 1)) break;
#endif
        uint64_t now = now_tick_ms();
        EnterCriticalSection(&g_lock);
        if (!g_inited) {
            LeaveCriticalSection(&g_lock);
            break;
        }
        /* TS3 信令：限速发送一片 */
        sig_pump_one_locked();
        interval = 1000;
        for (int i = 0; i < MAX_SIG_OUT; ++i) {
            if (g_sigout[i].used && g_sigout[i].ppos < g_sigout[i].pcnt) {
                interval = TICK_MS;
                break;
            }
        }
        /* TS3 信令：重组器 tick（NACK / 超时） */
        for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
            SigSession* s = &g_sigs[i];
            if (!s->used || !s->asmp) continue;
            if (interval > 250) interval = 250;
            sig_asm_tick(s->asmp, now, SIG_NACK_AFTER_MS, SIG_EXPIRE_MS, SIG_MAX_NACK, SIG_DONE_KEEP_MS, sig_asm_event_cb, (void*)(intptr_t)i);
        }
        /* 清理过期出站消息（发送超时） */
        sig_out_prune_locked(now);
        /* 清理过期共享（TS3 模式共享每 10 秒 STATE 刷新，因此 35s 过期） */
        if (now - g_sig_log_tick >= 1000) {
            g_sig_log_tick = now;
            ticks++;
            for (int i = 0; i < MAX_SHARES; ++i) {
                if (g_shares[i].used && now - g_shares[i].updatedTick > SHARE_EXPIRE_MS) {
                    LOGI("共享状态过期");
                    share_remove_locked(&g_shares[i]);
                    push_state_locked();
                }
            }
            /* 清理过期待响应请求 / 观看者侧待响应 */
            for (int i = 0; i < MAX_PENDING_REQS; ++i) {
                if (g_pending_reqs[i].used && now - g_pending_reqs[i].tick > 30000) memset(&g_pending_reqs[i], 0, sizeof(PendingWatch));
                if (g_pending_viewers[i].used && now - g_pending_viewers[i].tick > 30000) memset(&g_pending_viewers[i], 0, sizeof(PendingViewer));
            }
            /* 清理超过活动期限的 TS3 信令会话（已无活动） */
            for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
                if (g_sigs[i].used && now - g_sigs[i].tick > SIG_SESSION_IDLE_MS) {
                    /* 但若有出站队列仍在工作则保留 */
                    int busy = 0;
                    for (int j = 0; j < MAX_SIG_OUT; ++j)
                        if (g_sigout[j].used && g_sigout[j].sidx == i) {
                            busy = 1;
                            break;
                        }
                    if (!busy) {
                        sig_out_clear_session_locked(i);
                        sig_session_clear_locked(&g_sigs[i]);
                    }
                }
            }
            /* 每 5 秒刷新成员列表并推送给辅助程序（保证成员进出的界面同步） */
            if (ticks % 5 == 0 && (pipe_bridge_is_connected() || g_ownActive)) {
                for (int i = 0; i < MAX_CONNS; ++i) {
                    if (g_conns[i].sch != 0 && g_conns[i].status == STATUS_CONNECTION_ESTABLISHED) refresh_conn(g_conns[i].sch);
                }
                push_state_locked();
            }
            /* 每 10 秒重播自己的 STATE 以刷新同频道发现 */
            if (ticks % 15 == 0) for (int i=0; i<MAX_CONNS; ++i) {
                Conn* c = &g_conns[i];
                if (c->sch && c->status==STATUS_CONNECTION_ESTABLISHED && c->channelId)
                    ts3_send(c->sch,"CAST_STATUS",c->casting,NULL,NULL,0,0);
            }
            if (ticks % 10 == 0 && g_ownActive) broadcast_own_state_locked(0);
            /* 每 5 秒清理旧消息 ID 记录（避免长会话累积；保留最近 128 条用于去重） */
        }
        LeaveCriticalSection(&g_lock);
    }
    return 0;
}

/* ---------- 客户端移动 / 连接事件处理 ---------- */

static void handle_client_moved(uint64_t sch, anyID clientId, uint64_t oldChannel, uint64_t newChannel)
{
    EnterCriticalSection(&g_lock);
    Conn* c = find_conn(sch);
    if (!c || c->status != STATUS_CONNECTION_ESTABLISHED) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    uint64_t myCh = c->channelId;
    anyID    myId = c->selfId;

    if (clientId == myId && newChannel != oldChannel) {
        /* 自己切换频道：立即停止共享/观看并清理，含 TS3 信令会话与出站队列 */
        sig_sessions_clear_sch_locked(sch);
        if (g_ownActive && g_ownSch == sch) {
            g_ownActive = 0;
            g_ownPaused = 0;
            g_ownSid[0] = '\0';
            g_ownTitle[0] = '\0';
            g_ownViewers = 0;
            helper_action("stop_share", sch, newChannel, myId, c->selfUid, c->selfName, "\"reason\":\"channel_changed\"");
        }
        shares_clear_sch_locked(sch);
        memset(c->relay,0,sizeof(c->relay));
        c->casting[0]=0;
        c->channelId = newChannel;
        refresh_conn(sch);
        helper_simple("{\"type\":\"channel_changed\"}");
        push_state_locked();
        if (c->channelId != 0) {
            ts3_send(sch, "DISCOVER", "", NULL, NULL, 0, 0);
        }
        LeaveCriticalSection(&g_lock);
        return;
    }

    LOGI("客户端移动 sch=%llu client=%u old=%llu new=%llu myCh=%llu self=%u", (unsigned long long)sch, (unsigned)clientId,
         (unsigned long long)oldChannel, (unsigned long long)newChannel, (unsigned long long)myCh, (unsigned)myId);

    if (newChannel == myCh && oldChannel != myCh) {
        /* 有成员加入我的频道 */
        ts3_send(sch,"CAST_STATUS",c->casting,NULL,NULL,1,clientId);
        if (g_ownActive && g_ownSch == sch) broadcast_own_state_locked(0);
        ts3_send(sch, "DISCOVER", "", NULL, NULL, 0, 0);
        refresh_conn(sch);
        push_state_locked();
    } else if (oldChannel == myCh && newChannel != myCh) {
        /* 有成员离开我的频道：移除其共享并通知辅助程序停止观看/停止信令会话 */
        for (int i=0; i<MAX_MEMBERS; ++i)
            if (c->relay[i].id==clientId) memset(&c->relay[i],0,sizeof(c->relay[i]));
        sig_sessions_clear_client_locked(sch, clientId, NULL);
        shares_remove_client_locked(sch, clientId);
        if (g_ownActive && g_ownSch == sch) broadcast_own_state_locked(0);
        refresh_conn(sch);
        push_state_locked();
        {
            char buf[128];
            snprintf(buf, sizeof(buf), "{\"type\":\"sig_cancel\",\"sch\":%llu,\"clientId\":%u}", (unsigned long long)sch, (unsigned)clientId);
            if (pipe_bridge_is_connected()) helper_simple(buf);
        }
    } else if (newChannel == myCh && oldChannel == myCh) {
        refresh_conn(sch);
        push_state_locked();
    }
    LeaveCriticalSection(&g_lock);
}

/* =====================================================================
 * TeamSpeak 3 插件导出函数
 * ===================================================================== */

TS3SS_EXPORT const char* ts3plugin_name(void)
{
    return TS3SS_NAME;
}
TS3SS_EXPORT const char* ts3plugin_version(void)
{
    return TS3SS_VERSION;
}
TS3SS_EXPORT int ts3plugin_apiVersion(void)
{
    return TS3SS_API_VERSION;
}
TS3SS_EXPORT const char* ts3plugin_author(void)
{
    return TS3SS_AUTHOR;
}
TS3SS_EXPORT const char* ts3plugin_description(void)
{
    return TS3SS_DESCRIPTION;
}

TS3SS_EXPORT void ts3plugin_setFunctionPointers(const struct TS3Functions funcs)
{
    ts3Functions = funcs;
    trace_dbg("setFunctionPointers");
}

TS3SS_EXPORT void ts3plugin_registerPluginID(const char* id)
{
    if (!id) return;
    free(pluginID);
    pluginID = strdup(id);
    LOGI("注册插件 ID：%s", pluginID ? pluginID : "(失败)");
}

TS3SS_EXPORT int ts3plugin_init(void)
{
    trace_dbg("init:start");
    if (g_inited) return 0;
    InitializeCriticalSection(&g_lock);
    InitializeCriticalSection(&g_helper_lock);
    memset(g_conns, 0, sizeof(g_conns));
    memset(g_shares, 0, sizeof(g_shares));
    memset(g_pending_reqs, 0, sizeof(g_pending_reqs));
    memset(g_pending_viewers, 0, sizeof(g_pending_viewers));
    memset(g_sigs, 0, sizeof(g_sigs));
    memset(g_sigout, 0, sizeof(g_sigout));
    memset(g_seen_mid, 0, sizeof(g_seen_mid));
    sig_crc_init();
    g_ownActive = g_ownPaused = 0;
    g_ownSid[0] = g_ownTitle[0] = '\0';
    g_ownSch = 0;
    g_ownViewers = 0;
    snprintf(g_ownSigMode, sizeof(g_ownSigMode), "%s", "ts3");
    g_sig_log_tick = 0;
    g_pending_count = 0;
#ifdef _WIN32
    g_helper_exe_w[0] = L'\0';
    g_helper_proc = NULL;
    g_helper_pid = 0;

    /* 管道名按 TS3 进程 PID 区分，支持多开 */
    DWORD pid = GetCurrentProcessId();
    _snwprintf(g_pipe_name_w, 290, L"\\\\.\\pipe\\TS3ScreenShare-%lu", (unsigned long)pid);
    g_pipe_name_w[290] = L'\0';
    char pidStr[16];
    snprintf(pidStr, sizeof(pidStr), "%lu", (unsigned long)pid);
    snprintf(g_pipe_name_u8, sizeof(g_pipe_name_u8), "\\\\.\\pipe\\TS3ScreenShare-%s", pidStr);
    find_helper_exe();
    trace_dbg("init:helper_resolved");

    g_stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    g_inited = 1;
    InterlockedExchange(&g_running, 1);
    trace_dbg("init:pipe_starting");
    if (pipe_bridge_start(g_pipe_name_w, on_pipe_line, on_pipe_conn) != 0) {
        LOGE("初始化本地管道失败 error=%lu", (unsigned long)GetLastError());
        g_inited = 0;
        InterlockedExchange(&g_running, 0);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    g_ticker_thread = CreateThread(NULL, 0, ticker_thread, NULL, 0, NULL);
    trace_dbg("init:ticker_started");
    LOGI("插件已加载 version=%s pid=%lu pipe=%s helper=%ls", TS3SS_VERSION, (unsigned long)pid, g_pipe_name_u8,
         g_helper_exe_w[0] ? g_helper_exe_w : L"(未找到)");
#else
    g_helper_exe[0] = '\0';
    g_helper_pid = 0;
    g_ticker_started = 0;
    unsigned long pid = GetCurrentProcessId();
    /* 每个用户的私有目录 + 按 TS3 进程 PID 区分的 Unix Socket，支持多开 */
    char dir[128];
    int dn = snprintf(dir, sizeof(dir), "/tmp/ts3ss-%lu", (unsigned long)getuid());
    if (dn <= 0 || (size_t)dn >= sizeof(dir)) {
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    if (mkdir(dir, 0700) != 0 && errno != EEXIST) {
        LOGE("创建 Socket 目录失败 path=%s errno=%d", dir, errno);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    struct stat dst;
    if (lstat(dir, &dst) != 0 || !S_ISDIR(dst.st_mode) || S_ISLNK(dst.st_mode) || dst.st_uid != geteuid()) {
        LOGE("Socket 目录不安全或属主不匹配 path=%s", dir);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    if ((dst.st_mode & 0077) != 0 && chmod(dir, 0700) != 0) {
        LOGE("Socket 目录权限修复失败 path=%s errno=%d", dir, errno);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    int sn = snprintf(g_pipe_name_u8, sizeof(g_pipe_name_u8), "%s/s-%lu.sock", dir, pid);
    if (sn <= 0 || (size_t)sn >= sizeof(g_pipe_name_u8)) {
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    find_helper_exe();
    trace_dbg("init:helper_resolved");

    g_inited = 1;
    InterlockedExchange(&g_running, 1);
    trace_dbg("init:pipe_starting");
    if (pipe_bridge_start(g_pipe_name_u8, on_pipe_line, on_pipe_conn) != 0) {
        LOGE("初始化本地 Socket 失败 path=%s", g_pipe_name_u8);
        g_inited = 0;
        InterlockedExchange(&g_running, 0);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    if (pthread_create(&g_ticker_thread, NULL, ticker_thread, NULL) != 0) {
        LOGE("创建定时器线程失败");
        pipe_bridge_stop();
        g_inited = 0;
        InterlockedExchange(&g_running, 0);
        DeleteCriticalSection(&g_helper_lock);
        DeleteCriticalSection(&g_lock);
        return 1;
    }
    g_ticker_started = 1;
    trace_dbg("init:ticker_started");
    LOGI("插件已加载 version=%s pid=%lu socket=%s helper=%s", TS3SS_VERSION, pid, g_pipe_name_u8,
         g_helper_exe[0] ? g_helper_exe : "(未找到)");
#endif
    trace_dbg("init:done");
    return 0;
}

TS3SS_EXPORT void ts3plugin_shutdown(void)
{
    if (!g_inited) return;
    LOGI("插件即将卸载，正在清理");
    EnterCriticalSection(&g_lock);
    g_inited = 0;
    LeaveCriticalSection(&g_lock);
    InterlockedExchange(&g_running, 0);
#ifdef _WIN32
    if (g_stop_event) SetEvent(g_stop_event);
    if (g_ticker_thread) {
        WaitForSingleObject(g_ticker_thread, 2000);
        CloseHandle(g_ticker_thread);
        g_ticker_thread = NULL;
    }
    /* 通知辅助程序立即停止采集/连接并退出 */
    pipe_bridge_send("{\"type\":\"shutdown\"}");
    EnterCriticalSection(&g_helper_lock);
    if (g_helper_proc) {
        if (WaitForSingleObject(g_helper_proc, 2500) == WAIT_TIMEOUT) {
            TerminateProcess(g_helper_proc, 0);
            WaitForSingleObject(g_helper_proc, 1000);
        }
        CloseHandle(g_helper_proc);
        g_helper_proc = NULL;
        g_helper_pid = 0;
    }
    LeaveCriticalSection(&g_helper_lock);
    pipe_bridge_stop();
    if (g_stop_event) {
        CloseHandle(g_stop_event);
        g_stop_event = NULL;
    }
#else
    if (g_ticker_started) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_sec += 2;
        pthread_timedjoin_np(g_ticker_thread, NULL, &ts);
        g_ticker_started = 0;
    }
    /* 通知辅助程序立即停止采集/连接并退出 */
    pipe_bridge_send("{\"type\":\"shutdown\"}");
    EnterCriticalSection(&g_helper_lock);
    if (g_helper_pid > 0) {
        int exited = 0, st = 0;
        for (int i = 0; i < 50; ++i) {
            pid_t r = waitpid(g_helper_pid, &st, WNOHANG);
            if (r == g_helper_pid || r < 0) { exited = 1; break; }
            usleep(50000);
        }
        if (!exited) {
            kill(g_helper_pid, SIGTERM);
            for (int i = 0; i < 20; ++i) {
                pid_t r = waitpid(g_helper_pid, &st, WNOHANG);
                if (r == g_helper_pid || r < 0) { exited = 1; break; }
                usleep(50000);
            }
        }
        if (!exited) {
            kill(g_helper_pid, SIGKILL);
            waitpid(g_helper_pid, &st, 0);
        }
        g_helper_pid = 0;
    }
    LeaveCriticalSection(&g_helper_lock);
    pipe_bridge_stop();
#endif
    for (int i = 0; i < MAX_PENDING_CMDS; ++i) {
        free(g_pending_cmds[i]);
        g_pending_cmds[i] = NULL;
    }
    g_pending_count = 0;
    memset(g_conns, 0, sizeof(g_conns));
    memset(g_shares, 0, sizeof(g_shares));
    memset(g_pending_reqs, 0, sizeof(g_pending_reqs));
    memset(g_pending_viewers, 0, sizeof(g_pending_viewers));
    for (int i = 0; i < MAX_SIG_SESSIONS; ++i) {
        sig_out_clear_session_locked(i);
        sig_session_clear_locked(&g_sigs[i]);
    }
    for (int i = 0; i < MAX_SIG_OUT; ++i) sig_out_clear_slot_locked(&g_sigout[i]);
    g_ownActive = 0;
    free(pluginID);
    pluginID = NULL;
    DeleteCriticalSection(&g_helper_lock);
    DeleteCriticalSection(&g_lock);
    LOGI("插件已卸载");
}

TS3SS_EXPORT void ts3plugin_initMenus(struct PluginMenuItem*** menuItems, char** menuIcon)
{
    const int total = 15;
    struct PluginMenuItem** items = (struct PluginMenuItem**)calloc((size_t)total + 1, sizeof(struct PluginMenuItem*));
    if (!items) return;
    struct {
        enum PluginMenuType type;
        int                 id;
        const char*         text;
    } defs[15] = {
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_OPEN, "打开屏幕共享"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_START, "开始共享"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_SHARES, "查看频道共享"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_DIAG, "网络诊断"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_SETTINGS, "插件设置"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_MANAGE_VERSION, "插件管理 · 查看版本"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_REPAIR, "插件管理 · 修复安装"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_UNINSTALL, "插件管理 · 卸载插件"},
        {PLUGIN_MENU_TYPE_GLOBAL, MENU_G_ABOUT, "关于插件"},
        {PLUGIN_MENU_TYPE_CHANNEL, MENU_C_START, "在当前频道共享屏幕"},
        {PLUGIN_MENU_TYPE_CHANNEL, MENU_C_MEMBERS, "查看正在共享的成员"},
        {PLUGIN_MENU_TYPE_CHANNEL, MENU_C_STOP, "停止我的屏幕共享"},
        {PLUGIN_MENU_TYPE_CLIENT, MENU_U_WATCH, "观看屏幕共享"},
        {PLUGIN_MENU_TYPE_CLIENT, MENU_U_STOPWATCH, "停止观看"},
        {PLUGIN_MENU_TYPE_CLIENT, MENU_U_STATUS, "查看共享状态"},
    };
    for (int i = 0; i < total; ++i) {
        struct PluginMenuItem* it = (struct PluginMenuItem*)calloc(1, sizeof(struct PluginMenuItem));
        if (!it) break;
        it->type = defs[i].type;
        it->id = defs[i].id;
        snprintf(it->text, sizeof(it->text), "%s", defs[i].text);
        if (i < 3) snprintf(it->icon,sizeof(it->icon),"%s",i==1 ? "live.png":"cast.png");
        items[i] = it;
    }
    items[total] = NULL;
    *menuItems = items;
    *menuIcon = strdup("cast.png");
}

TS3SS_EXPORT const char* ts3plugin_infoTitle(void) { return "TS3 ScreenShare"; }

TS3SS_EXPORT void ts3plugin_infoData(uint64_t sch, uint64_t id, enum PluginItemType type, char** data)
{
    *data = NULL;
    if (!g_inited || type != PLUGIN_CLIENT) return;
    EnterCriticalSection(&g_lock);
    Conn* c = find_conn(sch);
    if (c) for (int i=0; i<c->memberCount; ++i) {
        Member* m=&c->members[i];
        if (m->id != id) continue;
        RelayPeer* p=relay_peer(c,m->id,m->uid,0);
        if (m->id==c->selfId || p) {
            int live = m->id==c->selfId ? c->casting[0] : p->sid[0];
            *data=strdup(live ? "🖥 正在投屏 · 服务器转发" : "🔵 投屏插件已启用");
        }
        break;
    }
    LeaveCriticalSection(&g_lock);
}

TS3SS_EXPORT void ts3plugin_freeMemory(void* data)
{
    free(data);
}

TS3SS_EXPORT void ts3plugin_initHotkeys(struct PluginHotkey*** hotkeys)
{
    const int total = 5;
    struct PluginHotkey** hk = (struct PluginHotkey**)calloc((size_t)total + 1, sizeof(struct PluginHotkey*));
    if (!hk) return;
    struct {
        const char* kw;
        const char* desc;
    } defs[5] = {
        {"ts3ss_start", "TS3 ScreenShare: 开始共享"},
        {"ts3ss_stop", "TS3 ScreenShare: 停止共享"},
        {"ts3ss_pause", "TS3 ScreenShare: 暂停或恢复共享"},
        {"ts3ss_open", "TS3 ScreenShare: 打开观看窗口"},
        {"ts3ss_fullscreen", "TS3 ScreenShare: 切换窗口最大化"},
    };
    for (int i = 0; i < total; ++i) {
        struct PluginHotkey* it = (struct PluginHotkey*)calloc(1, sizeof(struct PluginHotkey));
        if (!it) break;
        snprintf(it->keyword, sizeof(it->keyword), "%s", defs[i].kw);
        snprintf(it->description, sizeof(it->description), "%s", defs[i].desc);
        hk[i] = it;
    }
    hk[total] = NULL;
    *hotkeys = hk;
}

TS3SS_EXPORT void ts3plugin_onMenuItemEvent(uint64_t serverConnectionHandlerID, enum PluginMenuType type, int menuItemID, uint64_t selectedItemID)
{
    if (!g_inited) return;
    on_menu_action(serverConnectionHandlerID, type, menuItemID, selectedItemID);
}

TS3SS_EXPORT void ts3plugin_onHotkeyEvent(const char* keyword)
{
    if (!g_inited) return;
    on_hotkey(keyword);
}

TS3SS_EXPORT void ts3plugin_onConnectStatusChangeEvent(uint64_t sch, int newStatus, unsigned int errorNumber)
{
    (void)errorNumber;
    if (!g_inited) return;
    EnterCriticalSection(&g_lock);
    int idx = alloc_conn_slot(sch);
    if (idx < 0) {
        LeaveCriticalSection(&g_lock);
        return;
    }
    g_conns[idx].status = newStatus;
    g_conns[idx].updatedTick = now_tick_ms();
    if (newStatus == STATUS_CONNECTION_ESTABLISHED) {
        refresh_conn(sch);
        /* 查询当前频道共享列表，并广播自己的状态 */
        ts3_send(sch, "DISCOVER", "", NULL, NULL, 0, 0);
        if (g_ownActive && g_ownSch == sch) broadcast_own_state_locked(0);
        LOGI("连接已建立 sch=%llu channel=%llu", (unsigned long long)sch, (unsigned long long)g_conns[idx].channelId);
        if (pipe_bridge_is_connected()) push_state_locked();
        LeaveCriticalSection(&g_lock);
    } else if (newStatus == STATUS_DISCONNECTED) {
        if (g_ownActive && g_ownSch == sch) {
            g_ownActive = 0;
            g_ownPaused = 0;
            g_ownSid[0] = '\0';
            g_ownTitle[0] = '\0';
            g_ownViewers = 0;
            helper_action("stop_share", sch, 0, 0, NULL, NULL, "\"reason\":\"disconnected\"");
        }
        shares_clear_sch_locked(sch);
        /* 清理全部 TS3 信令会话与出站队列 */
        sig_sessions_clear_sch_locked(sch);
        clear_conn_slot(sch);
        char buf[160];
        snprintf(buf, sizeof(buf), "{\"type\":\"connection_lost\",\"sch\":%llu}", (unsigned long long)sch);
        if (pipe_bridge_is_connected()) helper_simple(buf);
        if (pipe_bridge_is_connected()) push_state_locked();
        LeaveCriticalSection(&g_lock);
    } else {
        if (pipe_bridge_is_connected()) push_state_locked();
        LeaveCriticalSection(&g_lock);
    }
}

TS3SS_EXPORT void ts3plugin_onClientMoveEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility,
                                              const char* moveMessage)
{
    (void)visibility;
    (void)moveMessage;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onClientMoveSubscriptionEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility)
{
    (void)visibility;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onClientMoveTimeoutEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility,
                                                     const char* timeoutMessage)
{
    (void)visibility;
    (void)timeoutMessage;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onClientMoveMovedEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility,
                                                   anyID moverID, const char* moverName, const char* moverUniqueIdentifier, const char* moveMessage)
{
    (void)visibility;
    (void)moverID;
    (void)moverName;
    (void)moverUniqueIdentifier;
    (void)moveMessage;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onClientKickFromChannelEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility,
                                                         anyID kickerID, const char* kickerName, const char* kickerUniqueIdentifier,
                                                         const char* kickMessage)
{
    (void)visibility;
    (void)kickerID;
    (void)kickerName;
    (void)kickerUniqueIdentifier;
    (void)kickMessage;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onClientKickFromServerEvent(uint64_t sch, anyID clientID, uint64_t oldChannelID, uint64_t newChannelID, int visibility,
                                                        anyID kickerID, const char* kickerName, const char* kickerUniqueIdentifier,
                                                        const char* kickMessage)
{
    (void)visibility;
    (void)kickerID;
    (void)kickerName;
    (void)kickerUniqueIdentifier;
    (void)kickMessage;
    if (!g_inited) return;
    handle_client_moved(sch, clientID, oldChannelID, newChannelID);
}

TS3SS_EXPORT void ts3plugin_onPluginCommandEvent(uint64_t sch, const char* pluginName, const char* pluginCommand, anyID invokerClientID,
                                                 const char* invokerName, const char* invokerUniqueIdentity)
{
    if (!g_inited) return;
    handle_plugin_command(sch, pluginName, pluginCommand, invokerClientID, invokerName, invokerUniqueIdentity);
}

TS3SS_EXPORT int ts3plugin_requestAutoload(void)
{
    return 1;
}

TS3SS_EXPORT int ts3plugin_offersConfigure(void)
{
    /* 已实现 ts3plugin_configure：请求 TS3 在独立线程中调用（打开辅助程序设置页） */
    return PLUGIN_OFFERS_CONFIGURE_NEW_THREAD;
}

TS3SS_EXPORT void ts3plugin_configure(void* handle, void* qParentWidget)
{
    (void)handle;
    (void)qParentWidget;
    /* 在插件管理界面点击“设置”时打开辅助程序设置页 */
    helper_action("open_settings", 0, 0, 0, NULL, NULL, NULL);
}

#ifdef _WIN32
BOOL WINAPI DllMain(HINSTANCE hinst, DWORD reason, LPVOID reserved)
{
    (void)reserved;
    if (reason == DLL_PROCESS_ATTACH) {
        g_hmodule = hinst;
        DisableThreadLibraryCalls(hinst);
        trace_dbg("dll_attach");
    }
    return TRUE;
}
#endif
