import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { MARK_TYPES, MARK_TYPE_IDS } from '../src/lib/config.js';

// legend.js 和 line-style.js 都是 classic script，不能 import。用 node:vm 在空的新环境里执行，再取全局对象。
// 新环境里没有 document、window、chrome，所以 legend.js 顶层不能碰它们；DOM 部分在这里不测。
function load(name) {
  const source = readFileSync(new URL(`../src/content/${name}`, import.meta.url), 'utf8');
  const sandbox = {};
  runInNewContext(source, sandbox, { filename: name });
  return { source, sandbox };
}
const legendFile = load('legend.js');
const { placeLegend, sampleGeometry, unionRect, rowRight, LEGEND_ITEMS } = legendFile.sandbox.DraLegend;
const LS = load('line-style.js').sandbox.DraLineStyle;

// vm 里创建的数组和对象的原型与本环境不同，比较前先复制成本环境的对象。
const plain = (v) => structuredClone(v);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} 应约等于 ${expected}`);

// ---------- 加载方式 ----------

test('legend.js 是 classic script：不用 import/export，只在全局放一个 DraLegend', () => {
  assert.deepEqual(Object.keys(legendFile.sandbox), ['DraLegend']);
  assert.deepEqual(Object.keys(legendFile.sandbox.DraLegend).sort(), [
    'LEGEND_ITEMS',
    'placeLegend',
    'remove',
    'rowRight',
    'sampleGeometry',
    'unionRect',
    'update',
  ]);
  assert.doesNotMatch(legendFile.source, /^\s*(import|export)\s/m);
});

test('LEGEND_ITEMS 是观点、方法、事实、重点：前三项的类型 id 和名字与 config.js 的 MARK_TYPES 一致', () => {
  const [claim, method, fact] = plain(LEGEND_ITEMS.slice(0, 3));
  assert.deepEqual([claim, method, fact].map((i) => i.type), MARK_TYPE_IDS);
  for (const { type, name, level } of [claim, method, fact]) {
    assert.equal(name, MARK_TYPES[type].name, type);
    assert.equal(level, undefined, type);
  }
  assert.deepEqual(plain(LEGEND_ITEMS.map((i) => i.name)), ['观点', '方法', '事实', '重点']);
  assert.equal(LEGEND_ITEMS.length, 4);
});

test('LEGEND_ITEMS 的"重点"是 3 级，类型 claim（在三套方案里都是实线），用 top 的颜色和实线', () => {
  const top = plain(LEGEND_ITEMS[3]);
  assert.deepEqual(top, { type: 'claim', name: '重点', level: 3 });
  for (const id of LS.SCHEME_IDS) {
    const st = LS.typeStyle(id, top.type, top.level);
    assert.equal(st.line, 'solid', id);
    assert.equal(st.rgb, LS.SCHEMES[id].top.rgb, id);
    assert.equal(st.opacity, LS.SCHEMES[id].top.opacity, id);
  }
});

// ---------- placeLegend ----------

// 视口 1000 宽；页面区域 100 到 900；进度文字从 130 开始，在 y 700 到 716 这一行，右边缘 200。
const base = {
  textRect: { left: 130, top: 700, right: 200, bottom: 716 },
  areaRect: { left: 100, top: 20, right: 900, bottom: 740 },
  viewportWidth: 1000,
  legendWidth: 180,
  paceRight: 600,
  emPx: 12,
};

test('有页面区域时左右对称：图例右边缘离区域右边缘，等于进度文字左边缘离区域左边缘', () => {
  const r = placeLegend(base);
  // 文字离区域左边缘 30，所以图例右边缘在 900 - 30 = 870，CSS 的 right 是 1000 - 870
  assert.equal(r.right, 130);
  assert.equal(r.top, 708); // 文字这一行的竖直中心
  assert.equal(r.visible, true); // 图例左边缘 690，速度文字右边缘 600 加 1em 是 612
});

test('页面区域的左右位置变了，图例跟着变，文字左边缘离区域左边缘的距离保持', () => {
  const r = placeLegend({ ...base, areaRect: { left: 50, top: 0, right: 800, bottom: 740 }, textRect: { ...base.textRect, left: 90 } });
  assert.equal(r.right, 1000 - (800 - 40));
});

test('进度文字在页面区域外：按视口对称', () => {
  // 文字在区域左边缘 4px 以外
  const out = placeLegend({ ...base, textRect: { ...base.textRect, left: 20, right: 90 } });
  assert.equal(out.right, 20);
  // 文字在区域右边缘或更右
  const rightOf = placeLegend({ ...base, textRect: { ...base.textRect, left: 900, right: 960 }, paceRight: 960 });
  assert.equal(rightOf.right, 900);
});

test('没有页面区域时按视口对称', () => {
  const r = placeLegend({ ...base, areaRect: null });
  assert.equal(r.right, 130);
  assert.equal(r.visible, true);
  assert.equal(placeLegend({ ...base, areaRect: undefined }).right, 130);
});

test('进度文字左边缘比区域左边缘靠左 4px 以内，仍算在区域里；超过 4px 就不算', () => {
  const area = { left: 100, top: 0, right: 900, bottom: 740 };
  const edge = placeLegend({ ...base, areaRect: area, textRect: { ...base.textRect, left: 96 } });
  assert.equal(edge.right, 1000 - (900 + 4)); // 按区域对称，文字比区域左边缘多出 -4
  const beyond = placeLegend({ ...base, areaRect: area, textRect: { ...base.textRect, left: 95.5 } });
  assert.equal(beyond.right, 95.5); // 按视口对称
});

test('图例和速度文字重叠时不显示：图例左边缘小于速度文字右边缘加 1em', () => {
  // 图例左边缘 690
  assert.equal(placeLegend({ ...base, paceRight: 600 }).visible, true);
  assert.equal(placeLegend({ ...base, paceRight: 678 }).visible, true); // 678 + 12 = 690，刚好够
  assert.equal(placeLegend({ ...base, paceRight: 678.5 }).visible, false);
  assert.equal(placeLegend({ ...base, paceRight: 679 }).visible, false);
  assert.equal(placeLegend({ ...base, paceRight: 800 }).visible, false);
});

test('没有 paceRight 时用进度文字矩形的右边缘', () => {
  assert.equal(placeLegend({ ...base, paceRight: undefined, textRect: { ...base.textRect, right: 680 } }).visible, false);
  assert.equal(placeLegend({ ...base, paceRight: undefined, textRect: { ...base.textRect, right: 600 } }).visible, true);
});

test('图例左边缘为负（跑到视口左边之外）时不显示，即使没有速度文字', () => {
  const r = placeLegend({ ...base, legendWidth: 900, paceRight: -50, textRect: { ...base.textRect, right: -50 } });
  assert.equal(r.visible, false); // 左边缘 870 - 900 = -30
  assert.equal(placeLegend({ ...base, legendWidth: 870, paceRight: -50, textRect: { ...base.textRect, right: -50 } }).visible, true); // 刚好是 0
});

test('位置按 right 和 top 返回，不显示时也返回算出来的值', () => {
  const r = placeLegend({ ...base, paceRight: 800 });
  assert.equal(r.visible, false);
  assert.equal(r.right, 130);
  assert.equal(r.top, 708);
});

test('输入缺失或不是数字时不显示，不抛出', () => {
  assert.equal(placeLegend().visible, false);
  assert.equal(placeLegend({}).visible, false);
  assert.equal(placeLegend({ ...base, textRect: null }).visible, false);
  assert.equal(placeLegend({ ...base, textRect: { left: NaN, top: 0, right: 1, bottom: 2 } }).visible, false);
  assert.equal(placeLegend({ ...base, viewportWidth: undefined }).visible, false);
  assert.equal(placeLegend({ ...base, legendWidth: 0 }).visible, false);
  assert.equal(placeLegend({ ...base, legendWidth: NaN }).visible, false);
});

// ---------- unionRect 和 rowRight ----------

test('unionRect：合并成包围盒，跳过宽或高不是正数的矩形和坐标不是数字的矩形', () => {
  assert.deepEqual(plain(unionRect([{ left: 10, top: 0, right: 100, bottom: 50 }, { left: 90, top: 5, right: 200, bottom: 60 }])), {
    left: 10,
    top: 0,
    right: 200,
    bottom: 60,
  });
  const skipped = unionRect([
    { left: 0, top: 0, right: 0, bottom: 50 }, // 宽为 0
    { left: 0, top: 10, right: 50, bottom: 10 }, // 高为 0
    { left: NaN, top: 0, right: 5, bottom: 5 },
    null,
    { left: 20, top: 20, right: 40, bottom: 40 },
  ]);
  assert.deepEqual(plain(skipped), { left: 20, top: 20, right: 40, bottom: 40 });
});

test('unionRect：没有可用矩形时返回 null', () => {
  assert.equal(unionRect([]), null);
  assert.equal(unionRect(undefined), null);
  assert.equal(unionRect([{ left: 0, top: 0, right: 0, bottom: 0 }]), null);
});

test('rowRight：只看竖直中心落在这一行里的矩形，取最右的右边缘', () => {
  const row = { top: 100, bottom: 120 };
  const rects = [
    { left: 0, top: 100, right: 300, bottom: 120 }, // 同一行
    { left: 300, top: 100, right: 520, bottom: 120 }, // 同一行，最右
    { left: 0, top: 120, right: 900, bottom: 140 }, // 下一行，中心 130
    { left: 0, top: 80, right: 800, bottom: 99 }, // 上一行，中心 89.5
  ];
  assert.equal(rowRight(rects, row), 520);
  assert.equal(rowRight([], row), null);
  assert.equal(rowRight(rects.slice(2), row), null);
});

// ---------- 线样几何 ----------

test('sampleGeometry：宽度不小于名字的宽度（每字 1em），线在高度正中，高度装得下线，线宽不小于 1.2px', () => {
  for (const em of [8, 10, 12, 14, 16, 20, 24]) {
    for (const scheme of LS.SCHEME_IDS) {
      for (const type of MARK_TYPE_IDS) {
        for (const level of [undefined, 3]) {
          const st = LS.typeStyle(scheme, type, level);
          const g = sampleGeometry(em, LS.GEOMETRY, st, 2);
          const tag = `${em}px ${scheme}/${type}/${level}`;
          assert.ok(g.width >= em * 2 - 1e-9, tag);
          near(g.y, g.height / 2);
          const extent = (g.line === 'wavy' ? 2 * g.amp : 0) + g.strokeWidth;
          assert.ok(g.height >= extent, tag);
          assert.ok(g.strokeWidth >= 1.2, tag);
        }
      }
    }
  }
});

test('sampleGeometry：线样够画时宽度就是名字的宽度，字数缺省按 2', () => {
  const solid = LS.typeStyle('red', 'claim');
  near(sampleGeometry(14, LS.GEOMETRY, solid, 2).width, 28);
  near(sampleGeometry(14, LS.GEOMETRY, solid, 3).width, 42);
  near(sampleGeometry(14, LS.GEOMETRY, solid).width, 28);
  near(sampleGeometry(14, LS.GEOMETRY, solid, 0).width, 28);
  // 14px 时波浪线 2.2 个波长是 0.45 x 17.5 x 2.2 = 17.3px，比两个字窄，按名字宽
  near(sampleGeometry(14, LS.GEOMETRY, LS.typeStyle('classic', 'method'), 2).width, 28);
});

test('LEGEND_ITEMS 的名字都是两个字（线样宽度按字数算，四项一样宽）', () => {
  for (const it of LEGEND_ITEMS) assert.equal(Array.from(it.name).length, 2, it.name);
});

test('sampleGeometry：几何按参考字号 max(16, 字号 x 1.25) 计', () => {
  const wavy = LS.typeStyle('classic', 'method');
  const small = sampleGeometry(10, LS.GEOMETRY, wavy); // 参考字号 16
  near(small.wave, 0.45 * 16);
  near(small.amp, 0.1 * 16);
  assert.equal(small.strokeWidth, 1.2); // 0.07 x 16 = 1.12，被抬到 1.2px
  const big = sampleGeometry(20, LS.GEOMETRY, wavy); // 参考字号 25
  near(big.wave, 0.45 * 25);
  near(big.strokeWidth, 0.07 * 25);
  // classic 的实线线宽 0.08，参考字号 16 时是 1.28px，不用抬
  near(sampleGeometry(12, LS.GEOMETRY, LS.typeStyle('classic', 'claim')).strokeWidth, 0.08 * 16);
});

test('sampleGeometry：波浪线至少有 2 个完整波形（wavyPath 至少 4 段半波长）', () => {
  for (let em = 6; em <= 32; em++) {
    const g = sampleGeometry(em, LS.GEOMETRY, LS.typeStyle('classic', 'method'), 2);
    assert.ok(Math.floor(g.width / g.wave) >= 2, `${em}px`);
    const d = LS.wavyPath(0, g.width, g.y, g.amp, g.wave);
    const segments = 1 + (d.match(/T/g) || []).length;
    assert.ok(segments >= 4, `${em}px 只有 ${segments} 段`);
  }
});

test('sampleGeometry：虚线至少有 3 段', () => {
  for (let em = 6; em <= 32; em++) {
    const g = sampleGeometry(em, LS.GEOMETRY, LS.typeStyle('classic', 'fact'), 2);
    const full = Math.floor((g.width + g.gap) / (g.dash + g.gap));
    assert.ok(full >= 3, `${em}px 只有 ${full} 段`);
  }
});
