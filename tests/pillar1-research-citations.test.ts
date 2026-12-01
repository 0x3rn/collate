import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "@/db/client";
import { createProjectForUser } from "@/db/queries/projects";
import { citations, projects, researchRuns, sourcePassages, sources, users } from "@/db/schema";
import { buildCslItemFromSource, parseAuthorToCsl } from "@/lib/citations/csl";
import { renderDraftWithCitations } from "@/lib/citations/formatter";
import {
  cleanSourceTitle,
  normalizeCslItemForDisplay,
  shortTitleForCitation,
} from "@/lib/citations/source-title";
import type { R2WritableBucket } from "@/lib/pdf/render-pdf";
import { arxivConnector, europePmcConnector } from "@/lib/research/connectors/scholarly";
import type { SourceConnector } from "@/lib/research/connectors/types";
import { tavilyConnector } from "@/lib/research/connectors/web";
import { buildDeterministicQuerySupplement } from "@/lib/research/query-planner";
import { scoreAndRankSources } from "@/lib/research/scoring";
import { runResearchSweepOrchestration } from "@/lib/research/sweep-orchestrator";
import { retrieveEvidencePassages } from "@/lib/writing/retrieval";
import { createInMemoryD1 } from "./helpers/in-memory-d1";

function createTestBucket(): R2WritableBucket {
  const store = new Map<string, string>();
  return {
    async put(key, value) {
      store.set(key, String(value));
    },
  };
}

describe("Pillar 1 — Citation parsing, title cleaning, connectors, and retrieval", () => {
  it("parses PubMed/Europe PMC Surname+INITIALS authors cleanly and repairs legacy inverted CSL", () => {
    expect(parseAuthorToCsl("Alharbi WT")).toEqual({ family: "Alharbi", given: "W T" });
    expect(parseAuthorToCsl("Liu L")).toEqual({ family: "Liu", given: "L" });
    expect(parseAuthorToCsl("Okafor C")).toEqual({ family: "Okafor", given: "C" });
    expect(parseAuthorToCsl("Ada Lovelace")).toEqual({ family: "Lovelace", given: "Ada" });
    expect(parseAuthorToCsl("World Health Organization")).toEqual({
      literal: "World Health Organization",
    });

    // Legacy inverted CSL already stored in D1: { family: "WT", given: "Alharbi" } or { family: "L", given: "Liu" }
    const repaired = normalizeCslItemForDisplay({
      id: "src_1",
      type: "article-journal",
      title: "Effect of <i>Beta vulgaris</i> on oxidative stress.",
      author: [
        { family: "WT", given: "Alharbi" },
        { family: "L", given: "Liu" },
      ],
      issued: { "date-parts": [[2024]] },
      "container-title": "Journal of Biochemistry.",
    });

    expect(repaired.title).toBe("Effect of Beta vulgaris on oxidative stress");
    expect(repaired.author).toEqual([
      { family: "Alharbi", given: "W T" },
      { family: "Liu", given: "L" },
    ]);

    const styles = ["apa7", "harvard", "mla9", "chicago", "ieee", "vancouver"] as const;
    for (const style of styles) {
      const rendered = renderDraftWithCitations({
        draftText: "Beetroot reduced MDA levels [@alharbi2024].",
        registry: new Map([["alharbi2024", repaired]]),
        style,
      });
      expect(rendered.bibliography[0]?.formatted).not.toContain("..");
      expect(rendered.bibliography[0]?.formatted).not.toContain("WT, A.");
      expect(rendered.bibliography[0]?.formatted).not.toContain("L, L.");
      expect(rendered.bibliography[0]?.formatted).toContain("Alharbi");
      expect(rendered.bibliography[0]?.formatted).toContain("Liu");
    }
  });

  it("cleans noisy document prefixes, publisher suffixes, ALL-CAPS titles, and dangling short-title stopwords", () => {
    expect(cleanSourceTitle("(DOC) AVO modeling for sandstone reservoirs | ResearchGate")).toBe(
      "AVO modeling for sandstone reservoirs"
    );
    expect(
      cleanSourceTitle("Algorithmic fairness in clinical AI | BMC Medical Ethics | Full Text")
    ).toBe("Algorithmic fairness in clinical AI");
    expect(cleanSourceTitle("EFFECT OF BETA VULGARIS ON MDA AND SOD IN RATS.")).toBe(
      "Effect of Beta Vulgaris on MDA and SOD in Rats"
    );
    const short1 = shortTitleForCitation(
      "Amplitude versus offset analysis by seismic interpreters"
    );
    expect(short1.toLowerCase().endsWith(" by")).toBe(false);
    expect(short1.toLowerCase().endsWith(" and")).toBe(false);

    const item = buildCslItemFromSource({
      citeKey: "avo2018",
      title: "(DOC) AVO Modeling and Inversion",
      authors: [],
      year: 2018,
      url: "https://example.org/avo-doc",
      sourceType: "web",
      retrievedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const rendered = renderDraftWithCitations({
      draftText: "AVO inversion constrains fluid contacts [@avo2018].",
      registry: new Map([["avo2018", normalizeCslItemForDisplay(item)]]),
      style: "apa7",
    });
    expect(rendered.renderedText).not.toContain("(DOC, 2018)");
    expect(rendered.renderedText).toContain("AVO Modeling");
  });

  it("reads structured Europe PMC authorList without single-letter surnames and strips markup from titles", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            resultList: {
              result: [
                {
                  id: "123456",
                  title: "Protective effect of <i>Beta vulgaris</i> on oxidative stress.",
                  pubYear: "2023",
                  doi: "10.1000/beetroot",
                  journalTitle: "Biochemical Reports",
                  authorString: "Alharbi WT, Liu L.",
                  authorList: {
                    author: [
                      { firstName: "Waleed T", lastName: "Alharbi", initials: "WT" },
                      { firstName: "Lin", lastName: "Liu", initials: "L" },
                    ],
                  },
                },
              ],
            },
          }),
          { status: 200 }
        )
    );

    const results = await europePmcConnector.search("Beta vulgaris oxidative stress", {
      maxResults: 5,
      timeoutMs: 3000,
      env: {},
      fetchFn,
      now: new Date("2026-01-01T00:00:00Z"),
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.title).toBe("Protective effect of Beta vulgaris on oxidative stress");
    expect(results[0]?.authors).toEqual(["Alharbi, Waleed T", "Liu, Lin"]);
    expect(parseAuthorToCsl(results[0]!.authors[0]!)).toEqual({
      family: "Alharbi",
      given: "Waleed T",
    });
  });

  it("uses strict boolean AND queries for arXiv and skips generic stopword-only queries", async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response("<feed></feed>", { status: 200 });
    });

    await arxivConnector.search("systematic review empirical study analysis", {
      maxResults: 5,
      timeoutMs: 3000,
      env: {},
      fetchFn,
      now: new Date("2026-01-01T00:00:00Z"),
    });
    expect(calls).toHaveLength(0);

    await arxivConnector.search("Beta vulgaris beetroot oxidative stress rats", {
      maxResults: 5,
      timeoutMs: 3000,
      env: {},
      fetchFn,
      now: new Date("2026-01-01T00:00:00Z"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("+AND+");
    expect(calls[0]).not.toContain("+OR+");
  });

  it("canonicalizes arXiv PDF links, drops raw PDF-filename titles, and extracts pipe authors on web results", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: "https://arxiv.org/pdf/2501.00008.pdf",
                title: "RevECIPeru2025.0008",
                content: "Filename junk result",
              },
              {
                url: "https://arxiv.org/pdf/2402.12345.pdf",
                title: "Seismic AVO Inversion Using Deep Priors",
                content: "Clean title result",
                published_date: "2024-02-01",
              },
              {
                url: "https://www.academia.edu/12345/AVO_Project",
                title: "An amplitude versus offset analysis project | D. Lumley",
                content: "AVO reservoir evaluation",
                published_date: "2019-06-01",
              },
              {
                url: "https://academic.oup.com/toxsci/article/12345",
                title:
                  "Quantifying liver-toxic responses in ethanol-exposed rats | Oxford Academic",
                content: "Oxidative stress responses",
                published_date: "2023-05-01",
              },
            ],
          }),
          { status: 200 }
        )
    );

    const results = await tavilyConnector.search("AVO seismic analysis", {
      maxResults: 5,
      timeoutMs: 3000,
      env: { TAVILY_API_KEY: "test-key" },
      fetchFn,
      now: new Date("2026-01-01T00:00:00Z"),
    });

    expect(results).toHaveLength(3);
    expect(results[0]?.url).toBe("https://arxiv.org/abs/2402.12345");
    expect(results[0]?.openAccessPdfUrl).toBe("https://arxiv.org/pdf/2402.12345");
    expect(results[1]?.title).toBe("An amplitude versus offset analysis project");
    expect(results[1]?.authors).toEqual(["D. Lumley"]);
    expect(results[2]?.title).toBe("Quantifying liver-toxic responses in ethanol-exposed rats");
    expect(results[2]?.authors).toEqual([]);
    expect(results[2]?.publisher).toBe("Oxford Academic");
  });

  it("penalizes authorless Academia.edu/ResearchGate scrapes and splits glued topic terms in query planner", () => {
    const plan = buildDeterministicQuerySupplement(
      "THE EFFECT OF BETAVULGARIS(BEETROOT) ON OXIDATIVE STRESS MARKERS"
    );
    expect(plan.keyTerms).toContain("betavulgaris");
    expect(plan.keyTerms).toContain("beetroot");

    const now = new Date("2026-01-01T00:00:00Z");
    const scored = scoreAndRankSources(
      [
        {
          canonicalUrl: "https://www.academia.edu/999/avo",
          url: "https://www.academia.edu/999/avo",
          doi: null,
          title: "AVO Modeling Notes",
          normalizedTitle: "avo modeling notes",
          authors: [],
          year: 2020,
          publisher: null,
          venue: null,
          sourceType: "web",
          connectorName: "tavily",
          connectorNames: ["tavily"],
          citationCount: null,
          abstractText: "Amplitude versus offset modeling.",
          openAccessPdfUrl: null,
          accessStatus: "metadata_only",
          retrievedAt: now,
        },
        {
          canonicalUrl: "https://doi.org/10.1000/avo-journal",
          url: "https://doi.org/10.1000/avo-journal",
          doi: "10.1000/avo-journal",
          title: "AVO Modeling in Sandstone Reservoirs",
          normalizedTitle: "avo modeling in sandstone reservoirs",
          authors: ["David Lumley"],
          year: 2022,
          publisher: "SEG",
          venue: "Geophysics",
          sourceType: "peer_reviewed",
          connectorName: "crossref",
          connectorNames: ["crossref"],
          citationCount: 45,
          abstractText: "Amplitude versus offset modeling.",
          openAccessPdfUrl: null,
          accessStatus: "full_text",
          retrievedAt: now,
        },
      ],
      "AVO Modeling in Sandstone Reservoirs",
      ["AVO reservoir characterization"],
      2026
    );

    expect(scored[0]?.sourceType).toBe("peer_reviewed");
    expect(scored[0]!.credibilityScore).toBeGreaterThan(scored[1]!.credibilityScore + 20);
  });

  it("scores before fetching in sweep-orchestrator so off-topic junk never steals fetch slots", async () => {
    const d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    const db = createDb(d1Ctx.d1);
    const now = new Date("2026-01-01T00:00:00Z");

    await db.insert(users).values({
      id: "usr_p1_sweep",
      email: "p1sweep@example.com",
      emailVerified: true,
      name: "P1 Tester",
      creditsBalance: 10,
      createdAt: now,
      updatedAt: now,
    });
    const project = await createProjectForUser(db, {
      id: "prj_p1_sweep",
      userId: "usr_p1_sweep",
      title: "Effect of Beta vulgaris beetroot on oxidative stress markers in Wistar rats",
      type: "project",
      now,
    });
    await db.update(projects).set({ field: "Biochemistry" }).where(eq(projects.id, project.id));

    await db.insert(researchRuns).values({
      id: "run_p1_score_first",
      projectId: project.id,
      status: "queued",
      startedAt: now,
      updatedAt: now,
    });

    const fetchedUrls: string[] = [];

    const mockConnector: SourceConnector = {
      name: "mock_scholar",
      kind: "scholarly",
      isEnabled: () => true,
      async search() {
        const relevant = Array.from({ length: 12 }, (_, idx) => ({
          url: `https://journal.example.org/beetroot-${idx}`,
          doi: `10.1000/beetroot.${idx}`,
          title: `Beta vulgaris beetroot extract attenuates oxidative stress in Wistar rats study ${idx}`,
          authors: [`Amina Bello ${idx}`],
          year: 2024,
          publisher: "Biochem Press",
          venue: "Journal of Oxidative Medicine",
          sourceType: "peer_reviewed" as const,
          connectorName: "openalex",
          citationCount: 25,
          abstractText:
            "Beta vulgaris beetroot extract reduced malondialdehyde oxidative stress markers in Wistar rats.",
          openAccessPdfUrl: null,
          retrievedAt: now,
        }));
        const offTopic = Array.from({ length: 5 }, (_, idx) => ({
          url: `https://arxiv.org/abs/2501.000${idx}`,
          doi: null,
          title: `Human robot interaction gesture planning in warehouses ${idx}`,
          authors: ["Souza R"],
          year: 2025,
          publisher: "arXiv",
          venue: "arXiv",
          sourceType: "preprint" as const,
          connectorName: "arxiv",
          citationCount: null,
          abstractText: "Autonomous robotic manipulators collaborating with warehouse operators.",
          openAccessPdfUrl: null,
          retrievedAt: now,
        }));
        return [...offTopic, ...relevant];
      },
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (
        url.endsWith("/robots.txt") ||
        url.includes("unpaywall.org") ||
        url.includes("api.crossref.org") ||
        url.includes("api.openalex.org")
      ) {
        return new Response("", { status: 404 });
      }
      fetchedUrls.push(url);
      return new Response(
        `<html><body><article><p>Beta vulgaris beetroot extract significantly reduced malondialdehyde and enhanced catalase and superoxide dismutase in ethanol-exposed male Wistar rats over 56 days of treatment. ${"Detailed biochemical evidence. ".repeat(20)}</p></article></body></html>`,
        { status: 200, headers: { "content-type": "text/html" } }
      );
    };

    const stepRunner = {
      planQueries: <T>(fn: () => Promise<T>) => fn(),
      searchAndDedupe: <T>(fn: () => Promise<T>) => fn(),
      fetchBatch: <T>(_batchIdx: number, fn: () => Promise<T>) => fn(),
      scoreAndFinalize: <T>(fn: () => Promise<T>) => fn(),
    };

    await runResearchSweepOrchestration(
      { runId: "run_p1_score_first", projectId: project.id },
      stepRunner,
      {
        db,
        bucket: createTestBucket(),
        connectorEnv: {},
        connectors: [mockConnector],
        fetchFn: mockFetch,
        nowFn: () => now,
        batchSize: 6,
      }
    );

    expect(fetchedUrls.some((u) => u.includes("beetroot-"))).toBe(true);
    expect(fetchedUrls.filter((u) => u.includes("arxiv.org"))).toEqual([]);
    const contentFetches = fetchedUrls.filter(
      (u) =>
        !u.includes("doi.org") &&
        !u.includes("semanticscholar.org") &&
        !u.includes("commons.wikimedia.org")
    );
    expect(contentFetches.length).toBeGreaterThan(0);
    expect(contentFetches.filter((u) => !u.includes("beetroot-"))).toEqual([]);

    const savedSources = await db.select().from(sources).where(eq(sources.projectId, project.id));
    expect(savedSources.some((s) => s.title.includes("Human robot interaction"))).toBe(false);
    d1Ctx.close();
  });

  it("enforces relevance floor, per-source passage cap, and uncited-source diversity in retrieval", async () => {
    const d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    const db = createDb(d1Ctx.d1);
    const now = new Date("2026-01-01T00:00:00Z");

    await db.insert(users).values({
      id: "usr_p1_ret",
      email: "p1ret@example.com",
      emailVerified: true,
      name: "P1 Retrieval",
      creditsBalance: 10,
      createdAt: now,
      updatedAt: now,
    });
    const project = await createProjectForUser(db, {
      id: "prj_p1_ret",
      userId: "usr_p1_ret",
      title: "Beetroot and oxidative stress in rats",
      type: "project",
      now,
    });

    const sourceSpecs = [
      {
        id: "src_rel_1",
        key: "bello2024",
        title: "Beetroot reduces MDA oxidative stress",
        rel: 85,
      },
      {
        id: "src_rel_2",
        key: "okoro2023",
        title: "Catalase activity and beetroot extract",
        rel: 80,
      },
      { id: "src_rel_3", key: "musa2024", title: "Superoxide dismutase in ethanol rats", rel: 78 },
      {
        id: "src_rel_4",
        key: "ade2025",
        title: "Beta vulgaris polyphenols oxidative defense",
        rel: 82,
      },
      { id: "src_junk", key: "souza2025", title: "Human robot interaction study", rel: 0 },
    ];

    for (const s of sourceSpecs) {
      await db.insert(sources).values({
        id: s.id,
        projectId: project.id,
        url: `https://example.org/${s.id}`,
        canonicalUrl: `https://example.org/${s.id}`,
        title: s.title,
        normalizedTitle: s.title.toLowerCase(),
        authorsJson: JSON.stringify(["Author Test"]),
        year: 2024,
        sourceType: "peer_reviewed",
        connectorName: "openalex",
        credibilityScore: 80,
        relevanceScore: s.rel,
        fetchStatus: "fetched",
        retrievedAt: now,
        createdAt: now,
      });
      await db.insert(citations).values({
        id: `cit_${s.id}`,
        projectId: project.id,
        sourceId: s.id,
        citeKey: s.key,
        cslJson: JSON.stringify({ id: s.id, type: "article-journal", title: s.title, author: [] }),
        verificationStatus: "verified",
        createdAt: now,
      });
      for (let i = 0; i < 4; i++) {
        await db.insert(sourcePassages).values({
          id: `pas_${s.id}_${i}`,
          projectId: project.id,
          sourceId: s.id,
          passageIndex: i,
          text:
            s.id === "src_junk"
              ? "Robot motion control kinematics in factory cells."
              : `Beetroot Beta vulgaris reduced oxidative stress MDA catalase superoxide dismutase in ethanol rats chunk ${i}.`,
          tokenCount: 20,
          createdAt: now,
        });
      }
    }

    const passages = await retrieveEvidencePassages(db, {
      projectId: project.id,
      queryText: "Beetroot Beta vulgaris oxidative stress MDA catalase superoxide dismutase",
      topK: 8,
      maxPassagesPerSource: 2,
      alreadyCitedSourceIds: new Set(["src_rel_1"]),
    });

    expect(passages.length).toBe(8);
    expect(passages.some((p) => p.sourceId === "src_junk")).toBe(false);

    const countsBySource = new Map<string, number>();
    for (const p of passages) {
      countsBySource.set(p.sourceId, (countsBySource.get(p.sourceId) ?? 0) + 1);
    }
    expect(countsBySource.size).toBe(4);
    for (const count of countsBySource.values()) {
      expect(count).toBeLessThanOrEqual(2);
    }

    expect(passages[0]?.sourceId).not.toBe("src_rel_1");
    d1Ctx.close();
  });

  it("merges adjacent [@a][@b] and [@a] [@b] citation groups cleanly without )( artifacts", () => {
    const reg = new Map([
      [
        "navarro2024",
        {
          id: "1",
          type: "article-journal" as const,
          title: "Resveratrol reduces ethanol oxidative stress",
          author: [{ family: "Navarro-Cruz", given: "A. R." }],
          issued: { "date-parts": [[2024]] },
        },
      ],
      [
        "abouseif2014",
        {
          id: "2",
          type: "article-journal" as const,
          title: "Pumpkin oil against alcohol hepatotoxicity",
          author: [{ family: "Abou-Seif", given: "H. S." }],
          issued: { "date-parts": [[2014]] },
        },
      ],
      [
        "solomon2025",
        {
          id: "3",
          type: "article-journal" as const,
          title: "Acetaminophen nephrotoxicity in Wistar rats",
          author: [{ family: "Solomon", given: "A. Y." }],
          issued: { "date-parts": [[2025]] },
        },
      ],
    ]);

    const rendered = renderDraftWithCitations({
      draftText:
        "Plant compounds reduced lipid peroxidation [@navarro2024][@abouseif2014][@solomon2025]. Similar shifts occurred [@abouseif2014] [@solomon2025] [@abouseif2014].",
      registry: reg,
      style: "harvard",
    });

    expect(rendered.renderedText).toBe(
      "Plant compounds reduced lipid peroxidation (Navarro-Cruz 2024; Abou-Seif 2014; Solomon 2025). Similar shifts occurred (Abou-Seif 2014; Solomon 2025)."
    );
    expect(rendered.renderedText).not.toContain(")(");
    expect(rendered.bibliography).toHaveLength(3);
  });
});
