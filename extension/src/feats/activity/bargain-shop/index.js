/**
 * 惊喜折扣砍价（惊喜折扣商城「砍一刀」，默认关闭，活动设置 → 基础设置）
 *
 * 玩法：活动期内，玩家把「惊喜折扣商城」商品卡分享到聊天（全频道），他人点卡片「砍一刀」帮其降价、
 *   砍的人得一份奖励（源码 `bargain_reward`）。本功能监听聊天消息，见到砍价分享卡即按协议砍一刀，
 *   不点卡、不开 UI、不移动。
 *
 * 触发源：聊天消息（频道 push 与私聊 pm 两类信封都订阅——用户要求「所有频道都砍」）。
 *   判据：`llm.t===ChatShareLinkType.BARGAIN(3)` 或带 `bargain_aid`（core/chat/classify 同口径）。
 *   分享者 uid = 消息发件人（FUuid）；自己的分享跳过（砍自己无意义/必拒）。
 *
 * 协议（公开 H5 game-subpack2.js `ActivityDiscountShopBargainPanel.onBtnBargainClick` 实证）：
 *   4124 RequestId.BARGAINSHOP_BARGAIN（V1 JSON，`NET.send`）：
 *     {aid:Number(bargain_aid), item_id:Number(bargain_item_id), uid:Number(FUuid)}，
 *     应答 s===0 成功、d(JSON) 含 bargain_reward。业务拒绝（已砍/次数满/未开）不重试。
 *
 * 调度：边沿触发（聊天 push 驱动），无周期扫描，不套 createCycle。多卡串行 drain，
 *   收到卡立即发 4124（不拟手速延时）；4124 在途闸门回 CODE_NOT_SENT，退避 3s 重试（总尝试至多 3 次）。
 *   pause 由 runSeq 收手，未发出的卡回队保留，resume 后续跑。
 *   只在活动窗口内动作（见 constants.WINDOW_*）。
 *
 * 打折券门槛：4124 每刀消耗 1 张「打折券」。背包 0 张不发（入队前置闸门 + 发送前复查，按可用数预扣）；
 *   服端仍回 bf_discount20（本地镜像滞后）时置 blocked，直到背包读数变化（用户兑换到券）才恢复。
 *
 * 合规：只读游戏镜像（经 ACL，见 api.js）+ 直发 4124，不 OpenUI、不移动、不回写游戏数据。
 *   不行军不参战，offInCombat:false。生命周期由 reactor 托管（pause 自动摘聊天订阅）。
 */
import { CODE_NOT_SENT, rejectText, sleep } from '../../../core/util.js';
import { payloadOf } from '../../../core/net-payload.js';
import { createLog } from '../../../core/log.js';
import { reactor } from '../../../core/reactor.js';
import { gameData } from '../../../core/game-api.js';

import { bargain } from './api.js';
import { parseBargainShare, inWindow } from './model.js';
import {
  CMD_BARGAIN_CUT,
  SHOW_UI_TYPE_DISCOUNT_SHOP,
  WINDOW_START_SEC,
  WINDOW_END_SEC,
} from './constants.js';

/** @type {ReturnType<createLog>} 模块日志器（tag=BARGAIN） */
const log = createLog('BARGAIN');

/** @type {number} CODE_NOT_SENT 重试间隔（毫秒） */
const RETRY_DELAY_MS = 3000;

/** @type {number} CODE_NOT_SENT 最大重试次数（超过放弃该卡，打 warn） */
const MAX_RETRY = 3;

/** @type {number} 去重表容量上界（超出按插入序淘汰最旧） */
const SEEN_CAP = 512;

/** @type {number} 无券提示 info 日志的最小间隔（毫秒；期间逐卡落 debug 防刷屏） */
const NO_COUPON_LOG_GAP_MS = 60000;

/** @type {object|null} 网络底座（promise 封装 pocketcc.net） */
var net = null;

/** @type {object|null} reactor 上下文；alive() 反映运行态 */
var ctxRef = null;

/** @type {number} run 世代号：pause→resume 后旧 drain 循环凭此收手 */
var runSeq = 0;

/** @type {boolean} drain 串行标志（同一时刻只处理一张卡，避开 4124 在途闸门） */
var busy = false;

/** @type {Array<{key:string, aid:*, itemId:*, uid:string, attempt:number, readyAt?:number}>} 待处理分享卡队列（FIFO；跨 pause 保留——聊天 push 不重发，丢卡不可找回） */
var queue = [];

/** @type {Map<string,number>} 已见分享卡去重表（key=uid|aid|itemId；跨 pause 保留） */
var seen = new Map();

/** @type {number} 本次运行成功砍价次数（面板只读展示） */
var cutCount = 0;

/** @type {number} 已发出、背包推送尚未反映的券预扣数（防同一张券连发多刀） */
var couponPending = 0;

/** @type {number} 上次读到的券数（读数变化=背包推送已刷新，清零预扣与 blocked） */
var couponSeen = -1;

/** @type {boolean} 服端已判券不足时的封锁态（该读数下不再发 4124，等券数变化解锁） */
var couponBlocked = false;

/** @type {number} 最近一次「无券跳过」info 日志时刻（毫秒） */
var noCouponLogTs = 0;

/**
 * 功能是否仍在运行（drain 与在飞流程的存活判定）。
 * @returns {boolean}
 */
function aliveFn() {
  return ctxRef ? ctxRef.alive() : false;
}

/**
 * 可用券数 = 背包读数 - 本地预扣；读数变化（背包推送到达）即清零预扣与服端封锁态。
 * 读数不可用/为 0 即返回 0——无券不砍。
 * @returns {number} 可再砍的刀数
 */
function couponsLeft() {
  var amt = bargain.couponCount();
  if (amt !== couponSeen) {
    couponSeen = amt;
    couponPending = 0;
    couponBlocked = false;
  }
  return couponBlocked ? 0 : amt - couponPending;
}

/**
 * 无券跳过日志：info 限频 60s，其余逐卡 debug（避免整段无券时刷屏）。
 * @param {string} key 分享卡去重键
 */
function logNoCoupon(key) {
  var now = Date.now();
  if (now - noCouponLogTs >= NO_COUPON_LOG_GAP_MS) {
    noCouponLogTs = now;
    log.info('no bargain coupon, skip until exchanged. key=%s', key);
  } else {
    log.debug('no bargain coupon, skip. key=%s', key);
  }
}

/**
 * 直发一条 V1 JSON 并归一化，永不 reject：同 cmd 在途回落 CODE_NOT_SENT 哨兵。
 * 4124 走游戏 `NET.send`（旧 JSON 通道），故 protocol 用默认 'send'。
 * @param {number} cmd 命令号
 * @param {object} body 载荷
 * @returns {Promise<object>} Ret {code,data,ok}
 */
async function send(cmd, body) {
  return net.sendGuarded(cmd, body, {
    protocol: 'send',
    onError: function (err) {
      log.warn('cmd %d send threw: %s', cmd, err && err.message);
    },
  });
}

// ── 聊天入口 ──────────────────────────────────────────────────────────
/**
 * 聊天入口（push/pm 共用）：过滤砍价分享卡 + 前置闸门 + 入队。永不 throw。
 * @param {object} msg 聊天 socket 消息项
 */
function onChatPush(msg) {
  if (!aliveFn() || !msg || typeof msg !== 'object') return;
  var share = parseBargainShare(msg);
  if (!share) return;

  if (share.sharerUid === bargain.myUid()) {
    log.debug('own bargain share, skip. key=%s', share.key);
    return;
  }
  if (!inWindow(bargain.serverTime(), WINDOW_START_SEC, WINDOW_END_SEC)) return; // 期外静默
  if (seen.has(share.key)) {
    log.debug('bargain share already handled, skip. key=%s', share.key);
    return;
  }

  seen.set(share.key, 1);
  if (seen.size > SEEN_CAP) seen.delete(seen.keys().next().value);

  if (couponsLeft() <= 0) {
    logNoCoupon(share.key); // 无券不入队（兑换到券后新到的卡照常砍）
    return;
  }

  queue.push({
    key: share.key,
    aid: share.aid,
    itemId: share.itemId,
    uid: share.sharerUid,
    attempt: 0,
  });
  log.debug('bargain share queued. key=%s;q=%d', share.key, queue.length);
  drain();
}

// ── 串行处理 ──────────────────────────────────────────────────────────
/**
 * 串行 drain：逐卡砍一刀。run 世代变更、pause 或活动窗外即收手；未发出的卡放回队首，resume 后继续。
 */
async function drain() {
  if (busy) return;
  busy = true;
  var seq = runSeq;
  while (
    queue.length &&
    aliveFn() &&
    seq === runSeq &&
    inWindow(bargain.serverTime(), WINDOW_START_SEC, WINDOW_END_SEC)
  ) {
    var item = queue.shift();
    try {
      var wait = item.readyAt ? item.readyAt - Date.now() : 0; // 仅重试项有退避时刻；正常卡收到即发
      if (wait > 0) {
        await sleep(wait, ctxRef.signal);
        if (!aliveFn() || seq !== runSeq) {
          queue.unshift(item); // pause/世代收手：未发出的卡放回队首，resume 后继续
          break;
        }
      }
      await processItem(item, seq);
    } catch (err) {
      log.warn('process bargain cut threw. key=%s;err=%s', item.key, err && err.message);
    }
  }
  if (seq === runSeq) busy = false;
}

/**
 * CODE_NOT_SENT 重试：退避 3s（readyAt）后重新入队（attempt+1），超过 MAX_RETRY 放弃并告警。
 * 退避项走队列而非托管定时器：pause 清定时器时不丢卡。
 * @param {{key:string, aid:*, itemId:*, uid:string, attempt:number}} item 队列项
 */
function retryLater(item) {
  if (item.attempt + 1 >= MAX_RETRY) {
    log.warn('cmd 4124 not sent after %d attempts, drop. key=%s', MAX_RETRY, item.key);
    return;
  }
  queue.push({
    key: item.key,
    aid: item.aid,
    itemId: item.itemId,
    uid: item.uid,
    attempt: item.attempt + 1,
    readyAt: Date.now() + RETRY_DELAY_MS,
  });
  log.debug('cmd 4124 in flight, retry later. key=%s;attempt=%d', item.key, item.attempt + 1);
  drain();
}

/**
 * 处理一张分享卡：发 4124 砍一刀，按应答 s===0 判成功。
 * 载荷口径镜像游戏 `{aid,item_id,uid}`：aid/item_id 按游戏 Number；
 * uid 游戏亦 `Number(FUuid)`，此处对安全整数范围照搬 Number、超出（>2^53 的 64 位）改传字符串串防精度丢失。
 * @param {{key:string, aid:*, itemId:*, uid:string, attempt:number}} item 队列项
 * @param {number} seq 当前 run 世代号（await 后校验，跨世代即收手）
 */
async function processItem(item, seq) {
  if (couponsLeft() <= 0) {
    logNoCoupon(item.key); // 队首等待期间券被用光/服端已判无券：不再发
    return;
  }
  var uidNum = Number(item.uid);
  var uidBody =
    Number.isFinite(uidNum) && uidNum > 0 && uidNum <= Number.MAX_SAFE_INTEGER
      ? uidNum
      : String(item.uid);
  var body = { aid: Number(item.aid), item_id: Number(item.itemId), uid: uidBody };

  couponPending++; // 预扣 1 张：背包推送刷新前不再用同一张券发下一刀
  var r = await send(CMD_BARGAIN_CUT, body);
  // 预扣结算与运行态无关：仅「成功」可能已消耗；没发出/被拒都退回，避免 pause 竞态永久卡券
  if (!r.ok) couponPending = Math.max(0, couponPending - 1);
  if (!aliveFn() || seq !== runSeq) return; // 已收手：不重试、不记成功
  if (r.code === CODE_NOT_SENT) {
    retryLater(item);
    return;
  }
  if (!r.ok) {
    var why = rejectText(r) || '-';
    if (String(why).indexOf('bf_discount20') === 0) {
      // 本地镜像滞后：服端判券不足。该读数下封锁，等背包读数变化（用户兑换到券）再恢复。
      couponBlocked = true;
      couponPending = 0;
      log.warn('cmd 4124 rejected: bargain coupon insufficient. key=%s;data=%s', item.key, why);
    } else {
      log.info('cmd 4124 rejected. key=%s;code=%s;data=%s', item.key, r.code, why);
    }
    return;
  }

  cutCount++;
  var d = payloadOf(r) || {};
  var reward = d && typeof d === 'object' ? d.bargain_reward : null;
  log.info(
    'bargain cut ok. key=%s;reward=%s;total=%d',
    item.key,
    reward != null ? JSON.stringify(reward) : '-',
    cutCount,
  );
}

// ── 生命周期 ──────────────────────────────────────────────────────────
/**
 * 安装：取网络底座。缺失即失败（reactor 不会激活）。
 * @param {object} ctx reactor 上下文
 * @returns {boolean}
 */
function install(ctx) {
  ctxRef = ctx;
  net = ctx.net;
  if (!net || !net.install()) {
    log.warn('install failed: pocketcc.net unavailable');
    net = null;
    return false;
  }
  log.info('installed.');
  return true;
}

/**
 * 运行：升世代号 → 挂聊天订阅（频道 push + 私聊 pm，覆盖全部频道）。
 * 去重表与待砍队列跨 pause/resume 保留（聊天 push 不重发，丢卡不可找回），resume 后若有残留先续跑。
 * @param {object} ctx reactor 上下文
 */
function run(ctx) {
  ctxRef = ctx;
  runSeq++;
  busy = false;
  ctx.on.chat('push', onChatPush);
  ctx.on.chat('pm', onChatPush);
  if (queue.length) drain(); // 跨 pause 保留的待砍卡：恢复后继续处理
  log.info('started. watching bargain shares (all channels);coupons=%d', bargain.couponCount());
}

/**
 * 向 reactor 注册本功能说明书：面板出启用开关 + 一行本次已砍次数。
 * 不声明 places/kinds：砍价是纯网络动作，不依赖当前地图；战斗门控也不适用（不行军不参战）。
 * available 走 841 活动快照：列表里没有在期的「惊喜折扣商城」就整卡置灰（摇摇机/领域寻宝同口径）。
 */
reactor.register({
  id: 'bargainShop',
  label: '惊喜折扣砍价',
  storageKey: 'pocketcc.feat.bargainShop',
  offInCombat: false,
  // 面板可用性：活动未下发/未到时间 → 整卡置灰（null=控制器未就绪无从判定，按可用放行，不误灰）
  available: function () {
    return gameData.activityIsOpen('showUiType', SHOW_UI_TYPE_DISCOUNT_SHOP) === false
      ? { ok: false, reason: '惊喜折扣商城活动未开启' }
      : true;
  },
  defaults: { enabled: false },
  fields: [
    {
      key: '_bargainInfo',
      type: 'text',
      label: '本次',
      hint: '活动期内自动砍聊天里（全频道）的惊喜折扣分享卡，只砍别人的；背包无打折券时不砍（先到限时兑换获取）',
      get: function () {
        // 活动未开：与置灰同口径显示「—」，不展示误导性的本次运行计数
        if (gameData.activityIsOpen('showUiType', SHOW_UI_TYPE_DISCOUNT_SHOP) === false) return '—';
        return '已砍 ' + cutCount + ' 次 · 打折券 ' + Math.max(0, couponsLeft());
      },
    },
  ],
  toModuleCfg: function (c) {
    return { enabled: !!(c && c.enabled) };
  },
  install: install,
  run: run,
});
