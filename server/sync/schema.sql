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
