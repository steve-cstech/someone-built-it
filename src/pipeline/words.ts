/** Words that carry no meaning in a search. */
const FILLER: ReadonlySet<string> = new Set([
  'a', 'an', 'and', 'or', 'the', 'to', 'of', 'for', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'their', 'your',
  'its', 'who', 'that', 'which', 'get', 'gets', 'help', 'helps', 'let', 'lets', 'make', 'makes', 'is', 'are',
]);

/**
 * The meaningful words of a text in order, lower case, without quote marks or filler words. The earnings searches
 * use the first few rather than the whole job in quotes: a quoted sentence such as "log hive inspections and get varroa
 * treatment reminders" appears nowhere, so both searches came back empty on the third real run (11 Dec 2026).
 */
export function keyWords(text: string): string[] {
  return text
    .replace(/["\u201c\u201d]/g, ' ')
    .toLowerCase()
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter((w) => w.length > 0 && !FILLER.has(w));
}
