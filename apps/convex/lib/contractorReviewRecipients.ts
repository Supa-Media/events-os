/**
 * WHO HEARS THAT A CONTRACTOR PAYMENT IS WAITING FOR APPROVAL.
 *
 * The rule is "everyone who could approve it, minus anyone separation of
 * duties stops from approving it". Before 2026-12-06 the list was only the
 * finance managers (chapter + central) minus the agreement's author, and it
 * stopped there. At central there is exactly one finance manager, the
 * Financial Manager, who is also who writes most central agreements. So when a
 * contractor signed one (CP-8JRDX2, City League Coffee Roasters, 2026-12-05)
 * the list came out EMPTY and no one was told, while the only people who could
 * still approve it, the superusers, never appeared on any list at all.
 *
 * Now:
 *   1. Everyone who may approve: finance managers at the payment's scope and
 *      central, plus holders of `finance.contractors.approve` (the Executive
 *      Director, from 2026-12-06). Minus the author, the payee, placeholders.
 *   2. If that leaves nobody, the superusers: they hold manager rights at every
 *      scope (`getFinanceRoleAtScope`), so they are the remaining approvers.
 *      Still never the author or the payee.
 *   3. The author is told separately (`authorEmail`), on the signature AND on
 *      every reminder (founder, 2026-12-06: "notify the finance manager
 *      anyways even if they can't approve"): the contractor signed, and
 *      someone else has to approve it. They wrote the terms, so they want
 *      to know, but they must not get a "needs your approval" task they would
 *      be refused if they acted on.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { normalizeEmail } from "./access";
import { listContractorApproverPersonIds } from "./contractorPaymentsAccess";
import { SUPERUSER_EMAILS } from "./superuser";

export type ContractorReviewRecipients = {
  /** Addresses that get the "needs your approval" task email. */
  reviewers: string[];
  /** The author's address, for the "they signed" heads-up, when the author is
   *  a real person with an email who is not already a reviewer. */
  authorEmail: string | null;
};

async function personEmail(
  ctx: QueryCtx,
  personId: Id<"people"> | undefined,
): Promise<string | null> {
  if (!personId) return null;
  const person = await ctx.db.get(personId);
  if (!person || person.isPlaceholder === true) return null;
  return normalizeEmail(person.email);
}

export async function contractorReviewRecipients(
  ctx: QueryCtx,
  row: Doc<"contractorPayments">,
): Promise<ContractorReviewRecipients> {
  const authorEmail = await personEmail(ctx, row.createdByPersonId);
  // Everyone SoD keeps off the reviewer list, by email so a person who holds
  // two roster rows (or a superuser address) is caught either way.
  const excluded = new Set<string>();
  if (authorEmail) excluded.add(authorEmail);
  const payeeEmail = normalizeEmail(row.payeeEmail);
  if (payeeEmail) excluded.add(payeeEmail);
  const payeePersonEmail = await personEmail(ctx, row.personId);
  if (payeePersonEmail) excluded.add(payeePersonEmail);

  const reviewers: string[] = [];
  const seen = new Set<string>();
  const add = (email: string | null) => {
    if (!email || excluded.has(email) || seen.has(email)) return;
    seen.add(email);
    reviewers.push(email);
  };

  const managerIds = await listContractorApproverPersonIds(ctx, row.chapterId);
  for (const personId of managerIds) {
    if (personId === row.createdByPersonId || personId === row.personId) {
      continue;
    }
    add(await personEmail(ctx, personId));
  }

  if (reviewers.length === 0) {
    for (const email of SUPERUSER_EMAILS) add(normalizeEmail(email));
  }

  return {
    reviewers,
    authorEmail: authorEmail && !seen.has(authorEmail) ? authorEmail : null,
  };
}
