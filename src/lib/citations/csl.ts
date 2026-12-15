import { z } from "zod";
import type { SourceType } from "@/db/schema";
import { normalizeDoi } from "@/lib/research/dedupe";
import { cleanSourceTitle, UNTITLED_DOCUMENT } from "./source-title";

export const CslAuthorSchema = z.union([
  z.object({
    family: z.string().min(1),
    given: z.string().optional(),
  }),
  z.object({
    literal: z.string().min(1),
  }),
]);

export type CslAuthor = z.infer<typeof CslAuthorSchema>;

export const CslItemSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["article-journal", "book", "report", "dataset", "manuscript", "webpage"]),
  title: z.string().min(1),
  author: z.array(CslAuthorSchema).default([]),
  issued: z
    .object({
      "date-parts": z.array(z.array(z.number().int())),
    })
    .optional(),
  "container-title": z.string().optional(),
  publisher: z.string().optional(),
  DOI: z.string().optional(),
  URL: z.string().optional(),
  /** "a", "b", … when the same author has several works in the same year. Set when loaded. */
  "year-suffix": z.string().optional(),
  accessed: z
    .object({
      "date-parts": z.array(z.array(z.number().int())),
    })
    .optional(),
});

export type CslItem = z.infer<typeof CslItemSchema>;

const INSTITUTIONAL_AUTHOR_RE =
  /\b(?:organization|organisation|bank|ministry|department|university|institute|institutes|agency|commission|council|foundation|bureau|center|centre|association|united\s+nations|world\s+health|collaboration|consortium|committee|working\s+group|task\s+force|team|group|project|testing|labs|laboratories|laboratory|engineering|systems|solutions|technologies|ltd|llc|inc|corp|corporation|society|federation|academy|initiative|programme)\b/i;

/**
 * Strips stray LaTeX grouping braces from author names returned by arXiv/BibTeX feeds
 * (e.g. "Kova{č}i{ć}" -> "Kovačić") and normalizes whitespace.
 */
export function cleanAuthorName(rawName: string): string {
  return rawName
    .replace(/\{([^{}\s]{1,4})\}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function isInstitutionalAuthorName(name: string): boolean {
  return INSTITUTIONAL_AUTHOR_RE.test(name);
}

const NAME_SUFFIX_RE = /^(?:jr|sr|ii|iii|iv|v|phd|md|dds|rn|esq)\.?$/i;

/**
 * Expands compact uppercase initials such as "WT" or "E.A." into space-separated initials
 * ("W T" / "E A") so every formatter outputs "W. T." (APA/Harvard) or "WT" (Vancouver).
 */
function expandCompactInitials(token: string): string {
  const letters = token.replace(/\./g, "").trim();
  if (/^[A-Z]{2,4}$/.test(letters)) {
    return letters.split("").join(" ");
  }
  return token.trim();
}

/**
 * Detects PubMed / Europe PMC "Surname INITIALS" strings without a comma
 * (e.g. "Alharbi WT", "Lee L", "Okafor C", "Al-Mansoor SA", "de Silva R.K.").
 */
function looksLikeTrailingInitials(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed || NAME_SUFFIX_RE.test(trimmed)) return false;
  return /^(?:[A-Z]{1,4}|(?:[A-Z]\.){1,4}|[A-Z]-[A-Z])$/.test(trimmed);
}

/**
 * Repairs legacy CSL author records that were previously stored inverted from PubMed
 * "Surname INITIALS" strings (e.g. `{ family: "WT", given: "Alharbi" }` -> `{ family: "Alharbi", given: "W T" }`).
 */
export function repairInvertedPubMedAuthor(author: CslAuthor): CslAuthor {
  if ("literal" in author) return author;
  const family = author.family.trim();
  const given = author.given?.trim() ?? "";
  if (!given) return author;

  // Strictly all-caps 1–3 ASCII initials in `family`, paired with a mixed-case surname in `given`
  // (real 2-letter surnames like "Ni", "Li", "Wu", "Yu" have lowercase letters and never match).
  const isAllCapsInitials = /^(?:[A-Z]{1,3}|(?:[A-Z]\.){1,3})$/.test(family);
  const givenHasLowercase = /[a-z]/.test(given);
  const givenWords = given.split(/\s+/).filter(Boolean);
  const givenLooksLikeSurname =
    givenHasLowercase &&
    given.length >= 2 &&
    givenWords.length <= 2 &&
    !givenWords.some((w) => /^(?:[A-Z]\.?){1,3}$/.test(w));

  if (isAllCapsInitials && givenLooksLikeSurname) {
    return {
      family: given,
      given: expandCompactInitials(family),
    };
  }
  return author;
}

/**
 * Normalizes a stored CSL author for display/export:
 * 1. Strips stray LaTeX braces (e.g. "Kova{č}i{ć}" -> "Kovačić").
 * 2. Recombines legacy split corporate/group authors (e.g. `{ family: "Collaboration", given: "Euclid" }`
 *    -> `{ literal: "Euclid Collaboration" }`, `{ family: "Testing", given: "Resonate" }` -> `{ literal: "Resonate Testing" }`).
 * 3. Repairs legacy inverted PubMed authors (`{ family: "WT", given: "Alharbi" }` -> `{ family: "Alharbi", given: "W T" }`).
 */
export function repairCslAuthorForDisplay(author: CslAuthor): CslAuthor {
  if ("literal" in author) {
    return { literal: cleanAuthorName(author.literal) };
  }
  const family = cleanAuthorName(author.family);
  const given = author.given ? cleanAuthorName(author.given) : undefined;
  if (given) {
    const combined = `${given} ${family}`;
    if (isInstitutionalAuthorName(family) || isInstitutionalAuthorName(combined)) {
      return { literal: combined };
    }
  }
  return repairInvertedPubMedAuthor(given ? { family, given } : { family });
}

export function parseAuthorToCsl(rawName: string): CslAuthor {
  const clean = cleanAuthorName(rawName);

  if (isInstitutionalAuthorName(clean)) {
    return { literal: clean };
  }

  if (clean.includes(",")) {
    const [family, ...rest] = clean.split(",");
    const given = rest.join(" ").trim();
    if (family?.trim()) {
      return given
        ? { family: family.trim(), given: expandCompactInitials(given) }
        : { family: family.trim() };
    }
  }

  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) {
    return { literal: parts[0]! };
  }

  const last = parts[parts.length - 1]!;
  const preceding = parts.slice(0, -1).join(" ");
  if (looksLikeTrailingInitials(last) && /[a-z]/.test(preceding)) {
    return {
      family: preceding,
      given: expandCompactInitials(last),
    };
  }

  const family = last;
  const given = preceding;
  return { family, given };
}

function mapSourceTypeToCsl(sourceType: SourceType): CslItem["type"] {
  if (sourceType === "peer_reviewed") return "article-journal";
  if (sourceType === "book") return "book";
  if (sourceType === "institutional") return "report";
  if (sourceType === "dataset") return "dataset";
  if (sourceType === "preprint") return "manuscript";
  return "webpage";
}

export interface VerifiedSourceMetadataInput {
  citeKey: string;
  title: string;
  authors: string[];
  year?: number | null;
  venue?: string | null;
  publisher?: string | null;
  doi?: string | null;
  url: string;
  sourceType: SourceType;
  retrievedAt: Date;
}

export function buildCslItemFromSource(input: VerifiedSourceMetadataInput): CslItem {
  const normalizedDoi = normalizeDoi(input.doi);
  const authors = input.authors
    .map((a) => a.trim())
    .filter(Boolean)
    .map(parseAuthorToCsl);

  const raw: CslItem = {
    id: input.citeKey,
    type: mapSourceTypeToCsl(input.sourceType),
    title: cleanSourceTitle(input.title) || UNTITLED_DOCUMENT,
    author: authors,
    ...(input.year ? { issued: { "date-parts": [[input.year]] } } : {}),
    ...(input.venue?.trim() ? { "container-title": input.venue.trim() } : {}),
    ...(input.publisher?.trim() ? { publisher: input.publisher.trim() } : {}),
    ...(normalizedDoi ? { DOI: normalizedDoi } : {}),
    URL: input.url.trim(),
    accessed: {
      "date-parts": [
        [
          input.retrievedAt.getUTCFullYear(),
          input.retrievedAt.getUTCMonth() + 1,
          input.retrievedAt.getUTCDate(),
        ],
      ],
    },
  };

  return CslItemSchema.parse(raw);
}

const CITEKEY_TITLE_STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "are",
  "is",
  "was",
  "were",
  "on",
  "of",
  "in",
  "to",
  "for",
  "from",
  "with",
  "by",
  "at",
  "as",
  "how",
  "why",
  "what",
  "when",
  "where",
  "who",
  "http",
  "https",
  "www",
]);

function pickTitleSlugWord(rawTitle: string): string {
  const cleaned = cleanSourceTitle(rawTitle);
  const words = cleaned
    .replace(/[^a-zA-Z0-9\s]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const meaningful = words.find(
    (w) => w.length >= 3 && /[a-zA-Z]/.test(w) && !CITEKEY_TITLE_STOPWORDS.has(w.toLowerCase())
  );
  return meaningful ?? words[0] ?? "source";
}

export function generateUniqueCiteKey(
  source: { authors: string[]; publisher?: string | null; title: string; year?: number | null },
  usedKeys: Set<string>
): string {
  let baseSlug: string;
  if (source.authors.length > 0) {
    const first = parseAuthorToCsl(source.authors[0]!);
    const label = "family" in first ? first.family : (first.literal.split(/\s+/)[0] ?? "source");
    baseSlug = label;
  } else if (source.publisher?.trim()) {
    baseSlug = pickTitleSlugWord(source.publisher.trim());
  } else {
    baseSlug = pickTitleSlugWord(source.title);
  }

  const cleanSlug =
    baseSlug
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 16) || "source";

  const yearTag = source.year ? String(source.year) : "nd";
  const baseKey = `${cleanSlug}${yearTag}`;

  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }

  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i < alphabet.length; i++) {
    const candidate = `${baseKey}${alphabet[i]}`;
    if (!usedKeys.has(candidate)) {
      usedKeys.add(candidate);
      return candidate;
    }
  }

  let n = 2;
  while (usedKeys.has(`${baseKey}_${n}`)) n++;
  const numbered = `${baseKey}_${n}`;
  usedKeys.add(numbered);
  return numbered;
}
