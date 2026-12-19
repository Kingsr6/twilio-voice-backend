const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isWholeNairaAmount,
  isValidFlutterwaveWebhookSignature,
  paymentOccurredWithinIntentWindow,
  isSameFundingCredit,
  validateFlutterwaveTransaction,
} = require("../payment-utils");

const intent = {
  tx_ref: "GC_TEST_001",
  amount: "150",
  created_at: "2026-12-19T10:00:00.000Z",
  expires_at: "2026-12-19T10:30:00.000Z",
};
const validTransaction = {
  id: 987654,
  status: "successful",
  tx_ref: "GC_TEST_001",
  amount: 150,
  currency: "NGN",
  flw_ref: "FLW_TEST_REF",
  created_at: "2026-12-19T10:15:00.000Z",
};

test("accepts only the exact configured Flutterwave webhook secret hash", () => {
  assert.equal(isValidFlutterwaveWebhookSignature("test-secret-hash", "test-secret-hash"), true);
  assert.equal(isValidFlutterwaveWebhookSignature("wrong-secret-hash", "test-secret-hash"), false);
  assert.equal(isValidFlutterwaveWebhookSignature("", "test-secret-hash"), false);
  assert.equal(isValidFlutterwaveWebhookSignature("test-secret-hash", ""), false);
  assert.equal(isValidFlutterwaveWebhookSignature(undefined, "test-secret-hash"), false);
});

test("accepts valid whole-naira wallet funding amounts", () => {
  for (const amount of [100, 150, 1000000, "500"]) assert.equal(isWholeNairaAmount(amount), true);
});

test("rejects fractional, unsafe, out-of-range, empty, and non-numeric funding amounts", () => {
  for (const amount of [99, 1000001, 100.5, "100.25", "", null, undefined, true, "NaN", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isWholeNairaAmount(amount), false, String(amount));
  }
});

test("accepts a successful transaction matching its payment intent", () => {
  const result = validateFlutterwaveTransaction(validTransaction, intent, "987654");
  assert.deepEqual(result, {
    ok: true,
    transactionId: "987654",
    amount: 150,
    currency: "NGN",
    flwRef: "FLW_TEST_REF",
  });
});

test("rejects unsuccessful provider transactions", () => {
  const result = validateFlutterwaveTransaction({ ...validTransaction, status: "failed" }, intent, "987654");
  assert.equal(result.ok, false);
  assert.match(result.error, /not successful/i);
});

test("rejects provider transaction ID mismatch", () => {
  const result = validateFlutterwaveTransaction(validTransaction, intent, "987655");
  assert.equal(result.ok, false);
  assert.match(result.error, /transaction ID mismatch/i);
});

test("rejects non-numeric provider transaction identifiers", () => {
  const result = validateFlutterwaveTransaction({ ...validTransaction, id: "not-a-transaction-id" }, intent, "not-a-transaction-id");
  assert.equal(result.ok, false);
  assert.match(result.error, /transaction ID mismatch/i);
});

test("rejects payment reference mismatch", () => {
  const result = validateFlutterwaveTransaction({ ...validTransaction, tx_ref: "OTHER_REF" }, intent, "987654");
  assert.equal(result.ok, false);
  assert.match(result.error, /reference mismatch/i);
});

test("rejects fractional, mismatched, and invalid provider amounts", () => {
  for (const amount of [149.99, "150.50", "invalid", null]) {
    const result = validateFlutterwaveTransaction({ ...validTransaction, amount }, intent, "987654");
    assert.equal(result.ok, false);
    assert.match(result.error, /amount/i);
  }
  const result = validateFlutterwaveTransaction(validTransaction, { ...intent, amount: 151 }, "987654");
  assert.equal(result.ok, false);
  assert.match(result.error, /amount mismatch/i);
});

test("rejects non-NGN payments", () => {
  const result = validateFlutterwaveTransaction({ ...validTransaction, currency: "USD" }, intent, "987654");
  assert.equal(result.ok, false);
  assert.match(result.error, /currency must be NGN/i);
});

test("accepts a payment created before intent expiry, including delayed webhook delivery", () => {
  assert.equal(paymentOccurredWithinIntentWindow(validTransaction, intent), true);
  assert.equal(paymentOccurredWithinIntentWindow(
    { ...validTransaction, created_at: "2026-12-19T10:29:59.000Z" }, intent
  ), true);
});

test("rejects a payment created after intent expiry or with missing provider timestamp", () => {
  assert.equal(paymentOccurredWithinIntentWindow(
    { ...validTransaction, created_at: "2026-12-19T10:30:01.000Z" }, intent
  ), false);
  assert.equal(paymentOccurredWithinIntentWindow({ ...validTransaction, created_at: undefined }, intent), false);
});

test("idempotent funding replay requires the exact same user, intent, transaction, amount and status", () => {
  const expected = { userId: "user-1", txRef: "GC_TEST_001", transactionId: "987654", amount: 150 };
  const existing = { user_id: "user-1", tx_ref: "GC_TEST_001", flw_transaction_id: "987654", amount: "150.00", status: "successful" };
  assert.equal(isSameFundingCredit(existing, expected), true);
  assert.equal(isSameFundingCredit({ ...existing, user_id: "user-2" }, expected), false);
  assert.equal(isSameFundingCredit({ ...existing, tx_ref: "OTHER" }, expected), false);
  assert.equal(isSameFundingCredit({ ...existing, flw_transaction_id: "987655" }, expected), false);
  assert.equal(isSameFundingCredit({ ...existing, amount: "151" }, expected), false);
  assert.equal(isSameFundingCredit({ ...existing, status: "pending" }, expected), false);
});
