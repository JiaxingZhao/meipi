// 分段：把同一章的若干页数据切成段落。纯函数，不依赖 DOM 和 chrome。
//
// 输入的 Page 结构（由 content.js 生成）：
//   { pageId, chapterId, beginOffset, pxTop, pageHeight, pageIndex,
//     glyphs: [{ o, l, c, x, y, w, t, h, fs }], images: [{ o, x, y, w, h }] }
//   pxTop 是页块 id 最后那个数（这一页顶端在章内的像素位置），pageIndex 是章内第几页，章节第一页为 0。
// 输出的 Paragraph 结构：
//   { id, chapterId, start, end, text, kind, pageIds, signals, partialStart, partialEnd, firstPageIndex, units }
//   firstPageIndex 是段落第一个字所在页的 pageIndex（章内第几页，从 0 开始），页数据里没有 pageIndex 时为 null。
//   跨页的段落取起始页。分段用它判断已加载的第一段是不是完整段落：章节第一页上的第一段一定是。
//   units 是正文段落按句子切出来的单元 [{ start, end, text }]（见 units.js），标题段落为空数组。

import { SEGMENT } from './config.js';
import { splitUnits } from './units.js';

// 众数。并列时取较小值，保证结果与输入顺序无关。空数组返回 null。
function modeOf(values) {
  if (!values.length) return null;
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  let bestCount = 0;
  for (const [v, c] of counts) {
    if (c > bestCount || (c === bestCount && v < best)) {
      best = v;
      bestCount = c;
    }
  }
  return best;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function itemCount(page) {
  return (page.glyphs ? page.glyphs.length : 0) + (page.images ? page.images.length : 0);
}

function lastItemEnd(page) {
  let end = -Infinity;
  for (const g of page.glyphs || []) end = Math.max(end, g.o + g.l);
  for (const im of page.images || []) end = Math.max(end, im.o + (im.l || 0));
  return end;
}

// 一页覆盖的偏移范围 { begin, end }，半开区间 [begin, end)：begin 是页 id 里的起始偏移（beginOffset），
// end 是页里最后一个字或图片的结束位置。算不出范围时返回 null：beginOffset 不是有限数、
// 页里没有字也没有图片、或者 end 比 begin 还小。
export function pageSpan(page) {
  if (!page || !Number.isFinite(page.beginOffset)) return null;
  const end = lastItemEnd(page);
  if (!Number.isFinite(end) || end < page.beginOffset) return null;
  return { begin: page.beginOffset, end };
}

// 新到的页和已有的页版式不同时（改窗口宽度、开关侧边栏、改字号后阅读器重新分页），页 id 全变，
// 新旧两套页的偏移范围交错重叠。分段只按 pageId 去重，两套页混在一起会把同一段文字拼进去两次。
// 返回应当从已有的页里删掉的页 id：已有页的 id 不在这次新到的页里，而且范围和某个新到页的范围重叠。
//   existing：同一章已有的页，Map（pageId -> 页）或数组。
//   incoming：这次新到的页，数组；章节不同的页不比较（偏移只在同一章里有意义）。
// 同一套版式里相邻两页不重叠（前一页的结束偏移不大于后一页的起始偏移），所以正常翻页不会误删。
// 范围算不出来的页（见 pageSpan）不参与：既不会删别的页，也不会被删。id 相同的页是同一页，不算重叠，由调用方覆盖。
export function overlappedPages(existing, incoming) {
  const old = existing instanceof Map ? [...existing.values()] : Array.isArray(existing) ? existing : [];
  const fresh = Array.isArray(incoming) ? incoming : [];
  const freshIds = new Set();
  const freshSpans = [];
  for (const p of fresh) {
    if (!p || !p.pageId) continue;
    freshIds.add(p.pageId);
    const span = pageSpan(p);
    if (span) freshSpans.push({ chapterId: p.chapterId, ...span });
  }
  const out = new Set();
  for (const q of old) {
    if (!q || !q.pageId || freshIds.has(q.pageId)) continue;
    const span = pageSpan(q);
    if (!span) continue;
    if (freshSpans.some((p) => p.chapterId === q.chapterId && span.begin < p.end && p.begin < span.end)) out.add(q.pageId);
  }
  return [...out];
}

// 按 pageId 去重（重复时保留内容更多的那份），再按 beginOffset 排序。
function normalizePages(pages) {
  const byId = new Map();
  for (const p of pages || []) {
    if (!p || !p.pageId) continue;
    const prev = byId.get(p.pageId);
    if (!prev || itemCount(p) > itemCount(prev)) byId.set(p.pageId, p);
  }
  return [...byId.values()].sort((a, b) => {
    if (a.beginOffset !== b.beginOffset) return a.beginOffset - b.beginOffset;
    return a.pageId < b.pageId ? -1 : a.pageId > b.pageId ? 1 : 0;
  });
}

// 单页统计：分行、leftMargin、rightEdge、bodyFontSize。
function analyzePage(page, opts) {
  const glyphs = [...(page.glyphs || [])].sort((a, b) => a.o - b.o);
  const lines = [];
  let cur = null;
  let prev = null;
  for (const g of glyphs) {
    if (!prev || Math.abs(g.y - prev.y) > opts.lineYTolerance) {
      cur = { glyphs: [] };
      lines.push(cur);
    }
    cur.glyphs.push(g);
    prev = g;
  }
  const info = {
    page,
    lines,
    leftMargin: null,
    rightEdge: null,
    bodyFontSize: null,
    chars: glyphs.length,
  };
  if (lines.length) {
    info.leftMargin = modeOf(lines.map((ln) => Math.round(ln.glyphs[0].x)));
    info.rightEdge = Math.max(
      ...lines.map((ln) => {
        const last = ln.glyphs[ln.glyphs.length - 1];
        return last.x + last.w;
      }),
    );
    info.bodyFontSize = modeOf(glyphs.map((g) => round1(g.fs)));
  }
  for (const ln of lines) {
    const last = ln.glyphs[ln.glyphs.length - 1];
    // 行首第一个非空白字的 x。阅读器可能用全角空格字符做首行缩进，
    // 这时行首字的 x 等于左边距，要看空格后面第一个字的位置才能判断缩进。
    const ink = ln.glyphs.find((g) => !/^\s*$/.test(g.c));
    ln.inkX = ink ? ink.x : ln.glyphs[0].x;
    ln.endX = last.x + last.w;
    ln.endFs = last.fs;
    ln.rightEdge = info.rightEdge;
    ln.leftMargin = info.leftMargin;
  }
  return info;
}

// 把一页的字和图片合并成按 offset 排序的条目流。
function buildEntries(info) {
  const entries = [];
  for (const ln of info.lines) {
    ln.glyphs.forEach((g, i) => {
      entries.push({ kind: 'glyph', o: g.o, g, line: ln, first: i === 0, info });
    });
  }
  for (const img of info.page.images || []) {
    entries.push({ kind: 'image', o: img.o, img, info });
  }
  // Array.prototype.sort 是稳定排序，offset 相同时字在前、图片在后。
  entries.sort((a, b) => a.o - b.o);
  return entries;
}

const START_TAG = {
  start: 'rangeStart',
  image: 'afterImage',
  discontinuity: 'discontinuity',
};

export function segmentChapter(pages, opts = SEGMENT) {
  const normalized = normalizePages(pages);
  const infos = normalized.map((p) => analyzePage(p, opts));
  const nonEmpty = infos.filter((info) => itemCount(info.page) > 0);

  // 章节正文字号：全章所有字的字号众数。
  const allFs = [];
  for (const info of infos) for (const ln of info.lines) for (const g of ln.glyphs) allFs.push(round1(g.fs));
  const chapterBodyFs = modeOf(allFs);

  const diagnostics = {
    pages: infos.map((info) => ({
      pageId: info.page.pageId,
      beginOffset: info.page.beginOffset,
      pageIndex: info.page.pageIndex ?? null,
      lines: info.lines.length,
      leftMargin: info.leftMargin,
      rightEdge: info.rightEdge,
      bodyFontSize: info.bodyFontSize,
      chars: info.chars,
      images: (info.page.images || []).length,
    })),
    images: [],
    discontinuities: [],
    totalChars: infos.reduce((sum, info) => sum + info.chars, 0),
    bodyFontSize: chapterBodyFs,
  };

  const drafts = []; // 段落草稿，带有收尾时才用的内部字段
  let cur = null;
  let prevGlyphEntry = null;
  let prevItemEnd = null;
  let breakReason = 'start'; // 下一个字开新段时，开新段的原因

  const closeCurrent = () => {
    cur = null;
  };

  nonEmpty.forEach((info, pageNo) => {
    const page = info.page;
    if (pageNo > 0) {
      const prevPage = nonEmpty[pageNo - 1].page;
      const contiguous = page.beginOffset <= lastItemEnd(prevPage) + opts.pageContiguityBytes;
      if (!contiguous) {
        if (cur) cur.partialEnd = true;
        closeCurrent();
        breakReason = 'discontinuity';
        diagnostics.discontinuities.push({ beforePageId: prevPage.pageId, afterPageId: page.pageId });
      }
    }

    for (const entry of buildEntries(info)) {
      if (entry.kind === 'image') {
        closeCurrent();
        breakReason = 'image';
        prevItemEnd = entry.img.o + (entry.img.l || 0);
        diagnostics.images.push({
          pageId: page.pageId,
          o: entry.img.o,
          x: entry.img.x,
          y: entry.img.y,
          w: entry.img.w,
          h: entry.img.h,
        });
        continue;
      }

      const g = entry.g;
      const indent = entry.first && entry.line.inkX - entry.line.leftMargin >= opts.indentChars * g.fs;
      let startNew = false;
      const signals = [];

      if (!cur) {
        startNew = true;
        if (indent) signals.push('indent');
        signals.push(START_TAG[breakReason]);
      } else if (entry.first) {
        const prevLine = prevGlyphEntry.line;
        const font = Math.abs(g.fs - prevGlyphEntry.g.fs) > opts.fontSizeDelta;
        const gap = g.o > prevItemEnd;
        const prevShort = prevLine.endX < prevLine.rightEdge - opts.shortLineChars * prevLine.endFs;
        startNew = font || (gap && (indent || prevShort)) || (indent && prevShort);
        if (font) signals.push('font');
        if (gap) signals.push('gap');
        if (indent) signals.push('indent');
        if (prevShort) signals.push('prevShort');
      }

      if (startNew) {
        cur = {
          id: 'p' + g.o,
          chapterId: page.chapterId,
          start: g.o,
          end: g.o + g.l,
          text: g.c,
          chars: [{ c: g.c, o: g.o, l: g.l }], // 切句用，不会出现在最终输出里
          kind: 'text',
          pageIds: [page.pageId],
          signals,
          partialStart: false,
          partialEnd: false,
          startReason: breakReason,
          firstPageIndex: page.pageIndex ?? null,
          fsSum: g.fs,
          count: 1,
        };
        drafts.push(cur);
        breakReason = 'start';
      } else {
        cur.text += g.c;
        cur.chars.push({ c: g.c, o: g.o, l: g.l });
        cur.end = g.o + g.l;
        if (cur.pageIds[cur.pageIds.length - 1] !== page.pageId) cur.pageIds.push(page.pageId);
        cur.fsSum += g.fs;
        cur.count += 1;
      }
      prevGlyphEntry = entry;
      prevItemEnd = g.o + g.l;
    }
  });

  const paragraphs = drafts.map((d, i) => {
    const avgFs = d.fsSum / d.count;
    const isHeading = chapterBodyFs != null && avgFs - chapterBodyFs >= opts.fontSizeDelta;
    let partialStart = false;
    if (i === 0) {
      const realStart =
        d.firstPageIndex === 0 || d.signals.includes('indent') || isHeading || d.startReason === 'image';
      partialStart = !realStart;
    } else if (d.startReason === 'discontinuity') {
      partialStart = true;
    }
    const partialEnd = d.partialEnd || i === drafts.length - 1;
    const kind = isHeading ? 'heading' : 'text';
    return {
      id: d.id,
      chapterId: d.chapterId,
      start: d.start,
      end: d.end,
      text: d.text,
      kind,
      pageIds: d.pageIds,
      signals: d.signals,
      partialStart,
      partialEnd,
      firstPageIndex: d.firstPageIndex,
      units: kind === 'text' ? splitUnits(d.chars) : [],
    };
  });

  return { paragraphs, diagnostics };
}
