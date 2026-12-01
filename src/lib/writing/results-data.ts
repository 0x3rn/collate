import { WRITING_CONFIG } from "@/config/writing";
import { hasUserExperimentalData } from "./chapter-instructions";

export interface NumericColumnSummary {
  column: string;
  kind: "numeric";
  count: number;
  missing: number;
  mean: number;
  median: number;
  min: number;
  max: number;
  stdDev: number;
}

export interface CategoricalColumnSummary {
  column: string;
  kind: "categorical";
  count: number;
  missing: number;
  distinctCount: number;
  topCategories: Array<{ value: string; count: number; percent: number }>;
}

export type ColumnSummary = NumericColumnSummary | CategoricalColumnSummary;

export type DatasetMode = "grouped_tables" | "summary_table" | "descriptive_summary";

export interface DatasetAnalysisResult {
  rowCount: number;
  columnCount: number;
  columns: ColumnSummary[];
  markdownTables: string;
  datasetMode?: DatasetMode;
  tableCount?: number;
}

const KNOWN_UPPER_TOKENS = new Set([
  "SEM",
  "SD",
  "SE",
  "IQR",
  "CI",
  "MDA",
  "CAT",
  "SOD",
  "GSH",
  "GPX",
  "ALT",
  "AST",
  "ALP",
  "DNA",
  "RNA",
  "BMI",
  "BP",
  "AVO",
  "AI",
  "ML",
  "ANOVA",
  "DF",
  "N",
  "ID",
]);

function normalizeHeaderKey(header: string): string {
  return header
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function formatDisplayHeader(raw: string): string {
  const cleaned = raw.trim();
  const key = normalizeHeaderKey(cleaned);
  if (key === "p_value" || key === "pvalue" || key === "p_val") return "p-value";
  if (key === "std_dev" || key === "stdev" || key === "standard_deviation") return "SD";
  if (key === "std_err" || key === "standard_error" || key === "sem") return "SEM";
  if (key === "mean_sem") return "Mean ± SEM";
  if (key === "mean_sd" || key === "mean_std") return "Mean ± SD";

  // If the original header already has spaces and mixed/title case, keep it readable
  if (/\s/.test(cleaned) && /[a-z]/.test(cleaned) && /[A-Z]/.test(cleaned)) {
    return cleaned;
  }

  return cleaned
    .replace(/[_-]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => {
      const upper = word.toUpperCase();
      if (KNOWN_UPPER_TOKENS.has(upper)) return upper;
      return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function escapeCell(raw: string): string {
  const cleaned = raw.replaceAll("Â±", "±").replaceAll("|", "\\|").replace(/\r?\n/g, " ").trim();
  if (/^[=+@-]/.test(cleaned) && !/^-[0-9]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

function computeMedian(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) {
    return (sorted[mid - 1]! + sorted[mid]!) / 2;
  }
  return sorted[mid]!;
}

const MEAN_COL_RE = /^(mean|avg|average|mean_value|observed_mean|value_mean)$/;
const ERROR_COL_RE =
  /^(sem|se|std_err|standard_error|sd|std|std_dev|stdev|standard_deviation|iqr)$/;
const COMBINED_STAT_COL_RE = /^(mean_sem|mean_sd|mean_std|mean_se|value_sem|value_sd)$/;
const STAT_EVIDENCE_COL_RE =
  /^(p_value|pvalue|p_val|sig|significance|stat_sig|statistical_significance|f_value|t_value|chi_square|anova_p|post_hoc)$/;
const TABLE_ID_COL_RE = /^(table|table_no|table_id|table_number|table_name|table_label)$/;
const TABLE_TITLE_COL_RE = /^(title|table_title|caption|table_caption|experiment_title)$/;
const PARAMETER_COL_RE =
  /^(parameter|biomarker|marker|assay|analyte|outcome|measure|metric|endpoint|variable_name)$/;
const UNIT_COL_RE = /^(unit|units|measurement_unit|measure_unit)$/;
const NOTE_COL_RE = /^(explanation|note|notes|footnote|legend|table_note|remarks)$/;
const METADATA_ID_COL_RE =
  /^(id|row_id|record_id|subject_id|participant_id|respondent_id|sample_id|serial|s_n|sn|no|index)$/;
const SKIP_FREQ_COL_RE =
  /^(id|row_id|record_id|subject_id|participant_id|respondent_id|sample_id|serial|s_n|sn|table|table_no|table_id|table_name|title|table_title|caption|unit|units|note|notes|comment|comments|footnote|description|remarks|significance|stat_sig)$/;

function isNumericToken(val: string): boolean {
  if (!val.trim()) return false;
  return Number.isFinite(Number(val.replaceAll(",", "")));
}

function detectSummaryStructure(
  headers: string[],
  rows: string[][]
): {
  mode: DatasetMode;
  tableIdIdx: number;
  titleIdx: number;
  paramIdx: number;
  unitIdx: number;
  meanIdx: number;
  errorIdx: number;
  errorLabel: string;
  noteIdx: number;
  splitterIdx: number;
} {
  const keys = headers.map(normalizeHeaderKey);
  const tableIdIdx = keys.findIndex((k) => TABLE_ID_COL_RE.test(k));
  const titleIdx = keys.findIndex((k) => TABLE_TITLE_COL_RE.test(k));
  const paramIdx = keys.findIndex((k) => PARAMETER_COL_RE.test(k));
  const unitIdx = keys.findIndex((k) => UNIT_COL_RE.test(k));
  const meanIdx = keys.findIndex((k) => MEAN_COL_RE.test(k));
  const errorIdx = keys.findIndex((k) => ERROR_COL_RE.test(k));
  const noteIdx = keys.findIndex((k) => NOTE_COL_RE.test(k));
  const hasCombinedStatCol = keys.some((k) => COMBINED_STAT_COL_RE.test(k));
  const hasStatEvidenceCol = keys.some((k) => STAT_EVIDENCE_COL_RE.test(k));

  const hasPlusMinusCells = rows.some((r) => r.some((cell) => /±|\+\/-/.test(cell)));

  const hasPreSummarizedSignal =
    meanIdx >= 0 || errorIdx >= 0 || hasCombinedStatCol || hasStatEvidenceCol || hasPlusMinusCells;

  const errorKey = errorIdx >= 0 ? keys[errorIdx]! : "";
  const errorLabel =
    errorKey === "sd" ||
    errorKey === "std" ||
    errorKey === "std_dev" ||
    errorKey === "stdev" ||
    errorKey === "standard_deviation"
      ? "SD"
      : errorKey === "iqr"
        ? "IQR"
        : "SEM";

  // Find a valid multi-table splitter column (2..12 distinct groups, with >=2 groups having >=2 rows)
  const splitterCandidates = [tableIdIdx, titleIdx, paramIdx].filter((idx) => idx >= 0);
  let splitterIdx = -1;
  for (const idx of splitterCandidates) {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const val = (row[idx] ?? "").trim();
      if (!val) continue;
      counts.set(val, (counts.get(val) ?? 0) + 1);
    }
    const multiRowGroups = Array.from(counts.values()).filter((c) => c >= 2).length;
    if (counts.size >= 2 && counts.size <= 12 && multiRowGroups >= 2) {
      splitterIdx = idx;
      break;
    }
  }

  if (splitterIdx >= 0 && (hasPreSummarizedSignal || unitIdx >= 0 || tableIdIdx >= 0)) {
    return {
      mode: "grouped_tables",
      tableIdIdx,
      titleIdx,
      paramIdx,
      unitIdx,
      meanIdx,
      errorIdx,
      errorLabel,
      noteIdx,
      splitterIdx,
    };
  }

  if (hasPreSummarizedSignal && rows.length <= 50) {
    return {
      mode: "summary_table",
      tableIdIdx,
      titleIdx,
      paramIdx,
      unitIdx,
      meanIdx,
      errorIdx,
      errorLabel,
      noteIdx,
      splitterIdx: -1,
    };
  }

  return {
    mode: "descriptive_summary",
    tableIdIdx,
    titleIdx,
    paramIdx,
    unitIdx,
    meanIdx,
    errorIdx,
    errorLabel,
    noteIdx,
    splitterIdx: -1,
  };
}

function renderFormattedSubTable(params: {
  caption: string;
  headers: string[];
  rows: string[][];
  omitIndices: Set<number>;
  meanIdx: number;
  errorIdx: number;
  errorLabel: string;
  uniformUnit: string | null;
  footnote?: string | null;
}): string {
  const combineMeanAndError =
    params.meanIdx >= 0 &&
    params.errorIdx >= 0 &&
    !params.omitIndices.has(params.meanIdx) &&
    !params.omitIndices.has(params.errorIdx);

  const visibleCols: Array<{
    kind: "single" | "mean_error";
    idx: number;
    label: string;
    alignRight: boolean;
  }> = [];

  for (let i = 0; i < params.headers.length; i++) {
    if (params.omitIndices.has(i)) continue;
    if (combineMeanAndError && i === params.errorIdx) continue;

    if (combineMeanAndError && i === params.meanIdx) {
      const unitSuffix = params.uniformUnit ? ` (${params.uniformUnit})` : "";
      visibleCols.push({
        kind: "mean_error",
        idx: i,
        label: `Mean ± ${params.errorLabel}${unitSuffix}`,
        alignRight: true,
      });
      continue;
    }

    const colValues = params.rows.map((r) => (r[i] ?? "").trim()).filter(Boolean);
    const mostlyNumeric =
      colValues.length > 0 &&
      colValues.every((v) => isNumericToken(v) || /^[<>≤≥]?\s*0?\.\d+$/.test(v));
    let label = formatDisplayHeader(params.headers[i]!);
    if (i === params.meanIdx && params.uniformUnit && !combineMeanAndError) {
      label = `${label} (${params.uniformUnit})`;
    }
    visibleCols.push({
      kind: "single",
      idx: i,
      label,
      alignRight: mostlyNumeric,
    });
  }

  const headerLine = `| ${visibleCols.map((c) => escapeCell(c.label)).join(" | ")} |`;
  const sepLine = `| ${visibleCols.map((c) => (c.alignRight ? "---:" : "---")).join(" | ")} |`;
  const bodyLines = params.rows.map((row) => {
    const cells = visibleCols.map((col) => {
      if (col.kind === "mean_error") {
        const meanVal = escapeCell(row[params.meanIdx] ?? "");
        const errVal = escapeCell(row[params.errorIdx] ?? "");
        if (meanVal && errVal) return `${meanVal} ± ${errVal}`;
        return meanVal || errVal || "—";
      }
      return escapeCell(row[col.idx] ?? "") || "—";
    });
    return `| ${cells.join(" | ")} |`;
  });

  const lines = [`**${escapeCell(params.caption)}**`, "", headerLine, sepLine, ...bodyLines];
  if (params.footnote?.trim()) {
    lines.push("", `*Note: ${escapeCell(params.footnote)}*`);
  }
  return lines.join("\n");
}

function buildGroupedTablesMarkdown(
  headers: string[],
  rows: string[][],
  struct: ReturnType<typeof detectSummaryStructure>
): { markdown: string; tableCount: number } {
  const groups = new Map<string, string[][]>();
  for (const row of rows) {
    const key = (row[struct.splitterIdx] ?? "").trim() || "Results";
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const blocks: string[] = [];
  let tableIdx = 0;

  for (const [groupKey, groupRows] of groups.entries()) {
    tableIdx++;
    const omitIndices = new Set<number>([struct.splitterIdx]);

    // Check if there is a uniform title column for this group
    let groupTitle: string | null = null;
    if (struct.titleIdx >= 0 && struct.titleIdx !== struct.splitterIdx) {
      const titles = new Set(
        groupRows.map((r) => (r[struct.titleIdx] ?? "").trim()).filter(Boolean)
      );
      if (titles.size === 1) {
        groupTitle = Array.from(titles)[0]!;
        omitIndices.add(struct.titleIdx);
      }
    }

    // Check if there is a uniform parameter column for this group
    let groupParam: string | null = null;
    if (struct.paramIdx >= 0 && struct.paramIdx !== struct.splitterIdx) {
      const paramsSet = new Set(
        groupRows.map((r) => (r[struct.paramIdx] ?? "").trim()).filter(Boolean)
      );
      if (paramsSet.size === 1) {
        groupParam = Array.from(paramsSet)[0]!;
        omitIndices.add(struct.paramIdx);
      }
    }

    // Check if there is a uniform unit column for this group
    let uniformUnit: string | null = null;
    if (struct.unitIdx >= 0) {
      const units = new Set(groupRows.map((r) => (r[struct.unitIdx] ?? "").trim()).filter(Boolean));
      if (units.size === 1) {
        uniformUnit = Array.from(units)[0]!;
        omitIndices.add(struct.unitIdx);
      }
    }

    // Hoist uniform footnote/explanation column underneath the table instead of repeating per row
    let uniformFootnote: string | null = null;
    if (struct.noteIdx >= 0) {
      const notes = new Set(groupRows.map((r) => (r[struct.noteIdx] ?? "").trim()).filter(Boolean));
      if (notes.size === 1) {
        uniformFootnote = Array.from(notes)[0]!;
        omitIndices.add(struct.noteIdx);
      }
    }

    // Build clean academic caption without redundant duplication
    let caption: string;
    const keyHasTablePrefix = /^table\b/i.test(groupKey);
    if (groupTitle) {
      const titleStartsWithKey = groupTitle.toLowerCase().startsWith(groupKey.toLowerCase());
      caption = titleStartsWithKey
        ? groupTitle
        : keyHasTablePrefix
          ? `${groupKey}: ${groupTitle}`
          : `Table ${tableIdx}: ${groupKey} — ${groupTitle}`;
    } else if (groupParam) {
      caption = keyHasTablePrefix
        ? `${groupKey}: ${groupParam}`
        : `Table ${tableIdx}: ${groupKey} (${groupParam})`;
    } else {
      caption = keyHasTablePrefix ? groupKey : `Table ${tableIdx}: ${groupKey}`;
    }

    if (
      uniformUnit &&
      struct.meanIdx < 0 &&
      !caption.toLowerCase().includes(uniformUnit.toLowerCase())
    ) {
      caption = `${caption} (${uniformUnit})`;
    }

    blocks.push(
      renderFormattedSubTable({
        caption,
        headers,
        rows: groupRows,
        omitIndices,
        meanIdx: struct.meanIdx,
        errorIdx: struct.errorIdx,
        errorLabel: struct.errorLabel,
        uniformUnit,
        footnote: uniformFootnote,
      })
    );
  }

  return { markdown: blocks.join("\n\n"), tableCount: blocks.length };
}

function buildSingleSummaryTableMarkdown(
  headers: string[],
  rows: string[][],
  struct: ReturnType<typeof detectSummaryStructure>
): { markdown: string; tableCount: number } {
  const omitIndices = new Set<number>();

  let caption = "Table: Summary of Experimental Results";
  if (struct.titleIdx >= 0) {
    const titles = new Set(rows.map((r) => (r[struct.titleIdx] ?? "").trim()).filter(Boolean));
    if (titles.size === 1) {
      const onlyTitle = Array.from(titles)[0]!;
      caption = /^table\b/i.test(onlyTitle) ? onlyTitle : `Table: ${onlyTitle}`;
      omitIndices.add(struct.titleIdx);
    }
  }
  if (struct.tableIdIdx >= 0) {
    const ids = new Set(rows.map((r) => (r[struct.tableIdIdx] ?? "").trim()).filter(Boolean));
    if (ids.size === 1) {
      const onlyId = Array.from(ids)[0]!;
      if (!caption.toLowerCase().includes(onlyId.toLowerCase())) {
        caption = `${onlyId}: ${caption.replace(/^Table:\s*/i, "")}`;
      }
      omitIndices.add(struct.tableIdIdx);
    }
  }

  let uniformUnit: string | null = null;
  if (struct.unitIdx >= 0) {
    const units = new Set(rows.map((r) => (r[struct.unitIdx] ?? "").trim()).filter(Boolean));
    if (units.size === 1) {
      uniformUnit = Array.from(units)[0]!;
      omitIndices.add(struct.unitIdx);
    }
  }

  const markdown = renderFormattedSubTable({
    caption,
    headers,
    rows,
    omitIndices,
    meanIdx: struct.meanIdx,
    errorIdx: struct.errorIdx,
    errorLabel: struct.errorLabel,
    uniformUnit,
  });

  return { markdown, tableCount: 1 };
}

export function analyzeCsvDataset(rawCsv: string): DatasetAnalysisResult {
  if (rawCsv.length > WRITING_CONFIG.limits.maxCsvBytes) {
    throw new Error("CSV file exceeds the 5 MB size limit.");
  }

  const lines = rawCsv
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    throw new Error("CSV dataset must contain a header row and at least one data row.");
  }

  const headers = parseCsvLine(lines[0]!).map((h, i) => escapeCell(h) || `column_${i + 1}`);
  const dataLines = lines.slice(1, WRITING_CONFIG.limits.maxCsvRows + 1);
  const rows = dataLines.map(parseCsvLine);

  const columns: ColumnSummary[] = headers.map((colName, colIdx) => {
    const rawValues = rows.map((r) => (r[colIdx] ?? "").trim());
    const nonEmpty = rawValues.filter((v) => v.length > 0);
    const missing = rawValues.length - nonEmpty.length;

    const numericValues = nonEmpty
      .map((v) => Number(v.replaceAll(",", "")))
      .filter((n) => Number.isFinite(n));

    if (nonEmpty.length > 0 && numericValues.length === nonEmpty.length) {
      const sorted = [...numericValues].sort((a, b) => a - b);
      const sum = numericValues.reduce((acc, n) => acc + n, 0);
      const mean = sum / numericValues.length;
      const variance =
        numericValues.length > 1
          ? numericValues.reduce((acc, n) => acc + (n - mean) ** 2, 0) / (numericValues.length - 1)
          : 0;

      return {
        column: colName,
        kind: "numeric",
        count: numericValues.length,
        missing,
        mean: Number(mean.toFixed(2)),
        median: Number(computeMedian(sorted).toFixed(2)),
        min: Number(sorted[0]!.toFixed(2)),
        max: Number(sorted[sorted.length - 1]!.toFixed(2)),
        stdDev: Number(Math.sqrt(variance).toFixed(2)),
      };
    }

    const freq = new Map<string, number>();
    for (const val of nonEmpty) {
      const safeVal = escapeCell(val);
      freq.set(safeVal, (freq.get(safeVal) ?? 0) + 1);
    }

    const topCategories = Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([value, count]) => ({
        value,
        count,
        percent: nonEmpty.length > 0 ? Number(((count / nonEmpty.length) * 100).toFixed(1)) : 0,
      }));

    return {
      column: colName,
      kind: "categorical",
      count: nonEmpty.length,
      missing,
      distinctCount: freq.size,
      topCategories,
    };
  });

  const struct = detectSummaryStructure(headers, rows);

  // Mode 1: Multi-table pre-summarized experimental CSV (e.g., MDA, CAT, SOD across groups)
  if (struct.mode === "grouped_tables") {
    const grouped = buildGroupedTablesMarkdown(headers, rows, struct);
    return {
      rowCount: rows.length,
      columnCount: headers.length,
      columns,
      markdownTables: grouped.markdown,
      datasetMode: "grouped_tables",
      tableCount: grouped.tableCount,
    };
  }

  // Mode 2: Single pre-summarized experimental table (contains Mean/SEM/SD/p-value)
  if (struct.mode === "summary_table") {
    const single = buildSingleSummaryTableMarkdown(headers, rows, struct);
    return {
      rowCount: rows.length,
      columnCount: headers.length,
      columns,
      markdownTables: single.markdown,
      datasetMode: "summary_table",
      tableCount: single.tableCount,
    };
  }

  // Mode 3: Raw row-level observation CSV (survey responses, sensor logs, trial records)
  const tableBlocks: string[] = [];

  // If compact raw dataset (<= 15 rows, <= 8 cols), also include observed values cleanly
  if (rows.length <= 15 && headers.length <= 8) {
    tableBlocks.push(
      renderFormattedSubTable({
        caption: `Table: Observed Data Summary (N = ${rows.length})`,
        headers,
        rows,
        omitIndices: new Set<number>(),
        meanIdx: -1,
        errorIdx: -1,
        errorLabel: "SEM",
        uniformUnit: null,
      })
    );
  }

  const numericCols = columns.filter(
    (c): c is NumericColumnSummary =>
      c.kind === "numeric" && !METADATA_ID_COL_RE.test(normalizeHeaderKey(c.column))
  );

  if (numericCols.length > 0) {
    const headerRow = "| Variable | N | Mean | Median | SD | Min | Max |";
    const sepRow = "| --- | ---: | ---: | ---: | ---: | ---: | ---: |";
    const bodyRows = numericCols.map(
      (c) =>
        `| ${c.column} | ${c.count} | ${c.mean} | ${c.median} | ${c.stdDev} | ${c.min} | ${c.max} |`
    );
    tableBlocks.push(
      ["**Table: Descriptive Statistics**", "", headerRow, sepRow, ...bodyRows].join("\n")
    );
  }

  const catCols = columns.filter((c): c is CategoricalColumnSummary => {
    if (c.kind !== "categorical") return false;
    if (SKIP_FREQ_COL_RE.test(normalizeHeaderKey(c.column))) return false;
    // Skip columns where every row has a distinct label when N > 5 (e.g. participant names)
    if (c.count > 5 && c.distinctCount === c.count) return false;
    // Skip redundant 1-row-per-group frequency tables when we already rendered the compact data table
    if (rows.length <= 15 && c.distinctCount === c.count) return false;
    return c.distinctCount > 0;
  });

  for (const cat of catCols.slice(0, 3)) {
    const headerRow = `| ${formatDisplayHeader(cat.column)} | Frequency (n) | Share (%) |`;
    const sepRow = "| --- | ---: | ---: |";
    const bodyRows = cat.topCategories.map(
      (item) => `| ${item.value} | ${item.count} | ${item.percent}% |`
    );
    tableBlocks.push(
      [
        `**Table: Distribution of ${formatDisplayHeader(cat.column)} (N = ${cat.count})**`,
        "",
        headerRow,
        sepRow,
        ...bodyRows,
      ].join("\n")
    );
  }

  return {
    rowCount: rows.length,
    columnCount: headers.length,
    columns,
    markdownTables: tableBlocks.join("\n\n"),
    datasetMode: "descriptive_summary",
    tableCount: tableBlocks.length,
  };
}

export function buildLabelledResultsFramework(params: {
  chapterTitle: string;
  topic: string;
  sectionHeadings: string[];
}): string {
  const sectionsMarkdown = params.sectionHeadings.map((heading, idx) => {
    return [
      `## ${idx + 1}. ${heading}`,
      "",
      "**[RESULTS FRAMEWORK PLACEHOLDER — REAL DATA REQUIRED (RULE NN-4)]**",
      `Insert your verified empirical data, instrument responses, or experimental outputs for "${heading}" regarding "${params.topic}".`,
      "",
      "| Metric / Research Question | Observed Value | Sample Size (N) | Statistical Note |",
      "| --- | --- | --- | --- |",
      "| [ADD: Variable 1] | [ADD: Verified value] | [ADD: N] | [ADD: Test / p-value] |",
      "| [ADD: Variable 2] | [ADD: Verified value] | [ADD: N] | [ADD: Test / p-value] |",
    ].join("\n");
  });

  return [
    `# ${params.chapterTitle}`,
    "",
    "> **Integrity Notice (Rule NN-4):** No user dataset or empirical public dataset was attached for this chapter. Collate does not fabricate survey counts, interview quotes, or experiment results. Upload a CSV dataset to generate real statistical tables automatically, or replace the labelled placeholders below with your verified findings.",
    "",
    ...sectionsMarkdown,
  ].join("\n\n");
}

export interface AuthoritativeResultsData {
  source: "csv_dataset" | "chapter_notes" | "none";
  datasetMarkdown: string | null;
  activeFilename: string | null;
  hasInlineNotesOverlap: boolean;
}

/**
 * Resolves a single authoritative empirical dataset for a Results chapter so the writer
 * never receives conflicting duplicate datasets when a user uploads via both the project
 * Results data card and the chapter's Add instructions dialog.
 *
 * Precedence:
 * 1. Latest uploaded CSV dataset (comparing timestamps when both records exist).
 * 2. Author measurements/tables written in chapter pre-start instructions (when no CSV exists).
 * 3. None (orchestrator falls back to published benchmarks, public datasets, or labelled framework).
 */
export function resolveAuthoritativeResultsData(input: {
  chapterDataSummaryMarkdown?: string | null;
  chapterAttachmentName?: string | null;
  chapterUpdatedAt?: Date | null;
  chapterInstructions?: string | null;
  latestDataset?: {
    filename: string;
    summaryJson: string;
    createdAt: Date;
  } | null;
}): AuthoritativeResultsData {
  const chapterMarkdown = input.chapterDataSummaryMarkdown?.trim() || null;

  let projectMarkdown: string | null = null;
  if (input.latestDataset?.summaryJson) {
    try {
      const parsed = JSON.parse(input.latestDataset.summaryJson) as DatasetAnalysisResult;
      projectMarkdown = parsed.markdownTables?.trim() || null;
    } catch {
      projectMarkdown = null;
    }
  }

  const hasInlineNotes = hasUserExperimentalData({
    userInstructions: input.chapterInstructions ?? null,
    userDataSummaryMarkdown: null,
  });

  if (chapterMarkdown && projectMarkdown) {
    const projectIsNewer =
      Boolean(input.latestDataset?.createdAt) &&
      (!input.chapterUpdatedAt ||
        input.latestDataset!.createdAt.getTime() > input.chapterUpdatedAt.getTime());

    if (projectIsNewer) {
      return {
        source: "csv_dataset",
        datasetMarkdown: projectMarkdown,
        activeFilename: input.latestDataset?.filename ?? null,
        hasInlineNotesOverlap: hasInlineNotes,
      };
    }

    return {
      source: "csv_dataset",
      datasetMarkdown: chapterMarkdown,
      activeFilename: input.chapterAttachmentName ?? input.latestDataset?.filename ?? null,
      hasInlineNotesOverlap: hasInlineNotes,
    };
  }

  if (projectMarkdown) {
    return {
      source: "csv_dataset",
      datasetMarkdown: projectMarkdown,
      activeFilename: input.latestDataset?.filename ?? null,
      hasInlineNotesOverlap: hasInlineNotes,
    };
  }

  if (chapterMarkdown) {
    return {
      source: "csv_dataset",
      datasetMarkdown: chapterMarkdown,
      activeFilename: input.chapterAttachmentName ?? null,
      hasInlineNotesOverlap: hasInlineNotes,
    };
  }

  if (hasInlineNotes) {
    return {
      source: "chapter_notes",
      datasetMarkdown: null,
      activeFilename: null,
      hasInlineNotesOverlap: false,
    };
  }

  return {
    source: "none",
    datasetMarkdown: null,
    activeFilename: null,
    hasInlineNotesOverlap: false,
  };
}
