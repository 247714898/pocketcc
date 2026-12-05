// 小BOSS 选择（面板 bossPickIds → 运行时常量 boss.pickIds 白名单）离线单测。
// 判据三层：
//   ① util.bossPickOk 纯函数——空清单=不限；勾中放行；大BOSS（表 region===21 征服者）恒放行；表行缺失 fail-open；
//   ② index.js toModuleCfg——multiopts 原值收敛为正整数去重白名单，且不污染 BOSS_AUTO 固定档；
//   ③ 面板契约——defaults.bossPickIds 空数组、fields 声明 multiopts。
// feat 模块 import 链会触浏览器全局（constants.js 末尾 re-export core/util.js），故先最小桩化再动态 import。
import { test } from 'node:test';
import assert from 'node:assert/strict';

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

const { bossPickOk } = await import('../../extension/src/feats/activity/secret-realm/util.js');
await import('../../extension/src/feats/activity/secret-realm/index.js');
const { reactor } = await import('../../extension/src/core/reactor.js');
const C = await import('../../extension/src/feats/activity/secret-realm/constants.js');

const CONQ = C.BOSS_REGION_CONQUEROR;

test('常量契约：TABLE_BOSS=enigma_realm_boss，征服者 region=21（源码 PabWorldUINew 口径）', () => {
  assert.equal(C.TABLE_BOSS, 'enigma_realm_boss');
  assert.equal(CONQ, 21);
});

test('bossPickOk：空清单=不限，任意 bossId 放行（默认全打）', () => {
  assert.equal(bossPickOk([], 12, { region: 2 }, CONQ), true);
  assert.equal(bossPickOk(null, 12, null, CONQ), true);
  assert.equal(bossPickOk(undefined, 12, { region: 2 }, CONQ), true);
});

test('bossPickOk：非空清单只放行勾中的小BOSS，未勾的拦', () => {
  assert.equal(bossPickOk([11, 12], 12, { region: 2 }, CONQ), true, '勾中的小BOSS 放行');
  assert.equal(bossPickOk([11, 12], 13, { region: 2 }, CONQ), false, '未勾的小BOSS 拦下');
});

test('bossPickOk：大BOSS（region===21）与表行缺失均 fail-open 恒打', () => {
  assert.equal(bossPickOk([11], 9, { region: CONQ }, CONQ), true, '大BOSS 不受白名单约束');
  assert.equal(bossPickOk([11], 9, null, CONQ), true, '表行缺失（表未就绪）fail-open');
  assert.equal(bossPickOk([11], 9, undefined, CONQ), true);
  assert.equal(bossPickOk([11], 9, { region: 0 }, CONQ), false, 'region 非征服者=小BOSS，照白名单');
});

test('toModuleCfg：bossPickIds（multiopts number[]）→ boss.pickIds 正整数去重；空/非法回 []', () => {
  const spec = reactor.list().find((s) => s.id === 'secretRealm');
  assert.ok(spec && typeof spec.toModuleCfg === 'function');
  const out = spec.toModuleCfg({ bossPickIds: [12, 12, 0, -3, '11', 2.9] });
  assert.deepEqual(out.boss.pickIds, [12, 11, 2], '去重、丢非正、字符串数字归一、小数取整');
  assert.deepEqual(spec.toModuleCfg({}).boss.pickIds, [], '缺省=不限');
  assert.deepEqual(spec.toModuleCfg({ bossPickIds: '12' }).boss.pickIds, [], '非数组=不限');
  assert.deepEqual(spec.toModuleCfg({ bossPickIds: [NaN, Infinity] }).boss.pickIds, []);
});

test('toModuleCfg：pickIds 注入不污染 BOSS_AUTO 固定档（enabled/order/maxRounds/stone/relocate/feed 不变）', () => {
  const spec = reactor.list().find((s) => s.id === 'secretRealm');
  const a = spec.toModuleCfg({ bossPickIds: [5] });
  assert.equal(a.boss.enabled, true);
  assert.equal(a.boss.order, 'guard');
  assert.equal(a.boss.maxRounds, 0);
  assert.equal(a.boss.stone, true);
  assert.equal(a.boss.relocate, false);
  assert.equal(a.boss.feed, true);
  const b = spec.toModuleCfg({});
  assert.deepEqual(b.boss.pickIds, [], '上一次调用不影响下一次（不共享可变数组）');
  assert.notEqual(a.boss, b.boss);
});

test('面板契约：defaults.bossPickIds 空数组；fields 声明 multiopts「小BOSS 选择」', () => {
  const spec = reactor.list().find((s) => s.id === 'secretRealm');
  assert.deepEqual(spec.defaults.bossPickIds, [], '默认不限（老用户升级后行为不变）');
  const f = spec.fields.find((x) => x.key === 'bossPickIds');
  assert.ok(f, '面板必须有 bossPickIds 字段');
  assert.equal(f.type, 'multiopts');
  assert.equal(typeof f.options, 'function', '选项运行时枚举 enigma_realm_boss（表离线无数据）');
});
