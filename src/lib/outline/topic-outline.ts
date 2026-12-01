import { z } from "zod";
import { CHAPTER_TYPES, CHAPTER_TYPE_TEMPLATES, type ChapterType } from "@/config/outline";
import type { LineSpacing, ProjectType } from "@/db/schema";
import { callLLM, hasConfiguredLlmProvider, type CallLLMContext } from "@/lib/ai/call-llm";
import {
  buildProjectOutlinePlan,
  calculateWordsPerPage,
  distributeWordsAcrossSections,
  type OutlineChapterPlan,
  type ProjectOutlinePlan,
} from "./planner";
import {
  getDefaultStructureForWork,
  resolveStudyArchetype,
  stripLeadingUnitPrefix,
  unitNounPlural,
  unitNounSingular,
  validatePureLiteratureStructure,
  type StudyArchetype,
} from "./structures";

const SuggestedUnitSchema = z.object({
  title: z.string().trim().min(3).max(160),
  chapterType: z.enum(CHAPTER_TYPES),
  purpose: z.string().trim().min(10).max(380),
  sections: z.array(z.string().trim().min(3).max(160)).min(2).max(8),
});

const SuggestedOutlineResponseSchema = z.object({
  units: z.array(SuggestedUnitSchema).min(3).max(8),
});

export interface TopicOutlineInput {
  workflowId: string;
  projectId: string;
  projectType: ProjectType;
  title: string;
  field?: string | null;
  level?: string | null;
  supervisorNotes?: string | null;
  isExperimental: boolean;
  useChapters: boolean;
  studyArchetype?: StudyArchetype | null;
  targetPages: number;
  lineSpacing: LineSpacing;
  fontSizePt?: number;
  subtopics?: string[];
  desiredUnitCount?: number;
}

function extractFirstJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return raw.slice(start, end + 1);
}

function buildDeterministicTopicFallback(input: TopicOutlineInput): ProjectOutlinePlan {
  const baseTemplates = getDefaultStructureForWork({
    type: input.projectType,
    isExperimental: input.isExperimental,
    useChapters: input.useChapters,
    level: input.level,
    title: input.title,
    field: input.field,
    studyArchetype: input.studyArchetype,
  });

  const cleanSubtopics = (input.subtopics ?? [])
    .map((s) => stripLeadingUnitPrefix(s))
    .filter((s) => s.length >= 4 && s.length <= 120);

  const enrichedUnits = baseTemplates.map((unit) => {
    if (
      !input.isExperimental &&
      cleanSubtopics.length >= 2 &&
      (unit.chapterType === "thematic_analysis" || unit.chapterType === "literature_review")
    ) {
      const injected = cleanSubtopics.slice(0, 3);
      const mergedSections =
        unit.chapterType === "literature_review"
          ? [
              unit.sections[0] ?? "Conceptual clarification",
              ...injected,
              "Synthesis of literature gaps",
            ]
          : [
              unit.sections[0] ?? "Historical and contextual background",
              ...injected,
              input.useChapters ? "Chapter summary" : "Summary of thematic insights",
            ];
      const candidateCheck = validatePureLiteratureStructure([
        { title: unit.title, chapterType: unit.chapterType, sections: mergedSections },
      ]);
      if (candidateCheck.valid) {
        return { ...unit, sections: mergedSections };
      }
    }
    return unit;
  });

  return buildProjectOutlinePlan({
    projectType: input.projectType,
    targetPages: input.targetPages,
    lineSpacing: input.lineSpacing,
    fontSizePt: input.fontSizePt ?? 12,
    isExperimental: input.isExperimental,
    useChapters: input.useChapters,
    chapters: [
      ...enrichedUnits.map((u) => ({
        number: u.number,
        title: u.title,
        chapterType: u.chapterType,
        brief: u.purpose,
        existingSections: u.sections,
        isAutoReferences: false,
      })),
      {
        number: enrichedUnits.length + 1,
        title: "References",
        chapterType: "references",
        isAutoReferences: true,
      },
    ],
  });
}

const GENERIC_LITERATURE_HEADING_RE =
  /^(?:conceptual|theoretical|mechanistic|biological|general|contextual|empirical|scholarly)\s+(?:overview|clarification|background|foundations?|framework|review|context|perspectives?|synthesis|summary)$|^(?:mechanistic\s+and\s+biological\s+background|conceptual\s+and\s+theoretical\s+(?:overview|framework|foundations?)|overview\s+of\s+(?:key\s+)?concepts?|background\s+of\s+(?:the\s+)?(?:study|literature)|review\s+of\s+(?:related\s+)?literature|general\s+literature\s+review|introduction\s+to\s+the\s+literature)$/i;

const CLOSING_LITERATURE_SECTION_RE =
  /\b(empirical\s+stud|prior\s+stud|related\s+stud|summary\s+of\s+(?:the\s+)?literature|research\s+gap|synthesis\s+of\s+(?:literature|gaps?)|literature\s+gap|chapter\s+summary)\b/i;

/**
 * Flags lazy generic Literature Review bucket headings (e.g. "Conceptual overview",
 * "Mechanistic and biological background") so the outline generator retries with
 * concrete topic-decomposed domain headings.
 */
export function detectGenericLiteratureHeadings(
  units: Array<{ title: string; chapterType: ChapterType; sections: string[] }>
): string[] {
  const flagged: string[] = [];
  for (const unit of units) {
    if (unit.chapterType !== "literature_review") continue;
    const genericInUnit = unit.sections.filter((sec) =>
      GENERIC_LITERATURE_HEADING_RE.test(sec.trim())
    );
    flagged.push(...genericInUnit);

    const substantiveTopicSections = unit.sections.filter(
      (sec) =>
        !GENERIC_LITERATURE_HEADING_RE.test(sec.trim()) &&
        !CLOSING_LITERATURE_SECTION_RE.test(sec.trim())
    );
    if (substantiveTopicSections.length < 2 && unit.sections.length >= 3) {
      flagged.push(
        `Insufficient topic-specific sections in "${unit.title}" (only ${substantiveTopicSections.length} substantive domain heading(s))`
      );
    }
  }
  return Array.from(new Set(flagged));
}

function buildPlanFromValidatedUnits(
  input: TopicOutlineInput,
  units: Array<{
    title: string;
    chapterType: ChapterType;
    purpose: string;
    sections: string[];
  }>
): ProjectOutlinePlan {
  const wordsPerPage = calculateWordsPerPage(input.lineSpacing, input.fontSizePt ?? 12);
  const weighted = units.map((u, idx) => ({
    number: idx + 1,
    title: stripLeadingUnitPrefix(u.title) || u.title.trim(),
    chapterType: u.chapterType,
    purpose: u.purpose.trim(),
    sections: u.sections
      .map((s) => stripLeadingUnitPrefix(s) || s.trim())
      .filter((s) => s.length >= 2),
    weight: CHAPTER_TYPE_TEMPLATES[u.chapterType].defaultWeight || 14,
  }));

  const totalWeight = weighted.reduce((sum, item) => sum + item.weight, 0) || 1;
  const effectiveTarget = Math.max(weighted.length, input.targetPages);
  let remainingPages = effectiveTarget;

  const plannedChapters: OutlineChapterPlan[] = weighted.map((item, idx) => {
    const isLast = idx === weighted.length - 1;
    const minLeftForRest = weighted.length - 1 - idx;
    const proportional = Math.max(1, Math.round((item.weight / totalWeight) * effectiveTarget));
    const pageBudget = isLast
      ? Math.max(1, remainingPages)
      : Math.min(proportional, Math.max(1, remainingPages - minLeftForRest));
    remainingPages -= pageBudget;

    const wordBudget = pageBudget * wordsPerPage;
    return {
      number: item.number,
      title: item.title,
      chapterType: item.chapterType,
      isAutoReferences: false,
      inferredPurpose: item.purpose,
      needsConfirmation: false,
      purposeConfirmed: true,
      pageBudget,
      wordBudget,
      sections: distributeWordsAcrossSections(
        item.sections.length > 0 ? item.sections : ["Overview and context", "Core analysis"],
        wordBudget,
        { chapterType: item.chapterType }
      ),
    };
  });

  plannedChapters.push({
    number: plannedChapters.length + 1,
    title: "References",
    chapterType: "references",
    isAutoReferences: true,
    inferredPurpose: CHAPTER_TYPE_TEMPLATES.references.defaultPurpose,
    needsConfirmation: false,
    purposeConfirmed: true,
    pageBudget: 0,
    wordBudget: 0,
    sections: [],
  });

  return {
    projectType: input.projectType,
    useChapters: input.useChapters,
    isExperimental: input.isExperimental,
    targetPages: input.targetPages,
    wordsPerPage,
    chapters: plannedChapters,
    assignmentPlans: [],
  };
}

export function buildTopicOutlinePrompts(input: TopicOutlineInput): {
  system: string;
  user: string;
} {
  const unitSingular = unitNounSingular(input.useChapters);
  const unitPlural = unitNounPlural(input.useChapters);
  const subPlural = input.useChapters ? "sections" : "subsections";
  const archetype = resolveStudyArchetype({
    isExperimental: input.isExperimental,
    explicitArchetype: input.studyArchetype,
    title: input.title,
    field: input.field,
  });
  const defaultUnits = getDefaultStructureForWork({
    type: input.projectType,
    isExperimental: input.isExperimental,
    useChapters: input.useChapters,
    level: input.level,
    title: input.title,
    field: input.field,
    studyArchetype: archetype,
  });
  const targetCount = Math.max(4, Math.min(7, input.desiredUnitCount ?? defaultUnits.length));

  const allowedTypes = input.isExperimental
    ? [
        "introduction",
        "literature_review",
        "theoretical_framework",
        "methodology",
        "results",
        "discussion",
        "conclusion",
        ...(input.projectType === "project"
          ? ["system_analysis", "system_design", "implementation", "testing"]
          : []),
      ]
    : [
        "introduction",
        "literature_review",
        "theoretical_framework",
        "thematic_analysis",
        "critical_analysis",
        "conclusion",
      ];

  const workFormatGuidance =
    input.projectType === "research"
      ? input.useChapters
        ? "Format: Chaptered academic research paper. Formulate topic-specific chapter titles and aligned section headings."
        : "Format: Standard journal-style academic research paper WITHOUT chapters. Formulate concise numbered top-level paper sections and aligned subsections (2 to 4 subsections each). NEVER use the word 'Chapter' in any title, purpose, or subsection."
      : input.projectType === "project"
        ? input.isExperimental
          ? `Format: Final-year undergraduate empirical project (${input.useChapters ? "5 formal chapters" : "5 continuous numbered sections"}).`
          : `Format: Non-experimental / library-based final-year project (${input.useChapters ? "5 chapters following Nigerian/international humanities, law, social-science, and theoretical project standards" : "5 continuous numbered sections"}). Keep Introduction as ${unitSingular} 1, Literature Review & Theoretical Framework as ${unitSingular} 2, topic-specific Thematic/Contextual/Doctrinal/Historical Analysis as ${unitSingular} 3, Critical Evaluation & Comparative Synthesis as ${unitSingular} 4, and Summary, Conclusion and Recommendations as ${unitSingular} 5.`
        : input.isExperimental
          ? `Format: Academic thesis / dissertation with primary empirical investigation (${input.useChapters ? "6 formal chapters separating Results and Discussion" : "6 continuous numbered sections"}).`
          : `Format: Theoretical / library-based academic thesis (${input.useChapters ? "6 formal chapters with dedicated Theoretical Framework, Thematic Analysis, and Critical Discussion" : "6 continuous numbered sections"}).`;

  const archetypeGuidance =
    archetype === "lab_experiment"
      ? [
          "STUDY ARCHETYPE: LABORATORY / BIOMEDICAL EXPERIMENT.",
          "- Title the methodology unit 'Materials and Methods' (NOT social-science survey methodology).",
          "- Tailor every Methodology subsection heading directly to the exact organism/model, test substances/extracts, and assays implied by the topic (e.g. 'Animal model and acclimatisation', 'Procurement and preparation of <test agent>', 'Collection and preparation of <plant/drug extract>', 'Experimental design and grouping', 'Biochemical assay procedures', 'Statistical analysis and ethical considerations') — avoid generic boilerplate like 'Collection and preparation of test materials'.",
          "- NEVER include survey headings like 'Population and sampling strategy', 'Questionnaires', 'Data collection instruments', or 'Validity and reliability'.",
          "- Keep Results focused on actual experimental parameters/markers with 3 clean subsections (do NOT create a separate generic 'Tables and figures' subsection), anchored strictly to the outcome domain stated in the topic (e.g. 'Overview of experimental observations', 'Primary oxidative stress marker findings', 'Comparative analysis across experimental groups') — NEVER invent unmentioned measurements such as 'body weight', 'organ weights', 'histopathology', or extra biomarkers not named in the topic, because the user supplies the actual measured dataset later.",
          "- Keep the final Conclusion/Discussion unit tight (3 distinct subsections: Discussion of findings, Conclusion, Recommendations) so points are never repeated across overlapping sections.",
        ]
      : archetype === "technical_engineering"
        ? [
            "STUDY ARCHETYPE: TECHNICAL / ENGINEERING / DATA-COMPUTATIONAL ANALYSIS.",
            "- Title the methodology unit around technical workflow/methods tailored to the topic (e.g. 'Methodology and Processing Workflow' or 'System Design and Methodology').",
            "- Tailor every technical Methodology subsection directly to the topic's actual datasets, models, algorithms, or physical measurements rather than generic placeholders.",
            "- NEVER include social-science survey headings like 'Population and sampling strategy' or 'Questionnaires'.",
            "- Keep Results focused on technical outputs, comparative evaluation, and sensitivity/error analysis (3 focused subsections).",
          ]
        : archetype === "survey_empirical"
          ? [
              "STUDY ARCHETYPE: EMPIRICAL / FIELD / SURVEY STUDY.",
              "- Include authentic, topic-tailored research design, population & sampling, instruments/protocols, validity & reliability, data analysis methods, and ethics.",
              "- Keep Results organized clearly by research objectives/questions without duplicating a separate 'Tables and figures' catch-all subsection.",
            ]
          : [];

  const literatureReviewBlueprint = [
    `LITERATURE REVIEW TOPIC-DECOMPOSITION CONTRACT (${input.useChapters ? "5 to 7" : "3 to 5"} STEP-BY-STEP THEMATIC ${subPlural.toUpperCase()}):`,
    "- Decompose the Literature Review step-by-step around the ACTUAL subjects, variables, interventions, stressors, technologies, theories, or systems named in the user's topic.",
    "- Follow a clear pedagogical progression from foundational concepts to their interaction: (1) Primary subject, intervention, or system named in the topic; (2) Problem domain, exposure, stressor, or context named in the topic; (3) Core biological, physical, theoretical, or analytical mechanism and key evaluation indicators; (4) Direct interaction or mechanism linking the primary subject to the outcome; (5) Focused synthesis of closely related empirical studies; (6) Brief summary of literature and research gap.",
    "- HARD PROHIBITION: NEVER use lazy generic bucket headings in Literature Review such as 'Conceptual overview', 'Conceptual clarification', 'Mechanistic and biological background', 'Theoretical overview', 'Overview of key concepts', 'General background', or 'Review of related literature'. Every core Literature Review heading MUST explicitly name the real subject matter from the user's topic.",
  ];

  const studyModeRules = input.isExperimental
    ? [
        "STUDY MODE: EXPERIMENTAL / EMPIRICAL STUDY.",
        `Include appropriate empirical Methodology and Results ${unitPlural} tailored specifically to the topic and field.`,
        ...literatureReviewBlueprint,
        ...archetypeGuidance,
      ]
    : [
        "STUDY MODE: PURE LITERATURE / DESK RESEARCH (NON-EXPERIMENTAL).",
        "HARD PROHIBITIONS (MUST OBEY): This study has NO experiments, NO lab assays, NO field surveys, NO questionnaires, NO sample sizes, and NO original empirical data.",
        "- NEVER include a 'Results', 'Results and Discussion', 'Results and Findings', or 'Data Presentation' unit.",
        "- NEVER use chapterType 'results'.",
        "- NEVER include empirical survey/lab subsections such as 'Population and sampling strategy', 'Data collection instruments', 'Questionnaires', 'Validity and reliability', 'Research questions and hypotheses', 'Statistical analysis', or 'Primary empirical findings'.",
        ...literatureReviewBlueprint,
        "- Formulate rich, topic-specific conceptual, theoretical, thematic, historical, comparative, policy, or critical-evaluation titles and subheadings drawn directly from the topic.",
      ];

  const system = [
    `You are an academic curriculum and manuscript architect designing an authentic ${input.projectType} outline.`,
    workFormatGuidance,
    ...studyModeRules,
    `Create exactly ${targetCount} top-level content ${unitPlural} (do NOT include References; References is appended automatically).`,
    `For each ${unitSingular}, tailor the title (except standard Introduction / Conclusion where appropriate, though even middle ${unitPlural} MUST be clearly tailored to the user's exact topic) AND tailor every ${subPlural.slice(0, -1)} heading to fit the topic directly.`,
    "Strip any 'Chapter 1:' or '1.' numbering prefix from titles and section headings (numbering is applied automatically).",
    `Use ONLY these chapterType values: ${allowedTypes.join(", ")}.`,
    "Do not use em-dashes in any title, purpose, or heading.",
    'Return ONLY a single valid JSON object matching: { "units": [{ "title": "...", "chapterType": "...", "purpose": "1 concise sentence starting with This chapter will... or This section will...", "sections": ["...", "..."] }] }.',
  ].join("\n");

  const user = [
    `Topic: ${input.title.trim()}`,
    `Work type: ${input.projectType}`,
    `Uses chapters: ${input.useChapters ? "Yes (formal chapters)" : "No (continuous numbered paper sections)"}`,
    `Experimental / primary data: ${input.isExperimental ? "Yes" : "No (pure literature / library study)"}`,
    `Target pages: ${input.targetPages}`,
    input.field?.trim() ? `Field of study: ${input.field.trim()}` : "",
    input.level?.trim() ? `Academic level: ${input.level.trim()}` : "",
    input.supervisorNotes?.trim() ? `Supervisor notes: ${input.supervisorNotes.trim()}` : "",
    input.subtopics && input.subtopics.length > 0
      ? `Discovered research subtopics from literature sweep:\n${input.subtopics.map((s) => `- ${s}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  return { system, user };
}

/**
 * Generates a topic-tailored outline plan aligned with (projectType, isExperimental, useChapters).
 * Uses callLLM when configured and validates strictly against pure-literature and chapter-mode
 * invariants, falling back cleanly to deterministic topic-aware structures if unavailable.
 */
export async function generateTopicTailoredOutline(
  input: TopicOutlineInput,
  llmCtx?: CallLLMContext
): Promise<{ plan: ProjectOutlinePlan; usedAi: boolean }> {
  const cleanTitle = input.title.trim();
  const isRealTopic = cleanTitle.length >= 5 && !/^untitled\s+/i.test(cleanTitle);

  if (!llmCtx || !isRealTopic || !hasConfiguredLlmProvider(llmCtx.env)) {
    return {
      plan: buildDeterministicTopicFallback(input),
      usedAi: false,
    };
  }

  const prompts = buildTopicOutlinePrompts(input);

  const attemptGenerate = async (
    extraCorrection?: string,
    attemptIndex = 0
  ): Promise<Array<{
    title: string;
    chapterType: ChapterType;
    purpose: string;
    sections: string[];
  }> | null> => {
    const userMsg = extraCorrection
      ? `${prompts.user}\n\nCORRECTION REQUIRED:\n${extraCorrection}`
      : prompts.user;

    const res = await callLLM(
      {
        workflowId: input.workflowId,
        projectId: input.projectId,
        step: attemptIndex === 0 ? "topic_outline_suggest" : `topic_outline_retry_${attemptIndex}`,
        task: "classify",
        system: prompts.system,
        messages: [{ role: "user", content: userMsg }],
        maxTokens: 2800,
        temperature: 0.25,
        timeoutMs: 45_000,
        spendCapUsd: 0.25,
      },
      llmCtx
    );

    const jsonSlice = extractFirstJsonObject(res.text);
    if (!jsonSlice) return null;
    const parsed = SuggestedOutlineResponseSchema.safeParse(JSON.parse(jsonSlice));
    if (!parsed.success) return null;

    return parsed.data.units.map((u) => {
      const cleanedTitle = stripLeadingUnitPrefix(u.title) || u.title.trim();
      const cleanedPurpose = input.useChapters
        ? u.purpose.trim()
        : u.purpose
            .trim()
            .replace(/\bthis chapter\b/gi, "this section")
            .replace(/\bchapters\b/gi, "sections");
      const cleanedSections = u.sections
        .map((s) => stripLeadingUnitPrefix(s) || s.trim())
        .filter((s) => s.length >= 2);
      const safeType: ChapterType =
        !input.isExperimental && u.chapterType === "results" ? "critical_analysis" : u.chapterType;
      return {
        title: cleanedTitle,
        chapterType: safeType,
        purpose: cleanedPurpose,
        sections: cleanedSections,
      };
    });
  };

  try {
    let sanitizedUnits = await attemptGenerate(undefined, 0);
    if (sanitizedUnits) {
      const genericIssues = detectGenericLiteratureHeadings(sanitizedUnits);
      const pureLitCheck = !input.isExperimental
        ? validatePureLiteratureStructure(sanitizedUnits)
        : { valid: true, violations: [] as string[] };

      if (genericIssues.length > 0 || !pureLitCheck.valid) {
        const correctionLines = [
          genericIssues.length > 0
            ? `Your previous Literature Review used generic placeholder headings that were rejected: ${genericIssues.join("; ")}. Replace them with 5 to 6 concrete, step-by-step topic-specific headings that explicitly name the subjects, variables, mechanisms, or systems from "${cleanTitle}".`
            : "",
          !pureLitCheck.valid
            ? `Your previous outline violated pure-literature rules: ${pureLitCheck.violations.join("; ")}. Remove all empirical/experimental headings.`
            : "",
        ]
          .filter(Boolean)
          .join("\n");

        const retried = await attemptGenerate(correctionLines, 1);
        if (retried) {
          sanitizedUnits = retried;
        }
      }

      if (!input.isExperimental) {
        const guard = validatePureLiteratureStructure(sanitizedUnits);
        if (!guard.valid) {
          return {
            plan: buildDeterministicTopicFallback(input),
            usedAi: false,
          };
        }
      }

      return {
        plan: buildPlanFromValidatedUnits(input, sanitizedUnits),
        usedAi: true,
      };
    }
  } catch {
    // Non-fatal: fall back cleanly to deterministic structure below
  }

  return {
    plan: buildDeterministicTopicFallback(input),
    usedAi: false,
  };
}
