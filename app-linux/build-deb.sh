#!/bin/bash
# 构建 TS3 ScreenShare Linux 版 .deb 软件包（在已安装依赖与插件的 Debian 12 x86_64 上运行）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
VERSION="$(sed -n 's/^project(TS3ScreenShare VERSION \([0-9][0-9.]*\) .*/\1/p' "$REPO/CMakeLists.txt" | head -1)"
NPM_VERSION="$(sed -n 's/^  "version": "\([0-9][0-9.]*\)",/\1/p' "$HERE/package.json" | head -1)"
if [ -z "$VERSION" ] || [ "$VERSION" != "$NPM_VERSION" ]; then
  echo "错误：CMakeLists.txt 的 VERSION ($VERSION) 与 app-linux/package.json ($NPM_VERSION) 不一致" >&2
  exit 1
fi
DEB_VERSION="${VERSION}-1"
PKG="ts3-screenshare_${DEB_VERSION}_amd64"
OUT="${1:-$HERE/dist}"
STAGE="$(mktemp -d /tmp/ts3ss-stage.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT

echo "[1/7] 准备前端资源 (prepare-web)"
node "$HERE/scripts/prepare-web.js"

if [ ! -f "$HERE/node_modules/electron/dist/electron" ]; then
  echo "错误：未找到 node_modules/electron/dist/electron，请先在 $HERE 执行 npm install" >&2
  exit 1
fi
if [ ! -f "$REPO/build/bin/libTS3ScreenShare_linux64.so" ]; then
  echo "错误：未找到插件 $REPO/build/bin/libTS3ScreenShare_linux64.so，请先在仓库根目录构建插件（cmake -S . -B build -G Ninja && cmake --build build --parallel）" >&2
  exit 1
fi
for f in app/cast.png app/live.png; do
  if [ ! -f "$REPO/$f" ]; then echo "错误：缺少图标 $REPO/$f" >&2; exit 1; fi
done

echo "[2/7] 组装 /opt/TS3ScreenShare"
APP="$STAGE/opt/TS3ScreenShare"
mkdir -p "$APP/plugins" "$APP/resources/app" "$APP/icons" "$STAGE/usr/bin" "$STAGE/usr/share/applications" "$STAGE/usr/share/doc/ts3-screenshare"
cp -a "$HERE/node_modules/electron/dist/." "$APP/"
mv "$APP/electron" "$APP/screenshare"
rm -f "$APP/resources/default_app.asar"
# 应用文件（不含 node_modules / scripts / dist）
for f in package.json main.js maintenance.js picker.html picker.js picker-preload.js preload-main.js relay-preload.js relay-shell.html relay-shell.js relay-shell-preload.js; do
  cp -f "$HERE/$f" "$APP/resources/app/$f"
done
cp -a "$HERE/lib" "$APP/resources/app/lib"
cp -a "$HERE/web" "$APP/resources/app/web"
# 主程序图标与 TS3 插件图标（与 Windows 版使用同一套图片）
cp -f "$REPO/app/cast.png" "$APP/screenshare.png"
cp -f "$REPO/app/cast.png" "$APP/icons/cast.png"
cp -f "$REPO/app/live.png" "$APP/icons/live.png"
cp -f "$REPO/build/bin/libTS3ScreenShare_linux64.so" "$APP/plugins/"
chmod 755 "$APP/screenshare"
chmod 4755 "$APP/chrome-sandbox" || true

# 校验打包进资源目录的应用文件与源码逐字节一致
for f in package.json main.js maintenance.js picker.html picker.js picker-preload.js preload-main.js relay-preload.js relay-shell.html relay-shell.js relay-shell-preload.js; do
  cmp -s "$HERE/$f" "$APP/resources/app/$f" || { echo "错误：打包副本与源码不一致：$f" >&2; exit 1; }
done
diff -qr "$HERE/lib" "$APP/resources/app/lib" >/dev/null || { echo "错误：lib 打包副本与源码不一致" >&2; exit 1; }
diff -qr "$HERE/web" "$APP/resources/app/web" >/dev/null || { echo "错误：web 打包副本与源码不一致" >&2; exit 1; }
cmp -s "$REPO/build/bin/libTS3ScreenShare_linux64.so" "$APP/plugins/libTS3ScreenShare_linux64.so" || { echo "错误：插件 .so 打包副本不一致" >&2; exit 1; }

echo "[3/7] 安装辅助脚本、桌面入口、文档"
install -D -m 755 "$HERE/linux/ts3-screenshare-install-plugin" "$STAGE/usr/bin/ts3-screenshare-install-plugin"
install -D -m 755 "$HERE/linux/ts3-screenshare-uninstall-plugin" "$STAGE/usr/bin/ts3-screenshare-uninstall-plugin"
for d in ts3-screenshare.desktop ts3-screenshare-install-plugin.desktop ts3-screenshare-uninstall-plugin.desktop; do
  install -D -m 644 "$HERE/linux/$d" "$STAGE/usr/share/applications/$d"
done
install -D -m 644 "$HERE/linux/copyright" "$STAGE/usr/share/doc/ts3-screenshare/copyright"
if [ -f "$HERE/README.linux.md" ]; then
  install -D -m 644 "$HERE/README.linux.md" "$STAGE/usr/share/doc/ts3-screenshare/README.linux.md"
fi
if [ -f "$HERE/README.linux.zh.md" ]; then
  install -D -m 644 "$HERE/README.linux.zh.md" "$STAGE/usr/share/doc/ts3-screenshare/README.linux.zh.md"
fi
if [ -f "$REPO/licenses/THIRD_PARTY_LICENSES.md" ]; then
  install -D -m 644 "$REPO/licenses/THIRD_PARTY_LICENSES.md" "$STAGE/usr/share/doc/ts3-screenshare/THIRD_PARTY_LICENSES.md"
fi
install -D -m 644 "$REPO/LICENSE" "$STAGE/usr/share/doc/ts3-screenshare/LICENSE"

echo "[4/7] 写入 DEBIAN 控制文件"
mkdir -p "$STAGE/DEBIAN"
cat > "$STAGE/DEBIAN/control" <<EOF
Package: ts3-screenshare
Version: $DEB_VERSION
Section: net
Priority: optional
Architecture: amd64
Maintainer: TS3-ScreenShare contributors
Installed-Size: $(du -sk "$STAGE" | cut -f1)
Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libgbm1, libxss1, libatk1.0-0 | libatk1.0-0t64, libatk-bridge2.0-0 | libatk-bridge2.0-0t64, libcups2 | libcups2t64, libdrm2, libxkbcommon0, libxcomposite1, libxdamage1, libxfixes3, libxrandr2, libpango-1.0-0, libcairo2, libdbus-1-3, libatspi2.0-0 | libatspi2.0-0t64, libexpat1
Recommends: zenity | kdialog, xdg-desktop-portal, xdg-desktop-portal-kde | xdg-desktop-portal-gtk, pipewire, wireplumber
Description: TeamSpeak 3 screen sharing helper (Linux Electron port)
 Linux port of TS3-ScreenShare: a C TeamSpeak 3 plugin (.so) plus an
 Electron helper application providing screen sharing over WebRTC.
 Direct P2P is available without any relay. Server relay is optional and
 requires a self-hosted HTTPS portal and LiveKit configured by the user.
 System audio sharing is not supported in this release.
EOF
cat > "$STAGE/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if [ -x /opt/TS3ScreenShare/chrome-sandbox ]; then
  chmod 4755 /opt/TS3ScreenShare/chrome-sandbox || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database -q /usr/share/applications || true
fi
exit 0
EOF
chmod 755 "$STAGE/DEBIAN/postinst"
(cd "$STAGE" && find . -type f ! -path './DEBIAN/*' -print0 | xargs -0 md5sum > DEBIAN/md5sums)

echo "[5/7] 生成 deb"
mkdir -p "$OUT"
dpkg-deb --build --root-owner-group "$STAGE" "$OUT/$PKG.deb" >/dev/null

echo "[6/7] 生成 SHA256 校验文件"
(cd "$OUT" && sha256sum "$PKG.deb" > "$PKG.deb.sha256")

echo "[7/7] 完成"
ls -lh "$OUT/$PKG.deb"
cat "$OUT/$PKG.deb.sha256"
