const express = require("express");
const { createConfiguredPool } = require("./db-pool");
const { createPostgresRateLimiter } = require("./rate-limiter");
const crypto = require("crypto");
const {
  normalizeNigerianNumber,
  detectNetwork,
  calculateBilledMinutes,
  calculateCost,
  calculateCallReservation,
} = require("./billing-utils");
const {
  isWholeNairaAmount,
  paymentOccurredWithinIntentWindow,
  isSameFundingCredit,
  validateFlutterwaveTransaction,
} = require("./payment-utils");

const router = express.Router();

// ============================================================
// CONFIGURATION
// ============================================================

const DATABASE_URL = process.env.DATABASE_URL;
const BASE44_APP_ID = process.env.BASE44_APP_ID;
const FLW_SECRET_KEY = process.env.FLW_SECRET_KEY;
const TWILIO_ACCOUNT_SID = String(process.env.TWILIO_ACCOUNT_SID || "").trim();
const TWILIO_AUTH_TOKEN = String(process.env.TWILIO_AUTH_TOKEN || "").trim();
const TWILIO_API_KEY = String(process.env.TWILIO_API_KEY || "").trim();
const TWILIO_API_SECRET = String(process.env.TWILIO_API_SECRET || "").trim();
const WALLET_MIGRATION_ENABLED =
  String(process.env.WALLET_MIGRATION_ENABLED || "").trim().toLowerCase() === "true";

if (!DATABASE_URL) {
  console.error("[wallet] DATABASE_URL is missing.");
}

if (!BASE44_APP_ID) {
  console.error("[wallet] BASE44_APP_ID is missing.");
}

if (!FLW_SECRET_KEY) {
  console.error("[wallet] FLW_SECRET_KEY is missing.");
}

// Explicitly request full TLS certificate and hostname verification in production.
// Keep the URL's other connection parameters intact while replacing legacy sslmode.
let secureDatabaseUrl = DATABASE_URL;
if (DATABASE_URL && process.env.NODE_ENV === "production") {
  const parsedDatabaseUrl = new URL(DATABASE_URL);
  parsedDatabaseUrl.searchParams.set("sslmode", "verify-full");
  secureDatabaseUrl = parsedDatabaseUrl.toString();
}

const pool = createConfiguredPool({
  connectionString: secureDatabaseUrl,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: true }
    : false,
});

// ============================================================
// DATABASE SCHEMA
// ============================================================

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wallets (
      user_id       TEXT PRIMARY KEY,
      balance       NUMERIC(12,2) NOT NULL DEFAULT 0,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS payment_intents (
      id                       TEXT PRIMARY KEY,
      user_id                  TEXT NOT NULL,
      amount                   NUMERIC(12,2) NOT NULL,
      tx_ref                   TEXT NOT NULL UNIQUE,
      status                   TEXT NOT NULL DEFAULT 'pending',
      flw_transaction_id       TEXT UNIQUE,
      created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      credited_at              TIMESTAMPTZ,
      expires_at               TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 minutes'),
      reconciliation_attempts  INTEGER NOT NULL DEFAULT 0,
      last_reconciled_at       TIMESTAMPTZ,
      last_reconciliation_error TEXT
    );

    CREATE TABLE IF NOT EXISTS funding_credits (
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL,
      amount              NUMERIC(12,2) NOT NULL,
      tx_ref              TEXT,
      flw_transaction_id  TEXT NOT NULL UNIQUE,
      flw_ref             TEXT,
      status              TEXT NOT NULL DEFAULT 'successful',
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS call_charges (
      id                   TEXT PRIMARY KEY,
      user_id              TEXT NOT NULL,
      call_log_id          TEXT NOT NULL UNIQUE,
      destination_number   TEXT NOT NULL,
      destination_network  TEXT NOT NULL,
      duration_seconds     INTEGER NOT NULL,
      billed_minutes       NUMERIC(8,2) NOT NULL,
      rate_per_minute      NUMERIC(8,2) NOT NULL,
      amount               NUMERIC(12,2) NOT NULL,
      provider             TEXT NOT NULL DEFAULT 'twilio',
      provider_call_id     TEXT,
      status               TEXT NOT NULL DEFAULT 'successful',
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Keep schema upgrades idempotent for both fresh and existing databases.
    ALTER TABLE payment_intents
      ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';
    ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS reconciliation_attempts INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS last_reconciled_at TIMESTAMPTZ;
    ALTER TABLE payment_intents ADD COLUMN IF NOT EXISTS last_reconciliation_error TEXT;
    UPDATE payment_intents SET expires_at = created_at + INTERVAL '30 minutes' WHERE expires_at IS NULL;
    ALTER TABLE payment_intents ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '30 minutes');
    ALTER TABLE payment_intents ALTER COLUMN expires_at SET NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_payment_intents_reconciliation
      ON payment_intents(status, expires_at, last_reconciled_at);
    CREATE INDEX IF NOT EXISTS idx_payment_intents_created_status
      ON payment_intents(created_at DESC, status);

    ALTER TABLE call_charges
      ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';

    CREATE UNIQUE INDEX IF NOT EXISTS ux_call_charges_provider_call_id
      ON call_charges(provider_call_id)
      WHERE provider_call_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS voice_call_sessions (
      call_sid TEXT PRIMARY KEY,
      caller_user_id TEXT NOT NULL,
      receiver_user_id TEXT,
      caller_identity TEXT NOT NULL,
      destination TEXT NOT NULL,
      call_type TEXT NOT NULL CHECK (call_type IN ('internal', 'external')),
      direction TEXT NOT NULL DEFAULT 'outgoing' CHECK (direction IN ('incoming', 'outgoing')),
      status TEXT NOT NULL DEFAULT 'initiated',
      dial_call_sid TEXT,
      dial_status TEXT,
      duration_seconds INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE voice_call_sessions
      ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'outgoing';
    ALTER TABLE voice_call_sessions
      ADD COLUMN IF NOT EXISTS receiver_user_id TEXT;

    CREATE INDEX IF NOT EXISTS idx_voice_call_sessions_created
      ON voice_call_sessions(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_call_charges_created
      ON call_charges(created_at DESC) WHERE status = 'successful';
    CREATE INDEX IF NOT EXISTS idx_funding_credits_created
      ON funding_credits(created_at DESC) WHERE status = 'successful';
    CREATE INDEX IF NOT EXISTS idx_voice_call_sessions_user_created
      ON voice_call_sessions(caller_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_voice_call_sessions_receiver_created
      ON voice_call_sessions(receiver_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS call_billing_sessions (
      id                    TEXT PRIMARY KEY,
      user_id               TEXT NOT NULL,
      destination_number    TEXT NOT NULL,
      destination_network   TEXT NOT NULL,
      rate_per_minute       NUMERIC(8,2) NOT NULL,
      reserved_amount       NUMERIC(12,2) NOT NULL,
      max_duration_seconds  INTEGER NOT NULL,
      status                TEXT NOT NULL DEFAULT 'ready',
      parent_call_sid       TEXT UNIQUE,
      provider_call_id      TEXT UNIQUE,
      duration_seconds      INTEGER,
      billed_minutes        NUMERIC(8,2),
      amount                NUMERIC(12,2),
      created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at            TIMESTAMPTZ NOT NULL,
      charged_at            TIMESTAMPTZ,
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_call_billing_sessions_user_status
      ON call_billing_sessions(user_id, status, expires_at);

    CREATE TABLE IF NOT EXISTS migration_audit (
      user_id              TEXT PRIMARY KEY,
      old_base44_balance   NUMERIC(12,2) NOT NULL,
      migrated_pg_balance  NUMERIC(12,2) NOT NULL DEFAULT 0,
      status               TEXT NOT NULL,
      error_message        TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS admin_activity_audit (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id TEXT NOT NULL,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      target_user_id TEXT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_admin_activity_audit_created
      ON admin_activity_audit(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_admin_activity_audit_actor_created
      ON admin_activity_audit(actor_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_admin_activity_audit_action_created
      ON admin_activity_audit(action, created_at DESC);

    CREATE TABLE IF NOT EXISTS wallet_adjustments (
      id              TEXT PRIMARY KEY,
      adjustment_ref  TEXT NOT NULL UNIQUE,
      user_id         TEXT NOT NULL,
      admin_user_id   TEXT NOT NULL,
      amount          NUMERIC(12,2) NOT NULL,
      reason          TEXT NOT NULL,
      currency        TEXT NOT NULL DEFAULT 'NGN',
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_wallet_adjustments_user_created
      ON wallet_adjustments(user_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_payment_intents_user
      ON payment_intents(user_id);

    CREATE INDEX IF NOT EXISTS idx_payment_intents_tx_ref
      ON payment_intents(tx_ref);

    CREATE INDEX IF NOT EXISTS idx_funding_credits_user
      ON funding_credits(user_id);

    CREATE UNIQUE INDEX IF NOT EXISTS ux_funding_credits_tx_ref
      ON funding_credits(tx_ref)
      WHERE tx_ref IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_call_charges_user
      ON call_charges(user_id);

    CREATE INDEX IF NOT EXISTS idx_migration_audit_status
      ON migration_audit(status);
  `);

  console.log("[wallet] PostgreSQL schema ready");
}

async function recordAdminActivity(
  db,
  { actorUserId, action, resourceType, resourceId = null, targetUserId = null, details = {} }
) {
  if (!actorUserId || !action || !resourceType) {
    throw new Error("Admin audit event is missing required fields.");
  }
  await db.query(
    `INSERT INTO admin_activity_audit
       (actor_user_id, action, resource_type, resource_id, target_user_id, details)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      String(actorUserId),
      String(action).slice(0, 100),
      String(resourceType).slice(0, 100),
      resourceId === null ? null : String(resourceId).slice(0, 160),
      targetUserId === null ? null : String(targetUserId).slice(0, 160),
      JSON.stringify(details && typeof details === "object" ? details : {}),
    ]
  );
}

const schemaReady = initSchema().catch((error) => {
  console.error(
    "[wallet] Schema initialization failed:",
    error
  );

  process.exit(1);
});

// ============================================================
// BASE44 AUTHENTICATION
// ============================================================

let createBase44Client = null;

async function getCreateClient() {
  if (!createBase44Client) {
    const module = await import("@base44/sdk");
    createBase44Client = module.createClient;
  }

  return createBase44Client;
}

async function authMiddleware(req, res, next) {
  await schemaReady;

  const authHeader =
    req.headers.authorization || "";

  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Missing authentication token",
    });
  }

  const token = authHeader
    .slice("Bearer ".length)
    .trim();

  if (!token) {
    return res.status(401).json({
      error: "Invalid authentication token",
    });
  }

  // IMPORTANT:
  // Never trust X-App-Id from the browser.
  // Render uses the server-side environment variable.
  const appId = BASE44_APP_ID;

  if (!appId) {
    return res.status(500).json({
      error: "BASE44_APP_ID is not configured.",
    });
  }

  try {
    const createClient =
      await getCreateClient();

    const base44 = createClient({
      appId,
      token,
      serverUrl: "https://base44.app",
    });

    const user =
      await base44.auth.me();

    if (!user || !user.id) {
      return res.status(401).json({
        error: "Invalid authentication.",
      });
    }
    if (user.account_status === "inactive") {
      return res.status(403).json({
        error: "This account is inactive.",
      });
    }

    // Canonical identity comes ONLY from
    // the validated Base44 token.
    req.authUserId = user.id;
    req.base44Client = base44;
    req.authUser = user;

    return next();
  } catch (error) {
    console.error(
      "[wallet/auth] Token validation failed:",
      error.message
    );

    return res.status(401).json({
      error: "Authentication failed.",
    });
  }
}

// Per-instance abuse protection. The current Render service runs one instance;
// move these counters to a shared store before horizontal scaling.
// All wallet abuse limits use the shared PostgreSQL counter store so limits
// remain consistent across backend instances and process restarts.
let walletRateLimiterSequence = 0;
function createRateLimiter(options) {
  walletRateLimiterSequence += 1;
  return createPostgresRateLimiter({
    pool,
    namespace: `wallet-${walletRateLimiterSequence}`,
    key: (req) => req.ip,
    ...options,
  });
}
// Apply an IP limit before Base44 auth so invalid-token floods are bounded too.
router.use(createRateLimiter({ windowMs: 60 * 1000, max: 120 }));

// All wallet routes require authentication.
router.use(authMiddleware);

// ============================================================
// GET /wallet/public-key
// Returns the Flutterwave PUBLIC key for browser checkout.
// This endpoint is authenticated, but the key itself is not secret.
// The Flutterwave SECRET key is never returned to the browser.
// Render environment variable name: public_key
// ============================================================

router.get(
  "/wallet/public-key",
  async (req, res) => {
    try {
      const publicKey = String(
        process.env.public_key || ""
      ).trim();

      if (!publicKey) {
        return res.status(500).json({
          error: "Flutterwave public key is not configured.",
        });
      }

      if (!publicKey.startsWith("FLWPUBK-")) {
        return res.status(500).json({
          error: "Flutterwave public key configuration is invalid.",
        });
      }

      return res.json({
        public_key: publicKey,
      });
    } catch (error) {
      console.error("[wallet/public-key] Error:", error);
      return res.status(500).json({
        error: "Could not load Flutterwave public key.",
      });
    }
  }
);

// ============================================================
// NIGERIAN NETWORK DETECTION
// ============================================================

// ============================================================
// RATE LOOKUP
// Base44 CallRate is authoritative.
// ============================================================

let ratesCache = null;
let ratesCacheTime = 0;

const RATES_TTL_MS =
  5 * 60 * 1000;

async function getRates(
  base44Client
) {
  const now = Date.now();

  if (
    ratesCache &&
    now - ratesCacheTime <
      RATES_TTL_MS
  ) {
    return ratesCache;
  }

  const rates =
    await base44Client.entities.CallRate.filter(
      {
        country: "Nigeria",
        active: true,
      }
    );

  ratesCache = rates || [];
  ratesCacheTime = now;

  return ratesCache;
}

async function getRateForNetwork(
  base44Client,
  network
) {
  const rates =
    await getRates(base44Client);

  return (
    rates.find(
      (rate) =>
        rate.network === network &&
        rate.active === true
    ) || null
  );
}

// ============================================================
// WALLET HELPER
// ============================================================

async function ensureWallet(
  userId
) {
  await pool.query(
    `
      INSERT INTO wallets (
        user_id,
        balance
      )
      VALUES ($1, 0)
      ON CONFLICT (user_id)
      DO NOTHING
    `,
    [userId]
  );
}

// ============================================================
// GET /wallet/balance
// ============================================================

router.get(
  "/wallet/balance",
  async (req, res) => {
    try {
      await ensureWallet(
        req.authUserId
      );

      const result =
        await pool.query(
          `
            SELECT balance
            FROM wallets
            WHERE user_id = $1
          `,
          [req.authUserId]
        );

      return res.json({
        balance: Number(
          result.rows[0]
            ?.balance || 0
        ),
        currency: "NGN",
      });
    } catch (error) {
      console.error(
        "[wallet/balance] Error:",
        error
      );

      return res.status(500).json({
        error:
          "Could not retrieve wallet balance.",
      });
    }
  }
);


async function applyVerifiedFlutterwaveCredit({ transaction, requestedTransactionId, expectedTxRef, expectedUserId }) {
  const txRef = String(expectedTxRef || transaction?.tx_ref || "").trim();
  if (!txRef) return { ok: false, statusCode: 400, error: "Payment reference is missing." };
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const intentResult = await client.query("SELECT * FROM payment_intents WHERE tx_ref = $1 FOR UPDATE", [txRef]);
    const intent = intentResult.rows[0];
    if (!intent) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 404, error: "Payment intent was not found." };
    }
    if (expectedUserId && intent.user_id !== expectedUserId) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 403, error: "Payment intent owner mismatch." };
    }
    const verification = validateFlutterwaveTransaction(transaction, intent, requestedTransactionId);
    if (!verification.ok) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 400, error: verification.error };
    }
    const verifiedTransactionId = verification.transactionId;
    const amount = verification.amount;

    if (intent.status === "credited") {
      if (String(intent.flw_transaction_id || "") !== verifiedTransactionId) {
        await client.query("ROLLBACK"); transactionOpen = false;
        return { ok: false, statusCode: 409, error: "This intent was already credited by a different transaction." };
      }
      const balanceResult = await client.query("SELECT balance FROM wallets WHERE user_id = $1", [intent.user_id]);
      await client.query("COMMIT"); transactionOpen = false;
      return { ok: true, credited: true, idempotent: true, amount, newBalance: Number(balanceResult.rows[0]?.balance || 0) };
    }
    if (!["pending", "expired"].includes(intent.status)) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 409, error: "This payment intent is not eligible for credit." };
    }

    if (!paymentOccurredWithinIntentWindow(transaction, intent)) {
      const expiresAt = new Date(intent.expires_at).getTime();
      const paymentAt = new Date(transaction.created_at || NaN).getTime();
      if (Number.isFinite(expiresAt) && Date.now() >= expiresAt &&
          (!Number.isFinite(paymentAt) || paymentAt > expiresAt)) {
        await client.query(
          "UPDATE payment_intents SET status = 'review_required', last_reconciled_at = NOW(), last_reconciliation_error = 'provider_success_after_intent_expiry' WHERE id = $1 AND status IN ('pending', 'expired')",
          [intent.id]
        );
        await client.query("COMMIT"); transactionOpen = false;
        return { ok: false, statusCode: 409, reviewRequired: true, error: "Flutterwave reports a payment after the payment intent expired; manual review is required." };
      }
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 409, error: "The provider payment timestamp is missing or outside the payment-intent window." };
    }

    const existingResult = await client.query(
      "SELECT user_id, tx_ref, flw_transaction_id, amount, status FROM funding_credits WHERE flw_transaction_id = $1 FOR UPDATE",
      [verifiedTransactionId]
    );
    const existing = existingResult.rows[0];
    if (existing) {
      if (!isSameFundingCredit(existing, { userId: intent.user_id, txRef: intent.tx_ref, transactionId: verifiedTransactionId, amount })) {
        await client.query("ROLLBACK"); transactionOpen = false;
        return { ok: false, statusCode: 409, error: "This Flutterwave transaction has already been used by another account or payment intent." };
      }
      await client.query(
        "UPDATE payment_intents SET status = 'credited', flw_transaction_id = $1, credited_at = COALESCE(credited_at, NOW()), last_reconciled_at = NOW(), last_reconciliation_error = NULL WHERE id = $2",
        [verifiedTransactionId, intent.id]
      );
      const balanceResult = await client.query("SELECT balance FROM wallets WHERE user_id = $1", [intent.user_id]);
      await client.query("COMMIT"); transactionOpen = false;
      return { ok: true, credited: true, idempotent: true, amount, newBalance: Number(balanceResult.rows[0]?.balance || 0) };
    }

    await client.query("INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING", [intent.user_id]);
    await client.query("SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE", [intent.user_id]);
    const creditId = "cr_" + Date.now() + "_" + crypto.randomBytes(6).toString("hex");
    await client.query(
      "INSERT INTO funding_credits (id, user_id, amount, tx_ref, flw_transaction_id, flw_ref, status) VALUES ($1, $2, $3, $4, $5, $6, 'successful')",
      [creditId, intent.user_id, amount, intent.tx_ref, verifiedTransactionId, transaction.flw_ref || null]
    );
    const balanceUpdate = await client.query(
      "UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE user_id = $2 RETURNING balance",
      [amount, intent.user_id]
    );
    const markResult = await client.query(
      "UPDATE payment_intents SET status = 'credited', flw_transaction_id = $1, credited_at = NOW(), last_reconciled_at = NOW(), last_reconciliation_error = NULL WHERE id = $2 AND status IN ('pending', 'expired')",
      [verifiedTransactionId, intent.id]
    );
    if (markResult.rowCount !== 1) {
      await client.query("ROLLBACK"); transactionOpen = false;
      return { ok: false, statusCode: 409, error: "Payment intent state changed before credit could be committed." };
    }
    await client.query("COMMIT"); transactionOpen = false;
    return { ok: true, credited: true, idempotent: false, amount, newBalance: Number(balanceUpdate.rows[0]?.balance || 0) };
  } catch (error) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => {});
    if (error.code === "23505") {
      const transactionId = String(transaction?.id || requestedTransactionId || "");
      const duplicate = await pool.query(
        "SELECT user_id, tx_ref, flw_transaction_id, amount, status FROM funding_credits WHERE flw_transaction_id = $1",
        [transactionId]
      );
      const existing = duplicate.rows[0];
      const expected = { userId: expectedUserId, txRef, transactionId, amount: Number(transaction?.amount) };
      if (existing && expectedUserId && isSameFundingCredit(existing, expected)) {
        const balance = await pool.query("SELECT balance FROM wallets WHERE user_id = $1", [expectedUserId]);
        return { ok: true, credited: true, idempotent: true, amount: expected.amount, newBalance: Number(balance.rows[0]?.balance || 0) };
      }
      return { ok: false, statusCode: 409, error: "This Flutterwave transaction has already been used." };
    }
    console.error("[wallet/flutterwave-credit] Database error:", error.message || error);
    return { ok: false, statusCode: 500, error: "Could not safely credit the verified payment." };
  } finally {
    client.release();
  }
}

async function fetchFlutterwaveTransactionById(transactionId) {
  if (!FLW_SECRET_KEY) throw new Error("Flutterwave server configuration is missing.");
  if (!/^[1-9]\d*$/.test(String(transactionId || ""))) {
    const error = new Error("Invalid Flutterwave transaction ID."); error.statusCode = 400; throw error;
  }
  const response = await fetch("https://api.flutterwave.com/v3/transactions/" + encodeURIComponent(String(transactionId)) + "/verify", {
    method: "GET",
    headers: { Authorization: "Bearer " + FLW_SECRET_KEY, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.status !== "success") {
    const error = new Error("Flutterwave transaction verification is temporarily unavailable.");
    error.statusCode = response.status >= 500 || response.status === 429 ? 502 : 400; throw error;
  }
  return payload.data;
}

async function fetchFlutterwaveTransactionByReference(txRef) {
  if (!FLW_SECRET_KEY) throw new Error("Flutterwave server configuration is missing.");
  const url = new URL("https://api.flutterwave.com/v3/transactions/verify_by_reference");
  url.searchParams.set("tx_ref", String(txRef));
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: "Bearer " + FLW_SECRET_KEY, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.status !== "success") {
    const providerMessage = String(payload?.message || "").toLowerCase();
    const notFound = response.status === 404 ||
      (response.status === 400 && /not found|no transaction|invalid reference/.test(providerMessage));
    const error = new Error("Flutterwave reference verification is temporarily unavailable.");
    error.statusCode = notFound ? 404 : (response.status >= 500 || response.status === 429 ? 502 : 400);
    throw error;
  }
  return payload.data;
}

async function reconcilePendingFlutterwavePayments({ limit = 50 } = {}) {
  if (!FLW_SECRET_KEY) throw new Error("FLW_SECRET_KEY is not configured for reconciliation.");
  const safeLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 50));
  const lockClient = await pool.connect();
  let lockHeld = false;
  const summary = { scanned: 0, credited: 0, idempotent: 0, expired: 0, reviewRequired: 0, pending: 0, errors: 0 };
  try {
    const lockResult = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [72190619]);
    lockHeld = lockResult.rows[0]?.locked === true;
    if (!lockHeld) return { ...summary, skipped: true, reason: "reconciliation_already_running" };
    // Expire the checkout window, but keep expired intents eligible for provider
    // verification so a payment made before expiry can still be recovered.
    await pool.query(
      "UPDATE payment_intents SET status = 'expired', last_reconciled_at = NULL, last_reconciliation_error = NULL WHERE status = 'pending' AND expires_at <= NOW()"
    );    const intents = await pool.query(
      "SELECT id, user_id, tx_ref, status, expires_at FROM payment_intents WHERE status IN ('pending', 'expired') AND created_at >= NOW() - INTERVAL '48 hours' AND (last_reconciled_at IS NULL OR last_reconciled_at < NOW() - INTERVAL '5 minutes') ORDER BY created_at ASC LIMIT $1",
      [safeLimit]
    );
    summary.scanned = intents.rows.length;
    for (const intent of intents.rows) {
      try {
        const transaction = await fetchFlutterwaveTransactionByReference(intent.tx_ref);
        if (!transaction || transaction.status !== "successful") {          const updated = await pool.query(
            "UPDATE payment_intents SET status = CASE WHEN status = 'pending' AND expires_at <= NOW() THEN 'expired' ELSE status END, reconciliation_attempts = reconciliation_attempts + 1, last_reconciled_at = NOW(), last_reconciliation_error = NULL WHERE id = $1 AND status IN ('pending', 'expired') RETURNING status",
            [intent.id]
          );
          if (updated.rows[0]?.status === "expired") summary.expired += 1;
          else summary.pending += 1;
          continue;
        }
        const result = await applyVerifiedFlutterwaveCredit({
          transaction,
          requestedTransactionId: String(transaction.id || ""),
          expectedTxRef: intent.tx_ref,
          expectedUserId: intent.user_id,
        });
        if (result.ok) {
          if (result.idempotent) summary.idempotent += 1;
          else summary.credited += 1;
        } else if (result.reviewRequired) {
          summary.reviewRequired += 1;
        } else {
          if (Number(result.statusCode) >= 500) summary.errors += 1;
          else summary.reviewRequired += 1;
          await pool.query(
            "UPDATE payment_intents SET status = CASE WHEN $3 THEN 'review_required' ELSE status END, reconciliation_attempts = reconciliation_attempts + 1, last_reconciled_at = NOW(), last_reconciliation_error = $2 WHERE id = $1 AND status IN ('pending', 'expired')",
            [intent.id, String(result.error || "verification_mismatch").slice(0, 240), Number(result.statusCode) < 500]
          );
        }
      } catch (error) {
        const isNotFound = Number(error.statusCode) === 404;
        const updated = await pool.query(
          "UPDATE payment_intents SET status = CASE WHEN status = 'pending' AND expires_at <= NOW() AND $2 THEN 'expired' ELSE status END, reconciliation_attempts = reconciliation_attempts + 1, last_reconciled_at = NOW(), last_reconciliation_error = $3 WHERE id = $1 AND status IN ('pending', 'expired') RETURNING status",
          [intent.id, isNotFound, String(error.statusCode || "provider_error").slice(0, 80)]
        );
        if (updated.rows[0]?.status === "expired") summary.expired += 1;
        else summary.errors += 1;
      }
    }
    return summary;
  } finally {
    if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [72190619]).catch(() => {});
    lockClient.release();
  }
}

// ============================================================
// POST /wallet/intent
//
// Server creates the payment reference.
// Browser cannot choose the tx_ref.
// ============================================================

router.post(
  "/wallet/intent",
  createRateLimiter({ windowMs: 10 * 60 * 1000, max: 5, key: (req) => req.authUserId || req.ip, message: "Too many funding attempts. Please wait before trying again." }),
  async (req, res) => {
    const amount =
      Number(req.body.amount);

    const userId =
      req.authUserId;

    if (!isWholeNairaAmount(req.body.amount)) {
      return res.status(400).json({
        error: "Wallet funding must be a whole NGN amount between ₦100 and ₦1,000,000.",
      });
    }

    const intentId =
      "pi_" +
      Date.now() +
      "_" +
      Math.random()
        .toString(36)
        .slice(2, 10);

    const txRef =
      `GCWALLET-${userId.slice(
        0,
        8
      )}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 10)}`;

    try {
      await pool.query(
        `
          INSERT INTO payment_intents (
            id,
            user_id,
            amount,
            tx_ref,
            status
          )
          VALUES (
            $1,
            $2,
            $3,
            $4,
            'pending'
          )
        `,
        [
          intentId,
          userId,
          amount,
          txRef,
        ]
      );

      return res.json({
        intent_id: intentId,
        tx_ref: txRef,
        amount,
        currency: "NGN",
      });
    } catch (error) {
      console.error(
        "[wallet/intent] Error:",
        error
      );

      return res.status(500).json({
        error:
          "Could not create payment intent.",
      });
    }
  }
);

// ============================================================
// POST /wallet/credit
//
// Secure Flutterwave credit.
// - Flutterwave is verified before DB work.
// - Payment intent is locked inside a DB transaction.
// - Wallet is locked inside the same transaction.
// - Unique transaction constraints prevent replay/double-credit.
// ============================================================

router.post(
  "/wallet/credit",
  createRateLimiter({ windowMs: 10 * 60 * 1000, max: 10, key: (req) => req.authUserId || req.ip, message: "Too many payment verification attempts. Please wait before trying again." }),
  async (req, res) => {
    const { tx_ref, transaction_id, flw_ref } = req.body;
    const userId = req.authUserId;

    if (!tx_ref || !transaction_id) {
      return res.status(400).json({
        error: "tx_ref and transaction_id are required.",
      });
    }
    if (!/^[1-9]\d*$/.test(String(transaction_id))) {
      return res.status(400).json({
        error: "A valid Flutterwave transaction ID is required.",
      });
    }

    if (!FLW_SECRET_KEY) {
      return res.status(500).json({
        error: "Flutterwave server configuration is missing.",
      });
    }

    // Confirm the caller owns a real payment intent before using the provider
    // secret to query a transaction. The intent is locked and rechecked after
    // Flutterwave verification to protect against concurrent credit attempts.
    try {
      const preflight = await pool.query(
        "SELECT user_id,status FROM payment_intents WHERE tx_ref=$1",
        [String(tx_ref)]
      );
      const intent = preflight.rows[0];
      if (!intent || intent.user_id !== userId) {
        return res.status(404).json({
          credited: false,
          error: "Payment intent was not found for this account.",
        });
      }
      if (!["pending", "expired", "credited"].includes(intent.status)) {
        return res.status(409).json({
          credited: false,
          error: "This payment intent is not eligible for verification.",
        });
      }
    } catch (error) {
      console.error("[wallet/credit] Payment intent preflight failed:", error.message || error);
      return res.status(500).json({
        credited: false,
        error: "Could not verify the payment intent.",
      });
    }

    let transaction;

    // Verify with Flutterwave BEFORE opening a DB transaction.
    try {
      const verifyResponse = await fetch(
        `https://api.flutterwave.com/v3/transactions/${encodeURIComponent(
          String(transaction_id)
        )}/verify`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${FLW_SECRET_KEY}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(10000),
        }
      );

      const verifyData = await verifyResponse.json();

      if (!verifyResponse.ok || verifyData.status !== "success") {
        console.error(
          "[wallet/credit] Flutterwave verification failed:",
          verifyData.message
        );
        return res.status(400).json({
          credited: false,
          error: "Flutterwave did not confirm this payment.",
        });
      }

      transaction = verifyData.data;
      if (!transaction || transaction.status !== "successful") {
        return res.status(400).json({
          credited: false,
          error: "Flutterwave transaction is not successful.",
        });
      }
    } catch (error) {
      console.error("[wallet/credit] Flutterwave verification error:", error);
      return res.status(502).json({
        credited: false,
        error: "Could not verify the Flutterwave payment.",
      });
    }

    const result = await applyVerifiedFlutterwaveCredit({
      transaction,
      requestedTransactionId: String(transaction_id),
      expectedTxRef: String(tx_ref),
      expectedUserId: userId,
    });
    if (!result.ok) {
      return res.status(result.statusCode || 500).json({
        credited: false,
        reviewRequired: result.reviewRequired === true,
        error: result.error,
      });
    }
    return res.json({
      credited: true,
      idempotent: result.idempotent === true,
      amount: result.amount,
      newBalance: result.newBalance,
    });
  }
);

// ============================================================
// POST /wallet/precall
// ============================================================

router.post(
  "/wallet/precall",
  createRateLimiter({
    windowMs: 60 * 1000,
    max: 30,
    key: (req) => req.authUserId || req.ip,
    message: "Too many call reservation requests. Please wait before trying again.",
  }),
  async (req, res) => {
    try {
      const {
        destination_number,
      } = req.body;

      if (!destination_number) {
        return res.status(400).json({
          error:
            "destination_number is required.",
        });
      }

      const normalizedDestination = normalizeNigerianNumber(destination_number);
      if (!normalizedDestination) {
        return res.status(400).json({
          error: "A valid Nigerian destination number is required.",
        });
      }

      const network = detectNetwork(normalizedDestination);

      const rate =
        await getRateForNetwork(
          req.base44Client,
          network
        );

      if (!rate || !Number.isFinite(Number(rate.rate_per_minute)) || Number(rate.rate_per_minute) <= 0) {
        return res.json({
          canCall: false,
          reason:
            `No rate configured for ${network}.`,
          requiredBalance: 0,
          network,
          ratePerMinute: 0,
        });
      }

      await ensureWallet(
        req.authUserId
      );

      const ratePerMinute = Number(Number(rate.rate_per_minute).toFixed(2));
      const client = await pool.connect();
      let callSessionId;
      let availableBalance;
      let maxDurationSeconds;
      try {
        await client.query("BEGIN");
        const walletResult = await client.query(
          "SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE",
          [req.authUserId]
        );
        const reservationResult = await client.query(
          `SELECT COALESCE(SUM(reserved_amount), 0) AS reserved_amount
           FROM call_billing_sessions
           WHERE user_id = $1
             AND status IN ('ready', 'initiated', 'billing_review')
             AND expires_at > NOW()`,
          [req.authUserId]
        );

        const balance = Number(walletResult.rows[0]?.balance || 0);
        const reservedAmount = Number(reservationResult.rows[0]?.reserved_amount || 0);
        availableBalance = Math.max(0, balance - reservedAmount);
        const reservation = calculateCallReservation(availableBalance, ratePerMinute);

        if (!reservation) {
          await client.query("ROLLBACK");
          return res.json({
            canCall: false,
            reason: "Insufficient available balance. An active call may have reserved funds.",
            requiredBalance: ratePerMinute,
            availableBalance,
            network,
            ratePerMinute,
          });
        }

        // Reserve whole-minute capacity under a wallet row lock so concurrent
        // pre-call requests cannot reserve the same funds twice.
        maxDurationSeconds = reservation.maxDurationSeconds;
        const reservedForCall = reservation.reservedAmount;
        callSessionId = crypto.randomUUID();

        await client.query(
          `INSERT INTO call_billing_sessions (
             id, user_id, destination_number, destination_network,
             rate_per_minute, reserved_amount, max_duration_seconds,
             status, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ready', NOW() + INTERVAL '5 minutes')`,
          [
            callSessionId,
            req.authUserId,
            normalizedDestination,
            network,
            ratePerMinute,
            reservedForCall,
            maxDurationSeconds,
          ]
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.release();
      }

      return res.json({
        canCall: true,
        requiredBalance: ratePerMinute,
        availableBalance,
        network,
        ratePerMinute,
        callSessionId,
        maxDurationSeconds,
      });
    } catch (error) {
      console.error(
        "[wallet/precall] Error:",
        error
      );

      return res.status(500).json({
        error:
          "Could not check wallet balance.",
      });
    }
  }
);

// Cancel an unused pre-call reservation if the browser cannot start dialing.
router.post(
  "/wallet/cancel-call-session",
  createRateLimiter({
    windowMs: 60 * 1000,
    max: 30,
    key: (req) => req.authUserId || req.ip,
    message: "Too many reservation cancellation requests.",
  }),
  async (req, res) => {
    const callSessionId = String(req.body.call_session_id || "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(callSessionId)) {
      return res.status(400).json({ cancelled: false, error: "Valid call_session_id is required." });
    }
    try {
      const result = await pool.query(
        `UPDATE call_billing_sessions
         SET status = 'cancelled', updated_at = NOW()
         WHERE id = $1 AND user_id = $2 AND status = 'ready'
         RETURNING id`,
        [callSessionId, req.authUserId]
      );
      return res.json({ cancelled: result.rowCount === 1 });
    } catch (error) {
      console.error("[wallet/cancel-call-session] Error:", error.message || error);
      return res.status(500).json({ cancelled: false, error: "Could not release call reservation." });
    }
  }
);

// ============================================================
// POST /wallet/charge
//
// Authoritative Twilio billing.
// The browser supplies only the CallLog ID and parent CallSid.
// The backend verifies ownership, retrieves the Twilio parent + dial leg,
// and prices the completed PSTN leg using Twilio's duration.
// ============================================================

function getTwilioClient() {
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN) {
    throw new Error("Twilio REST credentials are not configured.");
  }
  const twilio = require("twilio");
  return twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
}

async function getVerifiedPstnCall({ providerCallId, user, destinationNumber }) {
  if (!/^CA[0-9a-fA-F]{32}$/.test(String(providerCallId || ""))) {
    const error = new Error("Invalid Twilio CallSid.");
    error.statusCode = 400;
    throw error;
  }

  const client = getTwilioClient();
  const parent = await client.calls(providerCallId).fetch();

  // The parent call must have originated from this authenticated user's
  // Twilio Voice SDK identity. This prevents charging against another user's
  // CallSid even if a caller obtains or guesses one.
  const parentFrom = String(parent.from || "");
  const parentIdentity = parentFrom.startsWith("client:")
    ? parentFrom.slice("client:".length)
    : "";
  const allowedIdentities = new Set(
    [user.id, user.globalcall_number, user.extension, user.username, user.email]
      .filter(Boolean)
      .map((value) => String(value).trim())
  );

  if (!parentIdentity || !allowedIdentities.has(parentIdentity)) {
    const error = new Error("Twilio call does not belong to the authenticated account.");
    error.statusCode = 403;
    throw error;
  }

  if (parent.status !== "completed") {
    const error = new Error("Twilio has not marked this call as completed yet.");
    error.statusCode = 409;
    throw error;
  }

  // For a TwiML <Dial> call, the Voice SDK CallSid identifies the parent leg.
  // The child leg contains the actual PSTN destination and billable duration.
  const childCalls = await client.calls.list({
    parentCallSid: providerCallId,
    limit: 50,
  });

  const matchingLegs = childCalls.filter((call) =>
    call.parentCallSid === providerCallId &&
    call.status === "completed" &&
    normalizeNigerianNumber(call.to) === destinationNumber
  );

  if (matchingLegs.length === 0) {
    const error = new Error("No completed Twilio PSTN call leg matches this destination.");
    error.statusCode = 409;
    throw error;
  }

  // A single TwiML Dial normally creates one matching child. If Twilio returns
  // more than one, choose the latest completed leg rather than summing retries.
  matchingLegs.sort((a, b) =>
    new Date(b.dateUpdated || b.dateCreated).getTime() -
    new Date(a.dateUpdated || a.dateCreated).getTime()
  );

  const dialLeg = matchingLegs[0];
  const duration = Number(dialLeg.duration);

  if (!Number.isInteger(duration) || duration <= 0) {
    const error = new Error("Twilio did not return a positive completed-call duration.");
    error.statusCode = 422;
    throw error;
  }

  return {
    durationSeconds: duration,
    providerCallId: dialLeg.sid,
  };
}

async function bindCallBillingSession({ callSessionId, userId, destinationNumber, parentCallSid }) {
  await schemaReady;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(callSessionId || "")) ||
    !/^CA[0-9a-fA-F]{32}$/.test(String(parentCallSid || ""))
  ) {
    const error = new Error("Invalid call billing session context.");
    error.statusCode = 400;
    throw error;
  }
  const normalized = normalizeNigerianNumber(destinationNumber);
  if (!normalized) {
    const error = new Error("Invalid Nigerian destination number.");
    error.statusCode = 400;
    throw error;
  }
  const result = await pool.query(
    `UPDATE call_billing_sessions
     SET parent_call_sid = $1,
         status = 'initiated',
         expires_at = NOW() + (max_duration_seconds * INTERVAL '1 second') + INTERVAL '2 minutes',
         updated_at = NOW()
     WHERE id = $2 AND user_id = $3 AND destination_number = $4
       AND expires_at > NOW()
       AND (status = 'ready' OR (status = 'initiated' AND parent_call_sid = $1))
     RETURNING max_duration_seconds`,
    [parentCallSid, callSessionId, userId, normalized]
  );
  if (result.rows.length !== 1) {
    const error = new Error("Call billing session is invalid, expired, or belongs to another account.");
    error.statusCode = 409;
    throw error;
  }
  return { maxDurationSeconds: Number(result.rows[0].max_duration_seconds) };
}

async function bindLatestCallBillingSession({ userId, destinationNumber, parentCallSid }) {
  await schemaReady;
  const normalized = normalizeNigerianNumber(destinationNumber);
  if (!normalized) return null;
  const result = await pool.query(
    `SELECT id
     FROM call_billing_sessions
     WHERE user_id = $1 AND destination_number = $2
       AND status = 'ready' AND expires_at > NOW()
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId, normalized]
  );
  if (!result.rows[0]) return null;
  return bindCallBillingSession({
    callSessionId: result.rows[0].id,
    userId,
    destinationNumber: normalized,
    parentCallSid,
  });
}

async function chargeCallSessionFromTwilio({ parentCallSid, dialCallSid, dialStatus }) {
  await schemaReady;
  const sessionResult = await pool.query(
    "SELECT * FROM call_billing_sessions WHERE parent_call_sid = $1",
    [parentCallSid]
  );
  const session = sessionResult.rows[0];
  if (!session) return { charged: false, reason: "No pre-call billing session was attached." };
  if (session.status === "charged") {
    return {
      charged: true,
      idempotent: true,
      cost: Number(session.amount || 0),
      billedMinutes: Number(session.billed_minutes || 0),
    };
  }

  if (dialStatus !== "completed" || !dialCallSid) {
    await pool.query(
      `UPDATE call_billing_sessions
       SET status = 'not_billable', updated_at = NOW()
       WHERE id = $1 AND status <> 'charged'`,
      [session.id]
    );
    return { charged: false, reason: "The call did not complete." };
  }

  try {
    // Never bill from the callback's duration field alone. Re-fetch the parent
    // and completed PSTN child leg from Twilio REST before touching the wallet.
    const verifiedCall = await getVerifiedPstnCall({
      providerCallId: parentCallSid,
      user: { id: session.user_id },
      destinationNumber: session.destination_number,
    });
    if (verifiedCall.providerCallId !== dialCallSid) {
      throw new Error("Twilio callback child CallSid does not match the verified PSTN leg.");
    }

    const billedMinutes = calculateBilledMinutes(verifiedCall.durationSeconds);
    const ratePerMinute = Number(session.rate_per_minute);
    const cost = calculateCost(billedMinutes, ratePerMinute);
    if (billedMinutes <= 0 || cost <= 0) {
      throw new Error("Twilio did not provide a chargeable call duration.");
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        "SELECT * FROM call_billing_sessions WHERE id = $1 FOR UPDATE",
        [session.id]
      );
      const currentSession = locked.rows[0];
      if (!currentSession) {
        await client.query("ROLLBACK");
        return { charged: false, reason: "Call billing session no longer exists." };
      }
      if (currentSession.status === "charged") {
        await client.query("ROLLBACK");
        return {
          charged: true,
          idempotent: true,
          cost: Number(currentSession.amount || cost),
          billedMinutes: Number(currentSession.billed_minutes || billedMinutes),
        };
      }

      const existingCharge = await client.query(
        "SELECT user_id, amount, billed_minutes FROM call_charges WHERE provider_call_id = $1",
        [verifiedCall.providerCallId]
      );
      if (existingCharge.rows.length > 0) {
        const existing = existingCharge.rows[0];
        if (existing.user_id !== session.user_id) {
          await client.query("ROLLBACK");
          return { charged: false, reason: "Twilio child call is already charged to another account." };
        }
        await client.query(
          `UPDATE call_billing_sessions
           SET status = 'charged', provider_call_id = $2,
               duration_seconds = $3, billed_minutes = $4,
               amount = $5, charged_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [session.id, verifiedCall.providerCallId, verifiedCall.durationSeconds,
            Number(existing.billed_minutes), Number(existing.amount)]
        );
        await client.query("COMMIT");
        return {
          charged: true,
          idempotent: true,
          cost: Number(existing.amount),
          billedMinutes: Number(existing.billed_minutes),
        };
      }

      await client.query(
        "INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING",
        [session.user_id]
      );
      const deduct = await client.query(
        `UPDATE wallets
         SET balance = balance - $1, updated_at = NOW()
         WHERE user_id = $2
           AND balance >= $1 + COALESCE((
             SELECT SUM(reserved_amount)             FROM call_billing_sessions
             WHERE user_id = $2
               AND status IN ('ready', 'initiated', 'billing_review')
               AND expires_at > NOW()
               AND parent_call_sid IS DISTINCT FROM $3
           ), 0)`,
        [cost, session.user_id, parentCallSid]
      );
      if (deduct.rowCount !== 1) {        await client.query(
          `UPDATE call_billing_sessions
           SET status = 'billing_review', duration_seconds = $2,
               billed_minutes = $3, amount = $4, provider_call_id = $5,
               updated_at = NOW()
           WHERE id = $1`,
          [session.id, verifiedCall.durationSeconds, billedMinutes, cost, verifiedCall.providerCallId]
        );
        await client.query("COMMIT");
        return {
          charged: false,
          reviewRequired: true,
          reason: "Available balance changed before the call charge could be committed.",
          cost,
        };
      }

      await client.query(
        `INSERT INTO call_charges (
           id, user_id, call_log_id, destination_number,
           destination_network, duration_seconds, billed_minutes,
           rate_per_minute, amount, provider, provider_call_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'twilio', $10)`,
        [
          "chg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10),
          session.user_id,
          `auto:${session.id}`,
          session.destination_number,
          session.destination_network,
          verifiedCall.durationSeconds,
          billedMinutes,
          ratePerMinute,
          cost,
          verifiedCall.providerCallId,
        ]
      );
      await client.query(
        `UPDATE call_billing_sessions
         SET status = 'charged', provider_call_id = $2,
             duration_seconds = $3, billed_minutes = $4,
             amount = $5, charged_at = NOW(), updated_at = NOW()
         WHERE id = $1`,        [session.id, verifiedCall.providerCallId, verifiedCall.durationSeconds,
          billedMinutes, cost]
      );
      await client.query("COMMIT");
      return {
        charged: true,
        cost,
        billedMinutes,
        durationSeconds: verifiedCall.durationSeconds,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if (error.code === "23505") {
        const existing = await pool.query(
          "SELECT user_id, amount, billed_minutes FROM call_charges WHERE provider_call_id = $1",
          [verifiedCall.providerCallId]
        );
        const row = existing.rows[0];
        if (row && row.user_id === session.user_id) {
          await pool.query(
            `UPDATE call_billing_sessions
             SET status = 'charged', provider_call_id = $2,
                 duration_seconds = $3, billed_minutes = $4,
                 amount = $5, charged_at = NOW(), updated_at = NOW()
             WHERE id = $1`,
            [session.id, verifiedCall.providerCallId, verifiedCall.durationSeconds,
              Number(row.billed_minutes), Number(row.amount)]
          );
          return {
            charged: true,
            idempotent: true,
            cost: Number(row.amount),
            billedMinutes: Number(row.billed_minutes),
          };
        }
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("[wallet/call-session] automatic billing review:", error.message || error);
    await pool.query(
      `UPDATE call_billing_sessions
       SET status = 'billing_review', updated_at = NOW()
       WHERE id = $1 AND status <> 'charged'`,
      [session.id]
    ).catch(() => {});
    return {
      charged: false,
      reviewRequired: true,
      reason: "Automatic billing could not verify or commit this call; it was flagged for review.",
    };
  }
}

router.post(
  "/wallet/charge",
  async (req, res) => {
    const { call_log_id, provider_call_id } = req.body;
    const userId = req.authUserId;

    if (!call_log_id || !provider_call_id) {
      return res.status(400).json({
        charged: false,
        error: "call_log_id and provider_call_id are required.",
      });
    }

    try {
      // Idempotency check first. A call_log_id must never reveal another
      // account's charge or be reused to claim another user's billing result.
      const existing = await pool.query(
        `SELECT *
         FROM call_charges
         WHERE call_log_id = $1`,
        [String(call_log_id)]
      );

      if (existing.rows.length > 0) {
        const charge = existing.rows[0];
        if (charge.user_id !== userId) {
          return res.status(403).json({
            charged: false,
            error: "Call charge does not belong to this account.",
          });
        }

        return res.json({
          charged: true,
          idempotent: true,
          cost: Number(charge.amount),
          billedMinutes: Number(charge.billed_minutes),
          ratePerMinute: Number(charge.rate_per_minute),
          network: charge.destination_network,
        });
      }

      // Read the CallLog using the authenticated Base44 session. Do not trust
      // the browser's destination, duration, owner, or call type.
      const callLog = await req.base44Client.entities.CallLog.get(String(call_log_id));

      if (!callLog || callLog.user_id !== userId) {
        return res.status(403).json({
          charged: false,
          error: "Call log does not belong to this account.",
        });
      }

      if (
        callLog.call_type !== "external" ||
        callLog.direction !== "outgoing" ||
        callLog.call_status !== "completed" ||
        callLog.status !== "completed" ||
        String(callLog.provider_call_id || "") !== String(provider_call_id)
      ) {
        return res.status(400).json({
          charged: false,
          error: "Call log is not a completed, eligible outgoing Twilio call.",
        });
      }

      const destinationNumber = normalizeNigerianNumber(
        callLog.destination_number || callLog.phone_number
      );

      if (!destinationNumber) {
        return res.status(400).json({
          charged: false,
          error: "Call log does not contain a valid Nigerian destination number.",
        });
      }

      // Duration and billable child CallSid come only from Twilio REST.
      const verifiedCall = await getVerifiedPstnCall({
        providerCallId: String(provider_call_id),
        user: req.authUser,
        destinationNumber,
      });
      // A Twilio PSTN child leg may only be charged once, even if duplicate CallLogs are created.
      const existingProviderCharge = await pool.query(
        'SELECT * FROM call_charges WHERE provider_call_id = $1',
        [verifiedCall.providerCallId]
      );
      if (existingProviderCharge.rows.length > 0) {
        const charge = existingProviderCharge.rows[0];
        if (charge.user_id !== userId) {
          return res.status(403).json({ charged: false, error: 'Twilio call charge does not belong to this account.' });
        }
        return res.json({
          charged: true, idempotent: true, cost: Number(charge.amount),
          billedMinutes: Number(charge.billed_minutes),
          ratePerMinute: Number(charge.rate_per_minute),
          network: charge.destination_network,
          durationSeconds: Number(charge.duration_seconds),
        });
      }

      const duration = verifiedCall.durationSeconds;

      const sessionRateResult = await pool.query(
        `SELECT destination_network, rate_per_minute
         FROM call_billing_sessions
         WHERE parent_call_sid = $1
           AND user_id = $2
           AND destination_number = $3
         LIMIT 1`,
        [String(provider_call_id), userId, destinationNumber]
      );

      let network;
      let ratePerMinute;
      if (sessionRateResult.rows.length > 0) {
        // Use the server-side rate snapshot taken before dialing so an admin
        // rate change during a call cannot alter the agreed charge.
        network = sessionRateResult.rows[0].destination_network;
        ratePerMinute = Number(sessionRateResult.rows[0].rate_per_minute);
      } else {
        network = detectNetwork(destinationNumber);
        const rate = await getRateForNetwork(req.base44Client, network);
        if (!rate || !Number.isFinite(Number(rate.rate_per_minute)) || Number(rate.rate_per_minute) <= 0) {
          return res.status(400).json({
            charged: false,
            error: `No rate configured for ${network}.`,
          });
        }
        ratePerMinute = Number(Number(rate.rate_per_minute).toFixed(2));
      }
      const billedMinutes = calculateBilledMinutes(duration);
      const cost = calculateCost(billedMinutes, ratePerMinute);

      if (billedMinutes <= 0 || cost <= 0) {
        return res.json({
          charged: false,
          cost: 0,
          reason: "No chargeable duration.",
        });
      }

      const chargeId =
        "chg_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10);
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        await client.query(
          `INSERT INTO wallets (user_id, balance)
           VALUES ($1, 0)
           ON CONFLICT (user_id) DO NOTHING`,
          [userId]
        );

        const deductResult = await client.query(
          `UPDATE wallets
           SET balance = balance - $1, updated_at = NOW()
           WHERE user_id = $2
             AND balance >= $1 + COALESCE((
               SELECT SUM(reserved_amount)
               FROM call_billing_sessions
               WHERE user_id = $2
                 AND status IN ('ready', 'initiated', 'billing_review')
                 AND expires_at > NOW()
                 AND parent_call_sid IS DISTINCT FROM $3
             ), 0)`,
          [cost, userId, String(provider_call_id)]
        );

        if (deductResult.rowCount !== 1) {
          await client.query("ROLLBACK");
          return res.json({
            charged: false,
            reason: "Insufficient balance.",
            cost,
            network,
            ratePerMinute,
          });
        }

        await client.query(
          `INSERT INTO call_charges (
             id, user_id, call_log_id, destination_number,
             destination_network, duration_seconds, billed_minutes,
             rate_per_minute, amount, provider, provider_call_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            chargeId,
            userId,
            String(call_log_id),
            destinationNumber,
            network,
            duration,
            billedMinutes,
            ratePerMinute,
            cost,
            "twilio",
            verifiedCall.providerCallId,
          ]
        );

        await client.query(
          `UPDATE call_billing_sessions
           SET status = 'charged', provider_call_id = $2,
               duration_seconds = $3, billed_minutes = $4,
               amount = $5, charged_at = NOW(), updated_at = NOW()
           WHERE parent_call_sid = $1 AND user_id = $6
             AND status IN ('ready', 'initiated')`,
          [String(provider_call_id), verifiedCall.providerCallId, duration,
            billedMinutes, cost, userId]
        );

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");

        if (error.code === "23505") {
          const existingAfterRace = await pool.query(
            'SELECT * FROM call_charges WHERE call_log_id = $1 OR provider_call_id = $2 ORDER BY CASE WHEN call_log_id = $1 THEN 0 ELSE 1 END LIMIT 1',
            [String(call_log_id), verifiedCall.providerCallId]
          );

          if (existingAfterRace.rows.length > 0) {
            const charge = existingAfterRace.rows[0];
            if (charge.user_id !== userId) {
              return res.status(403).json({
                charged: false,
                error: "Call charge does not belong to this account.",
              });
            }
            return res.json({
              charged: true,
              idempotent: true,
              cost: Number(charge.amount),
              billedMinutes: Number(charge.billed_minutes),
              ratePerMinute: Number(charge.rate_per_minute),
              network: charge.destination_network,
            });
          }
        }

        throw error;
      } finally {
        client.release();
      }

      const balanceResult = await pool.query(
        `SELECT balance FROM wallets WHERE user_id = $1`,
        [userId]
      );

      return res.json({
        charged: true,
        cost,
        newBalance: Number(balanceResult.rows[0]?.balance || 0),
        billedMinutes,
        ratePerMinute,
        network,
        durationSeconds: duration,
      });
    } catch (error) {
      const statusCode = Number(error.statusCode) || 500;
      console.error("[wallet/charge] Error:", error.message || error);
      return res.status(statusCode).json({
        charged: false,
        error: statusCode >= 500
          ? "Could not verify and charge the completed call."
          : error.message,
      });
    }
  }
);

// ============================================================
// GET /wallet/transactions
// Returns the authenticated user's authoritative Neon history:
// funding credits + call charges.
// ============================================================

router.get(
  "/wallet/transactions",
  async (req, res) => {
    try {
      const limit = Math.min(
        Math.max(parseInt(req.query.limit, 10) || 50, 1),
        200
      );

      const creditsResult = await pool.query(
        `SELECT
           id,
           amount,
           status,
           flw_ref,
           flw_transaction_id,
           tx_ref,
           created_at
         FROM funding_credits
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [req.authUserId, limit]
      );

      const chargesResult = await pool.query(
        `SELECT
           id,
           amount,
           status,
           destination_number,
           destination_network,
           duration_seconds,
           billed_minutes,
           rate_per_minute,
           call_log_id,
           provider_call_id,
           created_at
         FROM call_charges
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [req.authUserId, limit]
      );

      const adjustmentsResult = await pool.query(
        `SELECT id, amount, reason, admin_user_id, adjustment_ref, currency, created_at
         FROM wallet_adjustments
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [req.authUserId, limit]
      );

      const transactions = [
        ...adjustmentsResult.rows.map((adjustment) => ({
          id: `adjustment-${adjustment.id}`,
          type: "admin_adjustment",
          amount: Number(adjustment.amount),
          currency: adjustment.currency || "NGN",
          status: "successful",
          description: adjustment.reason,
          payment_method: "Admin adjustment",
          adjustment_ref: adjustment.adjustment_ref,
          created_at: adjustment.created_at,
        })),
        ...creditsResult.rows.map((credit) => ({
          id: `funding-${credit.id}`,
          type: "funding",
          amount: Number(credit.amount),
          currency: "NGN",
          status: credit.status,
          description: "Wallet funding",
          payment_method: "Flutterwave",
          tx_ref: credit.tx_ref,
          flw_ref: credit.flw_ref,
          flw_transaction_id: credit.flw_transaction_id,
          created_at: credit.created_at,
        })),
        ...chargesResult.rows.map((charge) => ({
          id: `charge-${charge.id}`,
          type: "call_charge",
          amount: -Number(charge.amount),
          currency: "NGN",
          status: charge.status,
          description: `Call to ${charge.destination_number} (${charge.destination_network}) — ${Number(
            charge.billed_minutes
          )} min`,
          destination_number: charge.destination_number,
          destination_network: charge.destination_network,
          duration_seconds: Number(charge.duration_seconds),
          billed_minutes: Number(charge.billed_minutes),
          rate_per_minute: Number(charge.rate_per_minute),
          call_log_id: charge.call_log_id,
          provider_call_id: charge.provider_call_id,
          created_at: charge.created_at,
        })),
      ]
        .sort(
          (a, b) =>
            new Date(b.created_at).getTime() -
            new Date(a.created_at).getTime()
        )
        .slice(0, limit);

      return res.json(transactions);
    } catch (error) {
      console.error("[wallet/transactions] Error:", error);
      return res.status(500).json({
        error: "Could not load wallet transactions.",
      });
    }
  }
);

// ============================================================
// GET /wallet/admin/revenue
// Admin revenue is derived only from successful authoritative call charges.
// Browser CallLog.cost values are deliberately excluded.
// ============================================================

router.get(
  "/wallet/admin/balances",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(500, Math.max(1, parsedLimit)) : 200;
    try {
      const users = await req.base44Client.entities.User.list("-created_date", limit);
      const userIds = (users || []).map((user) => user.id).filter(Boolean);
      const wallets = userIds.length
        ? await pool.query(
            "SELECT user_id,balance FROM wallets WHERE user_id=ANY($1::text[])",
            [userIds]
          )
        : { rows: [] };
      const balanceByUser = new Map(
        wallets.rows.map((row) => [row.user_id, Number(row.balance || 0)])
      );
      return res.json({
        currency: "NGN",
        users: (users || []).map((user) => ({
          id: user.id,
          fullName: user.full_name || "",
          email: user.email || "",
          accountStatus: user.account_status || "active",
          extension: user.extension || "",
          globalCallNumber: user.globalcall_number || "",
          balance: balanceByUser.get(user.id) || 0,
        })),
      });
    } catch (error) {
      console.error("[wallet/admin/balances] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load authoritative wallet balances." });
    }
  }
);

router.get(
  "/wallet/admin/users",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }

    const rawLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(rawLimit) ? Math.min(100, Math.max(10, rawLimit)) : 25;
    const search = String(req.query.search || "").trim().slice(0, 80);
    let cursor = null;
    if (req.query.cursor) {
      try {
        const decoded = Buffer.from(String(req.query.cursor), "base64url").toString("utf8");
        cursor = JSON.parse(decoded);
        if (!cursor || typeof cursor.createdDate !== "string" || typeof cursor.id !== "string") {
          throw new Error("Invalid cursor shape");
        }
        if (Number.isNaN(Date.parse(cursor.createdDate)) || !cursor.id || cursor.id.length > 160) {
          throw new Error("Invalid cursor values");
        }
      } catch {
        return res.status(400).json({ error: "Invalid pagination cursor." });
      }
    }

    try {
      const cursorConditions = cursor
        ? [
            { created_date: { $lt: cursor.createdDate } },
            { created_date: cursor.createdDate, id: { $lt: cursor.id } },
          ]
        : [{}];
      let searchConditions = [{}];
      if (search) {
        const regexSpecials = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", String.fromCharCode(92)]);
        const escaped = Array.from(search, (character) => regexSpecials.has(character) ? String.fromCharCode(92) + character : character).join("");
        searchConditions = [
          { full_name: { $regex: escaped } },
          { email: { $regex: escaped } },
        ];
      }
      const combinedConditions = [];
      for (const cursorCondition of cursorConditions) {
        for (const searchCondition of searchConditions) {
          combinedConditions.push({ ...cursorCondition, ...searchCondition });
        }
      }
      const query = combinedConditions.length === 1 ? combinedConditions[0] : { $or: combinedConditions };
      const page = await req.base44Client.entities.User.filter(query, {
        sort: "-created_date,-id",
        limit: limit + 1,
      });
      const users = Array.isArray(page?.items) ? page.items : [];
      const hasMore = users.length > limit;
      const visibleUsers = hasMore ? users.slice(0, limit) : users;
      const userIds = visibleUsers.map((user) => user.id).filter(Boolean);

      const [wallets, identities] = userIds.length
        ? await Promise.all([
            pool.query(
              "SELECT user_id,balance FROM wallets WHERE user_id=ANY($1::text[])",
              [userIds]
            ),
            pool.query(
              "SELECT i.user_id,i.gc_id,i.status, " +
              "COUNT(d.device_id)::integer AS device_count, " +
              "COUNT(d.device_id) FILTER (WHERE d.status='active')::integer AS active_device_count " +
              "FROM private_identities i LEFT JOIN private_devices d ON d.user_id=i.user_id " +
              "WHERE i.user_id=ANY($1::text[]) GROUP BY i.user_id,i.gc_id,i.status",
              [userIds]
            ),
          ])
        : [{ rows: [] }, { rows: [] }];

      const balanceByUser = new Map(wallets.rows.map((row) => [row.user_id, Number(row.balance || 0)]));
      const identityByUser = new Map(identities.rows.map((row) => [row.user_id, row]));
      const last = visibleUsers[visibleUsers.length - 1];
      const nextCursor = hasMore && last?.created_date && last?.id
        ? Buffer.from(JSON.stringify({ createdDate: last.created_date, id: last.id })).toString("base64url")
        : null;

      return res.json({
        users: visibleUsers.map((user) => {
          const identity = identityByUser.get(user.id);
          return {
            id: user.id,
            fullName: user.full_name || "",
            email: user.email || "",
            role: user.role || "user",
            createdAt: user.created_date || null,
            globalCallNumber: user.globalcall_number || identity?.gc_id || "",
            privateIdentityStatus: identity?.status || "not_registered",
            deviceCount: Number(identity?.device_count || 0),
            activeDeviceCount: Number(identity?.active_device_count || 0),
            walletBalance: balanceByUser.get(user.id) || 0,
          };
        }),
        pagination: { limit, hasMore, nextCursor },
        search,
      });
    } catch (error) {
      console.error("[wallet/admin/users] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load the administrator user directory." });
    }
  }
);

router.get(
  "/wallet/admin/revenue",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }

    try {
      const [totalsResult, dailyResult] = await Promise.all([
        pool.query(
          `SELECT
             COUNT(*)::integer AS charged_calls,
             COALESCE(SUM(amount), 0)::numeric(14,2) AS total_revenue
           FROM call_charges
           WHERE status = 'successful'`
        ),
        pool.query(
          `SELECT
             (created_at AT TIME ZONE 'UTC')::date::text AS date,
             COUNT(*)::integer AS charged_calls,
             COALESCE(SUM(amount), 0)::numeric(14,2) AS revenue
           FROM call_charges
           WHERE status = 'successful'
             AND created_at >= NOW() - INTERVAL '13 days'
           GROUP BY (created_at AT TIME ZONE 'UTC')::date
           ORDER BY (created_at AT TIME ZONE 'UTC')::date ASC`
        ),
      ]);

      const totals = totalsResult.rows[0] || {};
      const totalRevenue = Number(totals.total_revenue || 0);
      const chargedCalls = Number(totals.charged_calls || 0);

      return res.json({
        currency: "NGN",
        totalRevenue,
        chargedCalls,
        averageRevenuePerCall: chargedCalls ? totalRevenue / chargedCalls : 0,
        daily: dailyResult.rows.map((row) => ({
          date: row.date,
          revenue: Number(row.revenue || 0),
          chargedCalls: Number(row.charged_calls || 0),
        })),
        source: "call_charges",
      });
    } catch (error) {
      console.error("[wallet/admin/revenue] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load authoritative revenue." });
    }
  }
);

// ============================================================
// GET /wallet/admin/analytics
// Operational analytics from authoritative PostgreSQL records.
// Base44's built-in User entity does not expose count/aggregate/cursor APIs;
// registered-account totals are therefore explicitly marked unavailable.
// Private identity growth is reported separately and never presented as
// total registered users.
// ============================================================

router.get("/wallet/admin/analytics", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const parsedDays = Number.parseInt(req.query.days, 10);
  const days = [7, 30, 90].includes(parsedDays) ? parsedDays : 30;
  try {
    const [voice, privateCalls, revenue, funding, identities, identityTotal] = await Promise.all([
      pool.query(
        `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,
                COUNT(*)::integer AS total,
                COUNT(*) FILTER (WHERE COALESCE(dial_status,status) IN ('failed','busy','no-answer','canceled'))::integer AS failed,
                COUNT(*) FILTER (WHERE COALESCE(dial_status,status) = 'completed')::integer AS completed,
                COALESCE(SUM(duration_seconds),0)::bigint AS duration_seconds
         FROM voice_call_sessions
         WHERE created_at >= (((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1))::timestamp AT TIME ZONE 'UTC')
         GROUP BY (created_at AT TIME ZONE 'UTC')::date
         ORDER BY (created_at AT TIME ZONE 'UTC')::date`,
        [days]
      ),
      pool.query(
        `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,
                COUNT(*)::integer AS total,
                COUNT(*) FILTER (WHERE status IN ('failed','rejected','missed'))::integer AS failed,
                COUNT(*) FILTER (WHERE status = 'accepted')::integer AS accepted,
                COALESCE(SUM(duration_seconds),0)::bigint AS duration_seconds
         FROM private_call_sessions
         WHERE created_at >= (((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1))::timestamp AT TIME ZONE 'UTC')
         GROUP BY (created_at AT TIME ZONE 'UTC')::date
         ORDER BY (created_at AT TIME ZONE 'UTC')::date`,
        [days]
      ),
      pool.query(
        `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,
                COUNT(*)::integer AS charged_calls,
                COALESCE(SUM(amount),0)::numeric(14,2) AS revenue
         FROM call_charges
         WHERE status='successful' AND created_at >= (((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1))::timestamp AT TIME ZONE 'UTC')
         GROUP BY (created_at AT TIME ZONE 'UTC')::date
         ORDER BY (created_at AT TIME ZONE 'UTC')::date`,
        [days]
      ),
      pool.query(
        `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,
                COUNT(*)::integer AS successful_topups,
                COALESCE(SUM(amount),0)::numeric(14,2) AS topup_amount
         FROM funding_credits
         WHERE status='successful' AND created_at >= (((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1))::timestamp AT TIME ZONE 'UTC')
         GROUP BY (created_at AT TIME ZONE 'UTC')::date
         ORDER BY (created_at AT TIME ZONE 'UTC')::date`,
        [days]
      ),
      pool.query(
        `SELECT (created_at AT TIME ZONE 'UTC')::date::text AS date,
                COUNT(*)::integer AS new_private_identities
         FROM private_identities
         WHERE created_at >= (((NOW() AT TIME ZONE 'UTC')::date - ($1::int - 1))::timestamp AT TIME ZONE 'UTC')
         GROUP BY (created_at AT TIME ZONE 'UTC')::date
         ORDER BY (created_at AT TIME ZONE 'UTC')::date`,
        [days]
      ),
      pool.query("SELECT COUNT(*)::bigint AS total FROM private_identities"),
    ]);

    const byDate = (result) => new Map(result.rows.map((row) => [row.date, row]));
    const voiceByDate = byDate(voice);
    const privateByDate = byDate(privateCalls);
    const revenueByDate = byDate(revenue);
    const fundingByDate = byDate(funding);
    const identitiesByDate = byDate(identities);
    const daily = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = new Date();
      date.setUTCHours(0, 0, 0, 0);
      date.setUTCDate(date.getUTCDate() - offset);
      const key = date.toISOString().slice(0, 10);
      const v = voiceByDate.get(key) || {};
      const p = privateByDate.get(key) || {};
      const r = revenueByDate.get(key) || {};
      const f = fundingByDate.get(key) || {};
      const u = identitiesByDate.get(key) || {};
      daily.push({
        date: key,
        voiceCalls: Number(v.total || 0),
        voiceCallsCompleted: Number(v.completed || 0),
        voiceCallsFailed: Number(v.failed || 0),
        privateCalls: Number(p.total || 0),
        privateCallsAccepted: Number(p.accepted || 0),
        privateCallsFailed: Number(p.failed || 0),
        totalCalls: Number(v.total || 0) + Number(p.total || 0),
        totalFailedCalls: Number(v.failed || 0) + Number(p.failed || 0),
        callDurationSeconds: Number(v.duration_seconds || 0) + Number(p.duration_seconds || 0),
        chargedCalls: Number(r.charged_calls || 0),
        callRevenue: Number(r.revenue || 0),
        successfulTopups: Number(f.successful_topups || 0),
        topupAmount: Number(f.topup_amount || 0),
        newPrivateIdentities: Number(u.new_private_identities || 0),
      });
    }
    let registeredUsers = null;
    let newRegisteredUsersInPeriod = null;
    let registeredUsersReason = null;
    try {
      if (!BASE44_APP_ID || !req.headers.authorization) {
        throw new Error("Base44 user-count credentials are unavailable.");
      }
      const countUsers = async (createdAfter) => {
        const url = new URL(
          `https://base44.app/api/apps/${encodeURIComponent(BASE44_APP_ID)}/entities/User/count`
        );
        if (createdAfter) url.searchParams.set("created_after", createdAfter);
        const response = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: req.headers.authorization,
            "X-App-Id": BASE44_APP_ID,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          throw new Error(`Base44 user-count API returned HTTP ${response.status}.`);
        }
        const payload = await response.json();
        if (!Number.isInteger(payload?.count) || payload.count < 0) {
          throw new Error("Base44 user-count API returned an invalid count.");
        }
        return payload.count;
      };
      const [allUsers, periodUsers] = await Promise.all([
        countUsers(null),
        countUsers(`${daily[0].date}T00:00:00.000Z`),
      ]);
      registeredUsers = allUsers;
      newRegisteredUsersInPeriod = periodUsers;
    } catch (error) {
      registeredUsersReason = "The Base44 User count API could not return a count visible to this administrator.";
      console.warn("[wallet/admin/analytics] User counts unavailable:", error.message || error);
    }

    const sum = (field) => daily.reduce((total, item) => total + Number(item[field] || 0), 0);
    return res.json({
      periodDays: days,
      timezone: "UTC",
      totals: {
        voiceCalls: sum("voiceCalls"),
        voiceCallsCompleted: sum("voiceCallsCompleted"),
        voiceCallsFailed: sum("voiceCallsFailed"),
        privateCalls: sum("privateCalls"),
        privateCallsAccepted: sum("privateCallsAccepted"),
        privateCallsFailed: sum("privateCallsFailed"),
        totalCalls: sum("totalCalls"),
        totalFailedCalls: sum("totalFailedCalls"),
        callDurationSeconds: sum("callDurationSeconds"),
        chargedCalls: sum("chargedCalls"),
        callRevenue: sum("callRevenue"),
        successfulTopups: sum("successfulTopups"),
        topupAmount: sum("topupAmount"),
        newPrivateIdentities: sum("newPrivateIdentities"),
      },
      userGrowth: {
        registeredUsers,
        registeredUsersAvailable: registeredUsers !== null,
        newRegisteredUsersInPeriod,
        registeredUsersReason,
        totalPrivateIdentities: Number(identityTotal.rows[0]?.total || 0),
        newPrivateIdentitiesInPeriod: sum("newPrivateIdentities"),
        note: "Base44 counts only users visible to this authenticated administrator and may exclude platform-managed accounts. Private identities are a subset of accounts, not total registered users.",
      },
      daily,
      sources: {
        voiceCalls: "voice_call_sessions",
        privateCalls: "private_call_sessions",
        callRevenue: "successful call_charges",
        topups: "successful funding_credits",
        privateIdentityGrowth: "private_identities",
      },
    });
  } catch (error) {
    console.error("[wallet/admin/analytics] Error:", error.message || error);
    return res.status(500).json({ error: "Could not load operational analytics." });
  }
});

// ============================================================
// GET /wallet/admin/reconciliation
// Read-only reconciliation of wallet balances against migrated opening
// balances, successful funding credits, and successful call charges.
// ============================================================

router.get(
  "/wallet/admin/reconciliation",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }

    try {
      const [summaryResult, mismatchResult, pendingResult, reviewRequiredResult] = await Promise.all([
        pool.query(
          `WITH user_ids AS (
             SELECT user_id FROM wallets
             UNION SELECT user_id FROM migration_audit
             UNION SELECT user_id FROM funding_credits
             UNION SELECT user_id FROM call_charges
             UNION SELECT user_id FROM wallet_adjustments
           ),
           credits AS (
             SELECT user_id, SUM(amount) AS amount
             FROM funding_credits WHERE status = 'successful'
             GROUP BY user_id
           ),
           charges AS (
             SELECT user_id, SUM(amount) AS amount
             FROM call_charges WHERE status = 'successful'
             GROUP BY user_id
           ),
           adjustments AS (
             SELECT user_id, SUM(amount) AS amount
             FROM wallet_adjustments
             GROUP BY user_id
           ),
           balances AS (
             SELECT ids.user_id,
                    COALESCE(w.balance, 0) AS actual_balance,
                    COALESCE(m.migrated_pg_balance, 0)
                      + COALESCE(c.amount, 0)
                      - COALESCE(ch.amount, 0)
                      + COALESCE(a.amount, 0) AS expected_balance,
                    (w.user_id IS NULL) AS missing_wallet
             FROM user_ids ids
             LEFT JOIN wallets w ON w.user_id = ids.user_id
             LEFT JOIN migration_audit m
               ON m.user_id = ids.user_id AND m.status = 'migrated'
             LEFT JOIN credits c ON c.user_id = ids.user_id
             LEFT JOIN charges ch ON ch.user_id = ids.user_id
             LEFT JOIN adjustments a ON a.user_id = ids.user_id
           )
           SELECT COUNT(*)::integer AS accounts_checked,
                  COUNT(*) FILTER (
                    WHERE ABS(actual_balance - expected_balance) > 0.01
                  )::integer AS mismatch_count,
                  COUNT(*) FILTER (
                    WHERE missing_wallet AND expected_balance > 0.01
                  )::integer AS missing_wallet_count,
                  COALESCE(SUM(actual_balance), 0)::numeric(14,2) AS actual_total,
                  COALESCE(SUM(expected_balance), 0)::numeric(14,2) AS expected_total
           FROM balances`
        ),
        pool.query(
          `WITH user_ids AS (
             SELECT user_id FROM wallets
             UNION SELECT user_id FROM migration_audit
             UNION SELECT user_id FROM funding_credits
             UNION SELECT user_id FROM call_charges
             UNION SELECT user_id FROM wallet_adjustments
           ),
           credits AS (
             SELECT user_id, SUM(amount) AS amount
             FROM funding_credits WHERE status = 'successful'
             GROUP BY user_id
           ),
           charges AS (
             SELECT user_id, SUM(amount) AS amount
             FROM call_charges WHERE status = 'successful'
             GROUP BY user_id
           ),
           adjustments AS (
             SELECT user_id, SUM(amount) AS amount
             FROM wallet_adjustments
             GROUP BY user_id
           )
           SELECT ids.user_id,
                  COALESCE(w.balance, 0)::numeric(14,2) AS actual_balance,
                  (COALESCE(m.migrated_pg_balance, 0)
                    + COALESCE(c.amount, 0)
                    - COALESCE(ch.amount, 0)
                    + COALESCE(a.amount, 0))::numeric(14,2) AS expected_balance,
                  (w.user_id IS NULL) AS missing_wallet
           FROM user_ids ids
           LEFT JOIN wallets w ON w.user_id = ids.user_id
           LEFT JOIN migration_audit m
             ON m.user_id = ids.user_id AND m.status = 'migrated'
           LEFT JOIN credits c ON c.user_id = ids.user_id           LEFT JOIN charges ch ON ch.user_id = ids.user_id
           LEFT JOIN adjustments a ON a.user_id = ids.user_id
           WHERE ABS(COALESCE(w.balance, 0) -
             (COALESCE(m.migrated_pg_balance, 0)
              + COALESCE(c.amount, 0)
              - COALESCE(ch.amount, 0)
              + COALESCE(a.amount, 0))) > 0.01
              OR (w.user_id IS NULL AND                (COALESCE(m.migrated_pg_balance, 0)
                 + COALESCE(c.amount, 0)
                 - COALESCE(ch.amount, 0)
                 + COALESCE(a.amount, 0)) > 0.01)
           ORDER BY ABS(COALESCE(w.balance, 0) -
             (COALESCE(m.migrated_pg_balance, 0)
              + COALESCE(c.amount, 0)
              - COALESCE(ch.amount, 0)
              + COALESCE(a.amount, 0))) DESC
           LIMIT 100`
        ),
        pool.query(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'pending')::integer AS pending_count,
             COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0)::numeric(14,2) AS pending_amount,
             COUNT(*) FILTER (WHERE status = 'expired')::integer AS expired_count,
             COALESCE(SUM(amount) FILTER (WHERE status = 'expired'), 0)::numeric(14,2) AS expired_amount,
             COUNT(*) FILTER (WHERE status = 'review_required')::integer AS review_required_count,
             COALESCE(SUM(amount) FILTER (WHERE status = 'review_required'), 0)::numeric(14,2) AS review_required_amount
           FROM payment_intents
           WHERE status IN ('pending', 'expired', 'review_required')`
        ),
        pool.query(
          `SELECT id, user_id, tx_ref, amount, expires_at, reconciliation_attempts, last_reconciliation_error
           FROM payment_intents
           WHERE status = 'review_required'
           ORDER BY created_at DESC
           LIMIT 50`
        ),
      ]);

      const summary = summaryResult.rows[0] || {};
      const pending = pendingResult.rows[0] || {};
      return res.json({
        currency: "NGN",
        accountsChecked: Number(summary.accounts_checked || 0),
        mismatchCount: Number(summary.mismatch_count || 0),
        missingWalletCount: Number(summary.missing_wallet_count || 0),
        actualWalletTotal: Number(summary.actual_total || 0),
        expectedWalletTotal: Number(summary.expected_total || 0),
        pendingPayments: {
          count: Number(pending.pending_count || 0),
          amount: Number(pending.pending_amount || 0),
          expiredCount: Number(pending.expired_count || 0),
          expiredAmount: Number(pending.expired_amount || 0),
          reviewRequiredCount: Number(pending.review_required_count || 0),
          reviewRequiredAmount: Number(pending.review_required_amount || 0),
          note: "Pending and expired intents are not wallet credits. Review-required payments need manual follow-up.",
        },
        reviewRequiredIntents: reviewRequiredResult.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          txRef: row.tx_ref,
          amount: Number(row.amount || 0),
          expiresAt: row.expires_at,
          reconciliationAttempts: Number(row.reconciliation_attempts || 0),
          lastError: row.last_reconciliation_error || null,
        })),
        mismatches: mismatchResult.rows.map((row) => ({
          userId: row.user_id,
          actualBalance: Number(row.actual_balance || 0),
          expectedBalance: Number(row.expected_balance || 0),
          missingWallet: row.missing_wallet === true,
        })),
        source: "neon_wallets_funding_credits_call_charges_wallet_adjustments_migration_audit",
      });    } catch (error) {
      console.error("[wallet/admin/reconciliation] Error:", error.message || error);
      return res.status(500).json({ error: "Could not reconcile wallet balances." });
    }
  }
);

// ============================================================
// POST /wallet/admin/payments/reconcile
// Explicit administrator-triggered reconciliation. Uses the same
// provider verification, intent-window and idempotent credit path as
// the scheduled reconciler; it never trusts browser-supplied payment data.
// ============================================================

router.post(
  "/wallet/admin/payments/reconcile",
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 5,
    key: (req) => req.authUserId || req.ip,
    message: "Too many manual payment reconciliation attempts.",
  }),
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    if (req.body?.confirm !== true) {
      return res.status(400).json({
        triggered: false,
        error: "Explicit confirmation is required to start payment reconciliation.",
      });
    }

    const parsedLimit = Number.parseInt(req.body?.limit, 10);
    const limit = Number.isInteger(parsedLimit)
      ? Math.min(50, Math.max(1, parsedLimit))
      : 25;

    try {
      const summary = await reconcilePendingFlutterwavePayments({ limit });
      if (summary.skipped) {
        return res.status(409).json({
          triggered: false,
          reason: summary.reason || "reconciliation_unavailable",
          summary,
        });
      }
      await recordAdminActivity(pool, {
        actorUserId: req.authUserId,
        action: "payment.reconciliation.triggered",
        resourceType: "payment_reconciliation",
        details: {
          limit,
          scanned: Number(summary.scanned || 0),
          credited: Number(summary.credited || 0),
          reviewRequired: Number(summary.review_required || summary.reviewRequired || 0),
          errors: Number(summary.errors || 0),
        },
      });
      return res.json({
        triggered: true,
        summary,
        note: "Only provider-verified successful payments inside their valid intent windows can be credited.",
      });
    } catch (error) {
      console.error("[wallet/admin/payments/reconcile] Error:", error.message || error);
      return res.status(502).json({
        triggered: false,
        error: "Payment reconciliation could not be completed. Check backend logs and retry later.",
      });
    }
  }
);

// ============================================================
// GET /wallet/admin/payments
// Read-only payment operations queue. Provider verification/crediting
// remains in the existing webhook and reconciliation workflows.
// ============================================================

router.get(
  "/wallet/admin/payments",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }

    const allowedStatuses = new Set([
      "pending",
      "expired",
      "credited",
      "review_required",
    ]);
    const requestedStatus = String(req.query.status || "").trim().toLowerCase();
    const status = allowedStatuses.has(requestedStatus) ? requestedStatus : null;
    const search = String(req.query.q || "").trim().slice(0, 120);
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit)
      ? Math.min(100, Math.max(1, parsedLimit))
      : 50;
    const parsedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isInteger(parsedPage) ? Math.max(1, Math.min(100000, parsedPage)) : 1;
    const offset = (page - 1) * limit;

    try {
      const [paymentsResult, countResult, statusTotalsResult] = await Promise.all([
        pool.query(
          `SELECT id, user_id, amount, currency, tx_ref, status,
                  flw_transaction_id, created_at, expires_at, credited_at,
                  reconciliation_attempts, last_reconciled_at,
                  last_reconciliation_error
           FROM payment_intents
           WHERE ($1::text IS NULL OR status = $1)
             AND ($2::text IS NULL OR tx_ref ILIKE $2 OR user_id ILIKE $2)
           ORDER BY created_at DESC, id DESC
           LIMIT $3 OFFSET $4`,
          [status, search ? `%${search}%` : null, limit, offset]
        ),
        pool.query(
          `SELECT COUNT(*)::integer AS total
           FROM payment_intents
           WHERE ($1::text IS NULL OR status = $1)
             AND ($2::text IS NULL OR tx_ref ILIKE $2 OR user_id ILIKE $2)`,
          [status, search ? `%${search}%` : null]
        ),
        pool.query(
          `SELECT status, COUNT(*)::integer AS count,
                  COALESCE(SUM(amount), 0)::numeric(14,2) AS amount
           FROM payment_intents
           GROUP BY status
           ORDER BY status`
        ),
      ]);

      const total = Number(countResult.rows[0]?.total || 0);
      return res.json({
        currency: "NGN",
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        filters: { status: status || "all", query: search || null },
        statusTotals: statusTotalsResult.rows.map((row) => ({
          status: row.status,
          count: Number(row.count || 0),
          amount: Number(row.amount || 0),
        })),
        payments: paymentsResult.rows.map((row) => ({
          id: row.id,
          userId: row.user_id,
          amount: Number(row.amount || 0),
          currency: row.currency || "NGN",
          reference: row.tx_ref,
          status: row.status,
          provider: "Flutterwave",
          providerTransactionId: row.flw_transaction_id || null,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          creditedAt: row.credited_at,
          reconciliationAttempts: Number(row.reconciliation_attempts || 0),
          lastReconciledAt: row.last_reconciled_at,
          lastReconciliationError: row.last_reconciliation_error || null,
        })),
        source: "payment_intents",
        readOnly: true,
      });
    } catch (error) {
      console.error("[wallet/admin/payments] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load payment operations." });
    }
  }
);

// ============================================================
// ADMIN WALLET ADJUSTMENT
// Adjustments are ledgered and applied atomically; never write Base44 balance.
// ============================================================

router.post(
  "/wallet/admin/adjust",
  createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 20,
    key: (req) => req.authUserId || req.ip,
    message: "Too many wallet adjustment attempts.",
  }),
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }

    const userId = String(req.body.user_id || "").trim();
    const adjustmentRef = String(req.body.adjustment_ref || "").trim();
    const reason = String(req.body.reason || "").trim();
    const amount = Number(req.body.amount);

    if (!userId || !/^[A-Za-z0-9_-]{8,100}$/.test(adjustmentRef)) {
      return res.status(400).json({
        adjusted: false,
        error: "user_id and a valid adjustment_ref are required.",
      });
    }
    if (
      !Number.isFinite(amount) ||
      amount === 0 ||
      Math.abs(amount) > 1000000 ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001
    ) {
      return res.status(400).json({
        adjusted: false,
        error: "amount must be a non-zero NGN value with at most two decimal places, up to ₦1,000,000.",
      });
    }
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({
        adjusted: false,
        error: "A reason between 3 and 500 characters is required.",
      });
    }

    try {
      const targetUser = await req.base44Client.entities.User.get(userId);
      if (!targetUser?.id) {
        return res.status(404).json({ adjusted: false, error: "Target user was not found." });
      }

      await ensureWallet(userId);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        // Lock the wallet before checking the idempotency key so concurrent
        // adjustments for the same account serialize safely.
        const walletResult = await client.query(
          "SELECT balance FROM wallets WHERE user_id = $1 FOR UPDATE",
          [userId]
        );
        const existingResult = await client.query(
          "SELECT * FROM wallet_adjustments WHERE adjustment_ref = $1",
          [adjustmentRef]
        );

        if (existingResult.rows.length > 0) {
          const existing = existingResult.rows[0];
          await client.query("ROLLBACK");
          if (
            existing.user_id !== userId ||
            existing.admin_user_id !== req.authUserId ||
            Number(existing.amount) !== amount ||
            existing.reason !== reason
          ) {
            return res.status(409).json({
              adjusted: false,
              error: "This adjustment reference has already been used for a different adjustment.",
            });
          }
          const current = await pool.query(
            "SELECT balance FROM wallets WHERE user_id = $1",
            [userId]
          );
          return res.json({
            adjusted: true,
            idempotent: true,
            amount,
            newBalance: Number(current.rows[0]?.balance || 0),
            currency: "NGN",
          });
        }

        const currentBalance = Number(walletResult.rows[0]?.balance || 0);
        const reservationResult = await client.query(
          `SELECT COALESCE(SUM(reserved_amount), 0) AS reserved_amount
           FROM call_billing_sessions
           WHERE user_id = $1
             AND status IN ('ready', 'initiated', 'billing_review')
             AND expires_at > NOW()`,
          [userId]
        );
        const reservedAmount = Number(reservationResult.rows[0]?.reserved_amount || 0);
        const newBalance = Number((currentBalance + amount).toFixed(2));
        if (newBalance < reservedAmount) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            adjusted: false,
            error: "Adjustment would consume funds reserved for active calls.",
            currentBalance,
            reservedAmount,
          });
        }
        if (newBalance < 0) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            adjusted: false,
            error: "Adjustment would make the wallet balance negative.",
            currentBalance,
          });
        }

        await client.query(
          `INSERT INTO wallet_adjustments (
             id, adjustment_ref, user_id, admin_user_id, amount, reason
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            "wa_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10),
            adjustmentRef,
            userId,
            req.authUserId,
            amount,
            reason,
          ]
        );

        await client.query(
          "UPDATE wallets SET balance = $1, updated_at = NOW() WHERE user_id = $2",
          [newBalance, userId]
        );
        await recordAdminActivity(client, {
          actorUserId: req.authUserId,
          action: "wallet.adjustment.created",
          resourceType: "wallet_adjustment",
          resourceId: adjustmentRef,
          targetUserId: userId,
          details: { amount, currency: "NGN", reason, balanceAfter: newBalance },
        });
        await client.query("COMMIT");

        return res.json({
          adjusted: true,
          idempotent: false,
          amount,
          newBalance,
          currency: "NGN",
        });
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        if (error.code === "23505") {
          const existing = await pool.query(
            "SELECT user_id, admin_user_id, amount, reason FROM wallet_adjustments WHERE adjustment_ref = $1",
            [adjustmentRef]
          );
          const row = existing.rows[0];
          if (
            row &&
            row.user_id === userId &&
            row.admin_user_id === req.authUserId &&
            Number(row.amount) === amount &&
            row.reason === reason
          ) {
            const current = await pool.query(
              "SELECT balance FROM wallets WHERE user_id = $1",
              [userId]
            );
            return res.json({
              adjusted: true,
              idempotent: true,
              amount,
              newBalance: Number(current.rows[0]?.balance || 0),
              currency: "NGN",
            });
          }
          return res.status(409).json({
            adjusted: false,
            error: "This adjustment reference has already been used.",
          });
        }
        throw error;
      } finally {
        client.release();
      }
    } catch (error) {
      console.error("[wallet/admin/adjust] Error:", error.message || error);
      return res.status(500).json({ adjusted: false, error: "Could not apply wallet adjustment." });
    }
  }
);

// ============================================================
// GET /wallet/admin/call-sessions
// Server-side Twilio lifecycle records, including external calls that
// may have ended after the browser closed before submitting a charge.
// ============================================================

router.get(
  "/wallet/admin/call-sessions",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit)
      ? Math.min(200, Math.max(1, parsedLimit))
      : 100;
    try {
      const result = await pool.query(
        `SELECT s.call_sid, s.caller_user_id, s.caller_identity,
                s.destination, s.call_type, s.direction, s.status, s.dial_call_sid,
                s.dial_status, COALESCE(s.duration_seconds, c.duration_seconds) AS duration_seconds,
                s.created_at, s.ended_at,
                c.amount AS charged_amount,
                b.status AS billing_session_status,
                CASE
                  WHEN c.id IS NOT NULL THEN 'charged'
                  WHEN b.status = 'billing_review' THEN 'review_required'
                  WHEN b.status = 'not_billable' THEN 'not_billable'
                  WHEN s.direction = 'outgoing' AND s.call_type = 'external'
                    AND s.dial_status = 'completed' THEN 'not_charged'
                  ELSE 'not_billable'
                END AS billing_status
         FROM voice_call_sessions s
         LEFT JOIN call_charges c ON c.provider_call_id = s.dial_call_sid
         LEFT JOIN call_billing_sessions b ON b.parent_call_sid = s.call_sid
         ORDER BY s.created_at DESC
         LIMIT $1`,
        [limit]
      );
      return res.json({
        calls: result.rows.map((row) => ({
          callSid: row.call_sid,
          callerUserId: row.caller_user_id,
          callerIdentity: row.caller_identity,
          destination: row.destination,
          callType: row.call_type,
          direction: row.direction || "outgoing",
          status: row.status,
          dialCallSid: row.dial_call_sid,
          dialStatus: row.dial_status,
          durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
          chargedAmount: row.charged_amount === null ? null : Number(row.charged_amount),
          billingStatus: row.billing_status,
          billingSessionStatus: row.billing_session_status || null,
          createdAt: row.created_at,
          endedAt: row.ended_at,
        })),
      });
    } catch (error) {
      console.error("[wallet/admin/call-sessions] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load server-side call sessions." });
    }
  }
);

// ============================================================
// GET /wallet/admin/billing-exceptions
// Read-only queue for completed calls with missing charges and sessions
// requiring billing review. No balance changes are performed here.
// ============================================================

router.get("/wallet/admin/billing-exceptions", async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }
  const parsedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 25;
  const parsedPage = Number.parseInt(req.query.page, 10);
  const page = Number.isInteger(parsedPage) ? Math.max(1, Math.min(100000, parsedPage)) : 1;
  const offset = (page - 1) * limit;
  try {
    const [rows, totals] = await Promise.all([
      pool.query(
        `SELECT s.call_sid, s.caller_user_id, s.destination, s.call_type,
                s.status AS call_status, s.dial_status, s.created_at, s.ended_at,
                COALESCE(s.duration_seconds, c.duration_seconds, b.duration_seconds) AS duration_seconds,
                b.id AS billing_session_id, b.status AS billing_session_status,
                b.reserved_amount, b.amount AS expected_amount, c.amount AS charged_amount,
                CASE
                  WHEN b.status = 'billing_review' THEN 'review_required'
                  WHEN s.dial_status = 'completed' AND c.id IS NULL THEN 'completed_without_charge'
                  ELSE 'billing_exception'
                END AS exception_type
         FROM voice_call_sessions s
         LEFT JOIN call_billing_sessions b ON b.parent_call_sid = s.call_sid
         LEFT JOIN call_charges c ON c.provider_call_id = s.dial_call_sid
         WHERE b.status = 'billing_review'
            OR (s.call_type = 'external' AND s.dial_status = 'completed' AND c.id IS NULL)
         ORDER BY s.created_at DESC
         LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM voice_call_sessions s
         LEFT JOIN call_billing_sessions b ON b.parent_call_sid = s.call_sid
         LEFT JOIN call_charges c ON c.provider_call_id = s.dial_call_sid
         WHERE b.status = 'billing_review'
            OR (s.call_type = 'external' AND s.dial_status = 'completed' AND c.id IS NULL)`
      ),
    ]);
    return res.json({
      page,
      limit,
      total: Number(totals.rows[0]?.total || 0),
      exceptions: rows.rows.map((row) => ({
        callSid: row.call_sid,
        userId: row.caller_user_id,
        destination: row.destination,
        callType: row.call_type,
        callStatus: row.call_status,
        dialStatus: row.dial_status,
        exceptionType: row.exception_type,
        billingSessionId: row.billing_session_id || null,
        billingSessionStatus: row.billing_session_status || null,
        reservedAmount: row.reserved_amount == null ? null : Number(row.reserved_amount),
        expectedAmount: row.expected_amount == null ? null : Number(row.expected_amount),
        chargedAmount: row.charged_amount == null ? null : Number(row.charged_amount),
        durationSeconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
        createdAt: row.created_at,
        endedAt: row.ended_at,
      })),
    });
  } catch (error) {
    console.error("[wallet/admin/billing-exceptions] Error:", error.message || error);
    return res.status(500).json({ error: "Could not load billing exceptions." });
  }
});

// ============================================================
// GET /wallet/admin/audit
// Append-only administrator activity history; secrets and payment payloads
// are deliberately excluded from event details.
// ============================================================

router.get(
  "/wallet/admin/audit",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(100, Math.max(1, parsedLimit)) : 50;
    const parsedPage = Number.parseInt(req.query.page, 10);
    const page = Number.isInteger(parsedPage) ? Math.max(1, Math.min(100000, parsedPage)) : 1;
    const offset = (page - 1) * limit;
    const action = String(req.query.action || "").trim().slice(0, 100) || null;
    const actor = String(req.query.actor || "").trim().slice(0, 160) || null;
    try {
      const [rows, count] = await Promise.all([
        pool.query(
          `SELECT id, actor_user_id, action, resource_type, resource_id,
                  target_user_id, details, created_at
           FROM admin_activity_audit
           WHERE ($1::text IS NULL OR action = $1)
             AND ($2::text IS NULL OR actor_user_id = $2)
           ORDER BY created_at DESC, id DESC
           LIMIT $3 OFFSET $4`,
          [action, actor, limit, offset]
        ),
        pool.query(
          `SELECT COUNT(*)::integer AS total
           FROM admin_activity_audit
           WHERE ($1::text IS NULL OR action = $1)
             AND ($2::text IS NULL OR actor_user_id = $2)`,
          [action, actor]
        ),
      ]);
      const total = Number(count.rows[0]?.total || 0);
      return res.json({
        page, limit, total, totalPages: Math.ceil(total / limit),
        events: rows.rows.map((row) => ({
          id: row.id,
          actorUserId: row.actor_user_id,
          action: row.action,
          resourceType: row.resource_type,
          resourceId: row.resource_id,
          targetUserId: row.target_user_id,
          details: row.details || {},
          createdAt: row.created_at,
        })),
        readOnly: true,
      });
    } catch (error) {
      console.error("[wallet/admin/audit] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load administrator activity history." });
    }
  }
);

// ============================================================
// GET /wallet/admin/adjustments
// Returns the immutable adjustment audit trail for finance administrators.
// ============================================================

router.get(
  "/wallet/admin/adjustments",
  async (req, res) => {
    if (req.authUser?.role !== "admin") {
      return res.status(403).json({ error: "Admin access required." });
    }
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit)
      ? Math.min(100, Math.max(1, parsedLimit))
      : 50;
    try {
      const result = await pool.query(
        `SELECT id, adjustment_ref, user_id, admin_user_id,
                amount, reason, currency, created_at
         FROM wallet_adjustments
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit]
      );
      return res.json({
        adjustments: result.rows.map((row) => ({
          id: row.id,
          adjustmentRef: row.adjustment_ref,
          userId: row.user_id,
          adminUserId: row.admin_user_id,
          amount: Number(row.amount),
          reason: row.reason,
          currency: row.currency,
          createdAt: row.created_at,
        })),
        currency: "NGN",
      });
    } catch (error) {
      console.error("[wallet/admin/adjustments] Error:", error.message || error);
      return res.status(500).json({ error: "Could not load wallet adjustments." });
    }
  }
);

// ============================================================
// WALLET MIGRATION
//
// Base44 User.balance → Neon wallets.balance
//
// POST /wallet/migrate
//
// dry_run = true:
//   READ ONLY. Writes NOTHING.
//
// dry_run = false:
//   Performs one-time migration.
//
// Admin only.
// ============================================================

const MIGRATION_LOCK_KEY =
  71489263;

// ------------------------------------------------------------
// Fetch ALL Base44 users using cursor pagination
// ------------------------------------------------------------

async function fetchAllBase44Users(
  base44Client
) {
  const allUsers = [];

  const batchSize = 500;

  let lastDate = null;

  while (true) {
    let batch;

    if (lastDate) {
      batch =
        await base44Client.entities.User.filter(
          {
            created_date: {
              $lt: lastDate,
            },
          },
          "-created_date",
          batchSize
        );
    } else {
      batch =
        await base44Client.entities.User.list(
          "-created_date",
          batchSize
        );
    }

    if (
      !batch ||
      batch.length === 0
    ) {
      break;
    }

    allUsers.push(...batch);

    lastDate =
      batch[batch.length - 1]
        .created_date;

    if (
      batch.length < batchSize
    ) {
      break;
    }
  }

  return allUsers;
}

// ------------------------------------------------------------
// POST /wallet/migrate
// ------------------------------------------------------------

router.post(
  "/wallet/migrate",
  async (req, res) => {
    if (!WALLET_MIGRATION_ENABLED) {
      return res.status(403).json({
        error: "Wallet migration is disabled for this backend environment.",
      });
    }
    await schemaReady;

    const base44Client =
      req.base44Client;

    const dryRun =
      req.body?.dry_run === true;

    // ----------------------------------------------------------
    // Admin-only
    // ----------------------------------------------------------

    if (
      req.authUser?.role !==
      "admin"
    ) {
      return res.status(403).json({
        error:
          "Admin access required.",
      });
    }

    // ----------------------------------------------------------
    // Advisory lock for real migrations
    // ----------------------------------------------------------

    let lockedClient = null;

    if (!dryRun) {
      lockedClient =
        await pool.connect();

      try {
        const lockResult =
          await lockedClient.query(
            `
              SELECT pg_try_advisory_lock($1)
                AS locked
            `,
            [MIGRATION_LOCK_KEY]
          );

        if (
          !lockResult.rows[0]
            .locked
        ) {
          lockedClient.release();
          lockedClient = null;

          return res.status(409).json({
            error:
              "Another wallet migration is already running. Wait for it to finish, then try again.",
          });
        }
      } catch (error) {
        lockedClient.release();
        lockedClient = null;

        console.error(
          "[migrate] Could not obtain migration lock:",
          error
        );

        return res.status(500).json({
          error:
            "Could not obtain migration lock.",
        });
      }
    }

    // Dry run uses the pool directly.
    // Real migration uses the locked connection.
    const db =
      lockedClient || pool;

    const summary = {
      dry_run: dryRun,

      total_users: 0,

      migrated: 0,
      would_migrate: 0,

      skipped_exists: 0,
      skipped_no_balance: 0,
      skipped_inactive: 0,

      errors: 0,

      total_ngn_migrated: 0,
      total_base44_balance_scanned: 0,

      error_details: [],
    };

    try {
      // --------------------------------------------------------
      // Get all users
      // --------------------------------------------------------

      const users =
        await fetchAllBase44Users(
          base44Client
        );

      summary.total_users =
        users.length;

      // --------------------------------------------------------
      // Process each user
      // --------------------------------------------------------

      for (const user of users) {
        const base44Balance =
          Number(
            user.balance ?? 0
          );

        const isInactive =
          user.account_status ===
          "inactive";

        try {
          // ------------------------------------------------------
          // Checksum:
          // only active users with positive balances are part
          // of the amount that can actually be migrated.
          // ------------------------------------------------------

          if (
            base44Balance > 0 &&
            !isInactive
          ) {
            summary.total_base44_balance_scanned +=
              base44Balance;
          }

          // ------------------------------------------------------
          // Idempotency:
          // check audit first.
          // ------------------------------------------------------

          const auditResult =
            await db.query(
              `
                SELECT status
                FROM migration_audit
                WHERE user_id = $1
              `,
              [user.id]
            );

          if (
            auditResult.rows
              .length > 0
          ) {
            const previousStatus =
              auditResult.rows[0]
                .status;

            if (
              previousStatus ===
                "migrated" ||
              previousStatus ===
                "skipped_exists"
            ) {
              summary.skipped_exists++;
              continue;
            }

            // skipped_no_balance,
            // skipped_inactive and error
            // are re-evaluated.
          }

          // ------------------------------------------------------
          // Inactive users:
          // ALWAYS skip, even if balance > 0.
          // ------------------------------------------------------

          if (isInactive) {
            summary.skipped_inactive++;

            if (!dryRun) {
              await db.query(
                `
                  INSERT INTO migration_audit (
                    user_id,
                    old_base44_balance,
                    migrated_pg_balance,
                    status
                  )
                  VALUES (
                    $1,
                    $2,
                    0,
                    'skipped_inactive'
                  )
                  ON CONFLICT (user_id)
                  DO NOTHING
                `,
                [
                  user.id,
                  base44Balance,
                ]
              );
            }

            continue;
          }

          // ------------------------------------------------------
          // Active user with zero balance.
          // ------------------------------------------------------

          if (
            base44Balance <= 0
          ) {
            summary.skipped_no_balance++;

            if (!dryRun) {
              await db.query(
                `
                  INSERT INTO migration_audit (
                    user_id,
                    old_base44_balance,
                    migrated_pg_balance,
                    status
                  )
                  VALUES (
                    $1,
                    $2,
                    0,
                    'skipped_no_balance'
                  )
                  ON CONFLICT (user_id)
                  DO NOTHING
                `,
                [
                  user.id,
                  base44Balance,
                ]
              );
            }

            continue;
          }

          // ------------------------------------------------------
          // Read existing Neon wallet.
          // ------------------------------------------------------

          const walletResult =            await db.query(
              `
                SELECT balance
                FROM wallets
                WHERE user_id = $1
              `,
              [user.id]            );

          const existingBalance =
            walletResult.rows.length
              ? Number(
                  walletResult.rows[0]
                    .balance
                )
              : null;

          // ------------------------------------------------------
          // Never overwrite an existing non-zero wallet.
          // ------------------------------------------------------

          if (
            existingBalance !==
              null &&
            existingBalance > 0
          ) {
            summary.skipped_exists++;

            if (!dryRun) {
              await db.query(
                `
                  INSERT INTO migration_audit (
                    user_id,
                    old_base44_balance,
                    migrated_pg_balance,
                    status
                  )
                  VALUES (
                    $1,
                    $2,
                    $3,
                    'skipped_exists'
                  )
                  ON CONFLICT (user_id)
                  DO NOTHING
                `,
                [                  user.id,
                  base44Balance,
                  existingBalance,
                ]
              );
            }

            continue;
          }

          // ------------------------------------------------------
          // Check Render/Neon activity.
          // ------------------------------------------------------

          const activityResult =
            await db.query(
              `
                SELECT 1
                FROM funding_credits
                WHERE user_id = $1

                UNION

                SELECT 1
                FROM call_charges
                WHERE user_id = $1

                LIMIT 1
              `,
              [user.id]
            );

          if (
            activityResult.rows
              .length > 0
          ) {
            summary.skipped_exists++;

            if (!dryRun) {
              const pgBalance =
                existingBalance !==
                null
                  ? existingBalance
                  : 0;

              await db.query(
                `
                  INSERT INTO migration_audit (
                    user_id,
                    old_base44_balance,
                    migrated_pg_balance,
                    status
                  )
                  VALUES (
                    $1,
                    $2,
                    $3,
                    'skipped_exists'
                  )
                  ON CONFLICT (user_id)
                  DO NOTHING
                `,
                [
                  user.id,
                  base44Balance,
                  pgBalance,
                ]
              );
            }

            continue;
          }

          // ------------------------------------------------------
          // DRY RUN
          // ------------------------------------------------------

          if (dryRun) {
            summary.would_migrate++;

            summary.total_ngn_migrated +=
              base44Balance;

            continue;
          }

          // ------------------------------------------------------
          // REAL MIGRATION
          // ------------------------------------------------------

          if (
            existingBalance !==
            null
          ) {
            // Existing wallet is zero.
            // Update only if it is STILL zero.
            await db.query(
              `
                UPDATE wallets
                SET
                  balance = $1,
                  updated_at = NOW()
                WHERE user_id = $2
                  AND balance = 0
              `,
              [
                base44Balance,
                user.id,
              ]
            );
          } else {
            // No wallet exists.
            await db.query(
              `
                INSERT INTO wallets (
                  user_id,
                  balance,
                  updated_at
                )
                VALUES (
                  $1,
                  $2,
                  NOW()
                )
                ON CONFLICT (user_id)
                DO NOTHING
              `,
              [
                user.id,
                base44Balance,
              ]
            );
          }

          // ------------------------------------------------------
          // Read back the wallet.
          // Never assume the previous write succeeded.
          // ------------------------------------------------------

          const verifyResult =
            await db.query(
              `
                SELECT balance
                FROM wallets
                WHERE user_id = $1
              `,
              [user.id]
            );

          if (
            verifyResult.rows
              .length === 0
          ) {
            summary.errors++;

            summary.error_details.push({
              user_id: user.id,
              error:
                "Wallet not found after migration.",
            });

            continue;
          }

          const finalBalance =
            Number(
              verifyResult.rows[0]
                .balance
            );

          // ------------------------------------------------------
          // Successful migration
          // ------------------------------------------------------

          if (
            finalBalance ===
            base44Balance
          ) {
            summary.migrated++;

            summary.total_ngn_migrated +=
              base44Balance;

            await db.query(
              `
                INSERT INTO migration_audit (
                  user_id,
                  old_base44_balance,
                  migrated_pg_balance,
                  status
                )
                VALUES (
                  $1,
                  $2,
                  $3,
                  'migrated'
                )
                ON CONFLICT (user_id)
                DO NOTHING
              `,
              [
                user.id,
                base44Balance,
                finalBalance,
              ]
            );
          } else {
            // Something else changed the wallet.
            // Do not count it as a migration.
            summary.skipped_exists++;

            await db.query(
              `
                INSERT INTO migration_audit (
                  user_id,
                  old_base44_balance,
                  migrated_pg_balance,
                  status
                )
                VALUES (
                  $1,
                  $2,
                  $3,
                  'skipped_exists'
                )
                ON CONFLICT (user_id)
                DO NOTHING
              `,
              [
                user.id,
                base44Balance,
                finalBalance,
              ]
            );
          }
        } catch (error) {
          summary.errors++;

          summary.error_details.push({
            user_id: user.id,
            error: error.message,
          });

          if (!dryRun) {
            await db.query(
              `
                INSERT INTO migration_audit (
                  user_id,
                  old_base44_balance,
                  migrated_pg_balance,
                  status,
                  error_message
                )
                VALUES (
                  $1,
                  $2,
                  0,
                  'error',
                  $3
                )
                ON CONFLICT (user_id)
                DO NOTHING
              `,
              [
                user.id,
                base44Balance,
                error.message,
              ]
            ).catch(
              () => {}
            );
          }
        }
      }

      // --------------------------------------------------------
      // Final validation
      // --------------------------------------------------------

      if (
        !dryRun &&
        summary.total_ngn_migrated >
          summary.total_base44_balance_scanned
      ) {
        summary.validation_warning =
          "Migrated total exceeds scanned Base44 total. Investigate before switching the frontend.";
      }

      return res.json(
        summary
      );
    } catch (error) {
      console.error(
        "[migrate] Fatal error:",
        error
      );

      return res.status(500).json({
        error:
          "Migration failed: " +
          error.message,
        partial_summary:
          summary,
      });
    } finally {
      // ----------------------------------------------------------
      // Release advisory lock
      // ----------------------------------------------------------

      if (lockedClient) {
        try {
          await lockedClient.query(
            `
              SELECT pg_advisory_unlock($1)
            `,
            [MIGRATION_LOCK_KEY]
          );
        } catch (error) {
          console.error(
            "[migrate] Failed to release advisory lock:",
            error.message
          );
        }

        lockedClient.release();
      }
    }
  }
);

// ============================================================
// EXPORT ROUTER + SERVER-TO-SERVER VOICE HELPERS
// ============================================================

router.ensureReady = () => schemaReady;
router.authMiddleware = authMiddleware;
router.dbPool = pool;
router.bindCallBillingSession = bindCallBillingSession;
router.bindLatestCallBillingSession = bindLatestCallBillingSession;
router.chargeCallSessionFromTwilio = chargeCallSessionFromTwilio;
router.processFlutterwaveWebhook = async (transactionId) => {
  const transaction = await fetchFlutterwaveTransactionById(transactionId);
  if (!transaction || transaction.status !== "successful") {
    return { ok: true, ignored: true, reason: "transaction_not_successful" };
  }
  return applyVerifiedFlutterwaveCredit({
    transaction,
    requestedTransactionId: String(transactionId),
    expectedTxRef: String(transaction.tx_ref || ""),
  });
};
router.recordAdminActivity = recordAdminActivity;
router.reconcilePendingFlutterwavePayments = reconcilePendingFlutterwavePayments;
router.closePool = () => pool.end();

module.exports = router;