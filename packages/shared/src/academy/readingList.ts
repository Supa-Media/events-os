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
  /** Picture of the cover (an image URL). */
  coverUrl?: string;
  /** Where to buy the physical book. */
  printUrl?: string;
  /** Where to buy the ebook. */
  ebookUrl?: string;
  /** Where to buy the audiobook. */
  audioUrl?: string;
};

/** The optional link fields, in the order the app shows them. */
export const READING_LIST_LINK_FIELDS = [
  "coverUrl",
  "printUrl",
  "ebookUrl",
  "audioUrl",
] as const;
type LinkField = (typeof READING_LIST_LINK_FIELDS)[number];

export const READING_LIST_MAX_BOOKS = 40;
export const READING_LIST_WHY_MAX = 400;

/** A default book from its print ISBN: the physical book and its cover come
 *  from Bookshop.org (which supports independent bookstores); the ebook and
 *  audiobook links are Apple Books pages, checked by hand on 2026-12-17. */
function book(b: {
  title: string;
  author: string;
  why: string;
  isbn: string;
  ebookUrl: string;
  audioUrl: string;
}): ReadingListBook {
  return {
    title: b.title,
    author: b.author,
    why: b.why,
    coverUrl: `https://images-us.bookshop.org/ingram/${b.isbn}.jpg?height=500&v=v2`,
    printUrl: `https://bookshop.org/book/${b.isbn}`,
    ebookUrl: b.ebookUrl,
    audioUrl: b.audioUrl,
  };
}

export const DEFAULT_READING_LIST: ReadingListBook[] = [
  book({
    title: "Beyond the Hammer",
    author: "Brian Gottlieb",
    why: "Grow people who can carry the work: belief, training and management habits.",
    isbn: "9798887504315",
    ebookUrl: "https://books.apple.com/us/book/beyond-the-hammer/id6761171746",
    audioUrl: "https://books.apple.com/us/audiobook/beyond-the-hammer-a-fresh-approach-to/id1767681438",
  }),
  book({
    title: "The E-Myth Revisited",
    author: "Michael E. Gerber",
    why: "Build work that runs on a system, not on one person being good at it.",
    isbn: "9780887307287",
    ebookUrl: "https://books.apple.com/us/book/the-e-myth-revisited/id363686639",
    audioUrl: "https://books.apple.com/us/audiobook/the-e-myth-revisited/id1441492491",
  }),
  book({
    title: "The Five Dysfunctions of a Team",
    author: "Patrick Lencioni",
    why: "Trust, honest disagreement, commitment and accountability, in that order.",
    isbn: "9780787960759",
    ebookUrl: "https://books.apple.com/us/book/the-five-dysfunctions-of-a-team/id381151777",
    audioUrl: "https://books.apple.com/us/audiobook/the-five-dysfunctions-of-a-team/id1418844786",
  }),
  book({
    title: "Buy Back Your Time",
    author: "Dan Martell",
    why: "Hand off recurring work with its context, and choose what the freed time is for.",
    isbn: "9780593422977",
    ebookUrl: "https://books.apple.com/us/book/buy-back-your-time/id1619720614",
    audioUrl: "https://books.apple.com/us/audiobook/buy-back-your-time-get-unstuck-reclaim-your-freedom/id1619914978",
  }),
  book({
    title: "The Lean Startup",
    author: "Eric Ries",
    why: "Test the riskiest idea small before putting the whole team behind it.",
    isbn: "9780307887894",
    ebookUrl: "https://books.apple.com/us/book/the-lean-startup/id422540072",
    audioUrl: "https://books.apple.com/us/audiobook/the-lean-startup-how-todays-entrepreneurs-use/id1417831445",
  }),
  book({
    title: "Building a Second Brain",
    author: "Tiago Forte",
    why: "Write things down where the team can find them, so nobody rediscovers them.",
    isbn: "9781982167387",
    ebookUrl: "https://books.apple.com/us/book/building-a-second-brain/id1595609628",
    audioUrl: "https://books.apple.com/us/audiobook/building-a-second-brain-unabridged/id1595519357",
  }),
];

/** Trims every field and drops an empty link, so what's stored is clean. */
export function normalizeReadingList(books: ReadingListBook[]): ReadingListBook[] {
  return books.map((b) => {
    const out: ReadingListBook = {
      title: b.title.trim(),
      author: b.author.trim(),
      why: b.why.trim(),
    };
    for (const field of READING_LIST_LINK_FIELDS) {
      const value = b[field]?.trim();
      if (value) out[field] = value;
    }
    return out;
  });
}

const LINK_NAMES: Record<LinkField, string> = {
  coverUrl: "cover picture",
  printUrl: "physical book link",
  ebookUrl: "ebook link",
  audioUrl: "audiobook link",
};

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
    for (const field of READING_LIST_LINK_FIELDS) {
      const value = b[field];
      if (value && !/^https?:\/\/\S+$/i.test(value)) {
        problems.push(`${name}'s ${LINK_NAMES[field]} must start with http:// or https://.`);
      }
    }
  });
  return problems;
}
