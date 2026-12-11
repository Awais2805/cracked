#!/usr/bin/env node
// Bundle src/cli.ts into a single ESM file: dist/cracked.mjs
import { build } from 'esbuild';
import { chmodSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const outfile = path.join(root, 'dist', 'cracked.mjs');

const banner = [
  '#!/usr/bin/env node',
  "import { createRequire as __crackedCreateRequire } from 'module';",
  'const require = __crackedCreateRequire(import.meta.url);',
].join('\n');

const stubDevtools = {
  name: 'stub-react-devtools-core',
  setup(b) {
    b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'cracked-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'cracked-stub' }, () => ({
      contents: 'export default { connectToDevTools() {} };',
      loader: 'js',
    }));
  },
};

try {
  const result = await build({
    absWorkingDir: root,
    entryPoints: [path.join(root, 'src', 'cli.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    banner: { js: banner },
    define: {
      __CRACKED_VERSION__: JSON.stringify(pkg.version),
      'process.env.DEV': '"false"',
    },
    jsx: 'automatic',
    loader: { '.tsx': 'tsx', '.ts': 'ts' },
    // ink only loads its devtools bridge when DEV=true, but that module imports the optional
    // react-devtools-core package statically; bundle a no-op stand-in instead
    plugins: [stubDevtools],
    minify: false,
    sourcemap: 'linked',
    legalComments: 'none',
    logLevel: 'warning',
    metafile: true,
  });
  chmodSync(outfile, 0o755);
  const bytes = result.metafile.outputs[path.relative(root, outfile)]?.bytes ?? 0;
  console.log(`built ${path.relative(root, outfile)} (${(bytes / 1024).toFixed(0)} KiB, v${pkg.version})`);
} catch (err) {
  // esbuild has already printed the diagnostics
  if (!err?.errors) console.error(err);
  process.exit(1);
}
