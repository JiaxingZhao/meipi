import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 插件版本号写在两处：manifest.json（Chrome 认的版本）和 package.json。README 是给使用者看的，标题不带版本号。
// 约定：docs/plan.md 里的 vN 版本对应插件版本 0.N.0，每做一版功能两处一起改，
// 并在 docs/development.md 里写一段"v0.N 起……"说明这一版改了什么。
const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('manifest.json 和 package.json 的版本号一致', () => {
  const manifest = JSON.parse(read('manifest.json')).version;
  const pkg = JSON.parse(read('package.json')).version;
  assert.match(manifest, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg, manifest);
});

test('docs/development.md 里有当前版本的说明', () => {
  const [major, minor] = JSON.parse(read('manifest.json')).version.split('.');
  assert.ok(read('docs/development.md').includes(`v${major}.${minor} 起`), `缺少"v${major}.${minor} 起……"这一段`);
});
