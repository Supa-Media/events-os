/**
 * The Academy reading list: the books Public Worship leaders read so they
 * share one language for scale, delegation, training and systems.
 *
 * The list lives in the app (`apps/convex/academyReadingList.ts`) and anyone
 * with the Edit Academy courses power (`people.academy.edit`) changes it.
 * `DEFAULT_READING_LIST` is what everyone sees until the first in-app save.
 */

export type ReadingListBook = {
  title: string;
  author: string;
  /** One or two sentences: why a Public Worship leader reads it. */
  why: string;
  /** Optional link to the book (publisher page, store). */
  url?: string;
};

export const READING_LIST_MAX_BOOKS = 40;
export const READING_LIST_WHY_MAX = 400;

export const DEFAULT_READING_LIST: ReadingListBook[] = [
  {
    title: "Beyond the Hammer",
    author: "Brian Gottlieb",
    why: "Grow people who can carry the work: belief, training and management habits.",
  },
  {
    title: "The E-Myth Revisited",
    author: "Michael E. Gerber",
    why: "Build work that runs on a system, not on one person being good at it.",
  },
  {
    title: "The Five Dysfunctions of a Team",
    author: "Patrick Lencioni",
    why: "Trust, honest disagreement, commitment and accountability, in that order.",
  },
  {
    title: "Buy Back Your Time",
    author: "Dan Martell",
    why: "Hand off recurring work with its context, and choose what the freed time is for.",
  },
  {
    title: "The Lean Startup",
    author: "Eric Ries",
    why: "Test the riskiest idea small before putting the whole team behind it.",
  },
  {
    title: "Building a Second Brain",
    author: "Tiago Forte",
    why: "Write things down where the team can find them, so nobody rediscovers them.",
  },
];

/** Trims every field and drops an empty link, so what's stored is clean. */
export function normalizeReadingList(books: ReadingListBook[]): ReadingListBook[] {
  return books.map((b) => {
    const url = b.url?.trim();
    return {
      title: b.title.trim(),
      author: b.author.trim(),
      why: b.why.trim(),
      ...(url ? { url } : {}),
    };
  });
}

/** What stops a list from saving, in plain words. Empty means it's fine. */
export function readingListProblems(books: ReadingListBook[]): string[] {
  const problems: string[] = [];
  if (books.length > READING_LIST_MAX_BOOKS) {
    problems.push(`Keep the list to ${READING_LIST_MAX_BOOKS} books or fewer.`);
  }
  normalizeReadingList(books).forEach((b, i) => {
    const name = b.title || `Book ${i + 1}`;
    if (!b.title) problems.push(`Book ${i + 1} needs a title.`);
    if (!b.author) problems.push(`${name} needs an author.`);
    if (b.why.length > READING_LIST_WHY_MAX) {
      problems.push(`Shorten why ${name} is on the list.`);
    }
    if (b.url && !/^https?:\/\/\S+$/i.test(b.url)) {
      problems.push(`${name}'s link must start with http:// or https://.`);
    }
  });
  return problems;
}
