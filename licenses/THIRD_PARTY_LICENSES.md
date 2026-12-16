# 第三方组件与许可证清单（TS3-ScreenShare V1.1.2）

| 组件 | 版本/来源 | 许可证 | 分发说明 |
|---|---|---|---|
| TeamSpeak 3 Client Plugin SDK | 提交 4aa90a53aa150cbf81e13bc97e68c0431b26499f（API 26），github.com/teamspeak/ts3client-pluginsdk | 由 TeamSpeak Systems GmbH 发布（见 SDK 仓库 README/许可条款） | 仅编译期使用头文件；未修改 SDK 代码；未随产品分发 SDK 源码之外的内容 |
| Microsoft Edge WebView2 Runtime | 系统已安装的 Evergreen Runtime（测试机 158.0.4370.61） | Microsoft 软件许可条款（随 Windows/Edge 更新分发） | 依赖用户系统已安装的运行时；不随插件包捆绑安装程序 |
| Microsoft.Web.WebView2 NuGet SDK | 1.0.4402.50 | Microsoft 许可（nuget 包内 LICENSE.txt / NOTICE.txt，副本见本目录） | 仅用于宿主 API 与 WebView2Loader.dll |
| .NET 8 运行时 / Windows Forms | 8.0.x | MIT License（Microsoft） | 以自包含方式随 ScreenShare.exe 分发 |
| MinGW-w64 (WinLibs GCC) | 16.2.0 UCRT x86_64 | GCC GPLv3，附带 GCC Runtime Library Exception；WinLibs 打包 | 仅构建插件 DLL；最终 DLL 仅链接 UCRT 系统库与 Windows 系统 API |
| CMake | 4.5.1 | BSD-3-Clause | 仅构建工具，不随产品分发 |
| Ninja | 1.13.2 | Apache-2.0 | 仅构建工具，不随产品分发 |
| Node.js / playwright-core / Google Chrome | Node 24.19.0；playwright-core 1.56.1；Chrome | MIT / Apache-2.0 / 各自许可 | 仅本地自动化测试使用，不随产品分发；V1.1.2 运行时不需要 Node |
| TeamSpeak 3 Server | 3.13.7 | TeamSpeak Systems GmbH 许可 | 仅本地验收测试使用，不随发布包分发 |
| 公共 STUN 服务 | Cloudflare、Google、小米、哔哩哔哩、Nextcloud、Hot-Chilli、BlackBerry、QQ、wide.net.cn | 由各运营方提供服务 | 运行时按域名访问公共 STUN；不捆绑、不需要账号，不使用 TURN |
| 本项目自有代码 | TS3-ScreenShare 1.1.2 | MIT License（见根目录 LICENSE） | 随发布包分发 |

> 说明：许可证原文以各上游项目官方发布为准；本目录中的 WebView2 许可文本复制自 NuGet 包。TS3 SDK 的许可条款请参见其仓库 README/LICENSE。V1.1.2 已移除独立信令服务器，不再需要或分发 Node.js 运行时。
