package app.justmusic.mobile;

import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.util.Log;

import org.schabi.newpipe.extractor.services.youtube.YoutubeParsingHelper;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Lokalny serwer HTTP (tylko 127.0.0.1) – odpowiednik protokołu jm:// z wersji na komputer:
 *  /yt?id=…     dźwięk z YouTube (pobierany kawałkami, jak w NewPipe)
 *  /media?p=…   plik z telefonu (z obsługą Range)
 *  /cover?p=…   okładka zapisana w pliku
 */
public final class LocalServer {
    private static final String TAG = "JustMusic";
    private static final long CHUNK = 1 << 20; // 1 MB na zapytanie do YouTube
    private static final byte[] POST_BODY = new byte[]{0x78, 0};
    private static LocalServer instance;
    private final ServerSocket socket;
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private final AtomicInteger rn = new AtomicInteger(1);

    public static synchronized LocalServer get() throws IOException {
        if (instance == null) instance = new LocalServer();
        return instance;
    }

    private LocalServer() throws IOException {
        socket = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        Thread t = new Thread(() -> {
            while (!socket.isClosed()) {
                try {
                    Socket c = socket.accept();
                    pool.execute(() -> serve(c));
                } catch (IOException ignored) {}
            }
        }, "jm-server");
        t.setDaemon(true);
        t.start();
    }

    public int port() { return socket.getLocalPort(); }
    public String base() { return "http://127.0.0.1:" + port(); }

    // ---------- HTTP ----------
    private static final class Req {
        String method, path;
        Map<String, String> query = new HashMap<>();
        Map<String, String> headers = new HashMap<>();
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') sb.append((char) c);
            if (sb.length() > 8192) throw new IOException("line too long");
        }
        if (c == -1 && sb.length() == 0) return null;
        return sb.toString();
    }

    private void serve(Socket c) {
        try (Socket s = c) {
            s.setSoTimeout(30_000);
            InputStream in = new BufferedInputStream(s.getInputStream());
            OutputStream out = s.getOutputStream();
            String line = readLine(in);
            if (line == null) return;
            String[] parts = line.split(" ");
            if (parts.length < 2) return;
            Req r = new Req();
            r.method = parts[0];
            Uri u = Uri.parse("http://x" + parts[1]);
            r.path = u.getPath();
            for (String k : u.getQueryParameterNames()) r.query.put(k, u.getQueryParameter(k));
            String h;
            while ((h = readLine(in)) != null && !h.isEmpty()) {
                int i = h.indexOf(':');
                if (i > 0) r.headers.put(h.substring(0, i).trim().toLowerCase(Locale.ROOT), h.substring(i + 1).trim());
            }
            if (r.method.equals("OPTIONS")) { head(out, 204, "No Content", null, -1, null); return; }
            switch (r.path == null ? "" : r.path) {
                case "/yt": youtube(r, out); break;
                case "/media": file(r, out); break;
                case "/cover": cover(r, out); break;
                default: head(out, 404, "Not Found", "text/plain", 0, null);
            }
        } catch (Exception e) {
            if (!(e instanceof java.net.SocketException)) Log.w(TAG, "server: " + e);
        }
    }

    private static void head(OutputStream out, int code, String msg, String type, long length, Map<String, String> extra) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(msg).append("\r\n");
        sb.append("Access-Control-Allow-Origin: *\r\n");
        sb.append("Access-Control-Allow-Headers: *\r\n");
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n");
        sb.append("Connection: close\r\n");
        if (type != null) sb.append("Content-Type: ").append(type).append("\r\n");
        if (length >= 0) sb.append("Content-Length: ").append(length).append("\r\n");
        if (extra != null) for (Map.Entry<String, String> e : extra.entrySet()) sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
        sb.append("\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
    }

    /** bytes=a-b → {a, b} (b = -1, gdy otwarty) albo null */
    private static long[] range(Req r) {
        String v = r.headers.get("range");
        if (v == null || !v.startsWith("bytes=")) return null;
        String[] ab = v.substring(6).split(",")[0].split("-", 2);
        try {
            long a = ab[0].isEmpty() ? -1 : Long.parseLong(ab[0].trim());
            long b = ab.length > 1 && !ab[1].trim().isEmpty() ? Long.parseLong(ab[1].trim()) : -1;
            return new long[]{a, b};
        } catch (NumberFormatException e) { return null; }
    }

    /** Odpowiedź z zakresem; zwraca {start, end} (włącznie) albo null, gdy zakres jest zły (wysłano 416). */
    private static long[] startRanged(Req r, OutputStream out, long total, String type) throws IOException {
        long[] rg = range(r);
        Map<String, String> extra = new HashMap<>();
        extra.put("Accept-Ranges", "bytes");
        if (rg == null) {
            head(out, 200, "OK", type, total, extra);
            return new long[]{0, total - 1};
        }
        long a = rg[0], b = rg[1];
        if (a < 0) { a = Math.max(0, total - b); b = total - 1; }
        if (b < 0 || b >= total) b = total - 1;
        if (a >= total || a > b) {
            extra.put("Content-Range", "bytes */" + total);
            head(out, 416, "Range Not Satisfiable", type, 0, extra);
            return null;
        }
        extra.put("Content-Range", "bytes " + a + "-" + b + "/" + total);
        head(out, 206, "Partial Content", type, b - a + 1, extra);
        return new long[]{a, b};
    }

    // ---------- pliki z telefonu ----------
    private static String mimeOf(String p) {
        String e = p.substring(p.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        switch (e) {
            case "mp3": return "audio/mpeg";
            case "m4a": case "aac": case "mp4": return "audio/mp4";
            case "ogg": case "oga": return "audio/ogg";
            case "opus": return "audio/ogg";
            case "webm": return "audio/webm";
            case "flac": return "audio/flac";
            case "wav": return "audio/wav";
            default: return "application/octet-stream";
        }
    }

    private void file(Req r, OutputStream out) throws IOException {
        String p = r.query.get("p");
        File f = p == null ? null : new File(p);
        if (f == null || !f.isFile()) { head(out, 404, "Not Found", "text/plain", 0, null); return; }
        long total = f.length();
        long[] ab = startRanged(r, out, total, mimeOf(p));
        if (ab == null || r.method.equals("HEAD")) return;
        try (RandomAccessFile raf = new RandomAccessFile(f, "r")) {
            raf.seek(ab[0]);
            long left = ab[1] - ab[0] + 1;
            byte[] buf = new byte[64 * 1024];
            while (left > 0) {
                int n = raf.read(buf, 0, (int) Math.min(buf.length, left));
                if (n < 0) break;
                out.write(buf, 0, n);
                left -= n;
            }
        }
    }

    private void cover(Req r, OutputStream out) throws IOException {
        String p = r.query.get("p");
        byte[] pic = null;
        if (p != null) {
            MediaMetadataRetriever mmr = new MediaMetadataRetriever();
            try { mmr.setDataSource(p); pic = mmr.getEmbeddedPicture(); } catch (Exception ignored) {
            } finally { try { mmr.release(); } catch (Exception ignored) {} }
        }
        if (pic == null) { head(out, 404, "Not Found", "text/plain", 0, null); return; }
        Map<String, String> extra = new HashMap<>();
        extra.put("Cache-Control", "max-age=86400");
        head(out, 200, "OK", (pic.length > 3 && pic[0] == (byte) 0x89) ? "image/png" : "image/jpeg", pic.length, extra);
        out.write(pic);
    }

    // ---------- YouTube ----------
    /** Połączenie z serwerem dźwięku YouTube (POST + &range=, jak w NewPipe). */
    HttpURLConnection openYt(String url, long a, long b) throws IOException {
        String full = url + "&range=" + a + "-" + b + "&rn=" + rn.getAndIncrement();
        HttpURLConnection c = (HttpURLConnection) new URL(full).openConnection();
        c.setConnectTimeout(15_000);
        c.setReadTimeout(30_000);
        if (YoutubeParsingHelper.isWebStreamingUrl(url)) {
            c.setRequestProperty("Origin", "https://www.youtube.com");
            c.setRequestProperty("Referer", "https://www.youtube.com");
            c.setRequestProperty("Sec-Fetch-Dest", "empty");
            c.setRequestProperty("Sec-Fetch-Mode", "cors");
            c.setRequestProperty("Sec-Fetch-Site", "cross-site");
        }
        c.setRequestProperty("User-Agent", YoutubeParsingHelper.isVisionOsStreamingUrl(url)
                ? YoutubeParsingHelper.getVisionOsUserAgent(null) : NetDownloader.UA);
        c.setRequestProperty("Accept-Encoding", "identity");
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setFixedLengthStreamingMode(POST_BODY.length);
        c.connect();
        try (OutputStream os = c.getOutputStream()) { os.write(POST_BODY); }
        return c;
    }

    /** Długość strumienia, gdy YouTube jej nie podał. */
    long probeLength(String url) throws IOException {
        HttpURLConnection c = openYt(url, 0, 0);
        try {
            String cr = c.getHeaderField("Content-Range");
            if (cr != null && cr.contains("/")) return Long.parseLong(cr.substring(cr.indexOf('/') + 1).trim());
            String cl = c.getHeaderField("Content-Length");
            return cl == null ? -1 : Long.parseLong(cl);
        } finally { c.disconnect(); }
    }

    /** Kopiuje bajty a..b (włącznie) strumienia do out; przy 403 raz odświeża adres. */
    void copyYt(String id, YouTube.Audio audio, boolean m4a, long a, long b, OutputStream out, DownloadJob job) throws Exception {
        long pos = a;
        boolean refreshed = false;
        byte[] buf = new byte[64 * 1024];
        while (pos <= b) {
            if (job != null && job.canceled) throw new InterruptedException("canceled");
            long end = Math.min(b, pos + CHUNK - 1);
            HttpURLConnection c = openYt(audio.url, pos, end);
            int code = c.getResponseCode();
            if (code == 403 || code == 410) {
                c.disconnect();
                if (refreshed) throw new IOException("YouTube HTTP " + code);
                refreshed = true;
                audio = YouTube.audio(id, true, m4a);
                continue;
            }
            if (code >= 400) { c.disconnect(); throw new IOException("YouTube HTTP " + code); }
            try (InputStream in = c.getInputStream()) {
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    pos += n;
                    if (job != null) job.progress(pos);
                }
            } finally { c.disconnect(); }
            if (pos <= end) throw new IOException("YouTube: przerwany strumień");
        }
    }

    private void youtube(Req r, OutputStream out) throws Exception {
        String id = r.query.get("id");
        if (id == null || !id.matches("[\\w-]{11}")) { head(out, 400, "Bad Request", "text/plain", 0, null); return; }
        YouTube.Audio a;
        try {
            a = YouTube.audio(id, false, false);
        } catch (Exception e) {
            byte[] msg = String.valueOf(e.getMessage()).getBytes(StandardCharsets.UTF_8);
            head(out, 502, "Bad Gateway", "text/plain; charset=utf-8", msg.length, null);
            out.write(msg);
            return;
        }
        long total = a.length > 0 ? a.length : probeLength(a.url);
        if (total <= 0) { head(out, 502, "Bad Gateway", "text/plain", 0, null); return; }
        long[] ab = startRanged(r, out, total, a.mime);
        if (ab == null || r.method.equals("HEAD")) return;
        copyYt(id, a, false, ab[0], ab[1], out, null);
    }

    /** Stan jednego pobierania (do przerwania i postępu). */
    public static class DownloadJob {
        public volatile boolean canceled;
        public void progress(long bytes) {}
    }
}
