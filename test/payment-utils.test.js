const test = require("node:test");
const assert = require("node:assert/strict");
const { validateFlutterwaveTransaction } = require("../payment-utils");

const intent = { tx_ref: "GC_TEST_001", amount: "150.00" };
const validTransaction = {
  id: 987654,
  status: "successful",
  tx_ref: "GC_TEST_001",
  amount: 150,
  currency: "NGN",
  flw_ref: "FLW_TEST_REF",
};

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
  const result = validateFlutterwaveTransaction(
    { ...validTransaction, status: "failed" },
    intent,
    "987654"
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /not successful/i);
});

test("rejects provider transaction ID mismatch", () => {
  const result = validateFlutterwaveTransaction(validTransaction, intent, "987655");
  assert.equal(result.ok, false);
  assert.match(result.error, /transaction ID mismatch/i);
});

test("rejects non-numeric provider transaction identifiers", () => {
  const result = validateFlutterwaveTransaction(
    { ...validTransaction, id: "not-a-transaction-id" },
    intent,
    "not-a-transaction-id"
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /transaction ID mismatch/i);
});

test("rejects payment reference mismatch", () => {
  const result = validateFlutterwaveTransaction(
    { ...validTransaction, tx_ref: "OTHER_REF" },
    intent,
    "987654"
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /reference mismatch/i);
});

test("rejects payment amount mismatch and invalid amounts", () => {
  for (const amount of [149.99, "invalid", null]) {
    const result = validateFlutterwaveTransaction(
      { ...validTransaction, amount },
      intent,
      "987654"
    );
    assert.equal(result.ok, false);
    assert.match(result.error, /amount mismatch/i);
  }
});

test("rejects non-NGN payments", () => {
  const result = validateFlutterwaveTransaction(
    { ...validTransaction, currency: "USD" },
    intent,
    "987654"
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /currency must be NGN/i);
});
