import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DEFAULT_SETTINGS, MARK_TYPES, MARK_TYPE_IDS, HIGHLIGHT } from '../src/lib/config.js';

// line-style.js 是 classic script，不能 import。用 node:vm 在一个空的新环境里执行它，再取 DraLineStyle。
// 新环境里没有 document、chrome、module，顺便保证它不碰 DOM 和 chrome。
const FILE = new URL('../src/content/line-style.js', import.meta.url);
const source = readFileSync(FILE, 'utf8');
const sandbox = {};
runInNewContext(source, sandbox, { filename: 'line-style.js' });
const LS = sandbox.DraLineStyle;

// vm 里创建的数组和对象的原型与本环境不同，assert/strict 的 deepEqual 会因此失败，比较前先复制成本环境的对象。
const plain = (v) => structuredClone(v);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} 应约等于 ${expected}`);

test('line-style.js 是 classic script：不用 import/export，只在全局放一个 DraLineStyle', () => {
  assert.deepEqual(Object.keys(sandbox), ['DraLineStyle']);
  assert.deepEqual(Object.keys(LS).sort(), ['DEFAULT_SCHEME', 'GEOMETRY', 'SCHEMES', 'SCHEME_IDS', 'resolveScheme', 'typeStyle', 'wavyPath']);
  assert.doesNotMatch(source, /^\s*(import|export)\s/m);
});

test('方案 id 按 classic、red、orange 排列，默认 red，都有显示名', () => {
  assert.deepEqual(plain(LS.SCHEME_IDS), ['classic', 'red', 'orange']);
  assert.equal(LS.DEFAULT_SCHEME, 'red');
  assert.deepEqual(Object.keys(LS.SCHEMES), plain(LS.SCHEME_IDS));
  assert.deepEqual(
    plain(LS.SCHEME_IDS.map((id) => LS.SCHEMES[id].name)),
    ['单色线型', '红蓝灰', '橙蓝灰'],
  );
});

test('config.js 的默认设置里的配色方案在 SCHEME_IDS 里，且就是 line-style.js 的默认方案', () => {
  assert.ok(LS.SCHEME_IDS.includes(DEFAULT_SETTINGS.lineScheme));
  assert.equal(DEFAULT_SETTINGS.lineScheme, LS.DEFAULT_SCHEME);
});

test('三套方案的三类划线都有 rgb、opacity、line、width；类型 id 与 config.js 的 MARK_TYPE_IDS 一致', () => {
  for (const id of LS.SCHEME_IDS) {
    assert.deepEqual(Object.keys(LS.SCHEMES[id].types), MARK_TYPE_IDS, id);
    for (const type of MARK_TYPE_IDS) {
      const st = LS.typeStyle(id, type);
      assert.match(st.rgb, /^\d{1,3},\d{1,3},\d{1,3}$/, `${id}/${type} rgb`);
      assert.ok(st.opacity > 0 && st.opacity <= 1, `${id}/${type} opacity`);
      assert.ok(['solid', 'wavy', 'dashed'].includes(st.line), `${id}/${type} line`);
      assert.ok(st.width > 0 && st.width < 0.2, `${id}/${type} width`);
    }
  }
});

test('classic：三类同一种橙色，实线、波浪线、虚线，线宽 0.08、0.07、0.08，不透明度 0.85', () => {
  assert.deepEqual(plain(LS.typeStyle('classic', 'claim')), { rgb: '214,120,0', opacity: 0.85, line: 'solid', width: 0.08 });
  assert.deepEqual(plain(LS.typeStyle('classic', 'method')), { rgb: '214,120,0', opacity: 0.85, line: 'wavy', width: 0.07 });
  assert.deepEqual(plain(LS.typeStyle('classic', 'fact')), { rgb: '214,120,0', opacity: 0.85, line: 'dashed', width: 0.08 });
});

test('red 和 orange：三类都是实线，线宽 0.07；观点颜色不同，方法蓝、事实灰', () => {
  for (const id of ['red', 'orange']) {
    for (const type of MARK_TYPE_IDS) {
      const st = LS.typeStyle(id, type);
      assert.equal(st.line, 'solid', `${id}/${type}`);
      assert.equal(st.width, 0.07, `${id}/${type}`);
    }
    assert.equal(LS.typeStyle(id, 'method').rgb, '40,108,200');
    assert.equal(LS.typeStyle(id, 'fact').rgb, '120,120,120');
  }
  assert.equal(LS.typeStyle('red', 'claim').rgb, '200,72,48');
  assert.equal(LS.typeStyle('orange', 'claim').rgb, '214,120,0');
});

test('typeStyle：fact 的不透明度在 red 和 orange 里在基础 0.75 上再乘 0.7，其余类型不乘', () => {
  for (const id of ['red', 'orange']) {
    near(LS.typeStyle(id, 'fact').opacity, 0.75 * 0.7);
    assert.equal(LS.typeStyle(id, 'claim').opacity, 0.75);
    assert.equal(LS.typeStyle(id, 'method').opacity, 0.75);
  }
  near(LS.typeStyle('classic', 'fact').opacity, 0.85);
});

test('resolveScheme：未知或缺失的值一律返回默认方案 red，已知的原样返回', () => {
  for (const bad of [undefined, null, '', 'blue', 'RED', 'toString', '__proto__', 'constructor', 3, {}, []]) {
    assert.equal(LS.resolveScheme(bad), 'red', String(bad));
  }
  for (const id of ['classic', 'red', 'orange']) assert.equal(LS.resolveScheme(id), id);
});

test('typeStyle：方案未知时按默认方案；类型缺失或未知时按 claim', () => {
  assert.deepEqual(plain(LS.typeStyle('nope', 'method')), plain(LS.typeStyle('red', 'method')));
  assert.deepEqual(plain(LS.typeStyle(undefined, 'fact')), plain(LS.typeStyle('red', 'fact')));
  for (const id of LS.SCHEME_IDS) {
    for (const bad of [undefined, null, '', 'other', 'toString', 'constructor']) {
      assert.deepEqual(plain(LS.typeStyle(id, bad)), plain(LS.typeStyle(id, 'claim')), `${id}/${bad}`);
    }
  }
});

test('typeStyle 返回新对象，调用方改动它不影响方案定义', () => {
  const a = LS.typeStyle('red', 'claim');
  a.rgb = '0,0,0';
  a.opacity = 0;
  assert.equal(LS.typeStyle('red', 'claim').rgb, '200,72,48');
  assert.equal(LS.typeStyle('red', 'claim').opacity, 0.75);
});

test('几何参数：三套方案共用，数值沿用 v0.3', () => {
  assert.deepEqual(plain(LS.GEOMETRY), { keyLineDrop: 0.2, dash: 0.3, dashGap: 0.2, wavyAmp: 0.1, wavyWave: 0.45, wavyDrop: 0.1 });
});

test('wavyPath：Q 起头、后面接 T，段数取 round(总宽 / 半波长)，至少一段', () => {
  // 半波长 5：从 0 到 20 共 4 段
  assert.equal(LS.wavyPath(0, 20, 10, 2, 10), 'M0 10Q2.5 14 5 10T10 10T15 10T20 10');
  // 总宽不足半波长时也有一段
  assert.equal(LS.wavyPath(0, 1, 10, 2, 10), 'M0 10Q2.5 14 5 10');
  // 终点落在 x1 前后四分之一波长以内
  const d = LS.wavyPath(0, 23, 0, 1, 10);
  assert.ok(d.endsWith('T25 0'), d);
});

test('三套方案都有 top（重点句）的 rgb 和 opacity，先统一用紫色 128,64,192、不透明度 0.9；top 与 types 并列，不在 types 里', () => {
  for (const id of LS.SCHEME_IDS) {
    const scheme = LS.SCHEMES[id];
    assert.deepEqual(plain(scheme.top), { rgb: '128,64,192', opacity: 0.9 }, id);
    assert.ok(!Object.hasOwn(scheme.types, 'top'), id);
    assert.ok(!Object.hasOwn(scheme.types, 'core'), id);
  }
});

test('typeStyle：level 为 3 时 rgb 和 opacity 取 top 的，线型和线宽仍按类型，不加粗', () => {
  for (const id of LS.SCHEME_IDS) {
    for (const type of MARK_TYPE_IDS) {
      const normal = LS.typeStyle(id, type);
      const top = LS.typeStyle(id, type, 3);
      assert.equal(top.rgb, '128,64,192', `${id}/${type}`);
      assert.equal(top.opacity, 0.9, `${id}/${type}`);
      assert.equal(top.line, normal.line, `${id}/${type}`);
      assert.equal(top.width, normal.width, `${id}/${type}`);
      assert.deepEqual(Object.keys(top).sort(), ['line', 'opacity', 'rgb', 'width']);
    }
  }
  // classic 里三类的线型不同，重点句保持各自的线型
  assert.deepEqual(plain(LS.typeStyle('classic', 'method', 3)), { rgb: '128,64,192', opacity: 0.9, line: 'wavy', width: 0.07 });
  assert.deepEqual(plain(LS.typeStyle('classic', 'fact', 3)), { rgb: '128,64,192', opacity: 0.9, line: 'dashed', width: 0.08 });
  // fact 的 opacityScale 不影响 top
  assert.equal(LS.typeStyle('red', 'fact', 3).opacity, 0.9);
  // 类型缺失或未知时仍按 claim，方案未知时按默认方案
  assert.deepEqual(plain(LS.typeStyle('red', 'other', 3)), plain(LS.typeStyle('red', 'claim', 3)));
  assert.deepEqual(plain(LS.typeStyle('nope', undefined, 3)), plain(LS.typeStyle('red', 'claim', 3)));
});

test('typeStyle：level 不是 3（缺失、1、2、未知值、字符串 "3"）时和不传 level 完全一样', () => {
  for (const id of LS.SCHEME_IDS) {
    for (const type of MARK_TYPE_IDS) {
      for (const level of [undefined, null, 0, 1, 2, 4, '3', NaN]) {
        assert.deepEqual(plain(LS.typeStyle(id, type, level)), plain(LS.typeStyle(id, type)), `${id}/${type}/${level}`);
      }
    }
  }
});

test('typeStyle 返回新对象：改动 level 3 的返回值不影响 top 的定义', () => {
  const a = LS.typeStyle('red', 'claim', 3);
  a.rgb = '0,0,0';
  a.opacity = 0;
  assert.equal(LS.typeStyle('red', 'claim', 3).rgb, '128,64,192');
  assert.equal(LS.SCHEMES.red.top.opacity, 0.9);
});

test('config.js 里不再有划线的颜色和线型：MARK_TYPES 只留名字，HIGHLIGHT 只留遮罩和竖条', () => {
  for (const id of MARK_TYPE_IDS) assert.deepEqual(Object.keys(MARK_TYPES[id]), ['name'], id);
  assert.deepEqual(Object.keys(HIGHLIGHT).sort(), ['barOffset', 'barWidth', 'skipBar', 'veilOpacity']);
});
