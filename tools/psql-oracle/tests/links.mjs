import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:'new'});
const p = await b.newPage(); await p.setViewport({width:1440,height:900});
const errs=[]; p.on('pageerror',e=>errs.push(e.message));
await p.goto('http://localhost:4000/',{waitUntil:'networkidle2',timeout:120000});
await p.waitForFunction(()=>document.getElementById('output').innerText.includes('RECORD 1'),{timeout:120000});
console.log(await p.$$eval('#output a', as => as.map(a => a.textContent + ' -> ' + a.href)));
console.log('errors:', errs.join('|')||'none'); await b.close();
