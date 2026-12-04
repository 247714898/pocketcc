// heroRecruit（英雄招募每日免费）纯函数单测：配置归一 + 免费单抽请求体逐键对齐 + 三池可领判据 + 排空计划 + 冷却唤醒排程。
// 判据字段值取自真人录制 861 应答（rec/11819197501063/dashcam-rec-20261204T181949-英雄招募.ndjson），不臆造。
// 断言的是「可领判定、计划与择时唤醒」；发包形态由 replay 对拍覆盖。重点回归：普通领后 5 分钟冷却须被精确排程（旧版只盯高级→漏领）。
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
  cooldownMs,
  poolReadyAt,
  advancedCooldownMs,
  poolGate,
  nextReadyMs,
  idleDelay,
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

// ── 排程唤醒（本 bug 的修复核心：普通领后 5 分钟冷却必须被纳入 idleDelay，旧版只盯高级 → 睡成日界漏领）──
test('cooldownMs：epoch 在未来→(v-now)*1000+缓冲；已过/相等/0/缺→0', () => {
  assert.equal(cooldownMs(300, NOW), 0); // 录制态：过去 epoch → 已可领
  assert.equal(cooldownMs(NOW, NOW), 0);
  assert.equal(cooldownMs(0, NOW), 0);
  const ms = cooldownMs(NOW + 300, NOW);
  assert.ok(ms > 300000 && ms <= 320000, '5 分钟冷却含缓冲约 300~320s');
});

test('poolReadyAt：按池号取对应 *FreeEndTime 原值；无应答→0', () => {
  assert.equal(poolReadyAt(1, REC), 300);
  assert.equal(poolReadyAt(2, REC), 1796020734);
  assert.equal(poolReadyAt(4, REC), 300);
  assert.equal(poolReadyAt(1, null), 0);
});

test('poolGate：普通 quota=剩余、技能 quota=cap-已用、高级 quota 恒 1（开启时）；ready 同可领判据，关池 quota=0', () => {
  const all = { normal: true, advanced: true, skill: true };
  assert.deepEqual(poolGate(1, all, REC, NOW, 1), { ready: true, quota: 5 });
  assert.deepEqual(poolGate(4, all, REC, NOW, 3), { ready: true, quota: 3 }); // cap3-已用0
  assert.deepEqual(poolGate(2, all, REC, NOW, 1), { ready: true, quota: 1 });
  // 领后冷却在未来：quota>0 但 ready=false（这正是需要被 nextReadyMs 唤醒的态）
  assert.deepEqual(
    poolGate(1, all, { hero1FreeEndTime: NOW + 300, hero1FreeTodayNum: 4 }, NOW, 1),
    { ready: false, quota: 4 },
  );
  // 关池 → quota 0、ready false
  assert.equal(poolGate(1, { normal: false, advanced: true, skill: true }, REC, NOW, 1).quota, 0);
});

test('回归·普通领后 5 分钟冷却须精确唤醒：idleDelay 落在 ~5min（<15min 巡检），不再睡成日界', () => {
  const all = { normal: true, advanced: true, skill: true };
  const postNormal = {
    hero1FreeEndTime: NOW + 300, // 普通领一次 → 5 分钟冷却到点
    hero1FreeTodayNum: 4, // 剩 4 次
    hero2FreeEndTime: NOW + 50000, // 高级已领，冷却很久后
    heroSkillFreeEndTime: NOW + 600, // 技能已领 1，10 分钟后到点
    heroSkillFreeTodayNum: 1,
  };
  assert.deepEqual(planPools(all, postNormal, NOW, 5), []); // 当前无可领
  const nr = nextReadyMs(all, postNormal, NOW, 5);
  assert.ok(nr > 300000 && nr <= 320000, '取最早到点池=普通 ~5min');
  const dl = idleDelay(all, postNormal, NOW, 5);
  assert.ok(dl > 300000 && dl < 900000, 'idleDelay=普通冷却点（约 5min，<15min 巡检兜底）');
});

test('nextReadyMs：取各待冷却池最早到点；已可领/无额度/不可判的池不贡献 → 全不贡献返 Infinity', () => {
  const all = { normal: true, advanced: true, skill: true };
  // 普通无额度、技能 cap=0 不可判、仅高级 1 小时后到点
  const d = {
    hero1FreeEndTime: NOW + 9999,
    hero1FreeTodayNum: 0,
    hero2FreeEndTime: NOW + 3600,
    heroSkillFreeEndTime: NOW + 1200,
    heroSkillFreeTodayNum: 0,
  };
  const nr = nextReadyMs(all, d, NOW, 0);
  assert.ok(nr >= 3600000 && nr <= 3660000, '≈1 小时后高级到点（唯一贡献者）');
  // 普通处于可领态（epoch 过去）→ 归领取分支处理，不作为唤醒点；其余关池 → Infinity
  assert.equal(nextReadyMs({ normal: true, advanced: false, skill: false }, REC, NOW, 1), Infinity);
});

test('idleDelay：三池均无额度/不可判且无未来冷却点 → 日界兜底（≥IDLE，封顶 WAIT_CAP），不长睡空转也不短睡', () => {
  const all = { normal: true, advanced: true, skill: true };
  const exhausted = {
    hero1FreeEndTime: NOW + 1,
    hero1FreeTodayNum: 0, // 普通领完
    hero2FreeEndTime: 0, // 高级无数据（不可判定，不贡献）
    heroSkillFreeEndTime: NOW + 1,
    heroSkillFreeTodayNum: 5, // 技能领满（cap=5）
  };
  const dl = idleDelay(all, exhausted, NOW, 5);
  assert.ok(dl >= 900000, '无可排冷却点 → 日界兜底（≥15min）');
  assert.ok(dl <= 7200000, '封顶 WAIT_CAP=120min');
});
