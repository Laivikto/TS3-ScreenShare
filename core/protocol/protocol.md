# TS3-ScreenShare 协议规范（V1.1.2 / TSS1 协议版本 3）

> V1.1.2 只保留两类协议：TS3 插件消息（信令）与本地 Named Pipe（插件↔辅助程序）。不再包含独立 WebSocket 信令服务器/TURN。媒体仅走 WebRTC P2P。

## 1. TS3 插件消息

封装：`TSS1|<base64url(UTF-8 JSON, 无 padding)>`，最终命令 ≤ 1000 字节（`TS3SS_MAX_TS3_CMD`）。字段与身份规则不变：使用 SDK 回调 `invokerClientId/invokerUniqueIdentity`，校验 `sch`、服务器 UID、频道 ID、消息时间 ±30 秒、`mid` 去重、长度限制。

- 插件协议版本：`TS3SS_PROTO_VERSION = 3`（`WATCH_REQUEST`/`WATCH_ACCEPT`/`SHARE_*`/`STATE` 携带 `proto`）。
- 发现/授权：`DISCOVER`、`STATE`、`SHARE_START/STOP/PAUSE/RESUME`、`WATCH_REQUEST`、`WATCH_ACCEPT`、`WATCH_REJECT`、`WATCH_STOP`、`SESSION_END`（广播类只含状态与授权，不含 SDP/候选）。
- 信令载荷（仅已批准会话，定向发送，经 `SIG` 分片可靠传输）：

| `k` | 名称 | 载荷（UTF-8 JSON/文本） |
|---|---|---|
| `o` | SDP_OFFER | 新协议：立即发送的 SDP 文本（无候选等待）；旧版兼容：收集完成后的完整 SDP |
| `a` | SDP_ANSWER | 同上（ANSWER） |
| `c` | ICE_CANDIDATES | `{"gen":N,"cands":[{"candidate":"candidate:...","sdpMid":"0","sdpMLineIndex":0,...}]}`，每批 ≤8 条/≤2400 字节 |
| `d` | ICE_COMPLETE | `{"gen":N,"total":..,"host":..,"mdns":..,"srflx":..,"srflx4":..,"srflx6":..,"prflx":..,"udp":..,"tcp":..,"errors":[...],"gathering":"complete|timeout"}` |
| `r` | ICE_RESTART / 恢复请求（观看者→共享者） | `{"action":"restart_ice|rebuild|diagnose|resync|close","stageKey":"ice_restart|rebuild_alternate|rebuild_reserve|diagnose","profile":"keep|primary|alternate|reserve","gen":N,"refresh":1,"cause":"ice|no_frames|decode|signal","reason":"..."}` |
| `s` | CONNECTION_STATE / 诊断 | `{"gen":N,"state":"connected|failed|disconnected|...","ice":"...","counts":{候选统计},"diag":true,"remoteCounts":{...},"recovery":[...],"stunProfile":"..."}`；`error:"duplicate_strategy"` 拒绝重复阶段 |
| `x` | CONNECTION_CLOSE | `{"gen":N,"reason":"rebuild|final",...}`；重建前释放旧连接；`final` 让共享者释放该观看连接且不回发 bye |

### SIG 分片与可靠性（`sig_proto.c` / `plugin.c`）
- `SIG` 字段：`k`、`id`（消息 ID）、`seq`/`n`、`off`/`len`、`sum`（CRC32 整条消息）、`gen`、`p`（base64url 分片）。
- 硬上限：单条消息 24 KiB、128 片；每会话重组器 **4** 槽、16 条已交付记录；出站全局 48 条、每会话 **12** 条；按入队顺序 FIFO 发送（同会话 SDP→候选→完成→状态保序），ticker 每次发一片（约 100ms/片）。
- NACK 间隔 1.2s、最多 3 次；重组超时 15s；发送超时 15s；最多 3 次重传。
- 会话按 `sch+sid+reqId+peer+双方 UID（SDK 回调）` 校验；`gen` 单调递增，旧代次消息丢弃；本端/对端进入新代次时清理旧重组与尚未发送的旧代次队列。
- 换频道、断线、停止共享、移除观看者、插件卸载、IPC 断开时清理会话/队列/重组器。

### Trickle ICE 流程（双方 `proto>=3`）
1. 观看者 `WATCH_REQUEST(proto=3)` → 共享者 JS 批准（`WATCH_ACCEPT` 带 `mode=ts3,gen,proto=3`）→ 观看者插件 `SIG_CTRL ready` → 共享者插件发 `sig_ready`。
2. 共享者 `createOffer` + `setLocalDescription` 后**立即**发 `o`，`onicecandidate` 增量按批发 `c`；收集完成/超时发 `d`。共享者 `SIG_CTRL ack/nack` 由插件处理。
3. 观看者收到 `o` 后立即 `setRemoteDescription`/`createAnswer`/`setLocalDescription` 发 `a`，再增量发 `c` 与 `d`；早于 `o` 到达的候选按代次缓存（最多 64 条）并在远端描述设置后入队；重复候选去重。
4. 连接建立后双方 `onconnectionstatechange` 发 `s`；首帧后观看端界面进入“观看中”，清空恢复历史。
5. 旧版对端（`proto=2`）：共享者等 `iceGatheringState=complete` 后发送含候选完整 SDP `o`；观看者同样等收集完成回完整 `a`。新代码收发的 `k` 字段与旧版一致（`o/a`），因此双向兼容。

### 智能恢复（观看者驱动，共享者执行）
- 故障来源：ICE 连接失败/中断、连接超时、连接成功但无视频帧/解码失败、OFFER 超时。观看者维护 `recovery.history`，每个阶段 key 只执行一次（共享者同样拒绝重复 `stageKey`）。
- 阶段顺序（ICE 失败）：`ice_restart`（同一 PC 真实 `createOffer({iceRestart:true})`）→ `rebuild_alternate`（释放旧 PC/候选/凭据，重建 PC + 备用 STUN 组合）→ `rebuild_reserve`（备用节点轮换）→ `diagnose`（双方候选摘要完整性检查）→ 停止重试并输出最终诊断。
- 已连接无帧/解码失败跳过 ICE Restart：`rebuild_alternate → rebuild_reserve → diagnose`。
- 信令层失败（OFFER 超时等）：`signal_resync` 换新 `reqId/peerId` 重新 `WATCH_REQUEST`；共享者按客户端 UID 的 `granted` 集合自动批准，不再弹窗；同一重连周期最多一次。
- 重建/恢复期间共享者复用采集轨道 `stream` 与 `videoTrack`，只重建对单个观看者的 PeerConnection；不重新采集。
- 等待连接/恢复超时：基于用户配置 `connectTimeoutSec`（重建阶段 14 秒，ICE Restart 12 秒，诊断 4 秒）；共享者端 45 秒握手看门狗 + 失败后 90 秒空闲清理。

### STUN 策略
- 仅公共免费 STUN + 可选自定义（≤8），绝不生成 TURN/relay 配置项。
- 候选缺失/失败节点不进 PC 配置；节点可用性以是否收到 `srflx` 为准；失败指数冷却 30s→15min，冷却结束重新可用；检测缓存 10 分钟，空闲不探测。
- PC 配置：`iceServers` 只含 STUN URL，不设 `iceTransportPolicy`，不设 `iceCandidatePoolSize`；保持 WebView2 默认 ICE/IP handling 与 mDNS 隐私机制。

## 2. Named Pipe（与 V1.1 相同框架）
- 管道名 `\\.\pipe\TS3ScreenShare-<TS3 进程 PID>`，ACL 当前用户+SYSTEM；JSON 行协议，单条 ≤64 KiB。
- 辅助程序→插件：`hello/get_state/share_state/stop_share/watch_request/watch_stop/watch_decision/sig_send/sig_ctrl/log/closing`。`sig_send` 的 `k` 支持 `o/a/c/d/r/s/x`；`sig_ctrl` 支持 `bye/restart`。
- 插件→辅助程序：`welcome/ts3_state/command/peer_share/watch_result/incoming_watch/sig_ready/sig_data/sig_failed/sig_peer_bye/sig_cancel/incoming_watch_cancel/connection_lost/shutdown`。`sig_data` 只交付通过 CRC、长度、分片完整性校验的整条消息（带 `k/gen/id/p`）。

## 3. 安全
- 不信任消息体身份，只信任 SDK 回调校验后的同 sch/同服务器/同频道身份；信令只定向到已批准会话对端。
- 共享必须由本机用户选择源并确认；远程消息不能启动采集。
- 媒体 DTLS-SRTP 加密；TS3 插件消息经服务器可见，但只含发现/授权/信令，不含视频帧。
- 日志与诊断报告脱敏：不记录完整 IP、SDP、候选地址、ICE/TURN 凭据、Token、SID/UID、服务器/频道名、昵称或用户名。
