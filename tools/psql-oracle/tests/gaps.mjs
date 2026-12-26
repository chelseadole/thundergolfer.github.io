import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:'new'});
const p = await b.newPage(); await p.setViewport({width:Number(process.argv[2]||1440),height:900});
await p.goto('http://localhost:4000/',{waitUntil:'networkidle2',timeout:120000});
await new Promise(r=>setTimeout(r,1500));
console.log(JSON.stringify(await p.evaluate(()=>{
  const r = (sel)=>{const e=document.querySelector(sel); const b=e.getBoundingClientRect(); return [Math.round(b.top),Math.round(b.bottom)];};
  // tight box of the h1's glyphs via a Range
  const h1=document.querySelector('h1'); const rg=document.createRange(); rg.selectNodeContents(h1); const t=rg.getBoundingClientRect();
  const links=[...document.querySelectorAll('#main-menu a')].map(a=>a.getBoundingClientRect()).filter(b=>b.height>0); return {navText:Math.round(Math.max(...links.map(b=>b.bottom))), nav:r('#main-menu'), h1box:r('h1'), h1text:[Math.round(t.top),Math.round(t.bottom)], term:r('.psql-window')};
})));
await p.screenshot({path:'/tmp/gaps.png'}); await b.close();
