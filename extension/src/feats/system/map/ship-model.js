/**
 * 夺宝飞船纯查询模型（全局地图 feat 私有）。
 *
 * 协议事实来自《夺宝飞船开始时间与轮次推算分析》：
 *   - 901 pointType=133 的 extData.marchId 是 64 位雪花 ID，全链路只按字符串/BigInt 处理；
 *   - 外来本区飞船 = pointType 133 && k==本服 sid && extData.fSid!=本服 sid；
 *   - 7571 对外来船返回 round=0，不能直接显示，只能按 Δ1=90s、D=38/50/61s 推算区间；
 *   - 21379 的 round/endTime 是死亡轮次真值，可反解该场 D；hideEndTime 用于终局提示。
 */
export const TREASURE_SHIP_POINT_TYPE = 133;
export const SEA_TREASURE_POINT_TYPE = 157;
export const SHIP_EPOCH_MS = 1500825600000n;
export const DEFAULT_DELTA1_SECONDS = 90;
export const ROUND_DURATION_SECONDS = Object.freeze({ fast: 38, mid: 50, slow: 61 });
export const MAX_ROUND = 10;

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

/**
 * 轮次区间推算。fieldDurationSeconds 非空时用 21379 反解值收窄到 ±1 轮；
 * hideEndTime 仅用于校正中档节奏与终局提示，不把隐身时刻误当死亡时刻。
 * @param {number} startMs
 * @param {number} nowMs
 * @param {{delta1Seconds?:number, fieldDurationSeconds?:number, hideEndMs?:number}} [opts]
 * @returns {{lo:number,mid:number,hi:number,estimated:boolean,calibrated:boolean,endingSoon:boolean,remainingMs:number}|null}
 */
export function estimateRoundRange(startMs, nowMs, opts) {
  if (!Number.isFinite(startMs) || !startMs || !Number.isFinite(nowMs)) return null;
  const delta1 = Number.isFinite(opts && opts.delta1Seconds)
    ? Math.max(0, opts.delta1Seconds)
    : DEFAULT_DELTA1_SECONDS;
  const elapsed = Math.max(0, (nowMs - startMs) / 1000 - delta1);
  let loD = ROUND_DURATION_SECONDS.slow;
  let midD = ROUND_DURATION_SECONDS.mid;
  let hiD = ROUND_DURATION_SECONDS.fast;
  let calibrated = false;
  const fieldD = Number(opts && opts.fieldDurationSeconds);
  if (Number.isFinite(fieldD) && fieldD >= 20 && fieldD <= 180) {
    midD = fieldD;
    loD = Math.max(20, fieldD - 1);
    hiD = Math.min(180, fieldD + 1);
    calibrated = true;
  } else {
    const hideEndMs = Number(opts && opts.hideEndMs);
    if (Number.isFinite(hideEndMs) && hideEndMs > startMs) {
      const hideD = (hideEndMs - startMs) / 1000 - delta1;
      const perRound = hideD / MAX_ROUND;
      // 只接受接近实测范围的反解值，避免异常 hideEndTime 把模型拉飞。
      if (perRound >= 30 && perRound <= 90) midD = (midD + perRound) / 2;
    }
  }
  const clampRound = (n) => Math.max(1, Math.min(MAX_ROUND, Math.floor(n)));
  const lo = clampRound(1 + elapsed / loD);
  const mid = clampRound(1 + elapsed / midD);
  const hi = clampRound(1 + elapsed / hiD);
  const remainingMs = Number.isFinite(opts && opts.hideEndMs)
    ? Math.max(0, opts.hideEndMs - nowMs)
    : 0;
  return {
    lo: Math.min(lo, mid),
    mid,
    hi: Math.max(mid, hi),
    estimated: true,
    calibrated,
    endingSoon: mid >= 8 || (remainingMs > 0 && remainingMs <= 120000),
    remainingMs,
  };
}

/**
 * 21379 死亡轮次反解该场平均轮时长（秒）。
 * @param {number} startMs
 * @param {number} lootAtMs
 * @param {number} round
 * @returns {number} 0=样本无效
 */
export function deriveFieldDurationSeconds(startMs, lootAtMs, round) {
  const r = Number(round);
  if (!Number.isFinite(startMs) || !startMs || !Number.isFinite(lootAtMs) || !(r > 0.5)) return 0;
  const d = ((lootAtMs - startMs) / 1000 - DEFAULT_DELTA1_SECONDS) / (r - 0.5);
  return Number.isFinite(d) && d >= 20 && d <= 180 ? d : 0;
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

/**
 * @param {{lo:number,mid:number,hi:number,calibrated?:boolean}|null} range
 * @param {number} [exactRound]
 * @returns {string}
 */
export function formatRoundRange(range, exactRound) {
  const exact = Number(exactRound);
  if (Number.isFinite(exact) && exact > 0) return `第 ${Math.floor(exact)} 轮`;
  if (!range) return '—';
  if (range.lo === range.hi) return `第 ${range.mid} 轮`;
  return `第 ${range.lo}~${range.hi} 轮`;
}
