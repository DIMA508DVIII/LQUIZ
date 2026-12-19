package com.lquiz.host;

import android.app.Activity;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Админка внутри приложения-хоста.
 *
 * Открывать dashboard в системном браузере на телефоне-хосте опасно: Chrome
 * становится foreground-приложением, а хост уходит в фон, и OnePlus/OxygenOS
 * (OplusHansManager) замораживает его вместе с сервером. Внутренняя Activity
 * держит всё приложение в foreground, поэтому сервер продолжает отвечать.
 */
public class AdminActivity extends Activity {

    private WebView webView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        webView = new WebView(this);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        // JS alert/confirm в дашборде (startGame/stopRoom) без WebChromeClient не показываются.
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient());

        setContentView(webView);

        int port = ServerRuntime.getPort();
        String token = ServerRuntime.getAdminToken();
        webView.loadUrl("http://127.0.0.1:" + port + "/dashboard?admin_token=" + Uri.encode(token));
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (webView != null) {
            webView.loadUrl("about:blank");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
