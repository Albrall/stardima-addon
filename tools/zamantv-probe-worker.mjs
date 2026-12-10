// Temporary fixed-target diagnostic, not a proxy or add-on. No credentials are embedded.
const BASE = 'https://drtoysjo.com/zamantv/';
const PATHS = ['live.php', 'data/local-spacetoon.json', 'data/local-spacepower.json'];
async function inspect(path, cookie = '') {
 const headers = { Accept: path ? 'application/json' : 'text/html' };
 if (cookie) headers.Cookie = cookie;
 const r = await fetch(BASE + path, { headers, redirect: 'manual', signal: AbortSignal.timeout(18000) });
 const ct = r.headers.get('content-type') || '';
 // Read only a bounded diagnostic response. Never return raw HTML, tokens or media links.
 const reader = r.body?.getReader(); const chunks=[]; let length=0;
 if (reader) try { while (length<262144) { const {done,value}=await reader.read();if(done)break;const v=value.subarray(0,262144-length);chunks.push(v);length+=v.length; } } finally { await reader.cancel().catch(()=>{}); }
 const buf=new Uint8Array(length);let offset=0;for(const c of chunks){buf.set(c,offset);offset+=c.length;}
 const text=new TextDecoder().decode(buf);let data;
 try {data=JSON.parse(text);}catch{}
 const row={endpoint:path||'homepage',status:r.status,contentType:ct,json:data!==undefined,
  verificationPage:/request is being verified|one moment, please|cf-chl-|just a moment/i.test(text),
  redirected:r.status>=300&&r.status<400,
  validSchedule:!!path&&path==='live.php'&&r.ok&&Number.isFinite(data?.time)&&!!data?.channels,
  validSourceList:path.startsWith('data/')&&r.ok&&Array.isArray(data?.videos)};
 // Session values are transient, only forwarded back to the same fixed origin.
 const cookies = typeof r.headers.getSetCookie==='function'?r.headers.getSetCookie():[];
 const ordinary=cookies.filter(c=>!/^\s*(?:cf_clearance|__cf_bm)=/i.test(c)).map(c=>c.split(';')[0]).filter(c=>/^[^=\s]+=[^;\r\n]*$/.test(c));
 return {row,cookie:ordinary.join('; ')};
}
export default {async fetch(request) {
 const url=new URL(request.url);
 if(url.pathname!=='/probe'||request.method!=='GET')return new Response('Not found',{status:404});
 const report={environment:'Cloudflare Workers',cookiesFromUser:false,direct:[],freshVisit:{},limitations:['Access checks only, not video bytes or continuous playback. No challenge solving.']};
 try {
  for(const path of PATHS) {try{report.direct.push((await inspect(path)).row);}catch(e){report.direct.push({endpoint:path,error:e.name});}}
  const home=await inspect('');report.freshVisit.homepage=home.row;report.freshVisit.ordinaryCookieReceived=!!home.cookie;
  report.freshVisit.requests=[];
  if(home.row.status===200&&!home.row.verificationPage) {
   for(const path of PATHS){try{report.freshVisit.requests.push((await inspect(path,home.cookie)).row);}catch(e){report.freshVisit.requests.push({endpoint:path,error:e.name});}}
  }else report.freshVisit.skipped='Homepage did not allow an ordinary unchallenged visit';
  const pass=rows=>rows.length===3&&rows.every(r=>r.validSchedule||r.validSourceList);
  report.accessPassed=pass(report.direct)||pass(report.freshVisit.requests);
 }catch(e){report.error=e.name;report.accessPassed=false;}
 return Response.json(report,{headers:{'Cache-Control':'no-store'}});
}};
