-- Profile JustMusic. Hasło nigdy nie trafia na serwer wprost: aplikacja wysyła PBKDF2(hasło),
-- a serwer zapisuje SHA-256(sól + to). Token sesji też tylko jako skrót.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,          -- nazwa małymi literami
  name TEXT NOT NULL,           -- nazwa do wyświetlania
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  user TEXT NOT NULL,
  device TEXT,
  created INTEGER NOT NULL,
  seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user);
CREATE TABLE IF NOT EXISTS data (
  user TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  at INTEGER NOT NULL,
  device TEXT,
  body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  key TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  until INTEGER NOT NULL
);

-- ---------- JustTalk: znajomi, wiadomości prywatne, statusy ----------
CREATE TABLE IF NOT EXISTS friends (
  a TEXT NOT NULL,              -- para zawsze w kolejności a < b
  b TEXT NOT NULL,
  status TEXT NOT NULL,         -- pending | accepted
  requester TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (a, b)
);
CREATE INDEX IF NOT EXISTS friends_b ON friends(b);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conv TEXT NOT NULL,           -- „a|b”
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS messages_conv ON messages(conv, id);
CREATE TABLE IF NOT EXISTS reads (
  user TEXT NOT NULL,
  peer TEXT NOT NULL,
  last INTEGER NOT NULL,
  PRIMARY KEY (user, peer)
);
CREATE TABLE IF NOT EXISTS presence (
  user TEXT PRIMARY KEY,
  status TEXT NOT NULL,         -- online | idle | dnd | invisible
  activity TEXT,                -- JSON: { app, type, title, artist, game, version, at }
  seen INTEGER NOT NULL
);

-- ---------- JustTalk: grupy ----------
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  owner TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  gid TEXT NOT NULL,
  user TEXT NOT NULL,
  joined INTEGER NOT NULL,
  PRIMARY KEY (gid, user)
);
CREATE INDEX IF NOT EXISTS group_members_user ON group_members(user);

-- ---------- JustTalk: serwery, kanały, rozmowy głosowe w grupach i kanałach, profile ----------
CREATE TABLE IF NOT EXISTS servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT,                    -- emoji (albo puste = inicjały)
  color TEXT,                   -- kolor ikony
  owner TEXT NOT NULL,
  invite TEXT NOT NULL,         -- kod zaproszenia
  created INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS servers_invite ON servers(invite);
CREATE TABLE IF NOT EXISTS server_members (
  sid TEXT NOT NULL,
  user TEXT NOT NULL,
  role TEXT NOT NULL,           -- owner | admin | member
  joined INTEGER NOT NULL,
  PRIMARY KEY (sid, user)
);
CREATE INDEX IF NOT EXISTS server_members_user ON server_members(user);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,           -- text | voice
  topic TEXT,
  pos INTEGER NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS channels_sid ON channels(sid, pos);
CREATE TABLE IF NOT EXISTS voice (
  room TEXT NOT NULL,           -- g:<grupa> | v:<kanał głosowy>
  user TEXT NOT NULL,
  joined INTEGER NOT NULL,
  seen INTEGER NOT NULL,
  muted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (room, user)
);
CREATE INDEX IF NOT EXISTS voice_user ON voice(user);
CREATE TABLE IF NOT EXISTS profiles (
  user TEXT PRIMARY KEY,
  color TEXT,                   -- kolor awatara
  emoji TEXT,                   -- emoji zamiast inicjałów
  bio TEXT                      -- opis / własny status
);

-- JustTalk 1.3: własne role, uprawnienia i personalizacja serwerów
CREATE TABLE IF NOT EXISTS server_meta (
  sid TEXT PRIMARY KEY,
  description TEXT,
  banner TEXT,                         -- klucz gradientu albo kolor #rrggbb
  everyone INTEGER                     -- uprawnienia roli @wszyscy (NULL = domyślne)
);
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT,
  perms INTEGER NOT NULL DEFAULT 0,
  pos INTEGER NOT NULL DEFAULT 1,      -- wyżej = ważniejsza
  hoist INTEGER NOT NULL DEFAULT 0,    -- osobna grupa na liście członków
  mention INTEGER NOT NULL DEFAULT 0,  -- każdy może wspomnieć @rola
  icon TEXT,
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS roles_sid ON roles (sid);
CREATE TABLE IF NOT EXISTS member_roles (
  sid TEXT NOT NULL,
  user TEXT NOT NULL,
  rid TEXT NOT NULL,
  PRIMARY KEY (sid, user, rid)
);
CREATE TABLE IF NOT EXISTS member_meta (
  sid TEXT NOT NULL,
  user TEXT NOT NULL,
  nick TEXT,
  PRIMARY KEY (sid, user)
);
CREATE TABLE IF NOT EXISTS channel_meta (
  cid TEXT PRIMARY KEY,
  emoji TEXT,
  category TEXT,
  slow INTEGER NOT NULL DEFAULT 0      -- tryb powolny: sekundy między wiadomościami
);
CREATE TABLE IF NOT EXISTS channel_perms (
  cid TEXT NOT NULL,
  target TEXT NOT NULL,                -- id roli albo 'everyone'
  allow INTEGER NOT NULL DEFAULT 0,
  deny INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cid, target)
);

-- JustMusic: playlisty udostępniane krótkim kodem (bez konta, wygasają same)
CREATE TABLE IF NOT EXISTS shares (
  code TEXT PRIMARY KEY,
  data TEXT NOT NULL,                  -- playlista w skróconym JSON
  tracks INTEGER NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shares_expires ON shares (expires);
