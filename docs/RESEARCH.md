# 技术调研与实测记录（V1.1.2 改造记录，V1.1.3/V1.1.4 沿用）

## 1. 为什么跨机旧版失败，V1.1.2 改了什么
旧版 V1.1.0/1.1.1 在 TS3 模式下等待 `iceGatheringState=complete` 后把完整 SDP 分片发送给对端：
- 单个 STUN（`stun.l.google.com:19302`）不可用/被干扰时没有备选；某些网络下收集很慢或候选不完整。
- 完整 SDP 需要等所有候选（含 mDNS、IPv6、多网卡），在候选多/节点差时等待时间长，且收集完成后的地址可能已变化。
- 失败后只是重复 `WATCH_REQUEST` 三次，没有真正的 ICE Restart/换 STUN/重建 PC/候选完整性诊断。
- 网页端没有 STUN 可用性检测与失败降级，也没有把 host/srflx IPv4+IPv6 的统计暴露给诊断。
V1.1.2 用 Trickle ICE 立即交换 SDP、增量候选，并用多 STUN 池 + 可用性检测 + 四阶段恢复 + 准确诊断替代。

不能把失败只归因于 TURN：在没有 TURN 的前提下，对称 NAT/严格防火墙确实可能无解；但 Trickle + 多 STUN + 真 ICE Restart/备用组合是当前约束下能做的最大改进。V1.1.2 诚实报告“双方有候选但无法直连/无公网映射”。

## 2. 2026-12-15 真实 Chrome 网络实测（本机，带 IPv6 出网）
使用真实 Chrome headless 对每个节点单独建立 RTCPeerConnection（仅 data channel）收集 srflx；`--no-proxy-server`。第一次原始探测结果（节点 / 结果 / 延迟）：
- Cloudflare:3478：srflx IPv4+IPv6，约 1.7s
- Google `l/1/2/3/4`:19302：srflx IPv4+IPv6，约 0.1–0.35s
- 小米 `stun.miwifi.com:3478`：srflx IPv4，约 0.14s（第二次页面检测时超时 2.8s）
- 哔哩哔哩 `stun.chat.bilibili.com:3478`：srflx IPv4，约 0.14s
- Nextcloud:443、Hot-Chilli:3478、BlackBerry:3478：srflx IPv4（部分含 IPv6）
- QQ:3478、wide.net.cn:3478：超时（无 srflx）
- syncthing.net、stunprotocol.org：解析错误/无 srflx（未纳入默认池）
- 关键发现：很多节点在有 srflx 的同时也触发 `onicecandidateerror` 701（主机名/IPv6 解析错误）；**不能用 error 事件判定节点不可用**，必须以是否收到 srflx 为准（`net-core.js recordProbe`）。
- 多 STUN 同一 PC 收集会出现约 9 个 701 error，且收集完成时间不确定（曾超过 9 秒）——进一步说明不应等全部收集完成再发 SDP。
- 该机有 IPv6 出网，Cloudflare/Google 返回 IPv6 srflx；默认池保留 IPv6 能力但不强制 IPv6。
- 页面代码 `runNetworkDetection()` 实测（同机，另一时刻）：13 节点中 10 可用（Cloudflare、Google 1–4、哔哩哔哩、Nextcloud、Hot-Chilli、BlackBerry 可用；miwifi/QQ/wide 超时进入 30s 冷却），耗时约 5.7 秒；主选 `cloudflare, google-l, bilibili, google2`；备用 `nextcloud, hot-chilli, blackberry, google4`；IPv6 srflx 出现。

参考资料（公开列表，需以实际检测为准）：
- 国内公共 STUN 常见条目 `stun.miwifi.com:3478`、`stun.chat.bilibili.com:3478`、`stun.qq.com:3478`、`stun.wide.net.cn:3478`（见公开 STUN 列表/项目，未验证条目由程序自动检测跳过）。
- STUN 列表参考：https://gist.github.com/mondain/b0ec1cf5f60ae726202e ；国内节点参考：https://github.com/zhiyunhai/CheckNatType_GUI 、https://pub.dev/documentation/stun_shsp/0.5.0/stun_shsp/chinaStunConfig-constant.html

## 3. WebView2 / Chromium ICE 与 IPv6、mDNS 研究
- WebView2 的 WebRTC 实现继承 Chromium/Edge：默认收集所有可用接口的 host 候选与配置的 srflx 候选，支持 IPv4/IPv6 双栈与 mDNS 隐藏本地 IP（host 候选地址显示为 `<uuid>.local`）。
- 本次真实 Chrome 候选中 host 为 2 条 `.local`（IPv4/IPv6 各一），srflx 分别出现 IPv4/IPv6；在安全默认策略下 mDNS 解析由浏览器完成，不需要也不应该关闭 mDNS 开关。
- 因此 V1.1.2 不在 `MainForm.cs` 添加任何 `--disable-features=WebRtcHideLocalIpsWithMdns` 或强制 IP-handling 参数；保持 WebView2 默认策略，仅不设置 `iceTransportPolicy=relay`、不在开始前强制 `iceCandidatePoolSize`。也不修改系统路由/网卡/防火墙。
- 关于 mDNS ICE 候选规范与隐私权衡：https://datatracker.ietf.org/meeting/102/materials/slides-102-mmusic-mdns-for-ice-00.pdf （RFC 草案备选 Host FQDN）；浏览器隐藏本地 IP 的开关说明：https://stackoverflow.com/revisions/103eeca2-8f9d-4dc8-aa47-aea1bb4b2104/view-source
- 多网卡（Wi‑Fi/有线/热点/VMware/VirtualBox/Hyper‑V/WSL/VPN）：Chromium 默认会为每个可用接口收集 host 候选；JS 去重并按 srflx/prflx 优先排序，不做接口白名单（避免漏掉可用路径），也不做系统层修改。具体多网卡现场未在本机全部构造验证（见 KNOWN_ISSUES）。
- 未切换到 libdatachannel/libwebrtc 原生网络：现有证据显示瓶颈在候选策略与恢复逻辑，而非 WebView2 无法收集候选；真实浏览器测试证明 WebRTC Trickle/ICE Restart/重建均可用。只有在真实 WebView2 后续证据表明其 ICE 栈存在无法绕过的缺陷时，才值得评估原生网络库（会显著增加体积与维护成本，本次未做）。

## 4. 策略结论
- 仅 TS3 插件消息信令 + 仅免费公共 STUN；不引入 TURN/独立服务器。
- Trickle ICE + 候选批量（≤8 条/≤2400B）；旧版 proto=2 整 SDP 兼容。
- 恢复阶段顺序与“禁止重复策略”由 `net-core.js` 纯函数 + 观看端状态机 + 共享端 stageKey 校验共同保证。
- 诊断结论以证据链（通道/信令/候选有无/公网映射/ICE 状态/连接/帧/解码）分类，不用“可能需要 TURN”之类模糊提示。
