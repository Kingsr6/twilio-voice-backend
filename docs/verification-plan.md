# GlobalCaller Verification Plan

This document distinguishes automated checks from live integration tests. A dedicated empty staging Neon project and Render backend have now been provisioned; live provider tests remain blocked until isolated Twilio and Flutterwave test credentials and the Base44 preview origin are configured.

## 1. Automated checks

| Check | Expected result | Current status |
|---|---|---|
| `node --check index.js` | No syntax errors | Passed in latest CI |
| `node --check wallet.js` | No syntax errors | Passed in latest CI |
| `node --check private.js` and utility/test modules | No syntax errors | Passed in latest CI |
| `npm test` | Billing, payment-verification, and private-signaling unit tests pass | Passed in latest CI |
| GitHub Actions backend syntax and unit-test workflow | Green | Passed on commit `875ae60` (run #143); includes voice identity-pair and TURN opt-in tests |

## 2. Wallet and payment integrity

| Test | Procedure | Expected result |
|---|---|---|
| Duplicate call charge | Submit the same CallLog ID twice | One ledger charge; second response is idempotent |
| Duplicate provider CallSid | Submit a second CallLog with an already charged child CallSid | No second deduction |
| Browser closes during call | Start a staged PSTN call, close the client after connection | Twilio Dial callback still records and bills the completed call; the authenticated call-history endpoint shows the verified duration and charge after sign-in again |
| Browser estimate tampering | Change the browser stopwatch or CallLog cost before history refresh | Neon/Twilio call-history values override the browser values |
| User call-history authorization | Request another user's call-history data by changing client parameters | Backend returns only the authenticated user's own sessions |
| Internal call history for both participants | Complete an internal call between two active users | Both users see the same server-owned session with opposite directions and verified duration |
| Invalid Twilio callback | Send a callback without a valid Twilio signature | Request rejected; no wallet mutation |
| Callback duration tampering | Alter a test callback duration while keeping no valid Twilio signature | Request rejected |
| Insufficient pre-call balance | Request a call when available balance is below one billed minute | Call is refused; no reservation created |
| Concurrent pre-call requests | Issue simultaneous pre-call checks for one wallet | Reservations do not exceed available balance |
| Concurrent charge replay | Submit concurrent charge requests for one provider CallSid | One deduction and one charge record |
| Payment reference mismatch | Verify a successful Flutterwave transaction against a different intent reference | Credit rejected |
| Payment amount mismatch | Verify a transaction with an amount different from the intent | Credit rejected |
| Duplicate Flutterwave transaction | Replay an already credited provider transaction ID | Idempotent success only for the original owner/intent; no second credit |
| Admin adjustment replay | Submit the same adjustment reference twice | One adjustment and one wallet change |
| Admin adjustment reason | Submit an adjustment without a reason | Request rejected |
| Admin balance source | Compare the admin user list with Neon wallets | Displayed balances match the authoritative Neon wallet rows |
| Admin adjustment retry | Retry the same adjustment reference and exact payload | One wallet adjustment and one balance change |
| Admin adjustment during reserved call | Attempt to reduce balance below active call reservations | Request rejected |

## 3. Internal calling authorization

| Test | Procedure | Expected result |
|---|---|---|
| Valid internal call | Two active users call each other by client identity | Call connects |
| Unknown caller identity | Send a signed test webhook with an unregistered caller identity | Call rejected |
| Unknown recipient identity | Send a signed test webhook with an unregistered recipient identity | Call rejected |
| Disabled identity | Suspend a user from the admin UI, then attempt a Twilio internal call and a private call | Voice identities and private identities are disabled; new calls are rejected and active private calls are ended |
| Inbound PSTN call | Call the configured Twilio number and route to an active client identity | Inbound call remains supported |

## 4. Private WebRTC authorization and reliability

| Test | Procedure | Expected result |
|---|---|---|
| Identity allocation race | Request private identities concurrently for the same user | One stable GlobalCall ID |
| Unique identity allocation | Allocate identities for multiple users concurrently | No duplicate GlobalCall IDs |
| Directory exact lookup | Search a valid GlobalCall ID | Only the display name and GlobalCall ID are returned |
| Nonparticipant signal | Submit a signal for a call the user does not belong to | Request rejected |
| Invalid signal role | Callee submits an offer or caller submits an answer | Request rejected |
| Oversized signaling payload | Submit a payload above 16 KB | Request rejected |
| Expired call signal | Submit signaling after a call expires | Request rejected |
| Simultaneous calls | Two users initiate calls involving the same participant at the same time | Only one active call is created |
| Unanswered call timeout | Leave a call ringing beyond 45 seconds | Call becomes missed |
| Native device registration | Register a device with a valid Base44 bearer token and `device_type=android` or `ios` | Device belongs to the authenticated account; client-supplied user IDs are ignored |
| Native auth without bearer token | Call a private endpoint without a valid Base44 bearer token | Request rejected |
| Revoked device replay | Re-register a device UUID after it has been revoked | Backend rejects the revoked UUID; a new device UUID is required |
| Account reactivation | Reactivate a suspended account after one device was explicitly revoked | Previously active devices remain usable; an inactive device may re-register; revoked devices remain revoked |
| TURN disabled by default | Request ICE servers while `PRIVATE_TURN_ENABLED` is unset or false | HTTP 503; no Twilio ICE credentials are issued |
| TURN credential request | Set `PRIVATE_TURN_ENABLED=true` on isolated staging and request ICE servers with valid account setup | Short-lived ICE credentials returned |
| TURN relay connectivity | Test peers behind restrictive NATs using TURN | Media connects through relay when direct ICE fails |

## 5. Isolated staging setup status

Provisioned on 2026-12-16:

- Neon project: `globalcaller-staging` (`soft-shadow-86975688`), a newly created empty project in `aws-ap-southeast-1`; it was not forked from production. Backend startup created its wallet/voice schema successfully.
- Render service: `globalcaller-staging` (`srv-dch6b4o473hc738cm760`) at `https://globalcaller-staging.onrender.com`, Singapore region, Free plan, tracking `work/globalcaller-p1-p3`. The initial build and deploy succeeded, and the `/health/live` deployment health check passed.
- The Render service uses the new staging database URL. `BASE44_APP_ID`, `BASE_URL`, `PRIVATE_TURN_ENABLED=false`, and `WALLET_MIGRATION_ENABLED=false` are configured.

Still required before authenticated end-to-end tests:

1. Add dedicated Twilio test credentials and a safe test caller ID: `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET`, `TWILIO_AUTH_TOKEN`, `TWILIO_CALLER_ID`, and `TWILIO_TWIML_APP_SID`.
2. Add Flutterwave test credentials: `FLW_SECRET_KEY` and the corresponding public key setting.
3. `GLOBALCALL_ALLOWED_ORIGINS` is configured on staging for the exact Base44 branch preview origin `https://preview-sandbox--6a1ac9bc6bb8f97c3ef1d688--b-4c6d42e.base44.app`. The four Base44 API clients now use `https://globalcaller-staging.onrender.com` as a development-preview-only fallback when `import.meta.env.DEV` is true; production builds remain fail-closed unless `VITE_GLOBALCALL_BACKEND_URL` is explicitly set.
4. Keep `WALLET_MIGRATION_ENABLED=false`. Keep `PRIVATE_TURN_ENABLED=false` until TURN relay charges are separately approved.
5. Run health/readiness checks and the integration cases below using staging identities and test payment references. Never use production wallet balances or real customer calls as test fixtures.

The staging database is empty and separate from production. Do not add production credentials or copy production user, wallet, payment, or call data into it.

## 6. Operational readiness

- Configure Render health-check path to `/health/ready`.
- Verify `/health/live` returns HTTP 200 without authentication.
- Verify `/health/ready` returns HTTP 503 when the database or core voice configuration is unavailable.
- Confirm the dedicated `globalcaller-staging` Render service uses the new empty Neon staging project and non-production provider credentials.
- Confirm production Render remains on the approved production branch.
- Verify logs do not print Base44 tokens, Twilio secrets, Flutterwave secrets, or TURN credentials.
- Verify admin revenue and reconciliation totals against the Neon ledger.
- Record browser, Android, iOS, and restrictive-network test results separately.

## 7. Evidence to retain

For the final-year project report, retain:

- CI run URL and commit SHA.
- Redacted test request/response examples.
- Database reconciliation output with no personal identifiers.
- Screenshots of successful and rejected call/payment flows in staging.
- A diagram of the wallet, call lifecycle, and private signaling flows.
- A brief explanation of limitations and remaining production controls.

Do not include API keys, bearer tokens, personal phone numbers, full user UUIDs, or live TURN credentials in project evidence.


## 8. Frontend branch checks

The Base44 development branch is `globalcaller/private-finance-integration`. It is separate from `main`.

- `npm run lint` — passed after the private-calling and admin finance integration changes.
- `npm run build` — passed.
- The project-wide `npm run typecheck` still reports numerous pre-existing type errors in unrelated components. The modified private-calling and admin finance files were filtered from the typecheck output and had no reported errors.
- Private calling, voice, wallet, and admin-finance clients use the isolated staging URL only in Vite development preview when no explicit backend URL is configured. Production builds remain fail-closed until an explicit `VITE_GLOBALCALL_BACKEND_URL` is set.
