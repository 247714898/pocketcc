/**
 * 扫描时段字段类型 module（type:'scansched'，卡车争夺：默认 / 全天固定 / 自定义 三种策略）。
 *
 * 一个容器承载三块编辑区（按 scanMode 切换）：
 *   默认     —— 只读展示 fd.builtin 给出的内置推荐时段；
 *   全天固定 —— 一个扫描间隔 + 可选静默时段（该时段不扫）；
 *   自定义   —— 逐行 [起 ~ 止 ▶ 间隔 秒 ×]，可增删；未覆盖的时间不扫，开始≥结束视为跨午夜。
 * 控件仍是原生 <input type=time>（外观/上下键/校验不变），只在 mount 里补一层数字键入：
 *   自己攒 0-9 键、按 HHMM / HMM 解析后整体回写 value，解决原生分段输入要求两次按键间隔很短的问题
 *   （830 / 0830 都能慢敲，不要求连打速度）。
 *
 * 值落顶层标量键（scanMode / scanFixedIv / scanQuietOn / scanQuietStart / scanQuietEnd / scanSegs），
 *   与 registry.assignDefaults「数组拷两层、对象只拷一层」的口径对齐——容器型字段不引入嵌套对象共享。
 * 只做编辑与提交：间隔下限（3s）与时段展开由 feat 侧 configure 统一钳制。
 *
 * 依赖面 = dom.js（escAttr）+ ctx；不反查 fields.js/wire.js。
 */
import { escAttr } from '../dom.js';

const MODES = [
  { value: 'default', label: '默认' },
  { value: 'fixed', label: '全天固定' },
  { value: 'custom', label: '自定义时段' },
];

/** HH:MM 原样（非法给兜底），渲染用 */
function hm(v, dflt) {
  return /^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v) : dflt || '00:00';
}

/** 取自定义时段数组（非数组就地置 []，镜像 timeranges） */
function segsOf(c) {
  if (!Array.isArray(c.scanSegs)) c.scanSegs = [];
  return c.scanSegs;
}

/** 取行对象（越界返回 null） */
function rowOf(c, idx) {
  const list = segsOf(c);
  return idx >= 0 && idx < list.length ? list[idx] : null;
}

/** 模式按钮 + 当前策略的编辑区 */
function modeHTML(c, fd) {
  const mode = c.scanMode === 'fixed' || c.scanMode === 'custom' ? c.scanMode : 'default';
  const tabs = MODES.map(
    (m) =>
      `<button type="button" class="pc-sch-mode${m.value === mode ? ' active' : ''}" data-mode="${m.value}" aria-pressed="${m.value === mode}">${m.label}</button>`,
  ).join('');
  let body;
  if (mode === 'fixed') {
    const quietOn = !!c.scanQuietOn;
    const off = quietOn ? '' : ' disabled';
    body =
      `<div class="pc-sch-frow"><span class="pc-sch-flab">扫描间隔</span>` +
      `<input type="number" class="pc-sch-iv" data-part="fixedIv" min="3" step="1" value="${escAttr(c.scanFixedIv)}">` +
      `<span class="pc-sch-unit">秒</span></div>` +
      `<label class="pc-sch-q"><input type="checkbox" class="pc-sch-qin"${quietOn ? ' checked' : ''}> 启用静默时段（该时段不扫）</label>` +
      `<div class="pc-sch-row${quietOn ? '' : ' pc-sch-off'}">` +
      `<input type="time" class="pc-tinp pc-sch-time" data-part="quietStart" value="${escAttr(hm(c.scanQuietStart, '01:00'))}"${off}>` +
      `<span class="pc-tdash">~</span>` +
      `<input type="time" class="pc-tinp pc-sch-time" data-part="quietEnd" value="${escAttr(hm(c.scanQuietEnd, '09:00'))}"${off}>` +
      `</div>` +
      `<div class="pc-rnghint">全天统一节奏，最小 3 秒（游戏列表重随机节流下限）。</div>`;
  } else if (mode === 'custom') {
    const rows = segsOf(c)
      .map(
        (r, i) =>
          `<div class="pc-sch-row">` +
          `<input type="time" class="pc-tinp pc-sch-time" data-part="start" data-idx="${i}" value="${escAttr(hm(r && r.start, '00:00'))}">` +
          `<span class="pc-tdash">~</span>` +
          `<input type="time" class="pc-tinp pc-sch-time" data-part="end" data-idx="${i}" value="${escAttr(hm(r && r.end, '00:00'))}">` +
          `<span class="pc-sch-ico" title="扫描间隔">▶</span>` +
          `<input type="number" class="pc-sch-iv" data-part="iv" data-idx="${i}" min="3" step="1" value="${escAttr(r && r.iv)}">` +
          `<span class="pc-sch-unit">秒</span>` +
          `<button type="button" class="pc-sch-del" data-idx="${i}" title="删除时段" aria-label="删除时段">×</button>` +
          `</div>`,
      )
      .join('');
    body =
      `<div class="pc-sch-rows">${rows || '<div class="pc-rnghint">无时段，点下方＋添加；空表 = 不扫描</div>'}</div>` +
      `<button type="button" class="pc-sch-add">＋ 添加时段</button>` +
      `<div class="pc-rnghint">未覆盖的时间不扫描；开始≥结束视为跨午夜；间隔最小 3 秒。时间直接敲数字：830 / 0830 都行，不要求连打速度。</div>`;
  } else {
    const builtin = Array.isArray(fd.builtin) ? fd.builtin : [];
    const chips = builtin
      .map(
        (r) =>
          `<span class="pc-sch-chip"><span class="pc-sch-dot"></span>${escAttr(hm(r && r.start))}–${escAttr(hm(r && r.end))} · ${Number(r && r.iv) || 0}s</span>`,
      )
      .join('');
    body =
      `<div class="pc-sch-sub">内置推荐时段（只读）：一套默认黄金时段，不满意就切「自定义时段」。</div>` +
      `<div class="pc-sch-chips">${chips}</div>` +
      `<div class="pc-rnghint">跨入新时段后，扫描节奏从该时段起点重新计时；未覆盖的时间不扫描。</div>`;
  }
  return `<div class="pc-sch-modes" role="group" aria-label="扫描策略">${tabs}</div>${body}`;
}

// ── 原生 type=time 的数字键入层（只在 mount 里接面板级委托，作用域限 .pc-sch-time）──
// 原生分段输入约 1s 内要连打两次数字才会拼成两位数；这里只接管 0-9：攒缓冲、按 HHMM / HMM 解析后整体回写。
// 规则：默认从「时」收——1 位=时；2 位 ≤23 仍是时，否则第 2 位起进分；点右半边则从「分」开始收（1 位=0X 分）。
// 写完派发 input（内存同步）/ change（完整一轮才派发，触发 commit）。
const typingStateMap = new WeakMap();

function typingState(inp) {
  let st = typingStateMap.get(inp);
  if (!st) {
    st = { buf: '', anchor: 'h' };
    typingStateMap.set(inp, st);
  }
  return st;
}

function timeParts(v) {
  const mm = /^(\d{1,2}):(\d{2})/.exec(v || '');
  return mm
    ? { h: Math.min(23, parseInt(mm[1], 10)), m: Math.min(59, parseInt(mm[2], 10)) }
    : { h: 0, m: 0 };
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function writeTime(inp, h, m) {
  inp.value = pad2(Math.max(0, Math.min(23, h | 0))) + ':' + pad2(Math.max(0, Math.min(59, m | 0)));
}

function fire(inp, type) {
  inp.dispatchEvent(new Event(type, { bubbles: true }));
}

function digitInto(inp, d) {
  const st = typingState(inp);
  const cur = timeParts(inp.value);
  st.buf += d;
  const buf = st.buf;
  let h = cur.h;
  let m = cur.m;
  let done = false;
  if (st.anchor === 'm') {
    if (buf.length === 1) {
      m = parseInt(buf, 10);
    } else {
      m = parseInt(buf.slice(0, 2), 10);
      done = true;
    }
  } else if (buf.length === 1) {
    h = parseInt(buf, 10);
  } else {
    const two = parseInt(buf.slice(0, 2), 10);
    const hd = two <= 23 ? 2 : 1;
    h = two <= 23 ? two : parseInt(buf.charAt(0), 10);
    const rem = buf.slice(hd);
    if (rem.length === 1) m = parseInt(rem, 10);
    else if (rem.length >= 2) {
      m = parseInt(rem.slice(0, 2), 10);
      done = true;
    }
  }
  writeTime(inp, h, m);
  fire(inp, 'input');
  if (done) {
    st.buf = '';
    fire(inp, 'change');
  }
}

/**
 * 面板级装配：数字键入层每面板只装一次（卡体重建不重绑）。
 * @param {Element} panel 面板根
 */
function mountTimeTyping(panel) {
  if (panel.__pcScanTyping) return;
  panel.__pcScanTyping = true;
  panel.addEventListener('pointerdown', (e) => {
    const inp = e.target && e.target.closest ? e.target.closest('input.pc-sch-time') : null;
    if (!inp) return;
    const rect = inp.getBoundingClientRect();
    const st = typingState(inp);
    st.buf = '';
    st.anchor = e.clientX - rect.left < rect.width * 0.5 ? 'h' : 'm';
  });
  panel.addEventListener('focusin', (e) => {
    const inp = e.target;
    if (inp && inp.classList && inp.classList.contains('pc-sch-time')) typingState(inp).buf = '';
  });
  panel.addEventListener('keydown', (e) => {
    const inp = e.target;
    if (!inp || !inp.classList || !inp.classList.contains('pc-sch-time')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key >= '0' && e.key <= '9' && e.key.length === 1) {
      e.preventDefault();
      digitInto(inp, e.key);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Escape') typingState(inp).buf = '';
  });
}

/** 扫描时段类型（box 容器；interface 形状见 index.js 头注释） */
export const scanschedType = {
  type: 'scansched',
  kind: 'box',
  cls: 'pc-sch',
  render(val, fd, c) {
    void val;
    return modeHTML(c, fd);
  },
  mount: mountTimeTyping,
  events: [
    {
      on: 'click',
      sel: '.pc-sch-mode',
      run(e, ctx) {
        const btn = e.target.closest('.pc-sch-mode');
        if (!btn) return;
        ctx.c.scanMode = btn.dataset.mode;
        ctx.refresh();
        ctx.commit();
      },
    },
    {
      on: 'click',
      sel: '.pc-sch-add',
      run(e, ctx) {
        segsOf(ctx.c).push({ start: '09:00', end: '18:00', iv: 60 });
        ctx.refresh();
        ctx.commit();
      },
    },
    {
      on: 'click',
      sel: '.pc-sch-del',
      run(e, ctx) {
        const btn = e.target.closest('.pc-sch-del');
        if (!btn) return;
        const list = segsOf(ctx.c);
        const idx = +btn.dataset.idx;
        if (idx < 0 || idx >= list.length) return;
        list.splice(idx, 1);
        ctx.refresh();
        ctx.commit();
      },
    },
    {
      // 敲字实时同步进内存（不落盘）：防止未 blur 的编辑被增删/切策略的整块重绘吞掉
      on: 'input',
      sel: '.pc-sch-time,.pc-sch-iv',
      run(e, ctx) {
        const el = e.target;
        const part = el.dataset.part;
        const idx = +el.dataset.idx;
        if (el.classList.contains('pc-sch-time')) {
          if (part === 'quietStart' || part === 'quietEnd') {
            ctx.c[part === 'quietStart' ? 'scanQuietStart' : 'scanQuietEnd'] = el.value;
          } else {
            const row = rowOf(ctx.c, idx);
            if (row) row[part === 'end' ? 'end' : 'start'] = el.value;
          }
          return;
        }
        if (part === 'fixedIv') {
          ctx.c.scanFixedIv = el.value;
        } else if (part === 'iv') {
          const row = rowOf(ctx.c, idx);
          if (row) row.iv = el.value;
        }
      },
    },
    {
      on: 'change',
      sel: '.pc-sch-time',
      run(e, ctx) {
        const el = e.target;
        const part = el.dataset.part;
        if (part === 'quietStart' || part === 'quietEnd') {
          ctx.c[part === 'quietStart' ? 'scanQuietStart' : 'scanQuietEnd'] = el.value || '00:00';
        } else {
          const row = rowOf(ctx.c, +el.dataset.idx);
          if (row) row[part === 'end' ? 'end' : 'start'] = el.value || '00:00';
        }
        ctx.commit();
      },
    },
    {
      on: 'change',
      sel: '.pc-sch-iv',
      run(e, ctx) {
        const el = e.target;
        const part = el.dataset.part;
        let n = parseInt(el.value, 10);
        if (!isFinite(n)) n = part === 'fixedIv' ? 30 : 60;
        n = Math.max(3, n);
        el.value = n;
        if (part === 'fixedIv') {
          ctx.c.scanFixedIv = n;
        } else {
          const row = rowOf(ctx.c, +el.dataset.idx);
          if (row) row.iv = n;
        }
        ctx.commit();
      },
    },
    {
      on: 'change',
      sel: '.pc-sch-qin',
      run(e, ctx) {
        ctx.c.scanQuietOn = !!e.target.checked;
        ctx.refresh();
        ctx.commit();
      },
    },
  ],
};
