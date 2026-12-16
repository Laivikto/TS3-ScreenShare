/*
 * 本地 Named Pipe 桥实现（插件侧为服务器，全双工，Overlapped I/O）：
 *   - 管道仅允许当前用户与 SYSTEM 访问（SDDL 显式 ACL）
 *   - 同步打开的全双工命名管道在同一句柄上并发 ReadFile/WriteFile 会互相串行化，
 *     因此这里使用 FILE_FLAG_OVERLAPPED + 各自事件，保证读线程阻塞等待数据时写线程仍可立即发送
 *   - 读线程：创建管道实例 -> 等待连接 -> 读取并按行分发 -> 断线后重新等待
 *   - 写线程：从有界发送队列写回辅助程序，避免阻塞 TS3 回调线程
 */
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <sddl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "pipe_bridge.h"
#include "util.h"

#define PIPE_BUF_SIZE 65536
#define MAX_LINE_LEN  60000
#define MAX_QUEUE     256

typedef struct qnode {
    char*         line;
    size_t        len;
    struct qnode* next;
} qnode;

static CRITICAL_SECTION g_lock;
static int              g_inited = 0;
static wchar_t          g_pipe_name[300];
static HANDLE           g_pipe         = INVALID_HANDLE_VALUE;
static volatile LONG    g_running      = 0;
static volatile LONG    g_connected    = 0;
static HANDLE           g_event        = NULL;
static HANDLE           g_revent       = NULL;
static HANDLE           g_wevent       = NULL;
static HANDLE           g_reader       = NULL;
static HANDLE           g_writer       = NULL;
static PSECURITY_DESCRIPTOR g_sd      = NULL;
static SECURITY_ATTRIBUTES  g_sa;
static pipe_line_cb     g_on_line      = NULL;
static pipe_conn_cb     g_on_conn      = NULL;
static qnode*           g_qhead        = NULL;
static qnode*           g_qtail        = NULL;
static int              g_qcount       = 0;

static void build_security(void)
{
    HANDLE tok = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &tok)) return;
    DWORD len = 0;
    GetTokenInformation(tok, TokenUser, NULL, 0, &len);
    TOKEN_USER* tu = NULL;
    if (len > 0) {
        tu = (TOKEN_USER*)malloc(len);
        if (tu && !GetTokenInformation(tok, TokenUser, tu, len, &len)) {
            free(tu);
            tu = NULL;
        }
    }
    CloseHandle(tok);
    if (!tu) return;

    LPWSTR sidStr = NULL;
    if (ConvertSidToStringSidW(tu->User.Sid, &sidStr)) {
        wchar_t sddl[512];
        _snwprintf(sddl, 512, L"D:P(A;;GA;;;%s)(A;;GA;;;SY)", sidStr);
        sddl[511] = L'\0';
        LocalFree(sidStr);
        if (ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &g_sd, NULL)) {
            g_sa.nLength = sizeof(g_sa);
            g_sa.lpSecurityDescriptor = g_sd;
            g_sa.bInheritHandle = FALSE;
        }
    }
    free(tu);
}

static void queue_clear(void)
{
    EnterCriticalSection(&g_lock);
    qnode* n = g_qhead;
    g_qhead = g_qtail = NULL;
    g_qcount = 0;
    LeaveCriticalSection(&g_lock);
    while (n) {
        qnode* next = n->next;
        free(n->line);
        free(n);
        n = next;
    }
}

static DWORD WINAPI reader_thread(LPVOID param)
{
    (void)param;
    char linebuf[MAX_LINE_LEN + 2];
    char buf[8192];
    int  overflow = 0;

    while (InterlockedCompareExchange(&g_running, 1, 1)) {
        HANDLE h = CreateNamedPipeW(g_pipe_name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
                                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES, PIPE_BUF_SIZE,
                                    PIPE_BUF_SIZE, 0, g_sd ? &g_sa : NULL);
        if (h == INVALID_HANDLE_VALUE) {
            Sleep(300);
            continue;
        }
        EnterCriticalSection(&g_lock);
        g_pipe = h;
        LeaveCriticalSection(&g_lock);

        OVERLAPPED ov;
        memset(&ov, 0, sizeof(ov));
        ov.hEvent = g_revent;
        ResetEvent(g_revent);
        BOOL ok = ConnectNamedPipe(h, &ov);
        if (!ok) {
            DWORD err = GetLastError();
            if (err == ERROR_PIPE_CONNECTED) {
                ok = TRUE;
            } else if (err == ERROR_IO_PENDING) {
                for (;;) {
                    DWORD w = WaitForSingleObject(g_revent, 250);
                    if (w == WAIT_OBJECT_0) {
                        DWORD cb = 0;
                        ok = GetOverlappedResult(h, &ov, &cb, FALSE);
                        break;
                    }
                    if (!InterlockedCompareExchange(&g_running, 1, 1)) {
                        CancelIoEx(h, &ov);
                        WaitForSingleObject(g_revent, 500);
                        ok = FALSE;
                        break;
                    }
                }
            }
        }
        if (!InterlockedCompareExchange(&g_running, 1, 1)) {
            EnterCriticalSection(&g_lock);
            if (g_pipe == h) g_pipe = INVALID_HANDLE_VALUE;
            LeaveCriticalSection(&g_lock);
            CloseHandle(h);
            break;
        }
        if (!ok) {
            EnterCriticalSection(&g_lock);
            if (g_pipe == h) g_pipe = INVALID_HANDLE_VALUE;
            LeaveCriticalSection(&g_lock);
            CloseHandle(h);
            continue;
        }

        InterlockedExchange(&g_connected, 1);
        plugin_log("INFO", "pipe accepted client h=%p", (void*)h);
        if (g_on_conn) g_on_conn(1);

        size_t linelen = 0;
        overflow = 0;
        for (;;) {
            OVERLAPPED rov;
            memset(&rov, 0, sizeof(rov));
            rov.hEvent = g_revent;
            ResetEvent(g_revent);
            DWORD rd = 0;
            BOOL  r  = ReadFile(h, buf, sizeof(buf), &rd, &rov);
            if (!r) {
                DWORD err = GetLastError();
                if (err != ERROR_IO_PENDING) break;
                BOOL finished = FALSE;
                for (;;) {
                    DWORD w = WaitForSingleObject(g_revent, 300);
                    if (w == WAIT_OBJECT_0) {
                        if (!GetOverlappedResult(h, &rov, &rd, FALSE)) finished = TRUE;
                        break;
                    }
                    if (!InterlockedCompareExchange(&g_running, 1, 1)) {
                        CancelIoEx(h, &rov);
                        WaitForSingleObject(g_revent, 500);
                        finished = TRUE;
                        break;
                    }
                }
                if (finished) break;
            }
            if (rd == 0) break;
            for (DWORD i = 0; i < rd; ++i) {
                char c = buf[i];
                if (c == '\n') {
                    if (!overflow && linelen > 0) {
                        if (linelen > 0 && linebuf[linelen - 1] == '\r') linelen--;
                        linebuf[linelen] = '\0';
                        EnterCriticalSection(&g_lock);
                        pipe_line_cb cb = g_on_line;
                        LeaveCriticalSection(&g_lock);
                        if (cb) cb(linebuf);
                    }
                    linelen  = 0;
                    overflow = 0;
                } else if (!overflow) {
                    if (linelen < MAX_LINE_LEN) linebuf[linelen++] = c;
                    else {
                        overflow = 1;
                        linelen  = 0;
                    }
                }
            }
        }

        InterlockedExchange(&g_connected, 0);
        plugin_log("INFO", "pipe read loop ended h=%p err=%lu", (void*)h, (unsigned long)GetLastError());
        EnterCriticalSection(&g_lock);
        if (g_pipe == h) g_pipe = INVALID_HANDLE_VALUE;
        LeaveCriticalSection(&g_lock);
        CloseHandle(h);
        if (g_on_conn) g_on_conn(0);
    }
    return 0;
}

static DWORD WINAPI writer_thread(LPVOID param)
{
    (void)param;
    while (InterlockedCompareExchange(&g_running, 1, 1)) {
        WaitForSingleObject(g_event, 200);
        for (;;) {
            qnode* n    = NULL;
            HANDLE h    = INVALID_HANDLE_VALUE;
            EnterCriticalSection(&g_lock);
            if (g_connected && g_pipe != INVALID_HANDLE_VALUE && g_qhead) {
                n       = g_qhead;
                g_qhead = n->next;
                if (!g_qhead) g_qtail = NULL;
                g_qcount--;
                h = g_pipe;
            }
            LeaveCriticalSection(&g_lock);
            if (!n) break;

            OVERLAPPED wov;
            memset(&wov, 0, sizeof(wov));
            wov.hEvent = g_wevent;
            ResetEvent(g_wevent);
            DWORD wr = 0;
            BOOL  ok = (h != INVALID_HANDLE_VALUE) ? WriteFile(h, n->line, (DWORD)n->len, &wr, &wov) : FALSE;
            if (!ok && h != INVALID_HANDLE_VALUE && GetLastError() == ERROR_IO_PENDING) {
                ok = GetOverlappedResult(h, &wov, &wr, TRUE);
            }
            size_t nlen = n->len;
            free(n->line);
            free(n);
            if (!ok) {
                /* 写失败：让读线程感知断线并重连；消息丢弃避免无限堆积 */
                plugin_log("ERROR", "pipe write failed err=%lu len=%lu", (unsigned long)GetLastError(), (unsigned long)nlen);
                if (h != INVALID_HANDLE_VALUE) DisconnectNamedPipe(h);
                break;
            }
        }
    }
    return 0;
}

int pipe_bridge_start(const wchar_t* pipeName, pipe_line_cb on_line, pipe_conn_cb on_conn)
{
    if (!pipeName) return -1;
    if (g_inited) return 0;
    InitializeCriticalSection(&g_lock);
    build_security();
    wcsncpy(g_pipe_name, pipeName, 290);
    g_pipe_name[290] = L'\0';
    g_on_line = on_line;
    g_on_conn = on_conn;
    g_event   = CreateEventW(NULL, FALSE, FALSE, NULL);
    g_revent  = CreateEventW(NULL, FALSE, FALSE, NULL);
    g_wevent  = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!g_event || !g_revent || !g_wevent) return -1;
    g_inited = 1;
    InterlockedExchange(&g_running, 1);
    g_reader = CreateThread(NULL, 0, reader_thread, NULL, 0, NULL);
    g_writer = CreateThread(NULL, 0, writer_thread, NULL, 0, NULL);
    if (!g_reader || !g_writer) {
        pipe_bridge_stop();
        return -1;
    }
    return 0;
}

void pipe_bridge_stop(void)
{
    if (!g_inited) return;
    InterlockedExchange(&g_running, 0);
    if (g_event) SetEvent(g_event);
    EnterCriticalSection(&g_lock);
    HANDLE h = g_pipe;
    g_pipe   = INVALID_HANDLE_VALUE;
    LeaveCriticalSection(&g_lock);
    if (h != INVALID_HANDLE_VALUE) {
        CancelIoEx(h, NULL);
        DisconnectNamedPipe(h);
        CloseHandle(h);
    }
    if (g_reader) {
        WaitForSingleObject(g_reader, 2000);
        CloseHandle(g_reader);
        g_reader = NULL;
    }
    if (g_writer) {
        WaitForSingleObject(g_writer, 2000);
        CloseHandle(g_writer);
        g_writer = NULL;
    }
    queue_clear();
    if (g_event) {
        CloseHandle(g_event);
        g_event = NULL;
    }
    if (g_revent) {
        CloseHandle(g_revent);
        g_revent = NULL;
    }
    if (g_wevent) {
        CloseHandle(g_wevent);
        g_wevent = NULL;
    }
    if (g_sd) {
        LocalFree(g_sd);
        g_sd = NULL;
    }
    DeleteCriticalSection(&g_lock);
    g_inited = 0;
    InterlockedExchange(&g_connected, 0);
}

int pipe_bridge_is_connected(void)
{
    return InterlockedCompareExchange(&g_connected, 1, 1) ? 1 : 0;
}

void pipe_bridge_send(const char* line)
{
    if (!line || !g_inited) return;
    size_t len = strlen(line);
    if (len > MAX_LINE_LEN - 2) len = MAX_LINE_LEN - 2;
    qnode* n = (qnode*)calloc(1, sizeof(qnode));
    if (!n) return;
    n->line = (char*)malloc(len + 2);
    if (!n->line) {
        free(n);
        return;
    }
    memcpy(n->line, line, len);
    n->line[len]     = '\n';
    n->line[len + 1] = '\0';
    n->len           = len + 1;

    EnterCriticalSection(&g_lock);
    if (g_qcount >= MAX_QUEUE && g_qhead) {
        qnode* old = g_qhead;
        g_qhead    = old->next;
        if (!g_qhead) g_qtail = NULL;
        g_qcount--;
        free(old->line);
        free(old);
    }
    if (g_qtail) g_qtail->next = n;
    else g_qhead = n;
    g_qtail = n;
    g_qcount++;
    LeaveCriticalSection(&g_lock);
    if (g_event) SetEvent(g_event);
}
