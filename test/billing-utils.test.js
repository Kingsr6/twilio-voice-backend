const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeNigerianNumber,
  detectNetwork,
  calculateBilledMinutes,
  calculateCost,
  calculateCallReservation,
} = require("../billing-utils");

test("normalizes supported Nigerian phone number formats", () => {
  const expected = "+2348068254218";
  for (const input of [
    "08068254218",
    "8068254218",
    "+2348068254218",
    "002348068254218",
    "23408068254218",
    "+234 080 6825 4218",
  ]) {
    assert.equal(normalizeNigerianNumber(input), expected, input);
  }
});

test("rejects invalid or non-Nigerian phone numbers", () => {
  for (const input of ["", null, "0806825421", "+14155552671", "abc", "+2341234567890"]) {
    assert.equal(normalizeNigerianNumber(input), null, String(input));
  }
});

test("detects Nigerian mobile networks after normalization", () => {
  assert.equal(detectNetwork("08031234567"), "MTN");
  assert.equal(detectNetwork("+2348021234567"), "Airtel");
  assert.equal(detectNetwork("08051234567"), "Glo");
  assert.equal(detectNetwork("08091234567"), "9mobile");
  assert.equal(detectNetwork("07001234567"), "Other");
});

test("rounds answered duration up to whole billed minutes", () => {
  assert.equal(calculateBilledMinutes(0), 0);
  assert.equal(calculateBilledMinutes(-5), 0);
  assert.equal(calculateBilledMinutes("not-a-duration"), 0);
  assert.equal(calculateBilledMinutes(1), 1);
  assert.equal(calculateBilledMinutes(60), 1);
  assert.equal(calculateBilledMinutes(61), 2);
  assert.equal(calculateBilledMinutes(120), 2);
  assert.equal(calculateBilledMinutes(121), 3);
});

test("calculates NGN charges to two decimal places", () => {
  assert.equal(calculateCost(1, 10.55), 10.55);
  assert.equal(calculateCost(3, 50.25), 150.75);
  assert.equal(calculateCost(0, 10), 0);
  assert.equal(calculateCost(2, "invalid"), 0);
});


test("reserves only billed minutes covered by the available balance", () => {
  assert.equal(calculateCallReservation(0.99, 1), null);

  const oneMinute = calculateCallReservation(1.99, 1);
  assert.deepEqual(oneMinute, {
    availableBilledMinutes: 1,
    maxDurationSeconds: 59,
    reservedAmount: 1,
  });

  const twoMinutes = calculateCallReservation(2, 1);
  assert.deepEqual(twoMinutes, {
    availableBilledMinutes: 2,
    maxDurationSeconds: 119,
    reservedAmount: 2,
  });

  const threeMinutes = calculateCallReservation(10, 3);
  assert.deepEqual(threeMinutes, {
    availableBilledMinutes: 3,
    maxDurationSeconds: 179,
    reservedAmount: 9,
  });
});

test("caps reservations at four hours and rejects invalid reservation inputs", () => {
  const capped = calculateCallReservation(1000, 1);
  assert.equal(capped.maxDurationSeconds, 14399);
  assert.equal(capped.reservedAmount, 240);
  assert.equal(calculateCallReservation(10, 0), null);
  assert.equal(calculateCallReservation(-1, 1), null);
  assert.equal(calculateCallReservation("invalid", 1), null);
});
