// 测试辅助：用"若干行文字、每行的 x、y、字号、offset 步长"来构造 Page。
// 本文件没有测试用例，只被其他测试 import。

const CHAPTER = 'Section1.xhtml';

// 构造一页。参数：
//   chapterId, beginOffset, pageIndex, pageHeight
//   startOffset：第一个字的 offset，默认等于 beginOffset
//   lines：数组，每项是文字行或图片行
//     文字行：{ text, x = 40, y, fs = 20, step = 3, gapBefore = 0, jumps = { 字序号: 额外字节 } }
//       gapBefore 表示这一行之前插入多少字节的 HTML 标签；
//       jumps 表示行内某个字之前插入多少字节（模拟行内标签）。
//     图片行：{ image: { w = 100, h = 100, bytes = 60 }, y, gapBefore = 0 }
//   y 缺省时按上一行 y 加 30 往下排。
// 返回的 Page 里额外带一个 endOffset 字段，方便串联下一页。
export function makePage({
  chapterId = CHAPTER,
  beginOffset = 0,
  pageIndex = 0,
  pageHeight = 1000,
  startOffset,
  lines = [],
} = {}) {
  let o = startOffset ?? beginOffset;
  let y = 100;
  const glyphs = [];
  const images = [];
  lines.forEach((line, i) => {
    if (line.y != null) y = line.y;
    else if (i > 0) y += 30;
    o += line.gapBefore || 0;
    if (line.image) {
      const { w = 100, h = 100, bytes = 60 } = line.image;
      images.push({ o, x: 40, y, w, h });
      o += bytes;
      return;
    }
    const { text, x = 40, fs = 20, step = 3, jumps = {} } = line;
    const hh = Math.round(fs * 1.1);
    [...text].forEach((c, idx) => {
      if (jumps[idx]) o += jumps[idx];
      glyphs.push({ o, l: step, c, x: x + idx * fs, y, w: fs, t: y - hh * 0.85, h: hh, fs });
      o += step;
    });
  });
  // 和阅读器一样，页 id 最后那个数是页顶像素：第一页（pageIndex 0）是 0
  const pxTop = pageIndex * pageHeight;
  return {
    pageId: `${chapterId}-${beginOffset}-${pxTop}`,
    chapterId,
    beginOffset,
    pxTop,
    pageHeight,
    pageIndex,
    glyphs,
    images,
    endOffset: o,
  };
}

// 生成 n 个中文字，内容可区分，方便断言文本。
export function chars(n, seed = 0) {
  const base = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
  let s = '';
  for (let i = 0; i < n; i++) s += base[(seed + i) % base.length];
  return s;
}
