package com.lquiz.host;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Foreground-сервис хоста: держит процесс игрового сервера живым, пока экран
 * выключен или открыто другое приложение. Уведомление с постоянным статусом.
 */
public class ServerService extends Service {

    static final String ACTION_START = "com.lquiz.host.START";
    static final String ACTION_STOP = "com.lquiz.host.STOP";
    static final String EXTRA_PORT = "port";
    static final String EXTRA_ROOM = "room";
    static final String EXTRA_TOKEN = "token";
    static final String EXTRA_TOTAL = "total";
    static final String EXTRA_ROUND = "round_sec";
    static final String EXTRA_JSON = "json_package";

    private static final String CHANNEL_ID = "lquiz_server";
    private static final int NOTIFICATION_ID = 1;

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;

    @Override
    public void onCreate() {
        super.onCreate();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "Сервер LQUIZ", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Уведомление о работающем игровом сервере");
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(channel);
        }
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lquiz:server");
            wakeLock.setReferenceCounted(false);
        }
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        if (wm != null) {
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "lquiz:wifi");
            wifiLock.setReferenceCounted(false);
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);

        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(this, CHANNEL_ID);
        } else {
            builder = new Notification.Builder(this);
        }
        return builder
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("LQUIZ Сервер")
                .setContentText(text)
                .setContentIntent(pi)
                .setOngoing(true)
                .build();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            ServerRuntime.stop();
            releaseLocks();
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }

        startForeground(NOTIFICATION_ID, buildNotification("Сервер работает · порт " + ServerRuntime.getPort()));
        if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
        if (wifiLock != null && !wifiLock.isHeld()) wifiLock.acquire();

        if (intent != null) {
            int port = intent.getIntExtra(EXTRA_PORT, 3000);
            String room = intent.getStringExtra(EXTRA_ROOM);
            String token = intent.getStringExtra(EXTRA_TOKEN);
            int total = intent.getIntExtra(EXTRA_TOTAL, 36);
            int roundSec = intent.getIntExtra(EXTRA_ROUND, 30);
            String jsonText = intent.getStringExtra(EXTRA_JSON);
            if (room == null || room.isEmpty()) room = "GM1";
            if (token == null) token = "LQUIZ";
            ServerRuntime.start(this, port, room, token, total, roundSec, jsonText);
        }
        return START_NOT_STICKY;
    }

    private void releaseLocks() {
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
    }

    @Override
    public void onDestroy() {
        ServerRuntime.stop();
        releaseLocks();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
