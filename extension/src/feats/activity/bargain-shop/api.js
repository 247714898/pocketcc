/**
 * activity/bargain-shop · ACL 适配器（只读游戏镜像，不调任何 updateXxx / sendXxx）。
 *
 * 只读两处游戏自有量（经 core/game-api 的 gameData 能力，不触符号链）：
 *   - serverTime()：服务器秒，用于活动窗口闸（gameData.serverTime，缺省 0=不可判）；
 *   - myUid()：本人 UID 串（64 位按串比对），用于「自己分享的卡不砍」（自己砍自己无意义/必拒）。
 */
import { gameData } from '../../../core/game-api.js';

/**
 * 砍价只读镜像组。
 */
export const bargain = {
  /**
   * 服务器时间（秒，实时读）。
   * @returns {number} 秒；不可用返回 0
   */
  serverTime() {
    try {
      return Number(gameData.serverTime()) || 0;
    } catch (e) {
      return 0;
    }
  },

  /**
   * 本人 UID 原始字符串（64 位按串比对，避免精度陷阱）。
   * @returns {string}
   */
  myUid() {
    try {
      return String(gameData.myUidStr() || '');
    } catch (e) {
      return '';
    }
  },
};
