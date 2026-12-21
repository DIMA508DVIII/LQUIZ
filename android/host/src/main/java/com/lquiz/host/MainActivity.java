package com.lquiz.host;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.OpenableColumns;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Random;

/**
 * Экран хоста LQUIZ: запуск/остановка игрового сервера на телефоне.
 *
 * Сервер раздаёт тот же client.html и API (/poll, /ready, /answer, /start,
 * /dashboard), что и настольный LQUIZ. Игроки в той же Wi-Fi сети (или на
 * hotspot этого телефона) подключаются клиентским APK или браузером.
 */
public class MainActivity extends Activity {

    private static final String PREFS = "lquiz_host";
    private static final String KEY_PORT = "port";
    private static final String KEY_ROOM = "room";
    private static final String KEY_TOKEN = "token";
    private static final String KEY_TOTAL = "total";
    private static final String KEY_ROUND = "round_sec";
    private static final String KEY_JSON = "json_package";
    private static final String KEY_BG_PROMPTED = "bg_prompted";
    private static final int REQ_DOCX = 4101;

    private static final int COLOR_BG = Color.parseColor("#F8FAFC");
    private static final int COLOR_PRIMARY = Color.parseColor("#0F766E");
    private static final int COLOR_TEXT = Color.parseColor("#0F172A");
    private static final int COLOR_MUTED = Color.parseColor("#64748B");

    private SharedPreferences prefs;
    private EditText portInput;
    private EditText roomInput;
    private EditText tokenInput;
    private EditText totalInput;
    private EditText roundInput;
    private EditText jsonInput;
    private Button toggleBtn;
    private Button adminBtn;
    private Button docxBtn;
    private TextView docxStatusText;
    private TextView statusText;
    private TextView addressesText;
    private TextView logText;
    private ScrollView logScroll;
    private ImageView qrImage;
    private LinearLayout roomsContainer;
    private Button roomStartBtn;
    private Button batteryBtn;
    private Boolean lastIgnoringBattery = null;
    private String lastQrKey = "";
    private String lastRoomsJson = "";
    private boolean roomsFetching = false;
    private long lastRoomsFetchAt = 0;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            refreshUi();
            handler.postDelayed(this, 500);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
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
        title.setText("LQUIZ Сервер");
        title.setTextColor(Color.WHITE);
        title.setTextSize(26);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        header.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Хост игры на телефоне · Wi-Fi или hotspot");
        subtitle.setTextColor(Color.parseColor("#CCFBF1"));
        subtitle.setTextSize(14);
        header.addView(subtitle);
        root.addView(header, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ScrollView scroll = new ScrollView(this);
        LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(dp(20), dp(16), dp(20), dp(24));

        // Поля настроек
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);

        LinearLayout colPort = new LinearLayout(this);
        colPort.setOrientation(LinearLayout.VERTICAL);
        colPort.addView(label("Порт"));
        portInput = input(prefs.getString(KEY_PORT, "3000"), InputType.TYPE_CLASS_NUMBER);
        colPort.addView(portInput);
        LinearLayout.LayoutParams portLp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        portLp.rightMargin = dp(10);
        row.addView(colPort, portLp);

        LinearLayout colTotal = new LinearLayout(this);
        colTotal.setOrientation(LinearLayout.VERTICAL);
        colTotal.addView(label("Вопросов"));
        totalInput = input(prefs.getString(KEY_TOTAL, "36"), InputType.TYPE_CLASS_NUMBER);
        colTotal.addView(totalInput);
        LinearLayout.LayoutParams totalLp = new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        totalLp.rightMargin = dp(10);
        row.addView(colTotal, totalLp);

        LinearLayout colRound = new LinearLayout(this);
        colRound.setOrientation(LinearLayout.VERTICAL);
        colRound.addView(label("Раунд, с"));
        roundInput = input(prefs.getString(KEY_ROUND, "30"), InputType.TYPE_CLASS_NUMBER);
        colRound.addView(roundInput);
        row.addView(colRound, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        body.addView(row);
        body.addView(hint("За один старт игры задаётся столько вопросов из банка. "
                + "Время раунда — секунды на ответ в одном вопросе."));

        body.addView(label("Комната (gameId)"));
        roomInput = input(prefs.getString(KEY_ROOM, "GM1"),
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        body.addView(roomInput);

        body.addView(label("Токен админки"));
        String savedToken = prefs.getString(KEY_TOKEN, "");
        if (savedToken.isEmpty()) {
            savedToken = String.format(Locale.US, "%06X", new Random().nextInt(0xFFFFFF));
        }
        tokenInput = input(savedToken,
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        body.addView(tokenInput);
        body.addView(hint("Нужен для /dashboard и POST /start. Бот не запускается."));

        body.addView(label("JSON (memojson)"));
        jsonInput = inputMultiline(prefs.getString(KEY_JSON, ""));
        body.addView(jsonInput);
        body.addView(hint("Вставьте JSON вопросов (массив [{text, answer, commentary}] или {\"questions\":[...]}). "
                + "При старте сервера он импортируется в банк как пакет memojson — "
                + "выберите memojson в админке в списке пакетов. Поле можно оставить пустым."));

        // Кнопка Старт/Стоп
        toggleBtn = new Button(this);
        toggleBtn.setAllCaps(false);
        toggleBtn.setTextSize(18);
        toggleBtn.setTextColor(Color.WHITE);
        toggleBtn.setTypeface(Typeface.DEFAULT_BOLD);
        toggleBtn.setPadding(dp(16), dp(14), dp(16), dp(14));
        toggleBtn.setBackground(rounded(COLOR_PRIMARY, 12));
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        tlp.topMargin = dp(20);
        toggleBtn.setOnClickListener(v -> onToggleClicked());
        body.addView(toggleBtn, tlp);

        // Статус и адреса
        statusText = new TextView(this);
        statusText.setTextSize(16);
        statusText.setTypeface(Typeface.DEFAULT_BOLD);
        statusText.setTextColor(COLOR_TEXT);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(16);
        body.addView(statusText, slp);

        addressesText = new TextView(this);
        addressesText.setTextSize(15);
        addressesText.setTextColor(COLOR_TEXT);
        addressesText.setTypeface(Typeface.MONOSPACE);
        addressesText.setLineSpacing(0, 1.2f);
        LinearLayout.LayoutParams alp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        alp.topMargin = dp(8);
        body.addView(addressesText, alp);

        // Разрешение работы в фоне: на OnePlus/OxygenOS система «замораживает»
        // приложения при выключенном экране даже с foreground-сервисом, и сервер
        // перестаёт отвечать, пока не разблокируешь телефон.
        batteryBtn = new Button(this);
        batteryBtn.setAllCaps(false);
        batteryBtn.setTextSize(14);
        batteryBtn.setPadding(dp(16), dp(10), dp(16), dp(10));
        LinearLayout.LayoutParams blp2 = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        blp2.topMargin = dp(12);
        batteryBtn.setOnClickListener(v -> requestBatteryExemption());
        body.addView(batteryBtn, blp2);

        adminBtn = new Button(this);
        adminBtn.setText("Открыть админку (в приложении)");
        adminBtn.setAllCaps(false);
        adminBtn.setTextSize(15);
        adminBtn.setEnabled(false);
        LinearLayout.LayoutParams ablp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ablp.topMargin = dp(12);
        adminBtn.setOnClickListener(v -> openAdmin());
        body.addView(adminBtn, ablp);

        // Импорт DOCX-пакета с телефона: системный выбор файла (SAF, без разрешений
        // на хранилище) → POST /admin/import-docx → пакет в банке и списке админки.
        docxBtn = new Button(this);
        docxBtn.setText("📄 Импорт DOCX-пакета с телефона");
        docxBtn.setAllCaps(false);
        docxBtn.setTextSize(15);
        docxBtn.setEnabled(false);
        LinearLayout.LayoutParams dblp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        dblp.topMargin = dp(12);
        docxBtn.setOnClickListener(v -> pickDocx());
        body.addView(docxBtn, dblp);

        docxStatusText = hint("Выберите .docx-пакет вопросов: сервер разберёт его, сохранит картинки "
                + "и добавит пакет в банк (id — из имени файла, например MyPack.docx → MYPACK).");
        body.addView(docxStatusText);

        // QR-код для подключения игроков (QR для подключения игроков)
        qrImage = new ImageView(this);
        qrImage.setAdjustViewBounds(true);
        qrImage.setScaleType(ImageView.ScaleType.FIT_CENTER);
        qrImage.setVisibility(View.GONE);
        LinearLayout.LayoutParams qlp = new LinearLayout.LayoutParams(dp(210), dp(210));
        qlp.topMargin = dp(10);
        qlp.gravity = Gravity.CENTER_HORIZONTAL;
        body.addView(qrImage, qlp);

        // Активные комнаты: старт/остановка без браузера
        TextView roomsTitle = label("Комнаты (старт и остановка)");
        LinearLayout.LayoutParams rtlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rtlp.topMargin = dp(18);
        body.addView(roomsTitle, rtlp);

        roomStartBtn = new Button(this);
        roomStartBtn.setText("▶ Начать игру в комнате из поля выше");
        roomStartBtn.setAllCaps(false);
        roomStartBtn.setTextSize(14);
        roomStartBtn.setEnabled(false);
        LinearLayout.LayoutParams rslp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rslp.topMargin = dp(6);
        roomStartBtn.setOnClickListener(v -> startGameInRoom());
        body.addView(roomStartBtn, rslp);

        roomsContainer = new LinearLayout(this);
        roomsContainer.setOrientation(LinearLayout.VERTICAL);
        body.addView(roomsContainer, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // Лог сервера
        TextView logTitle = label("Лог сервера");
        LinearLayout.LayoutParams logTlp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        logTlp.topMargin = dp(18);
        body.addView(logTitle, logTlp);

        logScroll = new ScrollView(this);
        logScroll.setBackgroundColor(Color.parseColor("#0F172A"));
        logScroll.setPadding(dp(10), dp(8), dp(10), dp(8));
        logText = new TextView(this);
        logText.setTextColor(Color.parseColor("#E2E8F0"));
        logText.setTextSize(11);
        logText.setTypeface(Typeface.MONOSPACE);
        logText.setText("Лог появится после запуска сервера.");
        logScroll.addView(logText);
        LinearLayout.LayoutParams logLp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(220));
        logLp.topMargin = dp(6);
        body.addView(logScroll, logLp);

        TextView footer = hint("Пока сервер работает, держите это приложение открытым и не блокируйте телефон: "
                + "OnePlus замораживает фоновые приложения и при выключенном экране, и под другим приложением. "
                + "Админка открывается внутри приложения; с ПК её можно открыть по ссылке выше.");
        LinearLayout.LayoutParams flp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        flp.topMargin = dp(14);
        body.addView(footer, flp);

        scroll.addView(body);
        root.addView(scroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        setContentView(root);

        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 7);
            }
        }

        if (!isIgnoringBatteryOptimizations() && !prefs.getBoolean(KEY_BG_PROMPTED, false)) {
            prefs.edit().putBoolean(KEY_BG_PROMPTED, true).apply();
            new AlertDialog.Builder(this)
                    .setTitle("Работа сервера в фоне")
                    .setMessage("Чтобы сервер LQUIZ не засыпал при выключенном экране (на OnePlus/OxygenOS "
                            + "система замораживает приложения), разрешите приложению работу в фоне "
                            + "без оптимизации батареи.")
                    .setPositiveButton("Разрешить", (d, w) -> requestBatteryExemption())
                    .setNegativeButton("Позже", null)
                    .show();
        }
    }

    private boolean isIgnoringBatteryOptimizations() {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
    }

    private void requestBatteryExemption() {
        if (isIgnoringBatteryOptimizations()) {
            Toast.makeText(this, "Работа в фоне уже разрешена", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + getPackageName()));
            startActivity(i);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception e2) {
                Toast.makeText(this, "Откройте Настройки → Батарея → Не оптимизировать",
                        Toast.LENGTH_LONG).show();
            }
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        handler.removeCallbacks(ticker);
        handler.post(ticker);
    }

    @Override
    protected void onPause() {
        super.onPause();
        handler.removeCallbacks(ticker);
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
        lp.topMargin = dp(12);
        lp.bottomMargin = dp(5);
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
        lp.topMargin = dp(5);
        v.setLayoutParams(lp);
        return v;
    }

    private EditText input(String value, int inputType) {
        EditText e = new EditText(this);
        e.setText(value);
        e.setTextSize(17);
        e.setTextColor(COLOR_TEXT);
        e.setInputType(inputType);
        e.setSingleLine(true);
        e.setPadding(dp(12), dp(12), dp(12), dp(12));
        e.setBackground(rounded(Color.WHITE, 8));
        return e;
    }

    private EditText inputMultiline(String value) {
        EditText e = new EditText(this);
        e.setText(value);
        e.setTextSize(14);
        e.setTextColor(COLOR_TEXT);
        e.setInputType(InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        e.setSingleLine(false);
        e.setGravity(Gravity.TOP | Gravity.START);
        e.setMinLines(4);
        e.setMaxLines(10);
        e.setTypeface(Typeface.MONOSPACE);
        e.setPadding(dp(12), dp(12), dp(12), dp(12));
        e.setBackground(rounded(Color.WHITE, 8));
        return e;
    }

    private GradientDrawable rounded(int color, int radiusDp) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(color);
        g.setCornerRadius(dp(radiusDp));
        return g;
    }

    private void onToggleClicked() {
        if (ServerRuntime.isRunning()) {
            Intent stop = new Intent(this, ServerService.class).setAction(ServerService.ACTION_STOP);
            startService(stop);
            Toast.makeText(this, "Останавливаю сервер…", Toast.LENGTH_SHORT).show();
            return;
        }

        int port;
        int total;
        int roundSec;
        try {
            port = Integer.parseInt(portInput.getText().toString().trim());
            total = Integer.parseInt(totalInput.getText().toString().trim());
            roundSec = Integer.parseInt(roundInput.getText().toString().trim());
        } catch (NumberFormatException e) {
            Toast.makeText(this, "Порт, число вопросов и время раунда должны быть числами", Toast.LENGTH_SHORT).show();
            return;
        }
        if (port < 1 || port > 65535) {
            Toast.makeText(this, "Порт должен быть от 1 до 65535", Toast.LENGTH_SHORT).show();
            return;
        }
        if (total < 1 || total > 500) {
            Toast.makeText(this, "Вопросов: от 1 до 500", Toast.LENGTH_SHORT).show();
            return;
        }
        if (roundSec < 5 || roundSec > 600) {
            Toast.makeText(this, "Время раунда: от 5 до 600 секунд", Toast.LENGTH_SHORT).show();
            roundInput.requestFocus();
            return;
        }
        String room = roomInput.getText().toString().trim();
        String token = tokenInput.getText().toString().trim().toUpperCase(Locale.ROOT);
        if (room.isEmpty()) {
            Toast.makeText(this, "Укажите комнату (gameId)", Toast.LENGTH_SHORT).show();
            roomInput.requestFocus();
            return;
        }
        if (token.isEmpty()) {
            Toast.makeText(this, "Укажите токен админки", Toast.LENGTH_SHORT).show();
            tokenInput.requestFocus();
            return;
        }
        roomInput.setText(room);
        tokenInput.setText(token);

        String jsonText = jsonInput.getText().toString().trim();
        if (!jsonText.isEmpty()) {
            try {
                if (jsonText.startsWith("[")) {
                    new JSONArray(jsonText);
                } else {
                    JSONObject obj = new JSONObject(jsonText);
                    if (!obj.has("questions")) {
                        throw new Exception("ожидался массив или объект с полем questions");
                    }
                }
            } catch (Exception e) {
                Toast.makeText(this, "JSON: " + e.getMessage(), Toast.LENGTH_LONG).show();
                jsonInput.requestFocus();
                return;
            }
        }

        prefs.edit()
                .putString(KEY_PORT, String.valueOf(port))
                .putString(KEY_ROOM, room)
                .putString(KEY_TOKEN, token)
                .putString(KEY_TOTAL, String.valueOf(total))
                .putString(KEY_ROUND, String.valueOf(roundSec))
                .putString(KEY_JSON, jsonText)
                .apply();

        Intent start = new Intent(this, ServerService.class)
                .setAction(ServerService.ACTION_START)
                .putExtra(ServerService.EXTRA_PORT, port)
                .putExtra(ServerService.EXTRA_ROOM, room)
                .putExtra(ServerService.EXTRA_TOKEN, token)
                .putExtra(ServerService.EXTRA_TOTAL, total)
                .putExtra(ServerService.EXTRA_ROUND, roundSec)
                .putExtra(ServerService.EXTRA_JSON, jsonText);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(start);
        } else {
            startService(start);
        }
        statusText.setText("Запуск…");
    }

    private void openAdmin() {
        if (!ServerRuntime.isRunning()) return;
        try {
            // Своя Activity с WebView, а не системный браузер: хост остаётся
            // foreground-приложением, и OnePlus не замораживает сервер.
            startActivity(new Intent(this, AdminActivity.class));
        } catch (Exception e) {
            Toast.makeText(this, "Не удалось открыть админку: " + e.getMessage(),
                    Toast.LENGTH_SHORT).show();
        }
    }

    /** Кнопка «Импорт DOCX»: системный выбор файла (SAF), без разрешений на хранилище. */
    private void pickDocx() {
        if (!ServerRuntime.isRunning()) {
            Toast.makeText(this, "Сначала запустите сервер", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            // Тип */* — надёжнее MIME .docx: часть файловых менеджеров отдаёт
            // docx как application/octet-stream. Расширение проверяем сами.
            i.setType("*/*");
            startActivityForResult(i, REQ_DOCX);
        } catch (Exception e) {
            try {
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.setType("*/*");
                startActivityForResult(Intent.createChooser(i, "Выберите .docx"), REQ_DOCX);
            } catch (Exception e2) {
                Toast.makeText(this, "Не удалось открыть выбор файла: " + e2.getMessage(),
                        Toast.LENGTH_LONG).show();
            }
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_DOCX || resultCode != RESULT_OK || data == null || data.getData() == null) {
            return;
        }
        final Uri uri = data.getData();
        String name = displayName(uri);
        if (name == null || name.trim().isEmpty()) name = "package.docx";
        if (!name.toLowerCase(Locale.ROOT).endsWith(".docx")) {
            Toast.makeText(this, "Нужен файл .docx (старый бинарный .doc не поддерживается)",
                    Toast.LENGTH_LONG).show();
            return;
        }
        final String fileName = name;
        final int port = ServerRuntime.getPort();
        final String token = ServerRuntime.getAdminToken();
        if (docxStatusText != null) docxStatusText.setText("Импорт " + fileName + "…");
        Toast.makeText(this, "Импортирую " + fileName + "…", Toast.LENGTH_SHORT).show();

        new Thread(() -> {
            String message;
            boolean success = false;
            try {
                byte[] bytes = readUriBytes(uri, 50 * 1024 * 1024);
                String url = "http://127.0.0.1:" + port + "/admin/import-docx?admin_token="
                        + Uri.encode(token) + "&filename=" + Uri.encode(fileName);
                String resp = httpPostBytes(url, bytes);
                JSONObject obj = new JSONObject(resp);
                success = obj.optBoolean("ok", false);
                if (success) {
                    int questions = obj.optInt("questions", 0);
                    JSONObject stats = obj.optJSONObject("stats");
                    int inserted = stats != null ? stats.optInt("inserted", questions) : questions;
                    int media = obj.optInt("media", 0);
                    String pkg = obj.optString("packageId", "?");
                    message = "Готово: пакет " + pkg + " — " + questions + " вопросов (новых "
                            + inserted + ", картинок " + media + "). Выберите пакет в админке.";
                } else {
                    message = "Ошибка: " + obj.optString("error", "импорт не удался");
                    JSONArray w = obj.optJSONArray("warnings");
                    if (w != null && w.length() > 0) message += "\n" + w.optString(0);
                }
            } catch (Exception e) {
                message = "Ошибка импорта: " + e.getMessage();
            }
            final String result = message;
            final boolean ok = success;
            handler.post(() -> {
                if (docxStatusText != null) docxStatusText.setText(result);
                Toast.makeText(this, result, Toast.LENGTH_LONG).show();
                if (ok) forceRefreshRooms();
            });
        }).start();
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri,
                new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) return c.getString(idx);
            }
        } catch (Exception ignored) {
            // возьмём имя из URI ниже
        }
        String last = uri.getLastPathSegment();
        return last != null ? last : "package.docx";
    }

    private byte[] readUriBytes(Uri uri, int maxBytes) throws Exception {
        try (InputStream in = getContentResolver().openInputStream(uri);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            if (in == null) throw new Exception("не удалось открыть файл");
            byte[] buf = new byte[64 * 1024];
            int n;
            int total = 0;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    throw new Exception("файл больше " + (maxBytes / (1024 * 1024)) + " МБ");
                }
                out.write(buf, 0, n);
            }
            return out.toByteArray();
        }
    }

    private String httpPostBytes(String urlStr, byte[] body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(5000);
        conn.setReadTimeout(120000);
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setFixedLengthStreamingMode(body.length);
        conn.setRequestProperty("Content-Type", "application/octet-stream");
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body);
            }
            int code = conn.getResponseCode();
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (in != null) {
                try (InputStream s = in) {
                    byte[] b = new byte[8192];
                    int n;
                    while ((n = s.read(b)) != -1) buf.write(b, 0, n);
                }
            }
            String text = new String(buf.toByteArray(), StandardCharsets.UTF_8);
            if (code >= 400 && text.trim().isEmpty()) throw new Exception("HTTP " + code);
            return text;
        } finally {
            conn.disconnect();
        }
    }

    private void refreshUi() {
        boolean running = ServerRuntime.isRunning();
        toggleBtn.setText(running ? "⏹ Остановить сервер" : "▶ Запустить сервер");
        toggleBtn.setBackground(rounded(running ? Color.parseColor("#B91C1C") : COLOR_PRIMARY, 12));

        statusText.setText("Статус: " + ServerRuntime.getPhase());
        statusText.setTextColor(running ? Color.parseColor("#047857") : COLOR_TEXT);

        boolean ignoring = isIgnoringBatteryOptimizations();
        if (lastIgnoringBattery == null || lastIgnoringBattery != ignoring) {
            lastIgnoringBattery = ignoring;
            batteryBtn.setText(ignoring
                    ? "🔋 Работа в фоне разрешена ✓"
                    : "🔋 Разрешить работу в фоне (важно для экрана off)");
            batteryBtn.setTextColor(ignoring ? COLOR_TEXT : Color.WHITE);
            batteryBtn.setBackground(rounded(
                    ignoring ? Color.parseColor("#E2E8F0") : Color.parseColor("#D97706"), 10));
        }

        int port = ServerRuntime.getPort();
        if (running) {
            String room = ServerRuntime.getGameId();
            StringBuilder sb = new StringBuilder();
            sb.append("Подключение игроков:\n");
            List<String> ips = localIpv4Addresses();
            String joinHost = "127.0.0.1";
            if (ips.isEmpty()) {
                sb.append("  адрес не найден — включите Wi-Fi или точку доступа\n");
            } else {
                joinHost = ips.get(0);
                for (String ip : ips) {
                    sb.append("  http://").append(ip).append(":").append(port).append("/\n");
                }
            }
            String joinUrl = "http://" + joinHost + ":" + port + "/?gameId="
                    + Uri.encode(room);
            sb.append("  Ссылка: ").append(joinUrl).append("\n");
            sb.append("  http://127.0.0.1:").append(port).append("/ (на этом телефоне)\n");
            sb.append("Комната: ").append(room).append("\n");
            sb.append("Токен: ").append(ServerRuntime.getAdminToken());
            addressesText.setText(sb.toString());
            adminBtn.setEnabled(true);
            roomStartBtn.setEnabled(true);
            if (docxBtn != null) docxBtn.setEnabled(true);

            if (!joinUrl.equals(lastQrKey)) {
                lastQrKey = joinUrl;
                qrImage.setVisibility(View.VISIBLE);
                loadQrCode(joinUrl);
            }
            maybeFetchRooms();
        } else {
            addressesText.setText("");
            adminBtn.setEnabled(false);
            roomStartBtn.setEnabled(false);
            if (docxBtn != null) docxBtn.setEnabled(false);
            qrImage.setVisibility(View.GONE);
            qrImage.setImageBitmap(null);
            lastQrKey = "";
            if (!lastRoomsJson.isEmpty() || roomsContainer.getChildCount() > 0) {
                lastRoomsJson = "";
                roomsContainer.removeAllViews();
            }
        }

        String log = ServerRuntime.logText();
        if (!log.isEmpty() && !log.equals(logText.getText().toString())) {
            logText.setText(log);
            logScroll.post(() -> logScroll.fullScroll(View.FOCUS_DOWN));
        }
    }

    private void loadQrCode(final String joinUrl) {
        final int port = ServerRuntime.getPort();
        new Thread(() -> {
            try {
                String endpoint = "http://127.0.0.1:" + port + "/qr.png?data=" + Uri.encode(joinUrl);
                byte[] png = httpGetBytes(endpoint);
                final Bitmap bmp = BitmapFactory.decodeByteArray(png, 0, png.length);
                if (bmp != null) {
                    handler.post(() -> {
                        if (joinUrl.equals(lastQrKey)) qrImage.setImageBitmap(bmp);
                    });
                } else {
                    retryQrLater(joinUrl);
                }
            } catch (Exception e) {
                retryQrLater(joinUrl);
            }
        }).start();
    }

    private void retryQrLater(final String joinUrl) {
        handler.postDelayed(() -> {
            if (joinUrl.equals(lastQrKey)) lastQrKey = "";
        }, 2000);
    }

    private void maybeFetchRooms() {
        long now = System.currentTimeMillis();
        if (roomsFetching || now - lastRoomsFetchAt < 1500) return;
        roomsFetching = true;
        lastRoomsFetchAt = now;
        final int port = ServerRuntime.getPort();
        final String token = ServerRuntime.getAdminToken();
        new Thread(() -> {
            String json = null;
            try {
                json = httpGetText("http://127.0.0.1:" + port + "/admin/rooms?admin_token="
                        + Uri.encode(token));
            } catch (Exception ignored) {
                // сервер ещё поднимается или уже остановлен — попробуем на следующем тике
            }
            final String result = json;
            handler.post(() -> {
                roomsFetching = false;
                if (result != null && ServerRuntime.isRunning()) renderRooms(result);
            });
        }).start();
    }

    private void renderRooms(String json) {
        if (json.equals(lastRoomsJson)) return;
        try {
            JSONObject root = new JSONObject(json);
            JSONArray arr = root.optJSONArray("rooms");
            lastRoomsJson = json;
            roomsContainer.removeAllViews();
            if (arr == null || arr.length() == 0) {
                roomsContainer.addView(hint("Активных комнат нет. Нажмите «Начать игру…» или запустите из админки."));
                return;
            }
            for (int i = 0; i < arr.length(); i++) {
                JSONObject r = arr.getJSONObject(i);
                final String gameId = r.optString("gameId", "?");
                final String state = r.optString("state", "?");
                int qIndex = r.optInt("questionIndex", 0);
                int total = r.optInt("totalQuestions", 0);
                boolean pollers = r.optBoolean("pollers", false);
                JSONArray readyArr = r.optJSONArray("readyTeams");
                StringBuilder ready = new StringBuilder();
                if (readyArr != null) {
                    for (int j = 0; j < readyArr.length(); j++) {
                        if (ready.length() > 0) ready.append(", ");
                        ready.append(readyArr.optString(j));
                    }
                }
                String progress = qIndex > 0 ? (qIndex + "/" + total) : (total > 0 ? "—/" + total : "—");
                String text = gameId + " · " + state + " · " + progress + " · "
                        + (pollers ? "игроки 🟢" : "нет игроков");
                if (ready.length() > 0) text += "\nготовы: " + ready;

                LinearLayout row = new LinearLayout(this);
                row.setOrientation(LinearLayout.HORIZONTAL);
                row.setGravity(Gravity.CENTER_VERTICAL);
                row.setPadding(0, dp(6), 0, dp(6));

                TextView tv = new TextView(this);
                tv.setText(text);
                tv.setTextSize(13);
                tv.setTextColor(COLOR_TEXT);
                tv.setTypeface(Typeface.MONOSPACE);
                row.addView(tv, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

                boolean active = state.equals("QUESTION") || state.equals("ENDING") || state.equals("PAUSED");
                if (!active) {
                    Button start = new Button(this);
                    start.setText("Старт");
                    start.setAllCaps(false);
                    start.setTextSize(12);
                    start.setPadding(dp(8), dp(2), dp(8), dp(2));
                    start.setOnClickListener(v -> startGameInRoom(gameId));
                    row.addView(start);
                }
                Button stop = new Button(this);
                stop.setText("Стоп");
                stop.setAllCaps(false);
                stop.setTextSize(12);
                stop.setTextColor(Color.WHITE);
                stop.setBackground(rounded(Color.parseColor("#B91C1C"), 6));
                stop.setPadding(dp(8), dp(2), dp(8), dp(2));
                stop.setOnClickListener(v -> stopRoom(gameId));
                row.addView(stop);

                roomsContainer.addView(row);
            }
        } catch (Exception ignored) {
            // некорректный ответ — оставляем прошлый список
        }
    }

    private void startGameInRoom() {
        String room = roomInput.getText().toString().trim();
        if (room.isEmpty()) {
            Toast.makeText(this, "Укажите комнату (gameId)", Toast.LENGTH_SHORT).show();
            roomInput.requestFocus();
            return;
        }
        roomInput.setText(room);
        prefs.edit().putString(KEY_ROOM, room).apply();
        startGameInRoom(room);
    }

    private void startGameInRoom(final String room) {
        if (!ServerRuntime.isRunning()) return;
        final int port = ServerRuntime.getPort();
        final String token = ServerRuntime.getAdminToken();
        Toast.makeText(this, "Запускаю комнату " + room + "…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            String err = null;
            try {
                httpPost("http://127.0.0.1:" + port + "/admin/start-game?admin_token="
                        + Uri.encode(token) + "&gameId=" + Uri.encode(room));
            } catch (Exception e) {
                err = e.getMessage();
            }
            final String error = err;
            handler.post(() -> {
                if (error != null) {
                    Toast.makeText(this, "Не удалось стартовать: " + error, Toast.LENGTH_SHORT).show();
                }
                forceRefreshRooms();
            });
        }).start();
    }

    private void stopRoom(final String room) {
        if (!ServerRuntime.isRunning()) return;
        final int port = ServerRuntime.getPort();
        final String token = ServerRuntime.getAdminToken();
        Toast.makeText(this, "Останавливаю комнату " + room + "…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            String err = null;
            try {
                httpPostJson("http://127.0.0.1:" + port + "/admin/stop-room?admin_token="
                        + Uri.encode(token), "{\"gameId\":" + JSONObject.quote(room) + "}");
            } catch (Exception e) {
                err = e.getMessage();
            }
            final String error = err;
            handler.post(() -> {
                if (error != null) {
                    Toast.makeText(this, "Не удалось остановить: " + error, Toast.LENGTH_SHORT).show();
                }
                forceRefreshRooms();
            });
        }).start();
    }

    private void forceRefreshRooms() {
        lastRoomsJson = "";
        lastRoomsFetchAt = 0;
        maybeFetchRooms();
    }

    private byte[] httpGetBytes(String urlStr) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(3000);
        conn.setReadTimeout(4000);
        conn.setRequestMethod("GET");
        try {
            int code = conn.getResponseCode();
            if (code >= 400) throw new Exception("HTTP " + code);
            try (InputStream in = conn.getInputStream();
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                return out.toByteArray();
            }
        } finally {
            conn.disconnect();
        }
    }

    private String httpGetText(String urlStr) throws Exception {
        return new String(httpGetBytes(urlStr), StandardCharsets.UTF_8);
    }

    private void httpPost(String urlStr) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(3000);
        conn.setReadTimeout(4000);
        conn.setRequestMethod("POST");
        try {
            int code = conn.getResponseCode();
            if (code >= 400) throw new Exception("HTTP " + code);
        } finally {
            conn.disconnect();
        }
    }

    private void httpPostJson(String urlStr, String json) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setConnectTimeout(3000);
        conn.setReadTimeout(4000);
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        byte[] body = json.getBytes(StandardCharsets.UTF_8);
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body);
            }
            int code = conn.getResponseCode();
            if (code >= 400) throw new Exception("HTTP " + code);
        } finally {
            conn.disconnect();
        }
    }

    /**
     * IPv4-адреса, по которым игроки могут достучаться до сервера.
     * Сотовые интерфейсы (rmnet/ccmni) и tun/p2p не показываем: снаружи они
     * недоступны. Точка доступа/тетеринг идут первыми — в режиме раздачи Wi-Fi
     * или мобильного интернета именно этот адрес нужен для ссылки и QR.
     */
    private List<String> localIpv4Addresses() {
        List<String[]> entries = new ArrayList<>();
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (nif.isLoopback() || !nif.isUp()) continue;
                String name = nif.getName() == null ? "" : nif.getName().toLowerCase();
                if (name.matches("^(rmnet|ccmni|dummy|tun|p2p|v4-).*")) continue;
                for (InetAddress addr : Collections.list(nif.getInetAddresses())) {
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) {
                        String ip = addr.getHostAddress();
                        if (ip != null) entries.add(new String[]{name, ip});
                    }
                }
            }
        } catch (Exception ignored) {
            // список останется пустым
        }
        Collections.sort(entries, (a, b) -> {
            int pa = ifacePriority(a[0], a[1]);
            int pb = ifacePriority(b[0], b[1]);
            if (pa != pb) return pa - pb;
            return a[1].compareTo(b[1]);
        });
        List<String> result = new ArrayList<>();
        for (String[] e : entries) {
            if (!result.contains(e[1])) result.add(e[1]);
        }
        return result;
    }

    private int ifacePriority(String name, String ip) {
        if (name.matches("^(swlan|softap|ap|wlan1|rndis|usb|eth).*")
                || ip.startsWith("192.168.43.")
                || ip.startsWith("192.168.42.")
                || ip.startsWith("192.168.137.")
                || ip.startsWith("172.20.10.")) return 0;
        if (name.startsWith("wlan")) return 1;
        return 2;
    }
}
