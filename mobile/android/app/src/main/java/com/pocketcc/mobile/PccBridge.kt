package com.pocketcc.mobile

import android.content.Context
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONObject
import java.io.File

/**
 * 页面世界可见的原生桥（window.__pccNative）。
 * 只暴露 bridge-mobile.js 明确约定的小面，避免把 WebView 变成通用文件/网络出入口：
 *   getAsset / appendRecord / getVersion / toast。
 */
class PccBridge(private val context: Context, private val webView: WebView) {

    /**
     * 读 App 内置资产（pcc/remote.js 基线、pcc/build-info.json）。
     * @param path assets 内相对路径（不含 pcc/ 前缀）
     * @return 文件全文；缺失时返回空串由 shim 降级
     */
    @JavascriptInterface
    fun getAsset(path: String): String = try {
        context.assets.open("pcc/$path").bufferedReader(Charsets.UTF_8).use { it.readText() }
    } catch (e: Exception) {
        ""
    }

    /**
     * dashcam 批次落盘（替代桌面端 POST 127.0.0.1:7391 的服务端）。
     * payload: { kind:'rec'|'log', session|run, uid, ndjson }
     * → files/dashcam/<kind>/<session>-u<uid>.ndjson（追加）
     *
     * @param payload JSON 字符串（字段语义与扩展 dashcam-flush 协议一致）
     * @return 是否写入成功
     */
    @JavascriptInterface
    fun appendRecord(payload: String): Boolean = try {
        val obj = JSONObject(payload)
        val kind = if (obj.optString("kind") == "log") "log" else "rec"
        val raw = if (kind == "log") obj.optString("run") else obj.optString("session")
        val uid = sanitize(obj.optString("uid"))
        val name = sanitize(raw.ifBlank { "session" })
        val dir = File(context.filesDir, "dashcam/$kind").apply { mkdirs() }
        val suffix = if (uid.isEmpty()) "" else "-u$uid"
        File(dir, "$name$suffix.ndjson").appendText(obj.optString("ndjson") + "\n", Charsets.UTF_8)
        true
    } catch (e: Exception) {
        false
    }

    /** App 版本号（壳/远程体版本口径以 build-info.json 为准，这里仅作兜底） */
    @JavascriptInterface
    fun getVersion(): String = BuildConfig.VERSION_NAME

    /** 原生提示（调试用） */
    @JavascriptInterface
    fun toast(message: String) {
        webView.post { Toast.makeText(context, message, Toast.LENGTH_SHORT).show() }
    }

    /**
     * 文件名净化：防路径穿越并限长（与 dashcam store 的命名纪律一致）。
     * @param raw 原始名字
     * @return 只含 [A-Za-z0-9._-] 的安全名字
     */
    private fun sanitize(raw: String): String =
        raw.replace(Regex("[^A-Za-z0-9._-]"), "_").trimStart('.').take(80)
}
