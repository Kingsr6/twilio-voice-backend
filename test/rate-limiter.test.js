const test = require("node:test");
const assert = require("node:assert/strict");
const { createPostgresRateLimiter } = require("../rate-limiter");

class FakePool {
  constructor() { this.calls = []; this.count = 0; }
  async query(sql, params = []) {
    this.calls.push({ sql, params });
    if (sql.includes("CREATE TABLE IF NOT EXISTS api_rate_limit_buckets")) return { rows: [] };
    if (sql.includes("INSERT INTO api_rate_limit_buckets")) {
      this.count += 1;
      return { rows: [{ request_count: this.count, retry_after: 30 }] };
    }
    if (sql.includes("DELETE FROM api_rate_limit_buckets")) return { rows: [] };
    throw new Error("Unexpected SQL in FakePool");
  }
}

function responseRecorder() {
  return {
    headers: {}, statusCode: 200, body: null,
    set(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("shared limiter initializes schema once and uses a hashed shared key", async () => {
  const pool = new FakePool();
  const options = { pool, namespace: "private-calling", windowMs: 60000, max: 10, key: (req) => req.authUserId };
  const first = createPostgresRateLimiter(options);
  const second = createPostgresRateLimiter(options);
  const req = { authUserId: "user-private-123" };
  const res1 = responseRecorder();
  const res2 = responseRecorder();
  let nextCalls = 0;
  await first(req, res1, () => { nextCalls += 1; });
  await second(req, res2, () => { nextCalls += 1; });
  assert.equal(nextCalls, 2);
  assert.equal(pool.calls.filter((call) => call.sql.includes("CREATE TABLE IF NOT EXISTS api_rate_limit_buckets")).length, 1);
  const insert = pool.calls.find((call) => call.sql.includes("INSERT INTO api_rate_limit_buckets"));
  assert.match(insert.params[0], /^[a-f0-9]{64}$/);
  assert.equal(insert.params[0].includes("user-private-123"), false);
  assert.match(insert.sql, /ON CONFLICT \(bucket_key, window_id\)\s+DO UPDATE/);
});

test("shared limiter returns 429 after the configured limit", async () => {
  const pool = new FakePool();
  const limiter = createPostgresRateLimiter({ pool, namespace: "test-limit", windowMs: 60000, max: 1, key: (req) => req.ip });
  const req = { ip: "203.0.113.10" };
  let nextCalls = 0;
  await limiter(req, responseRecorder(), () => { nextCalls += 1; });
  const blocked = responseRecorder();
  await limiter(req, blocked, () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.headers["Retry-After"], "30");
});

test("shared limiter fails closed if the shared counter is unavailable", async () => {
  const pool = { query: async () => { throw new Error("database unavailable"); } };
  const limiter = createPostgresRateLimiter({ pool, namespace: "test-fail-closed", windowMs: 60000, max: 1, key: (req) => req.ip });
  const res = responseRecorder();
  let nextCalls = 0;
  const originalError = console.error;
  console.error = () => {};
  try {
    await limiter({ ip: "203.0.113.11" }, res, () => { nextCalls += 1; });
  } finally { console.error = originalError; }
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 503);
});