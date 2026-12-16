const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
let chromium;
try { ({chromium}=require('playwright')); } catch(e) { ({chromium}=require(path.join(__dirname,'..','.tools','webtest','node_modules','playwright-core'))); }
const CHROME=process.env.CHROME_PATH||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
(async()=>{
const browser=await chromium.launch({executablePath:CHROME,headless:true,args:['--no-proxy-server','--autoplay-policy=no-user-gesture-required']});
try{
const page=await browser.newPage({viewport:{width:980,height:670}});
page.setDefaultTimeout(2800);
const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.log(String(e))});
await page.route('**/*',r=>{
const u=new URL(r.request().url()); if(u.origin!=='https://ui.test') return r.abort();
const rel=new URL(r.request().url()).pathname.replace(/^\//,'');
const f=path.join(process.argv[2]||path.join(__dirname,'..','app','wwwroot'),rel);
if(!fs.existsSync(f))return r.fulfill({status:404,body:''});
if(!f.endsWith('app.js'))return r.fulfill({path:f});
return r.fulfill({contentType:'application/javascript',body:fs.readFileSync(f,'utf8').replace('  function init() {','  window.testUI={state,openShareFlow,renderAll,timer:()=>uiTimer}; function init() {')});
});
await page.addInitScript(()=>{
window.chrome.webview={addEventListener(){},postMessage(){}};
window.streams=[];
navigator.mediaDevices.getDisplayMedia=async opts=>{
const c=document.createElement('canvas'); c.width=960;c.height=540;
const g=c.getContext('2d'); g.fillStyle='#0a4365';g.fillRect(0,0,960,540);
g.fillStyle='white';g.font='34px sans-serif';g.fillText('ScreenShare   /   Preview test',220,260);
const s=c.captureStream(15);window.streams.push(s);window.params=opts;
s.getVideoTracks()[0].applyConstraints=async p=>{window.applied=p};
requestAnimationFrame(()=>g.fillRect(0,0,4,4));return s};
});
await page.goto('https://ui.test/index.html');
await page.evaluate(()=>{const u=testUI; u.state.ts3.connections=[{sch:1,channelId:2,status:'connected',serverName:'TeamSpeak',channelName:'测试频道'}];u.state.pipeConnected=true;u.renderAll();u.openShareFlow(false)});
const click=x=>page.click('#'+x);
await click('btn-pick-source');await page.selectOption('#session-preset','hd');await page.fill('#session-rate','3700');await page.fill('#session-fps','25');
await page.waitForFunction(()=>document.querySelector('#preview-video').readyState>=2);await page.screenshot({path:'build/picker-ui.png'});
await click('btn-share-confirm');await page.waitForFunction(()=>document.querySelector('#monitor-video').videoWidth>0);
await page.screenshot({path:'build/share-ui.png'});
assert(await page.evaluate(()=>streams.length===1&&params.video.frameRate.max===15&&applied.width.max===1920&&applied.frameRate.max===25&&testUI.state.share.preset.maxKbps===3700&&document.querySelector('#monitor-video').srcObject===streams[0]));
await click('monitor-toggle');assert(await page.evaluate(()=>!document.querySelector('#monitor-video').srcObject));await click('monitor-toggle');
await click('btn-share-pause');await click('btn-share-pause');
await click('btn-share-switch');await click('btn-pick-source');await click('btn-share-confirm');
assert(await page.evaluate(()=>streams[0].getTracks()[0].readyState==='ended' && document.querySelector('#monitor-video').srcObject===streams[1]));
await click('btn-share-stop');
assert(await page.evaluate(()=>!testUI.timer()&&streams.every(s=>!s.active)&&!document.querySelector('#monitor-video').srcObject));
for(const v of ['quality','network','diag','members','player','about','home'])await page.click('[data-view="'+v+'"]');
assert.deepEqual(errors,[]); console.log('PASS picker, constraints, preview, pause, switch, stop, idle, navigation');
}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
