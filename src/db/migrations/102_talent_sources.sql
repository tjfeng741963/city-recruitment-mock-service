-- Preserve the intake projection, including incomplete rows for the read-only issues view.
CREATE INDEX talent_chat_session ON agent_conversations(device_code,external_conversation_id);
DROP VIEW talent_ready;
DROP VIEW talent_input;
CREATE VIEW talent_input(kind, source_row, source_key, device_code, position_id, name, phone, factory, interview_date, collected_at,
    session, account, conversation_row, interview_time, confirmed, outcome, command_id) AS
SELECT 'agent_archive', a.rowid, 'archive:'||a.session_key,
  coalesce(a.talent_device_code, nullif(a.dify_device_code,''),
    CASE WHEN a.session_key LIKE 'manual:%:manual:%' THEN substr(a.session_key,8,instr(substr(a.session_key,8),':manual:')-1)
         WHEN a.session_key LIKE 'S:%' THEN (SELECT min(c.device_code) FROM agent_conversations c
           WHERE c.external_conversation_id=a.session_key HAVING count(*)=1) END, ''),
  a.position_id,a.name,a.phone,p.factory,a.interview_date,a.updated_at,
  CASE WHEN a.session_key LIKE 'S:%' THEN a.session_key ELSE a.dify_external_session END,
  a.dify_account_id,a.dify_conversation_row_id,a.interview_time,a.interview_confirmed,a.arrival_status,NULL
FROM agent_archive a LEFT JOIN talent_positions p ON p.id=a.position_id
WHERE a.session_key NOT LIKE 'R:%' AND a.session_key NOT LIKE 'group:%'
  AND (a.talent_device_code<>'' OR a.dify_device_code<>'' OR a.session_key LIKE 'manual:%'
    OR (a.talent_device_code IS NULL AND a.session_key LIKE 'S:%'))
UNION ALL
SELECT 'agent_multi_applicant_drafts',d.rowid,json_array('pair',d.device_code,d.account_id,d.session_key,d.position_id,j.value->>'phone'),
  d.device_code,d.position_id,j.value->>'name',j.value->>'phone',p.factory,d.accepted_date,datetime(d.updated_at/1000,'unixepoch'),
  d.session_key,d.account_id,NULL,d.accepted_time,0,'',NULL
FROM agent_multi_applicant_drafts d LEFT JOIN talent_positions p ON p.id=d.position_id
  JOIN json_each(CASE WHEN json_valid(d.people_json) THEN d.people_json ELSE '[]' END) j
WHERE j.type='object' AND json_type(CASE WHEN json_valid(d.people_json) THEN d.people_json END)='array' AND d.session_key LIKE 'S:%'
UNION ALL
SELECT 'agent_multi_applicants',m.rowid,'companion:'||m.id,m.device_code,m.position_id,m.name,m.phone,
  p.factory,m.interview_date,datetime(m.admitted_at/1000,'unixepoch'),
  m.session_key,m.account_id,NULL,m.interview_time,1,'',m.command_id
FROM agent_multi_applicants m LEFT JOIN talent_positions p ON p.id=m.position_id
WHERE m.session_key LIKE 'S:%'
UNION ALL
SELECT 'dify_recruitment_state',d.rowid,'archive:dify:'||d.identity,d.talent_device_code,d.position_id,
  d.draft_json->>'name',d.draft_json->>'phone',p.factory,d.draft_json->>'date',d.updated_at,
  '', '',NULL,'',0,'',NULL
FROM dify_recruitment_state d LEFT JOIN talent_positions p ON p.id=d.position_id
WHERE d.talent_device_code<>'' AND json_valid(d.draft_json)
UNION ALL
SELECT 'agent_conversations',c.rowid,'profile:'||c.id,c.device_code,NULL,
  coalesce(nullif(trim(c.name),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'name' END),
  coalesce(nullif(trim(c.phone),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'phone' END),
  coalesce(nullif(trim(c.factory_name),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'factory_name' END),
  coalesce(nullif(trim(c.interview_date),''), CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'interview_date' END),
  c.updated_at,c.external_conversation_id,c.account_id,c.id,c.interview_time,0,
  CASE WHEN json_valid(c.profile_json) THEN c.profile_json->>'stage' END,NULL
FROM agent_conversations c WHERE coalesce(c.external_conversation_id,'') NOT LIKE 'R:%'
  AND coalesce(c.external_conversation_id,'') NOT LIKE 'group:%'
UNION ALL
SELECT 'candidate_events',e.rowid,'event:'||e.id,e.device_code,NULL,e.name,e.phone,e.factory_name,e.interview_date,e.event_at,
  c.external_conversation_id,c.account_id,c.id,e.interview_time,0,
  CASE WHEN e.event_type='checked_in' THEN 'checked_in' ELSE e.status END,NULL
FROM candidate_events e LEFT JOIN agent_conversations c ON c.device_code=e.device_code AND c.customer_id=e.customer_id AND cast(c.customer_id AS TEXT)=e.customer_id
WHERE e.status<>'converted' AND coalesce(c.external_conversation_id,'') NOT LIKE 'R:%'
  AND coalesce(c.external_conversation_id,'') NOT LIKE 'group:%';

CREATE VIEW talent_sources AS
WITH clean AS (
  SELECT kind,source_row,source_key,device_code,position_id,session,account,conversation_row,
    interview_time,confirmed,outcome,command_id,
    coalesce(trim(name),'') AS name,coalesce(trim(factory),'') AS factory,
    replace(replace(replace(coalesce(trim(phone),''),' ',''),'-',''),'　','') AS number,
    coalesce(trim(interview_date),'') AS interview_date,
    coalesce(datetime(collected_at),
      CASE WHEN length(collected_at)=13 AND collected_at NOT GLOB '*[^0-9]*'
           THEN datetime(collected_at/1000,'unixepoch') END) AS collected_at
  FROM talent_input
), normalized AS (
  SELECT *, CASE WHEN number LIKE '+86%' THEN substr(number,4) ELSE number END AS phone FROM clean
)
SELECT *,
  length(name) BETWEEN 1 AND 64 AND name NOT IN ('未知','待补充','未填写','无','-','姓名') AS valid_name,
  length(factory)>0 AND factory NOT IN ('未知','待补充','未填写','无','-') AS valid_factory,
  length(phone)=11 AND phone GLOB '1[3-9]*' AND phone NOT GLOB '*[^0-9]*' AS valid_phone
FROM normalized;

CREATE VIEW talent_ready AS
SELECT kind,source_row,source_key,device_code,position_id,name,factory,number,interview_date,
  coalesce(collected_at,CURRENT_TIMESTAMP) AS collected_at,phone
FROM talent_sources WHERE valid_name AND valid_factory AND valid_phone;
