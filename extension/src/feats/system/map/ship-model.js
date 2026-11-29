/**
 * 夺宝飞船纯查询模型（全局地图 feat 私有）。
 *
 * 协议事实来自《夺宝飞船开始时间推算分析》：
 *   - 901 pointType=133 的 extData.marchId 是 64 位雪花 ID，全链路只按字符串/BigInt 处理；
 *   - 外来本区飞船 = pointType 133 && k==本服 sid && extData.fSid!=本服 sid；
 *   - hideEndTime 用于列表隐身结束后的裁剪。
 */
export const TREASURE_SHIP_POINT_TYPE = 133;
export const SEA_TREASURE_POINT_TYPE = 157;
export const SHIP_EPOCH_MS = 1500825600000n;

/**
 * Int64/Long/数字串 → 十进制字符串。裸 {_low,_high} 用 BigInt 拼装，绝不经过 Number。
 * @param {*} value
 * @returns {string}
 */
export function int64String(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'object') {
    if (value._low != null && value._high != null) {
      try {
        const low = BigInt.asUintN(32, BigInt(value._low));
        const high = BigInt.asUintN(32, BigInt(value._high));
        return ((high << 32n) | low).toString();
      } catch (_) {
        return '';
      }
    }
    if (value.low != null && value.high != null) {
      try {
        const low = BigInt.asUintN(32, BigInt(value.low));
        const high = BigInt.asUintN(32, BigInt(value.high));
        return ((high << 32n) | low).toString();
      } catch (_) {
        return '';
      }
    }
    try {
      const s = String(value);
      return s === '[object Object]' ? '' : s;
    } catch (_) {
      return '';
    }
  }
  return String(value);
}

/**
 * 雪花 ID → 创建时间（ms）：t0 = (id >> 24) + 1500825600000。
 * @param {*} id
 * @returns {number} 0=无法解码
 */
export function decodeShipStartMs(id) {
  const s = int64String(id);
  if (!/^\d+$/.test(s)) return 0;
  try {
    const ms = Number((BigInt(s) >> 24n) + SHIP_EPOCH_MS);
    return Number.isFinite(ms) && ms > 946684800000 && ms < 4102444800000 ? ms : 0;
  } catch (_) {
    return 0;
  }
}

/**
 * 取 133 点飞船扩展字段。完整应答用 extData，增量点历史上用过 m。
 * @param {object} point
 * @returns {object}
 */
export function shipExtData(point) {
  if (!point || typeof point !== 'object') return {};
  const ext = point.extData;
  if (ext && typeof ext === 'object') return ext;
  const m = point.m;
  return m &&
    typeof m === 'object' &&
    (m.marchId != null || m.fSid != null || m.hideEndTime != null)
    ? m
    : {};
}

/**
 * 外来本区飞船判据（本服 sid 必须由调用方实时提供，不能拿视角服号代替）。
 * @param {object} point 901 点位
 * @param {number|string} selfSid 当前本服 sid
 * @returns {boolean}
 */
export function isIncomingLocalShip(point, selfSid) {
  if (!point || Number(point.pointType) !== TREASURE_SHIP_POINT_TYPE) return false;
  const self = Number(selfSid) || 0;
  if (!self || Number(point.k) !== self) return false;
  const ext = shipExtData(point);
  const from = Number(ext.fSid) || 0;
  return from > 0 && from !== self;
}

/** @param {number} ms @param {number} [nowMs] */
export function formatDepartureElapsed(ms, nowMs) {
  if (!Number.isFinite(ms) || !ms) return '—';
  const totalSeconds = Math.max(0, Math.floor(((nowMs || Date.now()) - ms) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}时${String(minutes).padStart(2, '0')}分`;
  if (minutes > 0) return `${minutes}分${String(seconds).padStart(2, '0')}秒`;
  return `${seconds}秒`;
}
