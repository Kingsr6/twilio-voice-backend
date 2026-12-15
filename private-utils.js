const ACTIVE_SIGNAL_STATES = new Set(["ringing", "accepted"]);

/**
 * Validate the role and call state for a WebRTC signaling message.
 * Participant membership is derived from the locked call row by the route.
 */
function isPrivateSignalAllowed({ kind, isCaller, isReceiver, status }) {
  if ((!isCaller && !isReceiver) || !ACTIVE_SIGNAL_STATES.has(status)) return false;
  if (kind === "offer") return Boolean(isCaller);
  if (kind === "answer") return Boolean(isReceiver && status === "accepted");
  if (kind === "ice-candidate") return true;
  return false;
}

module.exports = { isPrivateSignalAllowed };
