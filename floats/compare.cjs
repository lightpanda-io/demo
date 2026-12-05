// Chrome vs Lightpanda: getBoundingClientRect of every [id] element in each case.
// usage: node compare.js [LP_BIN] [filter]
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');

const HTTP_PORT = 9471, LP_PORT = 9472;
const lpBin = process.argv[2] || path.resolve(__dirname, '../../browser2/zig-out/bin/lightpanda');
const filter = process.argv[3] || '';
const fs = require('fs');
const cases = fs.readdirSync(path.join(__dirname, 'cases')).filter(f => f.endsWith('.html') && f.includes(filter)).sort();

const sleep = ms => new Promise(r => setTimeout(r, ms));
const measure = () => [...document.querySelectorAll('[id]')].map(e => {
  const r = e.getBoundingClientRect();
  return [e.id, Math.round(r.x * 100) / 100, Math.round(r.y * 100) / 100, Math.round(r.width * 100) / 100, Math.round(r.height * 100) / 100];
});

(async () => {
  const http = spawn('python3', ['-m', 'http.server', String(HTTP_PORT), '--bind', '127.0.0.1', '-d', path.join(__dirname, 'cases')], { stdio: 'ignore' });
  const lp = spawn(lpBin, ['serve', '--host', '127.0.0.1', '--port', String(LP_PORT)], { stdio: 'ignore' });
  try {
    await sleep(800);
    const chrome = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true, args: ['--no-sandbox'] });
    const lpb = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${LP_PORT}` });
    let total = 0, bad = 0;
    for (const c of cases) {
      const url = `http://127.0.0.1:${HTTP_PORT}/${c}`;
      const cp = await chrome.newPage();
      await cp.setViewport({ width: 800, height: 600 });
      await cp.goto(url);
      const want = await cp.evaluate(measure);
      await cp.close();
      const ctx = await lpb.createBrowserContext();
      const lpPage = await ctx.newPage();
      await lpPage.goto(url);
      const got = await lpPage.evaluate(measure);
      await ctx.close();
      const lines = [];
      for (const w of want) {
        total++;
        const g = got.find(x => x[0] === w[0]);
        const same = g && w.slice(1).every((v, i) => Math.abs(v - g[i + 1]) < 0.5);
        if (!same) { bad++; lines.push(`  ${w[0].padEnd(7)} chrome ${w.slice(1).join(',').padEnd(22)} lp ${g ? g.slice(1).join(',') : 'missing'}`); }
      }
      console.log(`${lines.length ? 'DIFF' : 'ok  '} ${c}`);
      for (const l of lines) console.log(l);
    }
    console.log(`\n${total - bad}/${total} boxes match`);
    await chrome.close();
    await lpb.disconnect();
  } finally {
    lp.kill(); http.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
