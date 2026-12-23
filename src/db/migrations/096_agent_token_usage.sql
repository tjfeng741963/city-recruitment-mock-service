-- Daily totals survive conversation cleanup. The private identifier is never sent to the browser.
CREATE TABLE agent_usage_salt (salt BLOB NOT NULL);
INSERT INTO agent_usage_salt VALUES (randomblob(32));

CREATE TABLE agent_token_usage (
  id INTEGER PRIMARY KEY,
  key_id TEXT NOT NULL,
  day TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  requests INTEGER NOT NULL,
  missing INTEGER NOT NULL,
  UNIQUE (key_id, day)
);

-- Snapshot pre-metering evidence once. A slot or model name cannot prove which Key was used.
WITH traces AS (
  SELECT date(created_at, '+8 hours') AS day,
    CASE WHEN json_valid(usage_json) THEN usage_json ELSE '{}' END AS usage,
    CASE WHEN json_valid(model_channels_json) THEN model_channels_json ELSE '[]' END AS attempts
  FROM agent_execution_trace
  WHERE engine='agent' AND (usage_json <> '{}' OR model_channels_json <> '[]')
), counts AS (
  SELECT day,
    CASE WHEN json_type(usage,'$.prompt_tokens')='integer' THEN json_extract(usage,'$.prompt_tokens') END AS inp,
    CASE WHEN json_type(usage,'$.completion_tokens')='integer' THEN json_extract(usage,'$.completion_tokens') END AS outp,
    CASE WHEN json_type(usage,'$.total_tokens')='integer' THEN json_extract(usage,'$.total_tokens') END AS total,
    (SELECT sum(json_extract(value,'$.count')) FROM json_each(attempts) WHERE type='object') AS calls
  FROM traces WHERE day IS NOT NULL
)
INSERT INTO agent_token_usage (key_id,day,input_tokens,output_tokens,total_tokens,requests,missing)
SELECT 'legacy',day,sum(inp),sum(outp),sum(coalesce(total,inp+outp)),
       sum(coalesce(nullif(calls,0),1)),
       sum(coalesce(nullif(calls,0),1)) - count(coalesce(total,inp+outp))
FROM counts
WHERE calls>0 OR inp IS NOT NULL OR outp IS NOT NULL OR total IS NOT NULL
GROUP BY day;
