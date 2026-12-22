package app.justmusic.mobile;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.schabi.newpipe.extractor.Image;
import org.schabi.newpipe.extractor.InfoItem;
import org.schabi.newpipe.extractor.ListExtractor;
import org.schabi.newpipe.extractor.NewPipe;
import org.schabi.newpipe.extractor.Page;
import org.schabi.newpipe.extractor.ServiceList;
import org.schabi.newpipe.extractor.StreamingService;
import org.schabi.newpipe.extractor.channel.ChannelInfo;
import org.schabi.newpipe.extractor.channel.tabs.ChannelTabInfo;
import org.schabi.newpipe.extractor.channel.tabs.ChannelTabs;
import org.schabi.newpipe.extractor.linkhandler.ListLinkHandler;
import org.schabi.newpipe.extractor.localization.ContentCountry;
import org.schabi.newpipe.extractor.localization.Localization;
import org.schabi.newpipe.extractor.playlist.PlaylistInfo;
import org.schabi.newpipe.extractor.search.SearchInfo;
import org.schabi.newpipe.extractor.services.youtube.linkHandler.YoutubeSearchQueryHandlerFactory;
import org.schabi.newpipe.extractor.stream.AudioStream;
import org.schabi.newpipe.extractor.stream.DeliveryMethod;
import org.schabi.newpipe.extractor.stream.StreamInfo;
import org.schabi.newpipe.extractor.stream.StreamInfoItem;

import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;

/** YouTube przez NewPipe Extractor: wyszukiwanie, playlisty/kanały i adresy dźwięku. */
public final class YouTube {
    private static boolean ready;
    private static final int MAX_ITEMS = 5000;

    static synchronized StreamingService yt() {
        if (!ready) {
            String lang = Locale.getDefault().getLanguage();
            String country = Locale.getDefault().getCountry();
            NewPipe.init(NetDownloader.get(), new Localization(lang.isEmpty() ? "en" : lang, country.isEmpty() ? null : country),
                    new ContentCountry(country.isEmpty() ? "US" : country));
            ready = true;
        }
        return ServiceList.YouTube;
    }

    static String idOf(String url) {
        try { return yt().getStreamLHFactory().getId(url); } catch (Exception e) { return null; }
    }

    static String thumb(List<Image> images) {
        if (images == null || images.isEmpty()) return null;
        Image best = images.get(0);
        for (Image i : images) if (i.getHeight() > best.getHeight()) best = i;
        return best.getUrl();
    }

    static void addItems(JSONArray out, List<? extends InfoItem> items) throws JSONException {
        for (InfoItem it : items) {
            if (!(it instanceof StreamInfoItem)) continue;
            StreamInfoItem s = (StreamInfoItem) it;
            String id = idOf(s.getUrl());
            if (id == null) continue;
            JSONObject o = new JSONObject();
            o.put("id", id);
            o.put("title", s.getName());
            o.put("channel", s.getUploaderName() == null ? "" : s.getUploaderName());
            o.put("duration", Math.max(0, s.getDuration()));
            out.put(o);
        }
    }

    public static JSONArray search(String q, int n) throws Exception {
        StreamingService s = yt();
        org.schabi.newpipe.extractor.linkhandler.SearchQueryHandler h = s.getSearchQHFactory().fromQuery(q,
                Collections.singletonList(YoutubeSearchQueryHandlerFactory.VIDEOS), "");
        SearchInfo info = SearchInfo.getInfo(s, h);
        JSONArray out = new JSONArray();
        addItems(out, info.getRelatedItems());
        Page next = info.getNextPage();
        while (out.length() < n && Page.isValid(next)) {
            ListExtractor.InfoItemsPage<InfoItem> p = SearchInfo.getMoreItems(s, h, next);
            addItems(out, p.getItems());
            next = p.getNextPage();
        }
        JSONArray cut = new JSONArray();
        for (int i = 0; i < Math.min(n, out.length()); i++) cut.put(out.get(i));
        return cut;
    }

    /** Link do filmu, playlisty albo kanału. */
    public static JSONObject fromUrl(String url) throws Exception {
        StreamingService s = yt();
        JSONObject r = new JSONObject();
        JSONArray entries = new JSONArray();
        StreamingService.LinkType type = s.getLinkTypeByUrl(url);
        if (type == StreamingService.LinkType.PLAYLIST) {
            PlaylistInfo info = PlaylistInfo.getInfo(s, url);
            r.put("kind", "playlist");
            r.put("name", info.getName());
            r.put("author", info.getUploaderName() == null ? "" : info.getUploaderName());
            r.put("cover", thumb(info.getThumbnails()));
            addItems(entries, info.getRelatedItems());
            Page next = info.getNextPage();
            while (Page.isValid(next) && entries.length() < MAX_ITEMS) {
                ListExtractor.InfoItemsPage<StreamInfoItem> p = PlaylistInfo.getMoreItems(s, url, next);
                addItems(entries, p.getItems());
                next = p.getNextPage();
            }
        } else if (type == StreamingService.LinkType.CHANNEL) {
            ChannelInfo info = ChannelInfo.getInfo(s, url);
            r.put("kind", "playlist");
            r.put("name", info.getName());
            r.put("author", info.getName());
            r.put("cover", thumb(info.getAvatars()));
            for (ListLinkHandler tab : info.getTabs()) {
                if (!tab.getContentFilters().contains(ChannelTabs.VIDEOS)) continue;
                ChannelTabInfo t = ChannelTabInfo.getInfo(s, tab);
                addItems(entries, t.getRelatedItems());
                Page next = t.getNextPage();
                while (Page.isValid(next) && entries.length() < MAX_ITEMS) {
                    ListExtractor.InfoItemsPage<InfoItem> p = ChannelTabInfo.getMoreItems(s, tab, next);
                    addItems(entries, p.getItems());
                    next = p.getNextPage();
                }
                break;
            }
        } else {
            StreamInfo info = StreamInfo.getInfo(s, url);
            r.put("kind", "track");
            r.put("name", info.getName());
            r.put("author", info.getUploaderName());
            r.put("cover", thumb(info.getThumbnails()));
            JSONObject o = new JSONObject();
            o.put("id", info.getId());
            o.put("title", info.getName());
            o.put("channel", info.getUploaderName() == null ? "" : info.getUploaderName());
            o.put("duration", Math.max(0, info.getDuration()));
            entries.put(o);
        }
        r.put("entries", entries);
        return r;
    }

    // ---------- adresy dźwięku ----------
    public static final class Audio {
        public final String url, mime, ext;
        public final long length, expires;
        public final int bitrate;
        Audio(String url, String mime, String ext, long length, int bitrate, long expires) {
            this.url = url; this.mime = mime; this.ext = ext; this.length = length; this.bitrate = bitrate; this.expires = expires;
        }
    }

    private static final ConcurrentHashMap<String, Audio> cache = new ConcurrentHashMap<>();

    /** Najlepszy strumień dźwięku; preferM4a – do pobierania (lepsza zgodność z innymi odtwarzaczami). */
    public static Audio audio(String id, boolean fresh, boolean preferM4a) throws Exception {
        String key = id + (preferM4a ? ":m4a" : "");
        Audio a = cache.get(key);
        if (!fresh && a != null && a.expires > System.currentTimeMillis() + 60_000) return a;
        StreamInfo info = StreamInfo.getInfo(yt(), "https://www.youtube.com/watch?v=" + id);
        AudioStream best = null;
        int bestScore = Integer.MIN_VALUE;
        for (AudioStream s : info.getAudioStreams()) {
            if (s.getDeliveryMethod() != DeliveryMethod.PROGRESSIVE_HTTP || s.getFormat() == null) continue;
            String track = s.getAudioTrackType() == null ? "" : s.getAudioTrackType().name();
            if (track.equals("DUBBED") || track.equals("DESCRIPTIVE")) continue;
            boolean m4a = "m4a".equals(s.getFormat().getSuffix());
            int score = s.getAverageBitrate() + (preferM4a && m4a ? 1000 : 0);
            if (score > bestScore) { bestScore = score; best = s; }
        }
        if (best == null) throw new Exception("Brak dźwięku dla tego filmu");
        long len = best.getItagItem() != null ? best.getItagItem().getContentLength() : -1;
        long expires = System.currentTimeMillis() + 5 * 3600_000L;
        try {
            String e = android.net.Uri.parse(best.getContent()).getQueryParameter("expire");
            if (e != null) expires = Long.parseLong(e) * 1000L;
        } catch (Exception ignored) {}
        a = new Audio(best.getContent(), best.getFormat().getMimeType(), best.getFormat().getSuffix(), len, best.getAverageBitrate(), expires);
        cache.put(key, a);
        return a;
    }

    public static void forget(String id) { cache.remove(id); cache.remove(id + ":m4a"); }
}
