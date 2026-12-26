import puppeteer from 'puppeteer-core';
const [w,h]=[Number(process.argv[2]||1440),Number(process.argv[3]||900)];
const b = await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless:'new'});
const p = await b.newPage(); await p.setViewport({width:w,height:h});
await p.goto('http://localhost:4000/',{waitUntil:'networkidle2',timeout:120000});
await p.waitForFunction(()=>document.getElementById('output').innerText.includes('RECORD 1'),{timeout:120000});
await new Promise(r=>setTimeout(r,500));
await p.screenshot({path:`/tmp/home-${w}.png`}); await b.close();
