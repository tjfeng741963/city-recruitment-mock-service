ALTER TABLE recontact_jobs ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
DROP INDEX recontact_active_session;
CREATE UNIQUE INDEX recontact_active_session ON recontact_jobs(tenant_id,account_id,contact_id)
  WHERE status IN ('scheduled','sending','unknown','paused');
CREATE TABLE recontact_task_changes (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES recontact_jobs(id),
  operator_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
