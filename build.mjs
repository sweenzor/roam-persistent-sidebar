// Builds extension.js at the repository root, next to README.md and CHANGELOG.md. It is committed, so
// Roam Depot's developer mode can load the repository by URL (see README "Development").
import * as esbuild from 'esbuild';
import fs from 'node:fs';

await esbuild.build({
  entryPoints: ['src/index.js'], bundle: true, minify: false, target: 'es2022', legalComments: 'none',
  format: 'esm', outfile: 'extension.js', logLevel: 'warning',
});
console.log('built extension.js', fs.statSync('extension.js').size, 'bytes');
