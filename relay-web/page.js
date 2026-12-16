'use strict';
const byId = id => document.getElementById(id);
const inviteKey = new URLSearchParams(location.hash.slice(1)).get('watch');
const updateLocalAddress = address => window.chrome?.webview?.postMessage(address);
const video = byId('video');
const status = message => { byId('status').textContent = message; };
const show = (id, value) => { byId(id).hidden = !value; };
let room, stream, session;
const fitButton = byId('fit');
function fitWindow(enabled) {
  document.body.classList.toggle('fit',enabled && !video.hidden);
  fitButton.textContent = document.body.classList.contains('fit') ? '还原窗口' : '铺满窗口';
}
function displayVideo(visible) {
  show('video',visible);
  show('fit',visible);
  fitWindow(visible && !!inviteKey);
}
fitButton.onclick = () => fitWindow(!document.body.classList.contains('fit'));
video.ondblclick = e => { e.preventDefault(); fitButton.click(); };
document.addEventListener('keydown',e=>{ if(e.key==='Escape')fitWindow(false); });

async function request(action, body = {}) {
  const res = await fetch('/ts-share/api/' + action, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)
  });
  if (res.status === 401 || res.status === 403 && action === 'create'){
    show('login',true);
    throw new Error('请先登录网站管理员账号，再返回此页。');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '连接失败，请稍后重试。');
  return data;
}

async function stop() {
  updateLocalAddress('');
  const current=session; session=null;
  stream?.getTracks().forEach(track=>track.stop());
  stream=null;
  await room?.disconnect();
  room=null;
  video.srcObject=null;
  displayVideo(false);show('invite',false);show('stop',false);show('start',true);
  if(current) await request('stop',current).catch(()=>{});
}

byId('start').onclick = async () => {
  byId('start').disabled=true;
  show('login',false);
  try{
    if(!navigator.mediaDevices?.getDisplayMedia)throw new Error('请在支持屏幕捕获的桌面浏览器中打开。');
    stream=await navigator.mediaDevices.getDisplayMedia({video:{width:{ideal:1280,max:1280},height:{ideal:720,max:720},frameRate:{ideal:15,max:15}},audio:false});
    const track=stream.getVideoTracks()[0];
    session=await request('create');
    if(track.readyState!=='live')throw new Error('屏幕选择已结束。');
    room=new LivekitClient.Room({adaptiveStream:false,dynacast:false});
    await room.connect(session.url, session.token);
    await room.localParticipant.publishTrack(track,{source:LivekitClient.Track.Source.ScreenShare,
      simulcast:false,screenShareEncoding:{maxBitrate:650000,maxFramerate:15}});
    track.addEventListener('ended',()=>{void stop();status('共享已结束。');},{once:true});
    video.srcObject=stream;
    byId('address').value=location.origin+'/ts-share/#watch='+session.invite;
    updateLocalAddress(byId('address').value);
    displayVideo(true);show('invite',true);show('stop',true);show('start',false);
    status('正在转发。最多四位观看者。');
  }catch(e){await stop();status(e.message);}
  finally{byId('start').disabled=false;}
};
byId('stop').onclick = async () => {await stop();status('共享已结束。');};
byId('copy').onclick = async () => {
  const input=byId('address');
  try{await navigator.clipboard.writeText(input.value);status('已复制观看地址。');}
  catch{input.select();status('观看地址已选中，可手动复制。');}
};
byId('join').onclick=async () => {
  byId('join').disabled=true;
  try{
    const ticket=await request('join',{invite:inviteKey});
    room=new LivekitClient.Room();
    room.on(LivekitClient.RoomEvent.TrackSubscribed,(track)=>{
      if(track.kind!=='video')return;
      track.attach(video);displayVideo(true);show('join',false);status('正在观看。');
    });
    room.on(LivekitClient.RoomEvent.Disconnected,()=>{
      displayVideo(false);show('join',true);status('共享已结束或连接已断开。');byId('join').disabled=false;
    });
    await room.connect(ticket.url,ticket.token);
    if(video.hidden)status('已加入，等待画面。');
  }catch(e){await room?.disconnect();displayVideo(false);show('join',true);status(e.message);byId('join').disabled=false;}
};
if(inviteKey){
  byId('title').textContent='观看共享';
  show('start',false);
  if (/^[A-Za-z0-9_-]{32}$/.test(inviteKey)) {
    status('正在加入投屏，语音继续使用 TS3。');
    show('join',true);
    byId('join').textContent='重新加入';
    byId('join').click();
  } else status('观看地址无效，请向共享者获取新链接。');
}


addEventListener('pagehide',()=>{if(session)void fetch('/ts-share/api/stop',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(session),keepalive:true}).catch(()=>{});});
