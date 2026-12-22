const express = require("express");
const cors = require("cors");
const twilio = require("twilio");
const { createConfiguredPool } = require("./db-pool");
const walletRouter = require("./wallet");
const privateRouter = require("./private");
const { createPostgresRateLimiter } = require("./rate-limiter");
const { normalizeNigerianNumber } = require("./billing-utils");
const { isVoiceIdentityPairAllowed } = require("./voice-utils");
const { isValidFlutterwaveWebhookSignature } = require("./payment-utils");

const app = express();

// ============================================================
// MIDDLEWARE
// ============================================================

// Render terminates TLS and forwards the original client address.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Baseline security headers for API responses. No restrictive CSP is set here
// because the browser client loads Twilio and payment SDK resources separately.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "microphone=(self), camera=(), geolocation=()");
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (
    req.path === "/token" ||
    req.path.startsWith("/wallet/") ||
    req.path.startsWith("/private/")
  ) {
    res.setHeader("Cache-Control", "no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
  }
  return next();
});

const allowedOrigins = new Set([
  "https://globalcaller.base44.app",
  ...String(process.env.GLOBALCALL_ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
]);

app.use(cors({
  origin(origin, callback) {
    // Non-browser requests (including Twilio webhooks) do not send Origin.
    if (!origin || allowedOrigins.has(origin)) return callback(null, true);
    return callback(new Error("Origin not allowed by CORS"));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Authorization", "Content-Type", "X-App-Id", "X-Device-Id"],
  credentials: false,
  maxAge: 600,
}));
app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

// ============================================================
// ENVIRONMENT VARIABLES
// ============================================================

// Trim environment values so trailing spaces/newlines pasted into Render do not
// corrupt Twilio credential signing or webhook validation.
const envValue = (name) => String(process.env[name] || "").trim();
const TWILIO_ACCOUNT_SID = envValue("TWILIO_ACCOUNT_SID");
const TWILIO_API_KEY = envValue("TWILIO_API_KEY");
const TWILIO_API_SECRET = envValue("TWILIO_API_SECRET");
const TWILIO_TWIML_APP_SID = envValue("TWILIO_TWIML_APP_SID");
const TWILIO_CALLER_ID = envValue("TWILIO_CALLER_ID");
const TWILIO_AUTH_TOKEN = envValue("TWILIO_AUTH_TOKEN");
const BASE44_APP_ID = envValue("BASE44_APP_ID");
const DATABASE_URL = envValue("DATABASE_URL");
const FLW_SECRET_HASH = envValue("FLW_SECRET_HASH");

// Internal-call authorization directory. Entries are populated only after
// /token validates a real Base44 session; Twilio webhooks can then authorize
// both the caller and recipient without trusting browser-supplied identities.
let secureDatabaseUrl = DATABASE_URL;
if (DATABASE_URL && process.env.NODE_ENV === "production") {
  const parsedDatabaseUrl = new URL(DATABASE_URL);
  parsedDatabaseUrl.searchParams.set("sslmode", "verify-full");
  secureDatabaseUrl = parsedDatabaseUrl.toString();
}
const identityPool = createConfiguredPool({
  connectionString: secureDatabaseUrl,
  ssl: process.env.NODE_ENV === "production"
    ? { rejectUnauthorized: true }
    : false,
});
const voiceIdentitySchemaReady = identityPool.query(`
  CREATE TABLE IF NOT EXISTS voice_identities (
    identity TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'disabled')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_voice_identities_user_status
    ON voice_identities(user_id, status);
`).then(() => {
  console.log("[voice] identity authorization schema ready");
}).then(() => true).catch((error) => {
  console.error("[voice] identity authorization schema failed:", error.message);
  return false;
});

// Shared PostgreSQL-backed rate limiting works consistently across backend instances.
const tokenRateLimit = createPostgresRateLimiter({
  pool: walletRouter.dbPool,
  namespace: "voice-token",
  windowMs: 60 * 1000,
  max: 20,
  key: (req) => req.ip,
  message: "Too many voice-token requests. Please wait before trying again.",
});
// ============================================================
// BASE44 AUTH FOR VOICE TOKEN
// ============================================================

let createBase44Client = null;

async function getCreateClient() {
  if (!createBase44Client) {
    const module = await import("@base44/sdk");
    createBase44Client = module.createClient;
  }
  return createBase44Client;
}

async function requireBase44User(req, res, next) {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing authentication token" });
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return res.status(401).json({ error: "Invalid authentication token" });
  }

  if (!BASE44_APP_ID) {
    return res.status(500).json({ error: "BASE44_APP_ID is not configured" });
  }

  try {
    const createClient = await getCreateClient();
    const base44 = createClient({
      appId: BASE44_APP_ID,
      token,
      serverUrl: "https://base44.app",
    });

    const user = await base44.auth.me();
    if (!user || !user.id) {
      return res.status(401).json({ error: "Invalid or expired authentication token" });
    }

    req.base44User = user;
    return next();
  } catch (error) {
    console.error("[voice/auth] token validation failed:", error.message);
    return res.status(401).json({ error: "Authentication failed" });
  }
}

// ============================================================
// HEALTH CHECK
// ============================================================

app.get("/", (req, res) => {
  res.send("GlobalCall backend running");
});

// ============================================================
// TWILIO TOKEN
// GET /token
//
// The token endpoint is authenticated with the Base44 access token.
// The browser cannot impersonate another GlobalCall user by choosing
// an arbitrary identity.
// ============================================================

app.get("/token", tokenRateLimit, requireBase44User, async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");

  try {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY || !TWILIO_API_SECRET || !TWILIO_TWIML_APP_SID) {
      return res.status(500).json({
        error: "Twilio server configuration is incomplete. Required: TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, TWILIO_TWIML_APP_SID.",
      });
    }

    const user = req.base44User;
    const requestedIdentity = String(req.query.identity || "").trim();
    const allowedIdentities = new Set(
      [user.id, user.globalcall_number, user.extension, user.username, user.email]
        .filter(Boolean)
        .map((value) => String(value).trim())
    );
    const identity = requestedIdentity
      ? requestedIdentity
      : String(user.globalcall_number || user.extension || user.id).trim();

    if (!identity || identity.length > 121 || !/^[A-Za-z0-9_.:@+-]+$/.test(identity)) {
      return res.status(400).json({
        error: "The voice identity is invalid. Use a short identity containing only letters, numbers, underscores, dots, colons, @, +, or hyphens.",
      });
    }
    if (!allowedIdentities.has(identity)) {
      return res.status(403).json({
        error: "The requested voice identity does not belong to this account.",
      });
    }

    // Keep the internal-call directory synchronized from authenticated sessions.
    // Inactive accounts are disabled and cannot obtain new voice tokens.
    if (!(await voiceIdentitySchemaReady)) {
      return res.status(503).json({ error: "Internal calling authorization is temporarily unavailable." });
    }
    const accountActive = user.account_status !== "inactive";
    await identityPool.query(
      `INSERT INTO voice_identities (identity, user_id, status, updated_at)
       SELECT value, $2, $3, NOW()
       FROM UNNEST($1::text[]) AS value
       ON CONFLICT (identity)
       DO UPDATE SET
         status = CASE
           WHEN EXCLUDED.status = 'disabled' THEN 'disabled'
           ELSE voice_identities.status
         END,
         updated_at = NOW()
       WHERE voice_identities.user_id = EXCLUDED.user_id`,
      [Array.from(allowedIdentities), user.id, accountActive ? "active" : "disabled"]
    );

    if (!accountActive) {
      return res.status(403).json({
        error: "This account is inactive. Contact support to restore calling access.",
      });
    }

    // A disabled identity stays disabled until an administrator explicitly
    // restores it. Never let a routine token request reactivate it or take over
    // an identity string that belongs to another Base44 account.
    const identityOwner = await identityPool.query(
      "SELECT user_id,status FROM voice_identities WHERE identity=$1",
      [identity]
    );
    if (!identityOwner.rows[0] || identityOwner.rows[0].user_id !== user.id) {
      return res.status(403).json({ error: "This voice identity is not assigned to this account." });
    }
    if (identityOwner.rows[0].status !== "active") {
      return res.status(403).json({ error: "This voice identity is disabled. Contact support to restore calling access." });
    }

    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;
    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: TWILIO_TWIML_APP_SID,
      incomingAllow: true,
    });
    const token = new AccessToken(
      TWILIO_ACCOUNT_SID,
      TWILIO_API_KEY,
      TWILIO_API_SECRET,
      { identity, ttl: 3600 }
    );
    token.addGrant(voiceGrant);

    const jwt = token.toJwt();
    console.log("[token] Voice token issued successfully; ttl=3600s");
    return res.json({ token: jwt, identity, expires_in: 3600 });
  } catch (error) {
    const message = error && error.message ? error.message : "Unknown token generation error";
    console.error("[token] Token generation failed:", message);
    return res.status(500).json({
      error: message.startsWith("TWILIO_") || message.startsWith("Twilio ")
        ? message
        : "Failed to generate Twilio token. Check the Twilio credential configuration.",
    });
  }
});

// ============================================================
// TWILIO VOICE WEBHOOK
// POST /voice
//
// Internal calls: client:IDENTITY
// Nigerian PSTN: +234XXXXXXXXXX / 0XXXXXXXXXX
//
// Twilio signature validation prevents arbitrary third parties from
// using this endpoint as an unauthenticated voice-routing endpoint.
// ============================================================

function validateTwilioWebhook(req) {
  if (!TWILIO_AUTH_TOKEN) return false;

  const signature = req.headers["x-twilio-signature"];
  if (!signature) return false;

  const forwardedProto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0];
  const host = req.get("host");
  const url = `${forwardedProto}://${host}${req.originalUrl}`;

  return twilio.validateRequest(
    TWILIO_AUTH_TOKEN,
    signature,
    url,
    req.body
  );
}

async function createVoiceCallSession({
  callSid,
  callerIdentity,
  receiverIdentity = null,
  destination,
  callType,
  direction = "outgoing",
}) {
  if (!(await voiceIdentitySchemaReady) || !(await walletRouter.ensureReady())) {
    throw new Error("Voice call session storage is unavailable.");
  }
  if (!/^CA[0-9a-fA-F]{32}$/.test(String(callSid || ""))) {
    throw new Error("Invalid Twilio parent CallSid.");
  }

  const client = await identityPool.connect();
  try {
    await client.query("BEGIN");
    const callerLookup = await client.query(
      "SELECT user_id FROM voice_identities WHERE identity=$1",
      [callerIdentity]
    );
    if (callerLookup.rows.length !== 1) {
      throw new Error("Caller identity is not authorized.");
    }

    let receiverUserId = null;
    if (receiverIdentity) {
      const receiverLookup = await client.query(
        "SELECT user_id FROM voice_identities WHERE identity=$1",
        [receiverIdentity]
      );
      if (receiverLookup.rows.length !== 1) {
        throw new Error("Receiver identity is not authorized.");
      }
      receiverUserId = receiverLookup.rows[0].user_id;
    }

    const lockIds = [callerLookup.rows[0].user_id, receiverUserId].filter(Boolean).sort();
    for (const userId of lockIds) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [userId]);
    }

    const caller = await client.query(
      "SELECT user_id FROM voice_identities WHERE identity=$1 AND status='active' FOR UPDATE",
      [callerIdentity]
    );
    if (caller.rows.length !== 1) {
      throw new Error("Caller identity is not active.");
    }

    if (receiverIdentity) {
      const receiver = await client.query(
        "SELECT user_id FROM voice_identities WHERE identity=$1 AND status='active' FOR UPDATE",
        [receiverIdentity]
      );
      if (receiver.rows.length !== 1) {
        throw new Error("Receiver identity is not active.");
      }
      receiverUserId = receiver.rows[0].user_id;
      if (receiverUserId === caller.rows[0].user_id) {
        throw new Error("A user cannot call another identity belonging to the same account.");
      }
    }

    await client.query(
      `INSERT INTO voice_call_sessions (
         call_sid, caller_user_id, receiver_user_id, caller_identity,
         destination, call_type, direction, status
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'initiated')
       ON CONFLICT (call_sid) DO NOTHING`,
      [callSid, caller.rows[0].user_id, receiverUserId, callerIdentity, destination, callType, direction]
    );
    await client.query("COMMIT");
    return caller.rows[0].user_id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

app.post("/voice", async (req, res) => {
  try {
    if (!validateTwilioWebhook(req)) {
      return res.status(403).type("text/plain").send("Invalid Twilio signature.");
    }

    const to = String(req.body.To || "").trim();
    const from = String(req.body.From || "").trim();
    const callerId = TWILIO_CALLER_ID;

    if (!callerId) {
      return res.status(500).type("text/plain").send("Twilio caller ID is not configured.");
    }

    const twiml = new twilio.twiml.VoiceResponse();

    if (!to) {
      twiml.say("No destination number provided.");
      return res.type("text/xml").send(twiml.toString());
    }

    const callbackUrl = `${req.protocol}://${req.get("host")}/voice/dial-status`;
    const dialOptions = {
      callerId,
      answerOnBridge: true,
      action: callbackUrl,
      method: "POST",
    };

    if (to.startsWith("client:")) {
      const clientId = to.replace(/^client:/, "").trim();
      const callerIdentity = from.startsWith("client:")
        ? from.slice("client:".length).trim()
        : "";

      if (!clientId || !/^[A-Za-z0-9_.:@+-]{1,128}$/.test(clientId)) {
        twiml.say("Invalid client destination.");
        twiml.hangup();
      } else if (!(await voiceIdentitySchemaReady)) {
        return res.status(503).type("text/plain").send("Internal calling authorization is temporarily unavailable.");
      } else if (from.startsWith("client:")) {
        // Client-to-client calls require both identities to be active in the
        // server-owned directory populated by authenticated /token requests.
        if (
          !callerIdentity ||
          !/^[A-Za-z0-9_.:@+-]{1,128}$/.test(callerIdentity) ||
          callerIdentity === clientId
        ) {
          twiml.say("Invalid internal call identity.");
          twiml.hangup();
        } else {
          const authorized = await identityPool.query(
            `SELECT identity, user_id
             FROM voice_identities
             WHERE identity = ANY($1::text[])
               AND status = 'active'`,
            [[callerIdentity, clientId]]
          );

          if (authorized.rows.length !== 2) {
            twiml.say("This internal call is not authorized or the user is unavailable.");
            twiml.hangup();
          } else if (!isVoiceIdentityPairAllowed(authorized.rows[0].user_id, authorized.rows[1].user_id)) {
            // A user may own several legacy voice aliases. Reject a call between
            // two aliases for the same account before session creation so the
            // webhook returns a normal TwiML hangup instead of an HTTP error.
            twiml.say("You cannot call another number belonging to your own account.");
            twiml.hangup();
          } else {
            await createVoiceCallSession({
              callSid: req.body.CallSid,
              callerIdentity,
              receiverIdentity: clientId,
              destination: `client:${clientId}`,
              callType: "internal",
            });
            const dial = twiml.dial(dialOptions);
            dial.client(clientId);
          }
        }
      } else {
        // Preserve inbound PSTN-to-client calling: authorize the destination
        // client while accepting the originating telephone caller.
        const recipient = await identityPool.query(
          `SELECT identity FROM voice_identities
           WHERE identity = $1 AND status = 'active'`,
          [clientId]
        );
        if (recipient.rows.length !== 1) {
          twiml.say("The requested user is unavailable.");
          twiml.hangup();
        } else {
          await createVoiceCallSession({
            callSid: req.body.CallSid,
            callerIdentity: clientId,
            destination: from || "Unknown caller",
            callType: "external",
            direction: "incoming",
          });
          const dial = twiml.dial(dialOptions);
          dial.client(clientId);
        }
      }
    } else {
      const nigeriaNumber = normalizeNigerianNumber(to);
      const callerIdentity = from.startsWith("client:")
        ? from.slice("client:".length).trim()
        : "";

      if (!nigeriaNumber) {
        twiml.say("Only Nigerian destination numbers are supported.");
        twiml.hangup();
      } else if (!callerIdentity) {
        twiml.say("This call is not authorized.");
        twiml.hangup();
      } else {
        const callerUserId = await createVoiceCallSession({
          callSid: req.body.CallSid,
          callerIdentity,
          destination: nigeriaNumber,
          callType: "external",
        });
        // Bind the pre-call reservation. Older clients that do not yet pass
        // CallSessionId are supported by matching their most recent authenticated
        // /wallet/precall session for this user and destination.
        const billingSession = req.body.CallSessionId
          ? await walletRouter.bindCallBillingSession({
              callSessionId: req.body.CallSessionId,
              userId: callerUserId,
              destinationNumber: nigeriaNumber,
              parentCallSid: req.body.CallSid,
            })
          : await walletRouter.bindLatestCallBillingSession({
              userId: callerUserId,
              destinationNumber: nigeriaNumber,
              parentCallSid: req.body.CallSid,
            });
        if (!billingSession) {
          // Never place an outbound PSTN call without a valid wallet reservation.
          await identityPool.query(
            "UPDATE voice_call_sessions SET status='failed',dial_status='failed',duration_seconds=0,ended_at=NOW() " +
            "WHERE call_sid=$1 AND caller_user_id=$2",
            [req.body.CallSid, callerUserId]
          );
          twiml.say("This call could not be authorized. Please check your wallet and try again.");
          twiml.hangup();
          return res.type("text/xml").send(twiml.toString());
        }

        dialOptions.timeLimit = billingSession.maxDurationSeconds;
        const dial = twiml.dial(dialOptions);
        dial.number(nigeriaNumber);
      }
    }

    return res.type("text/xml").send(twiml.toString());
  } catch (error) {
    console.error("[voice] Error:", error);
    return res.status(500).type("text/plain").send("Voice processing error.");
  }
});

// ============================================================
// TWILIO DIAL COMPLETION CALLBACK
// Persists call outcome independently of the browser lifecycle.
// ============================================================

app.post("/voice/dial-status", async (req, res) => {
  try {
    if (!validateTwilioWebhook(req)) {
      return res.status(403).type("text/plain").send("Invalid Twilio signature.");
    }
    if (!(await voiceIdentitySchemaReady) || !(await walletRouter.ensureReady())) {
      return res.status(503).type("text/plain").send("Call lifecycle storage is unavailable.");
    }

    const parentCallSid = String(req.body.CallSid || "").trim();
    const dialCallSid = String(req.body.DialCallSid || "").trim();
    const dialStatus = String(req.body.DialCallStatus || "").trim().toLowerCase();
    const durationRaw = req.body.DialCallDuration;
    const duration = durationRaw === undefined || durationRaw === ""
      ? null
      : Number(durationRaw);

    if (
      !/^CA[0-9a-fA-F]{32}$/.test(parentCallSid) ||
      (dialCallSid && !/^CA[0-9a-fA-F]{32}$/.test(dialCallSid)) ||
      !/^(completed|answered|busy|no-answer|failed|canceled)$/.test(dialStatus) ||
      (duration !== null && (!Number.isInteger(duration) || duration < 0))
    ) {
      return res.status(400).type("text/plain").send("Invalid call status payload.");
    }

    await identityPool.query(
      `UPDATE voice_call_sessions
       SET dial_call_sid = $1,
           dial_status = $2,
           duration_seconds = $3,
           status = $2,
           ended_at = NOW(),
           updated_at = NOW()
       WHERE call_sid = $4`,
      [dialCallSid || null, dialStatus, duration, parentCallSid]
    );

    const billingResult = await walletRouter.chargeCallSessionFromTwilio({
      parentCallSid,
      dialCallSid,
      dialStatus,
    });
    if (billingResult?.reviewRequired) {
      console.error("[voice/dial-status] Call requires billing review:", billingResult.reason);
    }

    return res.type("text/xml").send(new twilio.twiml.VoiceResponse().toString());
  } catch (error) {
    console.error("[voice/dial-status] Error:", error.message || error);
    return res.status(500).type("text/plain").send("Could not persist call status.");
  }
});

// ============================================================
// SECURE WALLET ROUTES
// ============================================================

app.get("/health/live", (req, res) => {
  return res.status(200).json({ status: "ok" });
});

app.get("/health/ready", async (req, res) => {
  const checks = {
    database: false,
    voice: Boolean(
      TWILIO_ACCOUNT_SID &&
      TWILIO_API_KEY &&
      TWILIO_API_SECRET &&
      TWILIO_TWIML_APP_SID &&
      TWILIO_CALLER_ID &&
      TWILIO_AUTH_TOKEN &&
      BASE44_APP_ID
    ),
    voiceIdentityDirectory: false,
    payments: Boolean(envValue("FLW_SECRET_KEY")),
    privateCalling: false,
  };
  try {
    await identityPool.query("SELECT 1");
    await walletRouter.ensureReady();
    const privateReady = await privateRouter.ensureReady();
    checks.voiceIdentityDirectory = Boolean(await voiceIdentitySchemaReady);
    checks.database = true;
    checks.privateCalling = Boolean(privateReady);
  } catch (error) {
    console.error("[health/ready] Dependency check failed:", error.message || error);
  }

  const ready = checks.database && checks.voice && checks.voiceIdentityDirectory && checks.privateCalling;
  return res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not_ready",
    checks,
    checkedAt: new Date().toISOString(),
  });
});

const callHistoryRateLimit = createPostgresRateLimiter({
  pool: walletRouter.dbPool,
  namespace: "call-history",
  windowMs: 60 * 1000,
  max: 60,
  key: (req) => req.authUserId || req.ip,
  message: "Too many call-history requests. Please try again shortly.",
});

app.get("/wallet/call-history", walletRouter.authMiddleware, callHistoryRateLimit, async (req, res) => {
  try {
    await voiceIdentitySchemaReady;
    await walletRouter.ensureReady();
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isInteger(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 100;
    const result = await walletRouter.dbPool.query(
      `SELECT s.call_sid, s.caller_identity,
              CASE
                WHEN s.call_type = 'internal' THEN 'Internal call'
                WHEN s.receiver_user_id = $1 THEN s.caller_identity
                ELSE s.destination
              END AS user_destination,
              s.call_type,
              CASE WHEN s.direction = 'incoming' OR s.receiver_user_id = $1
                THEN 'incoming' ELSE 'outgoing'
              END AS user_direction,
              s.status, s.dial_status, s.dial_call_sid,
              COALESCE(s.duration_seconds, c.duration_seconds) AS duration_seconds,
              s.created_at, s.ended_at,
              c.amount AS charged_amount, c.billed_minutes,
              c.rate_per_minute, c.destination_network,
              b.status AS billing_session_status,
              CASE
                WHEN c.id IS NOT NULL AND c.status = 'successful' THEN 'charged'
                WHEN b.status = 'billing_review' THEN 'review_required'
                WHEN b.status = 'not_billable' THEN 'not_billable'
                WHEN s.direction = 'outgoing' AND s.call_type = 'external'
                  AND s.dial_status = 'completed' THEN 'not_charged'
                ELSE 'not_billable'
              END AS billing_status
       FROM voice_call_sessions s
       LEFT JOIN call_charges c ON c.provider_call_id = s.dial_call_sid
       LEFT JOIN call_billing_sessions b
         ON b.parent_call_sid = s.call_sid AND b.user_id = s.caller_user_id
       WHERE s.caller_user_id = $1 OR s.receiver_user_id = $1
       ORDER BY s.created_at DESC
       LIMIT $2`,
      [req.authUserId, limit]
    );

    return res.json({
      currency: "NGN",
      calls: result.rows.map((row) => ({
        id: row.call_sid,
        callSid: row.call_sid,
        providerCallId: row.dial_call_sid,
        destinationNumber: row.user_destination,
        callType: row.call_type,
        direction: row.user_direction || "outgoing",
        status: row.dial_status || row.status,
        dialStatus: row.dial_status,
        durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
        chargedAmount: row.charged_amount === null ? null : Number(row.charged_amount),
        billedMinutes: row.billed_minutes === null ? null : Number(row.billed_minutes),
        ratePerMinute: row.rate_per_minute === null ? null : Number(row.rate_per_minute),
        destinationNetwork: row.destination_network || null,
        billingStatus: row.billing_status,
        billingSessionStatus: row.billing_session_status || null,
        createdAt: row.created_at,
        endedAt: row.ended_at,
      })),
    });
  } catch (error) {
    console.error("[wallet/call-history] Error:", error.message || error);
    return res.status(500).json({ error: "Could not load authoritative call history." });
  }
});

// Public, secret-free diagnostics consumed by the development dialer.
// Deep mode verifies the staging Twilio account without returning credentials.
app.get("/voice/health", async (req, res) => {
  const configured = Boolean(
    TWILIO_ACCOUNT_SID &&
    TWILIO_API_KEY &&
    TWILIO_API_SECRET &&
    TWILIO_TWIML_APP_SID &&
    TWILIO_AUTH_TOKEN
  );
  const deep = String(req.query.deep || "") === "1";
  let credentialsVerified = null;
  let problem = configured ? null : "Twilio server configuration is incomplete.";

  if (configured && deep) {
    try {
      const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
      await client.api.accounts(TWILIO_ACCOUNT_SID).fetch();
      credentialsVerified = true;
    } catch (error) {
      credentialsVerified = false;
      problem = "Twilio credentials could not be verified. Check the staging Twilio configuration.";
      console.error("[voice/health] Twilio verification failed:", error.code || error.status || "provider_error");
    }
  }

  return res.status(configured && credentialsVerified !== false ? 200 : 503).json({
    ok: configured && credentialsVerified !== false,
    revision: String(process.env.RENDER_GIT_COMMIT || process.env.RENDER_GIT_COMMIT_SHA || "unknown"),
    problem,
    credentials_verified: credentialsVerified,
  });
});

// Authenticated, secret-free diagnostics for the GlobalCaller admin console.
app.get("/admin/system-health", walletRouter.authMiddleware, async (req, res) => {
  if (req.authUser?.role !== "admin") {
    return res.status(403).json({ error: "Admin access required." });
  }

  const checks = {
    database: false,
    voice: Boolean(
      TWILIO_ACCOUNT_SID &&
      TWILIO_API_KEY &&
      TWILIO_API_SECRET &&
      TWILIO_TWIML_APP_SID &&
      TWILIO_AUTH_TOKEN
    ),
    voiceIdentityDirectory: false,
    payments: Boolean(envValue("FLW_SECRET_KEY") && envValue("FLW_SECRET_HASH")),
    privateCalling: false,
  };

  try {
    await identityPool.query("SELECT 1");
    await walletRouter.ensureReady();
    checks.voiceIdentityDirectory = Boolean(await voiceIdentitySchemaReady);
    checks.privateCalling = Boolean(await privateRouter.ensureReady());
    checks.database = true;
  } catch (error) {
    console.error("[admin/system-health] Dependency check failed:", error.message || error);
  }

  const ready =
    checks.database &&
    checks.voice &&
    checks.voiceIdentityDirectory &&
    checks.privateCalling &&
    checks.payments;

  const memory = process.memoryUsage();
  const megabytes = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

  return res.status(200).json({
    status: ready ? "ready" : "attention_required",
    checks,
    runtime: {
      uptimeSeconds: Math.floor(process.uptime()),
      nodeVersion: process.version,
      memoryMb: {
        rss: megabytes(memory.rss),
        heapUsed: megabytes(memory.heapUsed),
        heapTotal: megabytes(memory.heapTotal),
      },
    },
    revision: String(process.env.RENDER_GIT_COMMIT || process.env.RENDER_GIT_COMMIT_SHA || "unknown"),
    checkedAt: new Date().toISOString(),
  });
});

// Flutterwave webhook: authenticate the provider's verif-hash header before
// re-verifying the transaction with Flutterwave's API. Never trust webhook
// payload amounts, references, or customer IDs as credit authority.
app.post("/webhooks/flutterwave", async (req, res) => {
  if (!FLW_SECRET_HASH) {
    return res.status(503).json({ error: "Flutterwave webhook secret hash is not configured." });
  }
  if (!isValidFlutterwaveWebhookSignature(req.get("verif-hash"), FLW_SECRET_HASH)) {
    return res.status(401).end();
  }

  const event = String(req.body?.event || "");
  const transactionId = req.body?.data?.id;
  if (event !== "charge.completed" || !/^[1-9]\d*$/.test(String(transactionId || ""))) {
    return res.status(200).end();
  }

  try {
    const result = await walletRouter.processFlutterwaveWebhook(String(transactionId));
    if (result && result.ok === false && Number(result.statusCode) >= 500) {
      // Return non-200 only for transient backend/provider failures so
      // Flutterwave retries delivery; the reconciler is the second safety net.
      return res.status(500).end();
    }
    if (result?.reviewRequired || (result && result.ok === false)) {
      console.warn("[flutterwave/webhook] Verified event requires review:", result.error || result.reason || "not_credited");
    } else if (result?.credited) {
      console.log("[flutterwave/webhook] Verified wallet credit processed:", result.idempotent ? "idempotent" : "credited");
    }
    // Acknowledge authenticated but non-creditable events; retries cannot fix
    // an amount/reference/ownership mismatch and must not trigger a second credit.
    return res.status(200).end();
  } catch (error) {
    console.error("[flutterwave/webhook] Processing failed:", error.statusCode || "provider_error");
    // A 5xx asks Flutterwave to retry transient provider/database failures.
    return res.status(Number(error.statusCode) >= 500 ? 500 : 200).end();
  }
});

app.use(walletRouter);
app.use(privateRouter);

// ============================================================
// START SERVER
// ============================================================

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`GlobalCall backend running on port ${PORT}`);
});
