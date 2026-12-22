'use strict';
// 将 app/wwwroot 与 app/locales 组装为 Linux 版静态资源目录 web/wwwroot
const fs = require('fs');
const path = require('path');

const appLinux = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appLinux, '..');
const srcWeb = path.join(repoRoot, 'app', 'wwwroot');
const srcLocales = path.join(repoRoot, 'app', 'locales');
const outRoot = path.join(appLinux, 'web', 'wwwroot');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

fs.rmSync(path.join(appLinux, 'web'), { recursive: true, force: true });
copyDir(srcWeb, outRoot);
if (fs.existsSync(srcLocales)) copyDir(srcLocales, path.join(outRoot, 'locales'));
const iconDst = path.join(appLinux, 'web', 'cast.png');
if (!fs.existsSync(iconDst)) {
  const iconSrc = path.join(repoRoot, 'app', 'cast.png');
  if (fs.existsSync(iconSrc)) fs.copyFileSync(iconSrc, iconDst);
}
console.log('prepared web assets at', outRoot);
