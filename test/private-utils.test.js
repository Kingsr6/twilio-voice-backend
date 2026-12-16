const test = require("node:test");
const assert = require("node:assert/strict");
const { isPrivateSignalAllowed, isTurnRelayEnabled } = require("../private-utils");

test("only the caller can send an offer during an active call", () => {
  assert.equal(isPrivateSignalAllowed({ kind: "offer", isCaller: true, isReceiver: false, status: "ringing" }), true);
  assert.equal(isPrivateSignalAllowed({ kind: "offer", isCaller: true, isReceiver: false, status: "accepted" }), true);
  assert.equal(isPrivateSignalAllowed({ kind: "offer", isCaller: false, isReceiver: true, status: "ringing" }), false);
});

test("only the receiver can answer, and only after accepting", () => {
  assert.equal(isPrivateSignalAllowed({ kind: "answer", isCaller: false, isReceiver: true, status: "accepted" }), true);
  assert.equal(isPrivateSignalAllowed({ kind: "answer", isCaller: false, isReceiver: true, status: "ringing" }), false);
  assert.equal(isPrivateSignalAllowed({ kind: "answer", isCaller: true, isReceiver: false, status: "accepted" }), false);
});

test("either participant can exchange ICE candidates only during an active call", () => {
  assert.equal(isPrivateSignalAllowed({ kind: "ice-candidate", isCaller: true, isReceiver: false, status: "ringing" }), true);
  assert.equal(isPrivateSignalAllowed({ kind: "ice-candidate", isCaller: false, isReceiver: true, status: "accepted" }), true);
  assert.equal(isPrivateSignalAllowed({ kind: "ice-candidate", isCaller: true, isReceiver: false, status: "ended" }), false);
});

test("rejects non-participants and unsupported signal types", () => {
  assert.equal(isPrivateSignalAllowed({ kind: "offer", isCaller: false, isReceiver: false, status: "ringing" }), false);
  assert.equal(isPrivateSignalAllowed({ kind: "hangup", isCaller: true, isReceiver: false, status: "accepted" }), false);
});

test("TURN relay stays disabled unless explicitly enabled", () => {
  assert.equal(isTurnRelayEnabled(undefined), false);
  assert.equal(isTurnRelayEnabled(""), false);
  assert.equal(isTurnRelayEnabled("false"), false);
  assert.equal(isTurnRelayEnabled("yes"), false);
  assert.equal(isTurnRelayEnabled("TRUE"), true);
});
