import { describe, expect, it } from "vitest";
import { createDb } from "@/db/client";
import {
  createWizardDraftProject,
  getWizardStateForUser,
  saveWizardStepForUser,
} from "@/db/queries/wizard";
import { users } from "@/db/schema";
import { serializeWizardState } from "@/lib/wizard/http-handlers";
import { CoverDetailsSchema } from "@/lib/wizard/schema";
import { writingStyleForLevel } from "@/lib/writing/level-style";
import { createInMemoryD1 } from "./helpers/in-memory-d1";

describe("Pillar 4 — Writing complexity, study approach, and university cover fields", () => {
  it("modulates writingStyleForLevel across simplified, moderate, and advanced without breaking defaults", () => {
    const base = writingStyleForLevel("Undergraduate");
    expect(writingStyleForLevel("Undergraduate", "moderate")).toBe(base);

    const simplified = writingStyleForLevel("Undergraduate", "simplified");
    expect(simplified).toContain("simplified");
    expect(simplified).toContain("without losing scientific accuracy");
    expect(simplified.includes("\n")).toBe(false);

    const advanced = writingStyleForLevel("Undergraduate", "advanced");
    expect(advanced).toContain("advanced");
    expect(advanced).toContain("specialist readers");
    expect(advanced.includes("\n")).toBe(false);
  });

  it("persists writingComplexity, studyArchetype, and university cover fields across wizard steps with backward compatibility", async () => {
    const d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    const db = createDb(d1Ctx.d1);
    const now = new Date("2026-01-01T00:00:00Z");

    await db.insert(users).values({
      id: "usr_p4",
      email: "p4@uni.edu.ng",
      emailVerified: true,
      name: "Ike Somtochukwu",
      creditsBalance: 10,
      createdAt: now,
      updatedAt: now,
    });

    const draft = await createWizardDraftProject(db, "usr_p4", "project", now);
    expect(draft.settings.writingComplexity).toBe("moderate");
    expect(draft.settings.studyArchetype).toBe("auto");

    // Step 2: set Simplified style + lab experimental topic -> auto-seeds Materials and Methods
    const afterStep2 = await saveWizardStepForUser(
      db,
      "usr_p4",
      draft.project.id,
      {
        step: 2,
        title:
          "The Effect of Betavulgaris (Beetroot) on Oxidative Stress Markers During Chronic Local Dry Gin Administration in Male Wistar Rats",
        field: "Human Physiology",
        level: "Undergraduate",
        institution: "University of Port Harcourt",
        useChapters: true,
        isExperimental: true,
        experimentalDataMode: "user_provided",
        writingComplexity: "simplified",
        studyArchetype: "lab_experiment",
      },
      now
    );

    expect(afterStep2.settings.writingComplexity).toBe("simplified");
    expect(afterStep2.settings.studyArchetype).toBe("lab_experiment");
    expect(afterStep2.chapters.filter((c) => !c.isAutoReferences).map((c) => c.title)).toEqual([
      "Introduction",
      "Literature Review",
      "Materials and Methods",
      "Results",
      "Discussion, Conclusion and Recommendations",
    ]);

    // Step 7: save university cover fields (matricNumber, faculty, degreeStatement)
    const afterStep7 = await saveWizardStepForUser(
      db,
      "usr_p4",
      draft.project.id,
      {
        step: 7,
        font: "Times New Roman",
        fontSizePt: 12,
        lineSpacing: "double",
        marginsMm: 25,
        pageSize: "a4",
        pageNumbering: true,
        headingColor: "black",
        spelling: "uk",
        cover: {
          authorName: "Ike Somtochukwu Ernest",
          matricNumber: "U2019/4710023",
          institution: "University of Port Harcourt",
          faculty: "Faculty of Basic Medical Sciences",
          department: "Department of Human Physiology",
          supervisor: "Dr. A. O. Okafor",
          degreeStatement:
            "In Partial Fulfilment of the Requirements for the Award of Bachelor of Science (B.Sc.) Degree in Human Physiology",
          submissionDate: "December 2026",
        },
      },
      now
    );

    const hydrated = await getWizardStateForUser(db, "usr_p4", draft.project.id);
    expect(hydrated?.settings.cover.matricNumber).toBe("U2019/4710023");
    expect(hydrated?.settings.cover.faculty).toBe("Faculty of Basic Medical Sciences");
    expect(hydrated?.settings.cover.degreeStatement).toContain("Bachelor of Science");

    const serialized = serializeWizardState(afterStep7);
    expect(serialized.settings.writingComplexity).toBe("simplified");
    expect(serialized.settings.studyArchetype).toBe("lab_experiment");
    expect(serialized.settings.cover.matricNumber).toBe("U2019/4710023");

    // Legacy 5-field cover_json parses cleanly with empty string defaults
    const legacyCover = CoverDetailsSchema.parse({
      authorName: "Ada Lovelace",
      institution: "University of London",
      department: "Mathematics",
      supervisor: "Dr. Babbage",
      submissionDate: "May 2026",
    });
    expect(legacyCover.matricNumber).toBe("");
    expect(legacyCover.faculty).toBe("");
    expect(legacyCover.degreeStatement).toBe("");

    d1Ctx.close();
  });
});
