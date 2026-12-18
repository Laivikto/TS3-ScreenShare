/*
 * 本地 Named Pipe 桥实现（插件侧为服务器，全双工，Overlapped I/O）：
 *   - 管道仅允许当前用户与 SYSTEM 访问（SDDL 显式 ACL）
 *   - 同步打开的全双工命名管道在同一句柄上并发 ReadFile/WriteFile 会互相串行化，
 *     因此这里使用 FILE_FLAG_OVERLAPPED + 各自事件，保证读线程阻塞等待数据时写线程仍可立即发送
 *   - 读线程：创建管道实例 -> 等待连接 -> 读取并按行分发 -> 断线后重新等待
 *   - 写线程：从有界发送队列写回辅助程序，避免阻塞 TS3 回调线程
 */
#ifdef _WIN32
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <sddl.h>
#else
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "pipe_bridge.h"
#include "util.h"

#ifdef _WIN32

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
#else /* POSIX: Unix domain socket server */
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define MAX_LINE_LEN  60000
#define MAX_QUEUE     256

typedef struct qnode {
    char*         line;
    size_t        len;
    struct qnode* next;
} qnode;

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_cond = PTHREAD_COND_INITIALIZER;
static int             g_inited   = 0;
static volatile int    g_running  = 0;
static volatile int    g_connected = 0;
static char            g_pipe_name[256];
static int             g_listen_fd = -1;
static int             g_client_fd = -1;
static unsigned long   g_gen       = 0;
static pthread_t       g_reader;
static pthread_t       g_writer;
static int             g_reader_started = 0;
static int             g_writer_started = 0;
static pipe_line_cb    g_on_line = NULL;
static pipe_conn_cb    g_on_conn = NULL;
static qnode*          g_qhead = NULL;
static qnode*          g_qtail = NULL;
static int             g_qcount = 0;

static void cond_wait_ms(int ms)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    ts.tv_nsec += (long)ms * 1000000L;
    if (ts.tv_nsec >= 1000000000L) {
        ts.tv_sec += 1;
        ts.tv_nsec -= 1000000000L;
    }
    pthread_cond_timedwait(&g_cond, &g_lock, &ts);
}

static void* reader_thread(void* param)
{
    (void)param;
    char linebuf[MAX_LINE_LEN + 2];
    char buf[8192];
    size_t linelen = 0;
    int    overflow = 0;

    while (__atomic_load_n(&g_running, __ATOMIC_SEQ_CST)) {
        struct pollfd pfd;
        pfd.fd = g_listen_fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, 200);
        if (pr <= 0) continue;
        int cfd = accept(g_listen_fd, NULL, NULL);
        if (cfd < 0) {
            if (errno == EINTR) continue;
            usleep(100 * 1000);
            continue;
        }
        fcntl(cfd, F_SETFD, FD_CLOEXEC);
        /* Only peers running as the same user may connect (0600 socket + SO_PEERCRED). */
        struct ucred cred;
        socklen_t clen = sizeof(cred);
        if (getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, &cred, &clen) != 0 || cred.uid != geteuid()) {
            plugin_log("WARN", "socket peer rejected uid=%d", (int)(getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, &cred, &clen) == 0 ? cred.uid : (uid_t)-1));
            close(cfd);
            continue;
        }
        pthread_mutex_lock(&g_lock);
        if (g_connected || g_client_fd >= 0) {
            pthread_mutex_unlock(&g_lock);
            plugin_log("WARN", "socket rejected additional client (already connected)");
            close(cfd);
            continue;
        }
        g_client_fd = cfd;
        g_gen++;
        g_connected = 1;
        pthread_mutex_unlock(&g_lock);
        plugin_log("INFO", "socket accepted client fd=%d", cfd);
        if (g_on_conn) g_on_conn(1);

        linelen = 0;
        overflow = 0;
        for (;;) {
            if (!__atomic_load_n(&g_running, __ATOMIC_SEQ_CST)) break;
            struct pollfd cp;
            cp.fd = cfd;
            cp.events = POLLIN;
            cp.revents = 0;
            int cr = poll(&cp, 1, 200);
            if (cr < 0) {
                if (errno == EINTR) continue;
                break;
            }
            if (cr == 0) continue;
            ssize_t rd = recv(cfd, buf, sizeof(buf), 0);
            if (rd <= 0) {
                if (rd < 0 && errno == EINTR) continue;
                break;
            }
            for (ssize_t i = 0; i < rd; ++i) {
                char c = buf[i];
                if (c == '\n') {
                    if (!overflow && linelen > 0) {
                        if (linebuf[linelen - 1] == '\r') linelen--;
                        linebuf[linelen] = '\0';
                        pipe_line_cb cb = g_on_line;
                        if (cb) cb(linebuf);
                    }
                    linelen = 0;
                    overflow = 0;
                } else if (!overflow) {
                    if (linelen < MAX_LINE_LEN) linebuf[linelen++] = c;
                    else {
                        overflow = 1;
                        linelen = 0;
                    }
                }
            }
        }

        pthread_mutex_lock(&g_lock);
        g_connected = 0;
        if (g_client_fd == cfd) g_client_fd = -1;
        pthread_mutex_unlock(&g_lock);
        close(cfd);
        plugin_log("INFO", "socket read loop ended fd=%d", cfd);
        if (g_on_conn) g_on_conn(0);
    }
    return NULL;
}

static void* writer_thread(void* param)
{
    (void)param;
    while (__atomic_load_n(&g_running, __ATOMIC_SEQ_CST)) {
        qnode* n = NULL;
        int fd = -1;
        unsigned long gen = 0;
        pthread_mutex_lock(&g_lock);
        while (__atomic_load_n(&g_running, __ATOMIC_SEQ_CST) && (g_qcount == 0 || !g_connected || g_client_fd < 0)) {
            cond_wait_ms(200);
        }
        if (!__atomic_load_n(&g_running, __ATOMIC_SEQ_CST)) {
            pthread_mutex_unlock(&g_lock);
            break;
        }
        if (g_qhead && g_connected && g_client_fd >= 0) {
            n = g_qhead;
            g_qhead = n->next;
            if (!g_qhead) g_qtail = NULL;
            g_qcount--;
            fd = dup(g_client_fd);
            gen = g_gen;
        }
        pthread_mutex_unlock(&g_lock);
        if (!n) continue;
        int ok = (fd >= 0);
        size_t done = 0;
        struct timespec ts_start;
        clock_gettime(CLOCK_MONOTONIC, &ts_start);
        while (ok && done < n->len) {
            ssize_t w = send(fd, n->line + done, n->len - done, MSG_NOSIGNAL | MSG_DONTWAIT);
            if (w < 0) {
                if (errno == EINTR) continue;
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    struct timespec ts_now;
                    clock_gettime(CLOCK_MONOTONIC, &ts_now);
                    long elapsed = (ts_now.tv_sec - ts_start.tv_sec) * 1000L + (ts_now.tv_nsec - ts_start.tv_nsec) / 1000000L;
                    if (elapsed >= 5000) { ok = 0; break; }
                    struct pollfd wp;
                    wp.fd = fd; wp.events = POLLOUT; wp.revents = 0;
                    poll(&wp, 1, 200);
                    continue;
                }
                ok = 0;
                break;
            }
            if (w == 0) {
                ok = 0;
                break;
            }
            done += (size_t)w;
        }
        size_t nlen = n->len;
        free(n->line);
        free(n);
        if (fd >= 0) close(fd);
        if (!ok) {
            plugin_log("ERROR", "socket write failed errno=%d len=%lu", errno, (unsigned long)nlen);
            pthread_mutex_lock(&g_lock);
            if (g_connected && g_gen == gen && g_client_fd >= 0) shutdown(g_client_fd, SHUT_RDWR);
            pthread_mutex_unlock(&g_lock);
            break;
        }
    }
    return NULL;
}

/* Validate the socket directory and remove only a stale socket owned by us. */
static int prepare_socket_path(const char* pipeName)
{
    char dirbuf[512];
    int dn = snprintf(dirbuf, sizeof(dirbuf), "%s", pipeName);
    if (dn <= 0 || (size_t)dn >= sizeof(dirbuf)) return -1;
    char* slash = strrchr(dirbuf, '/');
    if (!slash) return -1;
    *slash = '\0';
    struct stat dst;
    if (lstat(dirbuf, &dst) != 0) {
        if (mkdir(dirbuf, 0700) != 0) {
            plugin_log("ERROR", "socket dir create failed path=%s errno=%d", dirbuf, errno);
            return -1;
        }
        dst.st_uid = geteuid();
        dst.st_mode = S_IFDIR | 0700;
    } else {
        if (!S_ISDIR(dst.st_mode) || S_ISLNK(dst.st_mode)) {
            plugin_log("ERROR", "socket dir is not a real directory path=%s", dirbuf);
            return -1;
        }
        if (dst.st_uid != geteuid()) {
            plugin_log("ERROR", "socket dir owner mismatch path=%s uid=%lu", dirbuf, (unsigned long)dst.st_uid);
            return -1;
        }
    }
    if ((dst.st_mode & 0077) != 0 && chmod(dirbuf, 0700) != 0) {
        plugin_log("ERROR", "socket dir chmod failed path=%s errno=%d", dirbuf, errno);
        return -1;
    }
    struct stat st;
    if (lstat(pipeName, &st) == 0) {
        if (!S_ISSOCK(st.st_mode) || st.st_uid != geteuid()) {
            plugin_log("ERROR", "stale path is not a socket owned by us path=%s", pipeName);
            return -1;
        }
        int probe = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if (probe >= 0) {
            struct sockaddr_un pa;
            memset(&pa, 0, sizeof(pa));
            pa.sun_family = AF_UNIX;
            strncpy(pa.sun_path, pipeName, sizeof(pa.sun_path) - 1);
            int alive = (connect(probe, (struct sockaddr*)&pa, sizeof(pa)) == 0);
            close(probe);
            if (alive) {
                plugin_log("ERROR", "socket already has an active listener path=%s", pipeName);
                return -1;
            }
        }
        if (unlink(pipeName) != 0 && errno != ENOENT) {
            plugin_log("ERROR", "stale socket remove failed path=%s errno=%d", pipeName, errno);
            return -1;
        }
    }
    return 0;
}

int pipe_bridge_start(const char* pipeName, pipe_line_cb on_line, pipe_conn_cb on_conn)
{
    if (!pipeName || !*pipeName) return -1;
    if (g_inited) return 0;
    if (strlen(pipeName) >= sizeof(((struct sockaddr_un*)0)->sun_path)) return -1;
    if (strlen(pipeName) >= sizeof(g_pipe_name)) return -1;
    if (prepare_socket_path(pipeName) != 0) return -1;
    snprintf(g_pipe_name, sizeof(g_pipe_name), "%s", pipeName);
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        plugin_log("ERROR", "socket create failed errno=%d", errno);
        return -1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, pipeName, sizeof(addr.sun_path) - 1);
    if (bind(fd, (struct sockaddr*)&addr, sizeof(addr)) != 0) {
        plugin_log("ERROR", "socket bind failed path=%s errno=%d", pipeName, errno);
        close(fd);
        return -1;
    }
    chmod(pipeName, 0600);
    if (listen(fd, 4) != 0) {
        plugin_log("ERROR", "socket listen failed errno=%d", errno);
        close(fd);
        unlink(pipeName);
        return -1;
    }
    g_listen_fd = fd;
    g_on_line = on_line;
    g_on_conn = on_conn;
    g_qhead = g_qtail = NULL;
    g_qcount = 0;
    g_connected = 0;
    g_client_fd = -1;
    g_reader_started = 0;
    g_writer_started = 0;
    __atomic_store_n(&g_running, 1, __ATOMIC_SEQ_CST);
    g_inited = 1;
    if (pthread_create(&g_reader, NULL, reader_thread, NULL) != 0) {
        pipe_bridge_stop();
        return -1;
    }
    g_reader_started = 1;
    if (pthread_create(&g_writer, NULL, writer_thread, NULL) != 0) {
        pipe_bridge_stop();
        return -1;
    }
    g_writer_started = 1;
    return 0;
}

void pipe_bridge_stop(void)
{
    if (!g_inited) return;
    __atomic_store_n(&g_running, 0, __ATOMIC_SEQ_CST);
    pthread_mutex_lock(&g_lock);
    g_connected = 0;
    int cfd = g_client_fd;
    g_client_fd = -1;
    pthread_cond_broadcast(&g_cond);
    pthread_mutex_unlock(&g_lock);
    if (cfd >= 0) shutdown(cfd, SHUT_RDWR);
    if (g_reader_started) {
        pthread_join(g_reader, NULL);
        g_reader_started = 0;
    }
    if (g_listen_fd >= 0) {
        close(g_listen_fd);
        g_listen_fd = -1;
    }
    if (g_writer_started) {
        pthread_join(g_writer, NULL);
        g_writer_started = 0;
    }
    if (g_pipe_name[0]) unlink(g_pipe_name);
    pthread_mutex_lock(&g_lock);
    qnode* n = g_qhead;
    g_qhead = g_qtail = NULL;
    g_qcount = 0;
    pthread_mutex_unlock(&g_lock);
    while (n) {
        qnode* next = n->next;
        free(n->line);
        free(n);
        n = next;
    }
    g_inited = 0;
}

int pipe_bridge_is_connected(void)
{
    return __atomic_load_n(&g_connected, __ATOMIC_SEQ_CST) ? 1 : 0;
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
    n->line[len] = '\n';
    n->line[len + 1] = '\0';
    n->len = len + 1;

    pthread_mutex_lock(&g_lock);
    if (g_qcount >= MAX_QUEUE && g_qhead) {
        qnode* old = g_qhead;
        g_qhead = old->next;
        if (!g_qhead) g_qtail = NULL;
        g_qcount--;
        free(old->line);
        free(old);
    }
    if (g_qtail) g_qtail->next = n;
    else g_qhead = n;
    g_qtail = n;
    g_qcount++;
    pthread_cond_signal(&g_cond);
    pthread_mutex_unlock(&g_lock);
}
#endif
