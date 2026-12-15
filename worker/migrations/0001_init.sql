CREATE TABLE jobs (
  id TEXT PRIMARY KEY,            -- source:ext_id
  source TEXT NOT NULL,
  ext_id TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT,
  category TEXT,
  address TEXT,
  lat REAL, lng REAL,
  travel_min INTEGER,             -- 추정 이동시간(분), NULL=미확인
  work_date TEXT,                 -- YYYY-MM-DD, NULL=미확인
  start_time TEXT, end_time TEXT, -- HH:MM, NULL=미확인
  pay_text TEXT, pay_amount INTEGER, pay_unit TEXT,
  pay_timing TEXT,                -- same_day|next_day|within_3d|unknown
  phone TEXT,
  apply_url TEXT NOT NULL,
  apply_methods TEXT,             -- JSON array
  status TEXT NOT NULL DEFAULT 'open', -- open|closed|cancelled
  flags TEXT DEFAULT '[]',        -- JSON: recruit_again, cancelled ...
  fingerprint TEXT,
  duplicate_of TEXT,
  score INTEGER DEFAULT 0,
  matched INTEGER DEFAULT 0,      -- 내 조건 통과
  reject_reason TEXT,
  content_hash TEXT,
  first_seen INTEGER, last_seen INTEGER, last_checked INTEGER,
  raw TEXT
);
CREATE INDEX idx_jobs_match ON jobs(matched, status, work_date);
CREATE INDEX idx_jobs_fp ON jobs(fingerprint);

CREATE TABLE applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'not_applied',
  -- not_applied|applied|waiting|confirmed|rejected|cancelled|done
  applied_at INTEGER, responded_at INTEGER, confirmed_at INTEGER,
  work_date TEXT, start_time TEXT, end_time TEXT,
  note TEXT, remind_sent INTEGER DEFAULT 0, pre_remind_sent INTEGER DEFAULT 0,
  created_at INTEGER, updated_at INTEGER,
  UNIQUE(job_id)
);

CREATE TABLE notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT UNIQUE NOT NULL,
  kind TEXT, body TEXT NOT NULL, url TEXT,
  status TEXT DEFAULT 'pending',  -- pending|sent|failed
  attempts INTEGER DEFAULT 0, next_try INTEGER DEFAULT 0, last_error TEXT,
  created_at INTEGER, sent_at INTEGER
);

CREATE TABLE source_status (
  source TEXT PRIMARY KEY,
  last_ok INTEGER, last_run INTEGER, last_error TEXT,
  consecutive_failures INTEGER DEFAULT 0, last_count INTEGER DEFAULT 0,
  alerted INTEGER DEFAULT 0
);

CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);
