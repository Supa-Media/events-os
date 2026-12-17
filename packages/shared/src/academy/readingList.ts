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

/** A default book. The cover comes from Bookshop.org's image CDN by print
 *  ISBN. Buy links (Dev2's choice, 2026-12-17): the physical book on Amazon
 *  (its ISBN-10 page, or an ISBN search where there is no ISBN-10), the
 *  Kindle store searched for the title, and the book's Audible page. */
function book(b: {
  title: string;
  author: string;
  why: string;
  isbn: string;
  printUrl: string;
  ebookUrl: string;
  audioUrl: string;
}): ReadingListBook {
  return {
    title: b.title,
    author: b.author,
    why: b.why,
    coverUrl: `https://images-us.bookshop.org/ingram/${b.isbn}.jpg?height=500&v=v2`,
    printUrl: b.printUrl,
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
    printUrl: "https://www.amazon.com/s?k=9798887504315&i=stripbooks",
    ebookUrl: "https://www.amazon.com/s?k=Beyond+the+Hammer+Brian+Gottlieb&i=digital-text",
    audioUrl: "https://www.audible.com/pd/Beyond-the-Hammer-Audiobook/B0DGLZ4RPX",
  }),
  book({
    title: "The E-Myth Revisited",
    author: "Michael E. Gerber",
    why: "Build work that runs on a system, not on one person being good at it.",
    isbn: "9780887307287",
    printUrl: "https://www.amazon.com/dp/0887307280",
    ebookUrl: "https://www.amazon.com/s?k=The+E-Myth+Revisited+Michael+E.+Gerber&i=digital-text",
    audioUrl: "https://www.audible.com/pd/The-E-Myth-Revisited-Audiobook/B002V1LGZE",
  }),
  book({
    title: "The Five Dysfunctions of a Team",
    author: "Patrick Lencioni",
    why: "Trust, honest disagreement, commitment and accountability, in that order.",
    isbn: "9780787960759",
    printUrl: "https://www.amazon.com/dp/0787960756",
    ebookUrl: "https://www.amazon.com/s?k=The+Five+Dysfunctions+of+a+Team+Patrick+Lencioni&i=digital-text",
    audioUrl: "https://www.audible.com/pd/The-Five-Dysfunctions-of-a-Team-Audiobook/B002V08E64",
  }),
  book({
    title: "Buy Back Your Time",
    author: "Dan Martell",
    why: "Hand off recurring work with its context, and choose what the freed time is for.",
    isbn: "9780593422977",
    printUrl: "https://www.amazon.com/dp/059342297X",
    ebookUrl: "https://www.amazon.com/s?k=Buy+Back+Your+Time+Dan+Martell&i=digital-text",
    audioUrl: "https://www.audible.com/pd/Buy-Back-Your-Time-Audiobook/B09YMMFV2G",
  }),
  book({
    title: "The Lean Startup",
    author: "Eric Ries",
    why: "Test the riskiest idea small before putting the whole team behind it.",
    isbn: "9780307887894",
    printUrl: "https://www.amazon.com/dp/0307887898",
    ebookUrl: "https://www.amazon.com/s?k=The+Lean+Startup+Eric+Ries&i=digital-text",
    audioUrl: "https://www.audible.com/pd/The-Lean-Startup-Audiobook/B005LXV0HI",
  }),
  book({
    title: "Building a Second Brain",
    author: "Tiago Forte",
    why: "Write things down where the team can find them, so nobody rediscovers them.",
    isbn: "9781982167387",
    printUrl: "https://www.amazon.com/dp/1982167386",
    ebookUrl: "https://www.amazon.com/s?k=Building+a+Second+Brain+Tiago+Forte&i=digital-text",
    audioUrl: "https://www.audible.com/pd/Building-a-Second-Brain-Audiobook/B09MGHPVP4",
  }),
  book({
    title: "The 21 Irrefutable Laws of Leadership",
    author: "John C. Maxwell",
    why: "Leadership is influence, and these are the laws that decide how far it reaches.",
    isbn: "9781400236169",
    printUrl: "https://www.amazon.com/dp/1400236169",
    ebookUrl: "https://www.amazon.com/s?k=The+21+Irrefutable+Laws+of+Leadership+John+C.+Maxwell&i=digital-text",
    audioUrl: "https://www.audible.com/pd/The-21-Irrefutable-Laws-of-Leadership-25th-Anniversary-Audiobook/B09MGC94DG",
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
