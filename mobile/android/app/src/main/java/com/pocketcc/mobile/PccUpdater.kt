package com.pocketcc.mobile

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.MessageDigest

/**
 * APK 自更新（手动触发：长按桌面图标 → 检查更新）。
 *
 * 发布件由 build-apk 生成到 mobile/out/oss/<channel>/（latest.json + apk），
 * 手动上传到 https://pocketcc.oss-cn-beijing.aliyuncs.com/mobile/<channel>/。
 * 下载后校验 sha256；安装交给系统 PackageInstaller（签名不一致时系统拒绝，OS 是最后一道防线）。
 * dev 通道不检查更新（本地壳，没有 OSS 发布件）。
 */
object PccUpdater {
    private const val APK_NAME = "update.apk"
    private const val META_NAME = "update.json"
    private const val MAX_MANIFEST_BYTES = 256 * 1024
    private const val MAX_APK_BYTES = 128 * 1024 * 1024
    private val APK_FILE_RE = Regex("^[A-Za-z0-9._-]+\\.apk$")

    private val main = Handler(Looper.getMainLooper())

    /**
     * 检查 → 下载 → 拉起系统安装器。可重复点击：
     * 已下载且版本匹配时直接安装，不重复下载；用户刚授权「未知来源」后点一次即可继续。
     * @param context Activity 或 Application（内部只取 applicationContext）
     */
    fun check(context: Context) {
        val app = context.applicationContext
        val config = readConfig(app)
        if (config == null || config.channel == "dev" || config.apkBase.isBlank()) {
            toast(app, "当前是 dev 包，不检查 APK 更新")
            return
        }
        // 已下载但上次没允许「安装未知应用」：直接再拉起安装器。
        val pending = readPending(app)
        if (pending != null && pending > BuildConfig.VERSION_CODE && File(app.cacheDir, APK_NAME).exists()) {
            install(app)
            return
        }
        toast(app, "正在检查更新…")
        Thread {
            runCatching { doCheck(app, config) }
                .onFailure { toast(app, "更新失败：${it.message ?: it.javaClass.simpleName}") }
        }.start()
    }

    /** 拉清单、比版本、下载 APK、校验 sha256，最后切主线程安装。 */
    private fun doCheck(app: Context, config: Config) {
        val manifest = PccHttps.get(config.apkBase + "latest.json", 15000, MAX_MANIFEST_BYTES)
        val obj = JSONObject(String(manifest, Charsets.UTF_8))
        val versionCode = obj.optInt("versionCode", 0)
        val versionName = obj.optString("version")
        if (versionCode <= BuildConfig.VERSION_CODE) {
            toast(app, "已是最新版本（${BuildConfig.VERSION_NAME}）")
            return
        }
        val apkName = obj.optString("apk")
        val sha = obj.optString("sha256").lowercase()
        if (!APK_FILE_RE.matches(apkName) || sha.length != 64) {
            throw IOException("latest.json 字段非法")
        }
        toast(app, "发现新版本 $versionName，开始下载…")
        val bytes = PccHttps.get(config.apkBase + apkName, 120000, MAX_APK_BYTES)
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val actual = digest.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        if (actual != sha) throw IOException("sha256 校验失败")
        File(app.cacheDir, APK_NAME).writeBytes(bytes)
        writePending(app, versionCode)
        install(app)
    }

    /** 拉起系统安装器；Android 8+ 先确认「安装未知应用」权限，没有就引导去设置。 */
    private fun install(app: Context) {
        main.post {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !app.packageManager.canRequestPackageInstalls()
            ) {
                toast(app, "请允许本应用安装未知应用，然后重新点「检查更新」")
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${app.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { app.startActivity(intent) }
                    .onFailure { toast(app, "请在系统设置中允许安装未知应用") }
                return@post
            }
            val file = File(app.cacheDir, APK_NAME)
            if (!file.exists()) {
                toast(app, "安装包已丢失，请重新检查更新")
                return@post
            }
            val uri = FileProvider.getUriForFile(app, "${app.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            runCatching { app.startActivity(intent) }
                .onFailure { toast(app, "无法拉起安装器：${it.message}") }
        }
    }

    /** build-info.json 里的通道与 APK 基址（旧包无 apkBase 时由 ossBase 推导）。 */
    private fun readConfig(context: Context): Config? = runCatching {
        val text = context.assets.open("pcc/build-info.json")
            .bufferedReader(Charsets.UTF_8)
            .use { it.readText() }
        val obj = JSONObject(text)
        val base = obj.optString("apkBase").ifBlank {
            obj.optString("ossBase").replace("/extension/", "/mobile/")
        }
        Config(obj.optString("channel", "dev"), base)
    }.getOrNull()

    private fun readPending(context: Context): Int? = runCatching {
        val text = File(context.cacheDir, META_NAME).readText(Charsets.UTF_8)
        JSONObject(text).optInt("versionCode", 0)
    }.getOrNull()?.takeIf { it > 0 }

    private fun writePending(context: Context, versionCode: Int) {
        File(context.cacheDir, META_NAME).writeText(
            JSONObject().put("versionCode", versionCode).toString(),
            Charsets.UTF_8,
        )
    }

    private fun toast(context: Context, message: String) {
        main.post { Toast.makeText(context, message, Toast.LENGTH_LONG).show() }
    }

    private data class Config(val channel: String, val apkBase: String)
}
