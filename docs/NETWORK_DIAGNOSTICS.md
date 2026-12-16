# 网络诊断说明（V1.1.3）

## 连接模型（纯 P2P，无 TURN）
- **信令**：只经 TS3 插件消息（`TSS1` 分片，协议版本 3 = Trickle ICE）。双方进入同一 TS3 服务器/频道后由插件定向交换 SDP、ICE 候选、ICE 完成、状态、恢复请求与关闭消息；不访问独立信令服务器，不使用 SSH/VPS/服务端插件/TS3 管理员权限/第三方账号。
- **媒体**：WebRTC 纯 P2P（DTLS-SRTP），只配置免费公共 STUN（不配置 TURN/relay）。视频帧不经过 TS3 服务器。
- **STUN 自动池**：主用 Cloudflare、小米 miwifi、Google l/1/2/3/4、哔哩哔哩；备用 Nextcloud:443、Hot-Chilli、BlackBerry、QQ、wide.net.cn。可在“网络设置 → 高级”追加自定义 STUN（最多 8 个）；留空自动。
- **IPv4/IPv6**：自动同时收集 host（mDNS 隐私形式）/srflx 的 IPv4 与 IPv6 候选；保持 WebView2 默认 ICE/IP handling 与 mDNS 解析，不关闭安全机制、不改网卡/路由/防火墙。
- **Trickle ICE**：OFFER/ANSWER 立即发送，不等待全部候选；候选按批次（≤8 条/≤2400 字节）增量发送，去重并缓存乱序候选，`d` 表示 ICE 完成；旧版 proto=2 自动退回完整 SDP 兼容。

## 页面上的检测与按钮
- **网络检测 / 重新检测**：并行（并发 4、单节点超时 2.8 秒）探测池内全部节点。判定标准是“是否收到 srflx 反射候选”；701（主机名/IPv6 解析）错误在有 srflx 时不算失败。结果缓存 10 分钟；**空闲不探测**；开始共享/观看时如无有效缓存才按需检测。
- **失败节点临时降级**：无 srflx 的节点进入指数冷却（30 秒 → 最长 15 分钟），期间不放入新 PeerConnection；冷却结束后重新可用，下次按需检测/收集会再试。全部节点冷却时会轮换尝试并最终给诊断，不会无限循环。
- **复制诊断报告**：可从“网络设置”或“网络诊断”复制；报告已脱敏。
- **恢复默认设置**：恢复自动 STUN、等待 12 秒、最大 3 人、清理检测缓存；不改变画质/语言/主题/观看请求偏好。

## 精准诊断分类（V1.1.3 调整）
诊断按以下顺序判定，避免把所有失败笼统称为“ICE 打洞失败”：

| 顺序 | code | 界面标题/含义 | 判定依据 |
|---|---|---|---|
| 1 | `plugin_pipe_lost` | TS3 插件通道断开 | 辅助程序与 TS3 插件本地通道断开 |
| 2 | `signal_failed` | **TS3 信令交换失败** | 信令请求/应答/OFFER/ANSWER 超时或 `signalOk=false` |
| 3 | `exchange_error` | TS3 信令交换异常 | 重组失败、处理 OFFER/ANSWER 异常等 |
| 4 | `auth_rejected` | 观看请求未获授权 | 共享者未批准或观看被移除 |
| 5 | `local_no_candidates` | **本机未获得有效候选** | 本机没有收集到任何 host/srflx 候选 |
| 6a | `peer_candidate_exchange_failed` | **对方候选交换失败** | 进入媒体协商但未完成/未收到对方候选（`remoteComplete=false` 且无有效对方候选） |
| 6b | `peer_no_candidates` | **对方未获得有效候选** | 对方已完成收集（`remoteComplete=true` 或明确回应诊断）但候选总数为 0 |
| 7 | `success` | 连接成功并收到视频画面 | 已连接且解码帧数 > 0 |
| 8 | `decode_failed` | **视频解码失败** | 已连接、收到视频数据但解码帧数为 0（或记录到解码错误） |
| 9 | `connected_no_frames` | **已连接但未收到视频** | ICE/DTLS 已连通但尚无解码帧 |
| 10 | `stun_unavailable` | **STUN 不可用** | 已执行过 STUN 检测且健康节点数为 0，同时本机没有 srflx 反射候选 |
| 11 | `no_public_mapping` | 未获得公网映射（无 STUN 反射候选） | 双方均无 srflx；本机检测并非全部 STUN 不可用 |
| 12 | `direct_blocked` | **双方网络无法建立直连** | 已交换候选，但 ICE 没有成功的候选对（对称 NAT、UDP 受限、防火墙策略等） |

补充说明：
- “本机未获得有效候选”与“对方候选交换失败/对方未获得有效候选”是不同原因；诊断报告会显示双方候选数量、是否收到 `ICE_COMPLETE`、对端是否明确回应了诊断，便于区分。
- `stun_unavailable` 只在确实检测到“公共 STUN 节点全部不可用且无 srflx”时给出；未执行检测时不会误报，仍归为 `no_public_mapping` 等。
- 连接建立前/恢复阶段中，信令类失败优先归入信令，不误报为 STUN 或 NAT 问题。
- 即使诊断准确，对称 NAT/CGNAT/严格 UDP 防火墙下**纯 P2P 仍可能无解**；本程序不提供 TURN 中继，会在诊断中如实说明，不会伪装成功。

## 四阶段恢复与防重复
- 恢复阶段：`ice_restart`（真实 ICE Restart，重收集）→ `rebuild_alternate`（重建 PeerConnection + 备用 STUN 组合）→ `rebuild_reserve`（备用节点轮换）→ `diagnose`（双方候选完整性检查后给出最终诊断并停止）；信令失败先做 `signal_resync`（换新 reqId/peerId 重新请求，已授权共享者按 UID 自动批准、不重复弹窗）；`connected_no_frames`/`decode_failed` 不做无意义的 ICE Restart。
- 同一阶段在一次连接内只执行一次；共享端拒绝重复执行相同阶段，避免重复采集、重复重建和重复相同重连。
- 恢复前清理旧 PeerConnection/候选队列/定时器，保留已授权观看记忆（按客户端 UID）；新代次清理旧代次未发完队列与旧重组槽。

## 推荐排查顺序
1. 双方分别点击“网络检测”，确认 STUN 可用数；若提示 STUN 不可用，先检查 UDP 出站/安全软件/网络环境，或换手机热点重试。
2. 双方升级到 V1.1.3；查看“网络诊断”确认信令方式为 TS3 插件消息、协议为 Trickle ICE（或旧版整 SDP 兼容 proto=2）。
3. 发起观看失败后，查看“最终原因”与“自动恢复历史”；对照上表区分信令、候选交换、STUN、直连、无画面、解码失败；复制脱敏诊断报告给对方/维护者。
4. 若显示“双方网络无法建立直连/未获得公网映射/STUN 不可用”：属于网络/NAT/STUN 限制，尝试更换网络（如手机热点）；本程序不提供 TURN，无法保证此类网络连通。

## 诊断报告字段（示例说明）
- 版本/平台：ScreenShare 版本、WebView2 Runtime 版本、.NET 版本（不含用户名路径）。
- TS3：插件通道状态、是否连接（只写 sch 与频道成员数，不写服务器/频道名、昵称）。
- 信令方式 / Trickle ICE：固定 TS3 插件消息；是否启用 Trickle 或旧版兼容。
- 当前共享/观看状态：phase、viewers、proto、trickle、gen、PC/ICE 状态。
- STUN：节点域名与可用状态（IPv4/IPv6 srflx 数量、延迟）、冷却结束时间、健康节点数；不显示 STUN 服务器 IP、公网 IP 或本机 IP。
- 当前共享/观看 STUN 组合：节点域名（主用/备用/轮换）。
- 候选统计：`total/host/host4/host6/mdns/srflx/srflx4/srflx6/prflx/udp/tcp`（仅数量，不含地址）；以及对端候选是否完整/已回应诊断。
- 观看媒体：分辨率、帧率、码率、RTT、丢包、路径类型（host/srflx/prflx）、候选对类型/协议/地址族、网络类型、编码、已解码/已接收帧数。
- 恢复历史：阶段 key 序列、当前阶段、代次、最终诊断 code/title/detail。
- 最近脱敏事件：最多 30 条（STUN 探测汇总、状态变化、恢复阶段、信令失败原因等）。

## 隐私与脱敏
报告/日志不写入：完整公网或局域网 IP、SDP 全文、ICE 候选地址/凭据（ufrag/pwd/fingerprint）、TURN 凭据、Token、SID/UID/reqId/peer、服务器/频道名、昵称、Windows 用户名路径、WebView2 缓存路径。模块日志中的敏感模式统一经 `net-core.js` 的脱敏函数过滤。

## 验证状态与限制
- V1.1.3 单元测试（`net_core_test.mjs`，58 PASS）覆盖 STUN 池/健康冷却、节点选择、候选统计去重打包、恢复阶段、诊断分类（包括新增的 `stun_unavailable`、`peer_candidate_exchange_failed` 以及 `peer_no_candidates` 区分）与脱敏。
- **V1.1.3 未重新执行真实公共 STUN 检测、真实 Chrome WebRTC 回环、真实双机跨公网测试**（本轮按要求停止试验）。V1.1.2 曾完成本机真实 Chrome 回环与公共 STUN 13 节点实测（10 可用，含 IPv6 srflx），但本机回环不能证明跨公网成功率。
- 对称 NAT/CGNAT/UDP 完全受限、真实 IPv6-only、多网卡/VPN 场景下纯 P2P 可能无解或未验证，详见 `KNOWN_ISSUES.md`（`已知问题.md`）。
