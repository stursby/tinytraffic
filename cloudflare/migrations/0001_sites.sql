CREATE TABLE sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  domain TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL,
  public INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Keep current and previous names in one namespace. A conflicting alias
-- aborts the entire site change, including concurrent creates/renames.
CREATE TABLE domains (
  domain TEXT PRIMARY KEY,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE
);
CREATE INDEX domains_site ON domains(site_id);
CREATE TRIGGER register_domain AFTER INSERT ON sites BEGIN
  INSERT INTO domains VALUES (new.domain, new.id);
END;
CREATE TRIGGER rename_domain AFTER UPDATE OF domain ON sites BEGIN
  INSERT INTO domains SELECT new.domain, new.id
  WHERE NOT EXISTS (SELECT 1 FROM domains WHERE domain = new.domain AND site_id = new.id);
END;

CREATE TABLE salts (day TEXT PRIMARY KEY, salt TEXT NOT NULL);

-- UTC milliseconds. Decimal text preserves unsigned 64-bit IDs in JavaScript.
CREATE TABLE events (
  ts INTEGER NOT NULL,
  site_id INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hostname TEXT NOT NULL,
  pathname TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  referrer TEXT NOT NULL,
  referrer_source TEXT NOT NULL,
  utm_source TEXT NOT NULL,
  utm_medium TEXT NOT NULL,
  utm_campaign TEXT NOT NULL,
  utm_content TEXT NOT NULL,
  utm_term TEXT NOT NULL,
  country TEXT NOT NULL,
  region TEXT NOT NULL,
  city TEXT NOT NULL,
  browser TEXT NOT NULL,
  browser_version TEXT NOT NULL,
  os TEXT NOT NULL,
  os_version TEXT NOT NULL,
  device TEXT NOT NULL,
  screen_width INTEGER NOT NULL,
  props TEXT NOT NULL,
  latitude REAL,
  longitude REAL
);
CREATE INDEX events_site_time ON events(site_id, ts);
CREATE INDEX events_visitor ON events(site_id, visitor_id, ts);
