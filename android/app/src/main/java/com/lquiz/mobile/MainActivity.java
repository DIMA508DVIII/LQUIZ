package com.lquiz.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * LQUIZ — мобильный клиент команды.
 *
 * Приложение не содержит игровой логики и ботов: это WebView, который открывает
 * существующий client.html с сервера LQUIZ в локальной сети. Всё, что нужно
 * пользователю, — адрес сервера, комната (gameId) и название команды; они
 * запоминаются в SharedPreferences. Экран во время игры не гаснет, «Назад»
 * возвращает к настройкам.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "lquiz";
    private static final String KEY_SERVER = "server";
    private static final String KEY_ROOM = "room";
    private static final String KEY_TEAM = "team";

    private static final int COLOR_BG = Color.parseColor("#F8FAFC");
    private static final int COLOR_PRIMARY = Color.parseColor("#2563EB");
    private static final int COLOR_TEXT = Color.parseColor("#0F172A");
    private static final int COLOR_MUTED = Color.parseColor("#64748B");

    private SharedPreferences prefs;
    private WebView webView;
    private ScrollView formScroll;
    private EditText serverInput;
    private EditText roomInput;
    private EditText teamInput;
    private boolean showingWeb = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Раунды короткие (10–30 с) — не даём экрану погаснуть во время игры.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        getWindow().setStatusBarColor(COLOR_PRIMARY);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(COLOR_BG);

        // Шапка
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.VERTICAL);
        header.setBackgroundColor(COLOR_PRIMARY);
        header.setPadding(dp(20), dp(18), dp(20), dp(16));

        TextView title = new TextView(this);
        title.setText("LQUIZ");
        title.setTextColor(Color.WHITE);
        title.setTextSize(26);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        header.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Клиент команды · локальная сеть");
        subtitle.setTextColor(Color.parseColor("#DBEAFE"));
        subtitle.setTextSize(14);
        header.addView(subtitle);
        root.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Экран настроек
        formScroll = new ScrollView(this);
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(20), dp(20), dp(20), dp(24));

        form.addView(label("Адрес сервера"));
        serverInput = input(prefs.getString(KEY_SERVER, "http://192.168.1.100:3000"));
        serverInput.setInputType(InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_URI
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(serverInput);

        TextView serverHint = hint("Например, http://192.168.1.50:3000 — схему http:// можно не писать.\n"
                + "Телефон и компьютер должны быть в одной Wi-Fi сети, порт 3000 разрешён в брандмауэре ПК.");
        form.addView(serverHint);

        form.addView(label("Комната (gameId)"));
        roomInput = input(prefs.getString(KEY_ROOM, "GM1"));
        roomInput.setInputType(InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(roomInput);

        form.addView(label("Название команды"));
        teamInput = input(prefs.getString(KEY_TEAM, ""));
        teamInput.setInputType(InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_FLAG_CAP_WORDS
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        teamInput.setHint("Например, «Знатоки»");
        form.addView(teamInput);

        Button connect = new Button(this);
        connect.setText("Подключиться");
        connect.setAllCaps(false);
        connect.setTextSize(17);
        connect.setTextColor(Color.WHITE);
        connect.setTypeface(Typeface.DEFAULT_BOLD);
        connect.setBackgroundColor(COLOR_PRIMARY);
        connect.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(22);
        connect.setOnClickListener(v -> connect());
        form.addView(connect, lp);

        Button browser = new Button(this);
        browser.setText("🌐 Открыть в браузере");
        browser.setAllCaps(false);
        browser.setTextSize(16);
        browser.setTextColor(COLOR_TEXT);
        browser.setTypeface(Typeface.DEFAULT_BOLD);
        browser.setBackgroundColor(Color.parseColor("#E2E8F0"));
        browser.setPadding(dp(16), dp(12), dp(16), dp(12));
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp.topMargin = dp(10);
        browser.setOnClickListener(v -> openInBrowser());
        form.addView(browser, blp);

        Button paste = new Button(this);
        paste.setText("📋 Вставить ссылку из буфера");
        paste.setAllCaps(false);
        paste.setTextSize(16);
        paste.setTextColor(COLOR_TEXT);
        paste.setBackgroundColor(Color.parseColor("#E2E8F0"));
        paste.setPadding(dp(16), dp(12), dp(16), dp(12));
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        plp.topMargin = dp(10);
        paste.setOnClickListener(v -> pasteFromClipboard());
        form.addView(paste, plp);

        TextView footer = hint("Приложение не содержит ботов и игровой логики — только экран клиента LQUIZ.\n"
                + "Игра запускается с сервера (админка / POST /start).\n"
                + "«Открыть в браузере» откроет тот же адрес клиента в системном браузере,\n"
                + "«Вставить ссылку из буфера» заполнит адрес, комнату и команду из скопированной ссылки.");
        LinearLayout.LayoutParams flp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        flp.topMargin = dp(18);
        form.addView(footer, flp);

        formScroll.addView(form);
        root.addView(formScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        // WebView с клиентом LQUIZ
        webView = new WebView(this);
        webView.setVisibility(View.GONE);
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setLoadWithOverviewMode(true);
        ws.setUseWideViewPort(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setUserAgentString(ws.getUserAgentString() + " LQUIZ-Android/1.0");
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    Toast.makeText(MainActivity.this,
                            "Нет связи с сервером: " + error.getDescription(),
                            Toast.LENGTH_LONG).show();
                }
            }
        });
        root.addView(webView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);

        // Если сервер и команда уже вводились — сразу предлагаем подключиться.
        if (prefs.contains(KEY_TEAM) && !prefs.getString(KEY_TEAM, "").trim().isEmpty()) {
            teamInput.setText(prefs.getString(KEY_TEAM, ""));
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private TextView label(String text) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextColor(COLOR_TEXT);
        v.setTextSize(15);
        v.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(14);
        lp.bottomMargin = dp(6);
        v.setLayoutParams(lp);
        return v;
    }

    private TextView hint(String text) {
        TextView v = new TextView(this);
        v.setText(text);
        v.setTextColor(COLOR_MUTED);
        v.setTextSize(13);
        v.setLineSpacing(0, 1.15f);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(6);
        v.setLayoutParams(lp);
        return v;
    }

    private EditText input(String value) {
        EditText e = new EditText(this);
        e.setText(value);
        e.setTextSize(17);
        e.setTextColor(COLOR_TEXT);
        e.setSingleLine(true);
        e.setPadding(dp(12), dp(12), dp(12), dp(12));
        e.setBackgroundColor(Color.WHITE);
        return e;
    }

    static String normalizeServer(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = "http://" + s;
        }
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }

    static String buildClientUrl(String server, String room, String team) {
        String base = normalizeServer(server);
        String r = room == null || room.trim().isEmpty() ? "GM1" : room.trim();
        String t = team == null ? "" : team.trim();
        return base + "/?gameId=" + Uri.encode(r) + "&team=" + Uri.encode(t);
    }

    private void connect() {
        String server = normalizeServer(serverInput.getText().toString());
        String room = roomInput.getText().toString().trim();
        String team = teamInput.getText().toString().trim();

        if (server.isEmpty()) {
            Toast.makeText(this, "Укажите адрес сервера", Toast.LENGTH_SHORT).show();
            serverInput.requestFocus();
            return;
        }
        if (team.isEmpty()) {
            Toast.makeText(this, "Введите название команды", Toast.LENGTH_SHORT).show();
            teamInput.requestFocus();
            return;
        }
        if (room.isEmpty()) {
            room = "GM1";
            roomInput.setText(room);
        }

        prefs.edit()
                .putString(KEY_SERVER, server)
                .putString(KEY_ROOM, room)
                .putString(KEY_TEAM, team)
                .apply();

        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.hideSoftInputFromWindow(teamInput.getWindowToken(), 0);

        showingWeb = true;
        formScroll.setVisibility(View.GONE);
        webView.setVisibility(View.VISIBLE);
        webView.loadUrl(buildClientUrl(server, room, team));
    }

    private void pasteFromClipboard() {
        ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null || !cm.hasPrimaryClip() || cm.getPrimaryClip() == null
                || cm.getPrimaryClip().getItemCount() == 0) {
            Toast.makeText(this, "Буфер обмена пуст", Toast.LENGTH_SHORT).show();
            return;
        }
        ClipData.Item item = cm.getPrimaryClip().getItemAt(0);
        String text = item.coerceToText(this).toString().trim();
        if (text.length() > 2048) text = text.substring(0, 2048);
        if (text.isEmpty()) {
            Toast.makeText(this, "Буфер обмена пуст", Toast.LENGTH_SHORT).show();
            return;
        }

        Uri uri = Uri.parse(text);
        String scheme = uri.getScheme();
        if (scheme == null || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
                || uri.getHost() == null || uri.getHost().isEmpty()) {
            Toast.makeText(this, "В буфере нет ссылки http://…", Toast.LENGTH_SHORT).show();
            return;
        }

        String server = scheme.toLowerCase(java.util.Locale.ROOT) + "://" + uri.getAuthority();
        String room = uri.getQueryParameter("gameId");
        if (room == null || room.trim().isEmpty()) room = uri.getQueryParameter("token");
        String team = uri.getQueryParameter("team");

        serverInput.setText(server);
        if (room != null && !room.trim().isEmpty()) roomInput.setText(room.trim());
        if (team != null && !team.trim().isEmpty()) teamInput.setText(team.trim());

        StringBuilder msg = new StringBuilder("Ссылка вставлена: " + server);
        if (room != null && !room.trim().isEmpty()) msg.append(", комната ").append(room.trim());
        Toast.makeText(this, msg.toString(), Toast.LENGTH_SHORT).show();
    }

    private void openInBrowser() {
        String server = normalizeServer(serverInput.getText().toString());
        String room = roomInput.getText().toString().trim();
        String team = teamInput.getText().toString().trim();

        if (server.isEmpty()) {
            Toast.makeText(this, "Укажите адрес сервера", Toast.LENGTH_SHORT).show();
            serverInput.requestFocus();
            return;
        }
        if (team.isEmpty()) {
            Toast.makeText(this, "Введите название команды", Toast.LENGTH_SHORT).show();
            teamInput.requestFocus();
            return;
        }
        if (room.isEmpty()) {
            room = "GM1";
            roomInput.setText(room);
        }

        prefs.edit()
                .putString(KEY_SERVER, server)
                .putString(KEY_ROOM, room)
                .putString(KEY_TEAM, team)
                .apply();

        InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
        if (imm != null) imm.hideSoftInputFromWindow(teamInput.getWindowToken(), 0);

        Uri uri = Uri.parse(buildClientUrl(server, room, team));
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, uri));
        } catch (Exception e) {
            Toast.makeText(this, "Нет браузера для открытия ссылки", Toast.LENGTH_SHORT).show();
        }
    }

    private void showForm() {
        showingWeb = false;
        webView.loadUrl("about:blank"); // останавливаем длинный опрос при выходе из клиента
        webView.setVisibility(View.GONE);
        formScroll.setVisibility(View.VISIBLE);
    }

    @Override
    public void onBackPressed() {
        if (showingWeb) {
            showForm();
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (webView != null) webView.onPause();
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
