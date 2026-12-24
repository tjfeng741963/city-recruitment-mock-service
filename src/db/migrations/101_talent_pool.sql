-- Each business database owns its registrations. The platform reads them in place.
ALTER TABLE agent_archive ADD COLUMN talent_device_code TEXT;
ALTER TABLE dify_recruitment_state ADD COLUMN talent_device_code TEXT NOT NULL DEFAULT '';

CREATE TABLE talent_registrations (
  source_key TEXT NOT NULL,
  device_code TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  factory TEXT NOT NULL,
  interview_date TEXT NOT NULL,
  collected_at TEXT NOT NULL,
  PRIMARY KEY (source_key, factory, interview_date)
);
CREATE INDEX talent_device_person ON talent_registrations(device_code, phone, name);
CREATE INDEX talent_person ON talent_registrations(phone, name);

-- Resolve the employer at registration time. A job title alone is not a factory.
CREATE VIEW talent_positions AS
SELECT p.id, coalesce(nullif(trim(f.factory_name),''),
  CASE WHEN json_valid(p.data_json) THEN coalesce(nullif(trim(p.data_json->>'factory_name'),''),
    nullif(trim(p.data_json->>'store_name'),'')) END) AS factory
FROM service_positions p LEFT JOIN factories f ON f.id=p.factory_id;

-- The migration installs per-source triggers and imports existing rows with the same projection.
CREATE VIEW talent_input(kind, source_row, source_key, device_code, position_id, name, phone, factory, interview_date, collected_at) AS
SELECT 'agent_archive', a.rowid, 'archive:'||a.session_key,
  coalesce(a.talent_device_code, nullif(a.dify_device_code,''),
    CASE WHEN a.session_key LIKE 'manual:%:manual:%' THEN substr(a.session_key,8,instr(substr(a.session_key,8),':manual:')-1)
         WHEN a.session_key LIKE 'S:%' THEN (SELECT min(c.device_code) FROM agent_conversations c
           WHERE c.external_conversation_id=a.session_key HAVING count(*)=1) END, ''),
  a.position_id,a.name,a.phone,p.factory,a.interview_date,a.updated_at
FROM agent_archive a JOIN talent_positions p ON p.id=a.position_id
WHERE a.session_key NOT LIKE 'R:%' AND a.session_key NOT LIKE 'group:%'
  AND (a.talent_device_code<>'' OR a.dify_device_code<>'' OR a.session_key LIKE 'manual:%'
    OR (a.talent_device_code IS NULL AND a.session_key LIKE 'S:%'))
UNION ALL
SELECT 'agent_multi_applicant_drafts',d.rowid,json_array('pair',d.device_code,d.account_id,d.session_key,d.position_id,j.value->>'phone'),
  d.device_code,d.position_id,j.value->>'name',j.value->>'phone',p.factory,d.accepted_date,datetime(d.updated_at/1000,'unixepoch')
FROM agent_multi_applicant_drafts d JOIN talent_positions p ON p.id=d.position_id
  JOIN json_each(CASE WHEN json_valid(d.people_json) THEN d.people_json ELSE '[]' END) j
WHERE j.type='object' AND json_type(CASE WHEN json_valid(d.people_json) THEN d.people_json END)='array' AND d.session_key LIKE 'S:%'
UNION ALL
SELECT 'agent_multi_applicants',m.rowid,'companion:'||m.id,m.device_code,m.position_id,m.name,m.phone,
  p.factory,m.interview_date,datetime(m.admitted_at/1000,'unixepoch')
FROM agent_multi_applicants m JOIN talent_positions p ON p.id=m.position_id
WHERE m.session_key LIKE 'S:%'
UNION ALL
SELECT 'dify_recruitment_state',d.rowid,'archive:dify:'||d.identity,d.talent_device_code,d.position_id,
  d.draft_json->>'name',d.draft_json->>'phone',p.factory,d.draft_json->>'date',d.updated_at
FROM dify_recruitment_state d JOIN talent_positions p ON p.id=d.position_id
WHERE d.talent_device_code<>'' AND json_valid(d.draft_json)
UNION ALL
SELECT 'agent_conversations',c.rowid,'profile:'||c.id,c.device_code,NULL,
  coalesce(nullif(trim(c.name),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'name' END),
  coalesce(nullif(trim(c.phone),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'phone' END),
  coalesce(nullif(trim(c.factory_name),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'factory_name' END),
  coalesce(nullif(trim(c.interview_date),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'interview_date' END),
  c.updated_at
FROM agent_conversations c WHERE coalesce(c.external_conversation_id,'') NOT LIKE 'R:%'
  AND coalesce(c.external_conversation_id,'') NOT LIKE 'group:%'
UNION ALL
SELECT 'candidate_events',e.rowid,'event:'||e.id,e.device_code,NULL,e.name,e.phone,e.factory_name,e.interview_date,e.event_at
FROM candidate_events e WHERE e.status<>'converted';

CREATE VIEW talent_ready AS
WITH clean AS (
  SELECT kind,source_row,source_key,device_code,position_id,trim(name) name,trim(factory) factory,
    replace(replace(replace(trim(phone),' ',''),'-',''),'　','') AS number,
    coalesce(trim(interview_date),'') AS interview_date,
    coalesce(datetime(collected_at),
      CASE WHEN length(collected_at)=13 AND collected_at NOT GLOB '*[^0-9]*'
           THEN datetime(collected_at/1000,'unixepoch') END,
      CURRENT_TIMESTAMP) AS collected_at
  FROM talent_input
), normalized AS (
  SELECT *, CASE WHEN number LIKE '+86%' THEN substr(number,4) ELSE number END AS phone FROM clean
)
SELECT * FROM normalized
WHERE length(name) BETWEEN 1 AND 64 AND name NOT IN ('未知','待补充','未填写','无','-','姓名')
  AND length(factory)>0 AND factory NOT IN ('未知','待补充','未填写','无','-')
  AND length(phone)=11 AND phone GLOB '1[3-9]*' AND phone NOT GLOB '*[^0-9]*';
