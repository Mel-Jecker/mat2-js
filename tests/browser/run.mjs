/** Uses the actual builds in actual browsers, and compares the results with the ones from Node.js. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { clean } from '../../dist/index.js';

const ROOT = new URL('../..', import.meta.url).pathname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const requested = new Set();
const server = createServer((request, response) => {
  const path = decodeURIComponent(request.url.split('?')[0]);
  requested.add(path);
  if (path === '/esm.html' || path === '/global.html') {
    response.setHeader('Content-Type', 'text/html');
    response.end(path === '/esm.html'
      ? '<!doctype html><script type="module">import * as Mat2 from "/dist/index.js"; window.Mat2 = Mat2;</script>'
      : '<!doctype html><script src="/dist/global/mat2.min.js"></script>');
    return;
  }
  const file = join(ROOT, normalize(path));
  try {
    if (!file.startsWith(ROOT) || !statSync(file).isFile()) throw new Error('nope');
    response.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    response.end(readFileSync(file));
  } catch {
    response.statusCode = 404;
    response.end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// Only those that can be cleaned, and whose result is always the same
const fixtures = {};
for (const name of readdirSync(join(ROOT, 'tests/data'))) {
  if (/corrupted|malformed|broken|no_content|embedded|weird\.svg|\.epub$/.test(name)) continue;
  const { file } = await clean(new File([readFileSync(join(ROOT, 'tests/data', name))], name));
  fixtures[name] = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
}

const failures = [];
const check = (label, condition, detail = '') => {
  console.log(`${condition ? 'ok  ' : 'FAIL'} ${label}${condition ? '' : ` ${detail}`}`);
  if (!condition) failures.push(label);
};

async function run(type) {
  const browser = await type.launch();
  try {
    for (const build of ['esm', 'global']) {
      const label = `${type.name()} ${build}:`;
      const page = await browser.newPage();
      page.on('pageerror', (error) => check(`${label} no error in the page`, false, error.message));
      await page.goto(`${origin}/${build}.html`);
      await page.waitForFunction(() => window.Mat2);

      const results = await page.evaluate(async (names) => {
        const out = {};
        for (const name of names) {
          try {
            const input = new File([await (await fetch(`/tests/data/${name}`)).blob()], name);
            const { file } = await window.Mat2.clean(input);
            const { metadata } = await window.Mat2.inspect(file);
            const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
            out[name] = { hash: Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join(''), left: Object.keys(metadata) };
          } catch (error) {
            out[name] = { error: String(error?.stack ?? error) };
          }
        }
        return out;
      }, Object.keys(fixtures));
      const wrong = Object.entries(results).filter(([name, r]) => r.hash !== fixtures[name] || r.left.length);
      check(`${label} ${Object.keys(fixtures).length} files cleaned like in Node.js`, !wrong.length, JSON.stringify(wrong));

      const inWorker = await page.evaluate(async (esm) => {
        const code = esm
          ? `import * as Mat2 from "${location.origin}/dist/index.js"; self.Mat2 = Mat2; postMessage("ready");`
          : `importScripts("${location.origin}/dist/global/mat2.min.js"); Mat2.configure({ baseUrl: "${location.origin}/dist/global" }); postMessage("ready");`;
        const worker = new Worker(URL.createObjectURL(new Blob([`${code}
          onmessage = async ({ data }) => {
            try { const { file } = await Mat2.clean(data); postMessage(Object.keys((await Mat2.inspect(file)).metadata).join()); }
            catch (error) { postMessage(String(error)); }
          };`], { type: 'text/javascript' })), { type: esm ? 'module' : 'classic' });
        const next = () => new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.onerror = (e) => resolve(e.message || 'error'); });
        const out = [await next()];
        for (const name of ['dirty.docx', 'dirty.pdf', 'dirty.mov']) {
          const input = new File([await (await fetch(`/tests/data/${name}`)).blob()], name);
          const answer = next();
          worker.postMessage(input);
          out.push(await answer);
        }
        worker.terminate();
        return out;
      }, build === 'esm');
      check(`${label} works in a worker`, inWorker.join('|') === 'ready|||', JSON.stringify(inWorker));

      const sizes = await page.evaluate(async (names) => {
        const out = {};
        for (const name of names) {
          const { file } = await window.Mat2.clean(new File([await (await fetch(`/tests/data/${name}`)).blob()], name));
          const image = new Image();
          image.src = URL.createObjectURL(file);
          await image.decode();
          out[name] = `${image.naturalWidth}x${image.naturalHeight}`;
        }
        return out;
      }, ['rotated.jpg', 'dirty.jpg', 'dirty.png', 'dirty.gif', 'dirty.svg', 'dirty.webp', 'dirty.bmp']);
      check(`${label} images are displayed, and rotated`, sizes['rotated.jpg'] === '120x160', JSON.stringify(sizes));

      const flattened = await page.evaluate(async () => {
        const input = new File([await (await fetch('/tests/data/dirty.pdf')).blob()], 'dirty.pdf');
        const { file } = await window.Mat2.clean(input, { pdfMode: 'flatten' });
        const { metadata } = await window.Mat2.inspect(file);
        const reader = new FileReader();
        await new Promise((resolve) => { reader.onload = resolve; reader.readAsDataURL(file); });
        return { left: Object.keys(metadata), data: reader.result.split(',')[1] };
      });
      check(`${label} flattened PDF has no metadata`, !flattened.left.length, flattened.left.join());
      comparePdf(label, Buffer.from(flattened.data, 'base64'));

      const error = await page.evaluate(async () => {
        window.Mat2.configure({ baseUrl: '/nowhere' });
        const input = new File([await (await fetch('/tests/data/dirty.pdf')).blob()], 'dirty.pdf');
        return window.Mat2.clean(input, { pdfMode: 'flatten' }).then(() => 'none', (e) => e instanceof window.Mat2.Mat2Error ? e.code : String(e));
      });
      check(`${label} missing files are reported`, error === 'cleaning-failed', error);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

/** Average brightness of blocks of 48x48 pixels, for each page. Pixels can't be compared, since fonts aren't rendered in the same way. */
function density(path) {
  const data = spawnSync('pdftoppm', ['-r', '144', '-gray', path], { maxBuffer: 1e9 }).stdout; // the resolution of flattened documents
  const pages = [];
  for (let at = 0; at < data.length;) {
    const [header, width, height] = /^P5\s(\d+) (\d+)\s255\s/.exec(data.toString('latin1', at, at + 30));
    at += header.length;
    const blocks = new Array(Math.ceil(width / 48) * Math.ceil(height / 48)).fill(0);
    for (let i = 0; i < width * height; i++) {
      blocks[Math.floor(i / width / 48) * Math.ceil(width / 48) + Math.floor((i % width) / 48)] += data[at + i] / 2304;
    }
    pages.push(blocks);
    at += width * height;
  }
  return pages;
}

/** The biggest difference between two blocks, out of 255. */
function distance(a, b) {
  const pages = Math.min(a.length, b.length);
  let max = 0;
  for (let i = 0; i < pages; i++) a[i].forEach((x, j) => (max = Math.max(max, Math.abs(x - b[i][j]))));
  return max;
}

/** The flattened document has to look like the original one. */
function comparePdf(label, data) {
  const dir = mkdtempSync(join(tmpdir(), 'mat2-'));
  try {
    writeFileSync(join(dir, 'flat.pdf'), data);
    const text = spawnSync('pdftotext', [join(dir, 'flat.pdf'), '-']);
    if (text.error) return console.log(`skip ${label} rendering, since poppler isn't available`);
    check(`${label} flattened PDF has no text`, !text.stdout.toString().trim());
    const original = density(join(ROOT, 'tests/data/dirty.pdf'));
    const flat = density(join(dir, 'flat.pdf'));
    // Text is a bit bolder in browsers, but a missing word or picture makes a much bigger difference.
    const difference = distance(original, flat);
    const control = distance(original.slice(1), flat);
    check(`${label} flattened PDF looks like the original`, original.length === flat.length && difference < 20 && control > 40, `${difference} ${control}`);
  } finally {
    rmSync(dir, { recursive: true });
  }
  return undefined;
}

const only = process.argv.slice(2);
const outcomes = await Promise.allSettled([chromium, firefox, webkit].filter((t) => !only.length || only.includes(t.name())).map(run));
for (const { reason } of outcomes) if (reason) failures.push(reason) && console.error(reason);
server.close();
console.log(failures.length ? `${failures.length} failure(s)` : 'Everything is fine');
process.exit(failures.length ? 1 : 0);
