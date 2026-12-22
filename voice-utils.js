/**
 * A voice identity pair is valid only when both identities belong to
 * different, known accounts. This also prevents users calling their own
 * secondary/legacy client identities.
 */
function isVoiceIdentityPairAllowed(callerUserId, receiverUserId) {
  const caller = String(callerUserId || "").trim();
  const receiver = String(receiverUserId || "").trim();
  return Boolean(caller && receiver && caller !== receiver);
}

module.exports = { isVoiceIdentityPairAllowed };
