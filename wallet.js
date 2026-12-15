const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");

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

const pool = new Pool({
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
      id                  TEXT PRIMARY KEY,
      user_id             TEXT NOT NULL,
      amount              NUMERIC(12,2) NOT NULL,
      tx_ref              TEXT NOT NULL UNIQUE,
      status              TEXT NOT NULL DEFAULT 'pending',
      flw_transaction_id  TEXT UNIQUE,
      created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      credited_at         TIMESTAMPTZ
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

    ALTER TABLE call_charges
      ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'NGN';

    CREATE UNIQUE INDEX IF NOT EXISTS ux_call_charges_provider_call_id
      ON call_charges(provider_call_id)
      WHERE provider_call_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS voice_call_sessions (
      call_sid TEXT PRIMARY KEY,
      caller_user_id TEXT NOT NULL,
      caller_identity TEXT NOT NULL,
      destination TEXT NOT NULL,
      call_type TEXT NOT NULL CHECK (call_type IN ('internal', 'external')),
      status TEXT NOT NULL DEFAULT 'initiated',
      dial_call_sid TEXT,
      dial_status TEXT,
      duration_seconds INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_voice_call_sessions_user_created
      ON voice_call_sessions(caller_user_id, created_at DESC);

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

    CREATE TABLE IF NOT EXISTS private_identities (
      user_id TEXT PRIMARY KEY,
      gc_id TEXT NOT NULL UNIQUE CHECK (gc_id ~ '^GC-[0-9]{8}
      old_base44_balance   NUMERIC(12,2) NOT NULL,
      migrated_pg_balance  NUMERIC(12,2) NOT NULL DEFAULT 0,
      status               TEXT NOT NULL,
      error_message        TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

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
function createRateLimiter({ windowMs, max, key = (req) => req.ip, message }) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const bucketKey = String(key(req) || "unknown");
    let bucket = buckets.get(bucketKey);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    res.set("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ error: message || "Too many requests. Please try again shortly." });
    }
    if (buckets.size > 5000) {
      for (const [key, value] of buckets) if (now >= value.resetAt) buckets.delete(key);
    }
    return next();
  };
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

const NETWORK_PREFIXES = {
  MTN: [
    "0703",
    "0706",
    "0803",
    "0806",
    "0810",
    "0813",
    "0814",
    "0816",
    "0903",
    "0906",
    "0913",
    "0916",
  ],

  Airtel: [
    "0701",
    "0708",
    "0802",
    "0808",
    "0812",
    "0901",
    "0902",
    "0904",
    "0907",
    "0912",
  ],

  Glo: [
    "0705",
    "0805",
    "0807",
    "0811",
    "0815",
    "0905",
    "0915",
  ],

  "9mobile": [
    "0809",
    "0817",
    "0818",
    "0908",
    "0909",
  ],
};

function detectNetwork(phoneNumber) {
  if (!phoneNumber) {
    return "Other";
  }

  let number = String(phoneNumber)
    .trim();

  // Convert +2348012345678 → 08012345678
  number = number
    .replace(/^\+234/, "0")
    .replace(/^234/, "0");

  const prefix =
    number.substring(0, 4);

  for (const [
    network,
    prefixes,
  ] of Object.entries(
    NETWORK_PREFIXES
  )) {
    if (prefixes.includes(prefix)) {
      return network;
    }
  }

  return "Other";
}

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
// BILLING CALCULATIONS
// ============================================================

const BILLING_INCREMENT_SECONDS = 60;

function calculateBilledMinutes(
  durationSeconds
) {
  const seconds =
    Number(durationSeconds);

  if (
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return 0;
  }

  return (
    Math.ceil(
      seconds /
        BILLING_INCREMENT_SECONDS
    ) *
    (BILLING_INCREMENT_SECONDS /
      60)
  );
}

function calculateCost(
  billedMinutes,
  ratePerMinute
) {
  return Number(
    (
      billedMinutes *
      Number(ratePerMinute)
    ).toFixed(2)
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
// GET /private/ice-servers
// Short-lived Twilio Network Traversal Service credentials for WebRTC TURN.
// ============================================================

router.get(
  "/private/ice-servers",
  createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    key: (req) => req.authUserId || req.ip,
    message: "Too many ICE credential requests.",
  }),
  async (req, res) => {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY || !TWILIO_API_SECRET) {
      return res.status(503).json({ error: "Private-call relay credentials are not configured." });
    }
    try {
      const twilio = require("twilio");
      const client = twilio(TWILIO_API_KEY, TWILIO_API_SECRET, {
        accountSid: TWILIO_ACCOUNT_SID,
      });
      const token = await client.tokens.create({ ttl: 3600 });
      return res.json({
        iceServers: token.iceServers,
        ttl: Number(token.ttl || 3600),
      });
    } catch (error) {
      console.error("[private/ice-servers] Error:", error.message || error);
      return res.status(502).json({ error: "Could not obtain private-call relay credentials." });
    }
  }
);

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

    if (
      !Number.isFinite(amount) ||
      amount < 100
    ) {
      return res.status(400).json({
        error:
          "Minimum wallet funding amount is ₦100.",
      });
    }

    if (amount > 1000000) {
      return res.status(400).json({
        error:
          "Maximum wallet funding amount is ₦1,000,000.",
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

    if (!FLW_SECRET_KEY) {
      return res.status(500).json({
        error: "Flutterwave server configuration is missing.",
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

    const client = await pool.connect();

    try {
      // BEGIN MUST happen before SELECT ... FOR UPDATE so the intent lock
      // is held until COMMIT/ROLLBACK.
      await client.query("BEGIN");

      const intentResult = await client.query(
        `SELECT *
         FROM payment_intents
         WHERE tx_ref = $1
         FOR UPDATE`,
        [String(tx_ref)]
      );

      if (intentResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          credited: false,
          error: "Unknown payment intent.",
        });
      }

      const intent = intentResult.rows[0];

      if (intent.user_id !== userId) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          credited: false,
          error: "Payment intent does not belong to this account.",
        });
      }

      if (transaction.tx_ref !== intent.tx_ref) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Transaction reference mismatch.",
        });
      }

      const paidAmount = Number(transaction.amount);
      const expectedAmount = Number(intent.amount);

      if (!Number.isFinite(paidAmount) || paidAmount !== expectedAmount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Payment amount mismatch.",
        });
      }

      if (transaction.currency !== "NGN") {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Payment currency must be NGN.",
        });
      }

      // The intent row is locked, so only one concurrent request for the same
      // tx_ref can pass this status check at a time.
      if (intent.status === "credited") {
        // A replay is idempotent only for the exact Flutterwave transaction
        // already recorded against this intent. A different successful
        // transaction must never be reported as this user's prior credit.
        const verifiedTransactionId = String(transaction.id || transaction_id);
        if (!intent.flw_transaction_id || String(intent.flw_transaction_id) !== verifiedTransactionId) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            credited: false,
            error: "This payment intent was already credited by a different transaction.",
          });
        }

        await client.query("ROLLBACK");
        const balanceResult = await pool.query(
          "SELECT balance FROM wallets WHERE user_id = $1",
          [userId]
        );
        return res.json({
          credited: true,
          idempotent: true,
          amount: expectedAmount,
          newBalance: Number(balanceResult.rows[0]?.balance || 0),
        });
      }

      if (intent.status !== "pending") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          credited: false,
          error: "This payment intent is not eligible for credit.",
        });
      }

      // Lock/create the authenticated user's wallet inside this transaction.
      await client.query(
        `INSERT INTO wallets (user_id, balance)
         VALUES ($1, 0)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );

      const walletResult = await client.query(
        `SELECT balance
         FROM wallets
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );

      const currentBalance = Number(walletResult.rows[0]?.balance || 0);

      const creditId =
        "cr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10);

      try {
        await client.query(
          `INSERT INTO funding_credits (
             id, user_id, amount, tx_ref, flw_transaction_id, flw_ref, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'successful')`,
          [
            creditId,
            userId,
            expectedAmount,
            intent.tx_ref,
            String(transaction.id || transaction_id),
            transaction.flw_ref || flw_ref || null,
          ]
        );
      } catch (error) {
        if (error.code === "23505") {
          // A uniqueness error aborts the current PostgreSQL transaction.
          // Roll it back before checking whether this was a legitimate replay.
          await client.query("ROLLBACK");
          const existingCredit = await pool.query(
            `SELECT user_id, tx_ref, amount, status
             FROM funding_credits
             WHERE flw_transaction_id = $1`,
            [String(transaction.id || transaction_id)]
          );

          // A duplicate Flutterwave transaction is successful only when the
          // existing ledger row belongs to this same user and payment intent.
          const existing = existingCredit.rows[0];
          if (
            existing &&
            existing.user_id === userId &&
            existing.tx_ref === intent.tx_ref &&
            Number(existing.amount) === expectedAmount &&
            existing.status === "successful"
          ) {
            const existingBalance = await pool.query(
              "SELECT balance FROM wallets WHERE user_id = $1",
              [userId]
            );
            return res.json({
              credited: true,
              idempotent: true,
              amount: expectedAmount,
              newBalance: Number(existingBalance.rows[0]?.balance || 0),
            });
          }

          return res.status(409).json({
            credited: false,
            error: "This Flutterwave transaction has already been used.",
          });
        }
        throw error;
      }

      const newBalance = currentBalance + expectedAmount;

      await client.query(
        `UPDATE wallets
         SET balance = $1, updated_at = NOW()
         WHERE user_id = $2`,
        [newBalance, userId]
      );

      const markResult = await client.query(
        `UPDATE payment_intents
         SET status = 'credited',
             flw_transaction_id = $1,
             credited_at = NOW()
         WHERE id = $2
           AND status = 'pending'`,
        [String(transaction.id || transaction_id), intent.id]
      );

      if (markResult.rowCount !== 1) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          credited: false,
          error: "Payment intent state changed before the credit could be committed.",
        });
      }

      await client.query("COMMIT");

      return res.json({
        credited: true,
        amount: expectedAmount,
        newBalance,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[wallet/credit] Error:", error);
      return res.status(500).json({
        credited: false,
        error: "Server error while crediting wallet.",
      });
    } finally {
      client.release();
    }
  }
);

// ============================================================
// POST /wallet/precall
// ============================================================

router.post(
  "/wallet/precall",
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
        const availableBilledMinutes = Math.floor(availableBalance / ratePerMinute);

        if (availableBilledMinutes < 1) {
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
        maxDurationSeconds = Math.min(
          14399,
          Math.max(59, availableBilledMinutes * 60 - 1)
        );
        const reservedForCall = Number(
          ((Math.floor(maxDurationSeconds / 60) + 1) * ratePerMinute).toFixed(2)
        );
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

function normalizeNigerianNumber(value) {
  let number = String(value || "").trim().replace(/[\s().-]/g, "");
  if (number.startsWith("00")) number = "+" + number.slice(2);
  if (number.startsWith("234")) number = "+" + number;
  if (/^0\d{10}$/.test(number)) number = "+234" + number.slice(1);
  return /^\+234\d{10}$/.test(number) ? number : null;
}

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
             SELECT SUM(reserved_amount)
             FROM call_billing_sessions
             WHERE user_id = $2
               AND status IN ('ready', 'initiated', 'billing_review')
               AND expires_at > NOW()
               AND parent_call_sid IS DISTINCT FROM $3
           ), 0)`,
        [cost, session.user_id, parentCallSid]
      );
      if (deduct.rowCount !== 1) {
        await client.query(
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
         WHERE id = $1`,
        [session.id, verifiedCall.providerCallId, verifiedCall.durationSeconds,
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
          admin_user_id: adjustment.admin_user_id,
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
      const [summaryResult, mismatchResult, pendingResult] = await Promise.all([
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
           LEFT JOIN credits c ON c.user_id = ids.user_id
           LEFT JOIN charges ch ON ch.user_id = ids.user_id
           LEFT JOIN adjustments a ON a.user_id = ids.user_id
           WHERE ABS(COALESCE(w.balance, 0) -
             (COALESCE(m.migrated_pg_balance, 0)
              + COALESCE(c.amount, 0)
              - COALESCE(ch.amount, 0)
              + COALESCE(a.amount, 0))) > 0.01
              OR (w.user_id IS NULL AND
                (COALESCE(m.migrated_pg_balance, 0)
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
          `SELECT COUNT(*)::integer AS pending_count,
                  COALESCE(SUM(amount), 0)::numeric(14,2) AS pending_amount
           FROM payment_intents
           WHERE status = 'pending'`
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
          note: "Pending intents are not treated as wallet credits.",
        },
        mismatches: mismatchResult.rows.map((row) => ({
          userId: row.user_id,
          actualBalance: Number(row.actual_balance || 0),
          expectedBalance: Number(row.expected_balance || 0),
          missingWallet: row.missing_wallet === true,
        })),
        source: "neon_wallets_funding_credits_call_charges_wallet_adjustments_migration_audit",
      });
    } catch (error) {
      console.error("[wallet/admin/reconciliation] Error:", error.message || error);
      return res.status(500).json({ error: "Could not reconcile wallet balances." });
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
                s.destination, s.call_type, s.status, s.dial_call_sid,
                s.dial_status, s.duration_seconds, s.created_at, s.ended_at,
                c.amount AS charged_amount,
                b.status AS billing_session_status,
                CASE
                  WHEN c.id IS NOT NULL THEN 'charged'
                  WHEN b.status = 'billing_review' THEN 'review_required'
                  WHEN b.status = 'not_billable' THEN 'not_billable'
                  WHEN s.call_type = 'external' AND s.dial_status = 'completed' THEN 'not_charged'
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

          const walletResult =
            await db.query(
              `
                SELECT balance
                FROM wallets
                WHERE user_id = $1
              `,
              [user.id]
            );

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
                [
                  user.id,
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
router.bindCallBillingSession = bindCallBillingSession;
router.bindLatestCallBillingSession = bindLatestCallBillingSession;
router.chargeCallSessionFromTwilio = chargeCallSessionFromTwilio;

module.exports = router;
),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'disabled')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS private_directory (
      gc_id TEXT PRIMARY KEY REFERENCES private_identities(gc_id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS private_devices (
      device_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id TEXT NOT NULL REFERENCES private_identities(user_id) ON DELETE CASCADE,
      device_type TEXT NOT NULL DEFAULT 'web',
      device_name TEXT,
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_private_devices_user_status
      ON private_devices(user_id, status);

    CREATE TABLE IF NOT EXISTS private_call_sessions (
      call_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      caller_user_id TEXT NOT NULL REFERENCES private_identities(user_id),
      receiver_user_id TEXT NOT NULL REFERENCES private_identities(user_id),
      status TEXT NOT NULL DEFAULT 'ringing'
        CHECK (status IN ('ringing', 'accepted', 'rejected', 'missed', 'ended', 'failed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      answered_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      ended_by_user_id TEXT REFERENCES private_identities(user_id),
      CHECK (caller_user_id <> receiver_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_private_calls_caller_created
      ON private_call_sessions(caller_user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_private_calls_receiver_created
      ON private_call_sessions(receiver_user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS private_call_signals (
      id BIGINT PRIMARY KEY,
      call_id UUID NOT NULL REFERENCES private_call_sessions(call_id) ON DELETE CASCADE,
      sender_user_id TEXT NOT NULL REFERENCES private_identities(user_id),
      recipient_user_id TEXT NOT NULL REFERENCES private_identities(user_id),
      signal_type TEXT NOT NULL
        CHECK (signal_type IN ('offer', 'answer', 'ice-candidate', 'reject', 'hangup')),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(payload) = 'object'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes'),
      CHECK (sender_user_id <> recipient_user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_private_signals_recipient_expiry
      ON private_call_signals(recipient_user_id, expires_at);

    CREATE SEQUENCE IF NOT EXISTS private_call_signals_id_seq;
    ALTER TABLE private_call_signals
      ALTER COLUMN id SET DEFAULT nextval('private_call_signals_id_seq');
    DO $
    DECLARE
      sequence_called BOOLEAN;
      next_id BIGINT;
    BEGIN
      SELECT is_called INTO sequence_called FROM private_call_signals_id_seq;
      IF NOT sequence_called THEN
        SELECT COALESCE(MAX(id), 0) + 1 INTO next_id FROM private_call_signals;
        PERFORM setval('private_call_signals_id_seq', next_id, false);
      END IF;
    END $;

    CREATE TABLE IF NOT EXISTS private_gc_counter (
      id SMALLINT PRIMARY KEY CHECK (id = 1),
      value BIGINT NOT NULL
    );
    INSERT INTO private_gc_counter (id, value)
      VALUES (1, 10000000)
      ON CONFLICT (id) DO NOTHING;

    CREATE TABLE IF NOT EXISTS migration_audit (
      user_id              TEXT PRIMARY KEY,
      old_base44_balance   NUMERIC(12,2) NOT NULL,
      migrated_pg_balance  NUMERIC(12,2) NOT NULL DEFAULT 0,
      status               TEXT NOT NULL,
      error_message        TEXT,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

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
function createRateLimiter({ windowMs, max, key = (req) => req.ip, message }) {
  const buckets = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const bucketKey = String(key(req) || "unknown");
    let bucket = buckets.get(bucketKey);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(bucketKey, bucket);
    }
    bucket.count += 1;
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(Math.max(0, max - bucket.count)));
    res.set("RateLimit-Reset", String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({ error: message || "Too many requests. Please try again shortly." });
    }
    if (buckets.size > 5000) {
      for (const [key, value] of buckets) if (now >= value.resetAt) buckets.delete(key);
    }
    return next();
  };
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

const NETWORK_PREFIXES = {
  MTN: [
    "0703",
    "0706",
    "0803",
    "0806",
    "0810",
    "0813",
    "0814",
    "0816",
    "0903",
    "0906",
    "0913",
    "0916",
  ],

  Airtel: [
    "0701",
    "0708",
    "0802",
    "0808",
    "0812",
    "0901",
    "0902",
    "0904",
    "0907",
    "0912",
  ],

  Glo: [
    "0705",
    "0805",
    "0807",
    "0811",
    "0815",
    "0905",
    "0915",
  ],

  "9mobile": [
    "0809",
    "0817",
    "0818",
    "0908",
    "0909",
  ],
};

function detectNetwork(phoneNumber) {
  if (!phoneNumber) {
    return "Other";
  }

  let number = String(phoneNumber)
    .trim();

  // Convert +2348012345678 → 08012345678
  number = number
    .replace(/^\+234/, "0")
    .replace(/^234/, "0");

  const prefix =
    number.substring(0, 4);

  for (const [
    network,
    prefixes,
  ] of Object.entries(
    NETWORK_PREFIXES
  )) {
    if (prefixes.includes(prefix)) {
      return network;
    }
  }

  return "Other";
}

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
// BILLING CALCULATIONS
// ============================================================

const BILLING_INCREMENT_SECONDS = 60;

function calculateBilledMinutes(
  durationSeconds
) {
  const seconds =
    Number(durationSeconds);

  if (
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return 0;
  }

  return (
    Math.ceil(
      seconds /
        BILLING_INCREMENT_SECONDS
    ) *
    (BILLING_INCREMENT_SECONDS /
      60)
  );
}

function calculateCost(
  billedMinutes,
  ratePerMinute
) {
  return Number(
    (
      billedMinutes *
      Number(ratePerMinute)
    ).toFixed(2)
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
// GET /private/ice-servers
// Short-lived Twilio Network Traversal Service credentials for WebRTC TURN.
// ============================================================

router.get(
  "/private/ice-servers",
  createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    key: (req) => req.authUserId || req.ip,
    message: "Too many ICE credential requests.",
  }),
  async (req, res) => {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY || !TWILIO_API_SECRET) {
      return res.status(503).json({ error: "Private-call relay credentials are not configured." });
    }
    try {
      const twilio = require("twilio");
      const client = twilio(TWILIO_API_KEY, TWILIO_API_SECRET, {
        accountSid: TWILIO_ACCOUNT_SID,
      });
      const token = await client.tokens.create({ ttl: 3600 });
      return res.json({
        iceServers: token.iceServers,
        ttl: Number(token.ttl || 3600),
      });
    } catch (error) {
      console.error("[private/ice-servers] Error:", error.message || error);
      return res.status(502).json({ error: "Could not obtain private-call relay credentials." });
    }
  }
);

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

    if (
      !Number.isFinite(amount) ||
      amount < 100
    ) {
      return res.status(400).json({
        error:
          "Minimum wallet funding amount is ₦100.",
      });
    }

    if (amount > 1000000) {
      return res.status(400).json({
        error:
          "Maximum wallet funding amount is ₦1,000,000.",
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

    if (!FLW_SECRET_KEY) {
      return res.status(500).json({
        error: "Flutterwave server configuration is missing.",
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

    const client = await pool.connect();

    try {
      // BEGIN MUST happen before SELECT ... FOR UPDATE so the intent lock
      // is held until COMMIT/ROLLBACK.
      await client.query("BEGIN");

      const intentResult = await client.query(
        `SELECT *
         FROM payment_intents
         WHERE tx_ref = $1
         FOR UPDATE`,
        [String(tx_ref)]
      );

      if (intentResult.rows.length === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({
          credited: false,
          error: "Unknown payment intent.",
        });
      }

      const intent = intentResult.rows[0];

      if (intent.user_id !== userId) {
        await client.query("ROLLBACK");
        return res.status(403).json({
          credited: false,
          error: "Payment intent does not belong to this account.",
        });
      }

      if (transaction.tx_ref !== intent.tx_ref) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Transaction reference mismatch.",
        });
      }

      const paidAmount = Number(transaction.amount);
      const expectedAmount = Number(intent.amount);

      if (!Number.isFinite(paidAmount) || paidAmount !== expectedAmount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Payment amount mismatch.",
        });
      }

      if (transaction.currency !== "NGN") {
        await client.query("ROLLBACK");
        return res.status(400).json({
          credited: false,
          error: "Payment currency must be NGN.",
        });
      }

      // The intent row is locked, so only one concurrent request for the same
      // tx_ref can pass this status check at a time.
      if (intent.status === "credited") {
        // A replay is idempotent only for the exact Flutterwave transaction
        // already recorded against this intent. A different successful
        // transaction must never be reported as this user's prior credit.
        const verifiedTransactionId = String(transaction.id || transaction_id);
        if (!intent.flw_transaction_id || String(intent.flw_transaction_id) !== verifiedTransactionId) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            credited: false,
            error: "This payment intent was already credited by a different transaction.",
          });
        }

        await client.query("ROLLBACK");
        const balanceResult = await pool.query(
          "SELECT balance FROM wallets WHERE user_id = $1",
          [userId]
        );
        return res.json({
          credited: true,
          idempotent: true,
          amount: expectedAmount,
          newBalance: Number(balanceResult.rows[0]?.balance || 0),
        });
      }

      if (intent.status !== "pending") {
        await client.query("ROLLBACK");
        return res.status(409).json({
          credited: false,
          error: "This payment intent is not eligible for credit.",
        });
      }

      // Lock/create the authenticated user's wallet inside this transaction.
      await client.query(
        `INSERT INTO wallets (user_id, balance)
         VALUES ($1, 0)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId]
      );

      const walletResult = await client.query(
        `SELECT balance
         FROM wallets
         WHERE user_id = $1
         FOR UPDATE`,
        [userId]
      );

      const currentBalance = Number(walletResult.rows[0]?.balance || 0);

      const creditId =
        "cr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 10);

      try {
        await client.query(
          `INSERT INTO funding_credits (
             id, user_id, amount, tx_ref, flw_transaction_id, flw_ref, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'successful')`,
          [
            creditId,
            userId,
            expectedAmount,
            intent.tx_ref,
            String(transaction.id || transaction_id),
            transaction.flw_ref || flw_ref || null,
          ]
        );
      } catch (error) {
        if (error.code === "23505") {
          // A uniqueness error aborts the current PostgreSQL transaction.
          // Roll it back before checking whether this was a legitimate replay.
          await client.query("ROLLBACK");
          const existingCredit = await pool.query(
            `SELECT user_id, tx_ref, amount, status
             FROM funding_credits
             WHERE flw_transaction_id = $1`,
            [String(transaction.id || transaction_id)]
          );

          // A duplicate Flutterwave transaction is successful only when the
          // existing ledger row belongs to this same user and payment intent.
          const existing = existingCredit.rows[0];
          if (
            existing &&
            existing.user_id === userId &&
            existing.tx_ref === intent.tx_ref &&
            Number(existing.amount) === expectedAmount &&
            existing.status === "successful"
          ) {
            const existingBalance = await pool.query(
              "SELECT balance FROM wallets WHERE user_id = $1",
              [userId]
            );
            return res.json({
              credited: true,
              idempotent: true,
              amount: expectedAmount,
              newBalance: Number(existingBalance.rows[0]?.balance || 0),
            });
          }

          return res.status(409).json({
            credited: false,
            error: "This Flutterwave transaction has already been used.",
          });
        }
        throw error;
      }

      const newBalance = currentBalance + expectedAmount;

      await client.query(
        `UPDATE wallets
         SET balance = $1, updated_at = NOW()
         WHERE user_id = $2`,
        [newBalance, userId]
      );

      const markResult = await client.query(
        `UPDATE payment_intents
         SET status = 'credited',
             flw_transaction_id = $1,
             credited_at = NOW()
         WHERE id = $2
           AND status = 'pending'`,
        [String(transaction.id || transaction_id), intent.id]
      );

      if (markResult.rowCount !== 1) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          credited: false,
          error: "Payment intent state changed before the credit could be committed.",
        });
      }

      await client.query("COMMIT");

      return res.json({
        credited: true,
        amount: expectedAmount,
        newBalance,
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[wallet/credit] Error:", error);
      return res.status(500).json({
        credited: false,
        error: "Server error while crediting wallet.",
      });
    } finally {
      client.release();
    }
  }
);

// ============================================================
// POST /wallet/precall
// ============================================================

router.post(
  "/wallet/precall",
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
        const availableBilledMinutes = Math.floor(availableBalance / ratePerMinute);

        if (availableBilledMinutes < 1) {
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
        maxDurationSeconds = Math.min(
          14399,
          Math.max(59, availableBilledMinutes * 60 - 1)
        );
        const reservedForCall = Number(
          ((Math.floor(maxDurationSeconds / 60) + 1) * ratePerMinute).toFixed(2)
        );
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

function normalizeNigerianNumber(value) {
  let number = String(value || "").trim().replace(/[\s().-]/g, "");
  if (number.startsWith("00")) number = "+" + number.slice(2);
  if (number.startsWith("234")) number = "+" + number;
  if (/^0\d{10}$/.test(number)) number = "+234" + number.slice(1);
  return /^\+234\d{10}$/.test(number) ? number : null;
}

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
             SELECT SUM(reserved_amount)
             FROM call_billing_sessions
             WHERE user_id = $2
               AND status IN ('ready', 'initiated', 'billing_review')
               AND expires_at > NOW()
               AND parent_call_sid IS DISTINCT FROM $3
           ), 0)`,
        [cost, session.user_id, parentCallSid]
      );
      if (deduct.rowCount !== 1) {
        await client.query(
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
         WHERE id = $1`,
        [session.id, verifiedCall.providerCallId, verifiedCall.durationSeconds,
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
          admin_user_id: adjustment.admin_user_id,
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
      const [summaryResult, mismatchResult, pendingResult] = await Promise.all([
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
           LEFT JOIN credits c ON c.user_id = ids.user_id
           LEFT JOIN charges ch ON ch.user_id = ids.user_id
           LEFT JOIN adjustments a ON a.user_id = ids.user_id
           WHERE ABS(COALESCE(w.balance, 0) -
             (COALESCE(m.migrated_pg_balance, 0)
              + COALESCE(c.amount, 0)
              - COALESCE(ch.amount, 0)
              + COALESCE(a.amount, 0))) > 0.01
              OR (w.user_id IS NULL AND
                (COALESCE(m.migrated_pg_balance, 0)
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
          `SELECT COUNT(*)::integer AS pending_count,
                  COALESCE(SUM(amount), 0)::numeric(14,2) AS pending_amount
           FROM payment_intents
           WHERE status = 'pending'`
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
          note: "Pending intents are not treated as wallet credits.",
        },
        mismatches: mismatchResult.rows.map((row) => ({
          userId: row.user_id,
          actualBalance: Number(row.actual_balance || 0),
          expectedBalance: Number(row.expected_balance || 0),
          missingWallet: row.missing_wallet === true,
        })),
        source: "neon_wallets_funding_credits_call_charges_wallet_adjustments_migration_audit",
      });
    } catch (error) {
      console.error("[wallet/admin/reconciliation] Error:", error.message || error);
      return res.status(500).json({ error: "Could not reconcile wallet balances." });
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
                s.destination, s.call_type, s.status, s.dial_call_sid,
                s.dial_status, s.duration_seconds, s.created_at, s.ended_at,
                c.amount AS charged_amount,
                b.status AS billing_session_status,
                CASE
                  WHEN c.id IS NOT NULL THEN 'charged'
                  WHEN b.status = 'billing_review' THEN 'review_required'
                  WHEN b.status = 'not_billable' THEN 'not_billable'
                  WHEN s.call_type = 'external' AND s.dial_status = 'completed' THEN 'not_charged'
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

          const walletResult =
            await db.query(
              `
                SELECT balance
                FROM wallets
                WHERE user_id = $1
              `,
              [user.id]
            );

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
                [
                  user.id,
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
router.bindCallBillingSession = bindCallBillingSession;
router.bindLatestCallBillingSession = bindLatestCallBillingSession;
router.chargeCallSessionFromTwilio = chargeCallSessionFromTwilio;

module.exports = router;
