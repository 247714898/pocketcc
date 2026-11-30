// 军级商城 3 级强化箱子：周限投影、818 原生捕获、每周最多 5 次与奖励窗关闭回归。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

globalThis.window = globalThis.window || {
  addEventListener() {},
  removeEventListener() {},
  location: { href: '' },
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
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...rest) => {
  const h = realSetInterval(fn, ms, ...rest);
  if (h && typeof h.unref === 'function') h.unref();
  return h;
};

const NOW = 1795860600;
const RESET = 1795968000;
const shopRow = {
  id: 70100,
  price_shop: 0,
  refresh_type: 2,
  item_id: 1700013,
  need_vip_level: 3,
  buy_limit: 5,
};
const userData = {
  VipLevel: 3,
  shopBuyLimitMapping: {},
  ShopWeekEndTiem: RESET,
};
const eventCalls = [];
const rewardInfo = { name: 'CommonRewardPanel' };
const otherInfo = { name: 'OtherPanel' };
const uiManager = {
  CurrentUIDataInfo: rewardInfo,
  DataPool: { CommonRewardPanel: {} },
  LoadingPanel: {},
  CloseUI(info) {
    eventCalls.push('close:' + info.name);
  },
};

let transport;
let sent;
let pending;
const shopController = {
  goldBuyItemByVipShopId(shopId, amount, showReward, done) {
    const callback = function (ret) {
      if (ret.s === 0 && ret.d) {
        eventCalls.push('Item_Buy_CallBack:' + shopId);
        if (showReward) uiManager.OpenUI(rewardInfo, {});
        if (done) done(true);
      }
    };
    transport.send(818, { shopId, amount, isVip: 1 }, null, callback);
  },
};
function ShopController() {}
ShopController.Instance = shopController;

const modules = {
  ShopController: { default: ShopController },
  NetMgr: { NET: null },
  NetReciver: { getInstance: () => ({ onMessage() {} }) },
  UIManager: { default: { Instance: () => uiManager } },
  UIDataInfo: { UIDataInfo: { CommonRewardPanel: rewardInfo, OtherPanel: otherInfo } },
  TableManager: {
    TABLE: {
      getTableDataById(table, id) {
        return table === 'VIP_SHOP' && String(id) === '70100' ? shopRow : null;
      },
    },
  },
  TableName: { TableName: { VIP_SHOP: 'VIP_SHOP' } },
  DataCenter: { DATA: { UserData: userData, ServerTime: NOW } },
};
globalThis.__require = (name) => modules[name] || null;

const { gameData } = await import('../../extension/src/core/game-api.js');
const { netApi } = await import('../../extension/src/core/net.js');
const { reprobe } = await import('../../extension/src/core/acl-engine.js');
const { militaryShopNative } =
  await import('../../extension/src/feats/player/military-shop-gift/api.js');
const { MENU, collectFeatureIds } = await import('../../extension/src/core/menu.js');
const { reactor } = await import('../../extension/src/core/reactor.js');
const feat = await import('../../extension/src/feats/player/military-shop-gift/index.js');

const originalMilitary = gameData.militaryShopChest;
const originalServerTime = gameData.serverTime;
let state;
let alive;
let closeCalls;
let sentClaims;
let respond;
const fakeNet = {
  install: () => true,
  async sendGuarded(cmd, data, opts) {
    sentClaims.push({ cmd, data, protocol: opts.protocol });
    return respond(cmd, data);
  },
};
const fakeNative = {
  prepareClaim() {
    return {
      cmd: 818,
      data: { shopId: 70100, amount: 1, isVip: 1 },
      target: null,
      callback() {},
      protocol: 'send',
    };
  },
  closeReward() {
    closeCalls++;
    return { ok: true };
  },
};
feat.installForTest({ alive: () => alive, net: fakeNet, militaryShopNative: fakeNative });

beforeEach(() => {
  state = {
    shopId: 70100,
    eligible: true,
    bought: 0,
    remaining: 5,
    limit: 5,
    resetTs: RESET,
  };
  alive = true;
  closeCalls = 0;
  sentClaims = [];
  eventCalls.length = 0;
  gameData.serverTime = () => NOW;
  gameData.militaryShopChest = () => ({ ...state });
  respond = async () => {
    state.bought++;
    state.remaining = Math.max(0, state.limit - state.bought);
    return { ok: true, code: 0, data: { reward: { items: [] } } };
  };
  userData.VipLevel = 3;
  userData.shopBuyLimitMapping = {};
  userData.ShopWeekEndTiem = RESET;
  Object.assign(shopRow, {
    price_shop: 0,
    refresh_type: 2,
    item_id: 1700013,
    need_vip_level: 3,
    buy_limit: 5,
  });
  transport = {
    _heartbeatCode: 0,
    checkRequestIdNoRes: () => false,
    send(cmd, data, target, callback) {
      sent.push({ cmd, data, target, callback });
      pending = callback;
      return true;
    },
    sendPBV2() {
      throw new Error('military chest must use V1 send');
    },
  };
  sent = [];
  pending = null;
  modules.NetMgr.NET = transport;
  reprobe('NetMgr.NET');
  reprobe('ShopController.Instance.goldBuyItemByVipShopId');
  reprobe('UIManager.default');
  reprobe('UIDataInfo.UIDataInfo');
  assert.equal(netApi.install(), true);
});

afterEach(() => {
  netApi.uninstall();
  Object.assign(gameData, {
    militaryShopChest: originalMilitary,
    serverTime: originalServerTime,
  });
});

test('ACL 投影严格校验免费、周刷、道具、军级与 5 次周限', () => {
  gameData.militaryShopChest = originalMilitary;
  assert.deepEqual(gameData.militaryShopChest(70100), state);
  userData.shopBuyLimitMapping = { 70100: 4 };
  assert.equal(gameData.militaryShopChest(70100).remaining, 1);
  userData.VipLevel = 2;
  assert.equal(gameData.militaryShopChest(70100).eligible, false);
  userData.VipLevel = 3;
  shopRow.price_shop = 1;
  assert.equal(gameData.militaryShopChest(70100).eligible, false);
  shopRow.price_shop = 0;
  shopRow.item_id = 1;
  assert.equal(gameData.militaryShopChest(70100).eligible, false);
});

test('准备 818 零发包，showReward=false，恢复 V1 发送入口', () => {
  const original = transport.send;
  const native = militaryShopNative.prepareClaim();
  assert.ok(native);
  assert.equal(native.cmd, 818);
  assert.deepEqual(native.data, { shopId: 70100, amount: 1, isVip: 1 });
  assert.equal(transport.send, original);
  assert.equal(sent.length, 0);
});

test('818 应答重放原生回调，不弹奖励窗并关闭顶层奖励面板', async () => {
  const native = militaryShopNative.prepareClaim();
  const promise = netApi.sendGuarded(native.cmd, native.data, {
    protocol: native.protocol,
    nativeTarget: native.target,
    nativeCallback: native.callback,
  });
  pending({ s: 0, d: JSON.stringify({ reward: { items: [] } }) });
  assert.equal((await promise).ok, true);
  assert.deepEqual(eventCalls, ['Item_Buy_CallBack:70100']);
  uiManager.CurrentUIDataInfo = otherInfo;
  assert.equal(militaryShopNative.closeReward().err, 'not_top');
  uiManager.CurrentUIDataInfo = rewardInfo;
  assert.equal(militaryShopNative.closeReward().ok, true);
  assert.deepEqual(eventCalls, ['Item_Buy_CallBack:70100', 'close:CommonRewardPanel']);
});

test('一轮按服务器镜像领满 5 次，每次关闭奖励窗并立即复核', async () => {
  assert.equal(await feat.cycleRun(), 0);
  assert.equal(sentClaims.length, 5);
  assert.equal(closeCalls, 5);
  assert.equal(state.bought, 5);
  assert.equal(state.remaining, 0);
  for (const item of sentClaims) {
    assert.deepEqual(item, {
      cmd: 818,
      data: { shopId: 70100, amount: 1, isVip: 1 },
      protocol: 'send',
    });
  }
});

test('已领 4 次只补 1 次；已领满不再发包', async () => {
  state.bought = 4;
  state.remaining = 1;
  assert.equal(await feat.cycleRun(), 0);
  assert.equal(sentClaims.length, 1);
  assert.equal(closeCalls, 1);
  sentClaims = [];
  closeCalls = 0;
  assert.ok((await feat.cycleRun()) > 0);
  assert.equal(sentClaims.length, 0);
});

test('原生符号漂移时直发兜底，仍关闭奖励窗并复核周限', async () => {
  const prepare = fakeNative.prepareClaim;
  fakeNative.prepareClaim = () => null;
  try {
    assert.equal(await feat.cycleRun(), 0);
    assert.equal(sentClaims.length, 5);
    assert.equal(closeCalls, 5);
    assert.deepEqual(sentClaims[0].data, { shopId: 70100, amount: 1, isVip: 1 });
    assert.equal(sentClaims[0].protocol, 'send');
  } finally {
    fakeNative.prepareClaim = prepare;
  }
});

test('周限镜像未递减时立即停发，不靠本地计数超领', async () => {
  respond = async () => ({ ok: true, code: 0, data: { reward: {} } });
  assert.equal(await feat.cycleRun(), 0);
  assert.equal(sentClaims.length, 1);
  assert.equal(closeCalls, 1);
});

test('业务拒绝不重发，未达条件/周界过期不发', async () => {
  respond = async () => ({ ok: false, code: 7, data: {} });
  assert.ok((await feat.cycleRun()) > 0);
  assert.equal(sentClaims.length, 1);
  state.eligible = false;
  sentClaims = [];
  assert.ok((await feat.cycleRun()) > 0);
  assert.equal(sentClaims.length, 0);
  state.eligible = true;
  state.resetTs = NOW;
  assert.ok((await feat.cycleRun()) > 0);
  assert.equal(sentClaims.length, 0);
});

test('面板集成：玩家基础设置、注册、默认关闭、远程入口装配', () => {
  assert.ok(collectFeatureIds({ children: MENU }).includes('militaryShopGift'));
  const spec = reactor.list().find((s) => s.id === 'militaryShopGift');
  assert.equal(spec.defaults.enabled, false);
  assert.ok(spec.symbols.includes('militaryShopNative?'));
  const entry = readFileSync(
    new URL('../../extension/src/remote.entry.js', import.meta.url),
    'utf8',
  );
  assert.match(entry, /feats\/player\/military-shop-gift\/index\.js/);
});
