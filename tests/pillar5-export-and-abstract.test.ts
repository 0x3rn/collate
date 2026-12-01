import { describe, expect, it } from "vitest";
import { createDb } from "@/db/client";
import { createProjectForUser } from "@/db/queries/projects";
import { users } from "@/db/schema";
import { buildThesisDocx } from "@/lib/export/docx-builder";
import { readZipEntryText } from "@/lib/export/docx-page-count";
import {
  buildUniversityCoverLayout,
  extractFiguresAndTablesFromChapters,
  sanitizeFallbackAbstract,
} from "@/lib/export/front-matter";
import { buildFrontMatterHtml, type ThesisExportDocument } from "@/lib/export/templates";
import {
  buildRepresentativeChapterExcerpt,
  generateDocumentAbstract,
} from "@/lib/writing/section-pipeline";
import { createInMemoryD1 } from "./helpers/in-memory-d1";

const FULL_UNI_DOC: ThesisExportDocument = {
  projectTitle:
    "The Effect of Betavulgaris (Beetroot) on Oxidative Stress Markers During Chronic Local Dry Gin Administration in Male Wistar Rats",
  workTypeLabel: "Project",
  level: "Undergraduate",
  useChapters: true,
  abstractText:
    "Chronic ethanol intake induces hepatic and systemic oxidative stress. Twenty-four male Wistar rats were assigned to four groups receiving water, local dry gin, or gin co-administered with Beta vulgaris extract for 56 days. Malondialdehyde fell significantly while catalase and superoxide dismutase activities rose toward control values, confirming beetroot's protective antioxidant role.",
  formatting: {
    font: "Times New Roman",
    fontSizePt: 12,
    lineSpacing: "double",
    marginsMm: 25,
    pageSize: "a4",
    pageNumbering: true,
    headingColor: "black",
    frontMatter: {
      coverPage: true,
      certification: true,
      dedication: true,
      acknowledgements: true,
      preface: true,
      abstract: true,
      tableOfContents: true,
      listOfFiguresAndTables: true,
      appendices: true,
    },
    cover: {
      authorName: "Ike Somtochukwu Ernest",
      matricNumber: "U2019/4710023",
      institution: "University of Port Harcourt",
      faculty: "Faculty of Basic Medical Sciences",
      department: "Human Physiology",
      supervisor: "Dr. A. O. Okafor",
      degreeStatement:
        "A Project Submitted to the Department of Human Physiology in Partial Fulfilment of the Requirements for the Award of B.Sc. Physiology",
      submissionDate: "December 2026",
    },
  },
  chapters: [
    {
      number: 1,
      title: "Introduction",
      markdown: [
        "# Chapter 1: Introduction",
        "",
        "## 1.1 Background of the study",
        "",
        "Oxidative stress occurs when reactive oxygen species overwhelm antioxidant defenses.",
        "",
        ":::figure",
        "url: https://upload.wikimedia.org/wikipedia/commons/a/a9/Beta_vulgaris.jpg",
        "alt: Fresh beetroot roots",
        "caption: Figure 1.1: Morphological view of Beta vulgaris (beetroot)",
        "attribution: Wikimedia Commons, CC BY-SA 4.0",
        ":::",
      ].join("\n"),
    },
    {
      number: 4,
      title: "Results",
      markdown: [
        "# Chapter 4: Results",
        "",
        "## 4.1 Primary parameter findings",
        "",
        "The assay proceeded in two steps:",
        "",
        "1. Serum separation at 3000 rpm.",
        "2. Spectrophotometric reading in `nmol/L`.",
        "",
        "**Table 4.1.1: Effect of 56 days administration of beetroot on MDA levels**",
        "",
        "| Group | Mean ± SEM (nmol/L) |",
        "| --- | ---: |",
        "| Group A (Control) | 2.37 ± 0.26 |",
        "| Group B (Dry gin) | 5.84 ± 0.41 |",
      ].join("\n"),
    },
  ],
  bibliographyEntries: [
    "Alharbi, W. T., & Liu, L. (2024). Protective effect of Beta vulgaris on oxidative stress. Biochemical Reports. https://doi.org/10.1000/beetroot",
  ],
  appendicesMarkdown: "## Appendix A\n\nRaw assay calibration curve notes.",
};

describe("Pillar 5 — Title page sizing, full DOCX front-matter parity, Lists, and Academic Abstract", () => {
  it("formats university-standard cover page fitting strictly inside A4 and US Letter without Page 2 overflow", () => {
    const layout = buildUniversityCoverLayout(FULL_UNI_DOC);
    expect(layout.titleUpper).toContain("BETAVULGARIS");
    expect(layout.authorName).toBe("Ike Somtochukwu Ernest");
    expect(layout.matricNumber).toBe("U2019/4710023");
    expect(layout.departmentLine).toBe("Department of Human Physiology");
    expect(layout.facultyLine).toBe("Faculty of Basic Medical Sciences");
    expect(layout.supervisorLine).toBe("Supervisor: Dr. A. O. Okafor");

    const htmlA4 = buildFrontMatterHtml(FULL_UNI_DOC, [
      { label: "Chapter 1", title: "Introduction", pageNumber: 1 },
      { label: "Chapter 4", title: "Results", pageNumber: 8 },
    ]);
    // A4 (297mm) - 50mm margins - 2mm safety = 245mm filling the full printable height without Page 2 overflow
    expect(htmlA4).toContain("box-sizing: border-box;");
    expect(htmlA4).toContain("height: 245mm;");
    expect(htmlA4).toContain("U2019/4710023");
    expect(htmlA4).toContain("Department of Human Physiology");
    expect(htmlA4).toContain("Faculty of Basic Medical Sciences");
    expect(htmlA4).toContain("DECEMBER 2026".toLowerCase().replace("december", "December"));

    const htmlLetter = buildFrontMatterHtml(
      {
        ...FULL_UNI_DOC,
        formatting: { ...FULL_UNI_DOC.formatting, pageSize: "letter" },
      },
      []
    );
    // Letter (279mm) - 50mm margins - 2mm safety = 227mm filling the full printable height without Page 2 overflow
    expect(htmlLetter).toContain("height: 227mm;");
  });

  it("auto-populates List of Figures and Tables and renders ALL preliminary pages in both PDF HTML and DOCX", async () => {
    const extracted = extractFiguresAndTablesFromChapters(FULL_UNI_DOC.chapters, true);
    expect(extracted.tables).toEqual([
      {
        label: "Table 4.1.1",
        title: "Effect of 56 days administration of beetroot on MDA levels",
        chapterLabel: "Chapter 4",
      },
    ]);
    expect(extracted.figures).toEqual([
      {
        label: "Figure 1.1",
        title: "Morphological view of Beta vulgaris (beetroot)",
        chapterLabel: "Chapter 1",
      },
    ]);

    const html = buildFrontMatterHtml(FULL_UNI_DOC, [
      { label: "Chapter 1", title: "Introduction", pageNumber: 1 },
      { label: "Chapter 4", title: "Results", pageNumber: 8 },
    ]);
    expect(html).toContain("List of Tables");
    expect(html).toContain("Table 4.1.1:");
    expect(html).toContain("Effect of 56 days administration of beetroot on MDA levels");
    expect(html).toContain("List of Figures");
    expect(html).toContain("Figure 1.1:");
    expect(html).toContain("Morphological view of Beta vulgaris (beetroot)");

    // DOCX must contain ALL preliminary pages matching PDF + ordered list + clean units (no backticks)
    const docxBytes = await buildThesisDocx(FULL_UNI_DOC, {
      includeFrontMatter: true,
      includeReferences: true,
    });
    const xml = readZipEntryText(docxBytes, "word/document.xml");

    expect(xml).toContain("U2019/4710023");
    expect(xml).toContain("Department of Human Physiology");
    expect(xml).toContain("Faculty of Basic Medical Sciences");
    // Verify DOCX cover page spans the full A4 printable page height via borderless layout table rows
    const coverTableMatch = xml.match(/<w:tbl>[\s\S]*?<\/w:tbl>/);
    expect(coverTableMatch).not.toBeNull();
    const coverRowHeights = Array.from(
      (coverTableMatch?.[0] ?? "").matchAll(/w:trHeight[^>]*w:val="(\d+)"[^>]*w:hRule="atLeast"/g)
    ).map((m) => Number(m[1]));
    expect(coverRowHeights).toHaveLength(5);
    const totalCoverTwips = coverRowHeights.reduce((a, b) => a + b, 0);
    expect(totalCoverTwips).toBeGreaterThanOrEqual(13_000);
    expect(totalCoverTwips).toBeLessThanOrEqual(14_000);
    expect(xml).toContain("Certification / Declaration");
    expect(xml).toContain("Dedication");
    expect(xml).toContain("Acknowledgements");
    expect(xml).toContain("Preface");
    expect(xml).toContain("Abstract");
    expect(xml).toContain("Table of Contents");
    expect(xml).toContain("List of Figures and Tables");
    expect(xml).toContain("Table 4.1.1:");
    expect(xml).toContain("Figure 1.1:");
    expect(xml).toContain("Appendices");
    expect(xml).toContain("1. ");
    expect(xml).toContain("2. ");
    expect(xml).toContain("in nmol/L.");
    expect(xml).not.toContain("`nmol/L`");
  });

  it("samples full chapter sections evenly for memory and strips truncation meta-text from fallback abstracts", async () => {
    const longChapter = [
      "# Chapter 4: Results",
      `## 4.1 Overview\n\n${"Early intro detail about experimental setup. ".repeat(150)}`,
      `## 4.2 MDA Findings\n\n${"Middle MDA concentration comparisons. ".repeat(150)}`,
      `## 4.3 Final Conclusion\n\nFINAL_SOD_CONCLUDING_FINDING_136_80_U_ML.`,
    ].join("\n\n");

    const excerpt = buildRepresentativeChapterExcerpt(longChapter, 3000);
    expect(excerpt.length).toBeLessThanOrEqual(3000);
    expect(excerpt).toContain("## 4.1 Overview");
    expect(excerpt).toContain("## 4.2 MDA Findings");
    expect(excerpt).toContain("FINAL_SOD_CONCLUDING_FINDING_136_80_U_ML");

    const dirtyLegacy =
      "Chronic gin intake increased serum MDA levels significantly. The discussion evaluates hepatoprotection before the provided text ends mid-discussion. Beetroot extract restored CAT and SOD activity.";
    const cleanFallback = sanitizeFallbackAbstract(dirtyLegacy, 250);
    expect(cleanFallback).not.toContain("before the provided text ends");
    expect(cleanFallback).toContain("Chronic gin intake increased serum MDA levels");
    expect(cleanFallback).toContain("Beetroot extract restored CAT and SOD activity.");

    // Verify generateDocumentAbstract uses LOW thinking and returns clean unified abstract
    const d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    const db = createDb(d1Ctx.d1);
    const now = new Date("2026-01-01T00:00:00Z");
    await db.insert(users).values({
      id: "usr_p5",
      email: "p5@example.com",
      emailVerified: true,
      name: "P5 Tester",
      creditsBalance: 10,
      createdAt: now,
      updatedAt: now,
    });
    const project = await createProjectForUser(db, {
      id: "prj_p5",
      userId: "usr_p5",
      type: "project",
      title: FULL_UNI_DOC.projectTitle,
      now,
    });

    let seenSystemPrompt = "";
    let seenUrl = "";
    const abstract = await generateDocumentAbstract(
      {
        workflowId: "wf_p5_abs",
        projectId: project.id,
        topic: FULL_UNI_DOC.projectTitle,
        projectType: "project",
        level: "Undergraduate",
        spelling: "uk",
        chapterSummaries: [
          {
            chapterNumber: 1,
            title: "Introduction",
            summary: "Investigated beetroot vs dry gin oxidative stress.",
          },
          {
            chapterNumber: 4,
            title: "Results",
            summary: "MDA fell from 5.84 to 2.85 nmol/L with high-dose beetroot.",
          },
        ],
        spendCapUsd: 1,
      },
      {
        db,
        env: {
          GEMINI_API_KEY: "test-key",
          GEMINI_API_BACKEND: "api",
          APP_ENV: "dev",
        },
        fetchFn: async (url, init) => {
          seenUrl = String(url);
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            systemInstruction?: { parts?: Array<{ text?: string }> };
          };
          seenSystemPrompt = body.systemInstruction?.parts?.[0]?.text ?? "";
          return Response.json({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        abstract:
                          "Chronic local dry gin intake triggers systemic oxidative stress through elevated lipid peroxidation and depleted antioxidant enzymes. This study evaluated the protective effect of Beta vulgaris (beetroot) extract in male Wistar rats over 56 days. Co-administration of beetroot significantly lowered malondialdehyde from 5.84 to 2.85 nmol/L and restored catalase and superoxide dismutase activities toward control levels, supporting beetroot as an effective dietary antioxidant intervention.",
                      }),
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 150, candidatesTokenCount: 90 },
          });
        },
      }
    );

    expect(seenUrl).toContain("gemini-4-neon");
    expect(seenSystemPrompt).toContain("180 to 260 words");
    expect(seenSystemPrompt).toContain("NEVER say 'Chapter 1 introduces...'");
    expect(seenSystemPrompt).toContain("NEVER spell out symbols or units in words");
    expect(abstract).toContain("malondialdehyde from 5.84 to 2.85 nmol/L");
    expect(abstract).not.toContain("Chapter 1");
    d1Ctx.close();
  });
});
