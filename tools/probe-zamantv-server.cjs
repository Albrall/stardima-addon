// Public-source feasibility only. Never load uploaded HTML/session data or persist signed URLs.
const fs = require('node:fs');
const BASE = 'https://drtoysjo.com/zamantv/';
const report = { schema: 1, checkedAt: new Date().toISOString(), cookiesUsed: false,
  scope: 'Unsigned server requests to original public schedule and source lists; no challenge bypass', requests: [], samples: [] };
async function json(path) {
 const start = Date.now();
 const r = await fetch(new URL(path, BASE), { signal: AbortSignal.timeout(20000), redirect: 'follow', headers: { Accept: 'application/json' } });
 const row = { endpoint: path, status: r.status, contentType: r.headers.get('content-type'), ms: Date.now()-start };
 report.requests.push(row);
 const text = await r.text();
 row.verificationPage = /request is being verified|one moment, please|cf-chl-|just a moment/i.test(text);
 try { const data = JSON.parse(text); row.json = true; return r.ok ? data : null; }
 catch { row.json = false; return null; }
}
async function bytes(raw, relay, offset) {
 const u = new URL(raw, BASE);
 // Only source-returned HTTPS media.php, never arbitrary redirects supplied by an uploaded session.
 if (u.origin !== new URL(BASE).origin || u.pathname !== '/zamantv/media.php' || u.protocol !== 'https:') return { ok:false, reason:'unexpected_source_url' };
 const range = `bytes=${offset}-${offset+4095}`;
 const headers = { Range: range };
 if (relay) headers['X-TV-Range'] = range; // Same range forwarding as site's public Service Worker.
 const controller = new AbortController(); const timer = setTimeout(()=>controller.abort(),20000);
 try {
  const r = await fetch(u, { headers, signal:controller.signal });
  const chunks=[]; let length=0;
  if (r.body) {
   const reader=r.body.getReader();
   try { while(length<4096) { const {done,value}=await reader.read(); if(done)break; const v=value.subarray(0,4096-length);chunks.push(v);length+=v.length; } }
   finally { await reader.cancel().catch(()=>{}); }
  }
  const data=Buffer.concat(chunks.map(c=>Buffer.from(c)));
  const box=data.subarray(4,8).toString();
  const mediaHeader=['ftyp','styp','moof','sidx'].includes(box) || (data[0]===0x1a&&data[1]===0x45&&data[2]===0xdf&&data[3]===0xa3);
  const ct=r.headers.get('content-type')||'';
  const contentRange=r.headers.get('content-range')||'';
  return { status:r.status, contentType:ct, bytes:length, mediaHeader:offset===0?mediaHeader:undefined,
   rangeHonored:r.status===206&&contentRange.startsWith(`bytes ${offset}-${offset+4095}/`),
   ok:r.ok && length>0 && (offset===0?mediaHeader:/^video\//i.test(ct)), relayHeader:relay };
 } finally { clearTimeout(timer); }
}
(async()=>{
 try {
  const guide=await json('live.php');
  report.scheduleAccessible=!!guide&&Number.isFinite(guide.time)&&!!guide.channels;
  {
   if (report.scheduleAccessible) report.channelNames=Object.keys(guide.channels);
   for (const channel of ['spacetoon','spacepower']) {
    const sample={channel,ok:false};report.samples.push(sample);
    const list=await json(`data/local-${channel}.json`);
    if (!list || !Array.isArray(list.videos)) {sample.reason='source_list_unavailable';continue;}
    sample.entries=list.videos.length;
    sample.hasExpiry=Number.isFinite(list.expiresAt);
    if (!report.scheduleAccessible) {sample.reason='schedule_unavailable';continue;}
    const slot=(guide.channels[channel]||[]).find(s=>s.start<=guide.time&&s.end>guide.time);
    if (!slot) {sample.reason='no_current_slot';continue;}
    const item=list.videos.find(v=>v.number===slot.number);
    sample.scheduleMatched=!!item;
    sample.offsetSeconds=Math.max(0,(guide.time-slot.start)/1000);
    sample.remainingSeconds=(slot.end-guide.time)/1000;
    if (!item?.stream) {sample.reason='no_matching_stream';continue;}
    // Secrets remain transient in memory; results never include source URL/id/token.
    sample.initial=await bytes(item.stream,false,0);
    if (!sample.initial.ok) sample.relay=await bytes(item.stream,true,0);
    const working=sample.initial.ok?sample.initial:sample.relay;
    if (!working?.ok) {sample.reason='media_bytes_unavailable';continue;}
    sample.seek=await bytes(item.stream,working.relayHeader,4096);
    const refreshed=await json(`data/local-${channel}.json`);
    const renewed=refreshed?.videos?.find(v=>v.number===slot.number);
    sample.refetchAccessible=!!renewed?.stream;
    if (renewed?.stream) sample.refetchedMedia=await bytes(renewed.stream,working.relayHeader,0);
    sample.ok=sample.seek.ok&&sample.seek.rangeHonored&&!!sample.refetchedMedia?.ok;
    sample.expiryRenewalProven=false; // Immediate refetch does not prove validity after expiration.
   }
  }
  report.accessPassed=report.scheduleAccessible&&report.samples.length===2&&report.samples.every(s=>s.ok);
  report.nextStep=report.accessPassed?'Test source URL expiry, continuous packaging and real client transitions':'Server access not established; do not build or advertise a working live integration';
 }catch(e){report.error=e.name==='TimeoutError'?'network_timeout':e.name;report.accessPassed=false;}
 finally {
  fs.writeFileSync('zamantv-server-report.json',JSON.stringify(report,null,2)+'\n');
  console.log('::notice title=Zaman unsigned server feasibility::'+JSON.stringify(report));
 }
})().catch(()=>{process.exitCode=1;});
