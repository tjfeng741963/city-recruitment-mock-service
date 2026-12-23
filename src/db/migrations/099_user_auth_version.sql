ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER users_revoke_sessions
AFTER UPDATE OF password_hash, is_active ON users
WHEN OLD.password_hash IS NOT NEW.password_hash OR OLD.is_active IS NOT NEW.is_active
BEGIN
  UPDATE users SET auth_version = auth_version + 1 WHERE id = NEW.id;
END;
