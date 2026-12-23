-- The platform holds the directory only. Each enterprise has its own SQLite file.
CREATE TABLE enterprise (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  directory TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE enterprise_account (
  device_code TEXT PRIMARY KEY,
  enterprise_id INTEGER NOT NULL REFERENCES enterprise(id),
  account_code TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_on TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX enterprise_accounts_by_company ON enterprise_account(enterprise_id);

CREATE TABLE published_template (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(name,version)
);
CREATE TABLE template_installation (
  template_id INTEGER NOT NULL,
  notice TEXT NOT NULL,
  group_format TEXT NOT NULL,
  position_id INTEGER NOT NULL UNIQUE REFERENCES service_positions(id) ON DELETE CASCADE,
  installed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
