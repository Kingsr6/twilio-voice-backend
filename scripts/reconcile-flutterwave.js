const walletRouter = require("../wallet");

async function main() {
  await walletRouter.ensureReady();
  const limit = Number.parseInt(process.env.FLW_RECONCILE_LIMIT || "50", 10);
  const summary = await walletRouter.reconcilePendingFlutterwavePayments({ limit });
  console.log(JSON.stringify({
    event: "flutterwave_reconciliation_complete",
    ...summary,
    completedAt: new Date().toISOString(),
  }));
  if (summary.errors > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error("[flutterwave-reconcile] Run failed:", error.statusCode || error.code || "internal_error");
    process.exitCode = 1;
  })
  .finally(async () => {
    await walletRouter.closePool().catch(() => {});
  });
