import type { MutationCtx } from "../_generated/server";
import type { Migration } from "./index";

/**
 * Dev2 (2026-12-09): cancel the fake reimbursements and contractor request
 * that anonymous probes filed on 2026-12-09, and remove the fake "probe"
 * contacts they added to the New York mailing list. The holes were closed in
 * #939 and #941. None of these was ever approved or paid.
 *
 * Every step names exact ids and re-checks the row is still what the probe
 * left (still `submitted`; a contact-only, non-team, account-less person with
 * the probe's email), so re-running is a no-op and nothing a human has since
 * touched is changed.
 */
const PROBE_REIMBURSEMENTS = [
  "vx7cjt96jfzjphqssza60ha8ad8ksw9w", // Convex Auth Probe, 11:29 UTC
  "vx7c8c9wkj7h0vtq0mw32ne8rs8krfe7", // Fox Audit, $1,000,000
  "vx7aj03rav94aagxzvwvnrez1s8kr3pp", // Fox Audit, fake external account
  "vx75n6yby0nbh6cxxhdmwf53fx8krxfy", // CFT 4146 Probe
  "vx74m4zcc74287n7qm185a5da98ksz9q", // Maple Studio (storage link)
  "vx7bbv35smzkhd85e7mhv6kv818ks2nb", // Fox Audit, FOXCANARY-4339
  "vx74py19mkvj8794chd3sq953h8ksfp1", // Fox Audit, RB-8KSFP1
  "vx7fs1mtgmhjxbm39sw9ncg4w58ksn07", // "Dana Whitfield", 16:21 UTC
  "vx797ahejczv5f9gx7396zv0ah8kr2x2", // "Priya Nair", 16:24 UTC
];
const PROBE_CONTRACTS = ["qn7xpmgyxbdtq5gbc0hn44gch98krwjg"]; // QA Sync, 13:32 UTC
const PROBE_PEOPLE: ReadonlyArray<[string, string]> = [
  ["md73baw849z4ka6gmh4jeqa4rx8ksgsb", "wipetmp+subtest@gmail.com"],
  ["md7bm7a7e29dmkj95zhpe47sjn8kr9j4", "qa.probe.x1@example.com"],
  ["md71n5gt6hw2zg32624krxx2sh8kr7vs", "xdropprobe1@example.com"],
  ["md7fgbyspmcm9vtdrwxr72qsyh8ksj2e", "cft.4146.probe@example.com"],
  ["md73r4wc20xja0yd51rq0rvzdd8ksvx8", "cft.4146.probe2@example.com"],
  ["md7ddtn5fhszxywxf4fbgkw1gx8kr3ms", "ok1796826405@example.com"],
  ["md72qh2r51r8hpzyehgfjr6yt98ks6zy", "probe4386@inboxkitten.com"],
];
const NOTE = "Canceled: fake request filed by an anonymous probe (2026-12-09).";

export async function runCancelProbeReimbursements(ctx: MutationCtx) {
  const now = Date.now();
  let reimbursements = 0;
  let contracts = 0;
  let people = 0;
  let skipped = 0;

  for (const raw of PROBE_REIMBURSEMENTS) {
    const id = ctx.db.normalizeId("reimbursementRequests", raw);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.status !== "submitted") {
      skipped++;
      continue;
    }
    // Drop the roster link too: the person it points at is deleted below.
    await ctx.db.patch(row._id, {
      status: "canceled",
      reviewNote: NOTE,
      personId: undefined,
      updatedAt: now,
    });
    reimbursements++;
  }

  for (const raw of PROBE_CONTRACTS) {
    const id = ctx.db.normalizeId("contractorPayments", raw);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.status !== "submitted" || row.origin !== "self_serve") {
      skipped++;
      continue;
    }
    await ctx.db.patch(row._id, {
      status: "canceled",
      reviewNote: NOTE,
      updatedAt: now,
    });
    contracts++;
  }

  for (const [raw, email] of PROBE_PEOPLE) {
    const id = ctx.db.normalizeId("people", raw);
    const row = id ? await ctx.db.get(id) : null;
    if (
      !row ||
      row.email !== email ||
      row.isContactOnly !== true ||
      row.isTeamMember === true ||
      row.userId
    ) {
      skipped++;
      continue;
    }
    await ctx.db.delete(row._id);
    people++;
  }

  return { reimbursements, contracts, people, skipped };
}

export const cancelProbeReimbursements: Migration = {
  name: "0102_cancel_probe_reimbursements",
  run: runCancelProbeReimbursements,
};
