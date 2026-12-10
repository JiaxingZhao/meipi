// 从模型给出的候选划线句里，按设置里的划线比例选出真正要画的句子（classic script，整个文件包在 IIFE 里）。
// 纯数据和纯函数，不碰 DOM 和 chrome。content.js 画正文划线、侧边栏显示段落卡片和统计都从这里读，
// 通过 globalThis.DraMarkSelect 取用，两边用同一份逻辑，所以正文和侧边栏的划线句始终一致；
// 测试用 node:vm 读入本文件后取 DraMarkSelect。
//
// 为什么要在插件里选：比例只写在提示词里，模型实际不遵守；而且模型回答的是"这句属于哪一类"，
// 几乎每一句都算观点、方法或事实。所以模型只给候选和重要度，要画哪些由这里按比例决定，
// 调整比例不需要重新分析。
//
// 输入 results 是 analyzer 写进 result key 的结构（侧边栏里的 session.results 也满足）：
//   { 段落id: { start, end, label, skippable, batch, spans } }
//   spans 里每项是 [start, end, type, level]，start 和 end 是字节 offset，level 是重要度 1、2、3。
//   3 级来自小节重点：一节通常 1 句、最多 2 句，由模型在 sectionTop 里按小节挑出（见 src/lib/analyzer.js），
//   不再来自每段的 key，所以一批里 3 级的句子很少，不会占满预算。2 级是每段的要点句，1 级是次要句。
//   小节重点是小节结束之后才给出的，可能改动前面批次已经写好的 spans：那一批的选句因此可能变化。
//   这是已知的取舍，预加载通常领先于阅读位置，被改动的多半是读者还没读到的页。
// 用到的字段只有 start、end、label、skippable、batch、spans。
//
// 选择规则：
//   按 batch 分组，每组单独算。同一批请求写入的结果 batch 相同。
//   没有 batch 字段的结果（v0.8 之前分析的旧结果）合成一组：如果各自成组，每组第一个候选总是保留，
//   旧结果就会每段都至少有一句划线，比例不起作用。旧结果不会再变，合成一组也不影响稳定。
//   按批而不是按整章：整章算的话，后面的批次分析完会改变前面页上已经画好的线，正在读的这一页的划线会变；
//   一批分析完就不再变，所以按批选出的结果是稳定的。
//   预算 = 比例 x 这一组所有段落的 (end - start)，单位是字节：spans 也是字节 offset，
//   中文为主时字节比例约等于字数比例。可跳过的段落也算进分母，但它们没有候选。
//   label 为 heading（模型认出来的小标题）或 exercise（练习题）的结果不算：它们不是正文论述，不画线，字数不进分母，
//   也没有候选。练习题计入分母的话，同一批里其他段落的划线会超出比例。
//   measureSpans 量实际划线占比时同样不把它们算进正文总量。
//   所有候选（包括 3 级）都受预算约束，比例是硬上限。
//   候选依次排序，先放得下就保留，放不下就跳过、继续看后面更短的：
//     1. 重要度从高到低；
//     2. 所在段落的 label：core 最先，然后 evidence，然后 example，其余最后；
//     3. 句子长度从短到长；
//     4. 起始位置从前到后。
//   例外：每组排序第一的候选总是保留，即使超出预算，保证每一批至少有一句划线（小批次、长核心句的情况）；
//   它占用的长度同样从预算里扣掉。
//
// label 的 id 和顺序是 src/lib/config.js 里 LABELS 的副本，改动时必须同步（测试里有对照）。
// 其中参与排序的只有前三个（LABEL_ORDER），其余 label 都排在最后，包括最末尾的 heading（插件没认出来的小标题）
// 和 exercise（练习题）：它们校验时 marks 被清空，没有候选划线，所以新增这两类不需要改 LABEL_ORDER。
// heading、exercise 的 id 另有一份副本 NON_PROSE_LABELS，用来把它们排除在划线预算的分母之外。
// 默认比例 DEFAULT_RATIO 是设置默认值 DEFAULT_SETTINGS.markRatio 的副本，测试里也有对照。
(function () {
  'use strict';

  const DEFAULT_RATIO = 0.2;
  // 设置里"划线比例"下拉框的选项。
  const RATIO_OPTIONS = [0.1, 0.15, 0.2, 0.25, 0.3, 0.4];
  // 排在前面的 label，越靠前越先选；不在里面的（filler、repeat、缺失）排在最后。
  const LABEL_ORDER = ['core', 'evidence', 'example'];
  // 不是正文论述的 label：模型认出来的小标题（heading）和练习题（exercise），不计入划线预算的分母。
  const NON_PROSE_LABELS = ['heading', 'exercise'];
  // 比较"放不放得下"时的容差，免得 0.15 x 60 这类浮点误差让刚好放得下的句子被丢掉。
  const EPSILON = 1e-9;

  function isNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  // 比例必须是 (0, 1] 里的有限数，否则按默认比例处理。
  function resolveRatio(ratio) {
    return isNum(ratio) && ratio > 0 && ratio <= 1 ? ratio : DEFAULT_RATIO;
  }

  // 一个候选划线句是否有效：数组、前两项是有限数、长度为正。
  function isSpan(span) {
    return Array.isArray(span) && isNum(span[0]) && isNum(span[1]) && span[1] > span[0];
  }

  // 重要度：span 的第四项。缺失或不是 1、2、3 时按 2 处理。
  function levelOf(span) {
    return span[3] === 1 || span[3] === 3 ? span[3] : 2;
  }

  function labelRank(label) {
    const i = LABEL_ORDER.indexOf(label);
    return i < 0 ? LABEL_ORDER.length : i;
  }

  // 是不是不算正文论述的结果（label 为 heading 或 exercise）。
  function isNonProse(r) {
    return NON_PROSE_LABELS.includes(r.label);
  }

  // 一个段落的长度（字节）。start、end 不是有效范围时是 0。
  function lengthOf(r) {
    return isNum(r.start) && isNum(r.end) && r.end > r.start ? r.end - r.start : 0;
  }

  // 选句。返回 { 段落id: 保留的 spans 数组 }：results 里每个有效的段落 id 都有一项，没有保留的是空数组。
  // 保留的 spans 保持它们在这个段落 spans 里原来的先后顺序（画线和侧边栏卡片按阅读顺序显示）。
  // ratio 不是有限数，或者不在 (0, 1] 内时，按默认比例 0.2。
  function selectSpans(results, ratio) {
    const out = {};
    if (!results || typeof results !== 'object') return out;
    const r = resolveRatio(ratio);

    // 分组：key 是 batch，没有 batch 的结果合成一组
    const groups = new Map();
    for (const [id, res] of Object.entries(results)) {
      if (!res || typeof res !== 'object') continue;
      out[id] = [];
      if (isNonProse(res)) continue; // 小标题、练习题：没有划线，字数也不算进预算的分母
      const key = isNum(res.batch) ? `b${res.batch}` : 'none';
      let g = groups.get(key);
      if (!g) {
        g = { total: 0, cands: [] };
        groups.set(key, g);
      }
      g.total += lengthOf(res);
      if (res.skippable === true || !Array.isArray(res.spans)) continue;
      const rank = labelRank(res.label);
      res.spans.forEach((span, i) => {
        if (!isSpan(span)) return;
        g.cands.push({ id, i, rank, level: levelOf(span), len: span[1] - span[0], start: span[0] });
      });
    }

    for (const g of groups.values()) {
      if (g.cands.length === 0) continue;
      const budget = r * g.total;
      g.cands.sort((a, b) => b.level - a.level || a.rank - b.rank || a.len - b.len || a.start - b.start);
      let used = 0;
      const kept = new Map(); // id -> 保留的 span 下标集合
      g.cands.forEach((c, n) => {
        if (n > 0 && used + c.len > budget + EPSILON) return;
        used += c.len;
        let set = kept.get(c.id);
        if (!set) {
          set = new Set();
          kept.set(c.id, set);
        }
        set.add(c.i);
      });
      for (const [id, set] of kept) out[id] = results[id].spans.filter((_, i) => set.has(i));
    }
    return out;
  }

  // 量一下选出来的划线占多少，按字节算（和选句的预算同一个单位）。
  //   selected：selectSpans 的返回值。
  // 返回 { spanBytes, totalBytes, ratio }：spanBytes 是保留的划线句长度合计，
  // totalBytes 是 results 里所有段落（含可跳过的，不含模型认出来的小标题和练习题）的长度合计，ratio 是两者之比，totalBytes 为 0 时是 null。
  function measureSpans(results, selected) {
    let spanBytes = 0;
    let totalBytes = 0;
    if (results && typeof results === 'object') {
      for (const [id, res] of Object.entries(results)) {
        if (!res || typeof res !== 'object' || isNonProse(res)) continue;
        totalBytes += lengthOf(res);
        const kept = selected && Array.isArray(selected[id]) ? selected[id] : [];
        for (const span of kept) if (isSpan(span)) spanBytes += span[1] - span[0];
      }
    }
    return { spanBytes, totalBytes, ratio: totalBytes > 0 ? spanBytes / totalBytes : null };
  }

  globalThis.DraMarkSelect = { DEFAULT_RATIO, RATIO_OPTIONS, resolveRatio, selectSpans, measureSpans };
})();
