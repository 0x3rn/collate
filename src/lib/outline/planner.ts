import { z } from "zod";
import {
  ASSIGNMENT_ANSWER_SECTIONS,
  CHAPTER_TYPE_TEMPLATES,
  CHAPTER_TYPES,
  OUTLINE_BUDGET_TOLERANCE_RATIO,
  WORDS_PER_PAGE_BASELINE,
  type ChapterType,
} from "@/config/outline";
import type { LineSpacing, ProjectType } from "@/db/schema";
import {
  formatUnitShortLabel,
  getDefaultStructureForWork,
  getPureLiteratureSectionsForType,
  unitNounSingular,
} from "./structures";

export interface ClassifiedChapter {
  chapterType: ChapterType;
  confidence: "high" | "ambiguous";
  needsConfirmation: boolean;
  inferredPurpose: string;
  defaultSections: string[];
}

export const OutlineSectionSchema = z.object({
  orderIndex: z.number().int().min(1),
  heading: z.string().trim().min(2, "Section heading must be at least 2 characters.").max(180),
  wordBudget: z.number().int().min(50, "Each section must have at least 50 words."),
});

export const OutlineChapterPlanSchema = z.object({
  chapterId: z.string().optional(),
  number: z.number().int().min(1).max(30),
  title: z.string().trim().min(2, "Chapter title is required.").max(180),
  chapterType: z.enum(CHAPTER_TYPES),
  isAutoReferences: z.boolean().default(false),
  inferredPurpose: z.string().trim().min(5, "Describe what this chapter will cover.").max(400),
  needsConfirmation: z.boolean().default(false),
  purposeConfirmed: z.boolean().default(true),
  pageBudget: z.number().int().min(0).max(300),
  wordBudget: z.number().int().min(0),
  sections: z.array(OutlineSectionSchema),
});

export const AssignmentQuestionPlanSchema = z.object({
  questionId: z.string().min(1),
  orderIndex: z.number().int().min(1),
  questionText: z.string().trim().min(5),
  pageBudget: z.number().int().min(1).max(100),
  wordBudget: z.number().int().min(100),
  sections: z.array(OutlineSectionSchema).min(1),
});

export const ProjectOutlinePlanSchema = z.object({
  projectType: z.enum(["project", "research", "thesis", "assignment"]),
  useChapters: z.boolean().default(true),
  isExperimental: z.boolean().default(false),
  targetPages: z.number().int().min(1).max(300),
  wordsPerPage: z.number().int().min(150).max(700),
  chapters: z.array(OutlineChapterPlanSchema),
  assignmentPlans: z.array(AssignmentQuestionPlanSchema).default([]),
});

export type OutlineSectionPlan = z.infer<typeof OutlineSectionSchema>;
export type OutlineChapterPlan = z.infer<typeof OutlineChapterPlanSchema>;
export type AssignmentQuestionPlan = z.infer<typeof AssignmentQuestionPlanSchema>;
export type ProjectOutlinePlan = z.infer<typeof ProjectOutlinePlanSchema>;

export function calculateWordsPerPage(lineSpacing: LineSpacing, fontSizePt = 12): number {
  const base = WORDS_PER_PAGE_BASELINE[lineSpacing] ?? 275;
  const fontScale = 12 / Math.max(10, Math.min(14, fontSizePt));
  return Math.round(base * fontScale);
}

export function classifyChapterTitle(
  title: string,
  projectType: ProjectType,
  options: { isExperimental?: boolean; useChapters?: boolean } = {}
): ClassifiedChapter {
  const clean = title.trim();
  const lower = clean.toLowerCase();
  const isExperimental = options.isExperimental ?? true;
  const useChapters = options.useChapters ?? true;
  const unitWord = unitNounSingular(useChapters);

  const matches = (keywords: string[]) => keywords.some((k) => lower.includes(k));

  let detected: ChapterType = "custom";

  if (matches(["reference", "bibliograph", "works cited"])) {
    detected = "references";
  } else if (matches(["introduction", "background of the study", "introductory"])) {
    detected = "introduction";
  } else if (
    matches([
      "theoretical framework",
      "conceptual framework",
      "conceptual and theoretical",
      "theoretical and analytical",
      "theoretical foundation",
    ])
  ) {
    detected = "theoretical_framework";
  } else if (
    matches(["literature", "prior work", "related work", "review of", "state of the art"])
  ) {
    detected = "literature_review";
  } else if (
    matches([
      "thematic analysis",
      "thematic and contextual",
      "contextual analysis",
      "historical analysis",
      "textual analysis",
      "legal and institutional",
      "statutory framework",
      "doctrinal analysis",
      "policy analysis",
    ])
  ) {
    detected = "thematic_analysis";
  } else if (
    matches([
      "critical evaluation",
      "critical analysis",
      "critical discussion",
      "comparative analysis",
      "synthesis and implications",
      "critical synthesis",
    ])
  ) {
    detected = "critical_analysis";
  } else if (projectType === "project" && matches(["system analysis", "requirement"])) {
    detected = "system_analysis";
  } else if (projectType === "project" && matches(["system design", "architecture"])) {
    detected = "system_design";
  } else if (
    projectType === "project" &&
    matches(["implementation", "development", "deployment"])
  ) {
    detected = "implementation";
  } else if (projectType === "project" && matches(["testing", "verification", "evaluation"])) {
    detected = "testing";
  } else if (
    matches(["methodology", "research method", "materials and methods", "research design"])
  ) {
    detected = "methodology";
  } else if (matches(["result", "finding", "data analysis", "data presentation"])) {
    detected = isExperimental ? "results" : "critical_analysis";
  } else if (matches(["discussion", "interpretation"])) {
    detected = isExperimental ? "discussion" : "critical_analysis";
  } else if (matches(["conclusion", "recommendation", "summary and conclusion"])) {
    detected = "conclusion";
  }

  if (detected === "custom") {
    return {
      chapterType: "custom",
      confidence: "ambiguous",
      needsConfirmation: true,
      inferredPurpose: `This ${unitWord} will examine "${clean}" using verified sources, organized into context, core evidence-based analysis, synthesis, and summary.`,
      defaultSections: [...CHAPTER_TYPE_TEMPLATES.custom.requiredSections],
    };
  }

  const template = CHAPTER_TYPE_TEMPLATES[detected];
  const pureLitSections = !isExperimental
    ? getPureLiteratureSectionsForType(detected, projectType, useChapters)
    : null;
  const defaultSections = pureLitSections ?? [...template.requiredSections];

  let purposeText = template.defaultPurpose;
  if (!isExperimental && detected === "methodology") {
    purposeText =
      "Detail the qualitative, desktop, or documentary literature review approach, source selection criteria, analytical framework, and methodological boundaries.";
  } else if (!isExperimental && detected === "introduction") {
    purposeText =
      "Introduce the scholarly context, problem statement, objectives, research questions, scope, and overall structure without primary experiments.";
  }

  return {
    chapterType: detected,
    confidence: "high",
    needsConfirmation: false,
    inferredPurpose: `This ${unitWord} will ${purposeText.charAt(0).toLowerCase()}${purposeText.slice(1)}`,
    defaultSections,
  };
}

export function distributeWordsAcrossSections(
  headings: string[],
  totalWords: number,
  options: { chapterType?: string } = {}
): OutlineSectionPlan[] {
  if (headings.length === 0) return [];
  const safeTotal = Math.max(headings.length * 50, totalWords);

  // For Introduction chapters with 4+ subsections, weight substantive prose sections (Background,
  // Statement of the Problem) higher and keep formal structural lists (Objectives, Research
  // Questions, Hypotheses, Structure of the Work) concise so models never pad hypotheses with essays.
  if (options.chapterType === "introduction" && headings.length >= 4) {
    const weights = headings.map((h, idx) => {
      if (idx === 0 || /\bbackground\b/i.test(h)) return 1.45;
      if (/\bproblem\b/i.test(h)) return 1.3;
      if (
        /\b(aim|objectives?|research\s+questions?|hypothes[ei]s|structure\s+of\s+the\s+work|organi[sz]ation\s+of)\b/i.test(
          h
        )
      ) {
        return 0.6;
      }
      return 0.9;
    });
    const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
    let remaining = safeTotal;
    return headings.map((heading, idx) => {
      const isLast = idx === headings.length - 1;
      const minLeft = (headings.length - 1 - idx) * 150;
      const computed = isLast
        ? Math.max(150, remaining)
        : Math.min(
            Math.max(150, Math.round((weights[idx]! / weightSum) * safeTotal)),
            Math.max(150, remaining - minLeft)
          );
      remaining -= computed;
      return {
        orderIndex: idx + 1,
        heading: heading.trim(),
        wordBudget: computed,
      };
    });
  }

  // For multi-section Results chapters that start with a brief Overview subsection,
  // allocate a lighter budget to the overview so the parameter-findings subsection carries
  // the tables and numerical breakdown without forcing repetition across subsections.
  if (
    options.chapterType === "results" &&
    headings.length >= 3 &&
    /\b(overview|summary|introduction|preliminary|descriptive\s+overview)\b/i.test(headings[0]!)
  ) {
    const weights = headings.map((h, idx) => {
      if (idx === 0) return 0.55;
      if (idx === 1 || /\b(primary|parameter|marker|main|key|findings|outcome)\b/i.test(h)) {
        return 1.35;
      }
      return 1.05;
    });
    const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
    let remaining = safeTotal;
    return headings.map((heading, idx) => {
      const isLast = idx === headings.length - 1;
      const minLeft = (headings.length - 1 - idx) * 150;
      const computed = isLast
        ? Math.max(150, remaining)
        : Math.min(
            Math.max(150, Math.round((weights[idx]! / weightSum) * safeTotal)),
            Math.max(150, remaining - minLeft)
          );
      remaining -= computed;
      return {
        orderIndex: idx + 1,
        heading: heading.trim(),
        wordBudget: computed,
      };
    });
  }

  // For Literature Review chapters ending with a concise Summary / Research Gap section,
  // allocate a lighter budget (~0.55x) to the closing summary so core thematic sections carry the depth.
  if (
    options.chapterType === "literature_review" &&
    headings.length >= 4 &&
    /\b(summary\s+of\s+(?:the\s+)?literature|research\s+gap|chapter\s+summary|synthesis\s+of\s+gaps?)\b/i.test(
      headings[headings.length - 1]!
    )
  ) {
    const weights = headings.map((_, idx) => (idx === headings.length - 1 ? 0.55 : 1.0));
    const weightSum = weights.reduce((a, b) => a + b, 0) || 1;
    let remaining = safeTotal;
    return headings.map((heading, idx) => {
      const isLast = idx === headings.length - 1;
      const minLeft = (headings.length - 1 - idx) * 150;
      const computed = isLast
        ? Math.max(150, remaining)
        : Math.min(
            Math.max(150, Math.round((weights[idx]! / weightSum) * safeTotal)),
            Math.max(150, remaining - minLeft)
          );
      remaining -= computed;
      return {
        orderIndex: idx + 1,
        heading: heading.trim(),
        wordBudget: computed,
      };
    });
  }

  const baseWords = Math.floor(safeTotal / headings.length);
  let remainder = safeTotal - baseWords * headings.length;

  return headings.map((heading, idx) => {
    const extra = remainder > 0 ? 1 : 0;
    if (remainder > 0) remainder--;
    return {
      orderIndex: idx + 1,
      heading: heading.trim(),
      wordBudget: baseWords + extra,
    };
  });
}

export function buildProjectOutlinePlan(input: {
  projectType: ProjectType;
  targetPages: number;
  lineSpacing: LineSpacing;
  fontSizePt?: number;
  isExperimental?: boolean;
  useChapters?: boolean;
  chapters: Array<{
    id?: string;
    number: number;
    title: string;
    chapterType?: string;
    brief?: string | null;
    existingSections?: string[];
    isAutoReferences?: boolean;
  }>;
  questions?: Array<{ id: string; orderIndex: number; text: string }>;
}): ProjectOutlinePlan {
  const wordsPerPage = calculateWordsPerPage(input.lineSpacing, input.fontSizePt ?? 12);
  const isExperimental = input.isExperimental ?? false;
  const useChapters = input.useChapters ?? true;

  if (input.projectType === "assignment") {
    const qList = input.questions ?? [];
    const count = Math.max(1, qList.length);
    const basePages = Math.max(1, Math.floor(input.targetPages / count));
    let remainder = Math.max(0, input.targetPages - basePages * count);

    const assignmentPlans: AssignmentQuestionPlan[] = qList.map((q) => {
      const pageBudget = basePages + (remainder > 0 ? 1 : 0);
      if (remainder > 0) remainder--;
      const wordBudget = pageBudget * wordsPerPage;
      return {
        questionId: q.id,
        orderIndex: q.orderIndex,
        questionText: q.text,
        pageBudget,
        wordBudget,
        sections: distributeWordsAcrossSections([...ASSIGNMENT_ANSWER_SECTIONS], wordBudget),
      };
    });

    return {
      projectType: "assignment",
      useChapters: false,
      isExperimental: false,
      targetPages: input.targetPages,
      wordsPerPage,
      chapters: [],
      assignmentPlans,
    };
  }

  const contentChapters = input.chapters
    .filter((c) => !c.isAutoReferences)
    .sort((a, b) => a.number - b.number);
  const autoRefChapter = input.chapters.find((c) => c.isAutoReferences);
  const defaultTemplateByTitle = new Map(
    getDefaultStructureForWork({
      type: input.projectType,
      isExperimental,
      useChapters,
    }).map((tpl) => [tpl.title.trim().toLowerCase(), tpl])
  );
  const validChapterTypes = new Set<string>(CHAPTER_TYPES);

  const classified = contentChapters.map((ch) => {
    const matchedDefault = defaultTemplateByTitle.get(ch.title.trim().toLowerCase());
    if (matchedDefault) {
      const weight = CHAPTER_TYPE_TEMPLATES[matchedDefault.chapterType].defaultWeight || 12;
      return {
        ...ch,
        cls: {
          chapterType: matchedDefault.chapterType,
          confidence: "high" as const,
          needsConfirmation: false,
          inferredPurpose: ch.brief?.trim() || matchedDefault.purpose,
          defaultSections:
            ch.existingSections && ch.existingSections.length > 0
              ? ch.existingSections
              : [...matchedDefault.sections],
        },
        weight,
      };
    }

    const cls = classifyChapterTitle(ch.title, input.projectType, {
      isExperimental,
      useChapters,
    });
    const storedType =
      ch.chapterType && validChapterTypes.has(ch.chapterType)
        ? (ch.chapterType as ChapterType)
        : null;
    const resolvedType: ChapterType =
      cls.chapterType !== "custom"
        ? cls.chapterType
        : storedType && storedType !== "custom" && (isExperimental || storedType !== "results")
          ? storedType
          : "custom";
    const hasCustomTailoredBrief = Boolean(
      ch.brief?.trim() && ch.existingSections && ch.existingSections.length > 0
    );
    const effectiveCls =
      resolvedType !== cls.chapterType || hasCustomTailoredBrief
        ? {
            chapterType: resolvedType,
            confidence: "high" as const,
            needsConfirmation: false,
            inferredPurpose: ch.brief?.trim() || cls.inferredPurpose,
            defaultSections:
              ch.existingSections && ch.existingSections.length > 0
                ? ch.existingSections
                : cls.defaultSections,
          }
        : {
            ...cls,
            inferredPurpose: ch.brief?.trim() || cls.inferredPurpose,
            defaultSections:
              ch.existingSections && ch.existingSections.length > 0
                ? ch.existingSections
                : cls.defaultSections,
          };

    const weight = CHAPTER_TYPE_TEMPLATES[effectiveCls.chapterType].defaultWeight || 12;
    return { ...ch, cls: effectiveCls, weight };
  });

  const totalWeight = classified.reduce((sum, item) => sum + item.weight, 0) || 1;
  const effectiveTarget = Math.max(classified.length, input.targetPages);
  let remainingPages = effectiveTarget;

  const plannedChapters: OutlineChapterPlan[] = classified.map((item, idx) => {
    const isLast = idx === classified.length - 1;
    const minLeftForRest = classified.length - 1 - idx;
    const proportional = Math.max(1, Math.round((item.weight / totalWeight) * effectiveTarget));
    const pageBudget = isLast
      ? Math.max(1, remainingPages)
      : Math.min(proportional, Math.max(1, remainingPages - minLeftForRest));
    remainingPages -= pageBudget;

    const wordBudget = pageBudget * wordsPerPage;
    return {
      chapterId: item.id,
      number: item.number,
      title: item.title,
      chapterType: item.cls.chapterType,
      isAutoReferences: false,
      inferredPurpose: item.cls.inferredPurpose,
      needsConfirmation: item.cls.needsConfirmation,
      purposeConfirmed: !item.cls.needsConfirmation,
      pageBudget,
      wordBudget,
      sections: distributeWordsAcrossSections(item.cls.defaultSections, wordBudget, {
        chapterType: item.cls.chapterType,
      }),
    };
  });

  if (autoRefChapter) {
    plannedChapters.push({
      chapterId: autoRefChapter.id,
      number: autoRefChapter.number,
      title: autoRefChapter.title,
      chapterType: "references",
      isAutoReferences: true,
      inferredPurpose: CHAPTER_TYPE_TEMPLATES.references.defaultPurpose,
      needsConfirmation: false,
      purposeConfirmed: true,
      pageBudget: 0,
      wordBudget: 0,
      sections: [],
    });
  }

  return {
    projectType: input.projectType,
    useChapters,
    isExperimental,
    targetPages: input.targetPages,
    wordsPerPage,
    chapters: plannedChapters,
    assignmentPlans: [],
  };
}

export interface OutlineValidationResult {
  valid: boolean;
  errors: string[];
  allocatedPages: number;
  varianceRatio: number;
}

export function validateConfirmedOutline(outline: ProjectOutlinePlan): OutlineValidationResult {
  const errors: string[] = [];

  if (outline.projectType === "assignment") {
    const allocatedPages = outline.assignmentPlans.reduce((sum, q) => sum + q.pageBudget, 0);
    const diff = Math.abs(allocatedPages - outline.targetPages);
    const varianceRatio = outline.targetPages > 0 ? diff / outline.targetPages : 0;
    const allowedPages = Math.max(
      1,
      Math.floor(outline.targetPages * OUTLINE_BUDGET_TOLERANCE_RATIO)
    );

    if (outline.assignmentPlans.length === 0) {
      errors.push("Add at least one assignment question plan.");
    }
    if (diff > allowedPages) {
      errors.push(
        `Question page budgets sum to ${allocatedPages} pages, which differs from target ${outline.targetPages} pages by more than 2%.`
      );
    }

    return { valid: errors.length === 0, errors, allocatedPages, varianceRatio };
  }

  const useChapters = outline.useChapters ?? true;
  const unitLabel = (num: number) => formatUnitShortLabel(num, useChapters);
  const unitLower = unitNounSingular(useChapters);

  const contentChapters = outline.chapters.filter((c) => !c.isAutoReferences);
  if (contentChapters.length === 0) {
    errors.push(`Outline must include at least one content ${unitLower}.`);
  }

  const seenNumbers = new Set<number>();
  for (const ch of outline.chapters) {
    if (seenNumbers.has(ch.number)) {
      errors.push(`Duplicate ${unitLower} number: ${unitLabel(ch.number)}.`);
    }
    seenNumbers.add(ch.number);
  }

  for (const ch of contentChapters) {
    if (ch.needsConfirmation && !ch.purposeConfirmed) {
      errors.push(
        `Confirm or edit the purpose of ${unitLabel(ch.number)} ("${ch.title}") before locking the outline.`
      );
    }
    if (ch.pageBudget < 1) {
      errors.push(
        `${unitLabel(ch.number)} ("${ch.title}") must have a page budget of at least 1 page.`
      );
    }
    if (ch.sections.length === 0) {
      errors.push(
        `${unitLabel(ch.number)} ("${ch.title}") must include at least one ${useChapters ? "section" : "subsection"} heading.`
      );
    }
  }

  const allocatedPages = contentChapters.reduce((sum, ch) => sum + ch.pageBudget, 0);
  const diff = Math.abs(allocatedPages - outline.targetPages);
  const varianceRatio = outline.targetPages > 0 ? diff / outline.targetPages : 0;
  const allowedPages = Math.max(
    outline.targetPages >= 50
      ? Math.floor(outline.targetPages * OUTLINE_BUDGET_TOLERANCE_RATIO)
      : 1,
    0
  );

  if (diff > allowedPages) {
    errors.push(
      `${useChapters ? "Chapter" : "Section"} page budgets sum to ${allocatedPages} pages, outside the 2% tolerance for target ${outline.targetPages} pages.`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    allocatedPages,
    varianceRatio,
  };
}
