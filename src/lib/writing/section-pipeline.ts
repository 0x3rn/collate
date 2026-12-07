import { z } from "zod";
import type { ChapterType } from "@/config/outline";
import { WRITING_CONFIG } from "@/config/writing";
import type { ClaimVerdict, ProjectType, SpellingVariant, WritingComplexity } from "@/db/schema";
import { callLLM, type CallLLMContext } from "@/lib/ai/call-llm";
import {
  formatUnitHeading,
  resolveStudyArchetype,
  unitNounSingular,
  type StudyArchetype,
} from "@/lib/outline/structures";
import type { RetrievedEvidencePassage } from "./retrieval";
import { writingStyleForLevel } from "./level-style";

export const DraftClaimOutputSchema = z.object({
  text: z.string().trim().min(5),
  citeKey: z.string().trim().min(1),
  passageId: z.string().trim().min(1),
});

export const SectionDraftOutputSchema = z.object({
  prose: z.string().trim().min(20),
  claims: z.array(DraftClaimOutputSchema).default([]),
});

export type DraftClaimOutput = z.infer<typeof DraftClaimOutputSchema>;
export type SectionDraftOutput = z.infer<typeof SectionDraftOutputSchema>;

export const ClaimVerificationResponseSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().int().min(0),
      verdict: z.enum(["supported", "partly_supported", "unsupported"]),
      notes: z.string().default(""),
    })
  ),
});

export interface VerifiedSectionClaim {
  text: string;
  citationId: string;
  citeKey: string;
  passageId: string;
  verdict: ClaimVerdict;
  verified: boolean;
  verifierNotes: string;
}

export interface VerifiedSectionResult {
  prose: string;
  wordCount: number;
  claims: VerifiedSectionClaim[];
  rewriteAttempts: number;
  preservedExistingClaims?: boolean;
}

export function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return raw.slice(start, end + 1);
}

function buildEvidenceBlock(passages: RetrievedEvidencePassage[]): string {
  return passages
    .map(
      (p) =>
        `[PASSAGE:${p.passageId} | CITE:@${p.citeKey} | SOURCE:${p.sourceTitle} (${p.year ?? "n.d."}) | LOC:${p.location}]\n${p.text}`
    )
    .join("\n\n");
}

export function normalizeCiteKey(raw: string): string {
  return raw.trim().replace(/^\[/, "").replace(/\]$/, "").replace(/^@/, "").trim();
}

export interface IndexedProseSentence {
  index: number;
  text: string;
}

type ProseBlockUnit =
  { kind: "raw"; text: string } | { kind: "paragraph"; sentences: IndexedProseSentence[] };

const NON_SENTENCE_END_ABBREV_RE =
  /\b(?:et\s+al|e\.g|i\.e|vs|etc|dr|mr|mrs|ms|prof|fig|figs|no|nos|vol|pp|p|st|eq|eqs|sp|spp|var|approx|cf|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i;

function isStructuralMarkdownBlock(block: string): boolean {
  const trimmed = block.trim();
  if (!trimmed) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^<!--[\s\S]*-->$/.test(trimmed)) return true;
  if (/^:::figure\b/i.test(trimmed)) return true;
  const lines = trimmed.split(/\r?\n/).map((l) => l.trim());
  if (lines.every((l) => l.startsWith("|") || /^[-:| ]+$/.test(l))) return true;
  return false;
}

export function splitParagraphIntoSentences(paragraph: string): string[] {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];

  const sentences: string[] = [];
  let start = 0;
  const boundaryRe = /([.!?])([ \t]+)(?=[A-Z0-9"'([*_])/g;
  let match: RegExpExecArray | null;

  while ((match = boundaryRe.exec(trimmed)) !== null) {
    const endIdx = match.index + match[1]!.length;
    const candidate = trimmed.slice(start, endIdx).trim();
    if (NON_SENTENCE_END_ABBREV_RE.test(candidate)) {
      continue;
    }
    if (candidate) {
      sentences.push(candidate);
    }
    start = match.index + match[0].length;
  }

  const tail = trimmed.slice(start).trim();
  if (tail) {
    sentences.push(tail);
  }
  return sentences;
}

export function splitProseIntoBlocksAndSentences(prose: string): {
  blocks: ProseBlockUnit[];
  sentences: IndexedProseSentence[];
} {
  const rawBlocks = prose.replace(/\r\n/g, "\n").split(/\n{2,}/);
  const blocks: ProseBlockUnit[] = [];
  const sentences: IndexedProseSentence[] = [];
  let nextIndex = 0;

  for (const rawBlock of rawBlocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    if (isStructuralMarkdownBlock(trimmed)) {
      blocks.push({ kind: "raw", text: trimmed });
      continue;
    }

    // Preserve multi-line bullet/numbered lists or mixed heading + prose blocks line-by-line
    const lines = trimmed.split("\n");
    const hasHeadingOrTableLine = lines.some(
      (l) =>
        /^#{1,6}\s+/.test(l.trim()) || l.trim().startsWith("|") || /^:::figure\b/i.test(l.trim())
    );
    if (hasHeadingOrTableLine) {
      blocks.push({ kind: "raw", text: trimmed });
      continue;
    }

    const parts = splitParagraphIntoSentences(trimmed);
    if (parts.length === 0) {
      blocks.push({ kind: "raw", text: trimmed });
      continue;
    }

    const indexed: IndexedProseSentence[] = parts.map((text) => {
      const item = { index: nextIndex++, text };
      sentences.push(item);
      return item;
    });
    blocks.push({ kind: "paragraph", sentences: indexed });
  }

  return { blocks, sentences };
}

export function normalizeSentenceForVerification(sentence: string): string {
  return sentence.trim().replace(/\s+/g, " ");
}

function stripCitationsAndPunct(text: string): string {
  return text
    .replace(/\[[^\]]*@[^\]]*\]/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CLAIM_MATCH_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "that",
  "with",
  "from",
  "this",
  "were",
  "have",
  "been",
  "into",
  "their",
  "they",
  "which",
  "also",
  "than",
  "such",
  "more",
  "most",
  "only",
]);

function extractClaimContentWords(text: string): Set<string> {
  return new Set(
    stripCitationsAndPunct(text)
      .split(" ")
      .filter((w) => w.length >= 3 && !CLAIM_MATCH_STOPWORDS.has(w))
  );
}

function extractSentenceCiteKeys(sentence: string): Set<string> {
  const keys = new Set<string>();
  const brackets = sentence.match(/\[([^\]]*@[^\]]*)\]/g) ?? [];
  for (const bracket of brackets) {
    for (const m of bracket.matchAll(/@([a-zA-Z0-9_:-]+)/g)) {
      if (m[1]) keys.add(normalizeCiteKey(m[1]));
    }
  }
  return keys;
}

export function resolveClaimSentenceIndex(
  claim: { text: string; citeKey: string },
  sentences: IndexedProseSentence[]
): number | null {
  if (sentences.length === 0) return null;
  const cleanKey = normalizeCiteKey(claim.citeKey);
  const rawClaim = claim.text.trim();
  const normClaim = stripCitationsAndPunct(rawClaim);
  const claimWords = extractClaimContentWords(rawClaim);

  // 1. Exact raw substring or normalized containment (preferring sentences that also cite cleanKey)
  const exactMatches = sentences.filter(
    (s) =>
      (rawClaim.length >= 8 && s.text.includes(rawClaim)) ||
      (normClaim.length >= 8 && stripCitationsAndPunct(s.text).includes(normClaim))
  );
  if (exactMatches.length === 1) return exactMatches[0]!.index;
  if (exactMatches.length > 1) {
    const withKey = exactMatches.find((s) => extractSentenceCiteKeys(s.text).has(cleanKey));
    return (withKey ?? exactMatches[0]!).index;
  }

  // 2. CiteKey-scoped lexical matching
  const citingSentences = sentences.filter((s) => extractSentenceCiteKeys(s.text).has(cleanKey));
  if (citingSentences.length > 0 && claimWords.size > 0) {
    let bestIdx: number | null = null;
    let bestRecall = 0;
    let bestShared = 0;

    for (const s of citingSentences) {
      const sWords = extractClaimContentWords(s.text);
      let shared = 0;
      for (const w of claimWords) {
        if (sWords.has(w)) shared++;
      }
      const recall = shared / claimWords.size;
      if (recall > bestRecall || (recall === bestRecall && shared > bestShared)) {
        bestRecall = recall;
        bestShared = shared;
        bestIdx = s.index;
      }
    }

    if (
      bestIdx !== null &&
      (bestRecall >= 0.4 || (citingSentences.length === 1 && bestShared >= 1))
    ) {
      return bestIdx;
    }
  }

  // 3. Global high-overlap fallback (handles paraphrased model claims or misplaced citeKey)
  if (claimWords.size >= 3) {
    let bestIdx: number | null = null;
    let bestRecall = 0;
    let bestShared = 0;
    for (const s of sentences) {
      const sWords = extractClaimContentWords(s.text);
      let shared = 0;
      for (const w of claimWords) {
        if (sWords.has(w)) shared++;
      }
      const recall = shared / claimWords.size;
      if (recall > bestRecall || (recall === bestRecall && shared > bestShared)) {
        bestRecall = recall;
        bestShared = shared;
        bestIdx = s.index;
      }
    }
    if (bestIdx !== null && bestRecall >= 0.65 && bestShared >= 3) {
      return bestIdx;
    }
  }

  return null;
}

export function removeUnsupportedSentencesFromProse(
  prose: string,
  unsupportedClaims: Array<{ text: string; citeKey: string; sentenceIndex?: number | null }>
): { prose: string; removedCount: number; remainingUnsupportedCount: number } {
  if (unsupportedClaims.length === 0) {
    return { prose, removedCount: 0, remainingUnsupportedCount: 0 };
  }

  const parsed = splitProseIntoBlocksAndSentences(prose);
  const removedIndices = new Set<number>();

  for (const bad of unsupportedClaims) {
    if (
      typeof bad.sentenceIndex === "number" &&
      parsed.sentences.some((s) => s.index === bad.sentenceIndex)
    ) {
      removedIndices.add(bad.sentenceIndex);
      continue;
    }
    const resolved = resolveClaimSentenceIndex(bad, parsed.sentences);
    if (resolved !== null) {
      removedIndices.add(resolved);
    }
  }

  const rebuiltBlocks: string[] = [];
  for (const block of parsed.blocks) {
    if (block.kind === "raw") {
      rebuiltBlocks.push(block.text);
      continue;
    }
    const kept = block.sentences
      .filter((s) => !removedIndices.has(s.index))
      .map((s) => s.text.trim())
      .filter(Boolean);
    if (kept.length > 0) {
      rebuiltBlocks.push(kept.join(" "));
    }
  }

  let cleanedProse = rebuiltBlocks.join("\n\n").trim();

  // Fallback substring strip only for any unsupported claim that could not be resolved to a sentence index
  for (const bad of unsupportedClaims) {
    const resolvedIdx =
      typeof bad.sentenceIndex === "number"
        ? bad.sentenceIndex
        : resolveClaimSentenceIndex(bad, parsed.sentences);
    if (resolvedIdx === null && bad.text.trim().length >= 8 && cleanedProse.includes(bad.text)) {
      cleanedProse = cleanedProse
        .replace(bad.text, "")
        .replace(/[ ]{2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    }
  }

  // Re-check post-removal to confirm no targeted unsupported sentences survived in prose
  const remainingSentences = splitProseIntoBlocksAndSentences(cleanedProse).sentences;
  let remainingUnsupportedCount = 0;
  for (const bad of unsupportedClaims) {
    if (resolveClaimSentenceIndex(bad, remainingSentences) !== null) {
      remainingUnsupportedCount++;
    }
  }

  return {
    prose: cleanedProse,
    removedCount: removedIndices.size,
    remainingUnsupportedCount,
  };
}

function extractClaimsFromProse(
  prose: string,
  passages: RetrievedEvidencePassage[]
): Array<DraftClaimOutput & { sentenceIndex: number }> {
  const byKey = new Map(passages.map((p) => [p.citeKey, p]));
  const extractedClaims: Array<DraftClaimOutput & { sentenceIndex: number }> = [];
  const seen = new Set<string>();
  const { sentences } = splitProseIntoBlocksAndSentences(prose);

  for (const sentence of sentences) {
    const trimmedSentence = sentence.text.trim();
    if (trimmedSentence.length <= 10) continue;
    const bracketMatches = trimmedSentence.match(/\[([^\]]*@[^\]]*)\]/g) ?? [];
    for (const bracket of bracketMatches) {
      const keyMatches = bracket.match(/@([a-zA-Z0-9_:-]+)/g) ?? [];
      for (const rawKey of keyMatches) {
        const key = normalizeCiteKey(rawKey);
        const dedupeKey = `${sentence.index}::${key}`;
        if (seen.has(dedupeKey)) continue;
        const passage = byKey.get(key);
        if (passage) {
          seen.add(dedupeKey);
          extractedClaims.push({
            text: trimmedSentence,
            citeKey: key,
            passageId: passage.passageId,
            sentenceIndex: sentence.index,
          });
        }
      }
    }
  }

  return extractedClaims;
}

function parseDraftJsonOrFallback(
  rawText: string,
  passages: RetrievedEvidencePassage[]
): SectionDraftOutput {
  const jsonSlice = extractJsonObject(rawText);
  if (jsonSlice) {
    try {
      const parsed = SectionDraftOutputSchema.safeParse(JSON.parse(jsonSlice));
      if (parsed.success) {
        const normalizedClaims = parsed.data.claims.map((c) => ({
          ...c,
          citeKey: normalizeCiteKey(c.citeKey),
        }));
        return {
          prose: parsed.data.prose,
          claims:
            normalizedClaims.length > 0
              ? normalizedClaims
              : extractClaimsFromProse(parsed.data.prose, passages),
        };
      }
    } catch {
      // Fallback below
    }
  }

  return {
    prose: rawText.trim(),
    claims: extractClaimsFromProse(rawText, passages),
  };
}

export interface DraftFigureContext {
  id: string;
  url: string;
  sourceUrl?: string;
  alt: string;
  caption: string;
  attribution: string;
  width: number;
  height: number;
}

export function isWorkStructureSection(sectionHeading: string): boolean {
  return /\b(structure|organi[sz]ation|outline|overview|layout)\b.*\b(work|study|thesis|dissertation|paper|report|project|chapters?|sections?)\b|\b(chapter|section)\s+(overview|breakdown|summaries?|organisation|organization)\b/i.test(
    sectionHeading
  );
}

/**
 * Produces explicit document-format and study-mode instructions so the drafting model
 * respects work type (research paper vs project vs thesis), chapter vs continuous-section
 * layout, and pure-literature vs experimental scope.
 */
export function buildDocumentModePromptGuidance(params: {
  projectType?: ProjectType;
  useChapters?: boolean;
  isExperimental?: boolean;
  hasEmpiricalData?: boolean;
  chapterTitle: string;
  sectionHeading: string;
}): string[] {
  const projectType = params.projectType ?? "project";
  const useChapters = params.useChapters ?? true;
  const isExperimental = params.isExperimental ?? false;
  const isExplicitResultsUnit = /\b(results?|findings?|data\s+presentation)\b/i.test(
    params.chapterTitle
  );
  const lines: string[] = [];

  if (projectType === "research") {
    if (!useChapters) {
      lines.push(
        `DOCUMENT FORMAT (CONTINUOUS RESEARCH PAPER — NO CHAPTERS): You are drafting subsection "${params.sectionHeading}" inside top-level paper section "${params.chapterTitle}". Write crisp, cohesive journal-article prose. NEVER refer to "Chapter 1", "this chapter", or "subsequent chapters"; refer to "this paper", "this section", or "subsequent sections" instead.`
      );
    } else {
      lines.push(
        `DOCUMENT FORMAT (CHAPTERED RESEARCH PAPER): You are drafting section "${params.sectionHeading}" within chapter "${params.chapterTitle}" of a chaptered research paper.`
      );
    }
  } else if (projectType === "thesis") {
    if (!useChapters) {
      lines.push(
        `DOCUMENT FORMAT (CONTINUOUS SECTION-BASED THESIS — NO CHAPTERS): You are drafting subsection "${params.sectionHeading}" within top-level section "${params.chapterTitle}". NEVER refer to "Chapter 1", "this chapter", or "the next chapter"; refer to "this thesis", "this section", and numbered sections instead.`
      );
    } else {
      lines.push(
        `DOCUMENT FORMAT (FORMAL ACADEMIC THESIS): You are drafting section "${params.sectionHeading}" within chapter "${params.chapterTitle}" of an academic thesis.`
      );
    }
  } else if (projectType === "project") {
    if (!useChapters) {
      lines.push(
        `DOCUMENT FORMAT (CONTINUOUS PROJECT REPORT — NO CHAPTERS): You are drafting subsection "${params.sectionHeading}" within top-level section "${params.chapterTitle}". NEVER refer to "Chapter 1" or "this chapter"; refer to "this study", "this report", and numbered sections instead.`
      );
    } else {
      lines.push(
        `DOCUMENT FORMAT (ACADEMIC PROJECT): You are drafting section "${params.sectionHeading}" within chapter "${params.chapterTitle}" of an academic project.`
      );
    }
  }

  if (
    projectType !== "assignment" &&
    !isExperimental &&
    !params.hasEmpiricalData &&
    !isExplicitResultsUnit
  ) {
    lines.push(
      "STUDY MODE (PURE LITERATURE / NON-EXPERIMENTAL DESK RESEARCH): This study is built strictly from published scholarship, conceptual frameworks, legal/policy documents, and secondary literature. There are NO primary laboratory experiments, NO field surveys, NO questionnaires, NO original sample sizes, and NO primary empirical datasets. NEVER invent sample sizes, survey respondents, questionnaires, laboratory assays, SPSS tests, or experimental results; develop rigorous conceptual, thematic, comparative, and critical analysis strictly grounded in the verified passages."
    );
  }

  return lines;
}

const NON_ACRONYM_TOKENS = new Set([
  "FIG",
  "TAB",
  "REF",
  "SEC",
  "CH",
  "ET",
  "AL",
  "VS",
  "IE",
  "EG",
  "ND",
  "SD",
  "SE",
  "SEM",
  "CI",
  "DF",
  "NO",
  "ID",
]);

function extractExpansionBeforeAcronym(precedingText: string, acronym: string): string | null {
  const words = precedingText
    .replace(/[^A-Za-z0-9'\s-]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return null;

  const letters = acronym.replace(/[^A-Za-z]/g, "").toLowerCase();
  if (letters.length < 2) return null;
  const firstLetter = letters[0]!;

  // Look back up to `letters.length + 3` words for the closest clean expansion starting with firstLetter
  const maxWindow = Math.min(words.length, Math.max(2, letters.length + 3));
  const slice = words.slice(words.length - maxWindow);

  // Prefer single-word biochemical/compound expansion right before the acronym (e.g. "malondialdehyde (MDA)", "catalase (CAT)")
  const lastWord = slice[slice.length - 1]!;
  if (lastWord.length >= 5 && lastWord[0]!.toLowerCase() === firstLetter) {
    // Check if all acronym letters appear in order inside lastWord (e.g. MalonDiAldehyde -> MDA, CATalase -> CAT)
    let cursor = 0;
    const lw = lastWord.toLowerCase();
    for (const ch of letters) {
      const idx = lw.indexOf(ch, cursor);
      if (idx === -1) {
        cursor = -1;
        break;
      }
      cursor = idx + 1;
    }
    if (cursor !== -1) {
      return lastWord;
    }
  }

  // Otherwise anchor on the closest multi-word span starting with firstLetter
  for (let start = slice.length - 2; start >= 0; start--) {
    if (slice[start]![0]!.toLowerCase() === firstLetter) {
      const candidate = slice.slice(start).join(" ").trim();
      if (candidate.length >= 4) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Extracts abbreviations already defined as "Full Term (ACRONYM)" in prior chapters,
 * earlier sections of the current chapter, or the project glossary so later sections
 * reuse them cleanly without repeatedly re-expanding the same acronym.
 */
export function extractDefinedAbbreviations(
  text: string
): Array<{ acronym: string; expansion: string }> {
  if (!text.trim()) return [];
  const found = new Map<string, string>();
  const re = /\(([A-Z][A-Z0-9-]{1,7})\)/g;
  for (const match of text.matchAll(re)) {
    const acronym = match[1]?.trim() ?? "";
    if (!acronym || NON_ACRONYM_TOKENS.has(acronym)) continue;
    const matchIndex = match.index ?? 0;
    const preceding = text.slice(Math.max(0, matchIndex - 90), matchIndex);
    // Stop at sentence/clause boundary so we never cross punctuation
    const clause = preceding.split(/[.!?;:\r\n]/).pop() ?? preceding;
    const expansion = extractExpansionBeforeAcronym(clause, acronym);
    if (!expansion) continue;
    if (!found.has(acronym)) {
      found.set(acronym, expansion);
      if (found.size >= 25) break;
    }
  }
  return Array.from(found.entries()).map(([acronym, expansion]) => ({ acronym, expansion }));
}

function normalizeHeadingForCompare(raw: string): string {
  return raw
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\*{1,2}|\*{1,2}$/g, "")
    .replace(/^(?:chapter|section)\s+\d+\s*[:.\-\u2013\u2014]?\s*/i, "")
    .replace(/^\d+(?:\.\d+)*\.?\s+/, "")
    .replace(/[:.\s]+$/g, "")
    .toLowerCase()
    .trim();
}

/**
 * Deterministic post-draft sanitizer:
 * 1. Removes an accidental duplicate leading heading matching `sectionHeading`.
 * 2. Strips stray inline backticks around ordinary scientific units/terms (e.g. `nmol/L`).
 * 3. Replaces leaked internal meta-labels like "(User-Supplied Dataset)" with natural prose.
 */
export function cleanDraftedSectionProse(prose: string, sectionHeading: string): string {
  let cleaned = prose.trim();
  const targetNorm = normalizeHeadingForCompare(sectionHeading);

  if (targetNorm.length >= 3) {
    const lines = cleaned.split(/\r?\n/);
    let dropCount = 0;
    while (dropCount < lines.length && lines[dropCount]!.trim() === "") {
      dropCount++;
    }
    const firstNonEmpty = lines[dropCount]?.trim() ?? "";
    const looksLikeStandaloneHeading =
      /^#{1,6}\s+/.test(firstNonEmpty) ||
      (/^\*\*[^*]+\*\*$/.test(firstNonEmpty) && firstNonEmpty.length <= 160);

    if (looksLikeStandaloneHeading && normalizeHeadingForCompare(firstNonEmpty) === targetNorm) {
      let nextIdx = dropCount + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") {
        nextIdx++;
      }
      cleaned = lines.slice(nextIdx).join("\n").trim();
    }
  }

  // Unwrap stray inline backticks outside fenced code blocks (keep ``` fenced blocks untouched)
  const segments = cleaned.split(/(```[\s\S]*?```)/g);
  cleaned = segments
    .map((seg) => {
      if (seg.startsWith("```")) return seg;
      return seg.replace(/`([^`\r\n]{1,60})`/g, (_m, inner: string) => {
        // Keep genuine multi-token code invocations like `npm run test`, unwrap scientific units/words
        if (/^[a-z0-9_-]+\s+[a-z0-9_./-]+\s+--/i.test(inner)) return `\`${inner}\``;
        return inner;
      });
    })
    .join("");

  // Remove leaked internal prompt labels
  cleaned = cleaned
    .replace(/\s*\(User-Supplied Dataset\)/gi, "")
    .replace(/\buser-supplied dataset\b/gi, "experimental dataset")
    .replace(/\buploaded CSV dataset\b/gi, "experimental dataset");

  return cleaned.trim();
}

/**
 * Produces enforceable chapter-role contracts (tense, anti-duplication, anti-bloat,
 * abbreviation discipline, and discipline-specific methodology/results rules).
 */
export function buildChapterRoleContract(params: {
  chapterType?: ChapterType | null;
  chapterNumber?: number;
  chapterTitle: string;
  sectionHeading: string;
  sectionOrderIndex?: number;
  wordBudget?: number;
  useChapters?: boolean;
  chapterSectionHeadings?: string[];
  studyArchetype?: StudyArchetype | null;
  topic?: string;
  field?: string | null;
  isExperimental?: boolean;
  hasEmpiricalData?: boolean;
  definedAbbreviations?: Array<{ acronym: string; expansion: string }>;
}): string[] {
  const archetype = resolveStudyArchetype({
    isExperimental: params.isExperimental ?? false,
    explicitArchetype: params.studyArchetype,
    title: params.topic,
    field: params.field,
  });

  const inferredRole: string =
    params.chapterType ??
    (/\bintroduction\b/i.test(params.chapterTitle)
      ? "introduction"
      : /\b(literature\s+review|theoretical\s+framework|conceptual\s+framework)\b/i.test(
            params.chapterTitle
          )
        ? "literature_review"
        : /\b(methodolog|materials?\s+and\s+methods?)\b/i.test(params.chapterTitle)
          ? "methodology"
          : /\b(results?|findings?|data\s+presentation)\b/i.test(params.chapterTitle)
            ? "results"
            : /\bdiscussion\b/i.test(params.chapterTitle)
              ? "discussion"
              : /\b(conclusion|summary|recommend)\b/i.test(params.chapterTitle)
                ? "conclusion"
                : "general");

  const lines: string[] = [];

  if (inferredRole === "introduction") {
    const heading = params.sectionHeading;
    const hasHypotheses = /\bhypothes[ei]s\b/i.test(heading);
    const hasQuestions = /\bresearch\s+questions?\b/i.test(heading);
    const hasObjectives = /\b(aim|objectives?)\b/i.test(heading);
    const hasDefinitions = /\bdefinition\s+of\s+(?:key\s+|operational\s+)?terms\b/i.test(heading);
    const isBackground = /\bbackground\b/i.test(heading);

    if (hasHypotheses) {
      lines.push(
        "INTRODUCTION SUBSECTION ROLE (STANDARD ACADEMIC RESEARCH HYPOTHESES): Present formal, directly testable hypotheses concisely and cleanly without stuffing mini literature-review paragraphs or citation walls between hypotheses (leave literature synthesis for Chapter 2)."
      );
      lines.push(
        "HYPOTHESIS FORMATTING & SYMMETRY: State each hypothesis cleanly as a numbered pair with exact mirror wording — write '**Hypothesis 1**' followed on separate lines by '**H₀:** ...' (null hypothesis) and '**H₁:** ...' (alternative hypothesis), then '**Hypothesis 2**' ('**H₀:** ...' / '**H₁:** ...'), and so on. NEVER use confusing double-digit labels like 'H01 / H11', 'H02 / H12', 'H03 / H13', or bullet-list clutter. Every H₀ and H₁ pair MUST test the exact same variables and population in direct logical negation and assertion without switching terminology."
      );
      if (hasQuestions) {
        lines.push(
          "COMBINED QUESTIONS & HYPOTHESES LAYOUT: Open with 1–2 concise sentences, present '### Research Questions' as a clean numbered list (1., 2., 3., ...), then present '### Research Hypotheses' with matching numbered Hypothesis 1 (H₀ / H₁) pairs aligned 1:1 with the questions—no explanatory essay paragraphs wedged between questions or hypotheses."
        );
      }
      lines.push(
        "CITATION RESTRAINT: Do NOT force external citations into formal hypothesis statements or research questions (return an empty claims array when no external empirical claims are made)."
      );
    } else if (hasQuestions) {
      lines.push(
        "INTRODUCTION SUBSECTION ROLE (RESEARCH QUESTIONS): Open with 1–2 concise sentences, then present a crisp numbered list (1., 2., 3., ...) of directly answerable research questions aligned 1:1 with the study objectives. Do NOT insert literature-review paragraphs between questions or force unrelated citations into research questions."
      );
    } else if (hasObjectives) {
      lines.push(
        "INTRODUCTION SUBSECTION ROLE (AIM AND OBJECTIVES): State the overarching aim in 1–2 clear sentences, followed by a clean numbered list (1., 2., 3., ...) of 4 to 5 specific, measurable objectives beginning with concrete research verbs ('To examine...', 'To evaluate...', 'To determine...', 'To assess...', 'To identify...'). Keep any closing note brief (1–2 sentences)—do NOT write an explanatory literature-review paragraph for each objective."
      );
    } else if (hasDefinitions) {
      lines.push(
        "INTRODUCTION SUBSECTION ROLE (DEFINITION OF KEY TERMS): Provide crisp operational definitions (2–4 focused sentences per term) clarifying how each key term is defined and measured within this study, rather than turning definitions into repetitive summaries of foreign case studies."
      );
    }

    if (!isBackground && (params.sectionOrderIndex ?? 1) > 1) {
      lines.push(
        "CHAPTER 1 ANTI-REPETITION: Do NOT re-quote specific percentages, sample sizes, or single-study statistics already presented in Background to the Study or earlier Chapter 1 subsections. Keep this subsection focused strictly on its own distinct academic role and draw fresh sources only where genuinely needed."
      );
    }
  } else if (inferredRole === "literature_review" || inferredRole === "theoretical_framework") {
    lines.push(
      "CHAPTER ROLE CONTRACT (LITERATURE REVIEW — STEP-BY-STEP THEMATIC DEPTH): Teach the specific subject matter of this section clearly and systematically from the verified literature (defining key properties, biological/physical/theoretical mechanisms, evidence, and debates). Synthesise scholars analytically around themes rather than writing disconnected one-study-per-paragraph summaries."
    );
    const isBriefSummaryHeading = /\b(summary|gap|conclusion|overview\s+of\s+chapter)\b/i.test(
      params.sectionHeading
    );
    if (
      (params.useChapters ?? true) &&
      (params.wordBudget ?? 0) >= 550 &&
      !isBriefSummaryHeading &&
      params.chapterNumber &&
      params.sectionOrderIndex
    ) {
      const prefix = `${params.chapterNumber}.${params.sectionOrderIndex}`;
      lines.push(
        `SUB-SUBHEADING HIERARCHY: Break this substantial section cleanly into 2 to 4 descriptive Markdown H3 sub-subheadings numbered '### ${prefix}.1 ...', '### ${prefix}.2 ...', etc., walking the reader step-by-step through distinct logical facets of "${params.sectionHeading}" (for example: botanical/structural profile, active mechanisms, properties, or comparative evidence) instead of one long unbroken wall of paragraphs.`
      );
    }
  } else if (inferredRole === "methodology") {
    lines.push(
      "CHAPTER ROLE CONTRACT (METHODOLOGY — COMPLETED STUDY): Write strictly in completed-study past tense ('were obtained', 'were randomly divided', 'was administered', 'were analysed'), NEVER future proposal tense ('will be collected', 'shall be administered'). Explain the concrete step-by-step workflow clearly so a reader can understand how the study was carried out. Never fabricate specific numerical protocol details (exact sample counts, doses, reagent weights, durations, temperatures, or software versions) that are not present in the topic, author notes, or verified passages; where exact bench parameters were not supplied, describe the standard established procedure cleanly without inventing numbers."
    );
    if (archetype === "lab_experiment") {
      lines.push(
        "DISCIPLINE CONTRACT (LABORATORY / BIOMEDICAL EXPERIMENT): Focus on experimental materials/reagents, test sample or extract preparation, experimental grouping, administration/sampling protocol, assay principles, and statistical comparison. Do NOT introduce survey-research jargon such as questionnaires, Likert scales, or Cronbach's alpha."
      );
    } else if (archetype === "technical_engineering") {
      lines.push(
        "DISCIPLINE CONTRACT (TECHNICAL / ENGINEERING / COMPUTATIONAL): Focus on input data or system requirements, preprocessing/architecture/model formulation, analytical workflow, and quantitative validation metrics. Do NOT introduce unrelated social-science survey terminology."
      );
    }
  } else if (inferredRole === "results") {
    lines.push(
      "CHAPTER ROLE CONTRACT (RESULTS — CLEAR, DIRECT, EDUCATIVE): Present observed findings clearly and directly in past tense so the reader immediately grasps what changed across groups or conditions and what it means. Present each verified table ONCE in the most fitting subsection—NEVER repeat the same table across multiple subsections. Never pool metrics that have different units (for example nmol/L and U/mL), never treat raw CSV row counts as biological sample size unless explicitly labelled as sample size, and NEVER refer to the study data as a 'user-supplied dataset' or 'uploaded CSV' in the prose (refer to it naturally as 'the experimental data' or 'the study findings'). Avoid unnecessary statistical padding when straightforward group comparisons communicate the result clearly."
    );

    const siblings = params.chapterSectionHeadings ?? [];
    const hasDedicatedFindingsSibling = siblings.some(
      (h) =>
        h.trim().toLowerCase() !== params.sectionHeading.trim().toLowerCase() &&
        /\b(primary|parameter|marker|findings|outcome|breakdown|table)\b/i.test(h)
    );
    const isOverviewSection =
      (params.sectionOrderIndex === 1 || siblings.length >= 2) &&
      /\b(overview|summary|introduction|preliminary)\b/i.test(params.sectionHeading);
    const isComparativeSection =
      /\b(comparative|comparison|cross[- ]group|synthesis|pattern)\b/i.test(params.sectionHeading);

    if (isOverviewSection && hasDedicatedFindingsSibling) {
      lines.push(
        "RESULTS SUBSECTION ROLE (CONCISE OVERVIEW): Give a crisp, high-level orientation to the experimental observations (parameters evaluated, group structure, and overarching directional trend). Leave the full Markdown result tables and exhaustive group-by-group numerical walkthrough for the dedicated parameter-findings subsection that follows so the two subsections never repeat each other."
      );
    } else if (isComparativeSection && hasDedicatedFindingsSibling) {
      lines.push(
        "RESULTS SUBSECTION ROLE (COMPARATIVE SYNTHESIS — ZERO RE-RECITATION): Do NOT re-print the results tables and do NOT re-walk through every single individual group mean already presented in the parameter-findings subsection. Focus strictly on cross-parameter relationships (e.g., inverse movement between damage and defence markers), dose/condition gradients, recovery completeness vs. control, and variability patterns, referencing table numbers concisely."
      );
    }
  } else if (inferredRole === "discussion") {
    lines.push(
      "CHAPTER ROLE CONTRACT (DISCUSSION): Interpret the actual findings from the Results section against prior published literature, explaining the mechanisms and practical implications behind agreements or discrepancies without re-printing full results tables."
    );
  } else if (inferredRole === "conclusion") {
    lines.push(
      "CHAPTER ROLE CONTRACT (CONCLUSION & RECOMMENDATIONS — ZERO REPETITION): Keep each subsection strictly focused on its distinct job without repeating the same points across subsections. 'Discussion of findings' compares outcomes against prior studies; 'Summary' concisely recaps the study arc; 'Conclusion' gives direct answers to the study objectives; 'Recommendations' states concrete, actionable next steps grounded in the findings."
    );
  }

  lines.push(
    "NATURAL HUMAN ACADEMIC VOICE (ALL WORK TYPES — LITERATURE & EXPERIMENTAL): Write like an attentive human scholar, never like a template. Avoid stock AI phrasing and mechanical openers ('In today's rapidly evolving', 'It is worth noting that', 'It is imperative', 'delve into', 'tapestry', 'testament to', 'pivotal role', 'multifaceted', 'comprehensive overview', 'underscores the importance', 'sheds light on', 'a plethora of', 'in light of the foregoing'). Vary sentence length naturally (mix crisp 12-18 word sentences with balanced analytical sentences) and vary paragraph transitions—never open consecutive paragraphs with 'Furthermore,', 'Moreover,', 'Additionally,', 'Notably,', or 'Crucially,'. In literature reviews and theoretical sections, weave scholars into direct analytical comparison (showing where studies agree, diverge, or leave questions open) rather than listing one author summary per paragraph, and omit empty meta-signposting like 'This section has explored...'."
  );

  lines.push(
    "ABBREVIATION DISCIPLINE: Only introduce an abbreviation when the full term appears 3 or more times in this section or is universally standard in the discipline (e.g., WHO, DNA, MDA, CAT, SOD, AVO, AI). Write terms that appear only once or twice in full—do NOT coin unnecessary one-off acronyms. Define each new abbreviation once at first mention, then use it consistently without re-expanding it."
  );

  if (params.definedAbbreviations && params.definedAbbreviations.length > 0) {
    const abbrevList = params.definedAbbreviations
      .map((a) => `${a.acronym} (${a.expansion})`)
      .join(", ");
    lines.push(
      `ALREADY DEFINED ABBREVIATIONS (use the abbreviation directly; do NOT re-expand these): ${abbrevList}.`
    );
  }

  lines.push(
    "HEADING & FORMATTING HYGIENE: Do NOT repeat the section heading as the first line or as a standalone bold title inside your prose (it is rendered automatically above your text). Write scientific units, chemical names, and symbols in plain text—NEVER wrap ordinary words or units in backticks (write nmol/L and U/mL, not `nmol/L`). Keep parameter names, biomarkers, and terminology completely consistent with earlier chapters."
  );

  return lines;
}

export async function draftAndVerifySection(
  input: {
    workflowId: string;
    projectId: string;
    projectType?: ProjectType;
    useChapters?: boolean;
    isExperimental?: boolean;
    chapterType?: ChapterType | null;
    chapterNumber?: number;
    sectionOrderIndex?: number;
    chapterSectionHeadings?: string[];
    studyArchetype?: StudyArchetype | null;
    writingComplexity?: WritingComplexity | null;
    field?: string | null;
    topic: string;
    chapterTitle: string;
    sectionHeading: string;
    wordBudget: number;
    level?: string | null;
    spelling: SpellingVariant;
    projectOutlineText?: string;
    priorSummaryText: string;
    earlierChapterText?: string;
    glossaryText: string;
    chapterGuidance?: string | null;
    revisionInstructions?: string | null;
    existingSectionProse?: string | null;
    isSingleSectionSurgical?: boolean;
    isLightCopyEdit?: boolean;
    availableFigures?: DraftFigureContext[];
    extraDataContext?: string | null;
    passages: RetrievedEvidencePassage[];
    spendCapUsd: number;
  },
  llmCtx: CallLLMContext
): Promise<VerifiedSectionResult> {
  if (
    input.isLightCopyEdit &&
    input.existingSectionProse?.trim() &&
    input.revisionInstructions?.trim()
  ) {
    const existingProse = input.existingSectionProse.trim();
    const existingWords = Math.max(1, countWords(existingProse));
    const copyEditMaxTokens = Math.min(6000, Math.max(800, Math.round(existingWords * 1.8) + 200));

    const copyEditSystem = [
      `You are a careful academic copy-editor performing a targeted punctuation, spelling, or phrasing polish on an already-verified section of "${input.chapterTitle}".`,
      `Spelling: ${input.spelling.toUpperCase()} English.`,
      "Smartly choose natural, context-appropriate punctuation for every edit (for example, replacing em-dashes with commas, colons, semicolons, parentheses, or splitting into two crisp sentences depending on the grammar of each sentence).",
      "STRICT PRESERVATION RULES:",
      "1. Preserve factual meaning, statistics, dates, arguments, and overall length. Do NOT rewrite unaffected sentences.",
      "2. Preserve EVERY [@citeKey] citation marker verbatim in its exact sentence.",
      "3. Preserve EVERY :::figure ... ::: block (including url, alt, caption, attribution, width, height), Markdown table, <!-- pagebreak --> marker, and numeric range (e.g. 2020–2024) verbatim.",
      "4. Never introduce em-dashes (\u2014) or spaced en-dashes (\u2013) as sentence punctuation.",
      "5. Output ONLY the edited section Markdown body (no preamble, no outer ## section heading, no JSON wrapper).",
    ].join("\n");

    const copyEditRes = await callLLM(
      {
        workflowId: input.workflowId,
        projectId: input.projectId,
        step: `copy_edit_section:${input.sectionHeading.slice(0, 55)}`,
        task: "verify",
        thinkingLevel: "LOW",
        system: copyEditSystem,
        messages: [
          {
            role: "user",
            content: [
              `Section heading: ${input.sectionHeading}`,
              `Copy-edit instruction: ${input.revisionInstructions.trim()}`,
              `CURRENT SECTION TEXT:\n${existingProse}`,
            ].join("\n\n"),
          },
        ],
        maxTokens: copyEditMaxTokens,
        temperature: 0.15,
        spendCapUsd: input.spendCapUsd,
      },
      llmCtx
    );

    let editedProse = copyEditRes.text.trim();
    // Unwrap accidental JSON wrapper if a model returns { "prose": "..." }
    if (editedProse.startsWith("{")) {
      const jsonSlice = extractJsonObject(editedProse);
      if (jsonSlice) {
        try {
          const parsed = SectionDraftOutputSchema.safeParse(JSON.parse(jsonSlice));
          if (parsed.success) {
            editedProse = parsed.data.prose.trim();
          }
        } catch {
          // Keep raw editedProse
        }
      }
    }
    // Strip accidental outer ```markdown ... ``` fence
    const fencedMatch = editedProse.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
    if (fencedMatch?.[1]?.trim()) {
      editedProse = fencedMatch[1].trim();
    }

    const finalProse = editedProse.length >= 20 ? editedProse : existingProse;
    return {
      prose: finalProse,
      wordCount: countWords(finalProse),
      claims: [],
      rewriteAttempts: 0,
      preservedExistingClaims: true,
    };
  }

  const passageById = new Map(input.passages.map((p) => [p.passageId, p]));
  const passageByKey = new Map(input.passages.map((p) => [p.citeKey, p]));
  const allowedKeys = Array.from(passageByKey.keys());
  const isSurgicalRevision = Boolean(
    input.revisionInstructions?.trim() && input.existingSectionProse?.trim()
  );
  const omitChapterWideContext = Boolean(input.isSingleSectionSurgical && isSurgicalRevision);

  const figuresBlock =
    input.availableFigures && input.availableFigures.length > 0
      ? input.availableFigures
          .map(
            (f, idx) =>
              `[FIGURE ${idx + 1}]\nurl: ${f.url}\nalt: ${f.alt}\ncaption: ${f.caption}\nattribution: ${f.attribution}${f.sourceUrl ? `\nsourceUrl: ${f.sourceUrl}` : ""}\nwidth: ${f.width}\nheight: ${f.height}`
          )
          .join("\n\n")
      : "";

  const useChapters = input.useChapters ?? true;
  const unitCap = unitNounSingular(useChapters, true);
  const unitLower = unitNounSingular(useChapters, false);
  const hasChapterGuidance = Boolean(!isSurgicalRevision && input.chapterGuidance?.trim());
  const isStructureSection = Boolean(
    !omitChapterWideContext &&
    input.projectOutlineText?.trim() &&
    isWorkStructureSection(input.sectionHeading)
  );
  const systemRules: string[] = isStructureSection
    ? useChapters
      ? [
          "1. STRUCTURE OF THE WORK (CHAPTER ROADMAP): Write a clear, concise academic roadmap of the entire document in continuous prose (do NOT use bullet lists unless explicitly requested by the author). State the exact number of chapters listed in PROJECT CHAPTER OUTLINE and walk sequentially from Chapter 1 through the final chapter using each chapter's exact number, exact title, and planned section scope.",
          "2. Explain briefly in 1 to 3 sentences per chapter what each chapter does using precise academic verbs (for example: introduces, reviews, details, examines, presents, discusses, concludes) and how each chapter connects to the research topic.",
          "3. Ground this roadmap strictly in PROJECT CHAPTER OUTLINE and the study topic. Never invent chapters outside the outline, never fabricate empirical results, sample sizes, or findings for later chapters, and do NOT force unrelated external citations into this structural overview (return an empty claims array when no external sources are cited).",
          "4. Write in original academic prose. Do not use em-dashes (\u2014) or spaced en-dashes as sentence punctuation; use commas, colons, parentheses, or separate sentences instead.",
        ]
      : [
          "1. STRUCTURE OF THE PAPER (SECTION ROADMAP): Write a clear, concise academic roadmap of the paper in continuous prose (do NOT use bullet lists unless explicitly requested). Walk sequentially from Section 1 through the final section listed in DOCUMENT SECTION OUTLINE using each section's exact number, exact title, and planned scope. NEVER call sections 'Chapters'.",
          "2. Explain briefly in 1 to 2 sentences per section what each section accomplishes using precise academic verbs (introduces, establishes, synthesizes, evaluates, concludes) and how it advances the argument.",
          "3. Ground this roadmap strictly in DOCUMENT SECTION OUTLINE and the study topic. Never invent sections outside the outline, never fabricate empirical results or data, and do NOT force unrelated external citations into this overview (return an empty claims array when no external sources are cited).",
          "4. Write in original academic prose. Do not use em-dashes (\u2014) or spaced en-dashes as sentence punctuation; use commas, colons, parentheses, or separate sentences instead.",
        ]
    : [
        "1. Use ONLY the provided passages, verified data tables, and any explicit experimental measurements supplied by the author below. Never invent statistics, quotes, or sources.",
        `2. You may cite ONLY these registered citation keys using [@key] syntax: ${allowedKeys.map((k) => `@${k}`).join(", ") || "(none)"}. Attach [@key] citations strictly to claims supported by the provided scholarly passages.`,
        "3. Write in original academic prose without copying source sentences verbatim. Do not use em-dashes (\u2014) or spaced en-dashes as sentence punctuation; use commas, colons, parentheses, or separate sentences instead.",
      ];
  if (isSurgicalRevision) {
    systemRules.push(
      `${systemRules.length + 1}. SURGICAL REVISION MODE: Preserve all unaffected sentences, existing verified [@key] citations, tables, page breaks (<!-- pagebreak -->), and :::figure blocks from CURRENT SECTION TEXT verbatim. Modify ONLY what the user's revision request specifically asks to add, fix, expand, or tighten.`
    );
  }
  if (hasChapterGuidance) {
    systemRules.push(
      `${systemRules.length + 1}. AUTHOR PRE-START INSTRUCTIONS & NOTES (APPENDED — STAY ON THE MAIN ${useChapters ? "CHAPTER" : "SECTION"} PLAN): You MUST still fully draft the planned ${useChapters ? "section" : "subsection"} "${input.sectionHeading}" according to its academic purpose, target word budget, and verified scholarly passages. Do NOT deviate from or abandon its main academic scope. Alongside the main plan, apply every instruction from AUTHOR PRE-START INSTRUCTIONS that fits this part (specific focus points, frameworks, terminology, formatting, or supplied details). Treat any numbers, measurements, or tables explicitly supplied by the author as verified primary data (Rule NN-4: report them accurately without altering or fabricating additional figures).`
    );
  }
  if (hasChapterGuidance && input.extraDataContext?.trim()) {
    systemRules.push(
      `${systemRules.length + 1}. DATA PRECEDENCE RULE (RESOLVE OVERLAP DECISIVELY): Both "Verified empirical data" (computed directly from the author's latest uploaded CSV dataset) and "AUTHOR PRE-START INSTRUCTIONS & NOTES" are provided. Treat the tables in "Verified empirical data" as the single authoritative source of numerical values, sample sizes, means, and percentages. Use "AUTHOR PRE-START INSTRUCTIONS & NOTES" for framing, group explanations, and emphasis. If any summary figures or pasted numbers in the notes overlap with or differ from the uploaded CSV tables, follow the uploaded CSV tables decisively and never present two conflicting sets of results.`
    );
  }
  if (figuresBlock) {
    systemRules.push(
      `${systemRules.length + 1}. VERIFIED FIGURES: Never invent or generate image URLs. When an illustration strengthens this section (or the user requested an image), insert ONLY from VERIFIED FIGURES using the exact fenced block syntax:\n:::figure\nurl: <exact url>\nalt: <alt text>\ncaption: <academic caption explaining the figure>\nattribution: <exact attribution>\nsourceUrl: <exact sourceUrl if provided>\nwidth: <exact width>\nheight: <exact height>\n:::`
    );
  }
  systemRules.push(
    `${systemRules.length + 1}. Return ONLY a valid JSON object: { "prose": "...", "claims": [{ "text": "...", "citeKey": "bare_key_without_at", "passageId": "..." }] }.`
  );

  const documentModeGuidance = buildDocumentModePromptGuidance({
    projectType: input.projectType,
    useChapters: input.useChapters,
    isExperimental: input.isExperimental,
    hasEmpiricalData: Boolean(input.extraDataContext?.trim()),
    chapterTitle: input.chapterTitle,
    sectionHeading: input.sectionHeading,
  });

  const definedAbbreviations = extractDefinedAbbreviations(
    [input.priorSummaryText, input.earlierChapterText ?? "", input.glossaryText].join("\n")
  );
  const chapterRoleContract = isStructureSection
    ? []
    : buildChapterRoleContract({
        chapterType: input.chapterType,
        chapterNumber: input.chapterNumber,
        chapterTitle: input.chapterTitle,
        sectionHeading: input.sectionHeading,
        sectionOrderIndex: input.sectionOrderIndex,
        wordBudget: input.wordBudget,
        useChapters: input.useChapters,
        chapterSectionHeadings: input.chapterSectionHeadings,
        studyArchetype: input.studyArchetype,
        topic: input.topic,
        field: input.field,
        isExperimental: input.isExperimental,
        hasEmpiricalData: Boolean(input.extraDataContext?.trim()),
        definedAbbreviations,
      });

  const systemPrompt = [
    `You are an academic researcher ${isSurgicalRevision ? "performing a surgical revision of" : "drafting"} a ${useChapters ? "section" : "subsection"} of "${input.chapterTitle}" (${WRITING_CONFIG.promptVersion}).`,
    `Academic level: ${input.level || "University"}. Spelling: ${input.spelling.toUpperCase()} English.`,
    writingStyleForLevel(input.level, input.writingComplexity),
    "STRICT EVIDENCE RULES (NON-NEGOTIABLE):",
    ...systemRules,
    ...documentModeGuidance,
    ...chapterRoleContract,
  ].join("\n");

  const baseUserPrompt = [
    `Topic: ${input.topic}`,
    `${useChapters ? "Section heading" : "Subsection heading"}: ${input.sectionHeading}`,
    `Target length: approximately ${input.wordBudget} words.`,
    isStructureSection && input.projectOutlineText?.trim()
      ? `${useChapters ? "PROJECT CHAPTER OUTLINE" : "DOCUMENT SECTION OUTLINE"}:\n${input.projectOutlineText.trim()}`
      : "",
    !omitChapterWideContext && input.priorSummaryText
      ? `Prior ${unitLower} memory:\n${input.priorSummaryText}`
      : "",
    !omitChapterWideContext && input.glossaryText ? `Glossary terms:\n${input.glossaryText}` : "",
    input.existingSectionProse
      ? `CURRENT ${unitCap.toUpperCase()} TEXT (preserve untouched sentences verbatim):\n${input.existingSectionProse}`
      : "",
    hasChapterGuidance
      ? `AUTHOR PRE-START INSTRUCTIONS & NOTES (apply alongside the main plan without deviating from "${input.sectionHeading}"):\n${input.chapterGuidance!.trim()}`
      : "",
    input.revisionInstructions ? `Revision request from user:\n${input.revisionInstructions}` : "",
    input.extraDataContext ? `Verified empirical data (Rule NN-4):\n${input.extraDataContext}` : "",
    figuresBlock
      ? `VERIFIED FIGURES (open-license, real photographs/diagrams):\n${figuresBlock}`
      : "",
    input.passages.length > 0
      ? `VERIFIED EVIDENCE PASSAGES:\n${buildEvidenceBlock(input.passages)}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const sectionMaxTokens = Math.min(10000, Math.max(1400, Math.round(input.wordBudget * 2.8)));
  const sectionTimeoutMs = input.wordBudget >= 700 ? 240_000 : 150_000;
  const draftThinkingLevel = isSurgicalRevision ? ("LOW" as const) : undefined;

  const initialRes = await callLLM(
    {
      workflowId: input.workflowId,
      projectId: input.projectId,
      step: `draft_section:${input.sectionHeading.slice(0, 60)}`,
      task: "draft",
      system: systemPrompt,
      messages: [{ role: "user", content: baseUserPrompt }],
      maxTokens: sectionMaxTokens,
      temperature: 0.25,
      timeoutMs: sectionTimeoutMs,
      ...(draftThinkingLevel ? { thinkingLevel: draftThinkingLevel } : {}),
      spendCapUsd: input.spendCapUsd,
    },
    llmCtx
  );

  let currentDraft = parseDraftJsonOrFallback(initialRes.text, input.passages);
  let verifiedClaims: VerifiedSectionClaim[] = [];
  let rewriteAttempts = 0;

  // During surgical revision, ONLY sentences that still exist verbatim (modulo whitespace) in the
  // previously verified section may be marked preserved; every newly added or modified cited
  // sentence MUST pass through the fact-checker regardless of length delta or reused citeKeys.
  const existingVerifiedSentences =
    isSurgicalRevision && input.existingSectionProse
      ? new Set(
          splitProseIntoBlocksAndSentences(input.existingSectionProse).sentences.map((s) =>
            normalizeSentenceForVerification(s.text)
          )
        )
      : null;

  const maxVerifyRewrites = isSurgicalRevision
    ? Math.min(1, WRITING_CONFIG.retries.maxClaimVerifyRewrites)
    : WRITING_CONFIG.retries.maxClaimVerifyRewrites;

  type AnchoredTraceableClaim = {
    claim: DraftClaimOutput;
    passage: RetrievedEvidencePassage;
    sentenceIndex: number | null;
  };

  for (let attempt = 0; attempt <= maxVerifyRewrites; attempt++) {
    const { sentences: proseSentences } = splitProseIntoBlocksAndSentences(currentDraft.prose);
    const sentenceByIndex = new Map(proseSentences.map((s) => [s.index, s.text]));

    const resolvedFromModel: AnchoredTraceableClaim[] = currentDraft.claims
      .map((c) => {
        const cleanKey = normalizeCiteKey(c.citeKey);
        const byId = passageById.get(c.passageId.trim());
        const byKey = passageByKey.get(cleanKey);
        const psg = byId && byId.citeKey === cleanKey ? byId : byKey;
        if (!psg) return null;
        const sentenceIndex = resolveClaimSentenceIndex(
          { text: c.text, citeKey: psg.citeKey },
          proseSentences
        );
        return {
          claim: { ...c, citeKey: psg.citeKey, passageId: psg.passageId },
          passage: psg,
          sentenceIndex,
        };
      })
      .filter((x): x is AnchoredTraceableClaim => x !== null);

    const extractedFromProse: AnchoredTraceableClaim[] = extractClaimsFromProse(
      currentDraft.prose,
      input.passages
    )
      .map((c): AnchoredTraceableClaim | null => {
        const modelMatch = resolvedFromModel.find(
          (m) => m.sentenceIndex === c.sentenceIndex && m.claim.citeKey === c.citeKey
        );
        const psg =
          modelMatch?.passage ?? passageById.get(c.passageId) ?? passageByKey.get(c.citeKey);
        if (!psg) return null;
        return {
          claim: {
            text: c.text,
            citeKey: psg.citeKey,
            passageId: psg.passageId,
          },
          passage: psg,
          sentenceIndex: c.sentenceIndex,
        };
      })
      .filter((x): x is AnchoredTraceableClaim => x !== null);

    // In surgical revision mode, always audit every cited sentence present in the revised prose
    // (plus any additional resolved model claims not already represented) so newly written cited
    // sentences cannot slip past verification by being omitted from the JSON claims array.
    let traceableClaims: AnchoredTraceableClaim[];
    if (existingVerifiedSentences) {
      const seenPairs = new Set<string>(
        extractedFromProse.map((c) => `${c.sentenceIndex ?? "none"}::${c.claim.citeKey}`)
      );
      traceableClaims = [...extractedFromProse];
      for (const m of resolvedFromModel) {
        const key = `${m.sentenceIndex ?? "none"}::${m.claim.citeKey}`;
        if (!seenPairs.has(key)) {
          seenPairs.add(key);
          traceableClaims.push(m);
        }
      }
    } else {
      traceableClaims = resolvedFromModel.length > 0 ? resolvedFromModel : extractedFromProse;
    }

    if (traceableClaims.length === 0) {
      verifiedClaims = [];
      break;
    }

    const preservedClaims: Array<VerifiedSectionClaim & { sentenceIndex: number | null }> = [];
    const claimsToVerify: AnchoredTraceableClaim[] = [];

    for (const pair of traceableClaims) {
      const sentenceText =
        pair.sentenceIndex !== null ? sentenceByIndex.get(pair.sentenceIndex) : undefined;
      if (
        existingVerifiedSentences &&
        sentenceText &&
        existingVerifiedSentences.has(normalizeSentenceForVerification(sentenceText))
      ) {
        preservedClaims.push({
          text: pair.claim.text,
          citationId: pair.passage.citationId,
          citeKey: pair.passage.citeKey,
          passageId: pair.passage.passageId,
          verdict: "supported",
          verified: true,
          verifierNotes: "Preserved from previously verified section.",
          sentenceIndex: pair.sentenceIndex,
        });
      } else {
        claimsToVerify.push(pair);
      }
    }

    if (claimsToVerify.length === 0) {
      verifiedClaims = preservedClaims.map(({ sentenceIndex: _idx, ...rest }) => rest);
      break;
    }

    const verifyPrompt = [
      "Verify each factual claim against its paired source passage.",
      "Mark a claim 'supported' if the passage directly supports it, 'partly_supported' if it accurately synthesizes or frames ideas grounded in the passage without adding unstated specifics, or 'unsupported' if the claim contradicts the passage, fabricates facts, or introduces specific figures, mechanisms, populations, or findings that the passage does not mention.",
      'Return ONLY JSON: { "results": [{ "index": 0, "verdict": "supported|partly_supported|unsupported", "notes": "..." }] }.',
      "",
      ...claimsToVerify.map(
        (pair, idx) =>
          `[${idx}] CLAIM: ${pair.claim.text}\nPASSAGE (${pair.passage.passageId} / @${pair.passage.citeKey}): ${pair.passage.text}`
      ),
    ].join("\n\n");

    const verifyRes = await callLLM(
      {
        workflowId: input.workflowId,
        projectId: input.projectId,
        step: `verify_claims:${input.sectionHeading.slice(0, 50)}:a${attempt}`,
        task: "verify",
        thinkingLevel: "LOW",
        system:
          "You are a strict academic fact-checker. Mark a claim unsupported whenever it contradicts the passage or states specific facts, figures, or findings not present in the passage; allow partly_supported only for accurate high-level synthesis grounded in the passage.",
        messages: [{ role: "user", content: verifyPrompt }],
        maxTokens: Math.min(4096, Math.max(1600, claimsToVerify.length * 140)),
        temperature: 0.0,
        spendCapUsd: input.spendCapUsd,
      },
      llmCtx
    );

    const verdictByIdx = new Map<number, { verdict: ClaimVerdict; notes: string }>();
    const verifyJson = extractJsonObject(verifyRes.text);
    if (verifyJson) {
      try {
        const parsedVerify = ClaimVerificationResponseSchema.safeParse(JSON.parse(verifyJson));
        if (parsedVerify.success) {
          for (const item of parsedVerify.data.results) {
            verdictByIdx.set(item.index, { verdict: item.verdict, notes: item.notes });
          }
        }
      } catch {
        // Unverified claims default to unsupported below
      }
    }

    const checkedClaims: Array<VerifiedSectionClaim & { sentenceIndex: number | null }> =
      claimsToVerify.map((pair, idx) => {
        const outcome = verdictByIdx.get(idx) ?? {
          verdict: "unsupported" as const,
          notes: "Verifier did not confirm support.",
        };
        return {
          text: pair.claim.text,
          citationId: pair.passage.citationId,
          citeKey: pair.passage.citeKey,
          passageId: pair.passage.passageId,
          verdict: outcome.verdict,
          // Only genuinely unsupported claims fail verification; partly_supported synthesis
          // does not trigger expensive full-section rewrite cascades.
          verified: outcome.verdict === "supported" || outcome.verdict === "partly_supported",
          verifierNotes: outcome.notes,
          sentenceIndex: pair.sentenceIndex,
        };
      });

    const allAttemptClaims = [...preservedClaims, ...checkedClaims];
    const unsupported = checkedClaims.filter((c) => c.verdict === "unsupported");

    if (unsupported.length === 0 || attempt === maxVerifyRewrites) {
      let removedSentenceIndices = new Set<number>();
      if (unsupported.length > 0) {
        const removal = removeUnsupportedSentencesFromProse(
          currentDraft.prose,
          unsupported.map((u) => ({
            text: u.text,
            citeKey: u.citeKey,
            sentenceIndex: u.sentenceIndex,
          }))
        );
        removedSentenceIndices = new Set(
          unsupported
            .map((u) => u.sentenceIndex)
            .filter((idx): idx is number => typeof idx === "number")
        );
        currentDraft = { ...currentDraft, prose: removal.prose };
      }
      verifiedClaims = allAttemptClaims
        .filter(
          (c) =>
            c.verified && (c.sentenceIndex === null || !removedSentenceIndices.has(c.sentenceIndex))
        )
        .map(({ sentenceIndex: _idx, ...rest }) => rest);
      break;
    }

    rewriteAttempts++;
    const rewritePrompt = [
      "The fact-checker flagged these claims as unsupported:",
      ...unsupported.map((u) => `- "${u.text}" (Reason: ${u.verifierNotes})`),
      "Rewrite ONLY the flagged sentences so EVERY remaining factual statement is directly supported by the provided passages. Keep all unaffected sentences verbatim.",
      'Return ONLY the updated JSON object { "prose": "...", "claims": [...] }.',
      "",
      `CURRENT PROSE:\n${currentDraft.prose}`,
      "",
      `VERIFIED PASSAGES:\n${buildEvidenceBlock(input.passages)}`,
    ].join("\n\n");

    const rewriteRes = await callLLM(
      {
        workflowId: input.workflowId,
        projectId: input.projectId,
        step: `rewrite_section:${input.sectionHeading.slice(0, 50)}:r${rewriteAttempts}`,
        task: "draft",
        system: systemPrompt,
        messages: [{ role: "user", content: rewritePrompt }],
        maxTokens: sectionMaxTokens,
        temperature: 0.2,
        timeoutMs: sectionTimeoutMs,
        thinkingLevel: "LOW",
        spendCapUsd: input.spendCapUsd,
      },
      llmCtx
    );

    currentDraft = parseDraftJsonOrFallback(rewriteRes.text, input.passages);
  }

  const sanitizedProse = cleanDraftedSectionProse(currentDraft.prose, input.sectionHeading);
  return {
    prose: sanitizedProse,
    wordCount: countWords(sanitizedProse),
    claims: verifiedClaims.filter((c) => c.verified),
    rewriteAttempts,
  };
}

export type MeasurePagesFn = (markdown: string, wordsPerPage: number) => Promise<number>;

export const defaultMeasurePages: MeasurePagesFn = async (markdown, wordsPerPage) => {
  const words = countWords(markdown);
  return Math.max(1, Math.round(words / Math.max(150, wordsPerPage)));
};

export async function enforceChapterLengthBand(
  params: {
    workflowId: string;
    projectId: string;
    chapterTitle: string;
    useChapters?: boolean;
    assembledMarkdown: string;
    targetPages: number;
    wordsPerPage: number;
    passages: RetrievedEvidencePassage[];
    spendCapUsd: number;
    measurePagesFn?: MeasurePagesFn;
  },
  llmCtx: CallLLMContext
): Promise<{ markdown: string; wordCount: number; pageCount: number; adjustments: number }> {
  const measure = params.measurePagesFn ?? defaultMeasurePages;
  const useChapters = params.useChapters ?? true;
  const unitLower = unitNounSingular(useChapters, false);
  const unitUpper = unitLower.toUpperCase();
  const minPages = Math.max(1, Math.floor(params.targetPages * WRITING_CONFIG.lengthBand.minRatio));
  const maxPages = Math.max(
    minPages + 1,
    Math.ceil(params.targetPages * WRITING_CONFIG.lengthBand.maxRatio)
  );

  let markdown = params.assembledMarkdown;
  let pageCount = await measure(markdown, params.wordsPerPage);
  let adjustments = 0;

  while (
    (pageCount < minPages || pageCount > maxPages) &&
    adjustments < WRITING_CONFIG.retries.maxLengthAdjustmentPasses
  ) {
    adjustments++;
    const isShort = pageCount < minPages;
    const targetWords = params.targetPages * params.wordsPerPage;

    const instruction = isShort
      ? `The ${unitLower} currently measures ${pageCount} pages, below the minimum target band (${minPages}-${maxPages} pages; ~${targetWords} words). Expand the analysis using ONLY the verified evidence passages below: add deeper synthesis and comparisons, never filler or repetition. Keep all existing [@citeKey] markers intact and avoid em-dashes (\u2014).`
      : `The ${unitLower} currently measures ${pageCount} pages, above the maximum target band (${minPages}-${maxPages} pages; ~${targetWords} words). Tighten wordy prose while keeping every cited factual claim and [@citeKey] intact, and avoid em-dashes (\u2014).`;

    const res = await callLLM(
      {
        workflowId: params.workflowId,
        projectId: params.projectId,
        step: isShort ? `length_expand_${adjustments}` : `length_trim_${adjustments}`,
        task: "draft",
        system: `You are an academic editor calibrating ${unitLower} depth strictly from verified evidence passages. Preserve the exact top-level Markdown heading format${useChapters ? "" : " (do NOT add 'Chapter' labels)"}. Do not use em-dashes (\u2014) as sentence punctuation. Output ONLY the revised Markdown.`,
        messages: [
          {
            role: "user",
            content: [
              instruction,
              `${unitUpper} (${params.chapterTitle}):\n${markdown}`,
              isShort
                ? `ADDITIONAL VERIFIED PASSAGES:\n${buildEvidenceBlock(params.passages)}`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
        ],
        maxTokens: 8000,
        temperature: 0.2,
        timeoutMs: 240_000,
        spendCapUsd: params.spendCapUsd,
      },
      llmCtx
    );

    if (res.text.trim().length > 50) {
      markdown = res.text.trim();
      pageCount = await measure(markdown, params.wordsPerPage);
    } else {
      break;
    }
  }

  return {
    markdown,
    wordCount: countWords(markdown),
    pageCount,
    adjustments,
  };
}

/**
 * Builds a balanced excerpt covering every major `##` section of a chapter (start + end)
 * so memory summarization never cuts off mid-chapter or complains about truncated text.
 */
export function buildRepresentativeChapterExcerpt(markdown: string, maxChars = 14_000): string {
  const trimmed = markdown.trim();
  if (trimmed.length <= maxChars) return trimmed;

  const chunks = trimmed.split(/(?=^##\s+)/m).filter((c) => c.trim().length > 0);
  if (chunks.length <= 1) {
    const headLen = Math.floor(maxChars * 0.65);
    const tailLen = maxChars - headLen - 20;
    return `${trimmed.slice(0, headLen).trim()}\n\n[...]\n\n${trimmed.slice(-tailLen).trim()}`;
  }

  const perChunkBudget = Math.max(450, Math.floor(maxChars / chunks.length));
  return chunks
    .map((chunk) => {
      const c = chunk.trim();
      if (c.length <= perChunkBudget) return c;
      const head = Math.floor(perChunkBudget * 0.65);
      const tail = Math.max(120, perChunkBudget - head - 10);
      return `${c.slice(0, head).trim()}\n...\n${c.slice(-tail).trim()}`;
    })
    .join("\n\n")
    .slice(0, maxChars);
}

export async function summarizeChapterForMemory(
  params: {
    workflowId: string;
    projectId: string;
    chapterNumber: number;
    chapterTitle: string;
    useChapters?: boolean;
    chapterMarkdown: string;
    spendCapUsd: number;
  },
  llmCtx: CallLLMContext
): Promise<{ summary: string; glossaryTerms: Array<{ term: string; definition: string }> }> {
  const useChapters = params.useChapters ?? true;
  const unitLower = unitNounSingular(useChapters, false);
  const unitHeading = formatUnitHeading(params.chapterNumber, params.chapterTitle, useChapters);
  const excerpt = buildRepresentativeChapterExcerpt(params.chapterMarkdown, 14_000);
  try {
    const res = await callLLM(
      {
        workflowId: params.workflowId,
        projectId: params.projectId,
        step: `memory_summary_ch${params.chapterNumber}`,
        task: "extract",
        thinkingLevel: "LOW",
        system: useChapters
          ? 'Summarize the chapter concisely for project memory so later chapters stay consistent. Write 3 to 5 complete sentences capturing key arguments, methods, and verified numbers. NEVER mention text length, truncation, excerpts, or missing content. Return ONLY JSON: { "summary": "3-5 sentence summary", "glossaryTerms": [{ "term": "...", "definition": "..." }] }.'
          : 'Summarize this paper section concisely for document memory so later sections stay consistent (do not refer to chapters). Write 3 to 5 complete sentences capturing key arguments, methods, and verified numbers. NEVER mention text length, truncation, excerpts, or missing content. Return ONLY JSON: { "summary": "3-5 sentence summary", "glossaryTerms": [{ "term": "...", "definition": "..." }] }.',
        messages: [
          {
            role: "user",
            content: `${unitHeading}\n\n${excerpt}`,
          },
        ],
        maxTokens: 1000,
        temperature: 0.1,
        spendCapUsd: params.spendCapUsd,
      },
      llmCtx
    );

    const jsonSlice = extractJsonObject(res.text);
    if (jsonSlice) {
      const parsed = z
        .object({
          summary: z.string().trim().min(5),
          glossaryTerms: z
            .array(
              z.object({ term: z.string().trim().min(1), definition: z.string().trim().min(2) })
            )
            .default([]),
        })
        .safeParse(JSON.parse(jsonSlice));

      if (parsed.success) {
        return parsed.data;
      }
    }
  } catch {
    // Non-fatal fallback below
  }

  return {
    summary: `Completed ${unitLower === "chapter" ? `Chapter ${params.chapterNumber}` : `Section ${params.chapterNumber}`} (${params.chapterTitle}) with ${countWords(params.chapterMarkdown)} verified words.`,
    glossaryTerms: [],
  };
}

/**
 * Generates a cohesive single-page (200–280 word) academic Abstract from the completed
 * chapter summaries once all content chapters are finished, stored in `project_memory.abstract_text`.
 */
export async function generateDocumentAbstract(
  params: {
    workflowId: string;
    projectId: string;
    topic: string;
    projectType: ProjectType;
    level?: string | null;
    spelling: SpellingVariant;
    chapterSummaries: Array<{ chapterNumber: number; title: string; summary: string }>;
    spendCapUsd: number;
  },
  llmCtx: CallLLMContext
): Promise<string | null> {
  if (params.chapterSummaries.length === 0) return null;

  const summaryBlock = params.chapterSummaries
    .map((s) => `[${s.chapterNumber}. ${s.title}]\n${s.summary}`)
    .join("\n\n");

  try {
    const res = await callLLM(
      {
        workflowId: params.workflowId,
        projectId: params.projectId,
        step: "document_abstract",
        task: "draft",
        thinkingLevel: "LOW",
        system: [
          "You are an academic editor writing the final Abstract for a completed manuscript.",
          `Spelling: ${params.spelling.toUpperCase()} English. Level: ${params.level || "University"}.`,
          "Write ONE cohesive, publication-ready academic abstract of 180 to 260 words covering:",
          "1. Background and objective of the study.",
          "2. Methodology or analytical approach (in past tense).",
          "3. Principal findings (preserving exact verified trends and key numbers from the summaries without inventing any new figures).",
          "4. Main conclusion and practical significance.",
          "STRICT RULES: Write as a unified narrative abstract—NEVER say 'Chapter 1 introduces...', 'Chapter 2 reviews...', 'this excerpt', or 'the provided text'. Keep standard scientific symbols and units intact (e.g. 7.03 ± 0.49 nmol/L, U/L, U/mL, p < 0.05)—NEVER spell out symbols or units in words such as 'plus or minus' or 'nanomoles per litre'. Do not include citations, markdown headings, bullet lists, or em-dashes.",
          'Return ONLY JSON: { "abstract": "..." }.',
        ].join("\n"),
        messages: [
          {
            role: "user",
            content: `Title: ${params.topic}\nWork type: ${params.projectType}\n\nCompleted study summaries:\n${summaryBlock}`,
          },
        ],
        maxTokens: 700,
        temperature: 0.15,
        spendCapUsd: params.spendCapUsd,
      },
      llmCtx
    );

    const jsonSlice = extractJsonObject(res.text);
    if (jsonSlice) {
      const parsed = z
        .object({ abstract: z.string().trim().min(60) })
        .safeParse(JSON.parse(jsonSlice));
      if (parsed.success) {
        return parsed.data.abstract.replace(/\s+/g, " ").trim();
      }
    }
  } catch {
    // Non-fatal: export falls back cleanly to sanitized summaries
  }

  return null;
}
