-- Remember the requested headcount even before the first complete form arrives.
ALTER TABLE agent_multi_applicant_drafts ADD COLUMN expected_count INTEGER NOT NULL DEFAULT 0;
