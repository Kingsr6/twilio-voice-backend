# GlobalCaller backend

Express backend for GlobalCaller voice, wallet, payment verification, and call billing.

For local development, copy `.env.example` to `.env` and replace the placeholders with test credentials. The real `.env` file is ignored by Git and must never be committed.

## Security boundaries

- Browser requests to wallet endpoints authenticate with a Base44 bearer token. The backend derives the user ID from the validated session; request-body user IDs are not trusted.
- Flutterwave wallet credits are based on a server-generated payment intent and a fresh Flutterwave transaction verification. The verified transaction reference, amount, currency, intent owner, and replay state must all match before a credit is committed. Duplicate-transaction recovery first rolls back the failed database transaction, then checks the committed ledger row before returning idempotent success.
- Call charges are calculated server-side from the completed Twilio PSTN child leg. Browser duration is display-only. Both the CallLog ID and Twilio provider-call ID are idempotency keys.
- Internal Twilio calls require a valid Twilio webhook signature and both caller and recipient identities must exist as active entries in the server-owned `voice_identities` directory. Entries are refreshed when an authenticated user requests a voice token. A missing or unavailable directory fails closed.
- TwiML `<Dial action>` callbacks are signature-validated and persist the parent/child CallSid, dial outcome, and provider duration in `voice_call_sessions`, independently of the browser remaining open. This records lifecycle evidence; it does not itself create a wallet charge.

## Required environment variables

- `DATABASE_URL`
- `BASE44_APP_ID`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_API_KEY`
- `TWILIO_API_SECRET`
- `TWILIO_TWIML_APP_SID`
- `TWILIO_CALLER_ID`
- `TWILIO_AUTH_TOKEN`
- `FLW_SECRET_KEY`
- `public_key` (Flutterwave public key; safe to return to the authenticated browser)

Optional: `BASE_URL` is the externally reachable backend URL; `GLOBALCALL_ALLOWED_ORIGINS` is a comma-separated list of additional browser origins; `WALLET_MIGRATION_ENABLED=true` is permitted only on isolated staging environments.

## Wallet endpoints

All wallet endpoints require Base44 bearer authentication.

- `GET /wallet/balance`
- `GET /wallet/public-key`
- `POST /wallet/intent` — body: `{ "amount": 1000 }`
- `POST /wallet/credit` — body: `{ "tx_ref": "...", "transaction_id": "..." }`
- `POST /wallet/precall` — body: `{ "destination_number": "+234..." }`; successful responses include a short-lived `callSessionId` reservation and `maxDurationSeconds`.
- `POST /wallet/cancel-call-session` — body: `{ "call_session_id": "..." }`; releases an unused reservation.
- `POST /wallet/charge` — body: `{ "call_log_id": "...", "provider_call_id": "CA..." }`
- `GET /wallet/transactions`
- `GET /wallet/admin/balances` — admin-only, joins Base44 user profiles to authoritative Neon wallet balances.
- `GET /wallet/admin/revenue` — admin-only, reads successful records from `call_charges`
- `GET /wallet/admin/reconciliation` — admin-only, reconciles balances against migration opening balances, funding credits, call charges, and admin adjustments; pending payment intents are shown separately.
- `POST /wallet/admin/adjust` — admin-only, atomic and idempotent wallet adjustment with a required reason and adjustment reference.
- `GET /wallet/admin/adjustments` — admin-only adjustment audit history.
- `GET /wallet/admin/call-sessions` — admin-only server-side call lifecycle and billing-status review.

## Voice endpoints

- `GET /token` — requires a Base44 bearer token; issues a Twilio Voice token only for an identity belonging to that authenticated user.
- `POST /voice` — Twilio-signed webhook. PSTN destinations are restricted to Nigerian numbers. The server binds the authenticated pre-call reservation using the `CallSessionId` custom parameter, or matches the latest valid pre-call reservation for legacy clients, then applies its reserved time limit. If no valid reservation exists, the server rejects the outbound PSTN call instead of dialing without wallet authorization. Internal `client:` destinations are authorized against the server-owned active identity directory; calls between two voice aliases owned by the same account are rejected cleanly.
- `POST /voice/dial-status` — Twilio-signed `<Dial action>` callback that records call completion data and automatically bills completed external calls only after re-verifying the child leg through Twilio REST.

## Validation

Run `npm run check` for JavaScript syntax checks and `npm test` for unit tests covering billing, payment verification, private signaling authorization, and cross-account internal voice identity checks.

Live Twilio calls, Flutterwave payments, database migrations, and wallet deductions require a separately controlled test environment. Do not use production credentials for routine development tests.


## Private calling API (P2)

All private-calling endpoints require a valid Base44 bearer token and derive the user ID from that token. The browser or mobile client must not send caller or recipient user UUIDs as authority.

For native Android/iOS clients, send the Base44 session token as `Authorization: Bearer <token>` and the app ID as `X-App-Id`. Register the installation through `POST /private/devices/register` using a client-generated UUID and `device_type` of `android` or `ios`. Send that same UUID as `X-Device-Id` on every other private-calling request. The backend verifies that the device is active and belongs to the authenticated account; revoked devices are denied and cannot reactivate their existing device ID through the heartbeat endpoint. Never embed Twilio Auth Tokens, API secrets, Flutterwave secret keys, or TURN credentials in the mobile binary.

- `GET /private/me` — allocate or retrieve the authenticated user's private GlobalCall ID.
- `GET /private/directory/:gcId` — exact GlobalCall ID lookup; returns only public display details.
- `POST /private/devices/register` — register the authenticated user's web, Android, or iOS device.
- `GET /private/devices` — list the authenticated user's registered devices and their status; the current device is identified in the response.
- `POST /private/devices/:deviceId/revoke` — permanently revoke one of the authenticated user's devices; a revoked device ID cannot be registered again.
- `POST /private/calls` — create a call using `{ "callee_gc_id": "GC-12345678" }`; the server resolves both participants.
- `GET /private/calls` — list the authenticated user's calls; use `?incoming=1` for ringing inbound calls.
- `GET /private/calls/:callId` — retrieve a call only if the requester is a participant.
- `POST /private/calls/:callId/accept`, `/reject`, `/missed`, `/end`, `/failed` — participant- and state-checked lifecycle transitions.
- `POST /private/signals` — send an offer, answer, or ICE candidate; only the caller may send the offer, only the receiver may send the answer, sender and recipient are derived from the call session, and payloads are limited to 16 KB.
- `GET /private/signals/:callId` — retrieve signaling data only for call participants; signals expire after five minutes.
- `GET /private/ice-servers` — return short-lived Twilio Network Traversal Service ICE credentials only when `PRIVATE_TURN_ENABLED=true` is explicitly set on the backend. It returns HTTP 503 by default; TURN relay traffic may incur Twilio usage charges.
- `POST /private/admin/identity-status` — admin-only activation, suspension, or disabling of a private identity; device authentication is blocked while the identity is inactive, active calls are ended, and individual device revocation records are preserved.

Private identity allocation uses a database-locked counter. Call creation locks both participants to prevent simultaneous duplicate calls. Ringing calls expire after 45 seconds; accepted calls have a four-hour safety limit. The frontend should use these endpoints instead of writing directly to Base44 PrivateIdentity, PrivateDirectory, PrivateCall, or PrivateSignal entities.


## Wallet migration safety

The legacy `POST /wallet/migrate` endpoint is disabled unless the backend environment explicitly sets `WALLET_MIGRATION_ENABLED=true`. Keep this variable unset on production. Set it only on an isolated staging backend after verifying its database and provider configuration. The guard applies to both dry-run and write mode.

## Health checks

- `GET /health/live` — process liveness; no credentials or database access.
- `GET /health/ready` — dependency readiness for the database, core Twilio/Base44 voice configuration, voice identity directory schema, and private-calling schema, plus a separate payment configuration flag. It returns HTTP 503 when a core dependency is unavailable. It does not expose secrets.


## Backend checks

Run `npm run check` for JavaScript syntax checks and `npm test` for the built-in Node test suite. The suite covers Nigerian number normalization, network detection, per-minute rounding, NGN charge calculation, Flutterwave transaction-to-intent verification, private signaling roles, same-account internal voice identity rejection, and fail-closed TURN opt-in.

## Project documentation

- [Architecture and security notes](docs/architecture.md)
- [Verification and final-year project evidence plan](docs/verification-plan.md)
