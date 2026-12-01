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

export async function retrieveEvidencePassages(
  db: AppDb,
  params: {
    projectId: string;
    queryText: string;
    questionId?: string | null;
    topK?: number;
    maxPassagesPerSource?: number;
    alreadyCitedSourceIds?: Set<string>;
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
  const scored: Array<RetrievedEvidencePassage & { lexicalScore: number; semanticScore: number }> =
    [];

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

    const psgTokens = tokenizeQuery(`${src.title} ${psg.text}`);
    let overlap = 0;
    for (const tok of queryTokens) {
      if (psgTokens.has(tok)) overlap++;
    }
    const lexicalScore = queryTokens.size > 0 ? overlap / queryTokens.size : 0;
    const semanticScore = psg.vectorId ? (vectorScoreById.get(psg.vectorId) ?? 0) : 0;
    const credBonus = (src.credibilityScore / 100) * 0.15;
    const topicRelBonus = (src.relevanceScore / 100) * 0.15;
    // Gently boost relevant uncited sources so a multi-chapter paper draws from a broad bibliography
    // instead of recycling the same 4 papers in every section.
    const diversityBonus =
      params.alreadyCitedSourceIds &&
      !params.alreadyCitedSourceIds.has(src.id) &&
      (lexicalScore > 0 || semanticScore > 0.25)
        ? 0.08
        : 0;

    const totalScore = Number(
      (
        semanticScore * 0.45 +
        lexicalScore * 0.35 +
        credBonus +
        topicRelBonus +
        diversityBonus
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
    });
  }

  // If any passage has direct lexical or semantic overlap with the section query, filter out
  // zero-overlap passages so credibility score alone can never pull unrelated papers into a section.
  const hasMatchedPassages = scored.some((p) => p.lexicalScore > 0 || p.semanticScore > 0.2);
  const pool = hasMatchedPassages
    ? scored.filter((p) => p.lexicalScore > 0 || p.semanticScore > 0.2)
    : scored;

  pool.sort((a, b) => b.score - a.score);

  // Enforce per-source diversity cap first, then backfill only if fewer than topK passages exist.
  const selected: RetrievedEvidencePassage[] = [];
  const overflow: RetrievedEvidencePassage[] = [];
  const countBySource = new Map<string, number>();

  for (const item of pool) {
    const { lexicalScore: _l, semanticScore: _s, ...clean } = item;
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
