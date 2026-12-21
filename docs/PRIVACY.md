# 隐私与安全说明（Linux V1.2.5 候选）

本文以 Linux 辅助程序和共享 TS3 插件为主；Windows 稳定版有自己的实现/数据流，不应把本文当成已对 Windows 全面审计的声明。

## 1. 不默认发送屏幕给任何服务器

V1.2.5 Linux 默认 `relayUrl: ""`，**没有作者提供的公共转发、备用站或旧拼写域名**。唯一示例 `https://relay.example.com/ts-share/` 是格式占位符，不在默认配置/请求中。未配置时不会打开转发页、发起转发连接、预连接、自动申请观看或自动跟随邀请。主窗口点击服务器转发/申请观看会进入网络设置。应用层只有用户实际使用转发时才访问已保存站点；启动时附加了 Chromium `disable-background-networking` 开关，但小样本实测空配置下 Electron 网络服务仍短暂出现与转发无关的 TLS 连接，不能承诺整机零出站或零后台请求，严格隔离请使用防火墙/网络命名空间。普通空配置的转发功能不依赖任何远程服务即可使用。直接 P2P 仅在用户使用时按需访问公共 STUN/对端，不属于“无出站”。如果用户保存并启用自建站，访问的是该站及其页面资源/LiveKit WSS，而不是桌面软件的联系人。

## 2. 两条媒体路线

**直连 P2P：** TS3 插件消息定向交换发现、授权、SDP/ICE、状态和恢复；视频媒体是 WebRTC（DTLS-SRTP加密），不经 TS3 语音服务器或本项目服务器。公共 STUN 只用于地址发现，会让 STUN 节点看到本机源公网地址，不使用 TURN。候选/对端可能获知你的局域网/公网地址；请仅与可信的人共享。无自动 TURN、无自动切换到转发。停止共享/观看应使采集轨道、PeerConnection/解码停止；具体已测范围见交付报告，不把单次停止包装成长期无泄漏证明。

**用户自建服务器转发：** 仅当用户保存并实际打开时才连接。页面/后端/LiveKit 由管理员运营，可能收集登录 Cookie、IP、浏览器元数据、LiveKit UID/连接日志及屏幕视频。SFU 转发可见视频，未开媒体端到端加密，非匿名；Linux 不捕获系统音频。插件只接收会话标识及定向邀请 key，不广播站点 URL、登录 Cookie/密码或发布/订阅 token（token 由桌面内嵌入式页面向自建后端取得）。#watch 链接是持有即可用的邀请，应用内允许/拒绝不是浏览器邀请的后端撤销机制。

## 3. 本地数据

- 设置：`~/.config/TS3ScreenShare/config.json`（可用 `TS3SS_DATA_DIR`），模式 v2 白名单字段：`relayUrl, quality, custom{width,height,fps,maxKbps}, shareAudio, stunServers, connectTimeoutSec, maxViewers, autoAccept, locale, theme`。`relayUrl` 经严格规范化和原子写入；默认空；旧固定地址/TURN/独立信令字段不继承；画质/自定义/语言保留。旧默认 STUN 清空，用户明确配置的 STUN 保留。仅共享者明确操作才允许采集。配置可被普通用户/管理员读取，不要放密钥；密码/邀请/token 不写入设置。
- 日志：`~/.config/TS3ScreenShare/logs/helper.log`（2MB轮转 .log.1）及 maintenance.log、插件旁 plugin.log。helper 的页面日志/错误经 URL、敏感参数、JWT、password-like JSON 字段脱敏；不建议依赖正则当唯一保护，仍不要主动上传原始日志。插件日志不打印 SDP 凭据/邀请原文。诊断报告的统计来自实际 RT/媒体对象，缺失显示不可用而非伪造。
- 缓存：`~/.cache/TS3ScreenShare`（TS3SS_LOCAL_DATA_DIR）及 Electron 的 `~/.config/ts3-screenshare` 用户数据。远程门户使用按规范化 origin 的 SHA-256 前24位派生的持久分区 `persist:ts3ss-relay-<hash>`；分区内有自建站 Cookie、localStorage、缓存、权限派生状态。清除/更换地址会对旧分区撤销权限/捕获回调、关窗并 clearStorageData/clearCache；只清旧站点，不清无关站。注意 Electron 同一应用共享的其它缓存/界面存储可能保留；要全部清除可退出后删除 Electron 用户数据目录（同时重置窗口偏好）或自建站中注销。设置/日志/备份单独位置不随清站点删除。
- 插件与图标：`~/.ts3client/plugins/libTS3ScreenShare_linux64.so`、`TS3ScreenShare_linux64/{cast,live}.png`。备份在 `~/.ts3client/TS3ScreenShare-backups/`，只保留合规最新五份，不删其他文件。卸载脚本保留个人数据和备份；`sudo apt remove ts3-screenshare` 是用户主动可选步骤。
- 辅助程序 Socket/锁：`/tmp/ts3ss-<uid>/s-<pid>.sock` 与独立 helper lock，要求目录属主为当前 UID 且无组/其他权限。退出释放锁；强制崩溃后下个实例核对 PID 清理陈旧锁。root/普通用户不共享目录。

## 4. 权限与隔离

- Electron 沙箱、contextIsolation、不启用 Node integration；本地 UI 通过安全 `app://ts3ss/` 注册协议加载，只允许主窗口主帧经校验收发设置/命令 IPC。远程站用独立最小 preload；导航守卫按活动站点、角色和 WebContents 身份校验并拒绝新窗口/webviews/子站帧、远程 Node/DevTools。关闭/换站移除旧监听与处理器，迟到的 IPC/权限请求不可用旧会话生效。
- 权限默认拒绝摄像头与麦克风（gUM media）；`media` 权限检查 false。Linux Electron 38 的 `getDisplayMedia` 经 `setDisplayMediaRequestHandler`，只对可信本地主帧的 display-capture 请求返回用户亲自选的源，video=true、audio=false；远程站不能请求捕获。显示选择器的缩略图由本地受控页面产生并在关闭时释放。
- 剪贴板读取（clipboard-read）对本地/远程默认拒绝；只有可信本地页需要复制诊断可放行净化写入（clipboard-sanitized-write），自动播放/全屏只对可信本地主机/角色。保留 TLS 校验，未启用 ignore-certificate-errors，未启用远程调试端口，未关闭 Chromium 沙箱（root 仅测试手动 --no-sandbox 的代价见 README）。portal 的密码类型输入/普通登录依赖供应商页面自己的安全实现，桌面无法验证自建站的服务器安全。
- 严格 URL：HTTPS，合法 DNS 标签、拒绝 IP/数字 TLD、凭据、query/fragment、异常端口/路径/编码/反斜线/控制字符；根或 /ts-share/ 规范尾斜杠；同源导航限共享者页面/登录路径或观看者 exact `#watch=32 URL安全字符`；非同源邀请/重定向被拒，不自动跳私有站。

## 5. 维护与数据保留

主窗口修复/卸载由独立普通用户维护进程显示确认并等待 TS3 完全退出（只提示，不杀进程），再调用 `--gui` 脚本；以 root 拒绝。脚本失败先验证回滚；若回滚失败保留最后有效备份并告知路径。只移除自身文件及空图标目录，不递归清用户数据，不把关闭 xmessage 当确认；取消码 3。`sudo apt remove ts3-screenshare` 可选且不改个人配置/日志/备份。没有作者遥测、广告、开机自启、常驻系统服务或隐藏上传；不向管理员收集你的配置。第三方依赖许可与版本见 `licenses/THIRD_PARTY_LICENSES.md`。发现泄漏凭据请勿写进公开 issue：清理站点/邀请、更换相关密码，并在可信渠道报告。
