# 自建服务器转发：部署与接口约定（Linux V1.2.5）

TS3 ScreenShare **不提供公共转发服务器、LiveKit 或后端源码**。桌面软件只负责：把管理员配置的 HTTPS 站点打开在一个隔离窗口里、显示页面提供的观看地址、把邀请标识定向传给 TS3 插件。你要自行准备服务器、TLS 证书、登录、权限、房间和 LiveKit。**仅部署好 TS3 语音服务器、一个 IP 或一个 LiveKit WSS 地址都不够。**

## 1. 边界与部署前提

- 一个合法主机名（不要使用裸 IP、IPv6 字面量、带凭据/查询串的地址），建议正式 DNS 与受信任 TLS 证书。软件要求 HTTPS。支持合法自定义 TLS 端口；用默认端口时请输入根地址或 `https://你的域名/ts-share/`。
- 同源 HTTPS 站点下提供仓库里的 `relay-web/index.html`、`page.js`（页面会找同源 `/ts-share/cast.png`）、LiveKit 浏览器 SDK `livekit.umd.min.js`（页面默认路径 `/ts-share/livekit.umd.min.js`，仓库不附带，由管理员按 LiveKit 版本放置）。也可自写兼容页面，但必须保持同源 API 与邀请能力边界。
- LiveKit 服务、WSS/媒体端口连通、带宽、TURN 策略由运营者按部署环境提供。桌面端**不内置 TURN，也没有自动直连回退**；本候选的媒体转发走 LiveKit 而非 TS3 服务器。语音仍由 TeamSpeak 3 承载。
- 浏览器共享端由管理员在网页登录（同源登录表单/登录页可），服务器`POST /ts-share/api/create`校验发布权限，不要给普通频道成员服务器密码。观看者不需要登录即可用有效邀请观看（是否强制登录由你决定，但桌面观看窗口仅允许 exact watch URL；要求登录跳转时须确保不破坏 exact URL/导航约束）。
- 允许 1 名共享者、最多 4 名观看者；容量/过期/撤销/发布与停止权限都必须由你的后端强制。签名密钥只放服务端环境/秘密库，绝不下发浏览器、日志或邀请。

## 2. 前端期望的 HTTP 接口

全部接受 JSON body，返回 JSON。失败用非 2xx 加 `{ "error": "可读原因" }`。`create` 返回 401，或 403 用于 `create` 时页面会显示登录提示。具体字段名称按 `relay-web/page.js` 实现：

### POST /ts-share/api/create

- 认证：网站的共享发布权限（服务端以同源登录 Cookie/session 等判定，不要信任客户端自报角色）。
- 成功返回 `url`（LiveKit WSS endpoint）、`token`（仅本场允许发布屏幕轨道的 LiveKit JWT，短 TTL，绑定唯一房间/身份）、`invite`（32 位 URL-safe [A-Za-z0-9_-] 随机标识）。
- 新会话创建唯一 LiveKit room。页面记录整个响应为 `session`，随后用此 `session` 调用 stop。在签名 token 中按 LiveKit 版本支持的 grants 限制发布源/能力并绑定唯一房间；观看 token 只可订阅。
- 页面自己用 getDisplayMedia 捕获并发布一个 screen share video track（不带音频）。发布权限以外不要给管理员级 token。

### POST /ts-share/api/join

- Body：`{ "invite": "<32字符>" }`。
- 服务端检查签名/随机查找、过期、撤销、房间存在、容量、发布权限；返回 `{ "url": "...", "token": "..." }`。观看 token 仅订阅该 room，短 TTL、不可发布，不接受任意 room 名。
- 达 4 名观看者后拒绝第 5 名并给出可读错误；一共享者房间唯一。失效/撤销后拒绝新订阅与续期（已连接的及时断开需 LiveKit 的权限/房间管理能力支持）。

### POST /ts-share/api/stop

- Body：create 返回的 session 信息（例如 url/token/invite；含该发布的 JWT）。服务端**验证所有权/权限**（不应把一个任意可伪造 bearer 当作全局管理员密钥），结束房间、断开/拒绝所有参与者、撤销邀请及续期，停止后不能再 join。幂等合理处理重复停止/断网。
- 页面关闭/离开时以 keepalive 尝试 stop；运营者应同时有邀请过期和空房回收，避免只依赖浏览器回调。

### 邀请 URL 与授权现实

- 邀请地址由页面展示为 `https://你的站点/ts-share/#watch=<invite>`，桌面软件仅接受已配置的 origin + exact `/ts-share/` + 32 位片段。不要把 token、密码、登录票据或查询串写进邀请。
- **#watch=<invite> 是 bearer capability**：拿到链接的浏览器可直接 join；TS3 的观看审批/右键批准不构成对该链接的后端强授权。若安全模型要求主持人逐个批准，必须另设可由发布者控制、短期可撤销、带容量限制、服务端校验的授权机制（仓库未提供）；仅靠桌面端无法补足。不要把链接放聊天记录/截图/公开问题报告；日志只保存脱敏信息。
- 转发运营者理应可见音视频/元数据（LiveKit SFU 解密转发）；不能宣称匿名或 E2E。Linux 首版不传系统声音，TS3 语音仍是独立媒体。

## 3. 配置与验收

1. 给管理员地址和 TLS 站点；在“网络设置 → 自建服务器转发”保存。应显示规范化地址及已配置状态；重启仍保留。
2. 不配置时，转发按钮进入设置，日志无私有服务器请求，无默认服务器。清除后转发关闭，旧 origin 的 Cookie/缓存被清。
3. 用**自己的**测试 LiveKit/后端，在隔离测试环境验证创建、加入、4 人上限、第5人拒绝、停止/过期撤销；不要把作者站点或真实用户当作测试环境。
4. 转发失败时桌面端只显示错误；它不会静默切到 P2P，也不会泄露/伪造默认服务器。若管理员希望提供 P2P 备选，请向用户明确说明对端 IP 暴露风险，由其独立选择“直连”入口。

## 4. 与 Windows 1.2.5 的接线对照

未修改 Windows 代码；以下为静态兼容说明，不等同于已实测 Windows↔Linux 互通：

- Windows `MainForm` 主窗口消息处理接收 `save_relay`、`open_relay`（可选定向 key）、`close_relay`，回发 `relay_config {url,saved,error}`、`cast_address {key?}`、`cast_closed`；Linux 增加 `relay_activity` 告知忙碌，Windows 忽略未知类型。Windows 使用 `relay-url.txt`，Linux 使用 config v2 JSON；不要混写或从旧版本迁移固定值。
- Windows 的 HTTPS 入口规则较宽松（Uri 可能接受 IPv4）；Linux V1.2.5 更严格，拒绝 IP/数字 TLD。跨端站点推荐合法 DNS 域名、默认/合法 TLS 端口、根或 `/ts-share/`。
- Windows 旧观看窗口某些导航允许返回转发页；Linux V1.2.5 观看者固定 exact watch、导航/重定向跨站或改邀请直接拒绝。两边都依赖服务端短期可撤销邀请作为真实安全边界；不要声称应用内审批能保护已经外泄的 watch 链接。
- TS3 插件消息/媒体协议沿用现有版本，产品版本/包版本为 1.2.5；协议常量仅在有明确必要且兼容审核后变更，不能用产品版本号替代协议校验。
