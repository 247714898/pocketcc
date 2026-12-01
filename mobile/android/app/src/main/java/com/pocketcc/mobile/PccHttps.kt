package com.pocketcc.mobile

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URL
import javax.net.ssl.HttpsURLConnection

/**
 * 受控 HTTPS GET：升级通道（正文/清单/APK）只允许 OSS 桶，响应体限长。
 * 与 PccBridge.httpGet 同一边界，供原生侧更新器复用（网页世界碰不到这个入口）。
 */
object PccHttps {

    /** 升级通道所在 OSS 桶；换桶时与 PccBridge 同步。 */
    const val ALLOWED_HOST = "pocketcc.oss-cn-beijing.aliyuncs.com"

    /**
     * 同步 GET（调用方自己放后台线程）。
     * @param url https 地址，host 必须在白名单内
     * @param timeoutMs 连接/读超时（连接最多 5s）
     * @param maxBytes 响应体上限，超过直接失败
     * @return 原始字节
     */
    fun get(url: String, timeoutMs: Int, maxBytes: Int): ByteArray {
        val parsed = URL(url)
        if (parsed.protocol != "https") throw IOException("https only")
        if (!parsed.host.equals(ALLOWED_HOST, ignoreCase = true)) {
            throw IOException("host not allowed: ${parsed.host}")
        }
        if (parsed.port != -1 && parsed.port != 443) {
            throw IOException("port not allowed: ${parsed.port}")
        }
        val conn = (parsed.openConnection() as HttpsURLConnection).apply {
            connectTimeout = minOf(5000, timeoutMs)
            readTimeout = timeoutMs
            requestMethod = "GET"
            useCaches = false
            setRequestProperty("Cache-Control", "no-cache")
        }
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IOException("http $code")
            val input = conn.inputStream ?: throw IOException("no body")
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            input.use {
                while (true) {
                    val n = it.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > maxBytes) throw IOException("body too large")
                    out.write(buf, 0, n)
                }
            }
            return out.toByteArray()
        } finally {
            conn.disconnect()
        }
    }
}
