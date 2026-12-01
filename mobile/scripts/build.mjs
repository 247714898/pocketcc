// 手机壳资产构建：① 打包 bridge-mobile.js → assets/pcc/；② 从 extension/dist 同步三份壳产物；
// ③ 写 build-info.json（版本/通道）供 shim 与壳同口径。
// 通道必须与扩展本次构建一致：bridge 的 NS 由 __PCC_CHANNEL__ 派生，错通道会让 postMessage 协议静默失配。
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(here, '..');
const repoRoot = resolve(mobileRoot, '..');
const distDir = resolve(repoRoot, 'extension', 'dist');
const outDir = resolve(mobileRoot, 'android', 'app', 'src', 'main', 'assets', 'pcc');

/** @type {string[]} 从 extension/dist 原样同步的壳产物（page-boot 在 App 内不需要） */
const SHELL_ARTIFACTS = ['anti-throttle.js', 'shell.js', 'remote.js'];

/**
 * 读扩展本次构建的通道（dev/snapshot/release）。
 * esbuild.config.mjs 的 --print-update-config 是纯读取模式：不写盘、不构建，只回一行 JSON。
 * @returns {'dev'|'snapshot'|'release'}
 */
function extensionChannel() {
  const r = spawnSync(process.execPath, ['esbuild.config.mjs', '--print-update-config'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`读取扩展构建配置失败：${r.stderr || r.stdout || 'unknown error'}`);
  }
  const line = String(r.stdout || '')
    .trim()
    .split('\n')
    .pop();
  try {
    return JSON.parse(line).channel;
  } catch (e) {
    throw new Error(`无法解析扩展构建配置输出：${line}`, { cause: e });
  }
}

/**
 * 解析 esbuild 模块：优先本工程 node_modules，缺失时回落到仓库根的（根已有 esbuild 即可跑通）。
 * @returns {Promise<typeof import('esbuild')>}
 */
async function loadEsbuild() {
  try {
    return await import('esbuild');
  } catch {
    // 本工程未 npm install：复用根 devDependencies 的 esbuild，避免为一次打包装第二份
    return createRequire(resolve(repoRoot, 'package.json'))('esbuild');
  }
}

/** @type {{version:string}} 版本真相源（与扩展共用根 package.json） */
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
const channel = extensionChannel();

// 先校验扩展产物：缺件说明根构建没跑，直接失败而不是产出一个「没有功能」的壳
const missing = SHELL_ARTIFACTS.filter((f) => !existsSync(resolve(distDir, f)));
if (missing.length > 0) {
  console.error(
    `[mobile] extension/dist 缺产物：${missing.join(', ')}\n` +
      '        先在仓库根执行 npm run build（或 npm run build:release），再回来构建手机壳。',
  );
  process.exit(1);
}

mkdirSync(outDir, { recursive: true });

const esbuild = await loadEsbuild();
await esbuild.build({
  entryPoints: [resolve(mobileRoot, 'js', 'bridge-mobile.js')],
  outfile: resolve(outDir, 'bridge-mobile.js'),
  bundle: true,
  format: 'iife',
  target: ['chrome110'],
  sourcemap: false,
  minify: false,
  legalComments: 'eof',
  logLevel: 'info',
  // 与扩展壳产物同通道：NS 由 constants.js 的 __PCC_CHANNEL__ 派生，两边必须同值
  define: {
    __PCC_CHANNEL__: JSON.stringify(channel),
    __PCC_VERSION__: JSON.stringify(pkg.version),
  },
});

for (const file of SHELL_ARTIFACTS) {
  copyFileSync(resolve(distDir, file), resolve(outDir, file));
}

writeFileSync(
  resolve(outDir, 'build-info.json'),
  `${JSON.stringify({ version: pkg.version, channel, builtAt: new Date().toISOString() }, null, 2)}\n`,
);

console.log(
  `[mobile] 资产就绪 → ${outDir}\n` +
    `         通道 ${channel} · 版本 ${pkg.version} · 产物 ${SHELL_ARTIFACTS.concat('bridge-mobile.js', 'build-info.json').join(', ')}`,
);
