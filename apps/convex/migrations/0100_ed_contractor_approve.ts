import type { MutationCtx } from "../_generated/server";
import type { Migration } from "./index";

/**
 * Founder (2026-12-06): "the executive director should also be able to approve
 * contractor payments."
 *
 * The seat template now grants `finance.contractors.approve` to the Executive
 * Director. This puts it on the live Executive Director rows, which predate it.
 *
 * Additive and content-idempotent, the `0099` shape: it only APPENDS the
 * power to a row that lacks it and never removes anything.
 */
const POWER = "finance.contractors.approve";
const TARGET_SLUGS = ["executive_director"] as const;

export async function runEdContractorApprove(ctx: MutationCtx) {
  let patched = 0;
  let skipped = 0;
  for (const slug of TARGET_SLUGS) {
    const rows = await ctx.db
      .query("seatDefs")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .collect();
    for (const row of rows) {
      if (row.capabilities.includes(POWER)) {
        skipped++;
        continue;
      }
      await ctx.db.patch(row._id, {
        capabilities: [...row.capabilities, POWER],
        updatedAt: Date.now(),
      });
      patched++;
    }
  }
  return { patched, skipped };
}

export const edContractorApprove: Migration = {
  name: "0100_ed_contractor_approve",
  run: runEdContractorApprove,
};
