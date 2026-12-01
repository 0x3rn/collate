import { repairInvertedPubMedAuthor, type CslItem } from "./csl";

/**
 * Cleans the titles that web search results give us before they are shown in a citation.
 *
 * Web pages often carry a file-type tag ("(PDF) …", "(DOC, 2018) …" from ResearchGate / Academia),
 * a site-name suffix ("… - accessdata.fda.gov", "… | BMC Medical Ethics | Full Text"), raw HTML
 * markup ("<i>Beta vulgaris</i>"), or no usable title at all. When a source has no author, its
 * title becomes the in-text citation, so these leak straight into the chapter unless cleaned here.
 */

const LEADING_FILE_TAG =
  /^\s*(?:[([]\s*(?:pdf|doc|docx|html?|ppt|pptx|xls|xlsx)(?:\s*[,;:\-–—]\s*\d{4})?\s*[)\]]|(?:pdf|doc|docx)\s*:)\s*/i;

/** Repository, aggregator, and boilerplate suffixes that only identify where the page was hosted. */
const HOSTING_SITE_NAMES = new Set(
  [
    "researchgate",
    "academia.edu",
    "academia",
    "sciencedirect",
    "pubmed",
    "pubmed central",
    "pmc",
    "ncbi",
    "europe pmc",
    "semantic scholar",
    "google scholar",
    "jstor",
    "scribd",
    "slideshare",
    "studocu",
    "course hero",
    "wikipedia",
    "springerlink",
    "springer",
    "springer nature",
    "nature",
    "wiley online library",
    "wiley",
    "taylor & francis online",
    "tandfonline",
    "sage journals",
    "mdpi",
    "frontiers",
    "plos",
    "plos one",
    "biomed central",
    "bmc medical ethics",
    "bmc nursing",
    "bmc medicine",
    "bmc public health",
    "bmc health services research",
    "full text",
    "abstract",
    "pdf",
    "arxiv",
  ].map((s) => s.toLowerCase())
);

const SITE_SUFFIX = /\s+[-–—|·:]\s+([^\-–—|·:]{2,80})$/;

const TRAILING_CITATION_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "and",
  "or",
  "of",
  "in",
  "on",
  "for",
  "to",
  "by",
  "with",
  "from",
  "at",
  "as",
  "into",
  "through",
  "via",
  "vs",
  "versus",
  "&",
]);

const KNOWN_UPPERCASE_ACRONYMS = new Set([
  "AI",
  "AVO",
  "DNA",
  "RNA",
  "HIV",
  "AIDS",
  "COVID",
  "WHO",
  "FAO",
  "UN",
  "US",
  "USA",
  "UK",
  "EU",
  "GDP",
  "MDA",
  "SOD",
  "CAT",
  "TAC",
  "ROS",
  "GSH",
  "NO",
  "EHR",
  "CDSS",
  "ICU",
  "NMO",
  "CMP",
  "DMO",
  "CRP",
  "MRI",
  "CT",
  "ECG",
  "EEG",
  "FDA",
  "CDC",
  "NIH",
  "SPSS",
  "ANOVA",
  "SEM",
  "SD",
  "1-D",
  "2-D",
  "3-D",
  "4D",
]);

const TITLE_CASE_MINOR_WORDS = new Set([
  "a",
  "an",
  "and",
  "as",
  "at",
  "by",
  "for",
  "from",
  "in",
  "into",
  "of",
  "on",
  "or",
  "the",
  "to",
  "via",
  "with",
]);

function normalizeAllCapsTitle(title: string): string {
  const letters = title.match(/\p{L}/gu) ?? [];
  if (letters.length < 16) return title;
  const upperCount = letters.filter(
    (ch) => ch === ch.toUpperCase() && ch !== ch.toLowerCase()
  ).length;
  if (upperCount / letters.length < 0.85) return title;

  return title
    .split(/\s+/)
    .map((word, idx) => {
      const bare = word.replace(/^[^A-Za-z0-9-]+|[^A-Za-z0-9-]+$/g, "");
      if (KNOWN_UPPERCASE_ACRONYMS.has(bare.toUpperCase())) {
        return word.toUpperCase();
      }
      const lower = word.toLowerCase();
      if (idx > 0 && TITLE_CASE_MINOR_WORDS.has(lower)) {
        return lower;
      }
      return lower.replace(
        /^([^a-z]*)([a-z])/,
        (_, prefix: string, ch: string) => `${prefix}${ch.toUpperCase()}`
      );
    })
    .join(" ");
}

function looksLikeSiteName(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (HOSTING_SITE_NAMES.has(t)) return true;
  if (/^bmc\s+[a-z\s]{3,40}$/.test(t)) return true;
  // A bare domain such as "accessdata.fda.gov" or "www.who.int".
  return /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(t);
}

/** True when a title has real words, not just punctuation, underscores or digits. */
export function isMeaningfulTitle(title: string): boolean {
  const compact = title.replace(/\s+/g, "");
  if (compact.length === 0) return false;
  const letters = (compact.match(/\p{L}/gu) ?? []).length;
  return letters >= 3 && letters / compact.length >= 0.4;
}

/** Returns the cleaned title, or "" when nothing usable is left. */
export function cleanSourceTitle(raw: string | null | undefined): string {
  let title = (raw ?? "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  for (let i = 0; i < 3; i++) title = title.replace(LEADING_FILE_TAG, "").trim();

  // Drop site-name suffixes (e.g. "| BMC Medical Ethics | Full Text", "| ResearchGate"),
  // keeping the title when what is left would be too short.
  for (let i = 0; i < 3; i++) {
    const match = title.match(SITE_SUFFIX);
    if (!match || !looksLikeSiteName(match[1]!)) break;
    const rest = title.slice(0, match.index).trim();
    if (rest.split(" ").length < 2) break;
    title = rest;
  }

  // Strip single trailing period (Europe PMC titles end with "." which causes ".." in APA/Harvard).
  title = title.replace(/\.+$/, "").trim();
  title = normalizeAllCapsTitle(title);

  return isMeaningfulTitle(title) ? title : "";
}

/** Organisations whose documents are usually cited with the organisation as author. */
const ORGANISATION_BY_DOMAIN: Array<[string, string]> = [
  ["fda.gov", "U.S. Food and Drug Administration"],
  ["cdc.gov", "Centers for Disease Control and Prevention"],
  ["who.int", "World Health Organization"],
  ["ema.europa.eu", "European Medicines Agency"],
  ["nice.org.uk", "National Institute for Health and Care Excellence"],
  ["ncdc.gov.ng", "Nigeria Centre for Disease Control"],
  ["nafdac.gov.ng", "National Agency for Food and Drug Administration and Control"],
  ["unicef.org", "UNICEF"],
  ["un.org", "United Nations"],
  ["worldbank.org", "World Bank"],
  ["imf.org", "International Monetary Fund"],
  ["oecd.org", "OECD"],
];

export function organisationForUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const [domain, name] of ORGANISATION_BY_DOMAIN) {
    if (host === domain || host.endsWith(`.${domain}`)) return name;
  }
  return null;
}

export const UNTITLED_DOCUMENT = "[Untitled document]";

/**
 * The version of a stored citation that is shown and exported: a cleaned title (or
 * "[Untitled document]"), and, for an authorless page from a known organisation such as the
 * FDA, that organisation as the author, which is how APA, Harvard and others cite such documents.
 */
export function normalizeCslItemForDisplay(item: CslItem): CslItem {
  const title = cleanSourceTitle(item.title) || UNTITLED_DOCUMENT;
  const repairedAuthors = item.author.map(repairInvertedPubMedAuthor);
  const organisation =
    repairedAuthors.length === 0 && !item.publisher?.trim() ? organisationForUrl(item.URL) : null;
  return {
    ...item,
    title,
    author: organisation ? [{ literal: organisation }] : repairedAuthors,
  };
}

/**
 * The few title words used in place of an author in an in-text citation ("Metoclopramide-Induced
 * Extrapyramidal Signs"), cut at a word boundary, never inside brackets, never ending on a
 * dash/comma, and never ending mid-phrase on a dangling preposition or conjunction ("by", "and").
 */
export function shortTitleForCitation(title: string, maxWords = 4): string {
  if (title === UNTITLED_DOCUMENT) return "Untitled document";
  const words = title.split(/\s+/).filter(Boolean);
  const isWord = (w: string) => /[\p{L}\p{N}]/u.test(w);
  const picked: string[] = [];
  let counted = 0;
  let depth = 0;
  for (const word of words) {
    if (counted >= maxWords && depth === 0) break;
    if (counted >= maxWords + 4) break;
    picked.push(word);
    if (isWord(word)) counted++;
    depth += (word.match(/[([]/g) ?? []).length - (word.match(/[)\]]/g) ?? []).length;
  }
  // Still inside an unclosed bracket: drop back to before it opened.
  if (depth > 0) {
    const open = picked.findIndex((w) => /[([]/.test(w));
    if (open > 0) picked.splice(open);
  }
  // Drop trailing dangling prepositions/conjunctions/articles (e.g. "Deep Reservoirs Delineation by" -> "Deep Reservoirs Delineation")
  while (picked.length > 2) {
    const tail = picked[picked.length - 1]!.replace(/[^a-zA-Z&]/g, "").toLowerCase();
    if (TRAILING_CITATION_STOPWORDS.has(tail)) {
      picked.pop();
    } else {
      break;
    }
  }
  let short = picked.join(" ");
  short = short.replace(/[\s\-–—:;,.|/]+$/u, "").trim();
  return short || title.slice(0, 40).trim();
}

/**
 * Gives works by the same author in the same year the letters a, b, c… (ordered by title, as in
 * an APA reference list), so two FDA labels with no date read "(U.S. Food and Drug
 * Administration, n.d.-a)" and "(…, n.d.-b)" instead of looking like one source. Works that are
 * unique for their author and year get no letter. Returns new items; the input is not changed.
 */
export function assignYearSuffixes(items: Map<string, CslItem>): Map<string, CslItem> {
  const identity = (item: CslItem) => {
    const who =
      item.author.length > 0
        ? item.author
            .map((a) => ("literal" in a ? a.literal : `${a.family}|${a.given ?? ""}`))
            .join(";")
        : `title:${item.publisher?.trim() || shortTitleForCitation(item.title)}`;
    const year = item.issued?.["date-parts"]?.[0]?.[0] ?? "nd";
    return `${who.toLowerCase()}::${year}`;
  };

  const groups = new Map<string, string[]>();
  for (const [key, item] of items) {
    const id = identity(item);
    groups.set(id, [...(groups.get(id) ?? []), key]);
  }

  const result = new Map<string, CslItem>();
  const suffixByKey = new Map<string, string>();
  for (const keys of groups.values()) {
    if (keys.length < 2) continue;
    keys
      .slice()
      .sort((a, b) => {
        const ta = items.get(a)!.title.toLowerCase();
        const tb = items.get(b)!.title.toLowerCase();
        return ta < tb ? -1 : ta > tb ? 1 : a < b ? -1 : 1;
      })
      .forEach((key, i) => suffixByKey.set(key, String.fromCharCode(97 + (i % 26))));
  }
  for (const [key, item] of items) {
    const suffix = suffixByKey.get(key);
    const { "year-suffix": _unused, ...rest } = item;
    result.set(key, suffix ? { ...rest, "year-suffix": suffix } : rest);
  }
  return result;
}

/**
 * Applies same-author-year letters over only the sources cited in the given text, so a chapter
 * or exported document letters its own citations a, b, c… in step with its own reference list.
 */
export function withYearSuffixesForText(
  registry: Map<string, CslItem>,
  ...texts: string[]
): Map<string, CslItem> {
  const cited = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(/@([a-zA-Z0-9_:-]+)/g)) {
      if (registry.has(match[1]!)) cited.add(match[1]!);
    }
  }
  const subset = new Map<string, CslItem>();
  for (const key of cited) subset.set(key, registry.get(key)!);
  const lettered = assignYearSuffixes(subset);
  const result = new Map<string, CslItem>();
  for (const [key, item] of registry) result.set(key, lettered.get(key) ?? item);
  return result;
}
