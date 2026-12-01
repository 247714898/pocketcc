// 手机壳的 bridge 实现（页面世界）：替代扩展 ISOLATED world 的 bridge.js。
// 协议与桌面版逐字段一致（__ns / dir / id / op），因此 shell.js、remote.js、anti-throttle.js
// 三份扩展产物在 App 内原样复用，玩法远程体也不需要移动端分支。
// 差异只在「对端」：chrome.storage.local → IndexedDB，chrome.runtime 消息 → 原生桥或本地兜底。
// 注意：本文件刻意不定义 window.chrome —— shell.js 用 `chrome.runtime.getURL` 做世界自检，
// 伪造扩展上下文会让壳误判为隔离世界并主动让位。
import { NS } from '../../extension/src/core/constants.js';

(() => {
  // 幂等守卫：同一页面内只允许绑定一次消息监听（与桌面 bridge.js 同名标志，语义一致）。
  if (window.__pocketccBridgeInited) return;
  window.__pocketccBridgeInited = true;

  /** @type {string} 远程体缓存键：只存一份「待执行正文」，语义同桌面版 CACHE_KEY */
  const CACHE_KEY = `${NS}.bundle-cache`;

  /** @type {IDBDatabase|null} 已打开的 KV 库 */
  let db = null;
  /** @type {Promise<IDBDatabase>|null} 打开中的连接（并发请求去重） */
  let opening = null;

  /**
   * 打开/复用 KV 库。IndexedDB 在 WebView 里随 App 数据持久化，等价 chrome.storage.local 的落盘语义。
   * @returns {Promise<IDBDatabase>}
   */
  function openDb() {
    if (db) return Promise.resolve(db);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(`${NS}.mobile`, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => {
        db = req.result;
        opening = null;
        resolve(db);
      };
      req.onerror = () => {
        opening = null;
        reject(req.error);
      };
    });
    return opening;
  }

  /**
   * 取一次 object store（每次操作一个事务）。
   * @param {IDBTransactionMode} mode readonly | readwrite
   * @returns {Promise<IDBObjectStore>}
   */
  function store(mode) {
    return openDb().then((d) => d.transaction('kv', mode).objectStore('kv'));
  }

  /**
   * 读单个键。
   * @param {IDBValidKey} key 存储键
   * @returns {Promise<*>}
   */
  function kvGetOne(key) {
    return store('readonly').then(
      (s) =>
        new Promise((resolve, reject) => {
          const req = s.get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        }),
    );
  }

  /**
   * 读键：兼容 chrome.storage.local.get 的取值形态（字符串 / 数组 / null=全量）。
   * @param {string|string[]|null|undefined} key 键或键数组
   * @returns {Promise<*>}
   */
  async function kvGet(key) {
    if (Array.isArray(key)) {
      const out = {};
      for (const k of key) {
        const v = await kvGetOne(k);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }
    if (key === null || key === undefined) {
      const s = await store('readonly');
      return new Promise((resolve, reject) => {
        const out = {};
        const req = s.openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) {
            resolve(out);
            return;
          }
          out[cur.key] = cur.value;
          cur.continue();
        };
        req.onerror = () => reject(req.error);
      });
    }
    return kvGetOne(key);
  }

  /**
   * 写单键。
   * @param {IDBValidKey} key 存储键
   * @param {*} value 任意可结构化克隆的值
   * @returns {Promise<void>}
   */
  function kvSet(key, value) {
    return store('readwrite').then(
      (s) =>
        new Promise((resolve, reject) => {
          const req = s.put(value, key);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        }),
    );
  }

  /**
   * 删单键。
   * @param {IDBValidKey} key 存储键
   * @returns {Promise<void>}
   */
  function kvDel(key) {
    return store('readwrite').then(
      (s) =>
        new Promise((resolve, reject) => {
          const req = s.delete(key);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
        }),
    );
  }

  /** @type {{getAsset?:Function, appendRecord?:Function, getVersion?:Function, toast?:Function}|undefined} 原生桥（Android @JavascriptInterface 注入） */
  const native = window.__pccNative;

  /**
   * 读 App 内置资产文本；无原生桥（如桌面浏览器调试）时返回空串由调用方降级。
   * @param {string} path 相对 assets/pcc/ 的路径
   * @returns {string}
   */
  function assetText(path) {
    try {
      return native && typeof native.getAsset === 'function'
        ? String(native.getAsset(path) || '')
        : '';
    } catch (e) {
      console.warn('[pocketcc mobile bridge] getAsset failed:', path, e);
      return '';
    }
  }

  /** @type {{version?:string, channel?:string}|null} 构建元信息缓存（版本/通道，与壳产物同批产出） */
  let buildInfo = null;

  /**
   * 读构建元信息（assets/pcc/build-info.json，由 mobile/scripts/build.mjs 生成）。
   * @returns {{version?:string, channel?:string}}
   */
  function info() {
    if (buildInfo) return buildInfo;
    const raw = assetText('pcc/build-info.json');
    try {
      buildInfo = raw ? JSON.parse(raw) : {};
    } catch (e) {
      console.warn('[pocketcc mobile bridge] build-info 解析失败', e);
      buildInfo = {};
    }
    return buildInfo;
  }

  /**
   * 包内基线：直接读 assets 的远程体正文。
   * @returns {{ver:string, from:string, text:string}}
   */
  function baseline() {
    const text = assetText('pcc/remote.js');
    if (!text) throw new Error('baseline unreadable: assets/pcc/remote.js');
    return { ver: String(info().version || ''), from: 'baseline', text };
  }

  /**
   * 回答壳的取包请求（语义同桌面 background.serveBundle）：本地缓存优先，绝不在此等网络。
   * @param {'ready'|'baseline'} prefer 取本地最优还是强制包内基线
   * @returns {Promise<{ver:string, from:string, text:string}>}
   */
  async function serveBundle(prefer) {
    if (prefer === 'baseline') return baseline();
    const rec = await kvGet(CACHE_KEY);
    if (rec && rec.text) return { ver: String(rec.ver || ''), from: 'cache', text: rec.text };
    return baseline();
  }

  /**
   * 升级命令（子集）：quarantine 清缓存；check 暂为 no-op（OSS 通道待接原生 HTTP）。
   * @param {string} cmd update-cmd 的命令名
   * @returns {Promise<object>}
   */
  async function runCmd(cmd) {
    if (cmd === 'quarantine') {
      await kvDel(CACHE_KEY).catch(() => {});
      return {};
    }
    return { checked: false };
  }

  /**
   * dashcam 批次落盘：协议字段与桌面版 dashcam-flush / dashcam-log-flush 相同，
   * 对端由「POST 127.0.0.1:7391」换成原生文件追加。
   * @param {object} payload {kind:'rec'|'log', session?, run?, uid?, startTs?, note?, done?, ndjson}
   * @returns {boolean}
   */
  function appendRecord(payload) {
    try {
      if (native && typeof native.appendRecord === 'function') {
        return !!native.appendRecord(JSON.stringify(payload));
      }
      console.warn('[pocketcc mobile bridge] 无原生桥，dashcam 批次丢弃:', payload.kind);
    } catch (e) {
      console.warn('[pocketcc mobile bridge] appendRecord failed:', e);
    }
    return false;
  }

  /**
   * 统一回包（dir='bridge->main'，带同 id 供请求方匹配）。
   * @param {string} id 请求 id
   * @param {*} result 成功结果
   * @param {string} [error] 失败原因
   */
  function reply(id, result, error) {
    window.postMessage({ __ns: NS, dir: 'bridge->main', id, result, error }, '*');
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__ns !== NS || msg.dir !== 'main->bridge') return;

    // 报文/日志上送：fire-and-forget，与桌面版一致——不回发（发送方不消费回执），失败只记一行。
    if (msg.op === 'dashcam-flush') {
      appendRecord({
        kind: 'rec',
        session: msg.session,
        uid: msg.uid,
        startTs: msg.startTs,
        note: msg.note,
        done: !!msg.done,
        ndjson: String(msg.ndjson || ''),
      });
      return;
    }
    if (msg.op === 'dashcam-log-flush') {
      appendRecord({
        kind: 'log',
        run: msg.run,
        uid: msg.uid,
        ndjson: String(msg.ndjson || ''),
      });
      return;
    }

    // 升级通道：壳取待执行正文 / 面板发命令，都要回执（壳拿不到文本就无法启动）。
    if (msg.op === 'update-bundle' || msg.op === 'update-cmd') {
      try {
        const data =
          msg.op === 'update-bundle' ? await serveBundle(msg.prefer) : await runCmd(msg.cmd);
        reply(msg.id, data);
      } catch (e) {
        reply(msg.id, undefined, String((e && e.message) || e));
      }
      return;
    }

    // 存储代理：只认本命名空间，op 分发到 IndexedDB（get 回值，set/remove 回 true）
    const { id, op, key, value } = msg;
    let result;
    let error;
    try {
      if (op === 'get') {
        result = await kvGet(key);
      } else if (op === 'set') {
        await kvSet(key, value);
        result = true;
      } else if (op === 'remove') {
        await kvDel(key);
        result = true;
      } else {
        throw new Error(`unknown op: ${op}`);
      }
    } catch (err) {
      error = String((err && err.message) || err);
    }
    reply(id, result, error);
  });
})();
