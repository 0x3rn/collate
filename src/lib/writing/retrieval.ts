import { eq } from "drizzle-orm";
import type { AppDb } from "@/db/client";
import { citations, sourcePassages, sources } from "@/db/schema";
import type { EmbeddingProvider, VectorStore } from "@/lib/research/embeddings";

export interface RetrievedEvidencePassage {
  passageId: string;
  sourceId: string;
  citationId: string;
  citeKey: string;
  sourceTitle: string;
  year: number | null;
  location: string;
  text: string;
  score: number;
}

function tokenizeQuery(text: string): Set<string> {
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "into",
    "about",
    "study",
    "chapter",
    "section",
  ]);
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stopWords.has(w))
  );
}

function parseAuthorsList(authorsJson: string | null | undefined): string[] {
  if (!authorsJson) return [];
  try {
    const parsed = JSON.parse(authorsJson) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export async function retrieveEvidencePassages(
  db: AppDb,
  params: {
    projectId: string;
    queryText: string;
    questionId?: string | null;
    topK?: number;
    maxPassagesPerSource?: number;
    alreadyCitedSourceIds?: Set<string>;
    alreadyCitedCounts?: Map<string, number>;
    sourceTypeFilter?: string[];
    embedder?: EmbeddingProvider;
    vectorStore?: VectorStore;
  }
): Promise<RetrievedEvidencePassage[]> {
  const topK = params.topK ?? 8;
  const maxPassagesPerSource = Math.max(1, params.maxPassagesPerSource ?? 2);

  const projectCitations = await db
    .select()
    .from(citations)
    .where(eq(citations.projectId, params.projectId));

  const validCitationsBySourceId = new Map<string, { citationId: string; citeKey: string }>();
  for (const c of projectCitations) {
    if (
      c.verificationStatus === "fake_or_not_found" ||
      c.verificationStatus === "title_mismatch" ||
      c.verificationStatus === "dead_url"
    ) {
      continue;
    }
    validCitationsBySourceId.set(c.sourceId, { citationId: c.id, citeKey: c.citeKey });
  }

  if (validCitationsBySourceId.size === 0) {
    return [];
  }

  const projectSources = await db
    .select()
    .from(sources)
    .where(eq(sources.projectId, params.projectId));

  const sourceById = new Map(projectSources.map((s) => [s.id, s]));

  const allPassages = await db
    .select()
    .from(sourcePassages)
    .where(eq(sourcePassages.projectId, params.projectId));

  const vectorScoreById = new Map<string, number>();
  if (params.embedder && params.vectorStore) {
    try {
      const [queryVec] = await params.embedder.embed([params.queryText]);
      if (queryVec) {
        const matches = await params.vectorStore.query(queryVec, {
          topK: topK * 3,
          filter: { projectId: params.projectId },
        });
        for (const m of matches) {
          vectorScoreById.set(m.id, m.score);
        }
      }
    } catch {
      // Fall back cleanly to D1 lexical + credibility ranking
    }
  }

  const queryTokens = tokenizeQuery(params.queryText);
  const scored: Array<
    RetrievedEvidencePassage & {
      lexicalScore: number;
      semanticScore: number;
      hasYear: boolean;
      hasAuthor: boolean;
      isRawUrlTitle: boolean;
    }
  > = [];

  const hasQuestionScopedPassages =
    Boolean(params.questionId) &&
    allPassages.some((p) => {
      const src = sourceById.get(p.sourceId);
      return src?.questionId === params.questionId && validCitationsBySourceId.has(p.sourceId);
    });

  // Check if the project has scored on-topic sources so we can exclude off-topic junk (e.g. relevanceScore < 15)
  const hasRelevantSources = projectSources.some(
    (s) => validCitationsBySourceId.has(s.id) && s.relevanceScore >= 15
  );

  for (const psg of allPassages) {
    const cit = validCitationsBySourceId.get(psg.sourceId);
    const src = sourceById.get(psg.sourceId);
    if (!cit || !src) continue;
    if (hasQuestionScopedPassages && src.questionId !== params.questionId) {
      continue;
    }
    if (params.sourceTypeFilter && !params.sourceTypeFilter.includes(src.sourceType)) {
      continue;
    }
    // Exclude clearly off-topic sources (such as irrelevant arXiv hits with relevanceScore 0-14)
    // whenever genuine on-topic sources exist in the project.
    if (hasRelevantSources && src.relevanceScore < 15) {
      continue;
    }

    const authors = parseAuthorsList(src.authorsJson);
    const hasYear = typeof src.year === "number" && src.year >= 1900;
    const hasAuthor =
      authors.length > 0 || (src.sourceType !== "web" && Boolean(src.publisher?.trim()));
    const isRawUrlTitle = /^(?:https?:\/\/|www\.)/i.test(src.title.trim());

    const psgTokens = tokenizeQuery(`${src.title} ${psg.text}`);
    let overlap = 0;
    for (const tok of queryTokens) {
      if (psgTokens.has(tok)) overlap++;
    }
    const lexicalScore = queryTokens.size > 0 ? overlap / queryTokens.size : 0;
    const semanticScore = psg.vectorId ? (vectorScoreById.get(psg.vectorId) ?? 0) : 0;
    const credBonus = (src.credibilityScore / 100) * 0.22;
    const topicRelBonus = (src.relevanceScore / 100) * 0.15;

    // Progressive anti-recycling adjustment: reward uncited relevant papers and penalize sources
    // already cited repeatedly in earlier sections so one study cannot monopolize an entire chapter.
    const priorCiteCount = params.alreadyCitedCounts
      ? (params.alreadyCitedCounts.get(src.id) ?? 0)
      : params.alreadyCitedSourceIds?.has(src.id)
        ? 1
        : 0;
    const hasMatch = lexicalScore > 0 || semanticScore > 0.25;
    let diversityAdjustment = 0;
    if (
      priorCiteCount === 0 &&
      (params.alreadyCitedCounts || params.alreadyCitedSourceIds) &&
      hasMatch
    ) {
      diversityAdjustment = 0.1;
    } else if (priorCiteCount === 2) {
      diversityAdjustment = -0.12;
    } else if (priorCiteCount >= 3) {
      diversityAdjustment = -0.24;
    }

    // Penalize undated ("n.d.") and authorless web snippets in ranking even during fallback.
    const metadataPenalty =
      (isRawUrlTitle ? -0.35 : 0) +
      (!hasYear ? -0.18 : 0) +
      (!hasAuthor && src.sourceType === "web" ? -0.15 : 0);

    const totalScore = Number(
      (
        semanticScore * 0.45 +
        lexicalScore * 0.35 +
        credBonus +
        topicRelBonus +
        diversityAdjustment +
        metadataPenalty
      ).toFixed(4)
    );

    scored.push({
      passageId: psg.id,
      sourceId: src.id,
      citationId: cit.citationId,
      citeKey: cit.citeKey,
      sourceTitle: src.title,
      year: src.year,
      location: psg.location,
      text: psg.text,
      score: totalScore,
      lexicalScore,
      semanticScore,
      hasYear,
      hasAuthor,
      isRawUrlTitle,
    });
  }

  // If any passage has direct lexical or semantic overlap with the section query, filter out
  // zero-overlap passages so credibility score alone can never pull unrelated papers into a section.
  const hasMatchedPassages = scored.some((p) => p.lexicalScore > 0 || p.semanticScore > 0.2);
  let pool = hasMatchedPassages
    ? scored.filter((p) => p.lexicalScore > 0 || p.semanticScore > 0.2)
    : scored;

  // Exclude raw-URL-titled scrapes whenever any real titled passage exists.
  const nonUrlPool = pool.filter((p) => !p.isRawUrlTitle);
  if (nonUrlPool.length > 0) {
    pool = nonUrlPool;
  }

  // Strict dated-source quality gate: whenever the project has enough dated, authored/institutional
  // passages matching this section, exclude undated ("n.d.") and authorless web scrapes completely
  // so inline citations never degrade to "(Title, n.d.)" when clean scholarly records are available.
  const cleanDatedPool = pool.filter((p) => p.hasYear && p.hasAuthor);
  const cleanDatedSourceCount = new Set(cleanDatedPool.map((p) => p.sourceId)).size;
  if (cleanDatedSourceCount >= Math.min(3, topK) || cleanDatedPool.length >= Math.min(4, topK)) {
    pool = cleanDatedPool;
  } else {
    const anyDatedPool = pool.filter((p) => p.hasYear);
    const anyDatedSourceCount = new Set(anyDatedPool.map((p) => p.sourceId)).size;
    if (anyDatedSourceCount >= Math.min(3, topK) || anyDatedPool.length >= Math.min(4, topK)) {
      pool = anyDatedPool;
    }
  }

  pool.sort((a, b) => b.score - a.score);

  // Enforce per-source diversity cap first, then backfill only if fewer than topK passages exist.
  const selected: RetrievedEvidencePassage[] = [];
  const overflow: RetrievedEvidencePassage[] = [];
  const countBySource = new Map<string, number>();

  for (const item of pool) {
    const {
      lexicalScore: _l,
      semanticScore: _s,
      hasYear: _y,
      hasAuthor: _a,
      isRawUrlTitle: _u,
      ...clean
    } = item;
    const current = countBySource.get(item.sourceId) ?? 0;
    if (current < maxPassagesPerSource) {
      selected.push(clean);
      countBySource.set(item.sourceId, current + 1);
      if (selected.length >= topK) break;
    } else {
      overflow.push(clean);
    }
  }

  if (selected.length < topK && overflow.length > 0) {
    for (const extra of overflow) {
      selected.push(extra);
      if (selected.length >= topK) break;
    }
  }

  return selected;
}
