/**
 * 全局地图只读详情补全（630 玩家联盟名、7571 飞船名单、7578 出征属性）。
 * 仅发送查询协议；所有结果先入内存缓存，再由 global-map 统一刷新表格，避免 UI 直接耦合网络。
 */
import { bits } from '../../../core/game-api.js';
import { int64String } from './ship-model.js';

const PLAYER_INFO_CMD = 630;
const SHIP_INFO_CMD = 7571;
const SHIP_MARCHES_CMD = 7578;
const PLAYER_TTL_MS = 10 * 60 * 1000;
const SHIP_TTL_MS = 45 * 1000;
const PLAYER_QUEUE_CAP = 60;
const SHIP_QUEUE_CAP = 30;

function parsePlayerInfo(value) {
  if (!value) return {};
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) || {};
  } catch (_) {
    return {};
  }
}

function int64ToNumber(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return value;
  if (typeof value.toNumber === 'function') {
    try {
      return value.toNumber() || 0;
    } catch (_) {}
  }
  if (typeof value === 'object' && (value._low != null || value.low != null)) {
    let lo = Number(value._low != null ? value._low : value.low);
    const hi = Number(value._high != null ? value._high : value.high);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return 0;
    if (lo < 0) lo += 4294967296;
    return hi * 4294967296 + lo;
  }
  return Number(value) || 0;
}

export class MapIntel {
  /** @param {{sendGuarded:Function,onChange:Function,log?:object}} host */
  constructor(host) {
    this._host = host;
    this._players = new Map();
    this._ships = new Map();
    this._rewards = new Map();
    this._playerPending = new Set();
    this._shipPending = new Set();
    this._playerQueue = [];
    this._shipQueue = [];
    this._playerActive = 0;
    this._shipActive = 0;
    this._fieldDSamples = [];
    this._generation = 0;
  }

  reset() {
    // 令 pause 前仍在飞的查询失效：迟到应答不得回填新生命周期或触发刷新。
    this._generation++;
    this._players.clear();
    this._ships.clear();
    this._rewards.clear();
    this._playerPending.clear();
    this._shipPending.clear();
    this._playerQueue = [];
    this._shipQueue = [];
    this._fieldDSamples = [];
    this._playerActive = 0;
    this._shipActive = 0;
  }

  /** 记录 21379 反解出的单场节奏，同活动其他船可借用（30 分钟内取中位）。 */
  noteFieldDuration(seconds) {
    const d = Number(seconds);
    if (!Number.isFinite(d) || d < 20 || d > 180) return;
    const now = Date.now();
    const last = this._fieldDSamples[this._fieldDSamples.length - 1];
    if (last && last.d === d && now - last.ts < 5000) return;
    this._fieldDSamples.push({ d, ts: now });
    this._fieldDSamples = this._fieldDSamples
      .filter((x) => now - x.ts <= 30 * 60 * 1000)
      .slice(-12);
  }

  fieldDurationPrior(nowMs) {
    const now = nowMs || Date.now();
    const values = this._fieldDSamples
      .filter((x) => now - x.ts <= 30 * 60 * 1000)
      .map((x) => x.d)
      .sort((a, b) => a - b);
    if (!values.length) return 0;
    return values[Math.floor(values.length / 2)];
  }

  player(uid) {
    return this._players.get(String(uid)) || null;
  }

  ship(id) {
    return this._ships.get(String(id)) || null;
  }

  reward(id) {
    return this._rewards.get(String(id)) || null;
  }

  /** 只补全当前列表前若干玩家，避免一次扫描发起数百个 630。 */
  ensurePlayers(rows) {
    const now = Date.now();
    for (const row of rows.slice(0, PLAYER_QUEUE_CAP)) {
      const uid = String(row.id || '');
      if (!uid || row.aid == null) continue;
      const old = this._players.get(uid);
      if (old && now - old.ts < PLAYER_TTL_MS) continue;
      if (this._playerPending.has(uid) || this._playerQueue.length >= PLAYER_QUEUE_CAP) continue;
      this._playerPending.add(uid);
      this._playerQueue.push(uid);
    }
    this._pumpPlayers();
  }

  ensureShips(rows, selfSid) {
    const now = Date.now();
    for (const row of rows.slice(0, SHIP_QUEUE_CAP)) {
      const id = String(row.id || '');
      if (!id) continue;
      const old = this._ships.get(id);
      if (old && now - old.ts < SHIP_TTL_MS && old.detail && old.marches) continue;
      if (this._shipPending.has(id) || this._shipQueue.length >= SHIP_QUEUE_CAP) continue;
      this._shipPending.add(id);
      this._shipQueue.push({ id, sid: Number(selfSid) || 0 });
    }
    this._pumpShips();
  }

  _pumpPlayers() {
    while (this._playerActive < 2 && this._playerQueue.length) {
      const uid = this._playerQueue.shift();
      const generation = this._generation;
      this._playerActive++;
      this._loadPlayer(uid, generation).finally(() => {
        if (generation !== this._generation) return;
        this._playerActive--;
        this._playerPending.delete(uid);
        this._pumpPlayers();
      });
    }
  }

  async _loadPlayer(uid, generation) {
    try {
      const ret = await this._host.sendGuarded(PLAYER_INFO_CMD, { uid: String(uid) });
      if (generation !== this._generation || !ret || !ret.ok || !ret.data) return;
      // 630 走旧 JSON 通道，真实应答 data 可能是 JSON 字符串；sendPB 应答才是对象。
      const d = parsePlayerInfo(ret.data);
      if (!d || typeof d !== 'object' || Array.isArray(d)) return;
      const old = this._players.get(uid);
      this._players.set(uid, {
        allianceName: d.allianceName ? String(d.allianceName) : old ? old.allianceName : '',
        allianceTag: d.allianceTag ? String(d.allianceTag) : old ? old.allianceTag : '',
        ts: Date.now(),
      });
      this._changed();
    } catch (_) {
      // 查询失败保持降级展示（联盟 tag/aid），下个 TTL 再试。
    }
  }

  _pumpShips() {
    while (this._shipActive < 2 && this._shipQueue.length) {
      const job = this._shipQueue.shift();
      const generation = this._generation;
      this._shipActive++;
      this._loadShip(job, generation).finally(() => {
        if (generation !== this._generation) return;
        this._shipActive--;
        this._shipPending.delete(job.id);
        this._pumpShips();
      });
    }
  }

  async _loadShip(job, generation) {
    const id = String(job.id);
    const old = this._ships.get(id);
    const base = {
      detail: old ? old.detail : null,
      marches: old ? old.marches : null,
      ts: Date.now(),
    };
    const infoTask = this._host.sendGuarded(
      SHIP_INFO_CMD,
      {
        header: {},
        crossTreasurePointInfo: { treasureId: bits.int64(id), sid: job.sid },
      },
      { protocol: 'sendPB' },
    );
    const marchTask = this._host.sendGuarded(
      SHIP_MARCHES_CMD,
      { treasureId: bits.int64(id), type: 2 },
      { protocol: 'sendPB' },
    );
    const [infoRet, marchRet] = await Promise.all([infoTask, marchTask]);
    if (generation !== this._generation) return;
    try {
      if (infoRet && infoRet.ok && infoRet.data) {
        const d = infoRet.data.crossTreasurePointInfo || infoRet.data;
        const infos = Array.isArray(d.infos) ? d.infos : [];
        const players = infos.map((it) => {
          const pi = parsePlayerInfo(it && it.playerInfo);
          return {
            id: int64String(it && it.uid),
            name: String((pi && (pi.username || pi.nickname)) || ''),
          };
        });
        const main =
          players.find((p) => p.id && p.id === int64String(d.mainUid)) || players[0] || null;
        base.detail = {
          mainUid: int64String(d.mainUid),
          mainName: main ? main.name : '',
          players,
          teamSid: Number(d.teamSid) || 0,
          pointSid: Number(d.pointSid) || 0,
          // 外来船 round 恒为 0；这里保留原值，展示层必须再次按 fSid 判真值有效性。
          round: Number(d.round) || 0,
          marchSize: Number(d.marchSize) || 0,
          // 外来船 marchSize 实测常为 0，真实人数以 infos 名单长度为准，并兼容服务端非零值。
          memberCount: Math.max(players.length, Number(d.marchSize) || 0),
        };
      }
      if (marchRet && marchRet.ok && marchRet.data) {
        const d = marchRet.data.crossTreasureGetMarchInfos || marchRet.data;
        const infos = Array.isArray(d.marchInfos) ? d.marchInfos : [];
        base.marches = infos.map((it) => {
          const pi = parsePlayerInfo(it && it.playerInfo);
          return {
            id: int64String(it && it.uid),
            name: String((pi && (pi.username || pi.nickname)) || ''),
            power: Number(it && it.power) || 0,
            troops: Number(it && it.armyPower) || 0,
            level: Number(it && it.level) || 0,
          };
        });
      }
      if (base.detail || base.marches) {
        this._ships.set(id, base);
        this._changed();
      }
    } catch (_) {
      // 与 630 相同：详情缺失不阻断基础雪花推算。
    }
  }

  /** 21379：死亡轮次/可掠夺结束时间真值。 */
  applyRewardPush(payload) {
    const root =
      payload && payload.crossTreasureRewardCanLoot ? payload.crossTreasureRewardCanLoot : payload;
    const info = root && root.info;
    if (!info) return null;
    const id = int64String(info.treasureId);
    if (!id) return null;
    const endTime = int64ToNumber(info.endTime);
    const lootAt = endTime > 1e12 ? endTime : endTime > 0 ? endTime * 1000 : Date.now();
    const rec = {
      id,
      round: Number(info.round) || 0,
      endTime,
      lootAt,
      ts: Date.now(),
    };
    this._rewards.set(id, rec);
    this._changed();
    return rec;
  }

  _changed() {
    try {
      this._host.onChange();
    } catch (_) {}
  }
}
