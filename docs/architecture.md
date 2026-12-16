# GlobalCaller Architecture and Security Notes

## System overview

GlobalCaller separates browser/mobile presentation from authoritative calling, payment, and wallet operations.

- **Client:** Base44 application. It authenticates users and presents the dialer, wallet, admin pages, and private-call interface. The development branch now uses authenticated backend APIs for private identities, directory lookup, devices, call lifecycle, signaling, admin revenue, wallet balances, reconciliation, and adjustments.
- **Backend:** Node.js/Express service. It validates Base44 bearer tokens, verifies Twilio webhooks, checks payment transactions, and performs wallet mutations.
- **Database:** Neon PostgreSQL. It stores wallet balances and ledgers, call sessions, private identities, devices, and private-call signaling.
- **Voice provider:** Twilio Programmable Voice for PSTN calls and client tokens; Twilio Network Traversal Service can issue ephemeral STUN/TURN credentials for WebRTC.
- **Payment provider:** Flutterwave checkout and transaction verification.

## Main data flows

### Outbound PSTN call and billing

1. The authenticated client requests a server-side pre-call check.
2. The backend resolves the destination network and configured rate.
3. Under a wallet row lock, the backend reserves available whole-minute capacity in `call_billing_sessions`.
4. The client requests a Twilio Voice access token and connects to the TwiML application.
5. The signed `POST /voice` webhook verifies the caller identity and binds the reservation to the parent Twilio CallSid.
6. TwiML dials the normalized Nigerian destination with a time limit derived from the reserved amount.
7. Twilio calls the signed Dial action callback after the dial completes.
8. The backend re-fetches the parent call and completed PSTN child leg from Twilio REST, then atomically deducts the wallet and inserts a `call_charges` row.
9. If the browser also submits a charge request, provider CallSid idempotency prevents a second deduction.

The browser stopwatch is not the financial source of truth. The client records zero estimated cost until the backend confirms a charge; if the callback commits after the browser request, the server call-history endpoint reconciles it. If the browser closes after the call starts, the Twilio callback can still complete billing.

### Wallet funding

1. The authenticated client requests a payment intent.
2. The backend creates a unique transaction reference bound to the authenticated user and expected NGN amount.
3. Flutterwave processes checkout.
4. The backend independently verifies the transaction with Flutterwave.
5. Only a successful transaction matching the intent reference, amount, currency, and owner can credit the wallet.
6. Database uniqueness and transaction locks prevent replayed transaction IDs from creating duplicate credits.

### Internal Twilio calls

1. A user requests a voice token through the authenticated backend.
2. The backend registers the user's permitted identities in `voice_identities`.
3. The Twilio-signed webhook verifies that both client identities are active before connecting an internal call.
4. Inbound PSTN-to-client calls are handled separately and require an active destination identity. The server records the recipient as the call-history owner so both participants can see internal call history from their own authenticated account.

### Private WebRTC calls

1. Web clients and future native Android/iOS clients authenticate with the Base44 session bearer token and app ID. The backend derives the account ID; the client never submits a trusted user UUID.
2. The authenticated user retrieves or allocates a private GlobalCall ID.
3. The backend resolves the recipient GlobalCall ID; the client does not choose authoritative user UUIDs.
4. The backend creates a call session and derives the two participants from the server-side record.
5. Offer, answer, and ICE signaling is accepted only from call participants, with role checks and payload-size limits.
6. The client can request short-lived Twilio NTS ICE credentials. TURN relay use is optional and incurs usage-based bandwidth charges.
7. The backend enforces call-state transitions, expires unanswered calls, and records call duration.

## Key data tables

| Area | Tables |
|---|---|
| Wallet | `wallets`, `funding_credits`, `call_charges`, `wallet_adjustments`, `payment_intents`, `migration_audit` |
| PSTN lifecycle | `call_billing_sessions`, `voice_identities`, `voice_call_sessions` |
| Private calling | `private_identities`, `private_directory`, `private_devices`, `private_call_sessions`, `private_call_signals` |

## Security controls

- Base44 bearer tokens identify users; client-supplied user IDs are not trusted for wallet or private-call authority.
- Twilio webhooks are validated with the Twilio request signature.
- API responses include baseline security headers; sensitive wallet, private-call, and token routes disable caching. JSON and URL-encoded request bodies are size-limited.
- Completed PSTN billing re-verifies the child call through Twilio REST.
- Wallet deductions, credits, and admin adjustments use PostgreSQL transactions and row locks.
- Call charges and payment credits have provider-level uniqueness/idempotency checks.
- Admin financial endpoints require an authenticated admin role. Admin account suspension synchronizes the Base44 account status with Neon voice identities, private identities, directory entries, and active private calls. The admin client reads Neon wallet balances and submits reason-required, idempotent adjustments; it does not write wallet values into Base44 `User.balance`.
- Private-call signals are restricted to the two participants and expire after five minutes.
- Private API requests require both the authenticated Base44 account token and an active registered device ID in `X-Device-Id`; device ownership is checked server-side, and revoked device IDs cannot reactivate themselves through heartbeat requests.
- Directory lookups return a GlobalCall ID and display name, not the user's internal UUID.
- Legacy Base44 private-call, identity, directory, device, signal, and WalletTransaction entities are admin-only; client private-call and financial writes go through the authenticated Neon-backed backend.
- TURN credential issuance is disabled by default and requires `PRIVATE_TURN_ENABLED=true` on the backend; when explicitly enabled, credentials are ephemeral and generated server-side. Account credentials are never sent to clients.

## Deployment and validation status

- Backend syntax is checked by GitHub Actions for the API modules, shared billing/payment/voice/private utilities, and test files; the Node test suite runs on each qualifying PR update.
- Read-only wallet reconciliation was checked against Neon: actual and expected balances matched at ₦16,427.25 across five accounts.
- No live Twilio call, Flutterwave payment, wallet adjustment, or private WebRTC call was used as a test.
- The production Render service has not been deployed from the current draft PR.
- A dedicated Render staging service (`srv-dch6b4o473hc738cm760`) now runs in Singapore against a newly created, empty Neon project (`soft-shadow-86975688`); it is separate from production data and credentials. Its first deployment succeeded and the wallet/voice schema initialized. Provider credentials and Base44 origin configuration remain intentionally incomplete.
- Additive voice and wallet-adjustment tables are present in the Neon production branch; no wallet balance or ledger rows were changed by this development work.

## Remaining work

- Complete isolated staging verification of the Base44 admin pages against the authoritative revenue, reconciliation, call-session, and adjustment endpoints; the frontend integration is implemented, but no live end-to-end test has been run.
- Configure `GLOBALCALL_ALLOWED_ORIGINS` and `VITE_GLOBALCALL_BACKEND_URL` for the Base44 development origin and dedicated staging backend, then complete authenticated end-to-end private-call and admin finance testing. The Base44 development branch no longer writes directly to Base44 private-call entities.
- Integrate TURN credentials into the private WebRTC client only after the account owner approves potential relay bandwidth charges.
- Add dedicated Twilio and Flutterwave test credentials to the isolated staging service before live integration tests. Do not use production provider credentials.
- Add isolated integration tests for Twilio callback verification, Flutterwave replay handling, wallet concurrency, and database-backed private-call authorization; current automated tests cover pure billing, payment-validation, signaling-policy, and voice-identity-pair helpers.
- Capture end-to-end test evidence for the final-year project after staging is isolated.
