import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const ROOT = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const scripts = manifest.content_scripts[0].js;

test('content_scripts 的顺序：line-style、mark-select、pace-core、legend、pace、content', () => {
  assert.deepEqual(scripts, [
    'src/content/line-style.js',
    'src/content/mark-select.js',
    'src/content/pace-core.js',
    'src/content/legend.js',
    'src/content/pace.js',
    'src/content/content.js',
  ]);
  for (const f of [...scripts, ...manifest.content_scripts[0].css]) assert.ok(existsSync(new URL(f, ROOT)), f);
});

test('第二项内容脚本只含 static-pages.js，跑在页面主环境；它不在第一项里，第一项不在主环境运行', () => {
  assert.equal(manifest.content_scripts.length, 2);
  const [isolated, main] = manifest.content_scripts;
  assert.deepEqual(main.js, ['src/content/static-pages.js']);
  assert.equal(main.world, 'MAIN');
  assert.deepEqual(main.matches, isolated.matches);
  assert.equal(main.run_at, 'document_idle');
  assert.equal(main.css, undefined);
  assert.ok(existsSync(new URL(main.js[0], ROOT)));
  assert.ok(!scripts.includes('src/content/static-pages.js'));
  // 第一项在隔离环境运行（不写 world，或写 ISOLATED），读不到页面元素上的 __vue__
  assert.ok(isolated.world === undefined || isolated.world === 'ISOLATED');
});

test('每个内容脚本用到的全局对象，提供它的脚本都排在它前面', () => {
  const provider = {
    DraLineStyle: 'src/content/line-style.js',
    DraMarkSelect: 'src/content/mark-select.js',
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

test('侧边栏页面在 module 脚本之前加载 line-style.js 和 mark-select.js', () => {
  const html = read('src/sidepanel/sidepanel.html');
  const module = html.indexOf('type="module" src="sidepanel.js"');
  assert.ok(module > 0);
  for (const f of ['../content/line-style.js', '../content/mark-select.js']) {
    const at = html.indexOf(f);
    assert.ok(at > 0 && at < module, f);
    assert.ok(existsSync(new URL(f.replace('../', 'src/'), ROOT)), f);
  }
});

test('侧边栏脚本用到的全局对象（DraLineStyle、DraMarkSelect），页面都已加载提供者', () => {
  const html = read('src/sidepanel/sidepanel.html');
  const source = read('src/sidepanel/sidepanel.js');
  const provider = { DraLineStyle: '../content/line-style.js', DraMarkSelect: '../content/mark-select.js' };
  for (const [name, from] of Object.entries(provider)) {
    assert.ok(source.includes(`globalThis.${name}`), `${name} 在侧边栏里被用到`);
    assert.ok(html.indexOf(from) > 0, from);
  }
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

test('侧边栏脚本里用 $(\'id\') 取的节点，页面里都有；进度条和"本节重点"是静态节点', () => {
  const html = read('src/sidepanel/sidepanel.html');
  const source = read('src/sidepanel/sidepanel.js');
  const ids = [...new Set([...source.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]))];
  assert.ok(ids.length > 10);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), `sidepanel.html 里没有 id="${id}"`);
  for (const id of ['progress', 'progress-bar', 'progress-fill', 'progress-text', 'section-top']) assert.ok(ids.includes(id), id);
  // 进度条在状态行之后
  assert.ok(html.indexOf('id="status"') < html.indexOf('id="progress"'));
  assert.ok(html.indexOf('id="progress"') < html.indexOf('id="section-top"'));
});
