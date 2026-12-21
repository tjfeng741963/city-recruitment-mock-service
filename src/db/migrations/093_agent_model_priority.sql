-- Ordering is global and does not change a slot's credentials or test revision.
CREATE TABLE agent_model_priority (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  priority TEXT NOT NULL CHECK (priority IN (
    '[0,1,2]', '[0,2,1]', '[1,0,2]', '[1,2,0]', '[2,0,1]', '[2,1,0]'
  )),
  revision INTEGER NOT NULL
);
INSERT INTO agent_model_priority(id, priority, revision) VALUES (1, '[0,1,2]', 0);
