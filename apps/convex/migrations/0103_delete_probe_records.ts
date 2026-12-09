import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import type { Migration } from "./index";

/**
 * Dev2 (2026-12-09): permanently delete the fake records the anonymous probes
 * of 2026-12-09 left behind, so they stop showing in the lists. 0101 and 0102
 * already canceled them; none was ever approved or paid.
 *
 * Exact ids only, and each row must still be `canceled` with the probe's
 * payee email, so nothing a person has since revived is touched. Takes the
 * rows that hang off each one with it: tax documents, line items, schedules,
 * approval history, and the uploaded files.
 */
const PROBE_CONTRACTS: ReadonlyArray<[string, string]> = [
  ["qn7zhavjcewmd6z0cg9y52wcs58ksh7y", "fox.audit.contractor.max@example.com"],
  ["qn7rppy48mtespsd88jqx0rq4d8krmnq", "fox.audit.contractor.central@example.com"],
  ["qn7j0e7x3azpkjn5a8414eqnx18kr8q1", "qa7vjc6im7l@inboxkitten.com"],
  ["qn7xpmgyxbdtq5gbc0hn44gch98krwjg", "anyaforger0.539@gmail.com"],
];
const PROBE_REIMBURSEMENTS: ReadonlyArray<[string, string]> = [
  ["vx7cjt96jfzjphqssza60ha8ad8ksw9w", "probe3949-3f372c@example.com"],
  ["vx7c8c9wkj7h0vtq0mw32ne8rs8krfe7", "fox.audit.max@example.com"],
  ["vx7aj03rav94aagxzvwvnrez1s8kr3pp", "fox.audit.fakeext@example.com"],
  ["vx75n6yby0nbh6cxxhdmwf53fx8krxfy", "cft.4146.probe@example.com"],
  ["vx74m4zcc74287n7qm185a5da98ksz9q", "anyaforger0.539+ms1@gmail.com"],
  ["vx7bbv35smzkhd85e7mhv6kv818ks2nb", "foxaudit.route@inboxkitten.com"],
  ["vx74py19mkvj8794chd3sq953h8ksfp1", "foxaudit.v2@inboxkitten.com"],
  ["vx7fs1mtgmhjxbm39sw9ncg4w58ksn07", "ac134899+a1liq@gmail.com"],
  ["vx797ahejczv5f9gx7396zv0ah8kr2x2", "wipetmp+h9qcl@gmail.com"],
];

async function deleteFile(ctx: MutationCtx, id: Id<"_storage"> | undefined) {
  if (!id) return;
  // Two probe rows shared one uploaded file; the second delete finds it gone.
  if (await ctx.db.system.get(id)) await ctx.storage.delete(id);
}

async function deleteApprovals(
  ctx: MutationCtx,
  subjectType: "reimbursement" | "contractor_payment",
  subjectId: string,
) {
  const rows = await ctx.db
    .query("approvals")
    .withIndex("by_subject", (q) =>
      q.eq("subjectType", subjectType).eq("subjectId", subjectId),
    )
    .collect();
  for (const r of rows) await ctx.db.delete(r._id);
}

export async function runDeleteProbeRecords(ctx: MutationCtx) {
  let contracts = 0;
  let reimbursements = 0;
  let skipped = 0;

  for (const [raw, email] of PROBE_CONTRACTS) {
    const id = ctx.db.normalizeId("contractorPayments", raw);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.status !== "canceled" || row.payeeEmail !== email) {
      skipped++;
      continue;
    }
    const docs = await ctx.db
      .query("contractorTaxDocuments")
      .withIndex("by_payment", (q) => q.eq("contractorPaymentId", row._id))
      .collect();
    for (const d of docs) {
      await deleteFile(ctx, d.storageId);
      await ctx.db.delete(d._id);
    }
    const tranches = await ctx.db
      .query("contractorPaymentInstallments")
      .withIndex("by_payment", (q) => q.eq("contractorPaymentId", row._id))
      .collect();
    for (const t of tranches) await ctx.db.delete(t._id);
    await deleteFile(ctx, row.invoiceStorageId);
    for (const d of row.termsDocuments ?? []) await deleteFile(ctx, d.storageId);
    await deleteApprovals(ctx, "contractor_payment", String(row._id));
    await ctx.db.delete(row._id);
    contracts++;
  }

  for (const [raw, email] of PROBE_REIMBURSEMENTS) {
    const id = ctx.db.normalizeId("reimbursementRequests", raw);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.status !== "canceled" || row.payeeEmail !== email) {
      skipped++;
      continue;
    }
    const lines = await ctx.db
      .query("reimbursementLineItems")
      .withIndex("by_reimbursement", (q) => q.eq("reimbursementId", row._id))
      .collect();
    for (const l of lines) {
      await deleteFile(ctx, l.receiptStorageId);
      await ctx.db.delete(l._id);
    }
    await deleteApprovals(ctx, "reimbursement", String(row._id));
    await ctx.db.delete(row._id);
    reimbursements++;
  }

  return { contracts, reimbursements, skipped };
}

export const deleteProbeRecords: Migration = {
  name: "0103_delete_probe_records",
  run: runDeleteProbeRecords,
};
