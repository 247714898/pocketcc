// heroRecruit（英雄招募每日免费）纯函数单测：配置归一 + 免费单抽请求体逐键对齐 + 三池可领判据 + 排空计划 + 高级冷却择时。
// 判据字段值取自真人录制 861 应答（rec/11819197501063/dashcam-rec-20261204T181949-英雄招募.ndjson），不臆造。
// 断言的是「可领判定与计划」，不含发包形态与周期择时曲线（后者由 replay 对拍覆盖）。
// feat 模块 import 链会触到浏览器全局（reactor/storage/bus），故先最小桩化 window/document/chrome，再动态 import 取导出纯函数。
import { test } from 'node:test';
import assert from 'node:assert/strict';

// ── 浏览器全局最小桩（模块加载期需要，函数体不触碰）─────────────────────
globalThis.window = globalThis.window || {
  addEventListener() {},
  removeEventListener() {},
  location: { href: '' },
  document: {},
};
globalThis.document = globalThis.document || {
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
  head: { appendChild() {} },
  body: { appendChild() {} },
  addEventListener() {},
  querySelector: () => null,
};
globalThis.chrome = globalThis.chrome || {
  runtime: { id: 'test', sendMessage() {}, getURL: (s) => s, onMessage: { addListener() {} } },
};

// core 链里的 session 等模块在 import 期就挂常驻 setInterval——只对测试 harness 的定时器
// unref（否则 node --test 进程永不退出），不参与被测逻辑。
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const h = realSetInterval(fn, ms, ...rest);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
};

const mod = await import('../../extension/src/feats/player/hero-recruit/index.js');
const {
  normalize,
  recruitBody,
  normalReady,
  advancedReady,
  skillReady,
  planPools,
  advancedCooldownMs,
} = mod;

// 录制里 861 应答 ts=1796379594368ms → 服务器秒口径
const NOW = 1796379594;
// 录制原样字段快照（首轮三池全部可领）
const REC = {
  hero1FreeEndTime: 300,
  hero1FreeTodayNum: 5,
  hero2FreeEndTime: 1796020734,
  heroSkillFreeEndTime: 300,
  heroSkillFreeTodayNum: 0,
};

test('normalize：三池默认开，仅显式 false 才关；enabled 等非范围键忽略', () => {
  assert.deepEqual(normalize(undefined), { normal: true, advanced: true, skill: true });
  assert.deepEqual(normalize({}), { normal: true, advanced: true, skill: true });
  assert.deepEqual(normalize({ normal: false, skill: false }), {
    normal: false,
    advanced: true,
    skill: false,
  });
  assert.deepEqual(normalize({ enabled: true }), { normal: true, advanced: true, skill: true });
});

test('recruitBody：逐键对齐录制（键序 extractId,num,useDiamond,isFree,useHaveNum；isFree 恒 true、num 恒 1、钻石/背包恒 false）', () => {
  assert.deepEqual(Object.keys(recruitBody(4)), [
    'extractId',
    'num',
    'useDiamond',
    'isFree',
    'useHaveNum',
  ]);
  assert.deepEqual(recruitBody(1), {
    extractId: 1,
    num: 1,
    useDiamond: false,
    isFree: true,
    useHaveNum: false,
  });
});

test('normalReady：录制态 hero1FreeTodayNum=5>0 且 EndTime(300)<ServerTime → 可领；剩余归 0 → 不可领', () => {
  assert.equal(normalReady(REC, NOW), true);
  assert.equal(normalReady({ ...REC, hero1FreeTodayNum: 0 }, NOW), false);
  assert.equal(normalReady({}, NOW), false);
});

test('advancedReady：hero2FreeEndTime 为过去 epoch 秒 → 可领；未来时刻 → 不可领；0/缺字段不可判定不领', () => {
  assert.equal(advancedReady(REC, NOW), true); // 1796020734 < NOW
  assert.equal(advancedReady({ hero2FreeEndTime: NOW + 3600 }, NOW), false);
  assert.equal(advancedReady({ hero2FreeEndTime: 0 }, NOW), false);
  assert.equal(advancedReady({}, NOW), false);
});

test('skillReady：cap>0 且 今日已用<cap 且 免费时刻已过 → 可领；cap<=0 判不可判定一律不领', () => {
  assert.equal(skillReady(REC, NOW, 1), true); // 0<1 且 300<NOW
  assert.equal(skillReady({ ...REC, heroSkillFreeTodayNum: 1 }, NOW, 1), false); // 已领满
  assert.equal(skillReady(REC, NOW, 0), false); // 上限缺读 → 宁可不领
  assert.equal(skillReady(REC, NOW + 1, 1), true);
});

test('advancedCooldownMs：冷却在未来→返回 (v-now)*1000+缓冲；已过/0/缺→0', () => {
  assert.equal(advancedCooldownMs(REC, NOW), 0); // 录制态已可领
  const cd = advancedCooldownMs({ hero2FreeEndTime: NOW + 3600 }, NOW);
  assert.ok(cd >= 3600000 && cd <= 3600000 + 60000, '约 1 小时后到点，含缓冲');
  assert.equal(advancedCooldownMs({}, NOW), 0);
});

test('planPools：全开且三池都可领→[普通,高级,技能研究]；逐池关闭或不可领→剔除；cap=0 技能不入选', () => {
  const all = { normal: true, advanced: true, skill: true };
  assert.deepEqual(
    planPools(all, REC, NOW, 1).map((p) => p.extractId),
    [1, 2, 4],
  );
  assert.deepEqual(
    planPools({ normal: false, advanced: true, skill: true }, REC, NOW, 1).map((p) => p.extractId),
    [2, 4],
  );
  // 普通已耗尽（剩余 0）→ 仅高级+技能
  assert.deepEqual(
    planPools(all, { ...REC, hero1FreeTodayNum: 0 }, NOW, 1).map((p) => p.extractId),
    [2, 4],
  );
  // 技能上限读不到 → 技能剔除，普通/高级不受影响
  assert.deepEqual(
    planPools(all, REC, NOW, 0).map((p) => p.extractId),
    [1, 2],
  );
  assert.deepEqual(planPools(all, null, NOW, 1), []);
});
