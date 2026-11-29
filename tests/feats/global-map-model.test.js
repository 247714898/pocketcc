// 全局地图 A/B 表格的领域模型回归：雪花 ID、外来船判据、轮次区间、133/157 拆分与 fmt 9 持久化。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  int64String,
  decodeShipStartMs,
  isIncomingLocalShip,
  estimateRoundRange,
  deriveFieldDurationSeconds,
  formatRoundRange,
} from '../../extension/src/feats/system/map/ship-model.js';
import {
  normalizeSubs,
  classifyPoint,
  isSoloEnemy,
} from '../../extension/src/feats/system/map/map-meta.js';

const SHIP_ID = '4949456280778406913';

test('Int64 高低位用 BigInt 拼装，19 位 ID 不经过 Number', () => {
  assert.equal(int64String(SHIP_ID), SHIP_ID);
  assert.equal(int64String(4949456280778406913n), SHIP_ID);
  // 与 BigInt(SHIP_ID) 等价的 {_low,_high}，断言往返后仍逐字相等。
  const n = BigInt(SHIP_ID);
  const low = Number(BigInt.asIntN(32, n & 0xffffffffn));
  const high = Number(BigInt.asIntN(32, (n >> 32n) & 0xffffffffn));
  assert.equal(int64String({ _low: low, _high: high }), SHIP_ID);
});

test('雪花 ID 解码开始时间与 11-28 11:23:03 真值一致', () => {
  const expected = Date.parse('2026-11-28T11:23:03+08:00');
  const actual = decodeShipStartMs(SHIP_ID);
  assert.ok(Math.abs(actual - expected) < 1000, `actual=${actual}, expected=${expected}`);
  assert.equal(decodeShipStartMs('not-a-snowflake'), 0);
});

test('外来本区飞船必须同时满足 133、k=本服、fSid 外服', () => {
  const point = { pointType: 133, k: 4402, extData: { marchId: SHIP_ID, fSid: 4030 } };
  assert.equal(isIncomingLocalShip(point, 4402), true);
  assert.equal(isIncomingLocalShip(point, 4336), false);
  assert.equal(isIncomingLocalShip({ ...point, extData: { fSid: 4402 } }, 4402), false);
  assert.equal(isIncomingLocalShip({ ...point, pointType: 157 }, 4402), false);
  assert.equal(isIncomingLocalShip({ ...point, m: { marchId: SHIP_ID, fSid: 4030 } }, 4402), true);
});

test('轮次按 Δ1=90s、D=38/50/61 给出快慢区间并钳制在 1~10', () => {
  const start = decodeShipStartMs(SHIP_ID);
  const first = estimateRoundRange(start, start + 90 * 1000);
  assert.deepEqual([first.lo, first.mid, first.hi], [1, 1, 1]);
  const mid = estimateRoundRange(start, start + (90 + 50 * 3) * 1000);
  assert.deepEqual([mid.lo, mid.mid, mid.hi], [3, 4, 4]);
  assert.ok(mid.lo <= mid.mid && mid.mid <= mid.hi);
  const late = estimateRoundRange(start, start + 3600 * 1000);
  assert.deepEqual([late.lo, late.mid, late.hi], [10, 10, 10]);
});

test('21379 死亡轮次反解 D，并用该场节奏收窄后续推算', () => {
  const start = decodeShipStartMs(SHIP_ID);
  const d = deriveFieldDurationSeconds(start, start + (90 + 50 * 3.5) * 1000, 4);
  assert.ok(Math.abs(d - 50) < 1e-9);
  assert.equal(deriveFieldDurationSeconds(start, start, 0), 0);
  const range = estimateRoundRange(start, start + (90 + 245) * 1000, { fieldDurationSeconds: d });
  assert.equal(range.calibrated, true);
  assert.ok(range.lo <= range.mid && range.mid <= range.hi);
  assert.equal(
    formatRoundRange(range, 0),
    range.lo === range.hi ? `第 ${range.mid} 轮` : `第 ${range.lo}~${range.hi} 轮`,
  );
  assert.equal(formatRoundRange(range, 4), '第 4 轮');
});

test('hideEndTime 校正中档并触发终局提示', () => {
  const start = decodeShipStartMs(SHIP_ID);
  const hideEnd = start + 600 * 1000;
  const range = estimateRoundRange(start, hideEnd - 60 * 1000, { hideEndMs: hideEnd });
  assert.equal(range.endingSoon, true);
  assert.equal(range.remainingMs, 60 * 1000);
  assert.equal(range.mid, 9);
});

test('133/157 拆分，旧 p_treasure 偏好迁移为两个独立开关', () => {
  assert.deepEqual(normalizeSubs(['p_treasure']), ['p_treasure_ship', 'p_sea_treasure']);
  assert.deepEqual(normalizeSubs(['p_treasure_ship', 'bad-key']), ['p_treasure_ship']);
  assert.equal(classifyPoint({ pointType: 133 }).key, 'p_treasure_ship');
  assert.equal(classifyPoint({ pointType: 157 }).key, 'p_sea_treasure');
});

test('落单敌人：100 级、有主野外、非本人非本盟、距群体定位至少 180 格', () => {
  const e = { pointType: 1, level: 100, oid: 9, aid: null, cellX: 190, cellY: 100 };
  const group = { x: 200, y: 100 };
  assert.equal(isSoloEnemy(e, { selfPid: 1, selfAid: 2 }, group), true);
  assert.equal(isSoloEnemy({ ...e, level: 99 }, { selfPid: 1, selfAid: 2 }, group), false);
  assert.equal(isSoloEnemy({ ...e, aid: 3 }, { selfPid: 1, selfAid: 2 }, group), false);
  assert.equal(isSoloEnemy(e, { selfPid: 9, selfAid: 2 }, group), false);
  assert.equal(isSoloEnemy({ ...e, cellX: 179 }, { selfPid: 1, selfAid: 2 }, group), false);
  assert.equal(isSoloEnemy(e, { selfPid: 1, selfAid: 2 }, null), false);
});

test('fmt 9 持久化保留联盟 tag 与字符串飞船 ID，并兼容读取 fmt 8', async () => {
  globalThis.window = { addEventListener() {} };
  const { MapStore } = await import('../../extension/src/feats/system/map/store.js');
  const store = new MapStore();
  store.loadedVk = 4402;
  store.upsertPoint(
    {
      x: 70,
      y: 528,
      k: 4402,
      pointType: 133,
      v: 1,
      extData: { marchId: SHIP_ID, fSid: 4030, hideEndTime: 1795836676, marchSize: 2 },
    },
    4402,
  );
  store.upsertPoint(
    {
      x: 388,
      y: 402,
      k: 4402,
      pointType: 1,
      v: 1,
      p: { pid: 15634285891828, aid: 401082764, a_tag: 'HIOI', playerInfo: '{"username":"灰狼"}' },
    },
    4402,
  );
  const saved = store.serialize();
  assert.equal(saved.fmt, 9);
  const restored = new MapStore();
  restored.loadedVk = 4402;
  restored.deserialize(saved, 4402);
  const ship = Array.from(restored.entities.values()).find((e) => e.pointType === 133);
  const city = Array.from(restored.entities.values()).find((e) => e.pointType === 1);
  assert.equal(ship.ext.marchId, SHIP_ID);
  assert.equal(ship.ext.fSid, 4030);
  assert.equal(city.atag, 'HIOI');

  const legacy = new MapStore();
  legacy.loadedVk = 4402;
  legacy.deserialize({ ...saved, fmt: 8, at: undefined, ex: undefined }, 4402);
  const legacyCity = Array.from(legacy.entities.values()).find((e) => e.pointType === 1);
  assert.equal(legacyCity.atag, null);
  assert.equal(Array.from(legacy.entities.values()).find((e) => e.pointType === 133).ext, null);
});

test('夺宝页取消 8 秒自动轮询，只在主动扫描或游戏自发应答时更新', () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/global-map.js', import.meta.url),
    'utf8',
  );
  assert.equal(src.includes('pollActivityViewport'), false);
  assert.equal(src.includes('}, 8000)'), false);
  assert.match(src, /检测到新的夺宝飞船汇入，请点击「开始扫描」更新/);
});

test('地图恢复常驻停止按钮与原 Canvas 网格，不再使用 SVG 图表', () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  assert.match(src, /act-stop" disabled>停止扫描/);
  assert.equal(src.includes('pcg-mapsvg'), false);
  assert.equal(src.includes('每 8 秒刷新'), false);
  assert.match(src, /this\.view\.setAllowedPoints/);
  assert.match(src, /pcg-player-namewrap/);
  assert.match(src, /role="separator" aria-orientation="horizontal"/);
  assert.match(src, /setPointerCapture/);
});

test('列表作用域生效时 Canvas 只绘制允许的点位', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const draws = [];
  const context = {
    setTransform() {},
    clearRect() {},
    beginPath() {},
    arc() {
      draws.push(1);
    },
    fill() {},
  };
  const oldDocument = globalThis.document;
  globalThis.document = {
    createElement() {
      return { width: 0, height: 0, getContext: () => context };
    },
  };
  try {
    const view = {
      store: {
        entities: new Map([
          ['keep', { cellX: 1, cellY: 2, vk: 4402, k: 4402, pointType: 1, oid: 9, level: 100 }],
          ['drop', { cellX: 3, cellY: 4, vk: 4402, k: 4402, pointType: 1, oid: 9, level: 100 }],
          [
            'other-server',
            { cellX: 1, cellY: 2, vk: 4336, k: 4336, pointType: 1, oid: 9, level: 100 },
          ],
        ]),
      },
      allowedPoints: null,
      activeVk: 4402,
      shieldMode: 'has',
      shieldMs: null,
      levelMin: 101,
      _ctx: { selfPid: 1, selfAid: 2, selfServer: 4402 },
      enabledSubs: new Set(),
      showOther: false,
      selfPid: 1,
      selfAid: 2,
      ownerMode: 'self',
      _w: 20,
      _h: 20,
      _dpr: 1,
      entityCanvas: null,
      _entityDirty: true,
      _viewSig: '',
      _pointKey: MapView.prototype._pointKey,
      _w2s: () => ({ x: 5, y: 5 }),
      _viewSigNow: () => 'test',
      invalidate() {},
    };
    MapView.prototype.setAllowedPoints.call(view, [{ cx: 1, cy: 2, k: 4402 }]);
    MapView.prototype._rebuildEntities.call(view);
    assert.equal(draws.length, 1);
  } finally {
    globalThis.document = oldDocument;
  }
});

test('地图按视口长宽分别适配：最小缩放整图铺满，格子横向拉宽', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const view = {
    _fitWidth: true,
    _gridSpan: () => ({ top: 0, bot: 988 }),
    _w: 816,
    _h: 400,
    cols: 204,
    zoom: 1,
  };
  // y：整图（含图外 padding）高度贴合视口
  assert.equal(MapView.prototype._scale.call(view), 400 / 988);
  // x：整图宽度贴合视口（格子随视口比例拉宽，不再按 CELL_ASPECT 保真）
  assert.equal(MapView.prototype._scaleX.call(view), 816 / 204);
});

test('基地兵力复用战力大数字方案，914gg 且最多保留两位小数', async () => {
  const { formatTroops } = await import('../../extension/src/feats/system/map/map-overlay.js');
  const { fmtLargeNum } = await import('../../extension/src/core/map.js');
  const samples = [
    Number('9.146530424947573e35'),
    Number('9.146530424947573e34'),
    Number('9.146530424947573e33'),
    123456,
    0,
    null,
  ];
  for (const value of samples) assert.equal(formatTroops(value), fmtLargeNum(value));
  assert.equal(formatTroops(samples[0]), '914gg');
  assert.equal(formatTroops(samples[1]), '91.4gg');
  assert.equal(formatTroops(samples[2]), '9.14gg');
  assert.equal(formatTroops(0), '0');
});

test('地图与表格分隔条按比例调整，并保留表格最小可用高度', async () => {
  const { MapOverlay } = await import('../../extension/src/feats/system/map/map-overlay.js');
  const attrs = {};
  const overlay = {
    _body: { clientHeight: 1000 },
    _wrap: { style: {} },
    _splitter: {
      offsetHeight: 10,
      style: {},
      setAttribute: (key, value) => {
        attrs[key] = value;
      },
    },
    _mapRatio: 0.58,
    _syncCanvas() {},
  };
  MapOverlay.prototype._applyMapRatio.call(overlay);
  assert.equal(overlay._wrap.style.height, '549px');
  assert.equal(attrs['aria-valuenow'], '549');

  overlay._mapRatio = 1;
  MapOverlay.prototype._applyMapRatio.call(overlay);
  assert.equal(overlay._wrap.style.height, '696px');

  overlay._mapRatio = 0;
  MapOverlay.prototype._applyMapRatio.call(overlay);
  assert.equal(overlay._wrap.style.height, '160px');
});

test('MapIntel 解析 630 的 JSON 字符串应答并补全联盟全名', async () => {
  const { MapIntel } = await import('../../extension/src/feats/system/map/map-intel.js');
  const sent = [];
  const intel = new MapIntel({
    sendGuarded: async (cmd, body) => {
      sent.push([cmd, body]);
      return {
        ok: true,
        data: JSON.stringify({ allianceName: '测试联盟全名', allianceTag: 'TEST' }),
      };
    },
    onChange() {},
  });
  intel.ensurePlayers([{ id: '42', aid: 7 }]);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.deepEqual(sent, [[630, { uid: '42' }]]);
  assert.equal(intel.player('42').allianceName, '测试联盟全名');
});

test('MapIntel 外来船 marchSize 为 0 时按 7571 infos 名单计算真实人数', async () => {
  const { MapIntel } = await import('../../extension/src/feats/system/map/map-intel.js');
  const intel = new MapIntel({
    sendGuarded: async (cmd) => {
      if (cmd === 7571) {
        return {
          ok: true,
          data: {
            crossTreasurePointInfo: {
              mainUid: '42',
              infos: [
                { uid: '42', playerInfo: JSON.stringify({ username: '玩家甲' }) },
                { uid: '43', playerInfo: JSON.stringify({ username: '玩家乙' }) },
              ],
              marchSize: 0,
              round: 0,
            },
          },
        };
      }
      return { ok: false };
    },
    onChange() {},
  });
  intel.ensureShips([{ id: SHIP_ID }], 4402);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(intel.ship(SHIP_ID).detail.memberCount, 2);
});

test('MapIntel 合并连续详情通知，reset 取消待发刷新', async () => {
  const { MapIntel } = await import('../../extension/src/feats/system/map/map-intel.js');
  let changes = 0;
  const intel = new MapIntel({
    sendGuarded: async () => ({ ok: true, data: { allianceName: '联盟' } }),
    onChange: () => changes++,
  });
  intel.ensurePlayers([
    { id: '1', aid: 1 },
    { id: '2', aid: 2 },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(changes, 0);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(changes, 1);
  intel.ensurePlayers([{ id: '3', aid: 3 }]);
  intel.reset();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(changes, 1);
});

test('表格网格按 fr 铺满，隐藏页不重建 DOM，时钟不逐秒重绘筛选表', async () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  assert.match(src, /Math\.max\(1, this\._widths\[tab\]\[c\.key\]\) \+ 'fr'/);
  assert.match(src, /if \(tab !== this\._tab\) return/);
  assert.match(src, /count !== this\._filterCounts\.player/);
  assert.match(src, /overflow-x:hidden/);
  assert.match(src, /\.pcg-titlebar\{/);
  assert.match(src, /\.pcg-toolbar\{/);
});

test('向下拖动分隔条放大地图，向上拖动收小地图', async () => {
  const { MapOverlay } = await import('../../extension/src/feats/system/map/map-overlay.js');
  const listeners = {};
  const el = {
    offsetHeight: 10,
    classList: { add() {}, remove() {} },
    setAttribute() {},
    hasPointerCapture: () => false,
    addEventListener: (name, fn) => {
      listeners[name] = fn;
    },
  };
  const overlay = {
    _splitter: el,
    _body: { clientHeight: 1000 },
    _mapRatio: 0.5,
    _applyMapRatio() {},
  };
  MapOverlay.prototype._wireSplitter.call(overlay);
  listeners.pointerdown({
    button: 0,
    pointerId: 1,
    clientY: 100,
    preventDefault() {},
    stopPropagation() {},
  });
  listeners.pointermove({ pointerId: 1, clientY: 160, preventDefault() {} });
  assert.ok(Math.abs(overlay._mapRatio - 0.5634) < 0.001);
  listeners.pointermove({ pointerId: 1, clientY: 40, preventDefault() {} });
  assert.ok(Math.abs(overlay._mapRatio - 0.4366) < 0.001);
  listeners.keydown({ key: 'ArrowDown', preventDefault() {} });
  assert.ok(Math.abs(overlay._mapRatio - 0.4566) < 0.001);
  listeners.keydown({ key: 'ArrowUp', preventDefault() {} });
  assert.ok(Math.abs(overlay._mapRatio - 0.4366) < 0.001);
});

test('块内清扫只查矩形格子，并保留本轮已确认与块外点', async () => {
  globalThis.window = { addEventListener() {} };
  const { MapStore } = await import('../../extension/src/feats/system/map/store.js');
  const store = new MapStore();
  store.loadedVk = 4402;
  store.meta.cols = 20;
  store.meta.rows = 20;
  const point = (x, y) => ({ x: x * 2, y, pointType: 1, k: 4402, v: 1 });
  store.upsertPoint(point(2, 3), 4402, 1); // 块内旧点
  store.upsertPoint(point(3, 3), 4402, 2); // 块内但已在本轮确认
  store.upsertPoint(point(12, 13), 4402, 1); // 块外
  assert.equal(store.purgeRange(4402, 2, 3, 3, 2, 2), 1);
  assert.equal(store.entities.has('4402:62'), false);
  assert.equal(store.entities.has('4402:63'), true);
  assert.equal(store.entities.has('4402:272'), true);
});

test('相同筛选点位不重复标脏 Canvas；位置变化仍重建', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  let invalidations = 0;
  const view = {
    allowedPoints: null,
    _pointKey: MapView.prototype._pointKey,
    _entityDirty: false,
    invalidate: () => invalidations++,
  };
  MapView.prototype.setAllowedPoints.call(view, [{ cx: 1, cy: 2, k: 4402 }]);
  MapView.prototype.setAllowedPoints.call(view, [{ cx: 1, cy: 2, k: 4402 }]);
  assert.equal(invalidations, 1);
  MapView.prototype.setAllowedPoints.call(view, [{ cx: 2, cy: 2, k: 4402 }]);
  assert.equal(invalidations, 2);
});

test('静态底图缓存签名覆盖 DPR 与扫描网格几何', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const view = {
    zoom: 1,
    panX: 0,
    panY: 0,
    _w: 800,
    _h: 500,
    _dpr: 1,
    cols: 204,
    rows: 476,
    showGrid: true,
    _gg: { nx: 7, ny: 13, gw: 116.57, gh: 76, offY: 0 },
    _viewSigNow: MapView.prototype._viewSigNow,
  };
  const initial = MapView.prototype._baseSigNow.call(view);
  view._dpr = 2;
  assert.notEqual(MapView.prototype._baseSigNow.call(view), initial);
  view._dpr = 1;
  view._gg = { ...view._gg, gh: 80 };
  assert.notEqual(MapView.prototype._baseSigNow.call(view), initial);
  view._gg = { ...view._gg, gh: 76 };
  view.showGrid = false;
  assert.notEqual(MapView.prototype._baseSigNow.call(view), initial);
});

test('扫描动画以 30ms 最小间隔绘制，减少动态效果时不限帧', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const callbacks = [];
  const oldRaf = globalThis.requestAnimationFrame;
  const nowDescriptor = Object.getOwnPropertyDescriptor(performance, 'now');
  let now = 0;
  globalThis.requestAnimationFrame = (callback) => {
    callbacks.push(callback);
    return callbacks.length;
  };
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  try {
    const drawTimes = [];
    const view = {
      _raf: null,
      _reduceMotion: false,
      scanning: true,
      _trail: [],
      _lastDrawAt: 0,
      _draw: () => drawTimes.push(now),
      invalidate: MapView.prototype.invalidate,
    };
    MapView.prototype.invalidate.call(view);
    now = 10;
    callbacks.shift()();
    now = 20;
    callbacks.shift()();
    assert.deepEqual(drawTimes, []);
    now = 40;
    callbacks.shift()();
    now = 55;
    MapView.prototype.invalidate.call(view);
    now = 70;
    callbacks.shift()();
    assert.deepEqual(drawTimes, [40, 70]);

    view._reduceMotion = true;
    now = 71;
    MapView.prototype.invalidate.call(view);
    callbacks.shift()();
    assert.deepEqual(drawTimes, [40, 70, 71]);
  } finally {
    if (oldRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = oldRaf;
    if (nowDescriptor) Object.defineProperty(performance, 'now', nowDescriptor);
    else delete performance.now;
  }
});

test('901 增量归并处理 addPoints/updatePoints，游戏应答不重复吃 pointList', async () => {
  const { ingestWorldInfo } = await import('../../extension/src/feats/system/map/scanner.js');
  const { mapStore } = await import('../../extension/src/feats/system/map/store.js');
  mapStore.entities.clear();
  mapStore.loadedVk = 4402;
  const p1 = {
    x: 70,
    y: 528,
    k: 4402,
    pointType: 133,
    v: 1,
    extData: { marchId: SHIP_ID, fSid: 4030 },
  };
  const p2 = {
    x: 72,
    y: 528,
    k: 4402,
    pointType: 133,
    v: 1,
    extData: { marchId: '4949454225317954053', fSid: 4353 },
  };
  assert.equal(ingestWorldInfo({ pointList: [p1], addPoints: [p2] }, 4402, 1, false), 1);
  assert.equal(mapStore.entities.size, 1);
  assert.equal(ingestWorldInfo({ updatePoints: [{ ...p2, v: 2 }] }, 4402, 1, false), 1);
  assert.equal(Array.from(mapStore.entities.values())[0].v, 2);
  assert.equal(ingestWorldInfo({ pointList: [p1] }, 4402, 1, false), 0);
});

test('搜索模式位于列表面板头部，工具栏不承载标签栏', () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  const listAt = src.indexOf('<div class="pcg-list">');
  const headAt = src.indexOf('pcg-listhead', listAt);
  const paneAt = src.indexOf('id="pcg-pane-player"');
  assert.ok(listAt > 0 && headAt > listAt && headAt < paneAt);
  const head = src.slice(headAt, paneAt);
  assert.match(head, /pcg-mode-label">搜索模式/);
  assert.match(head, /class="pcg-modes" role="tablist"/);
  const toolbar = src.slice(src.indexOf('<div class="pcg-toolbar"'), listAt);
  assert.equal(toolbar.includes('pcg-modes'), false);
  assert.match(src, /modes\.addEventListener\('click'/);
  assert.match(src, /modes\.addEventListener\('keydown'/);
  assert.equal(src.includes('pcg-tabs'), false);
  assert.equal(src.includes('pcg-foot'), false);
  assert.equal(src.includes('pcg-window-letter'), false);
});

test('矩形实体查询只访问覆盖格，清扫后不返回已删点', async () => {
  globalThis.window = { addEventListener() {} };
  const { MapStore } = await import('../../extension/src/feats/system/map/store.js');
  const store = new MapStore();
  store.loadedVk = 4402;
  store.meta.cols = 20;
  store.meta.rows = 20;
  const point = (x, y, v) => ({ x: x * 2, y, pointType: 1, k: 4402, v });
  store.upsertPoint(point(2, 3, 1), 4402, 1);
  store.upsertPoint(point(3, 3, 1), 4402, 1);
  store.upsertPoint(point(12, 13, 1), 4402, 1);
  assert.deepEqual(
    store.entitiesInRange(4402, 2, 3, 2, 1).map((e) => e.cellX),
    [2, 3],
  );
  assert.equal(store.entitiesInRange(4336, 0, 0, 20, 20).length, 0);
  store.purgeRange(4402, 2, 3, 2, 1, 2);
  assert.equal(store.entitiesInRange(4402, 2, 3, 2, 1).length, 0);
  assert.equal(store.entitiesInRange(4402, 12, 13, 1, 1).length, 1);
});

test('列表作用域实体渲染按目标点反查，不再遍历整桶或视口全部点', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const calls = [];
  let rangeCalls = 0;
  const context = { setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {} };
  const oldDocument = globalThis.document;
  globalThis.document = {
    createElement: () => ({ width: 0, height: 0, getContext: () => context }),
  };
  try {
    const view = {
      store: {
        loadedVk: 4402,
        entities: new Map(),
        pointAt(...args) {
          calls.push(args);
          return [{ cellX: 2, cellY: 3, vk: 4402, k: 4402, pointType: 1 }][0];
        },
        entitiesInRange() {
          rangeCalls++;
          return [];
        },
      },
      allowedPoints: new Set(['4402:2:3']),
      activeVk: 4402,
      _ctx: {},
      _w: 100,
      _h: 80,
      _dpr: 1,
      entityCanvas: null,
      _entityDirty: true,
      _viewSig: '',
      _pointKey: MapView.prototype._pointKey,
      _s2w: (x, y) => ({ x, y }),
      _w2s: () => ({ x: 10, y: 10 }),
      _viewSigNow: () => 'test',
    };
    MapView.prototype._rebuildEntities.call(view);
    assert.equal(rangeCalls, 0);
    assert.deepEqual(calls, [[4402, 2, 3]]);
  } finally {
    globalThis.document = oldDocument;
  }
});

test('详情查询失败后退避，不会每次列表刷新都重试', async () => {
  const { MapIntel } = await import('../../extension/src/feats/system/map/map-intel.js');
  let sent = 0;
  const intel = new MapIntel({
    sendGuarded: async () => {
      sent++;
      return { ok: false };
    },
    onChange() {},
  });
  intel.ensurePlayers([{ id: '42', aid: 7 }]);
  await new Promise((resolve) => setImmediate(resolve));
  intel.ensurePlayers([{ id: '42', aid: 7 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent, 1);
  assert.ok(intel._playerRetryAt.get('42') > Date.now());
});

test('扫描中取消周期整桶快照，并跳过扫描 901 的二次消费', () => {
  const scanner = readFileSync(
    new URL('../../extension/src/feats/system/map/scanner.js', import.meta.url),
    'utf8',
  );
  const globalMap = readFileSync(
    new URL('../../extension/src/feats/system/map/global-map.js', import.meta.url),
    'utf8',
  );
  assert.equal(scanner.includes('doneCount % 10 === 0'), false);
  assert.match(scanner, /if \(!running\) await mapStore\.persist\(\)/);
  assert.match(globalMap, /ctx\.on\.req\(CMD_GET_WORLD_INFO/);
  assert.match(globalMap, /if \(isScanResponse\(ev\)\) return/);
  assert.match(globalMap, /scanReqLog\[i\]\.ts <= ev\.reqTime/);
  assert.match(globalMap, /scanReqLog\.splice\(index, 1\)/);
  assert.match(globalMap, /scanner\.isCurrentRequest\(ev\.data\)/);
  assert.match(scanner, /export function isCurrentRequest\(data\)/);
  assert.match(scanner, /activeRequestBody === data/);
  assert.match(globalMap, /refreshListBlock\(b\)/);
  assert.match(globalMap, /entitiesInRange\(env\.vk, b\.cx0/);
  assert.match(
    globalMap,
    /if \(scanner\.isRunning\(\)\) scanner\.stop\(\);\s*\/\/ 停扫只阻止下一块[\s\S]*?await scanner\.whenIdle\(\);[\s\S]*?await mapStore\.clearPersisted\(\)/,
  );
});

test('停止扫描后 whenIdle 仍等待在飞 901 归并和块内收尾', async () => {
  const scanner = await import('../../extension/src/feats/system/map/scanner.js');
  const { mapStore } = await import('../../extension/src/feats/system/map/store.js');
  mapStore.entities.clear();
  mapStore.loadedVk = 4402;
  let release;
  let blockDone = false;
  let sentBody = null;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const ctx = {
    net: {
      sendGuarded: (_cmd, body) => {
        sentBody = body;
        return pending;
      },
    },
  };
  assert.equal(
    scanner.start(
      ctx,
      { k: 4402, dwellMs: 800, jitterMs: 0 },
      {
        onBlock: () => {
          blockDone = true;
        },
      },
    ),
    true,
  );
  assert.equal(scanner.isBusy(), true);
  assert.equal(scanner.isCurrentRequest(sentBody), true);
  assert.equal(scanner.isCurrentRequest({ ...sentBody }), false);
  let idle = false;
  const firstWait = scanner.whenIdle().then(() => {
    idle = true;
  });
  const secondWait = scanner.whenIdle();
  scanner.stop();
  await Promise.resolve();
  assert.equal(scanner.isRunning(), false);
  assert.equal(idle, false);
  assert.equal(blockDone, false);

  release({ ok: true, code: 0, data: { pointList: [] } });
  await Promise.all([firstWait, secondWait]);
  assert.equal(idle, true);
  assert.equal(blockDone, true);
  assert.equal(scanner.isBusy(), false);
  await scanner.whenIdle(); // 收手后再次等待立即完成
});

test('扫描中定位不再停扫，非正视角号不触发切区换桶', () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/global-map.js', import.meta.url),
    'utf8',
  );
  const locate = src.slice(
    src.indexOf('async function locateCell'),
    src.indexOf('/** handlers 回调面'),
  );
  assert.equal(locate.includes('scanner.stop()'), false);
  assert.match(locate, /await scanner\.whenIdle\(\)/);
  assert.match(src, /if \(nk <= 0 \|\| nk === lastVk\) return;/);
  assert.match(src, /return v > 0 \? v : scanner\.currentK\(\) \|\| 0;/);
  assert.match(src, /if \(vk > 0 && vk !== lastVk\) onViewChange\(vk\);/);
  const world = readFileSync(
    new URL('../../extension/src/core/acl/world.js', import.meta.url),
    'utf8',
  );
  assert.match(world, /if \(v > 0\) return v;/);
});

test('地图默认展示扫描到的全部点位，只有搜索/筛选时才跟随列表收窄', () => {
  const src = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  const fn = src.slice(
    src.indexOf('_renderMapPoints(players, ships)'),
    src.indexOf('_paintTable(tab'),
  );
  assert.match(fn, /this\.view\.setAllowedPoints\(null\)/);
  assert.match(src, /_listScopeOn\(\)/);
});

test('扫描只入库玩家城池与夺宝飞船，地图按当前页类型收口', () => {
  const scanner = readFileSync(
    new URL('../../extension/src/feats/system/map/scanner.js', import.meta.url),
    'utf8',
  );
  assert.match(
    scanner,
    /KEEP_POINT_TYPES = new Set\(\[CITY_POINT_TYPE, TREASURE_SHIP_POINT_TYPE\]\)/,
  );
  assert.match(scanner, /KEEP_POINT_TYPES\.has\(Number\(p && p\.pointType\)\)/);
  const render = readFileSync(
    new URL('../../extension/src/feats/system/map/render.js', import.meta.url),
    'utf8',
  );
  assert.match(render, /setPointTypes\(types\)/);
  assert.match(render, /this\.pointTypes\.has\(Number\(e\.pointType\)\)/);
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  assert.match(overlay, /tab === 'ship' \? \[TREASURE_SHIP_POINT_TYPE\] : \[CITY_POINT_TYPE\]/);
  assert.match(overlay, /this\.view\.setPointTypes\(this\._pointTypesOf\(this\._tab\)\)/);
});

test('玩家表按联盟/名称/UID/等级/战力/兵力/护盾/坐标排列，表头带排序标记', () => {
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  const cols = overlay.slice(
    overlay.indexOf('const PLAYER_COLS'),
    overlay.indexOf('const SHIP_COLS'),
  );
  const labels = [
    '联盟名称',
    '玩家名称',
    'UID',
    '玩家等级',
    '基地战力',
    '基地兵力',
    '护盾时间',
    '坐标定位',
  ];
  let last = -1;
  for (const label of labels) {
    const at = cols.indexOf(`label: '${label}'`);
    assert.ok(at > last, `${label} 列缺失或顺序不对`);
    last = at;
  }
  assert.match(overlay, /class="arrow\$\{active \? ' on' : ''\}"/);
  assert.match(overlay, /'⇅'/);
});

test('最小缩放整图铺满显示区域：横向按视口宽度拉宽，缩放与复位以 MIN_ZOOM 为下限', () => {
  const render = readFileSync(
    new URL('../../extension/src/feats/system/map/render.js', import.meta.url),
    'utf8',
  );
  // 宽度优先：y 基准 = 高度适配，x 基准 = 宽度适配（zoom=1 即整图长宽贴合面板）
  assert.match(
    render,
    /const base = this\._fitWidth \? heightFit : Math\.min\(widthFit, heightFit\)/,
  );
  assert.match(
    render,
    /_scaleX\(\) \{\s*return this\._fitWidth \? \(this\._w \/ this\.cols\) \* this\.zoom/,
  );
  assert.match(render, /x: this\._w \/ 2 \+ \(wx - this\.cols \/ 2\) \* this\._scaleX\(\)/);
  assert.match(render, /this\.zoom = Math\.max\(MIN_ZOOM, Math\.min\(MAX_ZOOM/);
  const fit = render.slice(render.indexOf('fit() {'), render.indexOf('toggleGrid()'));
  assert.match(fit, /this\.zoom = MIN_ZOOM/);
  // 不再存在动态最小缩放函数（最小缩放即全图铺满，无二次下限）
  assert.doesNotMatch(render, /_minZoom/);
});

test('工具栏进度条常驻，独立状态角标已移除', () => {
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  const globalMap = readFileSync(
    new URL('../../extension/src/feats/system/map/global-map.js', import.meta.url),
    'utf8',
  );
  assert.match(overlay, /<span class="pcg-prog"><span class="pcg-text">/);
  assert.match(overlay, /\.pcg-track\{[^}]*height:9px/);
  // fill 必须 display:block，inline span 上 width/height 不生效会永远空条
  assert.match(overlay, /\.pcg-fill\{display:block;height:100%/);
  assert.doesNotMatch(overlay, /pcg-status/);
  assert.doesNotMatch(overlay, /setStatus\(/);
  assert.doesNotMatch(globalMap, /overlay\.setStatus/);
});

test('列表筛选分组：等级 ≥N 与护盾三态独立生效，落单筛选项移除', () => {
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  assert.match(overlay, /pcg-fgroup" role="group" aria-label="等级过滤"/);
  assert.match(overlay, /pcg-fnum pcg-lvmin/);
  assert.match(overlay, /pcg-fgroup" role="group" aria-label="护盾过滤"/);
  assert.doesNotMatch(overlay, /data-pfilter="solo"/);
  assert.match(
    overlay,
    /this\._playerLevelMin != null && !\(Number\(p\.level\) >= this\._playerLevelMin\)/,
  );
  assert.match(
    overlay,
    /this\._playerLevelMin = isFinite\(v\) && v >= 0 \? Math\.floor\(v\) : null/,
  );
  assert.match(overlay, /return this\._playerFilter !== 'all' \|\| this\._playerLevelMin != null/);
});

test('表头支持组合排序：Shift+点击追加次级键并标序号', () => {
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  assert.match(overlay, /player: \{ keys: \[\{ key: 'name', dir: 1 \}\] \}/);
  assert.match(overlay, /if \(e\.shiftKey\) \{/);
  assert.match(overlay, /st\.keys\.push\(\{ key, dir: this\._defaultDir\(key\) \}\)/);
  assert.match(overlay, /for \(const st of keys\)/);
  assert.match(overlay, /sortKeys\.length > 1 \? idx \+ 1 : ''/);
});

test('等级输入隐藏数字步进器，列表滚动条为细窄深色样式', () => {
  const overlay = readFileSync(
    new URL('../../extension/src/feats/system/map/map-overlay.js', import.meta.url),
    'utf8',
  );
  // number 输入框：隐藏上下步进箭头，去掉外观控件
  assert.match(overlay, /\.pcg-fnum::-webkit-inner-spin-button[^{]*\{-webkit-appearance:none/);
  assert.match(overlay, /appearance:textfield/);
  // 列表滚动条：细窄、深色滑块、无两端箭头按钮
  assert.match(overlay, /\.pcg-tablewrap::-webkit-scrollbar\{width:8px/);
  assert.match(overlay, /\.pcg-tablewrap::-webkit-scrollbar-button\{display:none;\}/);
  assert.match(overlay, /scrollbar-width:thin/);
});

test('组合排序按主键→次键依次比较', async () => {
  const { MapOverlay } = await import('../../extension/src/feats/system/map/map-overlay.js');
  const view = {
    _sort: {
      player: {
        keys: [
          { key: 'name', dir: 1 },
          { key: 'level', dir: -1 },
        ],
      },
    },
    _compareBy: MapOverlay.prototype._compareBy,
  };
  const rows = [
    { name: 'b', level: 90 },
    { name: 'a', level: 90 },
    { name: 'a', level: 95 },
  ];
  const sorted = MapOverlay.prototype._sortRows.call(view, rows, 'player');
  assert.deepEqual(
    sorted.map((r) => r.name + r.level),
    ['a95', 'a90', 'b90'],
  );
});
