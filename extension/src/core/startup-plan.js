// 开机自启开标签的判定（纯函数，可离线单测）。
// 目标：只开「勾选 ∩ 库内 ∩ 未被现有标签占用」的账号；只要存在归属未知的游戏标签，就整体不开——
// 重复打开同一账号 = 两个标签用同一 token 并发登录 = 互踢，所以这里宁可本次不自动开。
// 标签归属探测与 tabs.create 等 I/O 全在 background.js，本文件只留判据。

/**
 * 从 STARTUP_KEY 的存储值取勾选的 uid 集合（非法项直接丢弃）
 * @param {unknown} sp chrome.storage.local 里 STARTUP_KEY 的值，形如 { uids:string[] }
 * @returns {Set<string>}
 */
export function wantedUidsOf(sp) {
  const list = sp && Array.isArray(sp.uids) ? sp.uids : [];
  return new Set(list.map(String).filter((u) => /^\d+$/.test(u)));
}

/**
 * 计算本次要打开的账号
 * @param {object} p 判定输入
 * @param {Set<string>} p.wanted 勾选的 uid 集合
 * @param {Record<string, {lastLoginTime?: unknown}>} p.entries 账号库
 * @param {Set<string>} p.openUids 已被现有标签确认占用的 uid
 * @param {number} p.unknownTabs 归属未知的游戏标签数量
 * @returns {{open: string[], blocked: boolean}} open 按 lastLoginTime 从新到旧排序；blocked=因存在未知归属标签而整体不开
 */
export function planStartupOpen({ wanted, entries, openUids, unknownTabs }) {
  if (!wanted || !wanted.size) return { open: [], blocked: false };
  const candidates = [...wanted].filter((uid) => entries && entries[uid]);
  if (!candidates.length) return { open: [], blocked: false };
  if (unknownTabs > 0) return { open: [], blocked: true };
  const open = candidates
    .filter((uid) => !openUids.has(uid))
    .sort(
      (a, b) =>
        Number((entries[b] && entries[b].lastLoginTime) || 0) -
        Number((entries[a] && entries[a].lastLoginTime) || 0),
    );
  return { open, blocked: false };
}
