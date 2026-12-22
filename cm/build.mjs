import { build } from 'esbuild';
import { writeFileSync } from 'node:fs';

// 1) 测试用：不包 loader 的 CJS
await build({ entryPoints: ['entry.mjs'], bundle: true, format: 'cjs', platform: 'browser',
  target: 'es2020', outfile: 'dist/entry.cjs', legalComments: 'none' });

// 2) 插件 chunk：包上 __ModuleLoader__ 注册
const result = await build({ entryPoints: ['entry.mjs'], bundle: true, format: 'cjs', platform: 'browser',
  target: 'es2020', write: false, legalComments: 'none', minify: true });
const code = result.outputFiles[0].text;
const wrapped = `window.__ModuleLoader__.load({ id: '@local/my-workbench', chunk: 'client.cm.js', factory(require) {\n`
  + `const module = { exports: {} }; const exports = module.exports;\n`
  + code + `\nreturn module.exports;\n} });\n`;
writeFileSync('dist/client.cm.js', wrapped);
console.log('bundle bytes:', code.length, '| chunk bytes:', wrapped.length);
