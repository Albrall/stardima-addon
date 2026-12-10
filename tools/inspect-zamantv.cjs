// Read-only diagnostics of the public player. Never emit cookies, query strings or media tokens.
const { chromium } = require('playwright');
const target = process.env.INSPECT_SITE === 'jeel' ? 'https://jeeltayibeentv.live/' : 'https://drtoysjo.com/zamantv/';
const clean = raw => { try { const u = new URL(raw); return u.origin + u.pathname; } catch { return ''; } };
(async () => {
 const browser = await chromium.launch({ headless: true });
 const context = await browser.newContext();
 const page = await context.newPage();
 const requests = [], scripts = [];
 page.on('response', async r => {
  const type = r.request().resourceType(), ct = r.headers()['content-type'] || '';
  if (['media', 'xhr', 'fetch'].includes(type) || /mpegurl|video\//i.test(ct)) requests.push({ url: clean(r.url()), status: r.status(), type, contentType: ct });
  if (type === 'script' && new URL(r.url()).hostname === new URL(target).hostname) {
   try { scripts.push({ url: clean(r.url()), text: await r.text() }); } catch {}
  }
 });
 try {
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
  console.log('::notice title=PAGE::', JSON.stringify({ title: await page.title(), url: clean(page.url()) }));
  console.log('::notice title=VISIBLE_TEXT::', JSON.stringify((await page.locator('body').innerText()).slice(0,4500)));
  console.log('::notice title=BUTTONS::', JSON.stringify(await page.locator('button').evaluateAll(bs => bs.map(b => ({ id:b.id, text:b.innerText.slice(0,80), label:b.getAttribute('aria-label') })))));
  console.log('::notice title=VISIBLE_ACTIONS::', JSON.stringify(await page.locator('button:visible,a:visible,input:visible').evaluateAll(bs=>bs.map(b=>({tag:b.tagName,id:b.id,text:b.innerText?.slice(0,120),type:b.type})))));
  if (process.env.INSPECT_SITE === 'jeel') {
    const preview = page.getByText('شاهد معاينة مجانية', {exact:true});
    if (await preview.isVisible()) {
      await preview.click();
      await page.waitForTimeout(2000);
      console.log('::notice title=PREVIEW_ACTIONS::', JSON.stringify(await page.locator('button:visible').evaluateAll(bs=>bs.map(b=>({id:b.id,text:b.innerText.slice(0,100)})))));
      const station = page.getByRole('button', {name:'سبيس باور',exact:true});
      if (await station.count() === 1 && await station.isVisible()) await station.click();
    }
  }
  const power = page.locator('#tv-btn-power');
  if (await power.count() && await power.isVisible()) await power.click({force:true});
  await page.waitForTimeout(20000);
  async function state(label) {
   console.log('::notice title=STATE '+label+'::', JSON.stringify(await page.locator('video').evaluateAll(vs => vs.map(v=>({id:v.id, source:(()=>{try{let u=new URL(v.currentSrc||v.src);return u.origin+u.pathname}catch{return ''}})(), time:v.currentTime, duration:Number.isFinite(v.duration)?v.duration:null, paused:v.paused, ready:v.readyState, error:v.error?.code})))));
  }
  await state('after-power');
  for (const id of ['btn-spacepower','btn-arteenz','btn-mbc3','btn-spacetoon']) {
   const b = page.locator('#'+id); if (!(await b.count()) || !(await b.isVisible())) continue;
   await b.click({force:true}); await page.waitForTimeout(10000); await state(id);
  }
  console.log('::notice title=NETWORK::', JSON.stringify(requests));
  for (const s of scripts) {
   const terms = ['m3u8','MediaSource','currentTime','fetch(','playlist','schedule','session','token','api/'];
   const counts = Object.fromEntries(terms.map(t=>[t,s.text.split(t).length-1]));
   console.log('::notice title=SCRIPT::',JSON.stringify({url:s.url,bytes:s.text.length,counts}));
   // Only output literal endpoint/file paths, never values assigned to credentials.
   const paths = [...s.text.matchAll(/["'`]((?:\.\/|\/|https:\/\/)[^"'`\s]{1,180})["'`]/g)].map(m=>m[1]).filter(p=>/\.json|\.php|m3u8|\/api\/|playlist|schedule/i.test(p)).map(p=>p.split('?')[0]);
   console.log('::notice title=PUBLIC_PATHS::',JSON.stringify([...new Set(paths)].slice(0,80)));
  }
 } finally { await browser.close(); }
})().catch(e=>{console.error('::error title=Browser diagnostic::'+e.message.replace(/\n/g,' '));process.exitCode=1;});
