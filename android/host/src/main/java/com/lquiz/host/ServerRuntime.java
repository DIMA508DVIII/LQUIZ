package com.lquiz.host;

import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.res.AssetManager;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedList;
import java.util.Map;
import java.util.concurrent.TimeUnit;

/**
 * Управление процессом игрового сервера LQUIZ внутри приложения-хоста.
 *
 * Сервер — это бандл improved/ (Node.js, Fastify) в одном ESM-файле server.mjs.
 * Запускается встроенным Node.js (Termux-сборка под arm64), лежащим в
 * nativeLibraryDir как liblquiznode.so; SQLite — встроенный node:sqlite через
 * шим вместо better-sqlite3. Приложение только запускает процесс и показывает
 * его лог; игровая логика и API — те же, что у настольного сервера.
 */
final class ServerRuntime {

    interface Listener {
        void onUpdate();
    }

    private static final Object LOCK = new Object();
    private static final LinkedList<String> LOG = new LinkedList<>();
    private static final int MAX_LOG = 500;

    private static Process process;
    private static Thread readerThread;
    private static Thread exitThread;

    private static volatile boolean running = false;
    private static volatile int exitCode = 0;
    private static volatile String phase = "Остановлен";
    private static volatile int port = 3000;
    private static volatile String gameId = "GM1";
    private static volatile String adminToken = "";
    private static volatile Listener listener;

    private ServerRuntime() {}

    static void setListener(Listener l) {
        listener = l;
    }

    private static void notifyUi() {
        Listener l = listener;
        if (l != null) l.onUpdate();
    }

    static void log(String line) {
        synchronized (LOG) {
            LOG.addLast(line);
            while (LOG.size() > MAX_LOG) LOG.removeFirst();
        }
        notifyUi();
    }

    static String logText() {
        synchronized (LOG) {
            StringBuilder sb = new StringBuilder();
            for (String s : LOG) sb.append(s).append('\n');
            return sb.toString();
        }
    }

    static boolean isRunning() {
        return running;
    }

    static String getPhase() {
        return phase;
    }

    static int getPort() {
        return port;
    }

    static String getGameId() {
        return gameId;
    }

    static String getAdminToken() {
        return adminToken;
    }

    static int getExitCode() {
        return exitCode;
    }

    /** Копирует серверный бандл, медиа и (один раз) БД из assets в filesDir. */
    static void ensureAssets(Context ctx) throws IOException {
        File filesDir = ctx.getFilesDir();
        File runtimeDir = new File(filesDir, "host/server");
        if (!runtimeDir.exists() && !runtimeDir.mkdirs()) {
            throw new IOException("Не удалось создать " + runtimeDir);
        }
        AssetManager am = ctx.getAssets();

        // Бандл сервера и клиент всегда обновляем (маленькие файлы).
        copyAsset(am, "server/server.mjs", new File(runtimeDir, "server.mjs"));
        copyAsset(am, "server/client.html", new File(runtimeDir, "client.html"));

        // Медиа вопросов (только используемые в играбельном банке).
        File qstns = new File(filesDir, "qstns");
        copyAssetDir(am, "qstns/images", new File(qstns, "images"));
        copyAssetDir(am, "qstns/qsns_pics", new File(qstns, "qsns_pics"));

        // БД — только при первом запуске: результаты игр не затираем.
        File db = new File(filesDir, "hermes_chgk.db");
        if (!db.exists()) {
            copyAsset(am, "hermes_chgk.db", db);
        }
    }

    private static void copyAsset(AssetManager am, String assetPath, File target) throws IOException {
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Не удалось создать " + parent);
        }
        try (InputStream in = am.open(assetPath);
             OutputStream out = new FileOutputStream(target)) {
            copyStream(in, out);
        }
    }

    private static void copyAssetDir(AssetManager am, String assetDir, File targetDir) throws IOException {
        String[] files;
        try {
            files = am.list(assetDir);
        } catch (IOException e) {
            return;
        }
        if (files == null || files.length == 0) return;
        if (!targetDir.exists() && !targetDir.mkdirs()) {
            throw new IOException("Не удалось создать " + targetDir);
        }
        for (String name : files) {
            File target = new File(targetDir, name);
            if (target.exists()) continue;
            copyAsset(am, assetDir + "/" + name, target);
        }
    }

    private static void copyStream(InputStream in, OutputStream out) throws IOException {
        byte[] buf = new byte[64 * 1024];
        int n;
        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
    }

    static void start(Context ctx, int p, String room, String token, int totalQuestions,
                      int roundSeconds, String memoJson) {
        synchronized (LOCK) {
            if (running || (process != null && process.isAlive())) return;
            port = p;
            gameId = room;
            adminToken = token;
            exitCode = 0;
            synchronized (LOG) {
                LOG.clear();
            }
            phase = "Подготовка файлов…";
            notifyUi();
        }

        final Context appCtx = ctx.getApplicationContext();
        Thread starter = new Thread(() -> {
            try {
                ensureAssets(appCtx);

                phase = "Запуск Node.js…";
                notifyUi();

                ApplicationInfo ai = appCtx.getApplicationInfo();
                File nodeBin = new File(ai.nativeLibraryDir, "liblquiznode.so");
                File runtimeDir = new File(appCtx.getFilesDir(), "host/server");
                File serverJs = new File(runtimeDir, "server.mjs");
                if (!nodeBin.exists()) {
                    throw new IOException("Не найден бинарник Node.js: " + nodeBin);
                }
                if (!serverJs.exists()) {
                    throw new IOException("Не найден бандл сервера: " + serverJs);
                }

                // JSON-пакет (поле "JSON (memojson)"): пишем файл в filesDir и
                // передаём серверу MEMOJSON_FILE — он импортирует его в банк как
                // пакет memojson до сборки колоды.
                File memoFile = new File(runtimeDir, "questions_memojson.json");
                if (memoJson != null && !memoJson.trim().isEmpty()) {
                    byte[] bytes = memoJson.trim().getBytes(StandardCharsets.UTF_8);
                    try (OutputStream out = new FileOutputStream(memoFile)) {
                        out.write(bytes);
                    }
                    log("JSON (memojson): " + bytes.length + " байт → " + memoFile.getName());
                }

                ProcessBuilder pb = new ProcessBuilder(
                        nodeBin.getAbsolutePath(),
                        serverJs.getAbsolutePath());
                pb.redirectErrorStream(true);
                pb.directory(runtimeDir);

                Map<String, String> env = pb.environment();
                env.put("LD_LIBRARY_PATH", ai.nativeLibraryDir);
                env.put("HOME", appCtx.getFilesDir().getAbsolutePath());
                env.put("TMPDIR", appCtx.getCacheDir().getAbsolutePath());
                env.put("NODE_ENV", "production");
                env.put("NODE_OPTIONS", "--no-warnings");
                env.put("PORT", String.valueOf(p));
                env.put("HOST", "0.0.0.0");
                env.put("GAME_ID", room);
                env.put("ADMIN_TOKEN", token);
                env.put("TOTAL_QUESTIONS", String.valueOf(totalQuestions));
                env.put("ROUND_TIME_MS", String.valueOf(Math.max(1, roundSeconds) * 1000L));
                if (memoJson != null && !memoJson.trim().isEmpty()) {
                    env.put("MEMOJSON_FILE", memoFile.getAbsolutePath());
                } else {
                    env.remove("MEMOJSON_FILE");
                }
                env.put("DB_FILE", new File(appCtx.getFilesDir(), "hermes_chgk.db").getAbsolutePath());
                env.put("DB_COPY_DIR", "off");
                env.put("DB_SYNC_BACK", "0");
                env.put("BOT", "0");

                final Process proc = pb.start();
                synchronized (LOCK) {
                    process = proc;
                    running = true;
                }
                phase = "Сервер запускается…";
                notifyUi();

                readerThread = new Thread(() -> {
                    try (BufferedReader br = new BufferedReader(
                            new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            log(line);
                            if (line.contains("Server listening")) {
                                phase = "Сервер работает";
                                notifyUi();
                            }
                        }
                    } catch (IOException ignored) {
                        // поток закрылся при остановке процесса
                    }
                }, "lquiz-server-reader");
                readerThread.start();

                exitThread = new Thread(() -> {
                    int code;
                    try {
                        code = proc.waitFor();
                    } catch (InterruptedException e) {
                        code = -1;
                    }
                    synchronized (LOCK) {
                        if (process == proc) {
                            process = null;
                            running = false;
                            exitCode = code;
                        }
                    }
                    phase = "Остановлен (код " + code + ")";
                    notifyUi();
                }, "lquiz-server-waiter");
                exitThread.start();

            } catch (Throwable t) {
                log("❌ " + t);
                synchronized (LOCK) {
                    running = false;
                    process = null;
                }
                phase = "Ошибка запуска: " + t.getMessage();
                notifyUi();
            }
        }, "lquiz-starter");
        starter.start();
    }

    static void stop() {
        Process proc;
        synchronized (LOCK) {
            proc = process;
        }
        if (proc != null) {
            proc.destroy();
            try {
                if (!proc.waitFor(3, TimeUnit.SECONDS)) {
                    proc.destroyForcibly();
                }
            } catch (InterruptedException ignored) {
                proc.destroyForcibly();
            }
        }
    }
}
