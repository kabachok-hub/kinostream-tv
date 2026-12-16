package io.kinostream.tv

import android.annotation.SuppressLint
import android.app.ActivityManager
import org.json.JSONObject
import android.content.Intent
import android.content.pm.PackageInfo
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : AppCompatActivity() {

    private lateinit var rootLayout: FrameLayout
    private lateinit var webView: WebView
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private val updateInProgress = AtomicBoolean(false)
    private var pendingApkFile: File? = null
    @Volatile private var inputFocused = false

    companion object {
        private const val TV_URL = "https://kino-135-106-197-135.sslip.io/tv"
    }

    private fun isTrustedDownloadUrl(raw: String): Boolean {
        return try {
            val u = URL(raw)
            if (!u.protocol.equals("https", ignoreCase = true)) return false
            val h = u.host.lowercase()
            h == "github.com" ||
                h.endsWith(".github.com") ||
                h.endsWith(".githubusercontent.com") ||
                h == "kino-135-106-197-135.sslip.io"
        } catch (_: Exception) {
            false
        }
    }

    private fun notifyUpdateState(state: String, percent: Int, detail: String = "") {
        val safeState = state.replace("'", "")
        val safeDetail = detail.replace("'", "").replace("\n", " ")
        runOnUiThread {
            if (::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.onKinoUpdateState && window.onKinoUpdateState('$safeState', $percent, '$safeDetail');",
                    null
                )
            }
        }
    }

    private fun launchInstaller(apkFile: File) {
        if (!apkFile.exists()) {
            notifyUpdateState("error", 0, "APK not found")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            pendingApkFile = apkFile
            notifyUpdateState("need_permission", 100, "")
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            )
            startActivity(permIntent)
            return
        }
        pendingApkFile = null
        notifyUpdateState("installing", 100, "")
        val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(installIntent)
    }

    // Send only to the first-party top-level TV page, never to embedded players.
    private fun publishDeviceInfo() {
        if (!::webView.isInitialized || webView.url?.substringBefore('?')?.substringBefore('#') != TV_URL) return
        val am = getSystemService(ACTIVITY_SERVICE) as ActivityManager
        val memory = ActivityManager.MemoryInfo()
        am.getMemoryInfo(memory)
        val metrics = resources.displayMetrics
        val info = JSONObject()
            .put("model", Build.MODEL)
            .put("android", Build.VERSION.RELEASE)
            .put("width", metrics.widthPixels)
            .put("height", metrics.heightPixels)
            .put("totalMB", memory.totalMem / 1048576L)
            .put("freeMB", memory.availMem / 1048576L)
            .put("low", am.isLowRamDevice || memory.lowMemory)
        webView.evaluateJavascript(
            "if(location.origin==='https://kino-135-106-197-135.sslip.io' && location.pathname==='/tv' && window.__kinoDeviceInfo) window.__kinoDeviceInfo($info);", null
        )
    }

    inner class KinoAndroidBridge {
        @JavascriptInterface
        fun refreshDeviceInfo() {
            runOnUiThread { publishDeviceInfo() }
        }


        @JavascriptInterface
        fun getVersionName(): String {
            return try {
                val info: PackageInfo = packageManager.getPackageInfo(packageName, 0)
                info.versionName ?: "1.0.1"
            } catch (_: Exception) {
                "1.0.1"
            }
        }

        @JavascriptInterface
        fun getVersionCode(): Int {
            return try {
                val info: PackageInfo = packageManager.getPackageInfo(packageName, 0)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode.toInt() else @Suppress("DEPRECATION") info.versionCode
            } catch (_: Exception) {
                2
            }
        }

        @JavascriptInterface
        fun setInputFocused(focused: Boolean) {
            inputFocused = focused
        }

        @JavascriptInterface
        fun downloadAndInstall(rawUrl: String, @Suppress("UNUSED_PARAMETER") version: String) {
            if (!isTrustedDownloadUrl(rawUrl)) {
                notifyUpdateState("error", 0, "untrusted_url")
                return
            }
            if (!updateInProgress.compareAndSet(false, true)) return

            Thread {
                try {
                    notifyUpdateState("downloading", 0, "")
                    var currentUrl = rawUrl
                    var conn: HttpURLConnection? = null
                    for (hop in 0..5) {
                        val urlObj = URL(currentUrl)
                        val c = (urlObj.openConnection() as HttpURLConnection).apply {
                            instanceFollowRedirects = false
                            connectTimeout = 12000
                            readTimeout = 25000
                            setRequestProperty("User-Agent", "KinoStreamTV-Updater")
                        }
                        val code = c.responseCode
                        if (code in 301..308) {
                            val loc = c.getHeaderField("Location")
                            c.disconnect()
                            if (loc.isNullOrBlank() || !isTrustedDownloadUrl(loc)) {
                                throw IllegalStateException("unsafe_redirect")
                            }
                            currentUrl = loc
                            continue
                        }
                        conn = c
                        break
                    }
                    val activeConn = conn ?: throw IllegalStateException("too_many_redirects")
                    if (activeConn.responseCode !in 200..299) {
                        activeConn.disconnect()
                        throw IllegalStateException("http_${activeConn.responseCode}")
                    }

                    val updatesDir = File(cacheDir, "updates").apply { mkdirs() }
                    val targetFile = File(updatesDir, "kinostream-tv-update.apk")
                    val tempFile = File(updatesDir, "kinostream-tv-update.part")
                    val total = activeConn.contentLengthLong
                    var downloaded = 0L
                    var lastPct = -1

                    activeConn.inputStream.use { input ->
                        FileOutputStream(tempFile).use { output ->
                            val buf = ByteArray(16384)
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                output.write(buf, 0, read)
                                downloaded += read
                                val pct = if (total > 0) ((downloaded * 100L) / total).toInt().coerceIn(1, 99) else 50
                                if (pct != lastPct && (pct % 4 == 0 || pct >= 99)) {
                                    lastPct = pct
                                    notifyUpdateState("downloading", pct, "")
                                }
                            }
                        }
                    }
                    activeConn.disconnect()
                    if (targetFile.exists()) targetFile.delete()
                    tempFile.renameTo(targetFile)

                    runOnUiThread {
                        launchInstaller(targetFile)
                    }
                } catch (e: Exception) {
                    notifyUpdateState("error", 0, e.message ?: "download_failed")
                } finally {
                    updateInProgress.set(false)
                }
            }.start()
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "AddJavascriptInterface")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        hideSystemBars()

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#101310"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#101310"))
            isFocusable = true
            isFocusableInTouchMode = true
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                setDefaultFocusHighlightEnabled(false)
            }
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                useWideViewPort = true
                loadWithOverviewMode = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = false
                databaseEnabled = false
                setGeolocationEnabled(false)
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                cacheMode = WebSettings.LOAD_DEFAULT
                userAgentString = "$userAgentString KinoStreamTV AndroidTV"
            }
            addJavascriptInterface(KinoAndroidBridge(), "KinoAndroid")
        }

        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(webView, true)
        }

        val adKeywords = listOf(
            "doubleclick.net", "googlesyndication.com", "googleadservices.com", "imasdk.googleapis.com", "ima3.js",
            "google-analytics.com", "googletagmanager.com",
            "an.yandex.ru", "yandex.ru/ads", "adfox", "mc.yandex.ru", "adriver.ru",
            "ad.mail.ru", "r.mradx.net", "top-fwz1.mail.ru", "counter.yadro.ru", "liveinternet.ru",
            "vuegenesisvue", "load-xml", "/vast", "/vpaid", "roll=pre", "roll=post", "roll=mid", "type=nonlinear",
            "getsdk.online", "stiven-king.com", "marketgid", "mgid.com", "directadvert", "adskeeper",
            "tsyndicate", "recreativ", "adspyglass", "exoclick", "trafficfactory", "trafficstars", "juicyads",
            "propellerads", "adcash", "hilltopads", "clickadu", "galaksion", "richads", "monetag", "octoclick",
            "kadam.net", "videoroll", "videonow", "viqeo", "beseed", "buzzoola", "moevideo", "nativeroll",
            "adtag", "popunder", "clickunder", "vast", "vpaid", "preroll", "midroll", "adserver",
            "1xbet", "1xstavka", "fonbet", "melbet", "winline", "mostbet", "parimatch", "pari.ru",
            "betboom", "ligastavok", "olimpbet", "baltbet", "leon.ru", "marathonbet",
            "pinup", "pin-up", "vulkan", "vavada", "azino", "catcasino", "joycasino", "pokerdom", "stake.com"
        )
        val vastKeywords = listOf("load-xml", "vast", "vpaid", "roll=pre", "roll=post", "roll=mid", "type=nonlinear", "adtag")

        webView.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                view?.evaluateJavascript(
                    "(function(){if(!Element.prototype.replaceChildren){Element.prototype.replaceChildren=function(){while(this.firstChild)this.removeChild(this.firstChild);for(var i=0;i<arguments.length;i++){var n=arguments[i];this.appendChild(typeof n==='string'?document.createTextNode(n):n);}};}})();",
                    null
                )
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                publishDeviceInfo()
                view?.requestFocus()
                view?.evaluateJavascript("(function(){if(window.__kinoEnsureFocus)window.__kinoEnsureFocus();})();", null)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val host = request.url.host?.lowercase() ?: return false
                if (request.isForMainFrame) {
                    return host != "kino-135-106-197-135.sslip.io"
                }
                val u = request.url.toString().lowercase()
                return host != "kino-135-106-197-135.sslip.io" && adKeywords.any { u.contains(it) }
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val u = request.url.toString().lowercase()
                val host = request.url.host?.lowercase() ?: ""
                if (host != "kino-135-106-197-135.sslip.io" && adKeywords.any { u.contains(it) }) {
                    if (vastKeywords.any { u.contains(it) }) {
                        val emptyVast = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><VAST version=\"3.0\"></VAST>"
                        return WebResourceResponse("application/xml", "utf-8", ByteArrayInputStream(emptyVast.toByteArray()))
                    }
                    if (u.endsWith(".js") || u.contains(".js?")) {
                        return WebResourceResponse("application/javascript", "utf-8", ByteArrayInputStream(ByteArray(0)))
                    }
                    return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
                }
                return super.shouldInterceptRequest(view, request)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: android.os.Message?
            ): Boolean = false
            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (customView != null) {
                    callback?.onCustomViewHidden()
                    return
                }
                customView = view
                customViewCallback = callback
                webView.visibility = View.GONE
                rootLayout.addView(
                    view,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                    )
                )
                hideSystemBars()
            }

            override fun onHideCustomView() {
                customView?.let { rootLayout.removeView(it) }
                customView = null
                customViewCallback?.onCustomViewHidden()
                customViewCallback = null
                webView.visibility = View.VISIBLE
                hideSystemBars()
            }
        }

        rootLayout.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(rootLayout)
        webView.clearCache(false)
        webView.loadUrl(TV_URL)
        webView.requestFocus()
    }

    override fun onResume() {
        super.onResume()
        publishDeviceInfo()
        if (::webView.isInitialized && customView == null) {
            webView.requestFocus()
        }
        val pending = pendingApkFile
        if (pending != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && packageManager.canRequestPackageInstalls()) {
            launchInstaller(pending)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && ::webView.isInitialized && customView == null) {
            webView.requestFocus()
            webView.evaluateJavascript("(function(){if(window.__kinoEnsureFocus)window.__kinoEnsureFocus();})();", null)
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (::webView.isInitialized && customView == null) {
            if (event.action == KeyEvent.ACTION_DOWN && !webView.hasFocus()) {
                webView.requestFocus()
            }
            val mapped = when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
                KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
                KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
                KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
                else -> null
            }
            if (mapped != null && (!inputFocused || mapped == "ArrowUp" || mapped == "ArrowDown")) {
                if (event.action == KeyEvent.ACTION_DOWN && (mapped != "Enter" || event.repeatCount == 0)) {
                    webView.evaluateJavascript("window.__kinoDpad && window.__kinoDpad('$mapped');", null)
                }
                return true
            }
        }
        return super.dispatchKeyEvent(event)
    }

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE || keyCode == KeyEvent.KEYCODE_MEDIA_PLAY || keyCode == KeyEvent.KEYCODE_MEDIA_PAUSE) {
            webView.evaluateJavascript("(function(){var b=document.getElementById('tvPlayPause'),p=document.getElementById('tvPlayerOverlay');if(p&&!p.hidden&&b){b.click();return 'ok';}})();", null)
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD) {
            webView.evaluateJavascript("(function(){var b=document.getElementById('tvSeekFwd'),p=document.getElementById('tvPlayerOverlay');if(p&&!p.hidden&&b){b.click();return 'ok';}})();", null)
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_MEDIA_REWIND) {
            webView.evaluateJavascript("(function(){var b=document.getElementById('tvSeekBack'),p=document.getElementById('tvPlayerOverlay');if(p&&!p.hidden&&b){b.click();return 'ok';}})();", null)
            return true
        }
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (customView != null) {
                webView.webChromeClient?.onHideCustomView()
                return true
            }
            webView.evaluateJavascript(
                "(function(){if(window.__kinoHandleBack){return window.__kinoHandleBack();}var pk=document.getElementById('tvPickerModal'),p=document.getElementById('tvPlayerOverlay'),d=document.getElementById('tvDetailModal'),m=document.getElementById('tvQrModal');if((pk&&!pk.hidden)||(p&&!p.hidden)||(d&&!d.hidden)||(m&&!m.hidden)){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));return 'handled';}return 'pass';})();"
            ) { result ->
                if (result != "\"handled\"") {
                    if (webView.canGoBack()) webView.goBack() else finish()
                }
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_MODERATE && ::webView.isInitialized) {
            webView.clearCache(false)
            webView.evaluateJavascript("window.__kinoTrimMemory && window.__kinoTrimMemory();", null)
        }
    }

    override fun onLowMemory() {
        super.onLowMemory()
        if (::webView.isInitialized) {
            webView.clearCache(false)
            webView.evaluateJavascript("window.__kinoTrimMemory && window.__kinoTrimMemory();", null)
        }
    }

    override fun onDestroy() {
        CookieManager.getInstance().flush()
        if (::webView.isInitialized) {
            webView.stopLoading()
            webView.clearCache(false)
            if (::rootLayout.isInitialized) {
                rootLayout.removeView(webView)
            }
            webView.removeAllViews()
            webView.destroy()
        }
        super.onDestroy()
    }
}
