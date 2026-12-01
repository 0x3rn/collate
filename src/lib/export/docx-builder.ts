import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  HeadingLevel,
  HeightRule,
  ImageRun,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  VerticalAlign,
  WidthType,
} from "docx";
import { parseMarkdownToBlocks } from "@/lib/writing/editor-blocks";
import type { ResolvedExportFigureAsset } from "./figure-assets";
import {
  computeControlledFigureDimensions,
  formatFigureAttributionForDisplay,
} from "./figure-layout";
import {
  headingColorHex,
  headingSizePt,
  type HeadingLevel as ExportHeadingLevel,
  wordHeadingSpacingTwips,
} from "./heading-style";
import { keepWordsTogether } from "./keep-together";
import {
  buildUniversityCoverLayout,
  extractDocxTocEntries,
  extractFiguresAndTablesFromChapters,
} from "./front-matter";
import { getPageSizeSpec } from "./page-sizes";
import type { ThesisExportDocument } from "./templates";

function lineSpacingTwips(spacing: ThesisExportDocument["formatting"]["lineSpacing"]): number {
  if (spacing === "single") return 240;
  if (spacing === "one_half") return 360;
  return 480;
}

function parseInlineMarkdownRuns(
  raw: string,
  font: string,
  sizeHalfPt: number,
  baseBold = false
): TextRun[] {
  raw = keepWordsTogether(raw.replace(/`([^`]+)`/g, "$1"));
  const segments = raw.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/g).filter((s) => s.length > 0);
  if (segments.length === 0) {
    return [new TextRun({ text: raw, font, size: sizeHalfPt, bold: baseBold })];
  }
  return segments.map((seg) => {
    if (seg.startsWith("**") && seg.endsWith("**") && seg.length > 4) {
      return new TextRun({ text: seg.slice(2, -2), font, size: sizeHalfPt, bold: true });
    }
    if (seg.startsWith("*") && seg.endsWith("*") && seg.length > 2) {
      return new TextRun({
        text: seg.slice(1, -1),
        font,
        size: sizeHalfPt,
        bold: baseBold,
        italics: true,
      });
    }
    return new TextRun({ text: seg, font, size: sizeHalfPt, bold: baseBold });
  });
}

const WORD_HEADING_LEVELS = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
} as const;

interface HeadingLayout {
  font: string;
  bodySizePt: number;
  lineSpacing: ThesisExportDocument["formatting"]["lineSpacing"];
}

/** Chapter titles are centred; numbered paper sections are left-aligned. Every heading stays with the text after it. */
function headingParagraph(
  level: ExportHeadingLevel,
  text: string,
  layout: HeadingLayout,
  centerLevel1 = true
) {
  const spacing = wordHeadingSpacingTwips(level, layout.bodySizePt, layout.lineSpacing);
  return new Paragraph({
    heading: WORD_HEADING_LEVELS[level],
    ...(level === 1 && centerLevel1 ? { alignment: AlignmentType.CENTER } : {}),
    keepNext: true,
    keepLines: true,
    spacing,
    children: parseInlineMarkdownRuns(
      text,
      layout.font,
      headingSizePt(level, layout.bodySizePt) * 2,
      true
    ),
  });
}

function markdownToDocxBlocks(
  markdown: string,
  font: string,
  sizeHalfPt: number,
  lineTwips: number,
  heading: HeadingLayout,
  resolvedFigures?: Record<string, ResolvedExportFigureAsset>,
  useChapters = true
): Array<Paragraph | Table> {
  const parsedBlocks = parseMarkdownToBlocks(markdown);
  const blocks: Array<Paragraph | Table> = [];

  for (const block of parsedBlocks) {
    switch (block.type) {
      case "page_break": {
        blocks.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      }
      case "heading": {
        const level = Math.min(4, Math.max(1, block.level)) as ExportHeadingLevel;
        blocks.push(headingParagraph(level, block.text, heading, useChapters));
        break;
      }
      case "paragraph": {
        blocks.push(
          new Paragraph({
            spacing: { after: 140, line: lineTwips },
            children:
              block.text.trim().length === 0
                ? [new TextRun({ text: "", font, size: sizeHalfPt })]
                : parseInlineMarkdownRuns(block.text, font, sizeHalfPt),
          })
        );
        break;
      }
      case "blockquote": {
        blocks.push(
          new Paragraph({
            indent: { left: 720 },
            spacing: { after: 140, line: lineTwips },
            children: parseInlineMarkdownRuns(block.text, font, sizeHalfPt),
          })
        );
        break;
      }
      case "bullet_list": {
        for (const item of block.items) {
          blocks.push(
            new Paragraph({
              bullet: { level: 0 },
              spacing: { after: 100, line: lineTwips },
              children: parseInlineMarkdownRuns(item, font, sizeHalfPt),
            })
          );
        }
        break;
      }
      case "ordered_list": {
        block.items.forEach((item, idx) => {
          blocks.push(
            new Paragraph({
              indent: { left: 720, hanging: 360 },
              spacing: { after: 100, line: lineTwips },
              children: [
                new TextRun({ text: `${idx + 1}. `, font, size: sizeHalfPt }),
                ...parseInlineMarkdownRuns(item, font, sizeHalfPt),
              ],
            })
          );
        });
        break;
      }
      case "table": {
        const tableRows = block.raw
          .split(/\r?\n/)
          .map((line) =>
            line
              .trim()
              .slice(1, -1)
              .split("|")
              .map((c) => c.trim())
          )
          .filter((r) => !r.every((cell) => /^:?-{2,}:?$/.test(cell.trim())));

        if (tableRows.length > 0) {
          blocks.push(
            new Table({
              width: { size: 100, type: WidthType.PERCENTAGE },
              rows: tableRows.map(
                (row, rowIdx) =>
                  new TableRow({
                    children: row.map(
                      (cell) =>
                        new TableCell({
                          children: [
                            new Paragraph({
                              children: parseInlineMarkdownRuns(
                                cell,
                                font,
                                Math.max(18, sizeHalfPt - 2),
                                rowIdx === 0
                              ),
                            }),
                          ],
                        })
                    ),
                  })
              ),
            })
          );
        }
        break;
      }
      case "figure": {
        const asset = resolvedFigures?.[block.figure.url];
        const natW = asset?.naturalWidth ?? block.figure.width;
        const natH = asset?.naturalHeight ?? block.figure.height;
        const dims = computeControlledFigureDimensions(natW, natH, {
          maxWidthPx: 540,
          maxHeightPx: 360,
        });

        if (asset) {
          blocks.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              keepNext: true,
              spacing: { before: 220, after: 100 },
              children: [
                new ImageRun({
                  type: asset.docxType,
                  data: asset.bytes,
                  transformation: {
                    width: dims.widthPx,
                    height: dims.heightPx,
                  },
                  altText: {
                    name: block.figure.alt.slice(0, 100),
                    title: block.figure.caption.slice(0, 140),
                    description: block.figure.alt.slice(0, 200),
                  },
                }),
              ],
            })
          );
        }

        const cleanAttr = formatFigureAttributionForDisplay(
          block.figure.attribution,
          block.figure.sourceUrl
        ).displayText;

        blocks.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            keepNext: Boolean(cleanAttr),
            spacing: { before: asset ? 40 : 180, after: cleanAttr ? 40 : 180 },
            children: parseInlineMarkdownRuns(block.figure.caption, font, 20),
          })
        );

        if (cleanAttr) {
          blocks.push(
            new Paragraph({
              alignment: AlignmentType.CENTER,
              spacing: { after: 180 },
              children: [
                new TextRun({
                  text: cleanAttr,
                  font,
                  size: 16, // 8pt fine print
                  color: "555555",
                }),
              ],
            })
          );
        }
        break;
      }
    }
  }

  return blocks;
}

export async function buildThesisDocx(
  doc: ThesisExportDocument,
  options: { includeFrontMatter?: boolean; includeReferences?: boolean } = {}
): Promise<Uint8Array> {
  const includeFrontMatter = options.includeFrontMatter ?? true;
  const includeReferences = options.includeReferences ?? true;

  const font = doc.formatting.font;
  const sizeHalfPt = doc.formatting.fontSizePt * 2;
  const lineTwips = lineSpacingTwips(doc.formatting.lineSpacing);
  const marginTwips = Math.round(doc.formatting.marginsMm * 56.6929);
  const headingLayout: HeadingLayout = {
    font,
    bodySizePt: doc.formatting.fontSizePt,
    lineSpacing: doc.formatting.lineSpacing,
  };
  // Replaces Word's built-in (blue) heading styles so headings use the user's chosen colour.
  const headingStyle = {
    run: { color: headingColorHex(doc.formatting.headingColor), font, bold: true },
  };

  const pageSpec = getPageSizeSpec(doc.formatting.pageSize);
  const children: Array<Paragraph | Table> = [];
  const fm = doc.formatting.frontMatter;
  const cover = doc.formatting.cover;
  const useChapters = doc.useChapters ?? true;

  if (includeFrontMatter && fm.coverPage) {
    const layout = buildUniversityCoverLayout(doc);
    // Distribute the 5 formal university cover blocks evenly across the full printable page height
    // (top margin to bottom margin) using a borderless full-page layout table so Word, LibreOffice,
    // and Google Docs never leave awkward blank space underneath the title page.
    const usableHeightTwips = Math.max(9600, pageSpec.docxHeightTwips - marginTwips * 2 - 640);
    const noBorder = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" } as const;
    const invisibleCellBorders = {
      top: noBorder,
      bottom: noBorder,
      left: noBorder,
      right: noBorder,
    };

    const makeCoverRow = (
      ratio: number,
      verticalAlign:
        typeof VerticalAlign.TOP | typeof VerticalAlign.CENTER | typeof VerticalAlign.BOTTOM,
      paragraphs: Paragraph[]
    ) =>
      new TableRow({
        cantSplit: true,
        height: {
          value: Math.round(usableHeightTwips * ratio),
          rule: HeightRule.ATLEAST,
        },
        children: [
          new TableCell({
            width: { size: 100, type: WidthType.PERCENTAGE },
            verticalAlign,
            borders: invisibleCellBorders,
            margins: { top: 60, bottom: 60, left: 120, right: 120 },
            children: paragraphs,
          }),
        ],
      });

    const titleParagraphs = [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 80, after: 80, line: 340 },
        children: [
          new TextRun({
            text: layout.titleUpper,
            bold: true,
            font,
            size: sizeHalfPt + 8,
          }),
        ],
      }),
    ];

    const authorParagraphs: Paragraph[] = [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 140 },
        children: [
          new TextRun({
            text: "BY",
            bold: true,
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: layout.matricNumber ? 100 : 0 },
        children: [
          new TextRun({
            text: layout.authorName.toUpperCase(),
            bold: true,
            font,
            size: sizeHalfPt + 2,
          }),
        ],
      }),
    ];
    if (layout.matricNumber) {
      authorParagraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 0 },
          children: [
            new TextRun({
              text: layout.matricNumber,
              bold: true,
              font,
              size: sizeHalfPt,
            }),
          ],
        })
      );
    }

    const statementParagraphs = [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { line: 360 },
        children: [
          new TextRun({
            text: layout.submissionStatement,
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
    ];

    const institutionParagraphs: Paragraph[] = [];
    if (layout.departmentLine) {
      institutionParagraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 100 },
          children: [new TextRun({ text: layout.departmentLine, font, size: sizeHalfPt })],
        })
      );
    }
    if (layout.facultyLine) {
      institutionParagraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 100 },
          children: [new TextRun({ text: layout.facultyLine, font, size: sizeHalfPt })],
        })
      );
    }
    institutionParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 0 },
        children: [
          new TextRun({
            text: layout.institutionLine.toUpperCase(),
            bold: true,
            font,
            size: sizeHalfPt + 2,
          }),
        ],
      })
    );

    const footerParagraphs: Paragraph[] = [];
    if (layout.supervisorLine) {
      footerParagraphs.push(
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 180 },
          children: [new TextRun({ text: layout.supervisorLine, font, size: sizeHalfPt })],
        })
      );
    }
    footerParagraphs.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 0 },
        children: [
          new TextRun({
            text: layout.submissionDate.toUpperCase(),
            bold: true,
            font,
            size: sizeHalfPt,
          }),
        ],
      })
    );

    children.push(
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: {
          top: noBorder,
          bottom: noBorder,
          left: noBorder,
          right: noBorder,
          insideHorizontal: noBorder,
          insideVertical: noBorder,
        },
        rows: [
          makeCoverRow(0.24, VerticalAlign.TOP, titleParagraphs),
          makeCoverRow(0.18, VerticalAlign.CENTER, authorParagraphs),
          makeCoverRow(0.24, VerticalAlign.CENTER, statementParagraphs),
          makeCoverRow(0.18, VerticalAlign.CENTER, institutionParagraphs),
          makeCoverRow(0.16, VerticalAlign.BOTTOM, footerParagraphs),
        ],
      }),
      new Paragraph({
        spacing: { before: 0, after: 0, line: 20 },
        children: [new PageBreak()],
      })
    );
  }

  if (includeFrontMatter && fm.certification) {
    children.push(
      headingParagraph(1, "Certification / Declaration", headingLayout),
      new Paragraph({
        spacing: { after: 240, line: lineTwips },
        children: [
          new TextRun({
            text: `I declare that this ${doc.workTypeLabel.toLowerCase()} titled "${doc.projectTitle}" was prepared and verified by ${cover.authorName || "[Author Name]"}${cover.matricNumber?.trim() ? ` (${cover.matricNumber.trim()})` : ""} in accordance with departmental guidelines.`,
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({
        spacing: { before: 480, after: 200 },
        children: [
          new TextRun({
            text: "Signature: ____________________________     Date: ________________",
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.dedication) {
    children.push(
      headingParagraph(1, "Dedication", headingLayout),
      new Paragraph({
        spacing: { after: 200, line: lineTwips },
        children: [
          new TextRun({
            text: "[Add your personal dedication here.]",
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.acknowledgements) {
    children.push(
      headingParagraph(1, "Acknowledgements", headingLayout),
      new Paragraph({
        spacing: { after: 200, line: lineTwips },
        children: [
          new TextRun({
            text: `Grateful acknowledgement is extended to ${cover.supervisor || "my supervisor"}, faculty mentors, and all researchers whose verified works informed this study.`,
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.preface) {
    children.push(
      headingParagraph(1, "Preface", headingLayout),
      new Paragraph({
        spacing: { after: 200, line: lineTwips },
        children: [
          new TextRun({
            text: `This work examines ${doc.projectTitle} through evidence-bound synthesis of verified academic and institutional records.`,
            font,
            size: sizeHalfPt,
          }),
        ],
      }),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.abstract) {
    const abstractBody =
      doc.abstractText?.trim() ||
      `This ${doc.workTypeLabel.toLowerCase()} investigates ${doc.projectTitle} using verified academic literature and structured ${useChapters ? "chapter" : "section"} analysis.`;
    const abstractParas = abstractBody
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);

    children.push(
      headingParagraph(1, "Abstract", headingLayout),
      ...abstractParas.map(
        (paraText) =>
          new Paragraph({
            spacing: { after: 200, line: lineTwips },
            children: [new TextRun({ text: paraText, font, size: sizeHalfPt })],
          })
      ),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.tableOfContents) {
    const tocEntries = extractDocxTocEntries(
      doc.chapters,
      useChapters,
      includeReferences && doc.bibliographyEntries.length > 0
    );
    children.push(
      headingParagraph(1, "Table of Contents", headingLayout),
      ...tocEntries.map(
        (entry) =>
          new Paragraph({
            indent: entry.level === 2 ? { left: 480 } : undefined,
            spacing: { after: entry.level === 1 ? 120 : 80, line: 300 },
            children: [
              ...(entry.label
                ? [
                    new TextRun({
                      text: `${entry.label}: `,
                      bold: true,
                      font,
                      size: sizeHalfPt,
                    }),
                  ]
                : []),
              new TextRun({
                text: entry.title,
                bold: entry.level === 1,
                font,
                size: entry.level === 1 ? sizeHalfPt : Math.max(18, sizeHalfPt - 2),
              }),
            ],
          })
      ),
      new Paragraph({ children: [new PageBreak()] })
    );
  }

  if (includeFrontMatter && fm.listOfFiguresAndTables) {
    const extracted = extractFiguresAndTablesFromChapters(doc.chapters, useChapters);
    children.push(headingParagraph(1, "List of Figures and Tables", headingLayout));

    if (extracted.tables.length > 0) {
      children.push(
        new Paragraph({
          spacing: { before: 160, after: 100 },
          children: [new TextRun({ text: "List of Tables", bold: true, font, size: sizeHalfPt })],
        }),
        ...extracted.tables.map(
          (t) =>
            new Paragraph({
              spacing: { after: 100, line: 300 },
              children: [
                new TextRun({ text: `${t.label}: `, bold: true, font, size: sizeHalfPt }),
                new TextRun({ text: `${t.title} (${t.chapterLabel})`, font, size: sizeHalfPt }),
              ],
            })
        )
      );
    }

    if (extracted.figures.length > 0) {
      children.push(
        new Paragraph({
          spacing: { before: 180, after: 100 },
          children: [new TextRun({ text: "List of Figures", bold: true, font, size: sizeHalfPt })],
        }),
        ...extracted.figures.map(
          (f) =>
            new Paragraph({
              spacing: { after: 100, line: 300 },
              children: [
                new TextRun({ text: `${f.label}: `, bold: true, font, size: sizeHalfPt }),
                new TextRun({ text: `${f.title} (${f.chapterLabel})`, font, size: sizeHalfPt }),
              ],
            })
        )
      );
    }

    if (extracted.tables.length === 0 && extracted.figures.length === 0) {
      children.push(
        new Paragraph({
          spacing: { after: 160, line: lineTwips },
          children: [
            new TextRun({
              text: `No numbered tables or figures were recorded in the exported ${useChapters ? "chapters" : "sections"}.`,
              font,
              size: sizeHalfPt,
            }),
          ],
        })
      );
    }

    children.push(new Paragraph({ children: [new PageBreak()] }));
  }

  doc.chapters.forEach((ch, idx) => {
    if (idx > 0 && useChapters) {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }
    children.push(
      ...markdownToDocxBlocks(
        ch.markdown,
        font,
        sizeHalfPt,
        lineTwips,
        headingLayout,
        doc.resolvedFigures,
        useChapters
      )
    );
  });

  if (includeReferences && doc.bibliographyEntries.length > 0) {
    children.push(
      new Paragraph({ children: [new PageBreak()] }),
      headingParagraph(1, "References", headingLayout),
      ...doc.bibliographyEntries.map(
        (entry) =>
          new Paragraph({
            spacing: { after: 140, line: lineTwips },
            indent: { left: 720, hanging: 720 },
            children: [new TextRun({ text: keepWordsTogether(entry), font, size: sizeHalfPt })],
          })
      )
    );

    if (fm.appendices && doc.appendicesMarkdown?.trim()) {
      children.push(
        new Paragraph({ children: [new PageBreak()] }),
        headingParagraph(1, "Appendices", headingLayout),
        ...markdownToDocxBlocks(
          doc.appendicesMarkdown,
          font,
          sizeHalfPt,
          lineTwips,
          headingLayout,
          doc.resolvedFigures,
          useChapters
        )
      );
    }
  }

  const wordDoc = new Document({
    styles: {
      default: {
        heading1: headingStyle,
        heading2: headingStyle,
        heading3: headingStyle,
        heading4: headingStyle,
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: pageSpec.docxWidthTwips,
              height: pageSpec.docxHeightTwips,
            },
            margin: {
              top: marginTwips,
              right: marginTwips,
              bottom: marginTwips,
              left: marginTwips,
            },
          },
        },
        footers: doc.formatting.pageNumbering
          ? {
              default: new Footer({
                children: [
                  new Paragraph({
                    alignment: AlignmentType.CENTER,
                    children: [new TextRun({ children: [PageNumber.CURRENT], font, size: 20 })],
                  }),
                ],
              }),
            }
          : undefined,
        children,
      },
    ],
  });

  return new Uint8Array(await Packer.toArrayBuffer(wordDoc));
}
