const crypto = require("crypto");

const initializedPools = new WeakMap();

function ensureRateLimitSchema(pool) {
  if (!initializedPools.has(pool)) {
    const ready = pool.query(`
      CREATE TABLE IF NOT EXISTS api_rate_limit_buckets (
        bucket_key TEXT NOT NULL,
        window_id BIGINT NOT NULL,
        request_count INTEGER NOT NULL CHECK (request_count > 0),
        expires_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (bucket_key, window_id)
      );
      CREATE INDEX IF NOT EXISTS idx_api_rate_limit_buckets_expiry
        ON api_rate_limit_buckets (expires_at);
    `).then(() => true);
    initializedPools.set(pool, ready);
  }
  return initializedPools.get(pool);
}

function createPostgresRateLimiter({ pool, namespace, windowMs, max, key, message }) {
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("A PostgreSQL pool is required for shared rate limiting.");
  }
  if (!namespace || !Number.isSafeInteger(windowMs) || windowMs < 1000 ||
      !Number.isSafeInteger(max) || max < 1 || typeof key !== "function") {
    throw new TypeError("Invalid shared rate-limiter configuration.");
  }

  const schemaReady = ensureRateLimitSchema(pool);
  let cleanupCounter = 0;

  return async function postgresRateLimitMiddleware(req, res, next) {
    try {
      await schemaReady;
      const rawKey = String(key(req) || "unknown");
      const bucketKey = crypto.createHash("sha256")
        .update(namespace + ":" + rawKey)
        .digest("hex");

      const result = await pool.query(
        `INSERT INTO api_rate_limit_buckets
           (bucket_key, window_id, request_count, expires_at)
         SELECT
           $1,
           window_id,
           1,
           to_timestamp(((window_id + 1)::numeric * $2::numeric) / 1000)
         FROM (
           SELECT floor(
             extract(epoch FROM clock_timestamp()) * 1000 / $2::numeric
           )::bigint AS window_id
         ) AS current_window
         ON CONFLICT (bucket_key, window_id)
         DO UPDATE SET request_count = api_rate_limit_buckets.request_count + 1
         RETURNING request_count,
           GREATEST(1, CEIL(EXTRACT(EPOCH FROM (expires_at - clock_timestamp()))))::integer AS retry_after`,
        [bucketKey, windowMs]
      );

      const row = result.rows[0];
      const count = Number(row.request_count);
      const retryAfter = Math.max(1, Number(row.retry_after) || 1);
      res.set("RateLimit-Limit", String(max));
      res.set("RateLimit-Remaining", String(Math.max(0, max - count)));
      res.set("RateLimit-Reset", String(Math.ceil(Date.now() / 1000) + retryAfter));

      cleanupCounter += 1;
      if (cleanupCounter % 1000 === 0) {
        pool.query(
          `DELETE FROM api_rate_limit_buckets
           WHERE ctid IN (
             SELECT ctid FROM api_rate_limit_buckets
             WHERE expires_at < NOW() - INTERVAL '1 minute'
             LIMIT 1000
           )`
        ).catch((error) => {
          console.error("[rate-limit] Expired bucket cleanup failed:", error.message || error);
        });
      }

      if (count > max) {
        res.set("Retry-After", String(retryAfter));
        return res.status(429).json({
          error: message || "Too many requests. Please try again shortly.",
        });
      }
      return next();
    } catch (error) {
      console.error("[rate-limit] Shared counter unavailable:", error.message || error);
      return res.status(503).json({
        error: "Request protection is temporarily unavailable. Please try again shortly.",
      });
    }
  };
}

module.exports = { createPostgresRateLimiter };
