import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';

process.chdir(new URL('..', import.meta.url).pathname);
rmSync('dist', { recursive: true, force: true });

const banner = { js: '/*! mat2-js | LGPL-3.0-or-later | based on mat2, copyright 2018 Julien (jvoisin) Voisin | see THIRD-PARTY-LICENSES.txt */' };
const common = {
  bundle: true, minify: true, target: 'es2022', platform: 'browser', legalComments: 'none', banner, metafile: true,
  // PDF.js only uses those when running in Node.js
  external: ['module', 'node:*', 'fs', '@napi-rs/canvas'],
};

const results = await Promise.all([
  // For bundlers
  build({
    ...common, entryPoints: { index: 'src/index.ts' }, format: 'esm', splitting: true, outdir: 'dist', chunkNames: 'chunks/[name]-[hash]',
    define: { __GLOBAL_BUILD__: 'false' },
  }),
  // For <script> tags
  build({
    ...common, entryPoints: { 'mat2.min': 'src/index.ts' }, format: 'iife', globalName: 'Mat2', outdir: 'dist/global',
    define: { __GLOBAL_BUILD__: 'true', 'import.meta.url': '""' },
  }),
  build({
    ...common, entryPoints: { 'pdf-structure': 'src/pdf/structure.ts', 'pdf-flatten': 'src/pdf/flatten.ts' }, format: 'esm', outdir: 'dist/global',
  }),
]);

// Fonts and decoders, to flatten PDF files. QuickJS is only there to run scripts, which are never executed.
for (const folder of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) {
  cpSync(`node_modules/pdfjs-dist/${folder}`, `dist/global/pdfjs/${folder}`, { recursive: true, filter: (path) => !/quickjs/i.test(path) });
}

const packages = new Set(
  results.flatMap((r) => Object.keys(r.metafile.inputs)).map((p) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(p)?.[1]).filter(Boolean),
);
const licenses = [...packages].sort().map((name) => {
  const root = `node_modules/${name}`;
  const { version, license } = JSON.parse(readFileSync(`${root}/package.json`, 'utf8'));
  const text = existsSync(root) && readdirSync(root).find((f) => /^licen[sc]e/i.test(f));
  return `${name} ${version} (${license})\n\n${text ? readFileSync(`${root}/${text}`, 'utf8') : ''}`;
});
for (const target of ['dist', 'dist/global']) writeFileSync(`${target}/THIRD-PARTY-LICENSES.txt`, licenses.join(`\n${'-'.repeat(80)}\n\n`));

execFileSync('npx', ['tsc', '--declaration', '--emitDeclarationOnly'], { stdio: 'inherit' });

for (const { metafile } of results) {
  for (const [path, { bytes }] of Object.entries(metafile.outputs)) console.log(`${(bytes / 1024).toFixed(0).padStart(6)} KB  ${path}`);
}
