const crypto = require("crypto");

/** Validate an integer NGN amount for wallet funding. */
function isWholeNairaAmount(value, { min = 100, max = 1000000 } = {}) {
  if (value === null || value === undefined || typeof value === "boolean" || String(value).trim() === "") {
    return false;
  }
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= min && amount <= max;
}

/** Constant-time comparison for Flutterwave's verif-hash webhook header. */
function isValidFlutterwaveWebhookSignature(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string" || !expected) return false;
  const receivedBytes = Buffer.from(received, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return receivedBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(receivedBytes, expectedBytes);
}

/** A successful provider transaction must have occurred before the intent expired. */
function paymentOccurredWithinIntentWindow(transaction, intent) {
  const createdAt = new Date(transaction?.created_at || NaN).getTime();
  const intentCreatedAt = new Date(intent?.created_at || NaN).getTime();
  const expiresAt = new Date(
    intent?.expires_at || (Number.isFinite(intentCreatedAt) ? intentCreatedAt + 30 * 60 * 1000 : NaN)
  ).getTime();
  return Number.isFinite(createdAt) &&
    Number.isFinite(intentCreatedAt) &&
    Number.isFinite(expiresAt) &&
    createdAt >= intentCreatedAt - 5 * 60 * 1000 &&
    createdAt <= expiresAt;
}

/** Exact ownership and intent match required before treating a ledger replay as idempotent. */
function isSameFundingCredit(existing, expected) {
  return Boolean(existing) &&
    String(existing.user_id || "") === String(expected.userId || "") &&
    String(existing.tx_ref || "") === String(expected.txRef || "") &&
    String(existing.flw_transaction_id || "") === String(expected.transactionId || "") &&
    Number(existing.amount) === Number(expected.amount) &&
    existing.status === "successful";
}

/** Validate a Flutterwave-verified transaction against its server-owned intent. */
function validateFlutterwaveTransaction(transaction, intent, requestedTransactionId) {
  if (!transaction || transaction.status !== "successful") {
    return { ok: false, error: "Flutterwave transaction is not successful." };
  }

  const verifiedTransactionId = String(transaction.id || "");
  if (!/^[1-9]\d*$/.test(verifiedTransactionId) || verifiedTransactionId !== String(requestedTransactionId || "")) {
    return { ok: false, error: "Flutterwave transaction ID mismatch." };
  }

  if (String(transaction.tx_ref || "") !== String(intent.tx_ref || "")) {
    return { ok: false, error: "Transaction reference mismatch." };
  }

  if (!isWholeNairaAmount(intent.amount) || !isWholeNairaAmount(transaction.amount)) {
    return { ok: false, error: "Payment amount must be a whole NGN amount within the allowed limits." };
  }

  const paidAmount = Number(transaction.amount);
  const expectedAmount = Number(intent.amount);
  if (paidAmount !== expectedAmount) {
    return { ok: false, error: "Payment amount mismatch." };
  }

  if (String(transaction.currency || "").toUpperCase() !== "NGN") {
    return { ok: false, error: "Payment currency must be NGN." };
  }

  return {
    ok: true,
    transactionId: verifiedTransactionId,
    amount: expectedAmount,
    currency: "NGN",
    flwRef: transaction.flw_ref || null,
  };
}

module.exports = {
  isWholeNairaAmount,
  isValidFlutterwaveWebhookSignature,
  paymentOccurredWithinIntentWindow,
  isSameFundingCredit,
  validateFlutterwaveTransaction,
};
