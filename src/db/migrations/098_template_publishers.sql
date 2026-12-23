ALTER TABLE enterprise ADD COLUMN can_publish_templates INTEGER NOT NULL DEFAULT 0
  CHECK (can_publish_templates IN (0,1));

-- NULL denotes a platform version. Enterprise versions use approved, immutable media snapshots.
ALTER TABLE published_template ADD COLUMN publisher_enterprise_id INTEGER REFERENCES enterprise(id);
ALTER TABLE published_template ADD COLUMN media_snapshot TEXT;
