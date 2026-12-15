// Shared helpers for the perf pages: a base theme (injected first in
// <head>), a deterministic RNG, a generated document (body > main >
// section* > h2 + ul > li.item > a + span), and a stylesheet with the
// selectors badly built sites ship.
window.__perf = new Promise(r => window.__resolve = r);

// The base every page ships before its own rules (Bootstrap's reboot,
// a token layer, a few utilities): box-sizing, a 62.5% root with the body
// set by the font shorthand, rem/em/vw sizes, line-height, colors through
// var(). Injected first in <head> so a scenario's own rules win, and so no
// scenario runs with a group's "no rule sets this" shortcut that real sites
// never get (a page without font-size rules skips the font-size cascade).
const BASE_THEME = `
:root { --fs-base: 1.6rem; --lh-base: 1.5; --text: #212529; --muted: #6c757d; --link: #0d6efd; --border: #dee2e6; --space: .4rem; }
*, ::before, ::after { box-sizing: border-box; }
html { font-size: 62.5%; -webkit-text-size-adjust: 100%; }
body { margin: 0; font: 400 var(--fs-base)/var(--lh-base) system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--text); background-color: #fff; }
h1, h2, h3, h4, h5, h6 { margin-top: 0; margin-bottom: .5rem; font-weight: 500; line-height: 1.2; }
h1 { font-size: calc(2.2rem + 1.5vw); }
h2 { font-size: calc(2rem + .9vw); }
h3 { font-size: calc(1.8rem + .6vw); }
h4 { font-size: calc(1.6rem + .3vw); }
h5 { font-size: 1.8rem; }
h6 { font-size: 1.6rem; }
p { margin-top: 0; margin-bottom: 1rem; }
ol, ul { padding-left: 2rem; margin-top: 0; margin-bottom: 1rem; }
ul ul, ol ol { margin-bottom: 0; }
b, strong { font-weight: bolder; }
small { font-size: .875em; }
sub, sup { font-size: .75em; line-height: 0; position: relative; vertical-align: baseline; }
a { color: var(--link); text-decoration: underline; }
a:hover { color: #0a58ca; }
code, kbd, pre, samp { font-family: SFMono-Regular, Menlo, Consolas, monospace; font-size: 1em; }
pre { display: block; margin-top: 0; margin-bottom: 1rem; overflow: auto; font-size: .875em; }
code { font-size: .875em; word-wrap: break-word; }
img, svg { vertical-align: middle; }
table { caption-side: bottom; border-collapse: collapse; }
th { text-align: inherit; }
label { display: inline-block; }
button, input, select, textarea { margin: 0; font-family: inherit; font-size: inherit; line-height: inherit; }
button, select { text-transform: none; }
button:not(:disabled) { cursor: pointer; }
textarea { resize: vertical; }
[hidden] { display: none !important; }
.visually-hidden { position: absolute !important; width: 1px !important; height: 1px !important; padding: 0 !important; margin: -1px !important; overflow: hidden !important; white-space: nowrap !important; }
.text-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.text-nowrap { white-space: nowrap !important; }
.text-muted { color: var(--muted) !important; }
.small { font-size: .875em; }
.fs-1 { font-size: calc(1.375rem + 1.5vw) !important; } .fs-2 { font-size: calc(1.325rem + .9vw) !important; }
.fs-3 { font-size: calc(1.3rem + .6vw) !important; } .fs-4 { font-size: calc(1.275rem + .3vw) !important; }
.fs-5 { font-size: 1.25rem !important; } .fs-6 { font-size: 1rem !important; }
.lh-1 { line-height: 1 !important; } .lh-sm { line-height: 1.25 !important; } .lh-lg { line-height: 2 !important; }
.mt-0 { margin-top: 0 !important; } .mb-0 { margin-bottom: 0 !important; }
.p-1 { padding: var(--space) !important; } .p-2 { padding: calc(var(--space) * 2) !important; }
.border { border: 1px solid var(--border) !important; }
.rounded { border-radius: .375rem !important; }
`;
{
  const base = document.createElement('style');
  base.textContent = BASE_THEME;
  document.head.prepend(base);
}

let seed = 12345;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

function buildDocument(target) {
  const main = document.createElement('main');
  document.body.appendChild(main);
  const sections = [];
  let count = 0;
  while (count < target) {
    const sec = document.createElement('section');
    sec.className = 'sec c' + (sections.length % 200);
    const h = document.createElement('h2');
    h.textContent = 'Section ' + sections.length;
    const ul = document.createElement('ul');
    if (sections.length % 3 === 0) ul.className = 'row';
    for (let i = 0; i < 25; i++) {
      const li = document.createElement('li');
      li.className = 'item';
      li.innerHTML = '<a href="#">link ' + i + '</a><span>text</span>';
      ul.appendChild(li);
    }
    sec.append(h, ul);
    main.appendChild(sec);
    sections.push(sec);
    count += 3 + 25 * 3;
  }
  return { main, sections };
}

// `wild` = number of 4-rule groups of expensive selectors. Their [class*=]
// values repeat, as on real sites: few distinct ones, used many times
// (GitHub 44, CNN 10, Tailwind Typography's not-prose over a thousand times).
function addStylesheet(wild, extra = '') {
  let css = '.row{display:flex}.card{width:300px}.hidden{display:none}.wide{width:100%}\n';
  for (let i = 0; i < 200; i++) {
    css += `.c${i} > .item:not(.x${i}) span{color:red}\n.sec .c${i}{margin:1px}\n`;
  }
  for (let i = 0; i < wild; i++) {
    css += `main section ul li a[href*="${i}"]{padding:1px}\n`;
    css += `[class*="c${i % 40}"] li:nth-child(${(i % 25) + 1}) > span{height:${i % 7}px}\n`;
    css += `.sec ~ .sec .item + .item *:not(.x${i}){margin-top:0}\n`;
    css += `div div div .c${i} *{border:0}\n`;
  }
  const style = document.createElement('style');
  style.textContent = css + extra;
  document.head.appendChild(style);
  return style;
}

// Run fn(i) for i in [0, n), one per task, then resolve.
function eachTask(n, fn) {
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      if (i === n) return resolve();
      fn(i++);
      setTimeout(tick, 0);
    };
    tick();
  });
}

const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));
