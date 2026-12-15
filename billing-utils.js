const NETWORK_PREFIXES = {
  MTN: ["0703", "0706", "0803", "0806", "0810", "0813", "0814", "0816", "0903", "0906", "0913", "0916"],
  Airtel: ["0701", "0708", "0802", "0808", "0812", "0901", "0902", "0904", "0907", "0912"],
  Glo: ["0705", "0805", "0807", "0811", "0815", "0905", "0915"],
  "9mobile": ["0809", "0817", "0818", "0908", "0909"],
};

const BILLING_INCREMENT_SECONDS = 60;

/** Normalize supported Nigerian number formats to E.164. */
function normalizeNigerianNumber(value) {
  let number = String(value || "").trim().replace(/[\s().-]/g, "");
  if (!number) return null;

  if (number.startsWith("00")) number = "+" + number.slice(2);
  if (number.startsWith("234")) number = "+" + number;

  if (number.startsWith("+234")) number = number.slice(4);
  else if (number.startsWith("+")) return null;

  // Remove the Nigerian trunk prefix whether supplied before or after 234.
  if (number.startsWith("0")) number = number.slice(1);
  if (!/^[789]\d{9}$/.test(number)) return null;

  return "+234" + number;
}

/** Detect the Nigerian network using the normalized national number. */
function detectNetwork(phoneNumber) {
  const normalized = normalizeNigerianNumber(phoneNumber);
  if (!normalized) return "Other";
  const localNumber = "0" + normalized.slice(4);
  const prefix = localNumber.slice(0, 4);

  for (const [network, prefixes] of Object.entries(NETWORK_PREFIXES)) {
    if (prefixes.includes(prefix)) return network;
  }
  return "Other";
}

/** Bill positive answered duration in whole minutes, rounded up. */
function calculateBilledMinutes(durationSeconds) {
  const seconds = Number(durationSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.ceil(seconds / BILLING_INCREMENT_SECONDS);
}

/** Return a two-decimal NGN charge for valid positive minutes and rate. */
function calculateCost(billedMinutes, ratePerMinute) {
  const minutes = Number(billedMinutes);
  const rate = Number(ratePerMinute);
  if (!Number.isFinite(minutes) || minutes <= 0 || !Number.isFinite(rate) || rate <= 0) {
    return 0;
  }
  return Number((minutes * rate).toFixed(2));
}

/**
 * Reserve only complete billed minutes that fit inside the available balance.
 * A one-second safety margin keeps Twilio's timeLimit below the next minute.
 */
function calculateCallReservation(availableBalance, ratePerMinute) {
  const balance = Number(availableBalance);
  const rate = Number(ratePerMinute);
  if (!Number.isFinite(balance) || balance < 0 || !Number.isFinite(rate) || rate <= 0) {
    return null;
  }

  const availableBilledMinutes = Math.floor(balance / rate);
  if (availableBilledMinutes < 1) return null;

  const maxDurationSeconds = Math.min(
    14399,
    Math.max(59, availableBilledMinutes * 60 - 1)
  );
  const reservedAmount = calculateCost(
    Math.floor(maxDurationSeconds / BILLING_INCREMENT_SECONDS) + 1,
    rate
  );
  if (reservedAmount > balance) return null;

  return { availableBilledMinutes, maxDurationSeconds, reservedAmount };
}

module.exports = {
  normalizeNigerianNumber,
  detectNetwork,
  calculateBilledMinutes,
  calculateCost,
  calculateCallReservation,
};
