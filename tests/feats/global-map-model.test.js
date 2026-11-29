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

test('Canvas 网格只绘制当前列表筛选允许的点位', async () => {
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

test('地图按宽度等比铺满，容器较矮时保留比例并上下裁剪', async () => {
  const { MapView } = await import('../../extension/src/feats/system/map/render.js');
  const { CELL_ASPECT } = await import('../../extension/src/core/map.js');
  const view = {
    _fitWidth: true,
    _gridSpan: () => ({ top: 0, bot: 988 }),
    _w: 816,
    _h: 400,
    cols: 204,
    zoom: 1,
  };
  assert.equal(MapView.prototype._scale.call(view), 816 / (204 * CELL_ASPECT));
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
  await new Promise((resolve) => setImmediate(resolve));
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
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(intel.ship(SHIP_ID).detail.memberCount, 2);
});

test('901 增量归并处理 addPoints/updatePoints，游戏应答不重复吃 pointList', async () => {
  globalThis.window = { addEventListener() {} };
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
