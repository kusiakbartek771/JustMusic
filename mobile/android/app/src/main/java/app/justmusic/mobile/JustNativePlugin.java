package app.justmusic.mobile;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;

import androidx.activity.result.ActivityResult;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "JustNative", permissions = {
        @Permission(alias = "audio", strings = {Manifest.permission.READ_MEDIA_AUDIO}),
        @Permission(alias = "storage", strings = {Manifest.permission.READ_EXTERNAL_STORAGE}),
        @Permission(alias = "notifications", strings = {Manifest.permission.POST_NOTIFICATIONS}),
})
public class JustNativePlugin extends Plugin {
    private static JustNativePlugin self;
    private final ExecutorService io = Executors.newFixedThreadPool(4);
    private final ExecutorService downloads = Executors.newFixedThreadPool(2);
    private final Map<String, LocalServer.DownloadJob> jobs = new ConcurrentHashMap<>();

    @Override public void load() { self = this; }

    /** Polecenie z powiadomienia / słuchawek → JS. */
    static void command(String cmd, Object arg) {
        JustNativePlugin p = self;
        if (p == null) return;
        JSObject o = new JSObject();
        o.put("cmd", cmd);
        if (arg != null) o.put("arg", arg);
        p.notifyListeners("command", o);
    }

    private interface Job { Object run() throws Exception; }

    private void async(PluginCall call, Job job) {
        io.execute(() -> {
            try {
                Object r = job.run();
                JSObject o = new JSObject();
                o.put("v", r == null ? JSObject.NULL : r);
                call.resolve(o);
            } catch (Throwable e) {
                call.reject(e.getMessage() == null ? e.toString() : e.getMessage());
            }
        });
    }

    // ---------- start, dane ----------
    @PluginMethod
    public void info(PluginCall call) {
        async(call, () -> {
            JSObject o = new JSObject();
            o.put("base", LocalServer.get().base());
            o.put("sdk", Build.VERSION.SDK_INT);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("release", Build.VERSION.RELEASE);
            o.put("musicDir", musicDir().getAbsolutePath());
            o.put("version", getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0).versionName);
            return o;
        });
    }

    private File dataFile(String name) { return new File(getContext().getFilesDir(), name + ".json"); }

    @PluginMethod
    public void load(PluginCall call) {
        async(call, () -> {
            JSObject o = new JSObject();
            for (String n : new String[]{"settings", "data"}) {
                File f = dataFile(n);
                if (!f.isFile()) f = new File(f.getPath() + ".bak");
                o.put(n, f.isFile() ? new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8) : JSObject.NULL);
            }
            return o;
        });
    }

    private final Object saveLock = new Object();

    @PluginMethod
    public void save(PluginCall call) {
        String name = call.getString("name", "");
        String json = call.getString("json", "");
        if (!name.equals("settings") && !name.equals("data")) { call.reject("bad store"); return; }
        async(call, () -> {
            synchronized (saveLock) {
                File f = dataFile(name);
                File tmp = new File(f.getPath() + ".tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(json.getBytes(StandardCharsets.UTF_8));
                    out.getFD().sync();
                }
                if (f.isFile()) f.renameTo(new File(f.getPath() + ".bak"));
                if (!tmp.renameTo(f)) throw new Exception("Nie udało się zapisać " + name);
            }
            return true;
        });
    }

    // ---------- YouTube ----------
    @PluginMethod
    public void ytSearch(PluginCall call) {
        String q = call.getString("q", "");
        int n = call.getInt("n", 25);
        async(call, () -> YouTube.search(q, n));
    }

    @PluginMethod
    public void ytUrl(PluginCall call) {
        String url = call.getString("url", "");
        async(call, () -> YouTube.fromUrl(url));
    }

    @PluginMethod
    public void ytWarm(PluginCall call) {
        JSArray ids = call.getArray("ids", new JSArray());
        call.resolve();
        for (int i = 0; i < Math.min(2, ids.length()); i++) {
            String id = ids.optString(i);
            io.execute(() -> { try { YouTube.audio(id, false, false); } catch (Exception ignored) {} });
        }
    }

    @PluginMethod
    public void ytAudio(PluginCall call) {
        String id = call.getString("id", "");
        boolean fresh = Boolean.TRUE.equals(call.getBoolean("fresh", false));
        async(call, () -> { YouTube.audio(id, fresh, false); return LocalServer.get().base() + "/yt?id=" + id + (fresh ? "&r=" + System.currentTimeMillis() : ""); });
    }

    // ---------- pobieranie ----------
    private File musicDir() {
        if (Build.VERSION.SDK_INT >= 29) return new File(Environment.getExternalStorageDirectory(), Environment.DIRECTORY_MUSIC + "/JustMusic");
        return new File(getContext().getExternalFilesDir(Environment.DIRECTORY_MUSIC), "JustMusic");
    }

    private static String sanitize(String s) {
        return s.replaceAll("[<>:\"/\\\\|?*\\x00-\\x1F]", "").replaceAll("\\s+", " ").replaceAll("[. ]+$", "").trim();
    }

    private void emitDl(String id, String status, double percent, String file, String error) {
        JSObject o = new JSObject();
        o.put("id", id);
        o.put("status", status);
        o.put("percent", percent);
        if (file != null) o.put("file", file);
        if (error != null) o.put("error", error);
        notifyListeners("dl", o);
    }

    @PluginMethod
    public void download(PluginCall call) {
        String id = call.getString("id");
        String ytId = call.getString("ytId");
        String title = call.getString("title", "");
        String artist = call.getString("artist", "");
        String album = call.getString("album", "");
        if (id == null || ytId == null) { call.reject("brak id"); return; }
        call.resolve();
        final long[] total = {1};
        final long[] last = {0};
        LocalServer.DownloadJob job = new LocalServer.DownloadJob() {
            @Override public void progress(long bytes) {
                long now = System.currentTimeMillis();
                if (now - last[0] < 400) return;
                last[0] = now;
                emitDl(id, "downloading", Math.min(99.9, bytes * 100.0 / total[0]), null, null);
            }
        };
        jobs.put(id, job);
        downloads.execute(() -> {
            Uri pendingUri = null;
            File tmpFile = null;
            try {
                emitDl(id, "downloading", 0, null, null);
                YouTube.Audio a = YouTube.audio(ytId, false, true);
                LocalServer srv = LocalServer.get();
                long len = a.length > 0 ? a.length : srv.probeLength(a.url);
                if (len <= 0) throw new Exception("Nieznany rozmiar pliku");
                total[0] = len;
                String base = sanitize((artist.isEmpty() ? "" : artist + " - ") + title);
                if (base.isEmpty()) base = ytId;
                String name = base + "." + a.ext;
                String mime = "m4a".equals(a.ext) ? "audio/mp4" : a.mime;
                String path;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues v = new ContentValues();
                    v.put(MediaStore.Audio.Media.DISPLAY_NAME, name);
                    v.put(MediaStore.Audio.Media.MIME_TYPE, mime);
                    v.put(MediaStore.Audio.Media.RELATIVE_PATH, Environment.DIRECTORY_MUSIC + "/JustMusic");
                    v.put(MediaStore.Audio.Media.TITLE, title);
                    v.put(MediaStore.Audio.Media.ARTIST, artist);
                    if (!album.isEmpty()) v.put(MediaStore.Audio.Media.ALBUM, album);
                    v.put(MediaStore.Audio.Media.IS_PENDING, 1);
                    ContentResolver cr = getContext().getContentResolver();
                    pendingUri = cr.insert(MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), v);
                    if (pendingUri == null) throw new Exception("Nie można utworzyć pliku w Muzyka/JustMusic");
                    try (OutputStream out = cr.openOutputStream(pendingUri)) {
                        srv.copyYt(ytId, a, true, 0, len - 1, out, job);
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Audio.Media.IS_PENDING, 0);
                    cr.update(pendingUri, done, null, null);
                    path = pathOf(pendingUri);
                    if (path == null) path = new File(musicDir(), name).getAbsolutePath();
                    pendingUri = null;
                } else {
                    File dir = musicDir();
                    dir.mkdirs();
                    File f = new File(dir, name);
                    for (int i = 1; f.exists(); i++) f = new File(dir, base + " (" + i + ")." + a.ext);
                    tmpFile = f;
                    try (OutputStream out = new FileOutputStream(f)) {
                        srv.copyYt(ytId, a, true, 0, len - 1, out, job);
                    }
                    tmpFile = null;
                    path = f.getAbsolutePath();
                }
                emitDl(id, "done", 100, path, null);
            } catch (InterruptedException e) {
                emitDl(id, "canceled", 0, null, null);
            } catch (Throwable e) {
                emitDl(id, job.canceled ? "canceled" : "error", 0, null, e.getMessage() == null ? e.toString() : e.getMessage());
            } finally {
                jobs.remove(id);
                if (pendingUri != null) try { getContext().getContentResolver().delete(pendingUri, null, null); } catch (Exception ignored) {}
                if (tmpFile != null) tmpFile.delete();
            }
        });
    }

    private String pathOf(Uri uri) {
        try (Cursor c = getContext().getContentResolver().query(uri, new String[]{MediaStore.MediaColumns.DATA}, null, null, null)) {
            if (c != null && c.moveToFirst()) return c.getString(0);
        } catch (Exception ignored) {}
        return null;
    }

    @PluginMethod
    public void dlCancel(PluginCall call) {
        LocalServer.DownloadJob j = jobs.get(call.getString("id", ""));
        if (j != null) j.canceled = true;
        call.resolve();
    }

    @PluginMethod
    public void exists(PluginCall call) {
        JSArray paths = call.getArray("paths", new JSArray());
        JSONArray out = new JSONArray();
        for (int i = 0; i < paths.length(); i++) out.put(new File(paths.optString(i)).isFile());
        JSObject o = new JSObject();
        o.put("v", out);
        call.resolve(o);
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String p = call.getString("path", "");
        async(call, () -> {
            int n = 0;
            try {
                n = getContext().getContentResolver().delete(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                        MediaStore.MediaColumns.DATA + "=?", new String[]{p});
            } catch (Exception ignored) {}
            File f = new File(p);
            if (f.exists() && !f.delete() && n == 0) throw new Exception("Nie można usunąć pliku");
            return true;
        });
    }

    // ---------- muzyka z telefonu ----------
    private String audioAlias() { return Build.VERSION.SDK_INT >= 33 ? "audio" : "storage"; }

    @PluginMethod
    public void libScan(PluginCall call) {
        if (getPermissionState(audioAlias()) != PermissionState.GRANTED) {
            requestPermissionForAlias(audioAlias(), call, "scanPerm");
            return;
        }
        doScan(call);
    }

    @PermissionCallback
    private void scanPerm(PluginCall call) {
        if (getPermissionState(audioAlias()) != PermissionState.GRANTED) { call.reject("Brak zgody na dostęp do muzyki w telefonie"); return; }
        doScan(call);
    }

    private void doScan(PluginCall call) {
        async(call, () -> {
            JSONArray out = new JSONArray();
            String[] cols = {MediaStore.Audio.Media._ID, MediaStore.MediaColumns.DATA, MediaStore.Audio.Media.TITLE, MediaStore.Audio.Media.ARTIST,
                    MediaStore.Audio.Media.ALBUM, MediaStore.Audio.Media.DURATION, MediaStore.Audio.Media.YEAR, MediaStore.Audio.Media.TRACK,
                    MediaStore.Audio.Media.DATE_ADDED};
            try (Cursor c = getContext().getContentResolver().query(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, cols,
                    MediaStore.Audio.Media.IS_MUSIC + "!=0", null, MediaStore.Audio.Media.DATE_ADDED + " DESC")) {
                while (c != null && c.moveToNext()) {
                    String path = c.getString(1);
                    if (path == null) continue;
                    JSObject o = new JSObject();
                    o.put("path", path);
                    o.put("title", c.getString(2));
                    String artist = c.getString(3);
                    o.put("artist", artist == null || artist.equals("<unknown>") ? "" : artist);
                    o.put("album", c.getString(4) == null ? "" : c.getString(4));
                    o.put("duration", Math.round(c.getLong(5) / 1000.0));
                    o.put("year", c.isNull(6) ? JSObject.NULL : c.getInt(6));
                    o.put("trackNo", c.isNull(7) ? JSObject.NULL : c.getInt(7) % 1000);
                    o.put("added", c.getLong(8) * 1000L);
                    out.put(o);
                }
            }
            return out;
        });
    }

    // ---------- pliki (import / eksport) ----------
    @PluginMethod
    public void pickFiles(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType("*/*");
        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, Boolean.TRUE.equals(call.getBoolean("multiple", false)));
        startActivityForResult(call, i, "picked");
    }

    @ActivityCallback
    private void picked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (data == null) { JSObject o = new JSObject(); o.put("v", new JSONArray()); call.resolve(o); return; }
        async(call, () -> {
            JSONArray out = new JSONArray();
            if (data.getClipData() != null) {
                for (int k = 0; k < data.getClipData().getItemCount(); k++) out.put(readDoc(data.getClipData().getItemAt(k).getUri()));
            } else if (data.getData() != null) out.put(readDoc(data.getData()));
            return out;
        });
    }

    private JSObject readDoc(Uri uri) throws Exception {
        ContentResolver cr = getContext().getContentResolver();
        String name = "plik";
        long size = -1;
        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (c != null && c.moveToFirst()) { name = c.getString(0); size = c.getLong(1); }
        }
        JSObject o = new JSObject();
        o.put("name", name);
        if (size > 20L * 1024 * 1024) { o.put("error", name + ": plik jest za duży (ponad 20 MB)"); return o; }
        StringBuilder sb = new StringBuilder();
        try (InputStream in = cr.openInputStream(uri); BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[8192];
            int n;
            while ((n = r.read(buf)) > 0) sb.append(buf, 0, n);
        }
        o.put("text", sb.toString());
        return o;
    }

    private String pendingText;

    @PluginMethod
    public void saveFile(PluginCall call) {
        pendingText = call.getString("text", "");
        Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        i.addCategory(Intent.CATEGORY_OPENABLE);
        i.setType(call.getString("mime", "application/octet-stream"));
        i.putExtra(Intent.EXTRA_TITLE, call.getString("name", "plik"));
        startActivityForResult(call, i, "saved");
    }

    @ActivityCallback
    private void saved(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = result.getData() == null ? null : result.getData().getData();
        String text = pendingText;
        pendingText = null;
        if (uri == null) { JSObject o = new JSObject(); o.put("v", false); call.resolve(o); return; }
        async(call, () -> {
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            return uri.getLastPathSegment();
        });
    }

    @PluginMethod
    public void share(PluginCall call) {
        Intent i = new Intent(Intent.ACTION_SEND);
        i.setType("text/plain");
        i.putExtra(Intent.EXTRA_TEXT, call.getString("text", ""));
        getActivity().startActivity(Intent.createChooser(i, null));
        call.resolve();
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(call.getString("url", "")));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) { call.reject(e.getMessage()); }
    }

    // ---------- kolor pasków systemowych (za motywem aplikacji) ----------
    @PluginMethod
    public void setBars(PluginCall call) {
        int color = (int) (long) call.getLong("color", 0xFF0D0E12L);
        boolean light = Boolean.TRUE.equals(call.getBoolean("light", false));
        getActivity().runOnUiThread(() -> {
            android.view.Window w = getActivity().getWindow();
            w.getDecorView().setBackgroundColor(color);
            androidx.core.view.WindowInsetsControllerCompat c = androidx.core.view.WindowCompat.getInsetsController(w, w.getDecorView());
            c.setAppearanceLightStatusBars(light);
            c.setAppearanceLightNavigationBars(light);
            call.resolve();
        });
    }

    // ---------- odtwarzanie w tle ----------
    @PluginMethod
    public void nowPlaying(PluginCall call) {
        MediaService.NowPlaying np = new MediaService.NowPlaying();
        np.hasTrack = Boolean.TRUE.equals(call.getBoolean("hasTrack", false));
        np.playing = Boolean.TRUE.equals(call.getBoolean("playing", false));
        np.title = call.getString("title", "");
        np.artist = call.getString("artist", "");
        np.thumb = call.getString("thumb");
        if (np.thumb != null && !np.thumb.startsWith("http")) np.thumb = null;
        np.durationMs = (long) (call.getDouble("duration", 0.0) * 1000);
        np.positionMs = (long) (call.getDouble("position", 0.0) * 1000);
        getActivity().runOnUiThread(() -> {
            if (np.playing && Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") == PermissionState.PROMPT) {
                requestPermissionForAlias("notifications", call, "notifPerm");
            } else call.resolve();
            MediaService.update(getContext(), np);
        });
    }

    @PermissionCallback
    private void notifPerm(PluginCall call) { call.resolve(); }
}
