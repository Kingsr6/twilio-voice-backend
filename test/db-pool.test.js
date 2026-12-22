const test = require("node:test");
const assert = require("node:assert/strict");
const { createConfiguredPool, configuredPoolMax } = require("../db-pool");

test("database pool defaults to five connections", () => {
  const previous = process.env.DATABASE_POOL_MAX;
  delete process.env.DATABASE_POOL_MAX;
  try {
    assert.equal(configuredPoolMax(), 5);
    const pool = createConfiguredPool({ connectionString: "postgres://localhost/test" });
    assert.equal(pool.options.max, 5);
    assert.equal(pool.options.connectionTimeoutMillis, 5000);
    assert.equal(pool.options.idleTimeoutMillis, 30000);
    return pool.end().finally(() => {
      if (previous === undefined) delete process.env.DATABASE_POOL_MAX;
      else process.env.DATABASE_POOL_MAX = previous;
    });
  } catch (error) {
    if (previous === undefined) delete process.env.DATABASE_POOL_MAX;
    else process.env.DATABASE_POOL_MAX = previous;
    throw error;
  }
});

test("database pool accepts an explicit safe maximum", () => {
  const previous = process.env.DATABASE_POOL_MAX;
  process.env.DATABASE_POOL_MAX = "3";
  try {
    assert.equal(configuredPoolMax(), 3);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_POOL_MAX;
    else process.env.DATABASE_POOL_MAX = previous;
  }
});

test("database pool rejects unsafe maximum values", () => {
  const previous = process.env.DATABASE_POOL_MAX;
  process.env.DATABASE_POOL_MAX = "21";
  try {
    assert.throws(() => configuredPoolMax(), /between 1 and 20/);
  } finally {
    if (previous === undefined) delete process.env.DATABASE_POOL_MAX;
    else process.env.DATABASE_POOL_MAX = previous;
  }
});
