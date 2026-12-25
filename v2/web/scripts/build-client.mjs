// Builds the desk into dist/public: src/client/main.tsx and its styles and fonts become hashed files
// under /assets, the page points at them, and the map's data goes to /geo. Nothing loads from
// another host.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src/client');
const out = join(root, 'dist/public');
const require = createRequire(import.meta.url);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, 'geo'), { recursive: true });

const { metafile } = await build({
  entryPoints: [join(src, 'main.tsx')],
  outdir: join(out, 'assets'),
  entryNames: '[name]-[hash]',
  assetNames: '[name]-[hash]',
  loader: { '.woff2': 'file' },
  tsconfig: join(src, 'tsconfig.json'),
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
});

const files = Object.keys(metafile.outputs).map((f) => `/${relative(out, join(process.cwd(), f))}`);
const the = (test) => files.find((f) => test.test(f));
const js = the(/main-\w+\.js$/);
const css = the(/main-\w+\.css$/);
const font = the(/geist-latin-wght-normal/);
const tags = [
  `<link rel="preload" href="${font}" as="font" type="font/woff2" crossorigin>`,
  `<link rel="stylesheet" href="${css}">`,
  `<script type="module" src="${js}"></script>`,
];
writeFileSync(join(out, 'index.html'), readFileSync(join(src, 'index.html'), 'utf8').replace('<!--assets-->', tags.join('\n')));

// Natural Earth countries (public domain), without the names and the merged land the desk does not read
for (const detail of [110, 50]) {
  const world = JSON.parse(readFileSync(require.resolve(`world-atlas/countries-${detail}m.json`), 'utf8'));
  delete world.objects.land;
  for (const g of world.objects.countries.geometries) delete g.properties;
  writeFileSync(join(out, `geo/world-${detail}m.json`), JSON.stringify(world));
}
copyFileSync(join(src, 'geo/places.json'), join(out, 'geo/places.json'));
for (const f of ['_headers', 'icon.svg', 'manifest.webmanifest']) copyFileSync(join(src, f), join(out, f));

for (const f of [js, css]) console.log(`${basename(f)} ${kib(statSync(join(out, f)).size)} (${kib(gzipSync(readFileSync(join(out, f))).length)} gzipped)`);
function kib(n) {
  return `${(n / 1024).toFixed(0)} KiB`;
}
