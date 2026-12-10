// 划线配色和线型的唯一来源（classic script，不是 module，所以整个文件包在 IIFE 里）。
// 不碰 DOM 和 chrome。content.js 画正文划线、legend.js 画阅读页图例、侧边栏画划线句和图例都从这里读，
// 通过 globalThis.DraLineStyle 取用；测试用 node:vm 读入本文件后取 DraLineStyle。
//
// 配色方案 SCHEMES：三类划线句（claim 观点、method 方法、fact 事实）各自的颜色和线型。
//   classic：三类同一种橙色，靠线型区分（实线、波浪线、虚线）。
//   red：红、蓝、灰三种颜色，都是实线。默认方案。
//   orange：橙、蓝、灰三种颜色，都是实线。
// 方案 id 存在设置里（lineScheme），未知或缺失时按 DEFAULT_SCHEME 处理。
// 线宽以字号的倍数计，不写死像素；几何参数 GEOMETRY 三套方案共用。
//
// 重点句（重要度 3 级，一节里的核心句，比如定义、结论、主旨）不加粗，改用每套方案里的 top 颜色：
// 颜色和不透明度取 top 的，线型和线宽仍按这一句自己的类型。top 放在方案这一层，和 types 并列，
// 不放进 types 里（types 的键就是三类划线类型）。三套方案目前都用同一种紫色。
// 不叫 core：段落标签里已经有 core（核心论点）。
//
// 划线类型的 id（claim、method、fact）是 src/lib/config.js 里 MARK_TYPE_IDS 的副本，改动时必须同步。
(function () {
  'use strict';

  const DEFAULT_SCHEME = 'red';

  // 几何参数，倍数都以字号计。
  const GEOMETRY = {
    keyLineDrop: 0.2, // 线（波浪线除外）的中心在基线下方多远
    dash: 0.3, // 虚线里每一段实线的长度
    dashGap: 0.2, // 虚线里每两段实线之间的空白
    wavyAmp: 0.1, // 波浪线的振幅，波峰和波谷偏离中心线的距离
    wavyWave: 0.45, // 波浪线的波长
    wavyDrop: 0.1, // 波浪线的中心线比另外两种再往下多远，避免波峰碰到字
  };

  // 每个方案：name 是侧边栏下拉框里的显示名；opacity 是基础不透明度；
  // types 里每类划线句的 rgb（'r,g,b'）、线型 line（solid 实线、wavy 波浪线、dashed 虚线）、
  // 线宽 width（倍字号）、可选的 opacityScale（在基础不透明度上再乘，缺省 1）；
  // top 是重点句的 rgb 和 opacity（直接使用，不再乘方案的基础不透明度和 opacityScale）。
  const GRAY = '120,120,120';
  const BLUE = '40,108,200';
  const PURPLE = '128,64,192';
  const SCHEMES = {
    classic: {
      name: '单色线型',
      opacity: 0.85,
      top: { rgb: PURPLE, opacity: 0.9 },
      types: {
        claim: { rgb: '214,120,0', line: 'solid', width: 0.08 },
        method: { rgb: '214,120,0', line: 'wavy', width: 0.07 },
        fact: { rgb: '214,120,0', line: 'dashed', width: 0.08 },
      },
    },
    red: {
      name: '红蓝灰',
      opacity: 0.75,
      top: { rgb: PURPLE, opacity: 0.9 },
      types: {
        claim: { rgb: '200,72,48', line: 'solid', width: 0.07 },
        method: { rgb: BLUE, line: 'solid', width: 0.07 },
        fact: { rgb: GRAY, line: 'solid', width: 0.07, opacityScale: 0.7 },
      },
    },
    orange: {
      name: '橙蓝灰',
      opacity: 0.75,
      top: { rgb: PURPLE, opacity: 0.9 },
      types: {
        claim: { rgb: '214,120,0', line: 'solid', width: 0.07 },
        method: { rgb: BLUE, line: 'solid', width: 0.07 },
        fact: { rgb: GRAY, line: 'solid', width: 0.07, opacityScale: 0.7 },
      },
    },
  };
  const SCHEME_IDS = ['classic', 'red', 'orange'];

  // 未知或缺失的方案 id 一律返回默认方案的 id。
  function resolveScheme(id) {
    return typeof id === 'string' && Object.hasOwn(SCHEMES, id) ? id : DEFAULT_SCHEME;
  }

  // 一类划线句在某个方案下的样式：{ rgb, opacity, line, width }，opacity 已经乘好。
  // type 缺失或未知时按 claim 处理（和 content.js、侧边栏原来的做法一致）。
  // level 是重要度：等于 3（重点句）时，rgb 和 opacity 用这个方案的 top，线型和线宽仍按类型；
  // 其他值（包括缺失、1、2 和未知值）都按普通划线句处理，不改变颜色。
  function typeStyle(schemeId, type, level) {
    const scheme = SCHEMES[resolveScheme(schemeId)];
    const t = typeof type === 'string' && Object.hasOwn(scheme.types, type) ? scheme.types[type] : scheme.types.claim;
    if (level === 3) return { rgb: scheme.top.rgb, opacity: scheme.top.opacity, line: t.line, width: t.width };
    return { rgb: t.rgb, opacity: scheme.opacity * (t.opacityScale || 1), line: t.line, width: t.width };
  }

  // 数值写进 svg 属性前保留两位小数，不留一长串浮点数。
  function fmt(n) {
    return String(Math.round(n * 100) / 100);
  }

  // 波浪线的 path：从 x0 画到 x1，中心线在 yc，振幅 amp，波长 wave，都是 svg 用户单位。
  // 一个半波长用一段二次贝塞尔：第一段用 Q，后面每段用 T，T 的控制点自动取上一段控制点关于
  // 当前点的镜像，所以波峰和波谷交替出现。
  // 二次贝塞尔曲线中点离两端点连线的距离，是控制点离连线距离的一半，
  // 所以控制点要偏离中心线 2 倍振幅，波峰波谷才是 amp。
  // 段数取 round(总宽 / 半波长)，至少一段，波长保持不变，终点落在 x1 前后四分之一波长以内。
  // 不把最后一段截短到刚好落在 x1：T 的控制点只取决于上一段，截短会让最后一段变形。
  function wavyPath(x0, x1, yc, amp, wave) {
    const half = wave / 2;
    const n = Math.max(1, Math.round((x1 - x0) / half));
    let d = `M${fmt(x0)} ${fmt(yc)}Q${fmt(x0 + half / 2)} ${fmt(yc + 2 * amp)} ${fmt(x0 + half)} ${fmt(yc)}`;
    for (let i = 2; i <= n; i++) d += `T${fmt(x0 + half * i)} ${fmt(yc)}`;
    return d;
  }

  globalThis.DraLineStyle = { SCHEMES, SCHEME_IDS, DEFAULT_SCHEME, GEOMETRY, resolveScheme, typeStyle, wavyPath };
})();
