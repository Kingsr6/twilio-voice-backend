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

  const paidAmount = Number(transaction.amount);
  const expectedAmount = Number(intent.amount);
  if (!Number.isFinite(paidAmount) || !Number.isFinite(expectedAmount) || paidAmount !== expectedAmount) {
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

module.exports = { validateFlutterwaveTransaction };
