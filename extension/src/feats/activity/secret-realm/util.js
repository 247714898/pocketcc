/**
 * secret-realm 簇内共享纯函数叶子（零 import）：网格键 tileKey、欧氏距离 dist、小BOSS 选择闸 bossPickOk。
 *
 * 本簇共用一把尺子：dist 为欧氏格距，任一坐标转不出有限数回 Infinity（「不可达」哨兵）；
 * tileKey 默认不校验正负，需要「≤0 视为无效」的调用方（pilot 的出口/集结点判据）传 requirePositive。
 */

/**
 * 网格坐标 → "x,y" 键（Number 归一 + Math.floor 取整）；任一转不出有限数回空串。
 * @param {number|string} x
 * @param {number|string} y
 * @param {boolean} [requirePositive] true 时任一坐标 ≤0 亦回空串（pilot 出口/集结点判据要求正坐标）
 * @returns {string}
 */
export function tileKey(x, y, requirePositive) {
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return '';
  if (requirePositive && (nx <= 0 || ny <= 0)) return '';
  return Math.floor(nx) + ',' + Math.floor(ny);
}

/**
 * 两点欧氏距离；任一坐标转不出有限数回 Infinity（作「不可达」哨兵）。
 * @param {number|string} ax
 * @param {number|string} ay
 * @param {number|string} bx
 * @param {number|string} by
 * @returns {number}
 */
export function dist(ax, ay, bx, by) {
  const dx = Number(ax) - Number(bx);
  const dy = Number(ay) - Number(by);
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return Infinity;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * 小BOSS 选择闸（面板 boss.pickIds 的单一判据，boss.js #pickTarget 与 pilot #bossWindow/#bossScoutAnchor 共用）：
 *   勾选清单为空 = 不限（全打，默认）；非空 = 只放行清单内的 bossId。
 *   两条豁免维持「大BOSS/缺证不误拦」：
 *     ① 表行 `region===conquerorRegion`（征服者=大BOSS）恒打——大BOSS 是必选环节，不受小BOSS 白名单约束；
 *     ② 表行缺失（表未就绪/新 bossId 未上线）fail-open 照打，宁可多打一局也不因缺证漏打。
 * @param {number[]|null|undefined} picks 勾选的 bossId 清单（multiopts 存 number[]，空=不限）
 * @param {number} bossId 21535 条目的 bossId
 * @param {object|null|undefined} row enigma_realm_boss 行（取 .region）
 * @param {number} conquerorRegion region 的征服者代号（constants.BOSS_REGION_CONQUEROR）
 * @returns {boolean} true=本目标可用
 */
export function bossPickOk(picks, bossId, row, conquerorRegion) {
  if (!Array.isArray(picks) || !picks.length) return true;
  if (!row) return true;
  if (Number(row.region) === Number(conquerorRegion)) return true;
  return picks.indexOf(Number(bossId)) >= 0;
}
