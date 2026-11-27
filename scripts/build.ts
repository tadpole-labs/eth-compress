import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BuildOptions, build } from 'esbuild';

const typesDir = 'dist/_types';

// index: fetch wrapper (browser ESM / node CJS). jit-compressor: platform-neutral.
const index: BuildOptions = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  minify: true,
  external: ['node:*'],
};
const compressor: BuildOptions = {
  entryPoints: ['src/jit-compressor.ts'],
  bundle: true,
  minify: true,
  platform: 'neutral',
  target: ['es2020'],
};

await Promise.all([
  build({
    ...index,
    format: 'esm',
    platform: 'browser',
    target: ['chrome80', 'edge80', 'firefox113', 'safari16.4'],
    outfile: 'dist/_esm/index.js',
  }),
  build({
    ...index,
    format: 'cjs',
    platform: 'node',
    target: ['node22.18'],
    outfile: 'dist/_cjs/index.cjs',
  }),
  build({ ...compressor, format: 'esm', outfile: 'dist/_esm/jit-compressor.js' }),
  build({ ...compressor, format: 'cjs', outfile: 'dist/_cjs/jit-compressor.cjs' }),
]);

execFileSync('tsc', ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });

// tsc keeps `./x.ts` specifiers in declarations; published types must point at `.js`.
for (const name of readdirSync(typesDir, { recursive: true }) as string[]) {
  if (!name.endsWith('.d.ts')) continue;
  const file = join(typesDir, name);
  const src = readFileSync(file, 'utf8');
  writeFileSync(file, src.replace(/(['"]\.\.?\/[^'"]*)\.ts(['"])/g, '$1.js$2'));
}

for (const f of ['README.md', 'LICENSE']) copyFileSync(f, join('dist', f));

// Published manifest: drop fields that only matter when developing this repo.
const { scripts, devDependencies, packageManager, engines, ...manifest } = JSON.parse(
  readFileSync('package.json', 'utf8'),
);
manifest.engines = { node: engines.node };
writeFileSync('dist/package.json', JSON.stringify(manifest, null, 2) + '\n');

console.log('Build complete');
