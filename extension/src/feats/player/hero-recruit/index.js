/**
 * 英雄招募每日免费领取（普通招募 / 高级招募 / 技能研究，reactor 说明书形态，直发不碰 UI）
 *
 * 玩法：每个游戏日内，普通招募按「当日剩余免费次数」、高级招募按「免费冷却到点」、技能研究按
 *   「当日已用次数 < 每日上限」判定有免费即发一次免费单抽，循环排空到当日无可领；不花钻石/招募券，
 *   不碰付费档（useDiamond 恒 false、isFree 恒 true、num 恒 1）。
 *
 * 协议（报文实证 dashcam rec/11819197501063/dashcam-rec-20261204T181949-英雄招募.ndjson）：
 *   861 HERO_GET_DATA，V1 send（dir=req:send），请求体恒 {} → 应答（JSON）携全部免费态字段；
 *   862 HERO_RECRUIT，V1 send，请求体 {extractId,num:1,useDiamond:false,isFree:true,useHaveNum:false}
 *     → 应答 {rewards:[…]}；录制里 extractId=4(技能)/2(高级)/1(普通) 各领一次全部成功。
 *   池号 extractId：普通=1、高级=2、技能研究=4（doRecruit 第一参，即 EXTRACT 表主键）。
 *
 * 可领判据（逐字复刻游戏 HeroController.doRecruit 的 r=免费可用 分支，num=1 口径）：
 *   普通(1/200)：hero1FreeTodayNum>0 && hero1FreeEndTime<ServerTime；
 *   高级(2)：hero2FreeEndTime<ServerTime（该字段是 epoch 秒：未过点=未来时刻→判负，过点=过去时刻→可领）；
 *   技能(4)：DATACONFIG["20009"].value - heroSkillFreeTodayNum>0 && heroSkillFreeEndTime<ServerTime。
 *   客户端把应答字段直接读进比较位（`_heroSkillFreeEndTime=getProperty(e,'heroSkillFreeEndTime',0)`，无 ×1000），
 *   故本 feat 也以应答原值同 ServerTime（服务器秒）比较；hero1/技能 的 EndTime 实为「剩余秒」常量级小值，
 *   真实闸门分别是 hero1FreeTodayNum 与 (上限-已用)，与游戏一致。
 *
 * 「关闭领取界面」：本 feat 经 pocketcc.net 直发，target=null、不带游戏 per-request 回调，
 *   游戏不会打开招募面板 / 结果弹窗（弹窗由打开面板那次请求的回调触发，我们没走那条路），
 *   因此无需额外关窗；这是最干净的合规路径（只读 + 发包，不 OpenUI、不改写游戏本地数据）。
 *
 * 调度（A 族 createCycle，全本地可重放读 + 每拍先查 861 再领）：
 *   - 每轮先 861 现读权威免费态（服务端为准，手动领/日切回写都自然反映），据此排空；
 *   - 本轮领到东西 → CLAIM_GAP_MS 短间隔续领（普通当日可达 5 次，逐拍排空）；
 *   - 无可领 → 睡到「高级冷却到点」与「本地日界」较早者（普通/技能靠日切重置，高级靠冷却）；
 *   - 861 读不到（数据未就绪 / 被拒）→ IDLE 巡检；连续被拒 3 次 → 退 IDLE×2。
 *   不行军不参战，offInCombat:false（领免费是商店侧动作，战斗语义无需下线）。
 *
 * 已知边界：技能研究每日上限取 DATACONFIG["20009"]；若该配置缺读（cap=0）则技能池判「不可判定」不自动领
 *   （宁可不领，绝不误发），其余两池不受影响。v1 只覆盖普通/高级/技能研究三池，PK 池/优先池（extractId 9/200/…）不领。
 *   当日累计「已领 N」为内存态、跨 reload 清零，仅作面板反馈；真正是否还有免费以每轮 861 服务端权威为准。
 */
import { CODE_NOT_SENT, rejectText, safeParse, todayStr } from '../../../core/util.js';
import { createLog } from '../../../core/log.js';
import { gameData, gameConf } from '../../../core/game-api.js';
import { reactor } from '../../../core/reactor.js';
import { createCycle } from '../../../core/cycle.js';
import { bus, EVT } from '../../../core/bus.js';
import {
  CMD_HERO_GET_DATA,
  CMD_HERO_RECRUIT,
  EXTRACT_NORMAL,
  EXTRACT_ADVANCED,
  EXTRACT_SKILL,
  CONFIG_SKILL_FREE_CAP,
} from './constants.js';

/** @type {ReturnType<createLog>} 模块日志器（tag=HERO-RECRUIT） */
const log = createLog('HERO-RECRUIT');

/** @type {number} 本轮领到后的续领短间隔（毫秒）：留给服务端回写今日剩余，再现读排空 */
const CLAIM_GAP_MS = 1000 * 5;

/** @type {number} 数据未就绪 / 无可领兜底时的巡检间隔（毫秒） */
const IDLE_TICK_MS = 1000 * 60 * 15;

/** @type {number} 高级冷却到点后额外缓冲（毫秒），避开服务器结算时序 */
const ADV_BUFFER_MS = 1000 * 20;

/** @type {number} 日切唤醒缓冲（毫秒），对齐矿洞/每日补给的日界留白口径 */
const DAY_ROLL_BUFFER_MS = 1000 * 60 * 5;

/** @type {number} 单睡上界（毫秒）：长冷却切成多拍，纯本地读零发包，防超长定时器漂移 */
const WAIT_CAP_MS = IDLE_TICK_MS * 8;

/** @type {object|null} 网络底座（promise 封装 pocketcc.net） */
var net = null;

/** @type {object|null} reactor 上下文；alive() 反映运行态 */
var ctxRef = null;

/** @type {{normal:boolean,advanced:boolean,skill:boolean}} 运行态模块配置（configure 灌入 toModuleCfg 产物） */
var mcfg = { normal: true, advanced: true, skill: true };

/** @type {number} 连续被服务器拒绝次数，达阈值后退巡检；任一成功即清零 */
var rejectStreak = 0;

/** @type {{day:string,n:number}} 本游戏日累计成功领取数（内存态，仅面板反馈，跨 reload 清零） */
var claimed = { day: '', n: 0 };

/** @type {object|null} 最近一次 861 应答解析结果（供面板只读行现算，零额外发包） */
var lastInfo = null;

/**
 * 功能是否仍在运行（cycle 与在飞流程的存活判定）
 * @returns {boolean}
 */
function aliveFn() {
  return ctxRef ? ctxRef.alive() : false;
}

/** 面板只读行就地重算（不带 rebuild；面板关着时早退，零开销，口径同 mine-cave pokePanel） */
function pokePanel() {
  bus.emit(EVT.UI_REFRESH);
}

// ── 纯判据（无副作用，可单测；now=服务器秒、cap=技能每日上限）─────────────
/**
 * 数值安全取（缺字段/NaN → 0）。
 * @param {*} v 原值
 * @returns {number}
 */
function num(v) {
  var n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 面板原始配置 → 归一化运行时配置（toModuleCfg 产出；configure 只整体赋值、绝不二次归一）。
 * 三池默认开（缺键/非法回落 true，与 defaults 一致）；enabled 由 registry 追加、此处不读。
 * @param {object} [raw] 面板 cfg
 * @returns {{normal:boolean,advanced:boolean,skill:boolean}}
 */
function normalize(raw) {
  var c = raw || {};
  return {
    normal: c.normal !== false,
    advanced: c.advanced !== false,
    skill: c.skill !== false,
  };
}

/**
 * 组装一次免费单抽请求体——逐键对齐录制（键序 extractId,num,useDiamond,isFree,useHaveNum；isFree 恒 true）。
 * @param {number} extractId 池号
 * @returns {{extractId:number,num:number,useDiamond:boolean,isFree:boolean,useHaveNum:boolean}}
 */
function recruitBody(extractId) {
  return {
    extractId: extractId,
    num: 1,
    useDiamond: false,
    isFree: true,
    useHaveNum: false,
  };
}

/**
 * 普通招募有免费：当日剩余次数>0 且（复刻游戏）免费时刻已过。
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @returns {boolean}
 */
function normalReady(d, now) {
  return num(d.hero1FreeTodayNum) > 0 && num(d.hero1FreeEndTime) < now;
}

/**
 * 高级招募有免费：hero2FreeEndTime（epoch 秒）落在过去 → 冷却已过。
 * 要求 >0：缺字段/0 视作不可判定，宁可不领。
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @returns {boolean}
 */
function advancedReady(d, now) {
  var v = num(d.hero2FreeEndTime);
  return v > 0 && v < now;
}

/**
 * 技能研究有免费：cap>0 且 今日已用 < 上限 且（复刻游戏）免费时刻已过。
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @param {number} cap DATACONFIG 20009 每日上限
 * @returns {boolean}
 */
function skillReady(d, now, cap) {
  return cap > 0 && num(d.heroSkillFreeTodayNum) < cap && num(d.heroSkillFreeEndTime) < now;
}

/**
 * 据模块配置 + 权威免费态，列出本轮该领的池（已开且判可领）。
 * @param {{normal:boolean,advanced:boolean,skill:boolean}} cfg 模块配置
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @param {number} cap 技能每日上限
 * @returns {Array<{extractId:number,label:string}>}
 */
function planPools(cfg, d, now, cap) {
  var out = [];
  if (!d) return out;
  if (cfg.normal && normalReady(d, now)) out.push({ extractId: EXTRACT_NORMAL, label: '普通' });
  if (cfg.advanced && advancedReady(d, now))
    out.push({ extractId: EXTRACT_ADVANCED, label: '高级' });
  if (cfg.skill && skillReady(d, now, cap))
    out.push({ extractId: EXTRACT_SKILL, label: '技能研究' });
  return out;
}

/**
 * 高级池下一免费到点毫秒（冷却在未来才有值，否则 0/不可判定 → Infinity），纯读供排程与单测。
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @returns {number}
 */
function advancedCooldownMs(d, now) {
  var v = num(d && d.hero2FreeEndTime);
  if (v <= now) return 0; // 已可领（或不可判定交由领取分支）
  return (v - now) * 1000 + ADV_BUFFER_MS;
}

/**
 * 睡到下一个本地日界 + 缓冲（普通/技能的日切重置点）；封顶 26h 防时钟异常超睡。
 * @returns {number} 毫秒
 */
function dayRollDelay() {
  var now = new Date();
  var next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  var ms = next.getTime() - now.getTime() + DAY_ROLL_BUFFER_MS;
  return Math.min(Math.max(ms, IDLE_TICK_MS), 1000 * 60 * 60 * 26);
}

/**
 * 无可领时的择时：取「高级冷却到点」「本地日界」较早者，封顶 WAIT_CAP_MS（纯本地读零发包）。
 * @param {{normal:boolean,advanced:boolean,skill:boolean}} cfg 模块配置
 * @param {object} d 861 应答
 * @param {number} now 服务器秒
 * @returns {number} 毫秒
 */
function idleDelay(cfg, d, now) {
  var cands = [dayRollDelay()];
  if (cfg.advanced) {
    var cd = advancedCooldownMs(d, now);
    if (cd > 0) cands.push(cd);
  }
  return Math.min(Math.min.apply(null, cands), WAIT_CAP_MS);
}

// ── 配置读 ────────────────────────────────────────────────────────────
/**
 * 读技能研究每日免费上限（DATACONFIG["20009"]，兼容 "N"/"N|…" 串）；缺读返 0（判不可判定，不领）。
 * @returns {number}
 */
function readSkillCap() {
  var raw;
  try {
    raw = gameConf.dataConfig(CONFIG_SKILL_FREE_CAP);
  } catch (e) {
    return 0;
  }
  var s = String(raw == null ? '' : raw)
    .split(/[|,]/)[0]
    .trim();
  var n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ── 发包 ──────────────────────────────────────────────────────────────
/**
 * 现读一次 861 权威免费态。V1 send 应答 data 可能是 JSON 串，自行解析；不可得返 null。
 * @returns {Promise<object|null>}
 */
async function fetchFreeInfo() {
  if (net.isSending(CMD_HERO_GET_DATA)) return null;
  var ret;
  try {
    ret = await net.send(CMD_HERO_GET_DATA, {});
  } catch (e) {
    log.warn('cmd 861 send threw: %s', e && e.message);
    return null;
  }
  if (!ret || !ret.ok) {
    if (ret) log.debug('861 not ok code=%s reason=%s', ret.code, rejectText(ret) || '-');
    return null;
  }
  var d = typeof ret.data === 'string' ? safeParse(ret.data) : ret.data;
  return d && typeof d === 'object' ? d : null;
}

/**
 * 发一次免费单抽（862）。永不 reject；ret.ok 即服务器接受本次免费领。
 * @param {number} extractId 池号
 * @returns {Promise<{claimed:boolean, code:number, reason?:string}>}
 */
async function claimOnce(extractId) {
  var ret;
  try {
    ret = await net.send(CMD_HERO_RECRUIT, recruitBody(extractId));
  } catch (e) {
    log.warn('cmd 862 send threw (extractId=%d): %s', extractId, e && e.message);
    return { claimed: false, code: CODE_NOT_SENT };
  }
  if (!ret) return { claimed: false, code: CODE_NOT_SENT };
  var d = typeof ret.data === 'string' ? safeParse(ret.data) : ret.data;
  var ok = !!ret.ok && !!d;
  return { claimed: ok, code: ret.code, reason: ret.reason };
}

// ── 主流程 ────────────────────────────────────────────────────────────
/** cycle 单轮：现读 861 → 排空本轮所有判可领的池（每池一次）→ 按新态/冷却排下拍。 */
async function cycleRun() {
  if (!aliveFn()) return 0;
  var now = gameData.serverTime();
  var day = todayStr(now);
  if (day !== claimed.day) {
    claimed.day = day;
    claimed.n = 0;
  }
  var cap = readSkillCap();
  var d = await fetchFreeInfo();
  if (!aliveFn()) return 0;
  if (!d) {
    lastInfo = null;
    return rejectStreak >= 3 ? IDLE_TICK_MS * 2 : IDLE_TICK_MS;
  }
  lastInfo = d;

  var pools = planPools(mcfg, d, now, cap);
  if (!pools.length) return idleDelay(mcfg, d, now);

  var claimedAny = false;
  for (var i = 0; i < pools.length; i++) {
    var p = pools[i];
    var r = await claimOnce(p.extractId);
    if (!aliveFn()) return 0;
    if (r.claimed) {
      claimedAny = true;
      rejectStreak = 0;
      claimed.n++;
      log.info('hero-recruit 领取 %s(extractId=%d) 成功，今日累计 %d。', p.label, p.extractId, claimed.n);
    } else {
      rejectStreak++;
      log.info(
        'hero-recruit %s(extractId=%d) 免费被拒(streak #%d). code=%s;reason=%s',
        p.label,
        p.extractId,
        rejectStreak,
        r.code,
        rejectText(r) || '-',
      );
    }
  }
  pokePanel();
  // 领到 → 短间隔再现读排空（普通当日多次）；未领到（全被拒）→ 走冷却/日界兜底
  if (claimedAny) return CLAIM_GAP_MS;
  var now2 = gameData.serverTime();
  return rejectStreak >= 3 ? IDLE_TICK_MS * 2 : idleDelay(mcfg, lastInfo || {}, now2);
}

const cycle = createCycle({ log: log, alive: aliveFn, run: cycleRun, fallback: IDLE_TICK_MS });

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
 * 配置灌入：整体接收 toModuleCfg 归一化产物（绝不二次归一）；运行中即时唤醒一轮重判范围。
 * @param {object} cfg 模块配置
 */
function configure(cfg) {
  mcfg = normalize(cfg);
  log.debug('configured: normal=%s advanced=%s skill=%s', mcfg.normal, mcfg.advanced, mcfg.skill);
  if (ctxRef && ctxRef.alive()) cycle.kick();
}

/**
 * 运行：复位在飞态 → 立即判一拍。日切/手动领取均靠每轮现读 861 反映，无需订阅推送。
 * @param {object} ctx reactor 上下文
 */
function run(ctx) {
  ctxRef = ctx;
  rejectStreak = 0;
  lastInfo = null;
  log.info('started.');
  cycle.kick();
}

/** 暂停：清在飞只读快照（下轮 run 重新现读），无托管定时器/弹窗需额外收。 */
function pause() {
  lastInfo = null;
}

/**
 * 向 reactor 注册本功能说明书：地图限定 base/world；领免费属商店动作不参战故不设战斗门控；
 * 带独立开关（三池勾选）与只读状态行，面板走 feature 卡片 showFields=true。
 */
reactor.register({
  id: 'heroRecruit',
  label: '英雄招募',
  storageKey: 'pocketcc.feat.heroRecruit',
  symbols: ['dataCenter', 'tableManager', 'tableUtils'],
  places: ['base', 'world'],
  kinds: ['homeland'],
  offInCombat: false,
  defaults: { enabled: false, normal: true, advanced: true, skill: true },
  fields: [
    // ── 领取范围（三池各一开关，默认全开）──
    { key: 'normal', label: '普通招募', type: 'checkbox', section: '领取范围' },
    { key: 'advanced', label: '高级招募', type: 'checkbox', section: '领取范围' },
    { key: 'skill', label: '技能研究', type: 'checkbox', section: '领取范围' },
    // ── 当前状态（纯读最近一次 861 快照现算，零额外发包；值随 UI_REFRESH / 开面板就地重算）──
    {
      key: '_hrTotal',
      label: '今日已领',
      type: 'text',
      section: '当前状态',
      get: function () {
        return claimed.n > 0 ? '今日 ' + claimed.n + ' 次' : '—';
      },
    },
    {
      key: '_hrNormal',
      label: '普通剩余',
      type: 'text',
      section: '当前状态',
      get: function () {
        if (!mcfg.normal) return '未开启';
        if (!lastInfo) return '待首轮 861 应答';
        return '剩 ' + num(lastInfo.hero1FreeTodayNum);
      },
    },
    {
      key: '_hrAdvanced',
      label: '高级招募',
      type: 'text',
      section: '当前状态',
      get: function () {
        if (!mcfg.advanced) return '未开启';
        if (!lastInfo) return '待首轮 861 应答';
        var cd = advancedCooldownMs(lastInfo, gameData.serverTime());
        if (cd <= 0) return '可领';
        return '冷却剩 ' + Math.ceil(cd / 60000) + ' 分';
      },
    },
    {
      key: '_hrSkill',
      label: '技能研究',
      type: 'text',
      section: '当前状态',
      get: function () {
        if (!mcfg.skill) return '未开启';
        if (!lastInfo) return '待首轮 861 应答';
        var cap = readSkillCap();
        if (cap <= 0) return '上限未知';
        var left = cap - num(lastInfo.heroSkillFreeTodayNum);
        return '剩 ' + Math.max(0, left) + '/' + cap;
      },
    },
  ],
  toModuleCfg: normalize,
  install: install,
  configure: configure,
  run: run,
  pause: pause,
});

// 单测导出（仅供 tests/feats/hero-recruit.test.js 断言判据；运行期无消费方）
export {
  normalize,
  recruitBody,
  normalReady,
  advancedReady,
  skillReady,
  planPools,
  advancedCooldownMs,
  idleDelay,
};
/** 单测专用：复位在飞态（等价 run() 的复位段，不 kick 循环） */
export function resetForTest() {
  rejectStreak = 0;
  claimed = { day: '', n: 0 };
  lastInfo = null;
}
