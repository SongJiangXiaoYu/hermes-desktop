import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'packages', 'ui', 'src', 'assets', 'fonts');
const cssPath = join(dir, 'fonts.css');

if (!existsSync(cssPath)) {
  console.error('[fail] fonts.css 不存在');
  process.exit(1);
}

const css = readFileSync(cssPath, 'utf8');
if (/https?:\/\//.test(css)) {
  console.error('[fail] fonts.css 含外部 URL,违反"运行时零外部请求"');
  process.exit(1);
}

const urls = [...css.matchAll(/url\('([^']+)'\)/g)].map((m) => m[1]);
let bad = 0;
for (const u of urls) {
  const p = join(dir, u.replace('./', ''));
  if (!existsSync(p)) {
    console.error('[fail] CSS 引用了不存在的文件: ' + u);
    bad++;
  }
}

const files = readdirSync(dir).filter((f) => f.endsWith('.woff2'));
console.log('[ok] ' + files.length + ' 个 woff2,' + urls.length + ' 条 @font-face 引用');

if (bad > 0) process.exit(1);
console.log('[done] 字体本地化校验通过');