CREATE TABLE IF NOT EXISTS market_context (
  trade_date TEXT PRIMARY KEY,
  regime_code TEXT,
  regime_label_kr TEXT,
  qqq_above_vwap INTEGER DEFAULT 0,
  spy_above_vwap INTEGER DEFAULT 0,
  soxx_above_vwap INTEGER DEFAULT 0,
  nq_futures_pct REAL,
  es_futures_pct REAL,
  qqq_price REAL,
  qqq_pct REAL,
  spy_price REAL,
  spy_pct REAL,
  soxx_price REAL,
  soxx_pct REAL,
  vix_price REAL,
  vix_pct REAL,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS watchlist (
  ticker TEXT PRIMARY KEY,
  added_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS trade_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT,
  ticker TEXT,
  rule_name TEXT,
  signal_time TEXT,
  signal_price REAL,
  stop_price REAL,
  target_price REAL,
  regime_at_signal TEXT,
  qqq_above_vwap INTEGER DEFAULT 0,
  soxx_above_vwap INTEGER DEFAULT 0,
  user_action TEXT DEFAULT 'PENDING',
  actual_entry_price REAL,
  actual_entry_time TEXT,
  slippage_pct REAL,
  user_note TEXT DEFAULT '',
  rule_outcome TEXT DEFAULT 'OPEN',
  eod_close_price REAL,
  rule_return_pct REAL,
  ret_15m REAL,
  ret_30m REAL,
  ret_60m REAL,
  ret_120m REAL,
  peak_pct REAL,
  peak_mins INTEGER
);

CREATE TABLE IF NOT EXISTS timemachine_stats (
  trade_date TEXT,
  ticker TEXT,
  rule_name TEXT,
  target_first_rate REAL,
  stop_first_rate REAL,
  eod_open_rate REAL,
  sample_runs INTEGER,
  PRIMARY KEY (trade_date, ticker, rule_name)
);

CREATE TABLE IF NOT EXISTS analytics_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT,
  kst_slot TEXT,
  ticker TEXT,
  entry_price REAL,
  sr_level REAL,
  rsi14 REAL,
  vol_ratio REAL,
  res_count INTEGER,
  sup_count INTEGER,
  tp_pct REAL,
  sl_pct REAL,
  time_stop_mins INTEGER,
  outcome TEXT,
  ret_pct REAL,
  memo TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
