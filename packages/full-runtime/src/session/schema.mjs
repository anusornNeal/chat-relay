export const STORE_SCHEMA_VERSION = 3;
export const STORE_APPLICATION_ID = 0x4352464d; // CRFM
// v1 is the initial staged schema, not a claim of an earlier public Full release.
export const MIGRATIONS = Object.freeze([
  `
  CREATE TABLE store_owner (id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT);
  INSERT INTO store_owner(id,epoch) VALUES(1,NULL);
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    title TEXT NOT NULL, project_key TEXT, status TEXT NOT NULL,
    previous_id TEXT, revision INTEGER NOT NULL DEFAULT 1, facts TEXT NOT NULL,
    history_seq INTEGER NOT NULL DEFAULT 0, history_floor INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX session_scope ON sessions(account_id,agent_id,updated_at);
  CREATE INDEX session_hint ON sessions(account_id,agent_id,project_key,title);
  CREATE TABLE bindings (
    account_id TEXT NOT NULL, agent_id TEXT NOT NULL, binding_kind TEXT NOT NULL,
    binding_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    PRIMARY KEY(account_id,agent_id,binding_kind,binding_id)
  );
  CREATE TABLE requests (
    account_id TEXT NOT NULL, agent_id TEXT NOT NULL, request_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    PRIMARY KEY(account_id,agent_id,request_key)
  );
  CREATE INDEX request_session ON requests(session_id);
  CREATE TABLE workspaces (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, value TEXT NOT NULL
  );
  CREATE TABLE jobs (
    job_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    value TEXT NOT NULL
  );
  CREATE INDEX job_session ON jobs(session_id);
  CREATE TABLE claims (
    resource_id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    value TEXT NOT NULL, PRIMARY KEY(resource_id,session_id)
  );
  CREATE TABLE history (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(session_id,seq)
  );
  `,
  `
  CREATE UNIQUE INDEX history_source_seq ON history(session_id,json_extract(event,'$.producerEpoch'),json_extract(event,'$.sequence'));
  CREATE TABLE consumers (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    consumer_id TEXT NOT NULL, epoch TEXT NOT NULL, sequence INTEGER NOT NULL,
    revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id,consumer_id)
  );
  `,
  `
  CREATE TABLE workspace_revisions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    value TEXT NOT NULL
  );
  `
]);
