/**
 * 悬赏任务原生应答桥（feat 域 ACL）。
 *
 * 扩展直发 315/304/316 时 target=null，游戏 NetMgr 不会执行原生 success 回调，
 * 因而服务器已领取但 UserData/任务面板仍停留在可领态。这里不复制游戏回调、也不直接
 * 调用 UserData.Update/Delete：先临时拦住游戏控制器的发送入口，捕获它本次请求注册的
 * target/callback/载荷，再交回 pocketcc.net 发送；应答到达时由 net 用原 target 重放
 * 游戏自己的回调。实际网络仍只有 pocketcc.net 一个出口，本地状态全部由游戏原生回调写回。
 *
 * 公开客户端源码锚点（script.f8db6.js）：
 *   QuestController.requestGetDailyQuestRewardAll → 315，回调更新任务/宝箱/完成数并发 MVC；
 *   QuestController.requestGetDailyQuestBoxRewawrd → 一键开关决定 316，否则 304；
 *   316 原生回调只更新宝箱并打开奖励面板，未发 MVC_UPDATE_ALL_DAILY_QUEST，故成功后补一次
 *   原生 MVC 全量刷新，让已打开的任务面板同步重绘。
 */
import { game } from '../../../core/game.js';
import { createAcl } from '../../../core/acl-engine.js';
import { ui } from '../../../core/acl/ui.js';
import {
  CMD_GET_ALL_DAILY_QUEST_BOX_REWARD,
  CMD_GET_DAILY_QUEST_BOX_REWARD,
  CMD_GET_DAILY_QUEST_REWARD_ALL,
} from './constants.js';

const { log, probe, registerCaps } = createAcl('BOUNTYAPI');

/** 悬赏任务专属游戏符号名；只在本适配器内出现，业务层不感知 bundle 细节。 */
const SYM_LOCAL = {
  questController: 'QuestController',
  netMgr: 'NetMgr',
  mvcMsgs: 'MvcMsgs',
};

const NATIVE_METHODS = {
  claimTasks: 'requestGetDailyQuestRewardAll',
  claimBox: 'requestGetDailyQuestBoxRewawrd',
};

/** QuestController.Instance；符号缺失或实例尚未初始化时返回 null。 */
function questController() {
  return probe(SYM_LOCAL.questController + '.Instance', () => {
    var m = game.get(SYM_LOCAL.questController);
    var C = m && (m.QuestController || m.default);
    var inst = C && C.Instance;
    return inst && typeof inst[NATIVE_METHODS.claimTasks] === 'function' ? inst : null;
  });
}

/** NetMgr.NET 主通道对象；只作为原生请求捕获点，实际发送仍由 pocketcc.net 完成。 */
function rawNet() {
  return probe(SYM_LOCAL.netMgr + '.NET', () => {
    var m = game.get(SYM_LOCAL.netMgr);
    var n = m && m.NET;
    return n && typeof n.send === 'function' && typeof n.sendPBV2 === 'function' ? n : null;
  });
}

/** 原生 MVC 消息总线；用于补 316 原生实现遗漏的面板刷新。 */
function mvcMsgs() {
  return probe(SYM_LOCAL.mvcMsgs, () => {
    var m = game.get(SYM_LOCAL.mvcMsgs);
    return m && typeof m.send === 'function' && m.Names ? m : null;
  });
}

registerCaps({
  questNative: () => !!(questController() && rawNet() && mvcMsgs()),
});

/**
 * 捕获一次原生请求而禁止其真正上线。
 * 捕获期间同步替换 NET.send/sendPBV2，finally 必还原；不存在跨 await 的全局包装窗口。
 * @param {string} methodName QuestController 方法名
 * @param {Array<*>} args 方法参数
 * @param {number} expectedCmd 预期协议号
 * @returns {{cmd:number,data:object,target:object,callback:Function,protocol:'send'|'sendPBV2'}|null}
 */
function captureNativeRequest(methodName, args, expectedCmd) {
  var controller = questController();
  var net = rawNet();
  if (!controller || !net || typeof controller[methodName] !== 'function') {
    log.warn('native request capture %s unavailable; refuse direct fallback.', methodName);
    return null;
  }
  var keys = ['send', 'sendPBV2'];
  var originals = {};
  var captured = null;
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    originals[key] = net[key];
  }
  keys.forEach(function (protocol) {
    net[protocol] = function (cmd, data, target, callback) {
      if (cmd === expectedCmd && typeof callback === 'function') {
        captured = {
          cmd: cmd,
          data: data,
          target: target,
          callback: callback,
          protocol: protocol,
        };
      }
      return false; // 准备阶段绝不发包；统一交回 pocketcc.net
    };
  });
  try {
    controller[methodName].apply(controller, args);
  } catch (e) {
    log.warn('native request capture %s failed: %s', methodName, e && e.message);
    captured = null;
  } finally {
    for (var j = 0; j < keys.length; j++) net[keys[j]] = originals[keys[j]];
  }
  if (!captured) {
    log.warn(
      'native request capture %s missed cmd %d; refuse direct fallback.',
      methodName,
      expectedCmd,
    );
  }
  return captured;
}

export const bountyNative = {
  /**
   * 捕获原生 315 一键领取请求（含游戏自己的 target/callback）。
   * @returns {{cmd:number,data:object,target:object,callback:Function,protocol:'send'|'sendPBV2'}|null}
   */
  prepareTasks() {
    return captureNativeRequest(NATIVE_METHODS.claimTasks, [], CMD_GET_DAILY_QUEST_REWARD_ALL);
  },

  /**
   * 捕获原生宝箱领取请求；由游戏 FunctionOn 分支决定 316/304，扩展只声明期望协议。
   * @param {number} boxId 宝箱编号（1..4）
   * @param {boolean} all 是否期望 316 一键领取
   * @returns {{cmd:number,data:object,target:object,callback:Function,protocol:'send'|'sendPBV2'}|null}
   */
  prepareBox(boxId, all) {
    return captureNativeRequest(
      NATIVE_METHODS.claimBox,
      [boxId],
      all ? CMD_GET_ALL_DAILY_QUEST_BOX_REWARD : CMD_GET_DAILY_QUEST_BOX_REWARD,
    );
  },

  /**
   * 关闭本次自动领取产生的奖励面板；仅当它仍是当前顶层面板时执行。
   * 自动化连续领取会复用 CommonRewardPanel，调用方以 debounce 保证最后一张奖励展示后统一关闭。
   * @returns {{ok:boolean,err?:string,name?:string}} not_top=玩家已切到其他面板，not_open=奖励面板已被手动关闭
   */
  dismissReward() {
    return ui.close('commonRewardPanel', { onlyTop: true });
  },

  /**
   * 补发任务面板原生全量刷新。316 的客户端回调遗漏了 MVC，315/304 无需调用此方法。
   * @returns {boolean} 是否至少发出一种 MVC 刷新消息
   */
  refresh() {
    var mvc = mvcMsgs();
    if (!mvc || !mvc.Names) {
      log.warn('native MVC refresh unavailable; daily quest panel may remain stale.');
      return false;
    }
    var names = [mvc.Names.MVC_UPDATE_ALL_DAILY_QUEST, mvc.Names.MVC_DAILY_QUEST_MAINUI_UPDATE];
    var sent = 0;
    for (var i = 0; i < names.length; i++) {
      if (names[i] == null) continue;
      try {
        mvc.send(names[i], null);
        sent++;
      } catch (e) {
        log.warn('native MVC refresh failed: %s', e && e.message);
      }
    }
    if (!sent) log.warn('native MVC refresh names unavailable; panel may remain stale.');
    return sent > 0;
  },
};
