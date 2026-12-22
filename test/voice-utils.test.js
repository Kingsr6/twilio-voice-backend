const test = require("node:test");
const assert = require("node:assert/strict");
const { isVoiceIdentityPairAllowed } = require("../voice-utils");

test("allows internal calls between two different known accounts", () => {
  assert.equal(isVoiceIdentityPairAllowed("user-a", "user-b"), true);
});

test("rejects calls between two identities owned by the same account", () => {
  assert.equal(isVoiceIdentityPairAllowed("user-a", "user-a"), false);
});

test("rejects missing or blank identity owners", () => {
  assert.equal(isVoiceIdentityPairAllowed("", "user-b"), false);
  assert.equal(isVoiceIdentityPairAllowed("user-a", null), false);
  assert.equal(isVoiceIdentityPairAllowed("   ", "user-b"), false);
});
