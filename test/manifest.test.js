import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const scripts = manifest.content_scripts[0].js;

test('content_scripts 的顺序：line-style、pace-core、legend、pace、content', () => {
  assert.deepEqual(scripts, [
    'src/content/line-style.js',
    'src/content/pace-core.js',
    'src/content/legend.js',
    'src/content/pace.js',
    'src/content/content.js',
  ]);
  for (const f of [...scripts, ...manifest.content_scripts[0].css]) assert.ok(existsSync(new URL(f, ROOT)), f);
});

test('每个内容脚本用到的全局对象，提供它的脚本都排在它前面', () => {
  const provider = {
    DraLineStyle: 'src/content/line-style.js',
    DraPace: 'src/content/pace-core.js',
    DraLegend: 'src/content/legend.js',
    DraPaceSink: 'src/content/pace.js',
  };
  for (const file of scripts) {
    const source = read(file);
    for (const [name, from] of Object.entries(provider)) {
      if (from === file || !source.includes(`globalThis.${name}`)) continue;
      assert.ok(scripts.indexOf(from) < scripts.indexOf(file), `${file} 用到 ${name}，${from} 要排在前面`);
    }
  }
});

test('侧边栏页面在 module 脚本之前加载 line-style.js', () => {
  const html = read('src/sidepanel/sidepanel.html');
  const a = html.indexOf('../content/line-style.js');
  const b = html.indexOf('type="module" src="sidepanel.js"');
  assert.ok(a > 0 && b > 0 && a < b);
});

test('permissions 含 idle（后台脚本要查锁屏状态），原有的三项不变', () => {
  for (const p of ['sidePanel', 'storage', 'unlimitedStorage', 'idle']) assert.ok(manifest.permissions.includes(p), p);
});

test('后台脚本是 module，它 import 的文件都存在', () => {
  assert.equal(manifest.background.type, 'module');
  const worker = new URL(manifest.background.service_worker, ROOT);
  const imports = [...read(manifest.background.service_worker).matchAll(/from '(\.[^']+)'/g)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const f of imports) assert.ok(existsSync(new URL(f, worker)), f);
});
