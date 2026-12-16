/*
 * TS3-ScreenShare 本地 Named Pipe 桥（插件侧为服务器）
 */
#ifndef TS3SS_PIPE_BRIDGE_H
#define TS3SS_PIPE_BRIDGE_H

#ifdef __cplusplus
extern "C" {
#endif

typedef void (*pipe_line_cb)(const char* line);
typedef void (*pipe_conn_cb)(int connected);

int  pipe_bridge_start(const wchar_t* pipeName, pipe_line_cb on_line, pipe_conn_cb on_conn);
void pipe_bridge_stop(void);
int  pipe_bridge_is_connected(void);
void pipe_bridge_send(const char* line);

#ifdef __cplusplus
}
#endif

#endif
