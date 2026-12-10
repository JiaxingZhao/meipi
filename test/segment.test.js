import { test } from 'node:test';
import assert from 'node:assert/strict';
import { segmentChapter } from '../src/lib/segment.js';
import { makePage, chars } from './helpers.js';

// 版式约定：字号 20，每行最多 10 个字（x 从 40 到 240），首行缩进 2 个字（x = 80，只能放 8 个字）。

test('普通段落按缩进和 offset 不连续分段', () => {
  const page = makePage({
    lines: [
      { text: chars(8, 0), x: 80 },
      { text: chars(10, 1) },
      { text: chars(4, 2) }, // 短行，段落结尾
      { text: chars(8, 3), x: 80, gapBefore: 12 }, // 缩进 + offset 不连续 + 上一行短
      { text: chars(10, 4) },
    ],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.equal(paragraphs.length, 2);

  const [p1, p2] = paragraphs;
  assert.equal(p1.id, 'p0');
  assert.equal(p1.start, 0);
  assert.equal(p1.end, (8 + 10 + 4) * 3);
  assert.equal(p1.text, chars(8, 0) + chars(10, 1) + chars(4, 2));
  assert.equal(p1.kind, 'text');
  assert.deepEqual(p1.pageIds, [page.pageId]);

  assert.equal(p2.start, p1.end + 12);
  assert.equal(p2.id, 'p' + p2.start);
  assert.equal(p2.text, chars(8, 3) + chars(10, 4));
  for (const s of ['gap', 'indent', 'prevShort']) assert.ok(p2.signals.includes(s), s);
  assert.ok(!p2.signals.includes('font'));
});

test('分段条件逐项验证：font || (gap && (indent || prevShort)) || (indent && prevShort)', () => {
  // prevChars：上一行字数（4 个字是短行，10 个字是满行）；bx：这一行的 x（80 表示缩进）
  const cases = [
    { name: 'gap + indent', prevChars: 10, bx: 80, gap: 5, split: true },
    { name: 'gap + prevShort', prevChars: 4, bx: 40, gap: 5, split: true },
    { name: 'indent + prevShort，没有 gap', prevChars: 4, bx: 80, gap: 0, split: true },
    { name: '只有 gap', prevChars: 10, bx: 40, gap: 5, split: false },
    { name: '只有 indent', prevChars: 10, bx: 80, gap: 0, split: false },
    { name: '只有 prevShort', prevChars: 4, bx: 40, gap: 0, split: false },
    { name: '什么信号都没有', prevChars: 10, bx: 40, gap: 0, split: false },
  ];
  for (const c of cases) {
    const page = makePage({
      lines: [
        { text: chars(c.prevChars, 0) },
        // 这一行总是排到 x = 240，保证 rightEdge 固定
        { text: chars(c.bx === 80 ? 8 : 10, 5), x: c.bx, gapBefore: c.gap },
      ],
    });
    const { paragraphs } = segmentChapter([page]);
    assert.equal(paragraphs.length, c.split ? 2 : 1, c.name);
  }
});

test('用全角空格做首行缩进时，同样识别为缩进', () => {
  const page = makePage({
    lines: [
      { text: '\u3000\u3000' + chars(8, 0) },
      { text: chars(10, 1) },
      { text: '\u3000\u3000' + chars(8, 2) }, // 上一行是满行，没有 offset 断开，只靠缩进不分段
      { text: chars(4, 3) }, // 短行
      { text: '\u3000\u3000' + chars(8, 4), gapBefore: 12 }, // 缩进 + gap + 上一行短
    ],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].partialStart, false, '首段有缩进，是真正的段首');
  assert.ok(paragraphs[0].signals.includes('indent'));
  for (const s of ['gap', 'indent', 'prevShort']) assert.ok(paragraphs[1].signals.includes(s), s);
});

test('段落跨页时 offset 连续，不能被拆开', () => {
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }, { text: chars(10, 2) }, { text: chars(10, 3) }],
  });
  for (const htmlBytes of [0, 100]) {
    // htmlBytes 模拟两页之间的 HTML 标签字节，仍在连续阈值之内
    const p2 = makePage({
      beginOffset: p1.endOffset + htmlBytes,
      pageIndex: 1,
      lines: [{ text: chars(10, 4) }, { text: chars(10, 5) }, { text: chars(3, 6) }],
    });
    const { paragraphs, diagnostics } = segmentChapter([p1, p2]);
    assert.equal(paragraphs.length, 1, `htmlBytes=${htmlBytes}`);
    assert.deepEqual(paragraphs[0].pageIds, [p1.pageId, p2.pageId]);
    assert.equal(paragraphs[0].text.length, 8 + 30 + 23);
    assert.equal(paragraphs[0].partialEnd, true); // 已加载范围内的最后一段
    assert.equal(diagnostics.discontinuities.length, 0);
  }
});

test('firstPageIndex：段落第一个字所在页的 pageIndex，跨页段落取起始页，没有 pageIndex 时为 null', () => {
  // 第 3 页（pageIndex 为 2）：一个完整段落，再开始一个跨到下一页的段落
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 2,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(4, 1) }, { text: chars(8, 2), x: 80 }, { text: chars(10, 3) }], // 短行之后缩进，开新段
  });
  const p2 = makePage({ beginOffset: p1.endOffset, pageIndex: 3, lines: [{ text: chars(10, 4) }, { text: chars(4, 5) }] });
  const { paragraphs } = segmentChapter([p1, p2]);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].firstPageIndex, 2);
  // 第二个段落从 pageIndex 为 2 的页开始，延续到 pageIndex 为 3 的页，取起始页
  assert.deepEqual(paragraphs[1].pageIds, [p1.pageId, p2.pageId]);
  assert.equal(paragraphs[1].firstPageIndex, 2);

  // 页顶是上一页延续下来的段落，之后新开始的段落在 pageIndex 为 3 的页
  const q1 = makePage({ beginOffset: 0, pageIndex: 0, lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }] });
  const q2 = makePage({
    beginOffset: q1.endOffset,
    pageIndex: 1,
    lines: [{ text: chars(10, 2) }, { text: chars(4, 3) }, { text: chars(8, 4), x: 80 }, { text: chars(6, 5) }],
  });
  const r = segmentChapter([q1, q2]);
  assert.deepEqual(r.paragraphs.map((p) => p.firstPageIndex), [0, 1]);

  // 页数据里没有 pageIndex 时为 null
  const bare = makePage({ lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }] });
  delete bare.pageIndex;
  assert.equal(segmentChapter([bare]).paragraphs[0].firstPageIndex, null);
});

test('行中间 offset 不连续（行内标签）不分段', () => {
  const page = makePage({
    lines: [
      { text: chars(8, 0), x: 80 },
      { text: chars(10, 1), jumps: { 4: 50, 5: 7 } }, // 行中间出现行内标签
      { text: chars(10, 2) },
    ],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].text, chars(8, 0) + chars(10, 1) + chars(10, 2));
  assert.equal(paragraphs[0].end, paragraphs[0].start + 28 * 3 + 57);
});

test('图片打断段落，图片本身不产生段落，但记进 diagnostics', () => {
  const page = makePage({
    pageIndex: 3,
    lines: [
      { text: chars(8, 0), x: 80 },
      { text: chars(10, 1) },
      { image: { w: 200, h: 120, bytes: 60 } },
      // 图片之后没有缩进、没有 gap，如果没有图片就会并进上一段
      { text: chars(10, 2) },
      { text: chars(5, 3) },
    ],
  });
  const { paragraphs, diagnostics } = segmentChapter([page]);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].text, chars(8, 0) + chars(10, 1));
  assert.equal(paragraphs[1].text, chars(10, 2) + chars(5, 3));
  assert.ok(paragraphs[1].signals.includes('afterImage'));
  assert.equal(paragraphs[0].partialEnd, false);
  assert.equal(paragraphs[1].partialEnd, true);
  assert.equal(diagnostics.images.length, 1);
  assert.equal(diagnostics.images[0].pageId, page.pageId);
  assert.equal(diagnostics.images[0].w, 200);
  assert.equal(diagnostics.pages[0].images, 1);
});

test('图片在范围开头时，后面的第一段视为真正的段首', () => {
  const page = makePage({
    pageIndex: 3,
    lines: [{ image: {} }, { text: chars(10, 0) }, { text: chars(5, 1) }],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.equal(paragraphs.length, 1);
  assert.equal(paragraphs[0].partialStart, false);
});

test('字号变大的行识别为 heading，标题前后都强制分段', () => {
  const page = makePage({
    pageIndex: 3,
    lines: [
      { text: '第一章', fs: 28 },
      { text: chars(8, 0), x: 80 },
      { text: chars(10, 1) },
      { text: chars(3, 2) },
    ],
  });
  const { paragraphs, diagnostics } = segmentChapter([page]);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].kind, 'heading');
  assert.equal(paragraphs[0].text, '第一章');
  assert.equal(paragraphs[0].partialStart, false); // 标题一定是真正的段首
  assert.equal(paragraphs[1].kind, 'text');
  assert.ok(paragraphs[1].signals.includes('font'));
  assert.equal(diagnostics.bodyFontSize, 20);
});

test('页面不连续时强制分段，并设置 partial 标记', () => {
  const pageA = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }, { text: chars(10, 2) }],
  });
  // B 页的第一行没有缩进，上一行也是满行；只靠版式信号会被并进 A 页的段落
  const pageB = makePage({
    beginOffset: pageA.endOffset + 5000,
    pageIndex: 5,
    lines: [{ text: chars(10, 3) }, { text: chars(4, 4) }],
  });
  const { paragraphs, diagnostics } = segmentChapter([pageA, pageB]);
  assert.equal(paragraphs.length, 2);
  assert.equal(paragraphs[0].partialEnd, true);
  assert.equal(paragraphs[1].partialStart, true);
  assert.equal(paragraphs[1].partialEnd, true);
  assert.ok(paragraphs[1].signals.includes('discontinuity'));
  assert.equal(diagnostics.discontinuities.length, 1);
  assert.deepEqual(diagnostics.discontinuities[0], { beforePageId: pageA.pageId, afterPageId: pageB.pageId });

  // 不连续之后的那一段，即使首行有缩进，partialStart 也是 true
  const pageC = makePage({
    beginOffset: pageA.endOffset + 5000,
    pageIndex: 5,
    lines: [{ text: chars(8, 3), x: 80 }, { text: chars(4, 4) }],
  });
  const second = segmentChapter([pageA, pageC]).paragraphs;
  assert.equal(second.length, 2);
  assert.equal(second[1].partialStart, true);
});

test('partialStart：范围内第一段按 pageIndex、缩进、标题判断', () => {
  // pageIndex 为 0：真正的段首
  let page = makePage({ pageIndex: 0, lines: [{ text: chars(10, 0) }, { text: chars(4, 1) }] });
  assert.equal(segmentChapter([page]).paragraphs[0].partialStart, false);

  // 不是第一页，也没有缩进：可能是上一页延续下来的半截
  page = makePage({ pageIndex: 2, lines: [{ text: chars(10, 0) }, { text: chars(4, 1) }] });
  assert.equal(segmentChapter([page]).paragraphs[0].partialStart, true);

  // 不是第一页，但首字有缩进
  page = makePage({ pageIndex: 2, lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }] });
  const [p] = segmentChapter([page]).paragraphs;
  assert.equal(p.partialStart, false);
  assert.ok(p.signals.includes('indent'));
});

test('partialEnd：只有已加载范围内的最后一段为 true', () => {
  const page = makePage({
    lines: [
      { text: chars(8, 0), x: 80 },
      { text: chars(4, 1) },
      { text: chars(8, 2), x: 80, gapBefore: 9 },
      { text: chars(4, 3) },
      { text: chars(8, 4), x: 80, gapBefore: 9 },
    ],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.deepEqual(
    paragraphs.map((p) => p.partialEnd),
    [false, false, true],
  );
  assert.deepEqual(
    paragraphs.map((p) => p.partialStart),
    [false, false, false],
  );
});

test('乱序、重复页的输入结果不变', () => {
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }, { text: chars(4, 2) }],
  });
  const p2 = makePage({
    beginOffset: p1.endOffset + 20,
    pageIndex: 1,
    lines: [{ text: chars(8, 3), x: 80, gapBefore: 10 }, { text: chars(10, 4) }, { text: chars(6, 5) }],
  });
  const p3 = makePage({
    beginOffset: p2.endOffset + 20,
    pageIndex: 2,
    lines: [{ text: chars(10, 6) }, { text: chars(8, 7), x: 80, gapBefore: 10 }, { text: chars(10, 8) }],
  });
  const baseline = segmentChapter([p1, p2, p3]);
  assert.ok(baseline.paragraphs.length >= 3);
  assert.deepEqual(segmentChapter([p3, p1, p2]), baseline);
  assert.deepEqual(segmentChapter([p2, p1, p3, p1, p3, p2]), baseline);
  // 重复页用深拷贝，保证按 pageId 去重而不是按引用
  assert.deepEqual(segmentChapter([p1, structuredClone(p1), p2, p3, structuredClone(p3)]), baseline);
});

test('diagnostics：每页的行数、leftMargin、rightEdge、字号、字数与总字数', () => {
  const page = makePage({
    beginOffset: 100,
    pageIndex: 1,
    lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }, { text: chars(4, 2) }],
  });
  const { diagnostics } = segmentChapter([page]);
  assert.equal(diagnostics.totalChars, 22);
  assert.equal(diagnostics.bodyFontSize, 20);
  assert.deepEqual(diagnostics.pages, [
    {
      pageId: page.pageId,
      beginOffset: 100,
      pageIndex: 1,
      lines: 3,
      leftMargin: 40,
      rightEdge: 240,
      bodyFontSize: 20,
      chars: 22,
      images: 0,
    },
  ]);
});

test('空输入和只有图片的页不会报错', () => {
  const empty = segmentChapter([]);
  assert.deepEqual(empty.paragraphs, []);
  assert.equal(empty.diagnostics.totalChars, 0);

  const imageOnly = makePage({ lines: [{ image: {} }] });
  const r = segmentChapter([imageOnly]);
  assert.deepEqual(r.paragraphs, []);
  assert.equal(r.diagnostics.images.length, 1);
  assert.equal(r.diagnostics.pages[0].leftMargin, null);
  assert.equal(r.diagnostics.pages[0].rightEdge, null);

  // 图片页夹在两个文字页中间时，连续性按图片的 offset 判断
  const t1 = makePage({ beginOffset: 0, pageIndex: 0, lines: [{ text: chars(8, 0), x: 80 }, { text: chars(10, 1) }] });
  const img = makePage({ beginOffset: t1.endOffset, pageIndex: 1, lines: [{ image: { bytes: 60 } }] });
  const t2 = makePage({ beginOffset: img.endOffset, pageIndex: 2, lines: [{ text: chars(10, 2) }, { text: chars(3, 3) }] });
  const mixed = segmentChapter([t1, img, t2]);
  assert.equal(mixed.paragraphs.length, 2);
  assert.equal(mixed.diagnostics.discontinuities.length, 0);
});

test('正文段落带 units，标题段落 units 为空数组，草稿里的字数组不会出现在输出里', () => {
  const page = makePage({
    pageIndex: 3,
    lines: [
      { text: '第一章', fs: 28 },
      { text: '这是第一句话说完', x: 80 },
      { text: '了。这是第二句话说完' },
      { text: '了。' }, // 短行，段落结尾
    ],
  });
  const { paragraphs } = segmentChapter([page]);
  assert.equal(paragraphs.length, 2);
  const [heading, body] = paragraphs;
  assert.equal(heading.kind, 'heading');
  assert.deepEqual(heading.units, []);
  assert.equal(body.kind, 'text');
  assert.deepEqual(body.units, [
    { start: 9, end: 39, text: '这是第一句话说完了。' },
    { start: 39, end: 69, text: '这是第二句话说完了。' },
  ]);
  for (const p of paragraphs) assert.ok(!Object.hasOwn(p, 'chars'), '输出不带字数组');
});

test('跨页段落：units 的 offset 取真实字的 offset，句子可以跨页', () => {
  const p1 = makePage({
    beginOffset: 0,
    pageIndex: 0,
    lines: [{ text: '这是第一句话说完', x: 80 }, { text: '了。这是第二句话说完' }],
  });
  // 两页之间隔着 100 字节的 HTML 标签，仍在连续阈值之内
  const p2 = makePage({
    beginOffset: p1.endOffset + 100,
    pageIndex: 1,
    lines: [{ text: '了。这是第三句话说完' }, { text: '了。' }],
  });
  const { paragraphs } = segmentChapter([p1, p2]);
  assert.equal(paragraphs.length, 1);
  const g = [...p1.glyphs, ...p2.glyphs];
  assert.equal(g.length, 30);
  assert.equal(g[18].o - g[17].o, 103); // 第二页开头确实有 offset 跳变

  const { units } = paragraphs[0];
  assert.deepEqual(
    units.map((u) => u.text),
    ['这是第一句话说完了。', '这是第二句话说完了。', '这是第三句话说完了。'],
  );
  // 第二句从第一页的行中间开始，到第二页的句号结束
  assert.equal(units[0].start, g[0].o);
  assert.equal(units[0].end, g[9].o + g[9].l);
  assert.equal(units[1].start, g[10].o);
  assert.equal(units[1].end, g[19].o + g[19].l);
  assert.equal(units[2].start, g[20].o);
  assert.equal(units[2].end, g[29].o + g[29].l);
  // 单元的范围都在段落范围之内
  assert.equal(units[0].start, paragraphs[0].start);
  assert.equal(units[2].end, paragraphs[0].end);
});
