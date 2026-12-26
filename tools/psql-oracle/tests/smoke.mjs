import puppeteer from 'puppeteer-core';
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:'new'});
const p = await b.newPage(); await p.setViewport({width:1100,height:1000});
const errs=[]; p.on('pageerror',e=>errs.push(e.message)); p.on('console',m=>m.type()==='error'&&errs.push(m.text()));
await p.goto('http://localhost:4000/',{waitUntil:'networkidle2',timeout:120000});
await p.waitForFunction(()=>document.getElementById('output').innerText.includes('Type "help"'),{timeout:120000});
for (const q of ['\\dt','SELECT * FROM recorded_talks;','SELECT nope;','\\d positions','BEGIN;','SELECT 1/0;','ROLLBACK;','INSERT INTO talks DEFAULT VALUES;']) {
  await p.type('#command-input', q); await p.keyboard.press('Enter');
  await p.waitForFunction(()=>document.getElementById('input-line').style.display!=='none',{timeout:30000});
}
console.log(await p.$eval('#output',e=>e.innerText));
console.log('ERRORS:', errs.join(' | ') || 'none');
await p.screenshot({path:'/tmp/smoke.png'}); await b.close();
