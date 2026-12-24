ALTER TABLE enterprise ADD COLUMN direct_publish INTEGER NOT NULL DEFAULT 0 CHECK(direct_publish IN (0,1));
-- The existing internal test enterprise alone has the direct publication grant.
UPDATE enterprise SET direct_publish=1 WHERE id=1 AND slug='yongcheng';

ALTER TABLE published_template ADD COLUMN review_status TEXT NOT NULL DEFAULT 'approved'
  CHECK(review_status IN ('pending','approved','returned'));
UPDATE published_template SET review_status='pending', published=0
  WHERE publisher_enterprise_id IN (SELECT id FROM enterprise WHERE direct_publish=0);

ALTER TABLE enterprise_account ADD COLUMN detached INTEGER NOT NULL DEFAULT 0 CHECK(detached IN (0,1));
ALTER TABLE enterprise_account ADD COLUMN binding_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE enterprise_account ADD COLUMN expected_account TEXT NOT NULL DEFAULT '';
