import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "@/db/client";
import { createProjectForUser } from "@/db/queries/projects";
import { citations, projects, researchRuns, sourcePassages, sources, users } from "@/db/schema";
import {
  buildCslItemFromSource,
  generateUniqueCiteKey,
  parseAuthorToCsl,
} from "@/lib/citations/csl";
import { renderDraftWithCitations } from "@/lib/citations/formatter";
import {
  cleanSourceTitle,
  normalizeCslItemForDisplay,
  shortTitleForCitation,
} from "@/lib/citations/source-title";
import type { R2WritableBucket } from "@/lib/pdf/render-pdf";
import { arxivConnector, europePmcConnector } from "@/lib/research/connectors/scholarly";
import type { SourceConnector } from "@/lib/research/connectors/types";
import { extractYearFromStructuredUrl, tavilyConnector } from "@/lib/research/connectors/web";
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

  it("rejects raw-URL web titles, demotes academia.edu out of .edu institutional scoring, extracts structured URL years, and skips citeKey stopwords", async () => {
    expect(
      extractYearFromStructuredUrl(
        "https://www.elibrary.imf.org/view/journals/018/2023/020/article-A001-en.xml"
      )
    ).toBe(2023);
    expect(
      extractYearFromStructuredUrl(
        "https://arcnjournals.com/wp-content/uploads/2025/10/6472-208-9-12-1.pdf"
      )
    ).toBe(2025);
    expect(
      extractYearFromStructuredUrl(
        "https://www.academia.edu/44419707/LEGAL_AND_REGULATORY_FRAMEWORK"
      )
    ).toBeNull();

    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: "https://femsbukjournals.org.ng/bbr/article/mobile-banking-nigeria",
                title: "https://femsbukjournals.org.ng/bbr/article/mobile-banking-nigeria",
                content: "Raw URL title should be discarded",
              },
              {
                url: "https://www.academia.edu/44419707/LEGAL_AND_REGULATORY_FRAMEWORK",
                title: "Legal and Regulatory Framework for Fintech in Nigeria",
                content: "Undated authorless Academia.edu scrape",
              },
              {
                url: "https://www.elibrary.imf.org/view/journals/018/2023/020/article-A001-en.xml",
                title: "Nigeria—Fostering Financial Inclusion through Digital Financial Services",
                content: "IMF staff report on Nigerian digital finance",
              },
            ],
          }),
          { status: 200 }
        )
    );

    const results = await tavilyConnector.search("digital payment financial inclusion Nigeria", {
      maxResults: 5,
      timeoutMs: 3000,
      env: { TAVILY_API_KEY: "test-key" },
      fetchFn,
      now: new Date("2026-01-01T00:00:00Z"),
    });

    // Raw-URL title rejected completely
    expect(results).toHaveLength(2);
    // Academia.edu must stay "web" (never "institutional" via .edu suffix)
    const academia = results.find((r) => r.url.includes("academia.edu"))!;
    expect(academia.sourceType).toBe("web");
    expect(academia.year).toBeNull();
    // IMF report keeps "institutional", infers publisher, and recovers year 2023 from URL path
    const imf = results.find((r) => r.url.includes("imf.org"))!;
    expect(imf.sourceType).toBe("institutional");
    expect(imf.publisher).toBe("International Monetary Fund");
    expect(imf.year).toBe(2023);

    // Cite keys never use leading stopwords like "are" or "the"
    const used = new Set<string>();
    const key1 = generateUniqueCiteKey(
      { authors: [], title: "Are we there yet? Evolution of fintech regulation", year: null },
      used
    );
    const key2 = generateUniqueCiteKey(
      { authors: [], title: "The Role of Digital Payment Solutions in Nigeria", year: 2025 },
      used
    );
    expect(key1).not.toBe("arend");
    expect(key1).toBe("therend");
    expect(key2).not.toBe("the2025");
    expect(key2).toBe("role2025");
  });

  it("excludes undated (n.d.) and authorless web scrapes during retrieval when dated scholarly sources exist and rotates over-cited sources", async () => {
    const d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    const db = createDb(d1Ctx.d1);
    const now = new Date("2026-01-01T00:00:00Z");

    await db.insert(users).values({
      id: "usr_ret_gate",
      email: "ret@test.edu",
      emailVerified: true,
      name: "Retriever",
      creditsBalance: 10,
      createdAt: now,
      updatedAt: now,
    });
    await createProjectForUser(db, {
      id: "prj_ret_gate",
      userId: "usr_ret_gate",
      type: "project",
      title: "Digital payments and financial inclusion in Nigeria",
      now,
    });

    const sourceRows = [
      // 4 clean dated peer-reviewed scholarly sources
      {
        id: "src_d1",
        citeKey: "krishna2025",
        title: "Impact of Digital Payment Systems on Financial Inclusion",
        authorsJson: JSON.stringify(["Remya Krishna"]),
        year: 2025,
        sourceType: "peer_reviewed" as const,
        credibilityScore: 92,
        relevanceScore: 100,
        text: "Digital payment adoption in Nigeria increased financial inclusion, savings rates, and formal credit access.",
      },
      {
        id: "src_d2",
        citeKey: "chukwu2025",
        title: "Financial Inclusion in Nigeria via Mobile Banking",
        authorsJson: JSON.stringify(["Nnenna Chukwu"]),
        year: 2025,
        sourceType: "peer_reviewed" as const,
        credibilityScore: 88,
        relevanceScore: 85,
        text: "Mobile banking and digital payment channels expanded financial inclusion across Lagos and Enugu in Nigeria.",
      },
      {
        id: "src_d3",
        citeKey: "ibrahim2026",
        title: "E-Payment Application Systems in Rural Nigeria",
        authorsJson: JSON.stringify(["Abubakar Ibrahim"]),
        year: 2026,
        sourceType: "peer_reviewed" as const,
        credibilityScore: 88,
        relevanceScore: 85,
        text: "POS and ATM digital payment volumes significantly boosted financial inclusion and rural economic activity in Nigeria.",
      },
      {
        id: "src_d4",
        citeKey: "abuh2026",
        title: "Mobile Money Platforms and Financial Inclusion in Nigeria",
        authorsJson: JSON.stringify(["James Abuh"]),
        year: 2026,
        sourceType: "peer_reviewed" as const,
        credibilityScore: 88,
        relevanceScore: 80,
        text: "Digital payment mobile wallets and POS agents lowered onboarding barriers to financial inclusion in Nigeria.",
      },
      // 2 undated authorless web scrapes that have maximum keyword overlap (should be excluded!)
      {
        id: "src_nd1",
        citeKey: "arend",
        title: "Are we there yet? Fintech regulation in Nigeria",
        authorsJson: "[]",
        year: null,
        sourceType: "web" as const,
        credibilityScore: 25,
        relevanceScore: 100,
        text: "Digital payment adoption financial inclusion Nigeria POS ATM mobile banking credit savings barriers.",
      },
      {
        id: "src_nd2",
        citeKey: "httpsfemsbukjournd",
        title: "https://femsbukjournals.org.ng/bbr/article/mobile-banking-nigeria",
        authorsJson: "[]",
        year: null,
        sourceType: "web" as const,
        credibilityScore: 25,
        relevanceScore: 100,
        text: "Digital payment adoption financial inclusion Nigeria POS ATM mobile banking credit savings barriers.",
      },
    ];

    for (const s of sourceRows) {
      await db.insert(sources).values({
        id: s.id,
        projectId: "prj_ret_gate",
        url: `https://example.org/${s.id}`,
        canonicalUrl: `https://example.org/${s.id}`,
        title: s.title,
        normalizedTitle: s.title.toLowerCase(),
        authorsJson: s.authorsJson,
        year: s.year,
        sourceType: s.sourceType,
        connectorName: s.sourceType === "web" ? "tavily" : "crossref",
        credibilityScore: s.credibilityScore,
        relevanceScore: s.relevanceScore,
        accessStatus: "full_text",
        fetchStatus: "fetched",
        retrievedAt: now,
        createdAt: now,
      });
      await db.insert(sourcePassages).values({
        id: `psg_${s.id}`,
        sourceId: s.id,
        projectId: "prj_ret_gate",
        passageIndex: 0,
        text: s.text,
        location: "results",
        tokenCount: 25,
        createdAt: now,
      });
      await db.insert(citations).values({
        id: `cit_${s.id}`,
        projectId: "prj_ret_gate",
        sourceId: s.id,
        citeKey: s.citeKey,
        cslJson: JSON.stringify({
          id: s.citeKey,
          type: s.sourceType === "web" ? "webpage" : "article-journal",
          title: s.title,
        }),
        verificationStatus: "verified",
        createdAt: now,
      });
    }

    // 1. Undated & raw-URL web scrapes MUST NOT be returned when 4 dated scholarly sources match
    const freshPassages = await retrieveEvidencePassages(db, {
      projectId: "prj_ret_gate",
      queryText: "digital payment financial inclusion Nigeria POS ATM mobile banking",
      topK: 4,
    });
    expect(freshPassages).toHaveLength(4);
    expect(freshPassages.every((p) => p.year !== null)).toBe(true);
    expect(freshPassages.map((p) => p.citeKey)).not.toContain("arend");
    expect(freshPassages.map((p) => p.citeKey)).not.toContain("httpsfemsbukjournd");

    // 2. Progressive repeat penalty demotes an over-cited paper (src_d1 cited 4x) below fresh papers
    const rotatedPassages = await retrieveEvidencePassages(db, {
      projectId: "prj_ret_gate",
      queryText: "digital payment financial inclusion Nigeria POS ATM mobile banking",
      topK: 3,
      alreadyCitedCounts: new Map([["src_d1", 4]]),
    });
    expect(rotatedPassages).toHaveLength(3);
    expect(rotatedPassages[0]?.citeKey).not.toBe("krishna2025");
    expect(rotatedPassages.map((p) => p.citeKey)).not.toContain("krishna2025");

    d1Ctx.close();
  });

  it("preserves corporate/group authors literally, strips LaTeX braces, scopes web pipe authors, and applies APA 7 21+ truncation", async () => {
    // 1. Group/corporate authors are never split into Given/Family, while human names with substrings are untouched
    expect(parseAuthorToCsl("Euclid Collaboration")).toEqual({ literal: "Euclid Collaboration" });
    expect(parseAuthorToCsl("E21 Committee")).toEqual({ literal: "E21 Committee" });
    expect(parseAuthorToCsl("Resonate Testing")).toEqual({ literal: "Resonate Testing" });
    expect(parseAuthorToCsl("I. Kova{č}i{ć}")).toEqual({ family: "Kovačić", given: "I." });
    expect(parseAuthorToCsl("Vincent Miller")).toEqual({ family: "Miller", given: "Vincent" });

    // 2. Legacy inverted corporate/group authors + LaTeX braces are repaired at display time
    const repairedLegacy = normalizeCslItemForDisplay({
      id: "collaboration2026",
      type: "manuscript",
      title: "Euclid Data Release 1 (DR1)",
      author: [
        { family: "Collaboration", given: "Euclid" },
        { family: "Kova{č}i{ć}", given: "I." },
      ],
      issued: { "date-parts": [[2026]] },
      URL: "https://arxiv.org/abs/2611.16548",
    });
    expect(repairedLegacy.author).toEqual([
      { literal: "Euclid Collaboration" },
      { family: "Kovačić", given: "I." },
    ]);

    // 3. Web pipe suffix on non-profile hosts goes to publisher, never authors
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: "https://resonatetesting.com/material-outgassing-in-space-engineering/",
                title: "Material Outgassing in Space Engineering | Resonate Testing",
                content: "Outgassing test requirements for space hardware.",
                published_date: "2026-09-02",
              },
            ],
          }),
          { status: 200 }
        )
    );
    const webRes = await tavilyConnector.search("material outgassing", {
      maxResults: 5,
      timeoutMs: 3000,
      env: { TAVILY_API_KEY: "test-key" },
      fetchFn,
      now: new Date("2026-12-14T00:00:00Z"),
    });
    expect(webRes).toHaveLength(1);
    expect(webRes[0]?.title).toBe("Material Outgassing in Space Engineering");
    expect(webRes[0]?.authors).toEqual([]);
    expect(webRes[0]?.publisher).toBe("Resonate Testing");

    // 4. Corporate publisher as author in APA 7 does not duplicate publisher name
    const resonateItem = buildCslItemFromSource({
      citeKey: "resonate2026",
      title: "Material Outgassing in Space Engineering",
      authors: [],
      publisher: "Resonate Testing",
      year: 2026,
      url: "https://resonatetesting.com/material-outgassing-in-space-engineering/",
      sourceType: "web",
      retrievedAt: new Date("2026-12-14T00:00:00Z"),
    });

    // 5. 25-author collaboration paper applies APA 7 §9.8 truncation (first 19, ..., final author)
    const manyAuthors = [
      "Euclid Collaboration",
      ...Array.from({ length: 24 }, (_, idx) => `Author${idx + 1} Surname${idx + 1}`),
    ];
    const euclidItem = buildCslItemFromSource({
      citeKey: "euclid2026",
      title: "Euclid Data Release 1 (DR1): Spacecraft performance in the L2 environment",
      authors: manyAuthors,
      year: 2026,
      venue: "arXiv",
      url: "https://arxiv.org/abs/2611.16548",
      sourceType: "preprint",
      retrievedAt: new Date("2026-12-14T00:00:00Z"),
    });

    const rendered = renderDraftWithCitations({
      draftText: "Outgassing affects optics [@euclid2026; @resonate2026].",
      registry: new Map([
        ["euclid2026", euclidItem],
        ["resonate2026", resonateItem],
      ]),
      style: "apa7",
    });

    expect(rendered.renderedText).toBe(
      "Outgassing affects optics (Euclid Collaboration et al., 2026; Resonate Testing, 2026)."
    );
    const euclidBib =
      rendered.bibliography.find((b) => b.citeKey === "euclid2026")?.formatted ?? "";
    expect(euclidBib).toContain("Euclid Collaboration, Surname1, A.");
    expect(euclidBib).toContain("Surname18, A., ... Surname24, A.");
    expect(euclidBib).not.toContain("Surname19");
    expect(euclidBib).not.toContain("Surname20");
    expect(euclidBib).not.toContain("& Surname24");

    const resonateBib =
      rendered.bibliography.find((b) => b.citeKey === "resonate2026")?.formatted ?? "";
    expect(resonateBib).toBe(
      "Resonate Testing (2026). Material Outgassing in Space Engineering. https://resonatetesting.com/material-outgassing-in-space-engineering/"
    );
  });
});
