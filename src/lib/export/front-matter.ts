import { formatUnitHeading, formatUnitShortLabel } from "@/lib/outline/structures";
import { parseMarkdownToBlocks } from "@/lib/writing/editor-blocks";
import type { ExportChapterContent, ThesisExportDocument } from "./templates";

export interface FrontMatterListEntry {
  label: string;
  title: string;
  chapterLabel: string;
}

export interface ExtractedFrontMatterLists {
  tables: FrontMatterListEntry[];
  figures: FrontMatterListEntry[];
}

export interface UniversityCoverLayout {
  titleUpper: string;
  authorName: string;
  matricNumber: string;
  submissionStatement: string;
  departmentLine: string;
  facultyLine: string;
  institutionLine: string;
  supervisorLine: string;
  submissionDate: string;
}

function stripMarkdownWrappers(raw: string): string {
  return raw
    .replace(/^\*{1,3}|\*{1,3}$/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePrefixedLine(value: string, prefix: "Department of" | "Faculty of"): string {
  const clean = value.trim();
  if (!clean) return "";
  if (new RegExp(`^${prefix.replace(" ", "\\s+")}\\b`, "i").test(clean)) {
    return clean;
  }
  if (/^(?:school|college|institute|centre|center|division)\s+of\b/i.test(clean)) {
    return clean;
  }
  return `${prefix} ${clean}`;
}

/**
 * Formats a clean university-standard Title Page hierarchy used identically by PDF and DOCX exports:
 * Title (uppercase) -> BY -> Author & Matric -> Submission Statement -> Department/Faculty/Institution
 * -> Supervisor -> Date.
 */
export function buildUniversityCoverLayout(doc: ThesisExportDocument): UniversityCoverLayout {
  const cover = doc.formatting.cover;
  const authorName = cover.authorName?.trim() || "[Author Name]";
  const matricNumber = cover.matricNumber?.trim() || "";
  const institution = cover.institution?.trim() || "[Institution Name]";
  const department = cover.department?.trim() || "";
  const faculty = cover.faculty?.trim() || "";
  const supervisor = cover.supervisor?.trim() || "";
  const customDegree = cover.degreeStatement?.trim() || "";
  const submissionDate = cover.submissionDate?.trim() || String(new Date().getUTCFullYear());

  const departmentLine = department ? normalizePrefixedLine(department, "Department of") : "";
  const facultyLine = faculty ? normalizePrefixedLine(faculty, "Faculty of") : "";

  let submissionStatement: string;
  if (customDegree) {
    submissionStatement = customDegree;
  } else if (departmentLine && cover.institution?.trim()) {
    const deptAndFaculty = facultyLine ? `${departmentLine}, ${facultyLine}` : departmentLine;
    const levelSuffix = doc.level?.trim() ? ` (${doc.level.trim()})` : "";
    submissionStatement = `A ${doc.workTypeLabel} Submitted to the ${deptAndFaculty}, ${institution}${levelSuffix}`;
  } else {
    submissionStatement = `${doc.workTypeLabel}${doc.level?.trim() ? ` · ${doc.level.trim()}` : ""}`;
  }

  return {
    titleUpper: doc.projectTitle.trim().toUpperCase(),
    authorName,
    matricNumber,
    submissionStatement,
    departmentLine,
    facultyLine,
    institutionLine: institution,
    supervisorLine: supervisor ? `Supervisor: ${supervisor}` : "",
    submissionDate,
  };
}

/**
 * Extracts real Tables and Figures from rendered chapter Markdown so the List of Figures
 * and Tables in both PDF and DOCX displays actual entries rather than placeholder prose.
 */
export function extractFiguresAndTablesFromChapters(
  chapters: ExportChapterContent[],
  useChapters = true
): ExtractedFrontMatterLists {
  const tables: FrontMatterListEntry[] = [];
  const figures: FrontMatterListEntry[] = [];

  for (const ch of chapters) {
    const blocks = parseMarkdownToBlocks(ch.markdown);
    const chapterLabel = formatUnitShortLabel(ch.number, useChapters);
    let tableIdx = 0;
    let figIdx = 0;

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!;

      if (block.type === "table") {
        tableIdx++;
        let label = `Table ${ch.number}.${tableIdx}`;
        let title = "";

        const prev = i > 0 ? blocks[i - 1] : undefined;
        if (prev && prev.type === "paragraph") {
          const prevText = stripMarkdownWrappers(prev.text);
          const explicitTableMatch = prevText.match(
            /^(Table\s+[A-Za-z0-9.]+)\s*[:.\-\u2013\u2014]?\s*(.*)$/i
          );
          if (explicitTableMatch) {
            label = explicitTableMatch[1]!.replace(/^table\b/i, "Table");
            title = explicitTableMatch[2]?.trim() || prevText;
          } else if (/^Table\b/i.test(prevText) && prevText.length <= 220) {
            title = prevText.replace(/^Table\s*[:.\-\u2013\u2014]?\s*/i, "").trim();
          } else if (/^\*\*[^*]+\*\*$/.test(prev.text.trim()) && prevText.length <= 180) {
            title = prevText;
          }
        }

        if (!title) {
          // Derive a readable caption from the table's header cells
          const firstRow = block.raw.split(/\r?\n/)[0] ?? "";
          const headerCells = firstRow
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => stripMarkdownWrappers(c))
            .filter(Boolean)
            .slice(0, 3);
          title = headerCells.length > 0 ? `Summary of ${headerCells.join(", ")}` : ch.title;
        }

        tables.push({ label, title, chapterLabel });
      } else if (block.type === "figure") {
        figIdx++;
        const rawCaption = stripMarkdownWrappers(block.figure.caption || block.figure.alt || "");
        let label = `Figure ${ch.number}.${figIdx}`;
        let title = rawCaption || ch.title;
        const explicitFigMatch = rawCaption.match(
          /^(Figure\s+[A-Za-z0-9.]+|Fig\.?\s*[A-Za-z0-9.]+)\s*[:.\-\u2013\u2014]?\s*(.*)$/i
        );
        if (explicitFigMatch) {
          label = explicitFigMatch[1]!.replace(/^fig(?:ure)?\.?\s*/i, "Figure ");
          title = explicitFigMatch[2]?.trim() || rawCaption;
        }
        figures.push({ label, title, chapterLabel });
      }
    }
  }

  return { tables, figures };
}

export interface DocxTocLine {
  level: 1 | 2;
  label: string;
  title: string;
}

/**
 * Extracts chapter and major (##) section headings for the Word Table of Contents page.
 */
export function extractDocxTocEntries(
  chapters: ExportChapterContent[],
  useChapters = true,
  includeReferences = true
): DocxTocLine[] {
  const entries: DocxTocLine[] = [];
  for (const ch of chapters) {
    entries.push({
      level: 1,
      label: formatUnitShortLabel(ch.number, useChapters),
      title: ch.title,
    });
    const blocks = parseMarkdownToBlocks(ch.markdown);
    for (const b of blocks) {
      if (b.type === "heading" && b.level === 2) {
        const cleanHeading = stripMarkdownWrappers(b.text);
        if (cleanHeading && cleanHeading.toLowerCase() !== ch.title.toLowerCase()) {
          entries.push({ level: 2, label: "", title: cleanHeading });
        }
      }
    }
  }
  if (includeReferences) {
    entries.push({ level: 1, label: "", title: "References" });
  }
  return entries;
}

/**
 * Cleans legacy chapter-memory concatenation when a dedicated `abstract_text` was not yet
 * generated, stripping truncation artifacts ("before the provided text ends...") and keeping
 * the abstract concise enough to fit cleanly on a single academic preliminary page.
 */
export function sanitizeFallbackAbstract(raw: string, maxWords = 270): string {
  let cleaned = raw
    .replace(/\s+/g, " ")
    // Remove accidental summarizer meta-commentary about truncated slices
    .replace(
      /[^.]*\b(?:before\s+the\s+provided\s+text\s+ends|the\s+provided\s+text\s+ends|text\s+ends\s+mid-|excerpt\s+cuts\s+off|provided\s+excerpt\s+is\s+truncated)[^.]*\.?/gi,
      ""
    )
    .replace(/\s{2,}/g, " ")
    .trim();

  if (!cleaned) return "";

  const words = cleaned.split(/\s+/);
  if (words.length <= maxWords) return cleaned;

  // Trim cleanly at a sentence boundary near maxWords
  const sentences = cleaned.split(/(?<=[.!?])\s+/);
  const kept: string[] = [];
  let wordTotal = 0;
  for (const s of sentences) {
    const wc = s.trim().split(/\s+/).filter(Boolean).length;
    if (wordTotal + wc > maxWords && kept.length > 0) break;
    kept.push(s.trim());
    wordTotal += wc;
  }

  cleaned = kept.join(" ").trim();
  if (!cleaned) {
    cleaned =
      words
        .slice(0, maxWords)
        .join(" ")
        .replace(/[,;:\s]+$/, "") + ".";
  }
  return cleaned;
}

export function formatFrontMatterChapterTitle(
  chapterNumber: number,
  chapterTitle: string,
  useChapters = true
): string {
  return formatUnitHeading(chapterNumber, chapterTitle, useChapters);
}
