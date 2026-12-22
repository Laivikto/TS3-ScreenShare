# 协议规范（V1.1.4；协议版本未变，沿用 V1.1.2 的 proto=3 与 proto=2 兼容）

完整协议见 `core/protocol/protocol.md`，本文为面向使用与维护的摘要。

## 传输层
- **TS3 插件消息**：`TSS1|<base64url(JSON)>`，单条命令 ≤1000 字节；`WATCH_REQUEST/WATCH_ACCEPT/SHARE_*/STATE` 带 `proto=3`。
- **本地 Named Pipe**：插件↔辅助程序 JSON 行协议，插件为服务端，ACL 当前用户+SYSTEM。
- **无独立信令服务器**、**无 WebSocket 信令**、**无 TURN**；媒体只走 WebRTC P2P（DTLS-SRTP）。

## 授权
`DISCOVER/STATE/SHARE_*/WATCH_REQUEST/WATCH_ACCEPT/WATCH_REJECT/WATCH_STOP` 仅在同 sch、同服务器 UID、同频道、经 SDK 回调身份校验的成员间生效；`SIG/SIG_CTRL` 仅在已批准会话对端间定向发送。

## TS3 信令载荷（`SIG` 的 `k` 字段）
| k | 含义 | 载荷 |
|---|---|---|
| `o` | SDP_OFFER | 新协议：立即发送的 SDP；旧版兼容：完整收集 SDP |
| `a` | SDP_ANSWER | 同上 |
| `c` | ICE_CANDIDATES | `{"gen":N,"cands":[...]}`，≤8 条/批、≤2400 字节；去重、乱序缓存、每代次上限 64 |
| `d` | ICE_COMPLETE | 带代次与候选统计（host/mDNS/srflx IPv4+IPv6/prflx/udp/tcp/errors） |
| `r` | ICE_RESTART/恢复 | `action=restart_ice|rebuild|diagnose|resync|close`、`stageKey`、`profile`、`reason`、`cause` |
| `s` | CONNECTION_STATE/诊断 | 连接/ICE 状态、候选统计、恢复历史；`diag:true` 回应诊断请求；`error:duplicate_strategy` 拒绝重复阶段 |
| `x` | CONNECTION_CLOSE | 重建前释放旧连接；`reason:final` 让共享者释放连接且不回发 bye |

`SIG_CTRL` 仍为 `ready/nack/ack/bye/restart/error`，由插件生成/处理，`NACK` 补片、`ACK` 确认整条消息已交付。

## 分片与可靠性（sig_proto.c/plugin.c）
- 单条消息 ≤24 KiB、≤128 片；协议字段 `k,id,seq,n,off,len,sum(CRC32),gen,reqId,peer,p`。
- 每会话重组器 4 槽、16 条已交付记录；出站全局 48 条、每会话 12 条；全局按入队 FIFO 发送（约 100ms/片），保证同会话消息顺序。
- 重组 NACK 1.2s/最多 3 次；重组/发送超时 15s；最多 3 次重传；完整后校验 CRC 与长度，仅交付一次。
- 会话按 `sch+sid+reqId+peer+双方 UID` 校验；`gen` 单调递增，旧代次消息丢弃；新代次清理旧重组与尚未发出的旧代次消息。

## Trickle 流程（proto=3）
1. 观看者请求→共享者批准 (`WATCH_ACCEPT` 带 `gen/proto=3`)→观看者插件 READY→共享者 `sig_ready`。
2. 共享者 `createOffer/setLocalDescription` 后立即发 `o`；候选批次 `c` 增量发送；收集完成/超时发 `d`。
3. 观看者立即 `setRemoteDescription/createAnswer/setLocalDescription` 发 `a`；早到候选按代次缓存后入队；`c/d` 增量发送。
4. 双方连接状态变化发 `s`；首帧后进入观看中并清空恢复历史。
5. 旧版（`proto=2`）：等待收集完成后发送含候选完整 `o/a`，两端均保留该分支。

## 恢复
- 阶段（ICE 失败）：`ice_restart → rebuild_alternate → rebuild_reserve → diagnose`；已连接无帧/解码失败：`rebuild_alternate → rebuild_reserve → diagnose`；信令失败先 `signal_resync`（新 reqId/peerId，共享者按 UID 授权自动批准，不重复弹窗）。
- 每阶段仅执行一次（观看者 `recovery.history` + 共享者 `stageKey` 去重）；全部失败/诊断后停止并显示 code。
- 诊断 code：`plugin_pipe_lost, signal_failed, exchange_error, auth_rejected, peer_no_candidates, local_no_candidates, no_public_mapping, direct_blocked, connected_no_frames, decode_failed, success`。
- 恢复/重建清理旧 PC、候选、控制器、定时器、ICE 凭据/媒体；共享者复用采集轨道，仅重建对应观看者的 PC。

## STUN
仅公共免费 STUN + 自定义（≤8）。可用性以是否收到 srflx 为准（701 错误不单独判失败）；失败指数冷却 30s→15min，冷却结束自动可用；缓存 10 分钟，空闲不探测；每 PC 最多 4 个健康节点；不设 relay 策略/不设 candidate pool；保持 WebView2 默认 mDNS/IP handling。

## 隐私
诊断/日志脱敏：无完整 IP、SDP、候选地址/凭据、Token、SID/UID、服务器/频道名、昵称与用户名。TS3 服务器可见信令元数据但不含视频帧。
