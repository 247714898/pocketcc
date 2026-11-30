/**
 * 异能秘境组队引擎：队长建队/审批、队员申请、入队后三队列派兵。
 *
 * 报文实证 dashcam-rec-20261129T192914-夺宝.ndjson：
 *   9475 {}=>{} 或 {team}；9476 {}=>{team:[{id,uid,members,maxMembers,applied}]}；
 *   9478 {teamId,op:1}=>{ok:1,joinTeam:false}；9487 主通道 {marchList:[...]}；21512/21513 队伍推送。
 * 审批 9479/9480 与申请推送 21514 由游戏源码确认（录制未覆盖），仍按同一 ACL/协议解析路径接入。
 *
 * 安全约束：
 *   - 只在非秘境战场跑（teamActive 闸）：进图后队伍已定型、派兵已完成，建队/审批/派兵均无意义。
 *   - Int64 只用 String 比较，请求透传原对象；绝不 Number 化。
 *   - 队长只审批勾选白名单；队员只申请勾选白名单队长的可加入队伍。
 *   - 不自动退队、不准备、不开始战斗；只派兵。
 *   - 9487 成功后按 teamId+openTime 记账，不因 sendTroops 暂留 false 立即重发。
 *   - 写请求超时后不盲重试：建队先查权威队伍信息，审批/派兵等下一轮推送或快照对账。
 */
import { Battle } from '../../../core/battle.js';
import { createCycle } from '../../../core/cycle.js';

/** 无队伍时主动建队/列表扫描间隔；队伍内对账间隔 */
const TEAM_SCAN_MS = 2000;
const TEAM_SETTLED_MS = 4000;
/** 建队结果不明后的对账宽限；期间即使读到旧快照也不重复建队 */
const CREATE_UNCERTAIN_MS = 10000;
/** 已成功派兵记账上限（页面会话内有效，防长会话无界增长） */
const DEPLOY_KEEP = 256;

/** 面板 UID 清单归一：保留精确字符串、按 UID 去重、排除取消勾选项。 */
export function sanitizeTeamUids(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const row of raw) {
    if (!row || row.on === false) continue;
    const uid = row.uid == null ? '' : String(row.uid);
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    out.push({ uid: uid, name: String(row.name || ''), on: true });
  }
  return out;
}

/** 三槽预设：1~8 为游戏战斗预设，0=空槽；保留重复预设。 */
export function sanitizeTeamPresets(raw) {
  const out = [0, 0, 0];
  if (Array.isArray(raw)) {
    for (let i = 0; i < 3; i++) {
      const n = Math.floor(Number(raw[i]) || 0);
      out[i] = n >= 1 && n <= 8 ? n : 0;
    }
  }
  return out;
}

function isOk(r) {
  return !!r && (r.ok === undefined ? Number(r.code) === 0 : !!r.ok);
}

/** 结果未知（未发出/超时，code=-1 或无结果）：需等权威快照对账后才允许重试；业务拒绝可立即按新快照重判。 */
function isUncertain(r) {
  return !r || Number(r.code) === -1;
}

function uidText(v) {
  if (v == null) return '';
  try {
    return String(v);
  } catch (e) {
    return '';
  }
}

/** 9487 只投影线上六类字段；Battle 内部 heroCap/skinId/preset* 不得泄漏。 */
export function teamMarchPayload(data) {
  return {
    marchType: 172,
    armyList: (data.armyListNew || data.armyList || []).map((a) => ({
      pos: a.pos,
      armyId: a.armyId,
      armyNum: a.armyNum,
    })),
    armyListNew: (data.armyListNew || data.armyList || []).map((a) => ({
      pos: a.pos,
      armyId: a.armyId,
      armyNum: a.armyNum,
    })),
    heroList: (data.heroList || []).slice(),
    trapList: [],
    formation: data.formation | 0,
    formationV2: data.formationV2 | 0,
    extraArmy:
      data.extraArmy && data.extraArmy.armyId
        ? { armyId: data.extraArmy.armyId, armyNum: data.extraArmy.armyNum | 0 }
        : null,
  };
}

export class TeamEngine {
  #env;
  #cycle = null;
  #active = false;
  #applied = new Set();
  #approved = new Set();
  #unknownApply = new Set();
  #unknownApprove = new Set();
  #unknownMarch = new Set();
  #createPending = false;
  #createUncertainUntil = 0;
  #warnedProtocols = false;
  /** 成功派兵闩必须跨 pause/resume 的引擎重建；页面刷新自然清空。 */
  static #deployed = new Set();

  constructor(env) {
    this.#env = env;
  }

  start(ctx) {
    if (this.#active) return;
    this.#active = true;
    const p = this.#env.secret.teamProtocols();
    for (const key of ['pushTeam', 'pushMember', 'pushApply']) {
      if (p[key] > 0) ctx.on.push(p[key], () => this.#reconcile());
    }
    this.#cycle = createCycle({
      alive: () => this.#active && this.#env.alive(),
      fallback: TEAM_SCAN_MS,
      log: this.#env.log,
      run: () => this.#tick(),
    });
    this.#cycle.kick();
  }

  stop() {
    this.#active = false;
    if (this.#cycle) this.#cycle.dispose();
    this.#cycle = null;
  }

  kick() {
    if (this.#active && this.#cycle) this.#cycle.kick();
  }

  /**
   * 队伍类推送即一次权威对账：解锁“结果未知”的申请/审批/派兵闩，由下一拍按新快照重判。
   * 业务拒绝从不上闩，因此这里的清空不会误放一个仍在退避的写请求。
   */
  #reconcile() {
    this.#unknownApply.clear();
    this.#unknownApprove.clear();
    this.#unknownMarch.clear();
    this.kick();
  }

  /** 当前有效的用户配置；每次现读，开关/模式变化经 reactor configure 即时生效。 */
  #cfg() {
    const c = this.#env.cfg().team || {};
    return {
      mode: c.mode === 'member' ? 'member' : 'leader',
      uids: Array.isArray(c.uids) ? c.uids : [],
      autoMarch: c.autoMarch === true,
      presets: sanitizeTeamPresets(c.presets),
    };
  }

  #secret(protocol, cmd, body) {
    return this.#env.net.sendGuarded(cmd, body || {}, { protocol: protocol });
  }

  #live() {
    return this.#active && this.#env.alive();
  }

  async #tick() {
    if (!this.#live()) return TEAM_SCAN_MS;
    if (!this.#env.teamActive()) return TEAM_SCAN_MS;
    const c = this.#cfg();
    if (!c.uids.length) return TEAM_SCAN_MS;
    const allowed = new Set(c.uids.map((r) => r.uid));
    const tc = this.#env.secret.teamContext();
    if (!tc.ok) return TEAM_SCAN_MS;
    const p = this.#env.secret.teamProtocols();
    const needed = ['info'];
    if (c.mode === 'leader') needed.push('create', 'applyList', 'approve');
    else needed.push('teams', 'apply');
    if (c.autoMarch) needed.push('march');
    if (needed.some((key) => !p[key])) {
      if (!this.#warnedProtocols) {
        this.#env.log.warn('team: protocol symbols incomplete; idle until reprobe succeeds.');
        this.#warnedProtocols = true;
      }
      return TEAM_SCAN_MS;
    }
    this.#warnedProtocols = false;

    // 已有队伍时不发 9475：以游戏 Handler 已更新的 myTeam + 推送为准。
    if (tc.team) {
      await this.#inTeam(tc, p, c, allowed);
      return TEAM_SETTLED_MS;
    }

    const info = await this.#secret('sendPBV2', p.info, {});
    if (!this.#live()) return TEAM_SCAN_MS;
    if (!isOk(info)) {
      this.#reject('team-info', info);
      return TEAM_SCAN_MS;
    }
    const team = info.data && info.data.team;
    if (team) {
      await this.#inTeam(
        { team: team, selfUid: tc.selfUid, leaderUid: uidText(team.uid) },
        p,
        c,
        allowed,
      );
      return TEAM_SETTLED_MS;
    }

    if (c.mode === 'leader') {
      if (!this.#createPending && Date.now() >= this.#createUncertainUntil) {
        await this.#create(p);
        return TEAM_SCAN_MS;
      }
      return TEAM_SCAN_MS;
    }

    const list = await this.#secret('sendPBV2', p.teams, {});
    if (!this.#live()) return TEAM_SCAN_MS;
    if (!isOk(list)) {
      this.#reject('team-list', list);
      return TEAM_SCAN_MS;
    }
    const teams = list.data && Array.isArray(list.data.team) ? list.data.team : [];
    // 9476 列表是权威快照：上一轮超时的申请闩到此对账，若目标仍未 applied 则下一拍可重试。
    this.#unknownApply.clear();
    let target = null;
    for (const t of teams) {
      if (!t || !allowed.has(uidText(t.uid)) || uidText(t.uid) === tc.selfUid) continue;
      if (t.applied) {
        this.#applied.add(uidText(t.id));
        continue;
      }
      if (Number(t.members) >= Number(t.maxMembers)) continue;
      target = t;
      break;
    }
    if (!target) return TEAM_SCAN_MS;
    const tid = uidText(target.id);
    if (!tid || this.#applied.has(tid) || this.#unknownApply.has(tid)) return TEAM_SCAN_MS;
    const r = await this.#secret('sendPBV2', p.apply, { teamId: target.id, op: 1 });
    if (!this.#live()) return TEAM_SCAN_MS;
    if (!isOk(r)) {
      if (isUncertain(r)) this.#unknownApply.add(tid); // 仅未发出/超时上闩，业务拒绝按快照重判
      this.#reject('team-apply', r);
      return TEAM_SCAN_MS;
    }
    if (!r.data || Number(r.data.ok) !== 1) {
      this.#env.log.info('team: apply not accepted (ok=%s).', r.data && r.data.ok);
      return TEAM_SCAN_MS;
    }
    this.#applied.add(tid);
    this.#env.log.info('team: applied to leader %s.', uidText(target.uid));
    return 1200;
  }

  async #create(p) {
    this.#createPending = true;
    const r = await this.#secret('sendPBV2', p.create, {});
    this.#createPending = false;
    if (!this.#live()) return;
    if (!isOk(r)) {
      // 未发出/超时：必须先经 9475 权威对账，宽限期内不得重复建队。
      this.#createUncertainUntil = Date.now() + CREATE_UNCERTAIN_MS;
      this.#reject('team-create', r);
      return;
    }
    const team = r.data && r.data.team;
    this.#createUncertainUntil = Date.now() + CREATE_UNCERTAIN_MS;
    if (team) this.#env.log.info('team: created team %s.', uidText(team.id));
  }

  async #inTeam(tc, p, c, allowed) {
    const team = tc.team;
    const tid = uidText(team && team.id);
    if (!tid) return;
    const self = tc.selfUid;
    const leader = uidText(team.uid);
    const members = Array.isArray(team.member) ? team.member : [];
    const mine = self ? members.find((m) => m && uidText(m.uid) === self) : null;
    const isLeader = !!self && self === leader;

    if (c.mode === 'leader') {
      // 已加入别人的队伍时只做派兵，不越权审批；切回队长模式也不会把它当自己的队。
      if (isLeader) {
        const list = await this.#secret('sendPBV2', p.applyList, { teamId: team.id });
        if (!this.#live()) return;
        if (!isOk(list)) {
          this.#reject('team-apply-list', list);
          return;
        }
        const apply = list.data && Array.isArray(list.data.apply) ? list.data.apply : [];
        // 审批成功只代表那一拍已处理；名单/成员均已不含该 UID 时允许离队后重新申请再审批。
        // 仍出现在成员或待审批名单里的键继续保留，避免推送先后顺序造成重复审批。
        const present = new Set([
          ...apply.map((row) => uidText(row && row.uid)),
          ...members.map((m) => uidText(m && m.uid)),
        ]);
        for (const key of this.#approved) {
          const sep = key.indexOf(':');
          if (key.slice(0, sep) === tid && !present.has(key.slice(sep + 1)))
            this.#approved.delete(key);
        }
        // applyList 是权威快照：本轮到达即结束“审批结果未知”窗口，下一拍按新快照重判，
        // 避免一次超时把该 UID 永久卡死；业务拒绝从未入闩，不受影响。
        for (const key of this.#unknownApprove) {
          const sep = key.indexOf(':');
          if (key.slice(0, sep) === tid) this.#unknownApprove.delete(key);
        }
        for (const row of apply) {
          const uid = uidText(row && row.uid);
          if (!uid || uid === self || !allowed.has(uid)) continue;
          if (members.some((m) => m && uidText(m.uid) === uid)) continue;
          const key = tid + ':' + uid;
          if (this.#approved.has(key) || this.#unknownApprove.has(key)) continue;
          const r = await this.#secret('sendPBV2', p.approve, { uid: row.uid, op: 1 });
          if (!this.#live()) return;
          if (!isOk(r)) {
            if (isUncertain(r)) this.#unknownApprove.add(key); // 仅未发出/超时上闩
            this.#reject('team-approve', r);
            return;
          }
          if (!r.data || Number(r.data.ok) !== 1) {
            this.#env.log.info('team: approve %s not accepted (ok=%s).', uid, r.data && r.data.ok);
            return;
          }
          this.#approved.add(key);
          this.#env.log.info('team: approved member %s.', uid);
          break; // 一拍一个审批，下一轮按新成员快照继续
        }
      }
    } else if (!mine && leader && allowed.has(leader)) {
      // 队员模式看到自己已进白名单队长的队伍，但快照短暂缺本人时不申请、不重复派兵。
      return;
    }

    if (c.autoMarch) await this.#march(team, mine, p, c);
  }

  async #march(team, mine, p, c) {
    if (!mine) return;
    const tid = uidText(team.id);
    const round = uidText(team.openTimeMill || '0');
    const key = tid + ':' + round;
    // 游戏用 sendTroops 表示本人是否已派兵：true=已派，false=可派。
    // 派兵成功后的 21512 会把本人更新为 true；未知结果先闩住等推送，不立即重发。
    if (mine.sendTroops) {
      this.#unknownMarch.delete(key);
      return;
    }
    if (!tid || TeamEngine.#deployed.has(key) || this.#unknownMarch.has(key)) return;
    if (p.march <= 0) return;

    const indexes = c.presets.filter((n) => n > 0);
    if (!indexes.length) {
      this.#env.log.debug('team: auto march enabled but all three presets are empty.');
      return;
    }
    const plans = new Battle().plan().presets(indexes).buildMany();
    if (plans.length !== indexes.length) {
      this.#env.log.warn(
        'team: multi-preset build unavailable or a preset failed; no troops sent.',
      );
      return;
    }
    // 原游戏 heroList>0 且 armyList=0 会整单提示并中止；这里整单不发，避免浪费已重算的英雄额度。
    const heroOnly = plans.some((d) => !d.armyListNew.length && d.heroList.length);
    if (heroOnly) {
      this.#env.log.warn(
        'team: hero-only preset slot; add troops to each selected preset before auto march.',
      );
      return;
    }
    const marchList = plans.filter((d) => d.armyListNew.length).map(teamMarchPayload);
    if (!marchList.length) {
      this.#env.log.debug('team: selected presets contain no deployable armies.');
      return;
    }
    const r = await this.#env.net.sendGuarded(
      p.march,
      { marchList: marchList },
      { protocol: 'send' },
    );
    if (!this.#live()) return;
    if (!isOk(r)) {
      // 超时/未发出不立刻重发：等队伍推送对账，避免重复占用三队兵力；业务拒绝按新快照重试。
      if (isUncertain(r)) this.#unknownMarch.add(key);
      this.#reject('team-march', r);
      return;
    }
    TeamEngine.#deployed.add(key);
    if (TeamEngine.#deployed.size > DEPLOY_KEEP) {
      TeamEngine.#deployed.delete(TeamEngine.#deployed.values().next().value);
    }
    this.#env.log.info('team: deployed %d queues to team %s.', marchList.length, tid);
  }

  #reject(action, r) {
    const code = r ? r.code : -1;
    const reason = r && r.reason;
    if (code === -1)
      this.#env.log.warn('team: %s was not sent or timed out; awaiting reconciliation.', action);
    else this.#env.log.info('team: %s rejected (code=%s, reason=%s).', action, code, reason || '-');
  }
}
