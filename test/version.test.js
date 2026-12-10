import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 插件版本号写在三处：manifest.json（Chrome 认的版本）、package.json、README 标题。
// 约定：docs/plan.md 里的 vN 版本对应插件版本 0.N.0，每做一版功能三处一起改。
const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

test('manifest.json、package.json 和 README 标题的版本号一致', () => {
  const manifest = JSON.parse(read('manifest.json')).version;
  const pkg = JSON.parse(read('package.json')).version;
  assert.match(manifest, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg, manifest);
  const [major, minor] = manifest.split('.');
  const title = read('README.md').split('\n')[0];
  assert.equal(title, `# 得到读书助手 v${major}.${minor}`);
});
