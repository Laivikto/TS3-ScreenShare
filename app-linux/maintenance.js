#!/usr/bin/env node
'use strict';
// Independent maintenance helper. Normally started by the Electron main process with ELECTRON_RUN_AS_NODE=1,
// detached from the TS3-launched companion. It survives TS3 exiting and never blocks the Electron UI thread.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  const p = process.argv.find((a) => a.startsWith('--' + name + '='));
  return p ? p.slice(name.length + 3) : fallback;
}
const action = arg('action', '');
const ts3pid = Number(arg('ts3pid', '0')) || 0;
const version = arg('version', '') || 'unknown';
const logFile = arg('log', '');
const isRepair = action === 'repair_install';
const isUninstall = action === 'uninstall_plugin';
if (!isRepair && !isUninstall) process.exit(64);

function log(message) {
  try { if (logFile) fs.appendFileSync(logFile, '[' + new Date().toISOString() + '] [' + action + '] ' + message + '\n', { mode: 0o600 }); } catch (e) { /* ignore */ }
}
function findTool(names) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try { const st = fs.statSync(full); if (st.isFile() && (st.mode & 0o111)) return { name, full }; } catch (e) { /* next */ }
    }
  }
  return null;
}
const dialogTool = findTool(['kdialog', 'zenity', 'xmessage']);
if (!dialogTool) {
  log('未找到 kdialog、zenity 或 xmessage，无法显示维护对话框。请安装 zenity（或 kdialog）后在终端运行对应脚本。');
  process.exit(69);
}
if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
  log('拒绝以 root 身份维护普通用户的插件。');
  process.exit(77);
}
log('开始维护（独立进程） version=' + version);

// Synchronous calls occur only in this disposable maintenance process. stdio is not attached to Electron's main thread.
function run(cmd, args, options = {}) {
  try { return spawnSync(cmd, args, Object.assign({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }, options)); }
  catch (e) { return { error: e, status: null, stdout: '', stderr: '' }; }
}
function info(title, text, isError) {
  const t = String(title);
  if (dialogTool.name === 'kdialog') run(dialogTool.full, ['--title', t, isError ? '--error' : '--msgbox', text]);
  else if (dialogTool.name === 'zenity') run(dialogTool.full, [isError ? '--error' : '--info', '--title=' + t, '--width=560', '--text=' + text]);
  else run(dialogTool.full, ['-center', '-name', 'TS3ScreenShare', '-buttons', '确定:0', t + '\n\n' + text]);
}
function confirm(title, text, yesLabel, noLabel) {
  if (dialogTool.name === 'kdialog') {
    const r = run(dialogTool.full, ['--title', title, '--yesno', text, '--yes-label', yesLabel, '--no-label', noLabel]);
    return r.status === 0;
  }
  if (dialogTool.name === 'zenity') {
    const r = run(dialogTool.full, ['--question', '--title=' + title, '--width=560', '--text=' + text, '--ok-label=' + yesLabel, '--cancel-label=' + noLabel]);
    return r.status === 0;
  }
  const r = run(dialogTool.full, ['-center', '-name', 'TS3ScreenShare', '-buttons', yesLabel + ':0,' + noLabel + ':1', title + '\n\n' + text]);
  return r.status === 0;
}
function ts3Running() {
  if (!(ts3pid > 0)) return false;
  try {
    process.kill(ts3pid, 0);
    try {
      const comm = fs.readFileSync('/proc/' + ts3pid + '/comm', 'utf8').trim();
      return /^ts3client/.test(comm);
    } catch (e) { return false; }
  } catch (e) { return e && e.code === 'EPERM'; }
}
function waitForTs3() {
  while (ts3Running()) {
    const retry = confirm('请退出 TeamSpeak 3',
      isUninstall
        ? '检测到 TeamSpeak 3 仍在运行。\n\n请完全退出 TeamSpeak 3（Connections → Quit，不是只关闭窗口），然后点击“重新检测”。\n本程序不会强制结束 TeamSpeak 3。'
        : '检测到 TeamSpeak 3 仍在运行。\n\n请完全退出 TeamSpeak 3（Connections → Quit，不是只关闭窗口），然后点击“重新检测”。\n为避免替换正在加载的插件，本程序不会强制结束 TeamSpeak 3。',
      '重新检测', '取消');
    if (!retry) { log('用户取消等待 TS3 退出'); return false; }
  }
  return true;
}

try {
  if (isUninstall) {
    const ok = confirm('卸载 TS3 ScreenShare 插件',
      '请先退出 TeamSpeak 3，再确认卸载当前用户的插件。\n\n卸载顺序：\n1. 完全退出 TeamSpeak 3（Connections → Quit）\n2. 继续并在脚本确认框中确认移除当前用户的插件\n3. 可选：在终端运行 sudo apt remove ts3-screenshare\n\n只移除插件时，配置、日志、缓存和旧版本备份都会保留。本程序不会强制结束 TeamSpeak 3。',
      '继续卸载插件…', '取消');
    if (!ok) { log('用户取消卸载插件引导'); process.exit(3); }
  } else {
    const ok = confirm('修复安装 TS3 ScreenShare',
      '修复不会删除配置、日志与备份。\n\n① 重新安装当前用户的 TS3 插件（无需 root，需要先完全退出 TeamSpeak 3）：点击“重新安装插件…”，程序会等待 TS3 退出后调用 ts3-screenshare-install-plugin。\n\n② 如还需重装系统辅助程序，请在终端进入本地 .deb 所在目录后运行：\n\nsudo apt install --reinstall ./ts3-screenshare_' + version + '-1_amd64.deb\n\n重装完成后如插件未自动更新，请重新启动一次本程序。',
      '重新安装插件…', '取消');
    if (!ok) { log('用户取消修复插件'); process.exit(3); }
  }
  if (!waitForTs3()) process.exit(3);
  const script = isRepair ? '/usr/bin/ts3-screenshare-install-plugin' : '/usr/bin/ts3-screenshare-uninstall-plugin';
  if (!fs.existsSync(script)) {
    log('缺少维护脚本 ' + script);
    info('TS3 ScreenShare · 缺少维护脚本',
      '未找到 ' + script + '。\n\n请重新安装 ts3-screenshare 软件包，例如：\nsudo apt install --reinstall ./ts3-screenshare_' + version + '-1_amd64.deb', true);
    process.exit(70);
  }
  log('TS3 已退出，调用 ' + script + ' --gui');
  const res = run(script, ['--gui'], { stdio: 'ignore', timeout: 300000 });
  const code = res.status === null ? '无（超时或被信号终止）' : String(res.status);
  log('维护脚本退出 code=' + code + (res.error ? ' error=' + res.error.message : ''));
  if (res.error || res.status === null) {
    info('TS3 ScreenShare · 维护未完成', '无法完成插件操作（' + code + '）。\n\n请确认已安装 zenity 或 kdialog，并在终端运行：\n' + script + '\n\n日志：' + (logFile || '不可用') + '\n配置文件、日志和已有备份没有被删除。', true);
    process.exit(1);
  }
  if (res.status === 3) { log('用户在脚本确认框取消，未修改文件'); process.exit(3); }
  if (res.status !== 0) {
    info('TS3 ScreenShare · 维护未完成', '脚本退出码 ' + res.status + '。软件会保留最后有效备份；请查看界面中的错误或运行日志：' + (logFile || '不可用') + '\n\n修复：请重新安装本地 .deb 后运行 ' + script + '。', true);
    process.exit(1);
  }
  if (isUninstall) {
    info('TS3 ScreenShare · 插件已卸载',
      '当前用户的 TS3 插件已移除，配置、日志、缓存和旧版本备份均保留，其他插件未受影响。\n\n如需卸载辅助程序和系统文件（可选，不会删除个人配置/日志/备份）：\n\nsudo apt remove ts3-screenshare');
  }
  log('维护完成');
  process.exit(0);
} catch (e) {
  log('维护异常: ' + (e && e.message ? e.message : String(e)));
  try { info('TS3 ScreenShare · 维护异常', '维护流程出现异常。请查看日志：' + (logFile || '不可用') + '\n已有备份与个人配置未被删除。', true); } catch (ee) { /* ignore */ }
  process.exit(1);
}
