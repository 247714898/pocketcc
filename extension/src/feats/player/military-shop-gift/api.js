/**
 * 军级商城 3 级强化箱子原生领取桥。
 *
 * 原生 ShopController.goldBuyItemByVipShopId(shopId, amount, showReward, done) 发 V1 818，
 * 成功回调会发 Item_Buy_CallBack / GOLD_BUY_ITEM_SUC 等游戏事件，让商城限购与奖励视图自行收敛。
 * 扩展在同步窗口捕获该请求，实际发送仍只由 pocketcc.net 完成；showReward=false 从源头避免奖励窗，
 * 成功后另做一次 onlyTop 幂等关闭，避免历史已打开的领取弹窗残留。
 */
import { game } from '../../../core/game.js';
import { createAcl } from '../../../core/acl-engine.js';
import { ui } from '../../../core/game-api.js';
import { CMD_GOLD_BUY_ITEM, SHOP_ID } from './constants.js';

const { log, probe, registerCaps } = createAcl('MILSHOPAPI');

/** @returns {object|null} ShopController 类 */
function controllerClass() {
  return probe('ShopController.Instance.goldBuyItemByVipShopId', function () {
    var m = game.get('ShopController');
    var C = m && (m.default || m.ShopController);
    return C && C.Instance && typeof C.Instance.goldBuyItemByVipShopId === 'function' ? C : null;
  });
}

/** @returns {object|null} NetMgr.NET 主通道对象 */
function rawNet() {
  return probe('NetMgr.NET', function () {
    var m = game.get('NetMgr');
    var n = m && m.NET;
    return n && typeof n.send === 'function' && typeof n.sendPBV2 === 'function' ? n : null;
  });
}

registerCaps({
  militaryShopNative: function () {
    return !!(controllerClass() && rawNet());
  },
});

export const militaryShopNative = {
  /**
   * 捕获一次 818 请求，准备阶段不真正上线。
   * @returns {{cmd:number,data:object,target:*,callback:Function,protocol:'send'}|null}
   */
  prepareClaim() {
    var C = controllerClass();
    var net = rawNet();
    if (!C || !net) return null;
    var original = net.send;
    var captured = null;
    net.send = function (cmd, data, target, callback) {
      if (cmd === CMD_GOLD_BUY_ITEM && typeof callback === 'function' && !captured) {
        captured = {
          cmd: cmd,
          data: data,
          target: target,
          callback: callback,
          protocol: 'send',
        };
        return false;
      }
      return original.apply(this, arguments);
    };
    try {
      C.Instance.goldBuyItemByVipShopId(SHOP_ID, 1, false, null);
    } catch (e) {
      log.warn('military shop native capture threw: %s', e && e.message);
      captured = null;
    } finally {
      net.send = original;
    }
    return captured;
  },

  /** 关闭当前顶层奖励弹窗；没有奖励窗时安全返回。 @returns {object} */
  closeReward() {
    return ui.close('commonRewardPanel', { onlyTop: true });
  },
};
