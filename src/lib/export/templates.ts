import type { HeadingColor, LineSpacing, PageSize } from "@/db/schema";
import type { CoverDetails, FrontMatterToggles } from "@/lib/wizard/schema";
import { parseMarkdownToBlocks } from "@/lib/writing/editor-blocks";
import type { ResolvedExportFigureAsset } from "./figure-assets";
import {
  computeControlledFigureDimensions,
  formatFigureAttributionForDisplay,
} from "./figure-layout";
import {
  headingColorHex,
  headingSizePt,
  type HeadingLevel,
  PRINT_HEADING_MARGIN_PT,
} from "./heading-style";
import { keepWordsTogether } from "./keep-together";
import { getPageSizeSpec } from "./page-sizes";
import { formatUnitHeading } from "@/lib/outline/structures";
import { buildUniversityCoverLayout, extractFiguresAndTablesFromChapters } from "./front-matter";

export type ExportCoverDetails = Pick<
  CoverDetails,
  "authorName" | "institution" | "department" | "supervisor" | "submissionDate"
> &
  Partial<Pick<CoverDetails, "matricNumber" | "faculty" | "degreeStatement">>;

export interface ExportFormattingSettings {
  font: string;
  fontSizePt: number;
  lineSpacing: LineSpacing;
  marginsMm: number;
  pageSize?: PageSize;
  pageNumbering: boolean;
  /** Colour of chapter titles and section headings. Defaults to black. */
  headingColor?: HeadingColor;
  frontMatter: FrontMatterToggles;
  cover: ExportCoverDetails;
}

export interface ExportChapterContent {
  number: number;
  title: string;
  markdown: string;
}

export interface TocEntry {
  label: string;
  title: string;
  pageNumber: number;
}

export interface ThesisExportDocument {
  projectTitle: string;
  workTypeLabel: string;
  level?: string | null;
  /** When false, renders continuous numbered paper sections (left-aligned H1, no forced page breaks between sections). Defaults to true. */
  useChapters?: boolean;
  abstractText?: string;
  formatting: ExportFormattingSettings;
  chapters: ExportChapterContent[];
  bibliographyEntries: string[];
  appendicesMarkdown?: string;
  resolvedFigures?: Record<string, ResolvedExportFigureAsset>;
}

export function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function lineHeightCss(spacing: LineSpacing): string {
  if (spacing === "single") return "1.15";
  if (spacing === "one_half") return "1.5";
  return "2.0";
}

function formatInlineMarkdown(raw: string): string {
  const escaped = escapeHtml(keepWordsTogether(raw));
  return escaped
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

export function markdownToPrintHtml(
  markdown: string,
  resolvedFigures?: Record<string, ResolvedExportFigureAsset>
): string {
  const blocks = parseMarkdownToBlocks(markdown);
  const htmlParts: string[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case "page_break": {
        htmlParts.push('<div class="page-break"></div>');
        break;
      }
      case "heading": {
        const tag =
          block.level === 1 ? "h1" : block.level === 2 ? "h2" : block.level === 3 ? "h3" : "h4";
        htmlParts.push(`<${tag}>${formatInlineMarkdown(block.text)}</${tag}>`);
        break;
      }
      case "paragraph": {
        htmlParts.push(
          block.text.trim().length === 0
            ? '<p class="blank-line">&nbsp;</p>'
            : `<p>${formatInlineMarkdown(block.text)}</p>`
        );
        break;
      }
      case "blockquote": {
        htmlParts.push(`<blockquote>${formatInlineMarkdown(block.text)}</blockquote>`);
        break;
      }
      case "bullet_list": {
        htmlParts.push(
          "<ul>" +
            block.items.map((item) => `<li>${formatInlineMarkdown(item)}</li>`).join("") +
            "</ul>"
        );
        break;
      }
      case "ordered_list": {
        htmlParts.push(
          "<ol>" +
            block.items.map((item) => `<li>${formatInlineMarkdown(item)}</li>`).join("") +
            "</ol>"
        );
        break;
      }
      case "table": {
        const rows = block.raw
          .split(/\r?\n/)
          .map((line) =>
            line
              .trim()
              .slice(1, -1)
              .split("|")
              .map((c) => c.trim())
          )
          .filter((r) => r.length > 0);
        if (rows.length === 0) break;
        const header = rows[0]!;
        const body = rows
          .slice(1)
          .filter((r) => !r.every((cell) => /^:?-{2,}:?$/.test(cell.trim())));
        htmlParts.push(
          "<table><thead><tr>" +
            header.map((c) => `<th>${formatInlineMarkdown(c)}</th>`).join("") +
            "</tr></thead><tbody>" +
            body
              .map(
                (r) =>
                  "<tr>" + r.map((c) => `<td>${formatInlineMarkdown(c)}</td>`).join("") + "</tr>"
              )
              .join("") +
            "</tbody></table>"
        );
        break;
      }
      case "figure": {
        const asset = resolvedFigures?.[block.figure.url];
        const captionHtml = `<div class="figure-caption">${formatInlineMarkdown(block.figure.caption)}</div>`;
        const cleanAttr = formatFigureAttributionForDisplay(
          block.figure.attribution,
          block.figure.sourceUrl
        ).displayText;
        const attrHtml = cleanAttr
          ? `<div class="figure-attribution">${escapeHtml(cleanAttr)}</div>`
          : "";

        // Never hot-link an external image into the PDF renderer: if the figure could not be
        // fetched and embedded, a remote <img> can hang the renderer until it times out and
        // fails the whole export. Degrade to caption + attribution instead.
        if (!asset) {
          htmlParts.push(
            `<figure class="academic-figure"><figcaption>${captionHtml}${attrHtml}</figcaption></figure>`
          );
          break;
        }

        const natW = asset.naturalWidth ?? block.figure.width;
        const natH = asset.naturalHeight ?? block.figure.height;
        const dims = computeControlledFigureDimensions(natW, natH, {
          maxWidthPx: 560,
          maxHeightPx: 370,
        });

        htmlParts.push(
          `<figure class="academic-figure">` +
            `<img src="${asset.dataUrl}" alt="${escapeHtml(block.figure.alt)}" width="${dims.widthPx}" height="${dims.heightPx}" style="width:${dims.widthPx}px;max-width:100%;height:auto;max-height:105mm;" />` +
            `<figcaption>${captionHtml}${attrHtml}</figcaption>` +
            `</figure>`
        );
        break;
      }
    }
  }

  return htmlParts.join("\n");
}

/**
 * Heading rules for the PDF. Spacing is the original print layout; the chapter title is centred,
 * sizes follow the body size (unchanged at 12pt) and colour is the user's choice. A heading is
 * never left as the last line of a page: it moves to the next page with its text.
 */
function buildHeadingCss(fmt: ExportFormattingSettings, useChapters = true): string {
  const rule = (level: HeadingLevel) => {
    const { before, after } = PRINT_HEADING_MARGIN_PT[level];
    const align = level === 1 ? (useChapters ? " text-align: center;" : " text-align: left;") : "";
    return `h${level} { font-size: ${headingSizePt(level, fmt.fontSizePt)}pt; font-weight: 700; margin: ${before}pt 0 ${after}pt 0;${align} }`;
  };
  const color = fmt.headingColor === "blue" ? ` color: #${headingColorHex("blue")};` : "";
  return [
    `h1, h2, h3, h4 {${color} break-after: avoid; page-break-after: avoid; break-inside: avoid; }`,
    rule(1),
    rule(2),
    rule(3),
    rule(4),
    "section.page-break h1, section.front-matter-section h1 { text-align: center; }",
    "article.paper-section { margin-top: 20pt; }",
  ].join("\n    ");
}

function buildPrintCss(fmt: ExportFormattingSettings, useChapters = true): string {
  const safeFont = escapeHtml(fmt.font);
  const pageSpec = getPageSizeSpec(fmt.pageSize);
  const pageHeightMm = fmt.pageSize === "letter" ? 279 : 297;
  // Exact printable cover height with a 2mm safety buffer so the cover spans the full page
  // from top margin to bottom margin without ever spilling onto Page 2.
  const coverBoxHeightMm = Math.max(175, pageHeightMm - fmt.marginsMm * 2 - 2);
  return `
    @page {
      size: ${pageSpec.cssPageSize};
      margin: ${fmt.marginsMm}mm;
    }
    body {
      font-family: "${safeFont}", Georgia, "Times New Roman", serif;
      font-size: ${fmt.fontSizePt}pt;
      line-height: ${lineHeightCss(fmt.lineSpacing)};
      color: #111111;
      margin: 0;
    }
    .page-break { page-break-before: always; break-before: page; }
    figure.academic-figure {
      margin: 16pt auto;
      text-align: center;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    figure.academic-figure img {
      display: block;
      margin: 0 auto;
      max-width: 100%;
      max-height: 105mm;
      width: auto;
      height: auto;
      object-fit: contain;
    }
    figure.academic-figure figcaption {
      margin-top: 6pt;
      text-align: center;
    }
    figure.academic-figure .figure-caption {
      font-size: 10pt;
      color: #111111;
      line-height: 1.4;
    }
    figure.academic-figure .figure-attribution {
      margin-top: 2pt;
      font-size: 8pt;
      color: #555555;
      line-height: 1.35;
      word-break: break-word;
    }
    .cover-page {
      box-sizing: border-box;
      height: ${coverBoxHeightMm}mm;
      max-height: ${coverBoxHeightMm}mm;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      align-items: center;
      text-align: center;
      padding: 4mm 6mm;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .cover-title {
      font-size: 17pt;
      font-weight: 700;
      line-height: 1.35;
      text-transform: uppercase;
      max-width: 96%;
    }
    .cover-by {
      font-size: 11pt;
      font-weight: 600;
      letter-spacing: 0.08em;
      margin-bottom: 4pt;
    }
    .cover-author {
      font-size: 13pt;
      font-weight: 700;
      text-transform: uppercase;
    }
    .cover-matric {
      font-size: 11.5pt;
      font-weight: 600;
      margin-top: 2pt;
    }
    .cover-statement {
      font-size: 11.5pt;
      line-height: 1.65;
      max-width: 90%;
    }
    .cover-meta { font-size: 11.5pt; line-height: 1.65; }
    .cover-institution { font-size: 12.5pt; font-weight: 700; text-transform: uppercase; }
    .cover-date { font-size: 12pt; font-weight: 600; margin-top: 4pt; text-transform: uppercase; }
    ${buildHeadingCss(fmt, useChapters)}
    p { margin: 0 0 10pt 0; text-align: left; }
    p.blank-line { margin: 0 0 10pt 0; min-height: 1em; }
    blockquote {
      margin: 10pt 0 10pt 16pt;
      padding-left: 10pt;
      border-left: 2pt solid #555555;
      font-size: ${Math.max(10, fmt.fontSizePt - 1)}pt;
    }
    ul, ol { margin: 0 0 10pt 18pt; padding: 0; }
    li { margin-bottom: 4pt; }
    table { width: 100%; border-collapse: collapse; margin: 12pt 0; font-size: 10pt; line-height: 1.35; }
    th, td { border: 0.75pt solid #444444; padding: 5pt 7pt; text-align: left; }
    th { background: #f2f2f2; font-weight: 700; }
    .toc-row { display: flex; justify-content: space-between; gap: 12pt; border-bottom: 0.5pt dotted #888888; padding: 4pt 0; }
    .toc-subhead { font-size: 12pt; font-weight: 700; margin: 14pt 0 6pt 0; text-align: left; }
    .ref-item { padding-left: 12mm; text-indent: -12mm; margin-bottom: 8pt; overflow-wrap: anywhere; }
    /* Long links and identifiers wrap inside the margins instead of running off the page. */
    p, li, td, th, blockquote { overflow-wrap: break-word; }
  `;
}

export function buildFrontMatterHtml(doc: ThesisExportDocument, tocEntries: TocEntry[]): string {
  const fm = doc.formatting.frontMatter;
  const cover = doc.formatting.cover;
  const blocks: string[] = [];

  if (fm.coverPage) {
    const layout = buildUniversityCoverLayout(doc);
    blocks.push(`<section class="cover-page">
      <div class="cover-title">${escapeHtml(layout.titleUpper)}</div>
      <div class="cover-meta">
        <div class="cover-by">BY</div>
        <div class="cover-author">${escapeHtml(layout.authorName)}</div>
        ${layout.matricNumber ? `<div class="cover-matric">${escapeHtml(layout.matricNumber)}</div>` : ""}
      </div>
      <div class="cover-statement">
        <div>${escapeHtml(layout.submissionStatement)}</div>
      </div>
      <div class="cover-meta">
        ${layout.departmentLine ? `<div>${escapeHtml(layout.departmentLine)}</div>` : ""}
        ${layout.facultyLine ? `<div>${escapeHtml(layout.facultyLine)}</div>` : ""}
        <div class="cover-institution">${escapeHtml(layout.institutionLine)}</div>
      </div>
      <div class="cover-meta">
        ${layout.supervisorLine ? `<div>${escapeHtml(layout.supervisorLine)}</div>` : ""}
        <div class="cover-date">${escapeHtml(layout.submissionDate)}</div>
      </div>
    </section>`);
  }

  const useChapters = doc.useChapters ?? true;

  if (fm.certification) {
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Certification / Declaration</h1>
      <p>I declare that this ${escapeHtml(doc.workTypeLabel.toLowerCase())} titled "${escapeHtml(doc.projectTitle)}" was prepared and verified by ${escapeHtml(cover.authorName || "[Author Name]")}${cover.matricNumber?.trim() ? ` (${escapeHtml(cover.matricNumber.trim())})` : ""} in accordance with departmental guidelines.</p>
      <p style="margin-top: 28pt;">Signature: ____________________________ &nbsp;&nbsp; Date: ________________</p>
    </section>`);
  }

  if (fm.dedication) {
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Dedication</h1>
      <p>[Add your personal dedication here.]</p>
    </section>`);
  }

  if (fm.acknowledgements) {
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Acknowledgements</h1>
      <p>Grateful acknowledgement is extended to ${escapeHtml(cover.supervisor || "my supervisor")}, faculty mentors, and all researchers whose verified works informed this study.</p>
    </section>`);
  }

  if (fm.preface) {
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Preface</h1>
      <p>This work examines ${escapeHtml(doc.projectTitle)} through evidence-bound synthesis of verified academic and institutional records.</p>
    </section>`);
  }

  if (fm.abstract) {
    const abstractBody =
      doc.abstractText?.trim() ||
      `This ${doc.workTypeLabel.toLowerCase()} investigates ${doc.projectTitle} using verified academic literature and structured ${useChapters ? "chapter" : "section"} analysis.`;
    const abstractParas = abstractBody
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => `<p>${escapeHtml(p)}</p>`)
      .join("\n");
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Abstract</h1>
      ${abstractParas}
    </section>`);
  }

  if (fm.tableOfContents) {
    const rows = tocEntries
      .map(
        (entry) =>
          `<div class="toc-row"><span><strong>${escapeHtml(entry.label)}</strong> ${escapeHtml(entry.title)}</span><span>${entry.pageNumber}</span></div>`
      )
      .join("\n");
    blocks.push(`<section class="page-break front-matter-section">
      <h1>Table of Contents</h1>
      ${rows}
    </section>`);
  }

  if (fm.listOfFiguresAndTables) {
    const extracted = extractFiguresAndTablesFromChapters(doc.chapters, useChapters);
    const listParts: string[] = [];
    if (extracted.tables.length > 0) {
      listParts.push('<div class="toc-subhead">List of Tables</div>');
      for (const t of extracted.tables) {
        listParts.push(
          `<div class="toc-row"><span><strong>${escapeHtml(t.label)}:</strong> ${escapeHtml(t.title)}</span><span>${escapeHtml(t.chapterLabel)}</span></div>`
        );
      }
    }
    if (extracted.figures.length > 0) {
      listParts.push('<div class="toc-subhead">List of Figures</div>');
      for (const f of extracted.figures) {
        listParts.push(
          `<div class="toc-row"><span><strong>${escapeHtml(f.label)}:</strong> ${escapeHtml(f.title)}</span><span>${escapeHtml(f.chapterLabel)}</span></div>`
        );
      }
    }
    if (listParts.length === 0) {
      listParts.push(
        `<p>No numbered tables or figures were recorded in the exported ${useChapters ? "chapters" : "sections"}.</p>`
      );
    }
    blocks.push(`<section class="page-break front-matter-section">
      <h1>List of Figures and Tables</h1>
      ${listParts.join("\n")}
    </section>`);
  }

  if (blocks.length === 0) return "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(doc.projectTitle)} | Front Matter</title>
    <style>${buildPrintCss(doc.formatting, useChapters)}</style>
  </head>
  <body>${blocks.join("\n")}</body>
</html>`;
}

export function buildChapterHtmlDocument(
  chapter: ExportChapterContent,
  formatting: ExportFormattingSettings,
  resolvedFigures?: Record<string, ResolvedExportFigureAsset>,
  useChapters = true
): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(formatUnitHeading(chapter.number, chapter.title, useChapters))}</title>
    <style>${buildPrintCss(formatting, useChapters)}</style>
  </head>
  <body>
    <article>${markdownToPrintHtml(chapter.markdown, resolvedFigures)}</article>
  </body>
</html>`;
}

export function buildReferencesHtmlDocument(
  bibliographyEntries: string[],
  formatting: ExportFormattingSettings,
  appendicesMarkdown?: string
): string {
  const refItems = bibliographyEntries
    .map((entry) => `<p class="ref-item">${escapeHtml(keepWordsTogether(entry))}</p>`)
    .join("\n");

  const appendixBlock =
    formatting.frontMatter.appendices && appendicesMarkdown?.trim()
      ? `<section class="page-break front-matter-section"><h1>Appendices</h1>${markdownToPrintHtml(appendicesMarkdown)}</section>`
      : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>References</title>
    <style>${buildPrintCss(formatting, true)}</style>
  </head>
  <body>
    <section class="front-matter-section">
      <h1>References</h1>
      ${refItems || "<p>No cited references recorded yet.</p>"}
    </section>
    ${appendixBlock}
  </body>
</html>`;
}

/**
 * Builds a single self-contained HTML print document containing all target chapters or paper sections
 * and optional References/Appendices. Chaptered manuscripts break onto a new page per chapter,
 * while continuous non-chapter papers flow seamlessly across numbered sections.
 */
export function buildCombinedBodyHtmlDocument(
  doc: ThesisExportDocument,
  options: { includeReferences?: boolean } = {}
): string {
  const includeReferences = options.includeReferences ?? true;
  const useChapters = doc.useChapters ?? true;
  const sectionsHtml: string[] = [];

  doc.chapters.forEach((ch, idx) => {
    const classAttr =
      idx > 0 ? (useChapters ? ' class="page-break"' : ' class="paper-section"') : "";
    sectionsHtml.push(
      `<article${classAttr}>${markdownToPrintHtml(ch.markdown, doc.resolvedFigures)}</article>`
    );
  });

  if (includeReferences && doc.bibliographyEntries.length > 0) {
    const refItems = doc.bibliographyEntries
      .map((entry) => `<p class="ref-item">${escapeHtml(keepWordsTogether(entry))}</p>`)
      .join("\n");
    sectionsHtml.push(`<section class="page-break"><h1>References</h1>${refItems}</section>`);

    if (doc.formatting.frontMatter.appendices && doc.appendicesMarkdown?.trim()) {
      sectionsHtml.push(
        `<section class="page-break"><h1>Appendices</h1>${markdownToPrintHtml(doc.appendicesMarkdown)}</section>`
      );
    }
  }

  const title =
    doc.chapters.length === 1
      ? formatUnitHeading(doc.chapters[0]!.number, doc.chapters[0]!.title, useChapters)
      : doc.projectTitle;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escapeHtml(title)}</title>
    <style>${buildPrintCss(doc.formatting, useChapters)}</style>
  </head>
  <body>
    ${sectionsHtml.join("\n")}
  </body>
</html>`;
}
