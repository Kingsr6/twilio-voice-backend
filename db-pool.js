function configuredPoolMax() {
  const configured = Number.parseInt(process.env.DATABASE_POOL_MAX || "5", 10);
  if (!Number.isInteger(configured) || configured < 1 || configured > 20) {
    throw new Error("DATABASE_POOL_MAX must be an integer between 1 and 20.");
  }
  return configured;
}

function createConfiguredPool(options = {}, PoolClass) {
  // Load pg only when constructing a real pool. This keeps configuration
  // validation independently testable in lightweight CI jobs.
  const PgPool = PoolClass || require("pg").Pool;
  return new PgPool({
    ...options,
    max: configuredPoolMax(),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    maxUses: 7_500,
  });
}

module.exports = { createConfiguredPool, configuredPoolMax };
