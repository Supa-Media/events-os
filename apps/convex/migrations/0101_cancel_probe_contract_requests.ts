import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import type { Migration } from "./index";

/**
 * Dev2 (2026-12-09): cancel the three fake contractor payment requests that
 * anonymous probes filed by calling the old public `submitPublicRequest`
 * directly ("Fox Audit" CP-8KRMNQ and CP-8KSH7Y, "QA Sync"). The hole they
 * used was closed in #939. Nothing was ever approved or paid.
 *
 * Touches only these three ids, and only while they are still `submitted`, so
 * re-running is a no-op and a row someone already handled is left alone.
 */
const PROBE_IDS = [
  "qn7rppy48mtespsd88jqx0rq4d8krmnq",
  "qn7zhavjcewmd6z0cg9y52wcs58ksh7y",
  "qn7j0e7x3azpkjn5a8414eqnx18kr8q1",
] as const;

export async function runCancelProbeContractRequests(ctx: MutationCtx) {
  let canceled = 0;
  let skipped = 0;
  for (const raw of PROBE_IDS) {
    const id = ctx.db.normalizeId("contractorPayments", raw);
    const row = id ? await ctx.db.get(id as Id<"contractorPayments">) : null;
    if (!row || row.status !== "submitted" || row.origin !== "self_serve") {
      skipped++;
      continue;
    }
    await ctx.db.patch(row._id, {
      status: "canceled",
      reviewNote:
        "Canceled: fake request filed by an anonymous probe (2026-12-09).",
      updatedAt: Date.now(),
    });
    canceled++;
  }
  return { canceled, skipped };
}

export const cancelProbeContractRequests: Migration = {
  name: "0101_cancel_probe_contract_requests",
  run: runCancelProbeContractRequests,
};
