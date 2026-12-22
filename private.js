const express = require("express");
const wallet = require("./wallet");
const { isPrivateSignalAllowed, isTurnRelayEnabled } = require("./private-utils");
const { createPostgresRateLimiter } = require("./rate-limiter");

const router = express.Router();
const pool = wallet.dbPool;

router.use(wallet.authMiddleware);

router.param("callId", (req, res, next, value) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""))) {
    return res.status(400).json({ error: "Invalid private call ID." });
  }
  return next();
});
router.param("deviceId", (req, res, next, value) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""))) {
    return res.status(400).json({ error: "Invalid device ID." });
  }
  return next();
});

let lastSignalCleanupAt = 0;
let lastStaleCallCleanupAt = 0;

async function initPrivateSchema() {
  await wallet.ensureReady();
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_identities (" +
    "user_id TEXT PRIMARY KEY, " +
    "gc_id TEXT NOT NULL UNIQUE CHECK (gc_id ~ '^GC-[0-9]{8}$'), " +
    "status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')), " +
    "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_directory (" +
    "gc_id TEXT PRIMARY KEY REFERENCES private_identities(gc_id) ON DELETE CASCADE, " +
    "display_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active' " +
    "CHECK (status IN ('active','inactive')), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_devices (" +
    "device_id UUID PRIMARY KEY DEFAULT gen_random_uuid(), " +
    "user_id TEXT NOT NULL REFERENCES private_identities(user_id) ON DELETE CASCADE, " +
    "device_type TEXT NOT NULL DEFAULT 'web', device_name TEXT, " +
    "status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive','revoked')), " +
    "last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
  );
  await pool.query("ALTER TABLE private_devices DROP CONSTRAINT IF EXISTS private_devices_status_check");
  await pool.query(
    "ALTER TABLE private_devices ADD CONSTRAINT private_devices_status_check " +
    "CHECK (status IN ('active','inactive','revoked'))"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_devices_user_status ON private_devices(user_id,status)");
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_call_sessions (" +
    "call_id UUID PRIMARY KEY DEFAULT gen_random_uuid(), " +
    "caller_user_id TEXT NOT NULL REFERENCES private_identities(user_id), " +
    "receiver_user_id TEXT NOT NULL REFERENCES private_identities(user_id), " +
    "status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing','accepted','rejected','missed','ended','failed')), " +
    "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), answered_at TIMESTAMPTZ, ended_at TIMESTAMPTZ, " +
    "ended_by_user_id TEXT REFERENCES private_identities(user_id), CHECK (caller_user_id <> receiver_user_id))"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_calls_caller_created ON private_call_sessions(caller_user_id,created_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_calls_receiver_created ON private_call_sessions(receiver_user_id,created_at DESC)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_calls_status_created ON private_call_sessions(status,created_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_calls_accepted_answered ON private_call_sessions(answered_at) WHERE status='accepted' AND answered_at IS NOT NULL");
  await pool.query("ALTER TABLE private_call_sessions ADD COLUMN IF NOT EXISTS duration_seconds INTEGER");
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_call_signals (" +
    "id BIGINT PRIMARY KEY, call_id UUID NOT NULL REFERENCES private_call_sessions(call_id) ON DELETE CASCADE, " +
    "sender_user_id TEXT NOT NULL REFERENCES private_identities(user_id), " +
    "recipient_user_id TEXT NOT NULL REFERENCES private_identities(user_id), " +
    "signal_type TEXT NOT NULL CHECK (signal_type IN ('offer','answer','ice-candidate','reject','hangup')), " +
    "payload JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'), " +
    "created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'), " +
    "CHECK (sender_user_id <> recipient_user_id))"
  );
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_signals_recipient_expiry ON private_call_signals(recipient_user_id,expires_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_signals_call_expiry_created ON private_call_signals(call_id,expires_at,created_at)");
  await pool.query("CREATE INDEX IF NOT EXISTS idx_private_signals_expiry ON private_call_signals(expires_at)");
  await pool.query("CREATE SEQUENCE IF NOT EXISTS private_call_signals_id_seq");
  await pool.query("ALTER TABLE private_call_signals ALTER COLUMN id SET DEFAULT nextval('private_call_signals_id_seq')");
  await pool.query(
    "DO $$ DECLARE sequence_called BOOLEAN; next_id BIGINT; BEGIN " +
    "SELECT is_called INTO sequence_called FROM private_call_signals_id_seq; " +
    "IF NOT sequence_called THEN SELECT COALESCE(MAX(id),0)+1 INTO next_id FROM private_call_signals; " +
    "PERFORM setval('private_call_signals_id_seq',next_id,false); END IF; END $$"
  );
  await pool.query(
    "CREATE TABLE IF NOT EXISTS private_gc_counter (" +
    "id SMALLINT PRIMARY KEY CHECK (id = 1), value BIGINT NOT NULL)"
  );
  await pool.query("INSERT INTO private_gc_counter(id,value) VALUES(1,10000000) ON CONFLICT(id) DO NOTHING");
}

const privateSchemaReady = initPrivateSchema()
  .then(() => true)
  .catch((error) => {
    console.error("[private] schema initialization failed:", error.message || error);
    return false;
  });

// Shared counter store keeps per-user limits consistent across backend instances.
router.use(createPostgresRateLimiter({
  pool,
  namespace: "private-calling",
  windowMs: 60 * 1000,
  max: 180,
  key: (req) => req.authUserId || req.ip || "unknown",
  message: "Too many private-calling requests. Try again shortly.",
}));

async function expireStaleCalls() {
  // Avoid running table updates on every call-history request. The local
  // throttle limits attempts per instance; the advisory lock coordinates
  // cleanup across multiple instances sharing this database.
  const now = Date.now();
  if (now - lastStaleCallCleanupAt < 30_000) return;
  lastStaleCallCleanupAt = now;

  const client = await pool.connect();
  let lockHeld = false;
  try {
    const lock = await client.query(
      "SELECT pg_try_advisory_lock($1) AS locked",
      [72190620]
    );
    lockHeld = lock.rows[0]?.locked === true;
    if (!lockHeld) return;

    await client.query(
      "UPDATE private_call_sessions SET status='missed',ended_at=NOW() " +
      "WHERE status='ringing' AND created_at <= NOW() - INTERVAL '45 seconds'"
    );
    await client.query(
      "UPDATE private_call_sessions SET status='failed',ended_at=NOW(), " +
      "duration_seconds=GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-answered_at)))::INTEGER) " +
      "WHERE status='accepted' AND answered_at <= NOW() - INTERVAL '4 hours'"
    );
  } catch (error) {
    lastStaleCallCleanupAt = 0;
    throw error;
  } finally {
    if (lockHeld) {
      await client.query("SELECT pg_advisory_unlock($1)", [72190620]).catch(() => {});
    }
    client.release();
  }
}

router.use(async (req, res, next) => {
  try {
    const ready = await privateSchemaReady;
    if (!ready) return res.status(503).json({ error: "Private calling service is temporarily unavailable." });
    return next();
  } catch (error) {
    console.error("[private] schema unavailable:", error.message || error);
    return res.status(503).json({ error: "Private calling service is temporarily unavailable." });
  }
});

// Identity bootstrap and device registration are the only endpoints that may
// run before a device is registered. All other private operations are bound to
// an active device owned by the authenticated Base44 account.
router.use(async (req, res, next) => {
  if (req.authUser && req.authUser.account_status === "inactive") {
    return res.status(403).json({ error: "This account is inactive." });
  }
  const routeKey = req.method + " " + req.path;
  if (routeKey === "GET /private/me" || routeKey === "POST /private/devices/register") {
    return next();
  }

  const deviceId = String(req.get("X-Device-Id") || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId)) {
    return res.status(403).json({ error: "Register this device before using private calling." });
  }

  try {
    const result = await pool.query(
      "SELECT 1 FROM private_devices d " +
      "JOIN private_identities i ON i.user_id=d.user_id " +
      "WHERE d.device_id=$1 AND d.user_id=$2 AND d.status='active' AND i.status='active'",
      [deviceId, req.authUserId]
    );
    if (!result.rows.length) {
      return res.status(403).json({ error: "This device is not registered or has been revoked." });
    }
    req.privateDeviceId = deviceId;
    return next();
  } catch (error) {
    console.error("[private/device-auth] Error:", error.message || error);
    return res.status(503).json({ error: "Could not verify this device. Try again shortly." });
  }
});

function requireActiveAccount(req, res) {
  if (req.authUser && req.authUser.account_status === "inactive") {
    res.status(403).json({ error: "This account is inactive." });
    return false;
  }
  return true;
}

function cleanDisplayName(value) {
  const name = String(value || "").trim().replace(/\s+/g, " ").slice(0, 80);
  return name || "GlobalCall user";
}

function normalizeGcId(value) {
  const raw = String(value || "").trim().toUpperCase();
  if (/^GC-\d{8}$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, "");
  return digits.length === 8 ? "GC-" + digits : "";
}

async function getOrCreatePrivateIdentity(userId, displayName) {
  const client = await pool.connect();
  const safeName = cleanDisplayName(displayName);
  try {
    await client.query("BEGIN");

    // Existing users lock only their own identity row. The global counter lock
    // is reserved for first-time allocation, avoiding needless serialization of
    // routine identity reads and device heartbeats.
    let existing = await client.query(
      "SELECT user_id,gc_id,status FROM private_identities WHERE user_id=$1 FOR UPDATE",
      [userId]
    );

    if (existing.rows.length) {
      const row = existing.rows[0];
      await client.query(
        "INSERT INTO private_directory(gc_id,display_name,status,updated_at) VALUES($1,$2,$3,NOW()) " +
        "ON CONFLICT(gc_id) DO UPDATE SET display_name=EXCLUDED.display_name,status=EXCLUDED.status,updated_at=NOW()",
        [row.gc_id, safeName, row.status === "active" ? "active" : "inactive"]
      );
      await client.query("COMMIT");
      return row;
    }

    // Serialize only new ID allocation, then re-check because another request
    // for this same user may have allocated the identity while we waited.
    await client.query("INSERT INTO private_gc_counter(id,value) VALUES(1,10000000) ON CONFLICT(id) DO NOTHING");
    const counter = await client.query("SELECT value FROM private_gc_counter WHERE id=1 FOR UPDATE");
    existing = await client.query(
      "SELECT user_id,gc_id,status FROM private_identities WHERE user_id=$1 FOR UPDATE",
      [userId]
    );

    if (existing.rows.length) {
      const row = existing.rows[0];
      await client.query(
        "INSERT INTO private_directory(gc_id,display_name,status,updated_at) VALUES($1,$2,$3,NOW()) " +
        "ON CONFLICT(gc_id) DO UPDATE SET display_name=EXCLUDED.display_name,status=EXCLUDED.status,updated_at=NOW()",
        [row.gc_id, safeName, row.status === "active" ? "active" : "inactive"]
      );
      await client.query("COMMIT");
      return row;
    }

    const highest = await client.query(
      "SELECT COALESCE(MAX(SUBSTRING(gc_id FROM 4)::BIGINT),10000000) AS highest FROM private_identities"
    );
    const nextValue = Math.max(
      Number(counter.rows[0] && counter.rows[0].value || 10000000),
      Number(highest.rows[0] && highest.rows[0].highest || 10000000)
    ) + 1;
    if (nextValue > 99999999) throw new Error("GlobalCall ID space is exhausted.");

    const gcId = "GC-" + String(nextValue).padStart(8, "0");
    await client.query("UPDATE private_gc_counter SET value=$1 WHERE id=1", [nextValue]);
    await client.query(
      "INSERT INTO private_identities(user_id,gc_id,status) VALUES($1,$2,'active')",
      [userId, gcId]
    );
    await client.query(
      "INSERT INTO private_directory(gc_id,display_name,status) VALUES($1,$2,'active')",
      [gcId, safeName]
    );
    await client.query("COMMIT");
    return { user_id: userId, gc_id: gcId, status: "active" };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      const existingAfterRace = await pool.query(
        "SELECT user_id,gc_id,status FROM private_identities WHERE user_id=$1",
        [userId]
      );
      if (existingAfterRace.rows[0]) return existingAfterRace.rows[0];
    }
    throw error;
  } finally {
    client.release();
  }
}

async function loadCall(callId) {
  const result = await pool.query(
    "SELECT c.call_id,c.caller_user_id,c.receiver_user_id,c.status,c.created_at,c.answered_at,c.ended_at,c.duration_seconds, " +
    "ci.gc_id AS caller_gc_id,ri.gc_id AS receiver_gc_id,cd.display_name AS caller_name,rd.display_name AS receiver_name " +
    "FROM private_call_sessions c " +
    "JOIN private_identities ci ON ci.user_id=c.caller_user_id " +
    "JOIN private_identities ri ON ri.user_id=c.receiver_user_id " +
    "LEFT JOIN private_directory cd ON cd.gc_id=ci.gc_id " +
    "LEFT JOIN private_directory rd ON rd.gc_id=ri.gc_id WHERE c.call_id=$1",
    [callId]
  );
  return result.rows[0] || null;
}

function callView(row, userId) {
  const outgoing = row.caller_user_id === userId;
  return {
    id: row.call_id,
    direction: outgoing ? "outgoing" : "incoming",
    status: row.status === "accepted" ? "answered" : row.status,
    counterpartGcId: outgoing ? row.receiver_gc_id : row.caller_gc_id,
    counterpartName: outgoing ? row.receiver_name || "GlobalCall user" : row.caller_name || "GlobalCall user",
    callerGcId: row.caller_gc_id,
    calleeGcId: row.receiver_gc_id,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    endedAt: row.ended_at,
    durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
  };
}

router.get("/private/me", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const identity = await getOrCreatePrivateIdentity(req.authUserId, req.authUser && req.authUser.full_name);
    return res.json({
      gcId: identity.gc_id,
      status: identity.status,
      displayName: cleanDisplayName(req.authUser && req.authUser.full_name),
    });
  } catch (error) {
    console.error("[private/me] Error:", error.message || error);
    return res.status(500).json({ error: "Could not load your private identity." });
  }
});

router.get("/private/devices", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "SELECT device_id,device_type,device_name,status,created_at,last_seen_at " +
      "FROM private_devices WHERE user_id=$1 ORDER BY last_seen_at DESC LIMIT 50",
      [req.authUserId]
    );
    return res.json({
      devices: result.rows.map((device) => ({
        deviceId: device.device_id,
        deviceType: device.device_type,
        deviceName: device.device_name,
        status: device.status,
        createdAt: device.created_at,
        lastSeenAt: device.last_seen_at,
        current: device.device_id === req.privateDeviceId,
      })),
    });
  } catch (error) {
    console.error("[private/devices] List error:", error.message || error);
    return res.status(500).json({ error: "Could not load registered devices." });
  }
});

router.get("/private/directory/:gcId", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const requester = await getOrCreatePrivateIdentity(req.authUserId, req.authUser && req.authUser.full_name);
    if (requester.status !== "active") return res.status(403).json({ error: "Your private identity is unavailable." });
    const gcId = normalizeGcId(req.params.gcId);
    if (!/^GC-\d{8}$/.test(gcId)) return res.status(400).json({ error: "Enter a valid GlobalCall ID." });
    const result = await pool.query(
      "SELECT i.gc_id,i.status AS identity_status,d.display_name,d.status AS directory_status " +
      "FROM private_identities i JOIN private_directory d ON d.gc_id=i.gc_id WHERE i.gc_id=$1",
      [gcId]
    );
    const row = result.rows[0];
    if (!row) return res.status(404).json({ state: "not_found" });
    if (row.identity_status !== "active" || row.directory_status !== "active") {
      return res.json({ state: "unavailable", gcId: gcId });
    }
    return res.json({ state: "found", gcId: row.gc_id, displayName: row.display_name });
  } catch (error) {
    console.error("[private/directory] Error:", error.message || error);
    return res.status(500).json({ error: "Could not search the private directory." });
  }
});

router.post("/private/devices/register", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  const deviceId = String(req.body.device_id || "").trim();
  const deviceType = String(req.body.device_type || "web").trim().toLowerCase();
  const deviceName = cleanDisplayName(req.body.device_name || "Web browser");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(deviceId)) {
    return res.status(400).json({ error: "A valid device UUID is required." });
  }
  if (!["web", "android", "ios"].includes(deviceType)) {
    return res.status(400).json({ error: "Unsupported device type." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Coordinate device registration with administrator account suspension.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [req.authUserId]);
    const identity = await getOrCreatePrivateIdentity(req.authUserId, req.authUser && req.authUser.full_name);
    if (identity.status !== "active") {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Your private identity is unavailable." });
    }
    const result = await client.query(
      "INSERT INTO private_devices(device_id,user_id,device_type,device_name,status,last_seen_at) " +
      "VALUES($1,$2,$3,$4,'active',NOW()) ON CONFLICT(device_id) DO UPDATE " +
      "SET device_type=EXCLUDED.device_type,device_name=EXCLUDED.device_name,status='active',last_seen_at=NOW() " +
      "WHERE private_devices.user_id=EXCLUDED.user_id AND private_devices.status <> 'revoked' " +
      "RETURNING device_id,device_type,device_name,status,last_seen_at",
      [deviceId, req.authUserId, deviceType, deviceName]
    );
    if (!result.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This device ID is unavailable or has been revoked. Register a new device ID." });
    }
    await client.query("COMMIT");
    return res.json({
      deviceId: result.rows[0].device_id,
      deviceType: result.rows[0].device_type,
      deviceName: result.rows[0].device_name,
      status: result.rows[0].status,
      lastSeenAt: result.rows[0].last_seen_at,
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[private/devices/register] Error:", error.message || error);
    return res.status(500).json({ error: "Could not register this device." });
  } finally {
    client.release();
  }
});

router.post("/private/devices/:deviceId/revoke", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_devices SET status='revoked',last_seen_at=NOW() " +
      "WHERE device_id=$1 AND user_id=$2 RETURNING device_id",
      [req.params.deviceId, req.authUserId]
    );
    if (!result.rows.length) return res.status(404).json({ revoked: false });
    return res.json({ revoked: true });
  } catch (error) {
    return res.status(500).json({ revoked: false, error: "Could not revoke device." });
  }
});

router.post("/private/calls", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  expireStaleCalls().catch((error) => console.error("[private/calls] Stale-call cleanup failed:", error.message || error));
  const gcId = normalizeGcId(req.body.callee_gc_id);
  if (!/^GC-\d{8}$/.test(gcId)) return res.status(400).json({ error: "A valid destination GlobalCall ID is required." });
  try {
    const caller = await getOrCreatePrivateIdentity(req.authUserId, req.authUser && req.authUser.full_name);
    if (caller.status !== "active") return res.status(403).json({ error: "Your private identity is unavailable." });

    const receiverResult = await pool.query(
      "SELECT i.user_id,i.gc_id,i.status,d.display_name,d.status AS directory_status " +
      "FROM private_identities i JOIN private_directory d ON d.gc_id=i.gc_id WHERE i.gc_id=$1",
      [gcId]
    );
    const receiver = receiverResult.rows[0];
    if (!receiver || receiver.status !== "active" || receiver.directory_status !== "active") {
      return res.status(404).json({ error: "That GlobalCall ID is unavailable." });
    }
    if (receiver.user_id === req.authUserId) return res.status(400).json({ error: "You cannot call your own GlobalCall ID." });

    const client = await pool.connect();
    let created;
    try {
      await client.query("BEGIN");
      const lockIds = [req.authUserId, receiver.user_id].sort();
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockIds[0]]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockIds[1]]);

      const busy = await client.query(
        "SELECT call_id FROM private_call_sessions WHERE status IN ('ringing','accepted') " +
        "AND (caller_user_id=$1 OR receiver_user_id=$1 OR caller_user_id=$2 OR receiver_user_id=$2) LIMIT 1",
        [req.authUserId, receiver.user_id]
      );
      if (busy.rows.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "One of these users is already on a private call." });
      }

      created = await client.query(
        "INSERT INTO private_call_sessions(caller_user_id,receiver_user_id,status) " +
        "VALUES($1,$2,'ringing') RETURNING call_id,status,created_at",
        [req.authUserId, receiver.user_id]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    return res.status(201).json({
      id: created.rows[0].call_id,
      direction: "outgoing",
      status: created.rows[0].status,
      counterpartGcId: receiver.gc_id,
      counterpartName: receiver.display_name || "GlobalCall user",
      callerGcId: caller.gc_id,
      calleeGcId: receiver.gc_id,
      createdAt: created.rows[0].created_at,
    });
  } catch (error) {
    console.error("[private/calls] Create error:", error.message || error);
    return res.status(500).json({ error: "Could not start the private call." });
  }
});

router.get("/private/calls", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  expireStaleCalls().catch((error) => console.error("[private/calls] Stale-call cleanup failed:", error.message || error));
  const incomingOnly = String(req.query.incoming || "") === "1";
  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 50;
  try {
    const result = await pool.query(
      "SELECT c.call_id,c.caller_user_id,c.receiver_user_id,c.status,c.created_at,c.answered_at,c.ended_at,c.duration_seconds, " +
      "ci.gc_id AS caller_gc_id,ri.gc_id AS receiver_gc_id,cd.display_name AS caller_name,rd.display_name AS receiver_name " +
      "FROM private_call_sessions c " +
      "JOIN private_identities ci ON ci.user_id=c.caller_user_id " +
      "JOIN private_identities ri ON ri.user_id=c.receiver_user_id " +
      "LEFT JOIN private_directory cd ON cd.gc_id=ci.gc_id " +
      "LEFT JOIN private_directory rd ON rd.gc_id=ri.gc_id " +
      "WHERE (c.caller_user_id=$1 OR c.receiver_user_id=$1) " +
      "AND ($2::boolean=FALSE OR (c.receiver_user_id=$1 AND c.status='ringing')) " +
      "ORDER BY c.created_at DESC LIMIT $3",
      [req.authUserId, incomingOnly, limit]
    );
    return res.json({ calls: result.rows.map((row) => callView(row, req.authUserId)) });
  } catch (error) {
    console.error("[private/calls] List error:", error.message || error);
    return res.status(500).json({ error: "Could not load private calls." });
  }
});

router.get("/private/calls/:callId", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const call = await loadCall(req.params.callId);
    if (!call) return res.status(404).json({ error: "Private call not found." });
    if (call.caller_user_id !== req.authUserId && call.receiver_user_id !== req.authUserId) {
      return res.status(403).json({ error: "You are not a participant in this call." });
    }
    return res.json(callView(call, req.authUserId));
  } catch (error) {
    return res.status(500).json({ error: "Could not load private call." });
  }
});

router.post("/private/calls/:callId/accept", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_call_sessions SET status='accepted',answered_at=NOW() " +
      "WHERE call_id=$1 AND receiver_user_id=$2 AND status='ringing' " +
      "AND created_at > NOW() - INTERVAL '45 seconds' RETURNING call_id",
      [req.params.callId, req.authUserId]
    );
    if (!result.rows.length) return res.status(409).json({ accepted: false, error: "This call is no longer available." });
    return res.json({ accepted: true, status: "answered" });
  } catch (error) {
    return res.status(500).json({ accepted: false, error: "Could not accept the call." });
  }
});

router.post("/private/calls/:callId/reject", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_call_sessions SET status='rejected',ended_at=NOW(),ended_by_user_id=$2 " +
      "WHERE call_id=$1 AND receiver_user_id=$2 AND status='ringing' RETURNING call_id",
      [req.params.callId, req.authUserId]
    );
    if (!result.rows.length) return res.status(409).json({ rejected: false, error: "This call is no longer available." });
    return res.json({ rejected: true, status: "rejected" });
  } catch (error) {
    return res.status(500).json({ rejected: false, error: "Could not reject the call." });
  }
});

router.post("/private/calls/:callId/missed", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_call_sessions SET status='missed',ended_at=NOW() " +
      "WHERE call_id=$1 AND caller_user_id=$2 AND status='ringing' " +
      "AND created_at <= NOW() - INTERVAL '45 seconds' RETURNING call_id",
      [req.params.callId, req.authUserId]
    );
    if (!result.rows.length) return res.status(409).json({ missed: false });
    return res.json({ missed: true });
  } catch (error) {
    return res.status(500).json({ missed: false, error: "Could not mark the call missed." });
  }
});

router.post("/private/calls/:callId/end", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_call_sessions SET status='ended',ended_at=NOW(),ended_by_user_id=$2, " +
      "duration_seconds=CASE WHEN answered_at IS NULL THEN 0 ELSE GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-answered_at)))::INTEGER) END " +
      "WHERE call_id=$1 AND (caller_user_id=$2 OR receiver_user_id=$2) " +
      "AND status IN ('ringing','accepted') RETURNING call_id",
      [req.params.callId, req.authUserId]
    );
    if (!result.rows.length) return res.status(409).json({ ended: false, error: "This call is already finished." });
    return res.json({ ended: true });
  } catch (error) {
    return res.status(500).json({ ended: false, error: "Could not end the call." });
  }
});

router.post("/private/calls/:callId/failed", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  try {
    const result = await pool.query(
      "UPDATE private_call_sessions SET status='failed',ended_at=NOW(),ended_by_user_id=$2, " +
      "duration_seconds=CASE WHEN answered_at IS NULL THEN 0 ELSE GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-answered_at)))::INTEGER) END " +
      "WHERE call_id=$1 AND (caller_user_id=$2 OR receiver_user_id=$2) " +
      "AND status IN ('ringing','accepted') RETURNING call_id",
      [req.params.callId, req.authUserId]
    );
    if (!result.rows.length) return res.status(409).json({ failed: false });
    return res.json({ failed: true });
  } catch (error) {
    return res.status(500).json({ failed: false, error: "Could not mark the call failed." });
  }
});

// Administrator device operations. These routes never expose authentication tokens.
// Admin-only, read-only private-call operations queue. Signal payloads are never exposed.
router.get("/private/admin/call-sessions", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 25;
  const parsedPage = Number.parseInt(req.query.page, 10);
  const page = Number.isInteger(parsedPage) ? Math.max(1, Math.min(100000, parsedPage)) : 1;
  const status = String(req.query.status || "").trim().toLowerCase();
  const allowedStatuses = new Set(["ringing", "accepted", "rejected", "missed", "ended", "failed"]);
  const userId = String(req.query.userId || "").trim().slice(0, 160);
  if (status && !allowedStatuses.has(status)) {
    return res.status(400).json({ error: "Invalid private-call status filter." });
  }
  const offset = (page - 1) * limit;
  const values = [];
  const conditions = [];
  if (status) {
    values.push(status);
    conditions.push(`c.status = ${values.length}`);
  }
  if (userId) {
    values.push(userId);
    conditions.push(`(c.caller_user_id = ${values.length} OR c.receiver_user_id = ${values.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  try {
    const queryValues = [...values, limit, offset];
    const [rows, count] = await Promise.all([
      pool.query(
        `SELECT c.call_id, c.caller_user_id, ci.gc_id AS caller_gc_id,
                c.receiver_user_id, ri.gc_id AS receiver_gc_id,
                c.status, c.created_at, c.answered_at, c.ended_at,
                c.duration_seconds, c.ended_by_user_id
         FROM private_call_sessions c
         LEFT JOIN private_identities ci ON ci.user_id = c.caller_user_id
         LEFT JOIN private_identities ri ON ri.user_id = c.receiver_user_id
         ${where}
         ORDER BY c.created_at DESC, c.call_id DESC
         LIMIT ${values.length + 1} OFFSET ${values.length + 2}`,
        queryValues
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM private_call_sessions c
         ${where}`,
        values
      ),
    ]);
    return res.json({
      page,
      limit,
      total: Number(count.rows[0]?.total || 0),
      calls: rows.rows.map((row) => ({
        callId: row.call_id,
        callerUserId: row.caller_user_id,
        callerGlobalCallId: row.caller_gc_id,
        receiverUserId: row.receiver_user_id,
        receiverGlobalCallId: row.receiver_gc_id,
        status: row.status,
        createdAt: row.created_at,
        answeredAt: row.answered_at,
        endedAt: row.ended_at,
        durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
        endedByUserId: row.ended_by_user_id,
      })),
    });
  } catch (error) {
    console.error("[private/admin/call-sessions] Error:", error.message || error);
    return res.status(500).json({ error: "Could not load private call sessions." });
  }
});

router.get("/private/admin/users/:userId/devices", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const userId = String(req.params.userId || "").trim();
  if (!userId || userId.length > 160) {
    return res.status(400).json({ error: "A valid user ID is required." });
  }
  try {
    const result = await pool.query(
      "SELECT d.device_id,d.device_type,d.device_name,d.status,d.created_at,d.last_seen_at " +
      "FROM private_devices d WHERE d.user_id=$1 ORDER BY d.last_seen_at DESC LIMIT 100",
      [userId]
    );
    return res.json({
      userId,
      devices: result.rows.map((row) => ({
        deviceId: row.device_id,
        deviceType: row.device_type,
        deviceName: row.device_name,
        status: row.status,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
      })),
    });
  } catch (error) {
    console.error("[private/admin/devices] List error:", error.message || error);
    return res.status(500).json({ error: "Could not load user devices." });
  }
});

router.post("/private/admin/users/:userId/devices/:deviceId/revoke", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const userId = String(req.params.userId || "").trim();
  if (!userId || userId.length > 160) {
    return res.status(400).json({ revoked: false, error: "A valid user ID is required." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await client.query(
      "UPDATE private_devices SET status='revoked',last_seen_at=NOW() " +
      "WHERE device_id=$1 AND user_id=$2 AND status <> 'revoked' RETURNING device_id",
      [req.params.deviceId, userId]
    );
    if (!result.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ revoked: false, error: "Active device not found for this user." });
    }
    await wallet.recordAdminActivity(client, {
      actorUserId: req.authUserId,
      action: "user.device.revoked",
      resourceType: "private_device",
      resourceId: result.rows[0].device_id,
      targetUserId: userId,
      details: { reason: "administrator_revocation" },
    });
    await client.query("COMMIT");
    return res.json({ revoked: true, deviceId: result.rows[0].device_id, userId });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("[private/admin/devices] Revoke error:", error.message || error);
    return res.status(500).json({ revoked: false, error: "Could not revoke user device." });
  } finally {
    client.release();
  }
});

router.post("/private/admin/identity-status", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const userId = String(req.body.user_id || "").trim();
  const status = String(req.body.status || "").trim().toLowerCase();
  if (!userId || !["active", "suspended", "disabled"].includes(status)) {
    return res.status(400).json({ error: "user_id and a valid identity status are required." });
  }
  const directoryStatus = status === "active" ? "active" : "inactive";
  const voiceStatus = status === "active" ? "active" : "disabled";
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Share the same per-user advisory lock as Twilio call-session creation.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
      const identity = await client.query(
        "UPDATE private_identities SET status=$1,updated_at=NOW() WHERE user_id=$2 RETURNING gc_id",
        [status, userId]
      );
      const gcId = identity.rows[0]?.gc_id || null;
      if (gcId) {
        await client.query(
          "UPDATE private_directory SET status=$1,updated_at=NOW() WHERE gc_id=$2",
          [directoryStatus, gcId]
        );
      }
      await client.query(
        "UPDATE voice_identities SET status=$1 WHERE user_id=$2",
        [voiceStatus, userId]
      );
      if (status !== "active") {
        // Private-device access is blocked by the inactive identity join in
        // device authentication. Preserve each device's own active/revoked
        // state so a failed account-status update can be rolled back safely.
        await client.query(
          "UPDATE private_call_sessions SET status='failed',ended_at=NOW(), " +
          "duration_seconds=CASE WHEN answered_at IS NULL THEN 0 ELSE GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (NOW()-answered_at)))::INTEGER) END " +
          "WHERE status IN ('ringing','accepted') AND (caller_user_id=$1 OR receiver_user_id=$1)",
          [userId]
        );
      }
      await wallet.recordAdminActivity(client, {
        actorUserId: req.authUserId,
        action: "user.private_identity.status_changed",
        resourceType: "private_identity",
        resourceId: gcId,
        targetUserId: userId,
        details: { status },
      });
      await client.query("COMMIT");
      return res.json({ updated: true, userId, status, privateIdentityFound: Boolean(gcId) });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("[private/admin/identity-status] Error:", error.message || error);
    return res.status(500).json({ updated: false, error: "Could not update private identity status." });
  }
});

router.post("/private/signals", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  const callId = String(req.body.call_id || "").trim();
  let kind = String(req.body.kind || "").trim().toLowerCase();
  if (kind === "ice") kind = "ice-candidate";
  const payload = req.body.payload;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId)) {
    return res.status(400).json({ error: "Valid call_id is required." });
  }
  if (!["offer", "answer", "ice-candidate"].includes(kind)) {
    return res.status(400).json({ error: "Unsupported private signal type. Use the call lifecycle endpoints for reject and hangup." });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      Buffer.byteLength(JSON.stringify(payload), "utf8") > 16384) {
    return res.status(400).json({ error: "Signal payload must be a JSON object under 16 KB." });
  }

  expireStaleCalls().catch((error) => console.error("[private/signals] Stale-call cleanup failed:", error.message || error));
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const call = await client.query(
      "SELECT caller_user_id,receiver_user_id,status FROM private_call_sessions WHERE call_id=$1 FOR UPDATE",
      [callId]
    );
    const row = call.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Private call not found." });
    }
    const isCaller = row.caller_user_id === req.authUserId;
    const isReceiver = row.receiver_user_id === req.authUserId;
    if (!isCaller && !isReceiver) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "You are not a participant in this call." });
    }
    if (!["ringing", "accepted"].includes(row.status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This call is no longer accepting signals." });
    }
    if (!isPrivateSignalAllowed({ kind, isCaller, isReceiver, status: row.status })) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "This signal is not allowed from your side or the current call state." });
    }

    const recipientId = isCaller ? row.receiver_user_id : row.caller_user_id;
    const created = await client.query(
      "INSERT INTO private_call_signals(call_id,sender_user_id,recipient_user_id,signal_type,payload) " +
      "VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id,created_at",
      [callId, req.authUserId, recipientId, kind, JSON.stringify(payload)]
    );
    await client.query("COMMIT");
    return res.status(201).json({ id: created.rows[0].id, kind: kind, createdAt: created.rows[0].created_at });
  } catch (error) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("[private/signals] Create error:", error.message || error);
    return res.status(500).json({ error: "Could not send private signal." });
  } finally {
    if (client) client.release();
  }
});

router.get("/private/signals/:callId", async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  const now = Date.now();
  if (now - lastSignalCleanupAt > 60 * 1000) {
    lastSignalCleanupAt = now;
    await pool.query("DELETE FROM private_call_signals WHERE expires_at < NOW() - INTERVAL '1 hour'").catch(() => {});
  }
  const callId = String(req.params.callId || "");
  try {
    const call = await pool.query(
      "SELECT caller_user_id,receiver_user_id FROM private_call_sessions WHERE call_id=$1",
      [callId]
    );
    const row = call.rows[0];
    if (!row) return res.status(404).json({ error: "Private call not found." });
    if (row.caller_user_id !== req.authUserId && row.receiver_user_id !== req.authUserId) {
      return res.status(403).json({ error: "You are not a participant in this call." });
    }
    const signals = await pool.query(
      "SELECT id,sender_user_id,signal_type,payload,created_at FROM private_call_signals " +
      "WHERE call_id=$1 AND expires_at > NOW() ORDER BY created_at ASC LIMIT 200",
      [callId]
    );
    return res.json({
      signals: signals.rows.map((signal) => ({
        id: signal.id,
        kind: signal.signal_type === "ice-candidate" ? "ice" : signal.signal_type,
        fromSelf: signal.sender_user_id === req.authUserId,
        payload: signal.payload,
        createdAt: signal.created_at,
      })),
    });
  } catch (error) {
    console.error("[private/signals] List error:", error.message || error);
    return res.status(500).json({ error: "Could not load private signals." });
  }
});

const iceCredentialsRateLimit = createPostgresRateLimiter({
  pool,
  namespace: "private-ice-credentials",
  windowMs: 15 * 60 * 1000,
  max: 15,
  key: (req) => req.authUserId || req.ip || "unknown",
  message: "Too many ICE credential requests. Try again later.",
});

router.get("/private/ice-servers", iceCredentialsRateLimit, async (req, res) => {
  if (!requireActiveAccount(req, res)) return;
  if (!isTurnRelayEnabled(process.env.PRIVATE_TURN_ENABLED)) {
    return res.status(503).json({ error: "TURN relay is disabled until explicitly enabled for this environment." });
  }

  const accountSid = String(process.env.TWILIO_ACCOUNT_SID || "").trim();
  const apiKey = String(process.env.TWILIO_API_KEY || "").trim();
  const apiSecret = String(process.env.TWILIO_API_SECRET || "").trim();
  if (!accountSid || !apiKey || !apiSecret) {
    return res.status(503).json({ error: "Private-call relay credentials are not configured." });
  }

  try {
    const twilio = require("twilio");
    const client = twilio(apiKey, apiSecret, { accountSid });
    const token = await client.tokens.create({ ttl: 3600 });
    return res.json({
      iceServers: token.iceServers || token.ice_servers,
      ttl: Number(token.ttl || 3600),
    });
  } catch (error) {
    console.error("[private/ice-servers] Error:", error.message || error);
    return res.status(502).json({ error: "Could not obtain private-call relay credentials." });
  }
});

router.ensureReady = () => privateSchemaReady;

module.exports = router;
