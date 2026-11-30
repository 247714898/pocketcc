/**
 * 军级商城 3 级强化箱子自动领取（默认关闭，每周一服务器日界）。
 *
 * 协议（公开 H5 源码 + dashcam 20261128T180656 实录）：
 *   V1 NET.send 818 GoldBuyItem {shopId:70100,amount:1,isVip:1}；
 *   10410 PUSH_SHOP_BUY_LIMIT 的 shoplimit[].buyTimes 是本周已领次数，实录连续 1→5。
 * 只领 VIP_SHOP 中 price_shop=0 / refresh_type=2 / item_id=1700013 且军级达标的商品，
 * 每轮严格按服务器周限镜像递减，最多 5 次；捕获原生回调让游戏商城自行刷新，并关闭奖励弹窗。
 */
import { CODE_NOT_SENT, rejectText } from '../../../core/util.js';
import { createLog } from '../../../core/log.js';
import { gameData } from '../../../core/game-api.js';
import { reactor } from '../../../core/reactor.js';
import { createCycle } from '../../../core/cycle.js';
import { militaryShopNative } from './api.js';
import { CMD_GOLD_BUY_ITEM, PUSH_SHOP_BUY_LIMIT, SHOP_ID, WEEKLY_LIMIT } from './constants.js';

const log = createLog('MILITARY-SHOP');
const IDLE_TICK_MS = 15 * 60 * 1000;
const TRANSIENT_RETRY_MS = 20 * 1000;
const WEEK_ANCHOR_BUFFER_MS = 60 * 1000;

/** @type {object|null} pocketcc.net 网络底座 */
var net = null;
/** @type {object|null} reactor 上下文 */
var ctxRef = null;
/** @type {object} 原生领取桥；符号漂移时退回直发 */
var nativeBridge = militaryShopNative;

/** @returns {boolean} 当前激活是否存活 */
function aliveFn() {
  return ctxRef ? ctxRef.alive() : false;
}

/** @returns {number} 睡到服务器周界后的毫秒数；时钟缺失退巡检 */
function sleepToReset(resetTs) {
  var now = gameData.serverTime();
  return resetTs > now && now > 0
    ? Math.max((resetTs - now) * 1000 + WEEK_ANCHOR_BUFFER_MS, 1000)
    : IDLE_TICK_MS;
}

/**
 * 发一次 818；优先重放游戏原生成功回调，捕获失败仍直发，不阻断自动领取。
 * @returns {Promise<object>} Ret {code,data,ok}
 */
async function claimOnce() {
  if (!net) return { ok: false, code: CODE_NOT_SENT };
  var native = null;
  try {
    native = nativeBridge.prepareClaim();
  } catch (e) {
    log.warn('native claim prepare threw: %s', e && e.message);
  }
  var body = native ? native.data : { shopId: SHOP_ID, amount: 1, isVip: 1 };
  var opts = {
    protocol: native ? native.protocol : 'send',
    onError: function (err) {
      log.warn('cmd 818 send threw: %s', err && err.message);
    },
  };
  if (native) {
    opts.nativeTarget = native.target;
    opts.nativeCallback = native.callback;
  }
  return net.sendGuarded(CMD_GOLD_BUY_ITEM, body, opts);
}

/** @returns {Promise<number>} 下拍延迟（毫秒） */
async function cycleRun() {
  var signal = ctxRef ? ctxRef.signal : null;
  var now = gameData.serverTime();
  var state = gameData.militaryShopChest(SHOP_ID);
  if (!now || !state || state.resetTs <= now) {
    log.debug('military shop state/week reset unavailable; poll later.');
    return IDLE_TICK_MS;
  }
  if (!state.eligible) {
    log.debug('military shop chest not eligible (vip/config gate).');
    return sleepToReset(state.resetTs);
  }
  if (state.remaining <= 0) {
    log.debug('military shop chest resolved. bought=%d/%d.', state.bought, state.limit);
    return sleepToReset(state.resetTs);
  }

  var claimed = 0;
  while (claimed < WEEKLY_LIMIT && aliveFn() && !(signal && signal.aborted)) {
    state = gameData.militaryShopChest(SHOP_ID);
    if (!state || !state.eligible || state.resetTs <= now || state.remaining <= 0) break;
    var ret = await claimOnce();
    if (!ret || ret.code !== 0) {
      if (!ret || ret.code === CODE_NOT_SENT) {
        log.warn('cmd 818 transient; re-read limit before retry.');
        return TRANSIENT_RETRY_MS;
      }
      log.info('cmd 818 rejected. code=%d;data=%s', ret.code, rejectText(ret) || '-');
      return IDLE_TICK_MS;
    }
    claimed++;
    // showReward=false 已避免新弹窗；这里只收当前顶层奖励窗，兼容领取前已打开的旧奖励面板。
    nativeBridge.closeReward();
    log.info('military shop chest claimed (%d/%d).', state.bought + 1, state.limit);
    var after = gameData.militaryShopChest(SHOP_ID);
    // 10410 通常先于 818 应答到达；若镜像尚未递减，停止本轮，绝不靠本地计数超发。
    if (!after || after.bought <= state.bought || after.resetTs !== state.resetTs) break;
  }
  return claimed > 0 ? 0 : TRANSIENT_RETRY_MS;
}

const cycle = createCycle({
  log: log,
  alive: aliveFn,
  run: cycleRun,
  fallback: IDLE_TICK_MS,
});

/** @param {object} ctx reactor 上下文 @returns {boolean} */
function install(ctx) {
  ctxRef = ctx;
  net = ctx.net;
  nativeBridge = ctx.militaryShopNative || militaryShopNative;
  if (!net || !net.install()) {
    net = null;
    log.warn('install failed: pocketcc.net unavailable.');
    return false;
  }
  log.info('installed.');
  return true;
}

/** @param {object} ctx reactor 上下文 */
function run(ctx) {
  ctxRef = ctx;
  ctx.on.push(PUSH_SHOP_BUY_LIMIT, function () {
    if (aliveFn()) cycle.kick();
  });
  log.info('started; weekly chest shopId=%d.', SHOP_ID);
  cycle.kick();
}

reactor.register({
  id: 'militaryShopGift',
  label: '军级商城3级强化箱子',
  storageKey: 'pocketcc.feat.militaryShopGift',
  symbols: ['dataCenter', 'tableManager', 'tableName', 'militaryShopNative?'],
  places: ['base', 'world'],
  kinds: ['homeland'],
  offInCombat: false,
  defaults: { enabled: false },
  fields: [
    {
      key: '_militaryShopInfo',
      type: 'text',
      label: '本周',
      get: function () {
        var state = gameData.militaryShopChest(SHOP_ID);
        if (!state || state.resetTs <= gameData.serverTime()) return '等待刷新';
        if (!state.eligible) return '未达领取条件';
        return state.remaining > 0
          ? '待领取 ' + state.remaining + ' 次'
          : '已领取 ' + state.bought + '/' + state.limit + ' 次';
      },
    },
  ],
  toModuleCfg: function (c) {
    return { enabled: !!(c && c.enabled) };
  },
  install: install,
  run: run,
});

export { cycleRun, install as installForTest };
