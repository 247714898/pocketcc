package com.pocketcc.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.os.Bundle
import android.widget.Toast
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat

/**
 * 游戏页宿主：加载 H5 游戏，并按扩展 manifest 的注入时序放入三份脚本。
 *
 * 注入时序与扩展 content_scripts 一一对应：
 *   document_start → pcc/anti-throttle.js（先于游戏脚本挂节流补丁）
 *   document_start → pcc/bridge-mobile.js（替代 ISOLATED 世界的 bridge.js）
 *   document_idle  → pcc/shell.js（薄壳，向 bridge 要远程体并在页面世界执行）
 *
 * 顺序固定：bridge 必须先于 shell 就绪，否则壳的 update-bundle 请求无人应答。
 * 资产由 mobile/scripts/build.mjs 生成，缺失时直接报错而不是静默跑一个无功能的页面。
 */
class MainActivity : Activity() {
    private lateinit var webView: WebView
    private lateinit var shellText: String

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // 游戏音效：WebView 默认要求用户手势解锁音频，宿主对自有脚本放行
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        // 原生能力桥（asset 读取 / dashcam 落盘 / toast），页面侧以 window.__pccNative 访问
        webView.addJavascriptInterface(PccBridge(this, webView), "__pccNative")

        shellText = readAsset("pcc/shell.js")
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                // document_idle：页面加载完成后注入薄壳；远程体的幂等守卫在扩展侧已就位
                view.evaluateJavascript(shellText, null)
            }
        }

        WebViewCompat.addDocumentStartJavaScript(
            webView,
            readAsset("pcc/anti-throttle.js"),
            setOf(GAME_ORIGIN),
        )
        WebViewCompat.addDocumentStartJavaScript(
            webView,
            readAsset("pcc/bridge-mobile.js"),
            setOf(GAME_ORIGIN),
        )

        webView.loadUrl(GAME_URL)
        KeepAliveService.start(this)
    }

    /**
     * 读取 App 内置脚本；缺失时提示重新同步资产（mobile/ 下 npm run build）。
     * @param path assets 内相对路径
     * @return 文件全文
     */
    private fun readAsset(path: String): String = try {
        assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
    } catch (e: Exception) {
        Toast.makeText(this, "缺少 $path：先在 mobile/ 执行 npm run build", Toast.LENGTH_LONG).show()
        throw IllegalStateException("missing asset: $path", e)
    }

    override fun onDestroy() {
        KeepAliveService.stop(this)
        webView.destroy()
        super.onDestroy()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    companion object {
        private const val GAME_URL = "https://warh5.rivergame.net/"
        private const val GAME_ORIGIN = "https://warh5.rivergame.net"
    }
}
