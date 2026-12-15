// chart.js — 시계열 그래프 (Chart.js 4 + annotation 플러그인, CDN의 전역 Chart 사용)
// 관측·현재기후·전망은 모두 별도 데이터셋이고 서로 잇지 않습니다. 빈 값(null)은 선을 끊습니다(spanGaps:false).
import * as D from './data.js';
import { DEFAULT_X_MIN } from './state.js';
import { T, esc, fmtNum, fmtSigned, fmtDiff, unitOf, modeName, withUnit, periodOnlyNote } from './text.js';

let chart = null;
let actionsRef = null;
let lastView = null;

const C_OBS = '#9aa1ab';   // 관측: 옅은 회색 가는 점선 + 작은 점
const C_CUR = '#262b33';   // 현재기후: 진한 회색 굵은 실선

/* ───────────── 자료 → 점 ───────────── */

function points(series, base, mode, pct, from = -Infinity) {
  if (!series) return [];
  return series.values.map((val, i) => ({ x: series.startYear + i, y: D.toMode(val, base, mode, pct) }))
    .filter((p) => p.x >= from);
}

function alpha(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/* ───────────── 기간 평균 값 이름표 자리 ───────────── */

const TLAB_FONT = { size: 14, weight: '800' };
const TLAB_PAD = { x: 3, y: 1 };
const TLAB_GAP = 8;   // 점과 이름표 사이
const DOT_R = 7;      // 점(반지름 5 + 테두리)을 덮지 않게 보는 범위

/**
 * 기간 평균 값 이름표 전체의 자리 — 점 가운데에서 옮길 거리 { id: {dx, dy} } (픽셀).
 * 기간마다(왼쪽부터) 그 기간의 A·B 이름표를 함께 정함. 기본은 높은 쪽 점 위·낮은 쪽 점 아래이고,
 * 그래프 칸 밖으로 나가 잘리거나(일수가 0일 근처일 때 등) 앞서 놓은 이름표·그래프 안 범례·다른 점과 겹치면
 * 반대쪽(위/아래)이나 점 옆(A는 왼쪽, B는 오른쪽 먼저)으로, 그것도 막히면 두 이름표를 위(아래)로 쌓음
 * — 잘리지 않고 겹치지 않는 자리 중 기본에 가장 가까운 것.
 * 그릴 때마다 픽셀로 다시 계산하므로 화면 크기·전체화면이 바뀌어도 맞음(같은 크기면 앞 계산을 그대로 씀).
 */
/** 그래프 위에 겹쳐 놓은 HTML 범례(.in-legend)의 항목들 — 캔버스 좌표로 */
function legendRects(chart) {
  const cv = chart.canvas.getBoundingClientRect();
  return [...(chart.canvas.parentElement?.querySelectorAll('.in-legend .li') ?? [])].map((e) => e.getBoundingClientRect())
    .filter((r) => r.width > 0).map((r) => ({ x1: r.left - cv.left, x2: r.right - cv.left, y1: r.top - cv.top, y2: r.bottom - cv.top }));
}

function placeTrendLabels(chart, groups) {
  const { left, right, top, bottom } = chart.chartArea;
  const legend = legendRects(chart);
  const key = [left, right, top, bottom, ...legend.flatMap((r) => [r.x1, r.y1, r.x2, r.y2])].map(Math.round).join(',');
  if (groups.cache?.key === key) return groups.cache.offs;

  const g = chart.ctx;
  g.save();
  g.font = `${TLAB_FONT.weight} ${TLAB_FONT.size}px ${window.Chart.defaults.font.family}`;
  const h = TLAB_FONT.size * 1.2 + TLAB_PAD.y * 2;   // annotation 플러그인과 같은 계산(줄 높이 1.2)
  const G = groups.map((items) => items.map((it) => ({
    ...it, px: chart.scales.x.getPixelForValue(it.x), py: chart.scales.y.getPixelForValue(it.y), w: g.measureText(it.text).width + TLAB_PAD.x * 2,
  })));
  g.restore();
  const dots = G.flat().map((q) => ({ id: q.id, x1: q.px - DOT_R, x2: q.px + DOT_R, y1: q.py - DOT_R, y2: q.py + DOT_R }));
  const offset = (p, kind) => {
    if (kind === 'up' || kind === 'down') return { dx: 0, dy: (kind === 'up' ? -1 : 1) * (TLAB_GAP + h / 2) };
    if (kind === 'up2' || kind === 'down2') return { dx: 0, dy: (kind === 'up2' ? -1 : 1) * (TLAB_GAP + h + 2 + h / 2) };   // 한 칸 더(두 이름표를 쌓을 때)
    const cy = Math.min(Math.max(p.py, top + h / 2), bottom - h / 2);   // 옆: 점 높이에 맞추되 칸 안으로
    return { dx: (kind === 'right' ? 1 : -1) * (DOT_R + 3 + p.w / 2), dy: cy - p.py };
  };
  const box = (p, o) => ({ x1: p.px + o.dx - p.w / 2, x2: p.px + o.dx + p.w / 2, y1: p.py + o.dy - h / 2, y2: p.py + o.dy + h / 2 });
  const hit = (a, b) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
  const kinds = ['up', 'down', 'up2', 'down2', 'right', 'left'];
  const offs = {};
  const placed = [];   // 앞 기간에 놓은 이름표
  G.forEach((P) => {
    const cost = (p, kind) => {
      const out = p.side > 0 ? 'right' : 'left';
      // 쌓기(up2·down2)는 옆자리가 막혔을 때만 고르도록 옆보다 조금 비싸게(낮은 쪽 위 1 + 높은 쪽 한 칸 더 1.6 > 옆 2)
      const base = P.length < 2 ? { up: 0, down: 1, up2: 3, down2: 3 }
        : p.up ? { up: 0, up2: 1.6, down: 3, down2: 4 } : { down: 0, up: 1, down2: 1.6, up2: 3 };
      return { ...base, [out]: 2, [out === 'right' ? 'left' : 'right']: 2.5 }[kind];
    };
    const combos = P.reduce((acc) => acc.flatMap((c) => kinds.map((k) => [...c, k])), [[]]);
    let best = null;
    combos.forEach((c) => {
      const os = c.map((k, i) => offset(P[i], k));
      const boxes = os.map((o, i) => box(P[i], o));
      let score = c.reduce((t, k, i) => t + cost(P[i], k), 0);
      boxes.forEach((b, i) => {
        if (b.x1 < left || b.x2 > right || b.y1 < top || b.y2 > bottom) score += 1000;   // 잘림
        boxes.forEach((b2, j) => { if (j > i && hit(b, b2)) score += 100; });            // 같은 기간 이름표끼리
        placed.forEach((b2) => { if (hit(b, b2)) score += 100; });                       // 앞 기간 이름표
        legend.forEach((b2) => { if (hit(b, b2)) score += 100; });                       // 그래프 안 범례
        dots.forEach((d) => { if (d.id !== P[i].id && hit(b, d)) score += 50; });       // 다른 점을 덮음
      });
      if (!best || score < best.score) best = { score, os, boxes };
    });
    P.forEach((p, i) => { offs[p.id] = best.os[i]; });
    placed.push(...best.boxes);
  });
  groups.cache = { key, offs };
  return offs;
}

/**
 * 현재기후 이름표의 yAdjust — 그래프 안 범례(왼쪽 위)와 겹치면 범례 바로 아래로 내림.
 * (현재기후 값이 그래프 위쪽 끝에 가까워 이름표가 범례 자리에 오는 경우, 예: 한파일수)
 */
function curLabelAdjust(chart, a, base) {
  const sx = chart.scales.x;
  const sy = chart.scales.y;
  if (!sx || !sy) return base;
  const g = chart.ctx;
  g.save();
  g.font = `${a.font.weight} ${a.font.size}px ${window.Chart.defaults.font.family}`;
  const w = g.measureText(String(a.content[0])).width + a.padding.x * 2 + a.borderWidth * 2;
  g.restore();
  const h = a.font.size * 1.2 + a.padding.y * 2 + a.borderWidth * 2;
  const px = sx.getPixelForValue(a.xValue);
  const py = sy.getPixelForValue(a.yValue);
  const x1 = a.position.x === 'end' ? px - w : px;
  const y1 = (a.position.y === 'end' ? py - h : py) + base;
  const hits = legendRects(chart).filter((r) => r.x1 < x1 + w && x1 < r.x2 && r.y1 < y1 + h && y1 < r.y2);
  if (!hits.length) return base;
  const below = Math.max(...hits.map((r) => r.y2)) + 4;   // 범례 아래로
  return base + (below - y1);
}

/* ───────────── 그래프 구성 ───────────── */

function build(v) {
  const { s, el, manifest } = v;
  const periods = manifest.periods;
  const regions = [s.regionA, ...(s.regionB ? [s.regionB] : [])];
  const compare = regions.length === 2;
  const scenA = v.scenMeta(s.scenA);
  const scenB = s.scenB ? v.scenMeta(s.scenB) : null;
  const others = s.showAll4 && !compare ? manifest.scenarios.filter((m) => m.id !== s.scenA && m.id !== s.scenB) : [];
  const obsSeries = v.obsOn && v.stations ? v.stations.series?.[s.obsLayer.series] : null;
  const curRange = D.blockRange(el, 'current');
  const xMin = obsSeries ? obsSeries.startYear : DEFAULT_X_MIN;
  const xMax = D.blockRange(el, 'projection')?.[1] ?? 2100;
  const dash = (r) => (r === s.regionB ? [7, 5] : []);

  const datasets = [];
  if (obsSeries) {
    datasets.push({
      key: 'obs', data: points(obsSeries, 0, 'abs', false), // 이미 2000~2019 기준 편차
      borderColor: C_OBS, backgroundColor: C_OBS, borderWidth: 1.2, borderDash: [3, 3], pointRadius: 1.6, pointHoverRadius: 1.6, order: 50,
    });
  }
  let idxA = -1;
  // 연별 값이 없는 지역(전국 등)은 선 없이 공식 20년 평균 막대만 그림. 시도 값을 평균해 만들지 않음
  const periodOnly = regions.filter((r) => !D.hasAnnual(el, r));
  regions.forEach((r) => {
    if (periodOnly.includes(r)) return;
    const base = D.curValue(el, r);
    datasets.push({
      key: `cur-${r}`, data: points(D.seriesOf(el, 'current', r), base, s.mode, v.pct),
      borderColor: C_CUR, borderWidth: 2.8, borderDash: dash(r), pointRadius: 0, order: 40,
    });
    others.forEach((m) => datasets.push({
      key: `oth-${m.id}`, data: points(D.seriesOf(el, m.id, r), base, s.mode, v.pct),
      borderColor: alpha(m.color, 0.85), borderWidth: 1.2, pointRadius: 0, order: 30,
    }));
    const a = { key: `A-${r}`, data: points(D.seriesOf(el, s.scenA, r), base, s.mode, v.pct), borderColor: scenA.color, borderWidth: 2.5, borderDash: dash(r), pointRadius: 0, order: 10 };
    datasets.push(a);
    if (r === s.regionA) idxA = datasets.length - 1;
    if (scenB) {
      const b = { key: `B-${r}`, data: points(D.seriesOf(el, s.scenB, r), base, s.mode, v.pct), borderColor: scenB.color, borderWidth: 2.5, borderDash: dash(r), pointRadius: 0, order: 10 };
      // A·B 사이를 옅게 채움 (지역 비교 중에는 선이 많아 생략)
      datasets.push(b);
    }
  });
  datasets.forEach((d) => { d.spanGaps = false; d.fill = d.fill ?? false; d.tension = 0; });

  // 주석: 현재기후 평균 띠, 0선, 선택 기간 음영, 20년 평균 막대, 연도 커서
  const ann = {};
  if (s.mode !== 'abs') ann.zero = { type: 'line', yMin: 0, yMax: 0, borderColor: '#8a929e', borderWidth: 1, drawTime: 'beforeDatasetsDraw' };
  if (curRange) {
    regions.forEach((r) => {
      const base = D.curValue(el, r);
      const y = D.toMode(base, base, s.mode, v.pct);
      if (!D.isNum(y)) return;
      ann[`curband-${r}`] = { type: 'line', xMin: curRange[0], xMax: curRange[1], yMin: y, yMax: y, borderColor: 'rgba(71, 78, 89, 0.28)', borderWidth: 9, borderDash: dash(r), drawTime: 'beforeDatasetsDraw' };
    });
  }
  if (s.year == null) {
    const pm = v.periodMeta(s.period);
    if (pm) ann.sel = { type: 'box', xMin: pm.start - 0.5, xMax: pm.end + 0.5, backgroundColor: 'rgba(28, 35, 48, 0.07)', borderWidth: 0, drawTime: 'beforeDatasetsDraw' };
  }
  let curLabelY = null;
  // 현재기후 연도별 선(진한 회색)에 이름표 — 관측 점선과 헷갈리지 않게
  const lineRegions = regions.filter((r) => !periodOnly.includes(r));
  if (lineRegions.length && curRange) {
    const base = D.curValue(el, lineRegions[0]);
    const cv = (D.seriesOf(el, 'current', lineRegions[0])?.values ?? []).map((x) => D.toMode(x, base, s.mode, v.pct)).filter(D.isNum);
    if (cv.length) {
      const names = lineRegions.map((r) => v.regionMeta(r)?.short ?? r).join('·');
      // 관측을 켜서 x축이 1912년부터면 선 끝(2019년)에 맞춰 왼쪽 위로 (관측 점은 대개 아래쪽).
      // 아니면 선 시작(2000년)에서 오른쪽으로 뻗으므로, 가까운 미래(2021~2045) 전망선이 없는 쪽(위/아래)에 둠
      const leftward = !!obsSeries;
      let above = true;
      if (!leftward) {
        const near = [s.scenA, s.scenB].filter(Boolean).flatMap((id) => (D.seriesOf(el, id, lineRegions[0])?.values ?? [])
          .slice(0, 25).map((x) => D.toMode(x, base, s.mode, v.pct))).filter(D.isNum);
        const curMid = cv.reduce((t, x) => t + x, 0) / cv.length;
        const nearMid = near.length ? near.reduce((t, x) => t + x, 0) / near.length : curMid;
        above = nearMid < curMid;   // 전망이 현재보다 위로 가면 이름표는 아래에
      }
      curLabelY = { min: Math.min(...cv), max: Math.max(...cv) };
      ann.curLabel = {
        type: 'label', xValue: leftward ? curRange[1] + 0.5 : curRange[0], yValue: above ? Math.max(...cv) : Math.min(...cv),
        position: { x: leftward ? 'end' : 'start', y: above ? 'end' : 'start' }, yAdjust: above ? -7 : 7,
        content: [`현재기후 · ${names} 평균(${curRange[0]}~${curRange[1]})`], color: C_CUR, font: { size: 14, weight: '800' },
        backgroundColor: 'rgba(255, 255, 255, 0.82)', borderColor: C_CUR, borderWidth: 1, borderRadius: 6, padding: { x: 6, y: 3 },
        drawTime: 'beforeDatasetsDraw',
      };
    }
  }
  // 회색 관측선 이름표를 선 바로 옆(앞쪽 20여 년 위)에 — 지역(예: 서울) 자료로 오해하지 않게 지점 자료임을 분명히
  if (obsSeries) {
    const head = obsSeries.values.slice(0, 25).filter(D.isNum);
    if (head.length) {
      ann.obsLabel = {
        type: 'label', xValue: obsSeries.startYear + 1, yValue: Math.max(...head), position: { x: 'start', y: 'end' },
        yAdjust: -6, content: [obsLabelText(obsSeries)], color: '#6b7382', font: { size: 14, weight: '600' },
        backgroundColor: 'rgba(255, 255, 255, 0.88)', borderColor: C_OBS, borderWidth: 1, borderDash: [3, 3], borderRadius: 6,
        padding: { x: 6, y: 3 }, drawTime: 'afterDatasetsDraw',
      };
    }
  }
  if (s.year != null) ann.cursor = { type: 'line', xMin: s.year, xMax: s.year, borderColor: '#1c2330', borderWidth: 1.5, borderDash: [4, 4], drawTime: 'afterDatasetsDraw' };

  // y축: 요소·모드·지역 기준, 4개 시나리오 전체 포함 → A·B를 바꿔도 고정
  const extra = obsSeries ? obsSeries.values : [];
  const range = D.chartRange(el, {
    regions, scenarios: manifest.scenarios.map((m) => m.id), mode: s.mode, pct: v.pct, periods, extra,
    zeroFloor: s.mode === 'abs' && v.elMeta.kind === 'days',
  }) ?? { min: 0, max: 1, step: 1 };
  // 현재기후 이름표가 그래프 위·아래 끝에서 잘리지 않게: 그쪽 여유가 작으면 반대쪽으로 옮김
  if (ann.curLabel && curLabelY) {
    const span = (range.max - range.min) || 1;
    const roomBelow = (curLabelY.min - range.min) / span;
    const roomAbove = (range.max - curLabelY.max) / span;
    const isAbove = ann.curLabel.position.y === 'end';
    const up = isAbove ? !(roomAbove < 0.1 && roomBelow >= 0.1) : roomBelow < 0.1 && roomAbove >= 0.1;
    if (up !== isAbove) {
      Object.assign(ann.curLabel, { yValue: up ? curLabelY.max : curLabelY.min, position: { ...ann.curLabel.position, y: up ? 'end' : 'start' }, yAdjust: up ? -7 : 7 });
    }
  }

  // 기간 평균 추세선 — 「기간 평균 추세선 보기」를 켰을 때만 (연도별 값이 없는 전국은 이것이 유일한 자료라 늘)
  //  · 각 기간의 20년 평균을 기간 가운데 연도(2030·2050·2070·2090)에 점으로: 공식값 ●, 앱 계산(2061~2080) ○
  //  · 같은 시나리오의 점끼리 3px 선으로 이음 — 직선 회귀가 아님. 현재기후(2000~2019)와는 잇지 않고 2030 점에서 시작
  //  · A·B 점이 가까운 기간은 x를 ±1년 띄우고, 값 이름표는 높은 쪽 위·낮은 쪽 아래(잘리면 옮김 → placeTrendLabels)
  //  · 켜면 연도별 선은 흐리게(불투명도 0.3). 4개 모두 보기면 나머지 시나리오도 가는 추세선
  const trendPeriods = periods.filter((p) => p.id !== 'cur');
  const midYear = (p) => Math.floor((p.start + p.end) / 2);
  const ySpan = (range.max - range.min) || 1;
  const fmtV = (y) => (s.mode === 'abs' ? fmtNum(y) : fmtSigned(y));
  const labelGroups = {};   // 기간 id → 그 기간의 값 이름표들(A·B) — 자리는 placeTrendLabels가 함께 정함
  let derivedShown = false;
  let trendShown = false;
  regions.forEach((r) => {
    const po = periodOnly.includes(r);
    if (!s.periodBars && !po) return;
    const val = (m, p) => D.toMode(D.periodValue(el, m.id, p.id, r, periods), D.curValue(el, r), s.mode, v.pct);
    const close = Object.fromEntries(trendPeriods.map((p) => {
      const a = scenB ? val(scenA, p) : null;
      const b2 = scenB ? val(scenB, p) : null;
      return [p.id, D.isNum(a) && D.isNum(b2) && Math.abs(a - b2) < ySpan * 0.06];
    }));
    [scenA, ...(scenB ? [scenB] : []), ...others].forEach((m) => {
      const thin = others.includes(m);
      const off = thin ? 0 : m === scenA ? -1 : 1;
      const data = trendPeriods.map((p) => {
        const y = val(m, p);
        return { x: midYear(p) + (close[p.id] ? off : 0), y: D.isNum(y) ? y : null, derived: !!p.derived };
      });
      if (!data.some((q) => q.y != null)) return;
      trendShown = true;
      if (data.some((q) => q.derived && q.y != null)) derivedShown = true;
      datasets.push({
        key: `trend-${m.id}-${r}`, data, borderColor: thin ? alpha(m.color, 0.85) : m.color, borderWidth: thin ? 2 : 3, borderDash: dash(r),
        pointRadius: thin ? 3.5 : 5, pointHoverRadius: thin ? 3.5 : 5, pointBorderWidth: 2, pointBorderColor: m.color,
        pointBackgroundColor: data.map((q) => (q.derived ? '#ffffff' : m.color)), order: 2, spanGaps: false, tension: 0, fill: false,
      });
      if (thin || r !== s.regionA) return;   // 값 이름표는 분석 지역의 A·B만
      data.forEach((q, i) => {
        if (q.y == null) return;
        const p = trendPeriods[i];
        const other = m === scenA ? (scenB ? val(scenB, p) : null) : val(scenA, p);
        const up = !D.isNum(other) || q.y > other || (q.y === other && m === scenB);
        (labelGroups[p.id] ??= []).push({ id: `tlab-${m.id}-${p.id}`, x: q.x, y: q.y, text: fmtV(q.y), color: m.color, up, side: m === scenA && scenB ? -1 : 1 });
      });
    });
  });
  const groups = Object.values(labelGroups).sort((a, b) => a[0].x - b[0].x);   // 기간 순서(왼쪽부터)
  groups.forEach((items) => items.forEach((it) => {
    ann[it.id] = {
      type: 'label', xValue: it.x, yValue: it.y, content: [it.text], color: it.color, font: { ...TLAB_FONT },
      backgroundColor: 'rgba(255, 255, 255, 0.85)', borderRadius: 4, padding: { ...TLAB_PAD }, position: 'center',
      // 자리는 그릴 때 픽셀로 계산(화면 크기·전체화면이 바뀌면 다시 계산됨)
      xAdjust: (c) => placeTrendLabels(c.chart, groups)[it.id].dx,
      yAdjust: (c) => placeTrendLabels(c.chart, groups)[it.id].dy,
      drawTime: 'afterDatasetsDraw',
    };
  }));
  // 추세선이 있으면 현재기후 이름표는 짧게("현재기후 · 대구" — 기간은 회색 띠가 보여 줌) 해서 2030 점에 닿지 않게,
  // 아래 여유가 있으면 선 아래로
  if (trendShown && ann.curLabel && curLabelY) {
    ann.curLabel.content = [String(ann.curLabel.content[0]).replace(/ 평균\(\d{4}~\d{4}\)$/, '')];
    if (ann.curLabel.position.y === 'end' && (curLabelY.min - range.min) / ySpan >= 0.075) {
      Object.assign(ann.curLabel, { yValue: curLabelY.min, position: { ...ann.curLabel.position, y: 'start' }, yAdjust: 7 });
    }
  }
  if (ann.curLabel) {
    const cl = ann.curLabel;
    const base = cl.yAdjust;
    cl.yAdjust = (c) => curLabelAdjust(c.chart, cl, base);
  }
  // 추세선을 켜면 연도별 선(현재기후·시나리오)은 흐리게 — 추세가 먼저 눈에 들어오게
  if (s.periodBars && trendShown) {
    datasets.forEach((d) => {
      if (d.key.startsWith('A-')) d.borderColor = alpha(scenA.color, 0.3);
      else if (d.key.startsWith('B-') && scenB) d.borderColor = alpha(scenB.color, 0.3);
      else if (d.key.startsWith('oth-')) d.borderColor = alpha(manifest.scenarios.find((m) => d.key === `oth-${m.id}`)?.color ?? '#888888', 0.25);
      else if (d.key.startsWith('cur-')) d.borderColor = alpha(C_CUR, 0.3);
    });
  }

  return { datasets, ann, range, xMin, xMax, regions, compare, scenA, scenB, others, obsSeries, derivedShown, periodOnly, trendShown };
}

/** 관측 자료 이름표: "관측 · 6개 지점 평균(지점값)" */
export function obsLabelText(series) {
  return `관측 · ${series.name}(지점값)`;
}

/* ───────────── 도구 줄·범례·안내 ───────────── */

/** 그래프 안 왼쪽 위 작은 범례: 시나리오 색 점 + 이름, 추세선이 있을 때만 ●— 기간 평균 추세선(○ 앱 계산) */
function innerLegendHTML(b) {
  const items = [b.scenA, ...(b.scenB ? [b.scenB] : []), ...b.others];
  let html = items.map((m) => `<span class="li"><span class="sdot" style="--c:${esc(m.color)}"></span>${esc(m.label)}</span>`).join('');
  if (b.trendShown) {
    html += `<span class="li"><span class="tr-sw" aria-hidden="true"></span>기간 평균 추세선</span>`;
    if (b.derivedShown) html += `<span class="li"><span class="pt-sw hollow" aria-hidden="true"></span>${T.appCalc}(2061~2080)</span>`;
  }
  return html;
}

/** 그래프 보기 옵션: 4개 모두 보기 · 과거 관측 보기(1912~) · 기간 평균 추세선 보기 · ⓘ */
function toolsHTML(v, b) {
  const { s } = v;
  const series = v.stations?.series ?? {};
  const obsDisabled = !v.obsAllowed || !v.stations;
  const all4Disabled = !!s.regionB;
  // 전국처럼 연도별 값이 없는 지역만 보일 때는 기간 평균(추세선)이 유일한 자료라 늘 켜져 있음
  const barsFixed = b.periodOnly.length === b.regions.length;
  const opts = Object.entries(series).map(([k, val]) => `<option value="${esc(k)}" ${k === s.obsLayer.series ? 'selected' : ''}>${esc(val.name)}</option>`).join('');
  return `
    <label class="check${all4Disabled ? ' disabled' : ''}"><input type="checkbox" data-change="all4" data-key="all4"
      ${s.showAll4 && !all4Disabled ? 'checked' : ''} ${all4Disabled ? 'disabled' : ''}><span>4개 모두 보기</span></label>
    <label class="check${obsDisabled ? ' disabled' : ''}"><input type="checkbox" data-change="obs-on" data-key="obs-on"
      ${v.obsOn ? 'checked' : ''} ${obsDisabled ? 'disabled' : ''}><span>과거 관측 보기(1912~)</span></label>
    ${v.obsOn ? `<select data-change="obs-series" data-key="obs-series" aria-label="관측 자료 고르기">${opts}</select>` : ''}
    <label class="check${barsFixed ? ' disabled' : ''}"><input type="checkbox" data-change="period-bars" data-key="period-bars"
      ${s.periodBars || barsFixed ? 'checked' : ''} ${barsFixed ? 'disabled' : ''}><span>기간 평균 추세선 보기</span></label>
    <button class="icon-btn" data-action="graph-info" data-key="graph-info" aria-haspopup="dialog" aria-label="그래프 읽는 법">ⓘ</button>`;
}

/** 그래프 제목: 조건을 모두 담아 화면 캡처의 그림 설명이 되게 ("서울 · 평균기온 · 현재기후 대비 변화량") */
export function chartTitle(v) {
  const { s } = v;
  const nm = (c) => v.regionMeta(c)?.short ?? c;
  const where = s.regionB ? `${nm(s.regionA)}·${nm(s.regionB)} 비교` : nm(s.regionA);
  return `${where} · ${v.elMeta.name} · ${modeName(s.mode, v.pct)}`;
}

/** 그래프 아래 설명 — 그래프에 보이는 것마다 작은 견본(선·띠·바탕) + 쉬운 이름, 끝에 "예보가 아님" 한 줄 */
function noteLine(v, b) {
  const { s, manifest } = v;
  const sw = (cls, style = '') => `<span class="gk-sw ${cls}"${style ? ` style="${style}"` : ''} aria-hidden="true"></span>`;
  const key = (swatch, text) => `<span class="gk">${swatch}${esc(text)}</span>`;
  const parts = [];
  if (b.periodOnly.length) parts.push(`<b>${esc(b.periodOnly.map((r) => periodOnlyNote(v.regionMeta(r)?.short ?? r)).join(' / '))}</b>`);
  if (b.compare) parts.push(`<span class="gk txt">${esc(`실선 ${v.regionMeta(s.regionA)?.short} · 점선 ${v.regionMeta(s.regionB)?.short}`)}</span>`);
  const allPeriodOnly = b.periodOnly.length === b.regions.length;
  if (allPeriodOnly) parts.push(`<span class="gk txt">${esc(T.graphLinePeriodOnly)}</span>`);
  else {
    // 시나리오 견본: 그래프에 그린 시나리오마다 짧은 선 하나 (기본 A·B 두 색, 「4개 모두 보기」면 네 색)
    const all4 = s.showAll4 && !s.regionB;
    const ids = all4 ? manifest.scenarios.map((m) => m.id) : [s.scenA, s.scenMode === 'single' ? null : s.scenB].filter(Boolean);
    const cols = ids.map((id) => manifest.scenarios.find((m) => m.id === id)?.color).filter(Boolean);
    const scenSw = `<span class="gk-sws" aria-hidden="true">${cols.map((c) => `<span class="gk-sw sline" style="--c:${esc(c)}"></span>`).join('')}</span>`;
    if (b.obsSeries) parts.push(key(sw('obs'), T.graphKeyObs));
    parts.push(key(sw('cur'), T.graphKeyCur));
    parts.push(key(sw('band'), T.graphKeyBand));
    parts.push(key(scenSw, T.graphKeyScen));
    if (s.year == null) parts.push(key(sw('box'), T.graphKeyShade));
    if (b.trendShown) parts.push(`<span class="gk txt">${esc(T.graphLineTrend)}</span>`);
  }
  if (s.obsLayer.on && !v.obsAllowed) parts.push(`<span class="gk txt">${esc(`관측: ${v.elMeta?.kind !== 'temp' ? T.obsOnlyTemp : T.obsNeedsChg}`)}</span>`);
  if (s.regionB) parts.push(`<span class="gk txt">${esc('지역 비교 중에는 4개 모두를 쓸 수 없어요')}</span>`);
  // 연도별 선이 있으면 끝에 따로 한 줄: 기후모델 전망값이지 그해 날씨 예보가 아님
  return `<span class="gn-keys">${parts.join('')}</span>${allPeriodOnly ? '' : `<span class="gn-model">${esc(T.graphLineModel)}</span>`}`;
}

/* ───────────── 그리기 ───────────── */

function skeleton(root) {
  root.innerHTML = `
    <div class="chart-head"><h2 class="chart-title" id="chartTitle"></h2></div>
    <section class="keybar" id="keybar" aria-label="핵심 수치" aria-live="polite"></section>
    <div class="chart-tools"></div>
    <div class="chart-wrap"><canvas role="img" aria-label="연도별 값 그래프"></canvas><div class="in-legend"></div></div>
    <p class="graph-note"></p>`;
  root.dataset.built = '1';
}

function setOverlay(root, v) {
  root.querySelector(':scope > .overlay')?.remove();
  let html = '';
  if (v.elStatus === 'error') html = `<div class="overlay error"><span class="pill">${T.loadFail} <button class="chip small" data-action="retry-element">${T.retry}</button></span></div>`;
  else if (!v.el) html = `<div class="overlay"><span class="pill"><span class="spinner"></span>${T.loading}</span></div>`;
  if (html) root.insertAdjacentHTML('beforeend', html);
}

export function renderChart(root, v, actions) {
  actionsRef = actions;
  if (!v.manifest) return;
  if (!root.dataset.built) skeleton(root);
  setOverlay(root, v);
  if (!v.el) return;
  if (typeof window.Chart === 'undefined') {
    root.querySelector('.chart-wrap').innerHTML = `<p class="placeholder">그래프 도구(Chart.js)를 불러오지 못했어요. 인터넷 연결을 확인하고 새로고침해 주세요.</p>`;
    return;
  }
  lastView = v;
  const { s } = v;
  const b = build(v);

  root.querySelector('.chart-title').textContent = chartTitle(v);
  root.querySelector('.chart-tools').innerHTML = toolsHTML(v, b);
  const wrap = root.querySelector('.chart-wrap');
  wrap.classList.toggle('is-mock', !!v.mock);
  root.querySelector('.in-legend').innerHTML = innerLegendHTML(b);


  const yUnit = s.mode === 'abs' ? v.elMeta.unit : unitOf(v.elMeta, v.pct, 'change');
  const yTitle = `${yUnit} (${modeName(s.mode, v.pct)})`;
  const xStep = b.xMax - b.xMin > 120 ? 20 : 10;

  if (!chart) {
    const ctx = root.querySelector('canvas');
    window.Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    window.Chart.defaults.font.size = 14;
    window.Chart.defaults.color = '#4b5262';
    chart = new window.Chart(ctx, {
      type: 'line',
      data: { datasets: [] },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        parsing: false,
        normalized: true,
        events: ['click'],
        layout: { padding: { top: 6, right: 10, left: 2 } },
        plugins: { legend: { display: false }, tooltip: { enabled: false }, annotation: { annotations: {} } },
        scales: {
          x: { type: 'linear', ticks: { includeBounds: false, callback: (val) => String(val), maxRotation: 0, font: { size: 14 } }, grid: { color: '#eceff3' } },
          y: { ticks: { maxTicksLimit: 7, font: { size: 14 } }, grid: { color: '#eceff3' }, title: { display: true, text: '', font: { size: 14 } } },
        },
        onClick: (evt, _els, ch) => {
          const { left, right, top, bottom } = ch.chartArea;
          if (evt.x < left - 6 || evt.x > right + 6 || evt.y < top - 6 || evt.y > bottom + 6) return;
          const sx = ch.scales.x;
          const year = Math.round(sx.getValueForPixel(evt.x));
          actionsRef?.setYear(Math.min(sx.max, Math.max(sx.min, year)));
        },
      },
    });
  }
  chart.data.datasets = b.datasets;
  const o = chart.options;
  o.scales.x.min = b.xMin;
  o.scales.x.max = b.xMax;
  o.scales.x.ticks.stepSize = xStep;
  o.scales.y.min = b.range.min;
  o.scales.y.max = b.range.max;
  o.scales.y.title.text = yTitle;
  o.plugins.annotation.annotations = b.ann;
  chart.resize();
  chart.update('none');

  root.querySelector('.graph-note').innerHTML = noteLine(v, b);
  root.querySelector('canvas').setAttribute('aria-label', `${v.elMeta.name} 연도별 그래프, ${b.xMin}~${b.xMax}년, ${yTitle}`);
}
