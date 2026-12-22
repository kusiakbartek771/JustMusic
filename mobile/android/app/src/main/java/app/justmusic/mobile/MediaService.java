package app.justmusic.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.support.v4.media.MediaMetadataCompat;
import android.support.v4.media.session.MediaSessionCompat;
import android.support.v4.media.session.PlaybackStateCompat;

import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.media.session.MediaButtonReceiver;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Odtwarzanie w tle: powiadomienie z przyciskami, przyciski słuchawek, ekran blokady, fokus dźwięku. */
public class MediaService extends Service {
    private static final String CHANNEL = "playback";
    private static final int NOTIF_ID = 1;
    static MediaService instance;
    static NowPlaying pending;

    public static final class NowPlaying {
        boolean hasTrack, playing;
        String title = "", artist = "", thumb;
        long durationMs, positionMs;
    }

    private MediaSessionCompat session;
    private NowPlaying now = new NowPlaying();
    private Bitmap art;
    private String artUrl;
    private boolean foreground;
    private final Handler main = new Handler(Looper.getMainLooper());

    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { if (now.playing) JustNativePlugin.command("pause", null); }
    };

    /** Wywoływane z JS przy każdej zmianie utworu albo stanu. */
    public static void update(Context ctx, NowPlaying np) {
        if (instance != null) { instance.apply(np); return; }
        if (!np.hasTrack || !np.playing) return;
        pending = np;
        Intent i = new Intent(ctx, MediaService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i); else ctx.startService(i);
    }

    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Odtwarzanie", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        session = new MediaSessionCompat(this, "JustMusic");
        session.setCallback(new MediaSessionCompat.Callback() {
            @Override public void onPlay() { JustNativePlugin.command("play", null); }
            @Override public void onPause() { JustNativePlugin.command("pause", null); }
            @Override public void onSkipToNext() { JustNativePlugin.command("next", null); }
            @Override public void onSkipToPrevious() { JustNativePlugin.command("prev", null); }
            @Override public void onStop() { JustNativePlugin.command("pause", null); }
            @Override public void onSeekTo(long pos) { JustNativePlugin.command("seekTo", pos / 1000.0); }
        });
        session.setActive(true);
        registerReceiver(noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        MediaButtonReceiver.handleIntent(session, intent);
        NowPlaying np = pending != null ? pending : now;
        pending = null;
        apply(np);
        if (!foreground) goForeground(); // startForegroundService wymaga startForeground
        return START_NOT_STICKY;
    }

    private void goForeground() {
        Notification n = build();
        if (Build.VERSION.SDK_INT >= 29) ServiceCompat.startForeground(this, NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTIF_ID, n);
        foreground = true;
    }

    void apply(NowPlaying np) {
        now = np;
        if (!np.hasTrack) { stopSelf(); return; }
        MediaMetadataCompat.Builder mb = new MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, np.title)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, np.artist)
                .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, np.durationMs > 0 ? np.durationMs : -1);
        if (art != null && np.thumb != null && np.thumb.equals(artUrl)) mb.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art);
        session.setMetadata(mb.build());
        session.setPlaybackState(new PlaybackStateCompat.Builder()
                .setActions(PlaybackStateCompat.ACTION_PLAY | PlaybackStateCompat.ACTION_PAUSE | PlaybackStateCompat.ACTION_PLAY_PAUSE
                        | PlaybackStateCompat.ACTION_SKIP_TO_NEXT | PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS | PlaybackStateCompat.ACTION_SEEK_TO
                        | PlaybackStateCompat.ACTION_STOP)
                .setState(np.playing ? PlaybackStateCompat.STATE_PLAYING : PlaybackStateCompat.STATE_PAUSED, np.positionMs, np.playing ? 1f : 0f)
                .build());
        if (np.playing) {
            goForeground();
        } else if (foreground) {
            // pauza: powiadomienie zostaje, ale można je odsunąć, a system może zamknąć usługę
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH);
            foreground = false;
            getSystemService(NotificationManager.class).notify(NOTIF_ID, build());
        } else {
            getSystemService(NotificationManager.class).notify(NOTIF_ID, build());
        }
        if (np.thumb != null && !np.thumb.equals(artUrl)) loadArt(np.thumb);
    }

    private void loadArt(String url) {
        artUrl = url;
        art = null;
        new Thread(() -> {
            Bitmap b = null;
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(8000);
                c.setReadTimeout(8000);
                try (InputStream in = c.getInputStream()) { b = BitmapFactory.decodeStream(in); }
            } catch (Exception ignored) {}
            Bitmap fb = b;
            main.post(() -> {
                if (!url.equals(artUrl) || fb == null) return;
                art = fb;
                apply(now);
            });
        }).start();
    }

    private NotificationCompat.Action action(int icon, String title, long act) {
        return new NotificationCompat.Action(icon, title, MediaButtonReceiver.buildMediaButtonPendingIntent(this, act));
    }

    private Notification build() {
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent content = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentTitle(now.title)
                .setContentText(now.artist)
                .setLargeIcon(art)
                .setContentIntent(content)
                .setDeleteIntent(MediaButtonReceiver.buildMediaButtonPendingIntent(this, PlaybackStateCompat.ACTION_STOP))
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setOngoing(now.playing)
                .addAction(action(android.R.drawable.ic_media_previous, "Poprzedni", PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS))
                .addAction(now.playing
                        ? action(android.R.drawable.ic_media_pause, "Pauza", PlaybackStateCompat.ACTION_PAUSE)
                        : action(android.R.drawable.ic_media_play, "Odtwórz", PlaybackStateCompat.ACTION_PLAY))
                .addAction(action(android.R.drawable.ic_media_next, "Następny", PlaybackStateCompat.ACTION_SKIP_TO_NEXT))
                .setStyle(new androidx.media.app.NotificationCompat.MediaStyle()
                        .setMediaSession(session.getSessionToken())
                        .setShowActionsInCompactView(0, 1, 2));
        return b.build();
    }

    // Fokus dźwięku (połączenia, inne aplikacje) obsługuje sam WebView, który odtwarza dźwięk –
    // osobna prośba o fokus z tej usługi zatrzymywałaby odtwarzanie w WebView.

    @Override public void onTaskRemoved(Intent rootIntent) {
        if (!now.playing) stopSelf();
    }

    @Override public void onDestroy() {
        instance = null;
        try { unregisterReceiver(noisy); } catch (Exception ignored) {}
        session.setActive(false);
        session.release();
        getSystemService(NotificationManager.class).cancel(NOTIF_ID);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
