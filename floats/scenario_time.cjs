// Times public/perf/floats in Chrome and in a Lightpanda binary (CDP).
const path = require('path');
const { spawn } = require('child_process');
const puppeteer = require('puppeteer-core');
const lpBin = process.argv[2];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = async (browser, url) => {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  const t = Date.now();
  await page.goto(url);
  const res = await page.evaluate(() => window.__perf).catch(e => ({ error: String(e) }));
  const ms = Date.now() - t;
  await ctx.close();
  return { ms, res };
};
(async () => {
  const http = spawn('python3', ['-m', 'http.server', '9473', '--bind', '127.0.0.1', '-d', path.join(__dirname, '../public')], { stdio: 'ignore' });
  const lp = spawn(lpBin, ['serve', '--host', '127.0.0.1', '--port', '9474'], { stdio: 'ignore' });
  try {
    await sleep(800);
    const url = 'http://127.0.0.1:9473/perf-floats-phases/';
    const chrome = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome-stable', headless: true, args: ['--no-sandbox'] });
    console.log('chrome', JSON.stringify(await run(chrome, url)));
    await chrome.close();
    const lpb = await puppeteer.connect({ browserWSEndpoint: 'ws://127.0.0.1:9474' });
    console.log('lp', JSON.stringify(await run(lpb, url)));
    await lpb.disconnect();
  } finally { lp.kill(); http.kill(); }
})();
