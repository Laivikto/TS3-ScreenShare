import {readFileSync} from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import {webcrypto} from "node:crypto";

// Execute the actual share confirmation path without capturing a real screen.
const src = readFileSync(process.argv[2] || "app/wwwroot/app.js","utf8");
const netCore = readFileSync(process.argv[3] || "app/wwwroot/net-core.js","utf8");
const init = src.lastIndexOf("  if (document.readyState");
assert.ok(init > 0);
const messages = [], calls = [];
const context = {
  crypto:webcrypto, AbortController, setTimeout, clearTimeout,
  window:{chrome:{webview:{postMessage:m=>messages.push(JSON.parse(m))}}},
  fetch:async url=>{calls.push(url);throw Error("Failed to fetch")},
  WebSocket:class {constructor(url){calls.push(url);throw Error("offline")}}
};
vm.runInNewContext(netCore, context);
context.window.NetCore = context.NetCore;
vm.runInNewContext(src.slice(0,init) + `
  sessionPreset = () => getPreset();
  applyVideoConstraints = async () => {};
  bindShareTrackHandlers = closeShareModalSilent = showView = toast = renderAll = () => {};
  state.ts3.connections = [{sch:1,channelId:2,status:'connected'}];
  state.source = {label:'test',stream:{},videoTrack:{}};
  globalThis.start = startNewShareConfirm;
})();`, context);
await context.start();
assert.deepEqual(calls, []);
assert.ok(messages.some(({message:m})=>m?.type==='share_state' && m.state==='active' && m.sigMode==='ts3'));
console.log("PASS default share start: TS3 active, zero HTTP/WS calls");
