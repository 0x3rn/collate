import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  estimateChapterCredits,
  estimateRevisionCredits,
  estimateSingleSectionRevisionCredits,
} from "@/config/pricing";
import { createDb, type AppDb } from "@/db/client";
import { createWizardDraftProject } from "@/db/queries/wizard";
import {
  chapters,
  creditReservations,
  projectDatasets,
  questions,
  sections,
  users,
} from "@/db/schema";
import {
  handleSignIn,
  handleSignUp,
  handleVerifyEmail,
  type HttpAuthDeps,
} from "@/lib/auth/http-handlers";
import type { EmailMessage, EmailSender } from "@/lib/email/mailer";
import { detectLooksLikeCsv, hasUserExperimentalData } from "@/lib/writing/chapter-instructions";
import {
  handleApproveChapter,
  handleRequestChapterChanges,
  handleSaveChapterInstructions,
  handleStartAssignment,
  handleStartChapter,
  handleUploadProjectDataset,
} from "@/lib/writing/http-handlers";
import { createInMemoryD1, type InMemoryD1Context } from "./helpers/in-memory-d1";

function createTestMailer() {
  const sent: EmailMessage[] = [];
  const mailer: EmailSender = {
    async send(msg) {
      sent.push(msg);
      return { ok: true, provider: "console", messageId: `m_${sent.length}` };
    },
  };
  return { sent, mailer };
}

function extractToken(text: string): string {
  const match = text.match(/token=([^\s&]+)/);
  if (!match?.[1]) throw new Error("Token not found");
  return decodeURIComponent(match[1]);
}

describe("Phase 7 — Chapter & CSV Dataset HTTP API (NN-8 gating, idempotency & IDOR)", () => {
  let d1Ctx: InMemoryD1Context;
  let db: AppDb;
  let sent: EmailMessage[];
  let authDeps: HttpAuthDeps;
  const now = new Date("2026-11-22T09:00:00.000Z");

  beforeEach(() => {
    d1Ctx = createInMemoryD1();
    d1Ctx.applyMigrations();
    db = createDb(d1Ctx.d1);
    const mail = createTestMailer();
    sent = mail.sent;
    authDeps = {
      db,
      mailer: mail.mailer,
      appUrl: "https://collate.app",
      appEnv: "prod",
      turnstileSecretKey: "test-secret",
      nowFn: () => now,
      fetchFn: async () => Response.json({ success: true }),
    };
  });

  afterEach(() => {
    d1Ctx.close();
  });

  async function signUpCookie(name: string, email: string, password: string) {
    await handleSignUp(
      new Request("https://collate.app/api/auth/signup", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://collate.app" },
        body: JSON.stringify({ name, email, password, turnstileToken: "ok", acceptTerms: true }),
      }),
      authDeps
    );
    const tok = extractToken(sent[sent.length - 1]!.text);
    await handleVerifyEmail(
      new Request("https://collate.app/api/auth/verify-email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://collate.app" },
        body: JSON.stringify({ token: tok }),
      }),
      authDeps
    );
    const res = await handleSignIn(
      new Request("https://collate.app/api/auth/signin", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://collate.app" },
        body: JSON.stringify({ email, password, turnstileToken: "ok" }),
      }),
      authDeps
    );
    const json = (await res.json()) as { user: { id: string } };
    return {
      cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "",
      userId: json.user.id,
    };
  }

  it("enforces NN-8 sequential gating, double-click idempotency, revisions, CSV upload & two-user isolation", async () => {
    const alice = await signUpCookie("Alice", "alice.ch@uni.edu", "quiet autumn paper desk");
    const bob = await signUpCookie("Bob", "bob.ch@uni.edu", "steady winter stone arch");

    const draft = await createWizardDraftProject(db, alice.userId, "thesis", now);
    const projectId = draft.project.id;
    const ch1 = draft.chapters.find((c) => c.number === 1)!;
    const ch2 = draft.chapters.find((c) => c.number === 2)!;

    const launchedParams: Array<Record<string, unknown>> = [];
    let launchCount = 0;
    const launcher = {
      async create(opts: { params: Record<string, unknown> }) {
        launchCount++;
        launchedParams.push(opts.params);
        return { id: `wf_ch_${launchCount}` };
      },
    };
    const storedCsv = new Map<string, string>();
    const bucket = {
      async put(key: string, val: unknown) {
        storedCsv.set(key, String(val));
      },
    };

    const deps = { ...authDeps, workflowLauncher: launcher, bucket };

    const bobStart = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: bob.cookie },
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(bobStart.status).toBe(404);

    const ch2Early = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch2.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch2.id,
      deps
    );
    expect(ch2Early.status).toBe(409);

    // Zero credits -> 402 Payment Required and workflow never launches
    const noCreditsStart = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(noCreditsStart.status).toBe(402);
    expect(launchCount).toBe(0);

    // Grant Alice 100 credits
    await db.update(users).set({ creditsBalance: 100 }).where(eq(users.id, alice.userId));

    const ch1Start1 = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(ch1Start1.status).toBe(202);
    expect(launchCount).toBe(1);
    expect(launchedParams[0]?.reservationId).toBeTruthy();

    const ch1Cost = estimateChapterCredits(ch1.pageBudget);
    const [aliceAfterCh1] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(aliceAfterCh1?.creditsBalance).toBe(100 - ch1Cost);

    const ch1Start2 = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch1.id,
      deps
    );
    const dupJson = (await ch1Start2.json()) as { alreadyRunning: boolean };
    expect(dupJson.alreadyRunning).toBe(true);
    expect(launchCount).toBe(1);
    // Double-click must NOT deduct credits again
    const [aliceAfterDup] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(aliceAfterDup?.creditsBalance).toBe(100 - ch1Cost);

    await db.update(chapters).set({ status: "ready" }).where(eq(chapters.id, ch1.id));

    const approveRes = await handleApproveChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/approve`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(approveRes.status).toBe(200);

    const ch2Start = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch2.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch2.id,
      deps
    );
    expect(ch2Start.status).toBe(202);
    expect(launchCount).toBe(2);

    const reviseRes = await handleRequestChapterChanges(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/revise`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://collate.app",
          cookie: alice.cookie,
        },
        body: JSON.stringify({ instructions: "Add stronger empirical comparisons in section 2." }),
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(reviseRes.status).toBe(202);
    expect(launchCount).toBe(3);

    const ch2Cost = estimateChapterCredits(ch2.pageBudget);
    const revCost = estimateRevisionCredits(ch1.pageBudget);
    expect(revCost).toBe(ch1Cost);
    const [aliceAfterRev] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(aliceAfterRev?.creditsBalance).toBe(100 - ch1Cost - ch2Cost - revCost);

    // Targeted single-section revision deducts strictly fewer proportional credits & lower spendCapUsd
    await db
      .update(chapters)
      .set({ status: "ready", pageBudget: 8 })
      .where(eq(chapters.id, ch1.id));
    await db.insert(sections).values([
      {
        id: "sec_api_1",
        chapterId: ch1.id,
        orderIndex: 1,
        heading: "Background of the study",
        wordBudget: 500,
        status: "verified",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "sec_api_2",
        chapterId: ch1.id,
        orderIndex: 2,
        heading: "Statement of the problem",
        wordBudget: 500,
        status: "verified",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "sec_api_3",
        chapterId: ch1.id,
        orderIndex: 3,
        heading: "Aim and objectives",
        wordBudget: 500,
        status: "verified",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "sec_api_4",
        chapterId: ch1.id,
        orderIndex: 4,
        heading: "Scope and delimitations",
        wordBudget: 500,
        status: "verified",
        createdAt: now,
        updatedAt: now,
      },
    ]);
    const balBeforeSecRev = aliceAfterRev!.creditsBalance;
    const secRevRes = await handleRequestChapterChanges(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/revise`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://collate.app",
          cookie: alice.cookie,
        },
        body: JSON.stringify({
          instructions: "Clarify sampling scope in this section.",
          targetSectionHeadings: ["Scope and delimitations"],
        }),
      }),
      projectId,
      ch1.id,
      deps
    );
    expect(secRevRes.status).toBe(202);
    const expectedSecCost = estimateSingleSectionRevisionCredits(8, 4);
    expect(expectedSecCost).toBe(2);
    expect(expectedSecCost).toBeLessThan(estimateChapterCredits(8));
    expect(launchedParams[launchCount - 1]?.spendCapUsd).toBe(0.75);
    const [aliceAfterSecRev] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(aliceAfterSecRev?.creditsBalance).toBe(balBeforeSecRev - expectedSecCost);

    // Active workflow instance guard: if chapter was marked needs_attention while its workflow
    // is still running in Cloudflare, Resume must NOT launch a second concurrent workflow
    await db
      .update(chapters)
      .set({ status: "needs_attention", workflowInstanceId: "wf_still_running" })
      .where(eq(chapters.id, ch1.id));
    const countBeforeGuard = launchCount;
    const guardRes = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch1.id,
      {
        ...deps,
        workflowLauncher: {
          ...launcher,
          async get() {
            return {
              async status() {
                return { status: "running" };
              },
            };
          },
        },
      }
    );
    expect(guardRes.status).toBe(202);
    const guardJson = (await guardRes.json()) as { alreadyRunning: boolean };
    expect(guardJson.alreadyRunning).toBe(true);
    expect(launchCount).toBe(countBeforeGuard);
    await db
      .update(chapters)
      .set({ status: "approved", workflowInstanceId: null })
      .where(eq(chapters.id, ch1.id));

    // If workflow launcher fails, reservation is immediately refunded and chapter status reverts
    await db.update(chapters).set({ status: "ready" }).where(eq(chapters.id, ch2.id));
    const ch3 = draft.chapters.find((c) => c.number === 3)!;
    const balanceBeforeLaunchCrash = aliceAfterSecRev!.creditsBalance;
    const failingRes = await handleStartChapter(
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch3.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      }),
      projectId,
      ch3.id,
      {
        ...deps,
        workflowLauncher: {
          async create() {
            throw new Error("Simulated Cloudflare Workflows outage");
          },
        },
      }
    );
    expect(failingRes.status).toBe(500);
    const [aliceAfterRefund] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(aliceAfterRefund?.creditsBalance).toBe(balanceBeforeLaunchCrash);
    const [ch3Row] = await db.select().from(chapters).where(eq(chapters.id, ch3.id));
    expect(ch3Row?.status).toBe("not_started");
    const refundedRows = await db
      .select()
      .from(creditReservations)
      .where(eq(creditReservations.chapterId, ch3.id));
    expect(refundedRows[0]?.status).toBe("refunded");

    const uploadRes = await handleUploadProjectDataset(
      new Request(`https://collate.app/api/projects/${projectId}/datasets`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://collate.app",
          cookie: alice.cookie,
        },
        body: JSON.stringify({
          filename: "clinic_uptime.csv",
          csvContent: "region,uptime\nKano,96\nLagos,98\n",
        }),
      }),
      projectId,
      deps
    );
    expect(uploadRes.status).toBe(201);
    expect(storedCsv.size).toBe(1);

    const badUpload = await handleUploadProjectDataset(
      new Request(`https://collate.app/api/projects/${projectId}/datasets`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://collate.app",
          cookie: alice.cookie,
        },
        body: JSON.stringify({ filename: "evil.exe", csvContent: "a,b\n1,2" }),
      }),
      projectId,
      deps
    );
    expect(badUpload.status).toBe(400);
  });

  it("saves, updates, validates, and clears pre-start chapter instructions + CSV/Markdown files only for unstarted chapters with IDOR and CSRF protection", async () => {
    const alice = await signUpCookie("Alice Instr", "instr-alice@uni.edu", "Str0ngPass!1");
    const bob = await signUpCookie("Bob Instr", "instr-bob@uni.edu", "Str0ngPass!2");

    const draft = await createWizardDraftProject(
      db,
      alice.userId,
      "thesis",
      now,
      "Effect of Beta vulgaris on Oxidative Stress Biomarkers",
      { isExperimental: true }
    );
    const projectId = draft.project.id;
    const ch1 = draft.chapters.find((c) => c.number === 1)!;
    const ch4 = draft.chapters.find((c) => c.chapterType === "results")!;
    const refCh = draft.chapters.find((c) => c.isAutoReferences)!;

    // Pure CSV/data heuristics
    expect(detectLooksLikeCsv("group,mda,gsh\nControl,4.2,12.1\nTreated,2.5,18.4")).toBe(true);
    expect(detectLooksLikeCsv("| Group | MDA |\n| --- | --- |\n| Control | 4.2 |")).toBe(false);
    expect(
      hasUserExperimentalData({
        userInstructions: "| Group | MDA |\n| --- | --- |\n| Control | 4.2 |",
      })
    ).toBe(true);

    const makePut = (
      chapterId: string,
      body: Record<string, unknown>,
      cookie = alice.cookie,
      origin = "https://collate.app"
    ) =>
      handleSaveChapterInstructions(
        new Request(
          `https://collate.app/api/projects/${projectId}/chapters/${chapterId}/instructions`,
          {
            method: "PUT",
            headers: {
              "content-type": "application/json",
              origin,
              cookie,
            },
            body: JSON.stringify(body),
          }
        ),
        projectId,
        chapterId,
        {
          ...authDeps,
          bucket: {
            async put() {
              // captured cleanly
            },
          },
        }
      );

    // 1. CSRF blocked
    const csrfRes = await makePut(
      ch1.id,
      { instructions: "Focus on West Africa." },
      alice.cookie,
      "https://evil.example"
    );
    expect(csrfRes.status).toBe(403);

    // 2. IDOR blocked (Bob cannot modify Alice's chapter)
    const idorRes = await makePut(ch1.id, { instructions: "Focus on West Africa." }, bob.cookie);
    expect(idorRes.status).toBe(404);

    // 3. Auto-References chapter rejected (409)
    const refRes = await makePut(refCh.id, { instructions: "Custom refs" });
    expect(refRes.status).toBe(409);

    // 4. Reject invalid extension and binary null bytes
    const badExtRes = await makePut(ch1.id, {
      attachmentFilename: "../../malware.exe",
      attachmentContent: "bad",
    });
    expect(badExtRes.status).toBe(400);

    const binaryRes = await makePut(ch1.id, {
      attachmentFilename: "notes.md",
      attachmentContent: "hello\u0000world",
    });
    expect(binaryRes.status).toBe(400);

    // 5. Save Markdown instructions + uploaded .md file on unstarted Chapter 1
    const mdSaveRes = await makePut(ch1.id, {
      instructions: "Emphasize ethnobotanical use of beetroot in Nigeria.",
      attachmentFilename: "chapter1_notes.md",
      attachmentContent:
        "### Lab context\n- Male Wistar rats (180-220 g)\n- 28-day dosing protocol",
    });
    expect(mdSaveRes.status).toBe(200);
    const mdSaveJson = (await mdSaveRes.json()) as {
      ok: boolean;
      userInstructions: string;
      userAttachmentName: string;
      userAttachmentKind: string;
    };
    expect(mdSaveJson.ok).toBe(true);
    expect(mdSaveJson.userAttachmentName).toBe("chapter1_notes.md");
    expect(mdSaveJson.userAttachmentKind).toBe("markdown");
    expect(mdSaveJson.userInstructions).toContain("ethnobotanical use of beetroot");
    expect(mdSaveJson.userInstructions).toContain("28-day dosing protocol");

    // 6. Save CSV experimental data on unstarted Results chapter -> computes summary tables + mirrors into project_datasets
    const csvSaveRes = await makePut(ch4.id, {
      instructions: "Highlight the significant reduction in hepatic MDA.",
      attachmentFilename: "wistar_oxidative_stress.csv",
      attachmentContent:
        "group,mda_nmol_ml,gsh_u_mg\nControl,2.1,18.4\nGinOnly,5.8,9.2\nGinPlusBeetroot,2.9,16.1\n",
    });
    expect(csvSaveRes.status).toBe(200);
    const csvSaveJson = (await csvSaveRes.json()) as {
      ok: boolean;
      hasDataTables: boolean;
      csvStats: { rowCount: number; columnCount: number } | null;
    };
    expect(csvSaveJson.ok).toBe(true);
    expect(csvSaveJson.hasDataTables).toBe(true);
    expect(csvSaveJson.csvStats).toEqual({ rowCount: 3, columnCount: 3 });

    const [ch4Row] = await db.select().from(chapters).where(eq(chapters.id, ch4.id));
    expect(ch4Row?.userAttachmentName).toBe("wistar_oxidative_stress.csv");
    expect(ch4Row?.userAttachmentKind).toBe("csv");
    expect(ch4Row?.userDataSummaryMarkdown).toContain("mda_nmol_ml");
    expect(ch4Row?.userDataSummaryMarkdown).toContain("Descriptive Statistics");

    const mirroredDatasets = await db
      .select()
      .from(projectDatasets)
      .where(eq(projectDatasets.projectId, projectId));
    expect(mirroredDatasets).toHaveLength(1);
    expect(mirroredDatasets[0]?.filename).toBe("wistar_oxidative_stress.csv");

    // 7. Pasted raw CSV directly in instructions box (no file upload) also computes summary tables automatically
    const pastedCsvRes = await makePut(ch1.id, {
      instructions: "group,mda,gsh\nControl,2.1,18.4\nTreated,2.8,16.2",
    });
    expect(pastedCsvRes.status).toBe(200);
    const [ch1Pasted] = await db.select().from(chapters).where(eq(chapters.id, ch1.id));
    expect(ch1Pasted?.userDataSummaryMarkdown).toContain("Descriptive Statistics");

    // 8. Clear instructions back to null cleanly
    const clearRes = await makePut(ch1.id, { instructions: "", keepExistingAttachment: false });
    expect(clearRes.status).toBe(200);
    const [ch1Cleared] = await db.select().from(chapters).where(eq(chapters.id, ch1.id));
    expect(ch1Cleared?.userInstructions).toBeNull();
    expect(ch1Cleared?.userAttachmentName).toBeNull();
    expect(ch1Cleared?.userDataSummaryMarkdown).toBeNull();

    // 9. Reject once chapter has started (status !== "not_started")
    await db.update(chapters).set({ status: "ready" }).where(eq(chapters.id, ch1.id));
    const startedRes = await makePut(ch1.id, { instructions: "Too late" });
    expect(startedRes.status).toBe(409);
  });

  it("prevents concurrent double-click races from double-charging or launching duplicate workflows on start, revise, and assignment", async () => {
    const alice = await signUpCookie("Alice Race", "alice.race@uni.edu", "quiet river cedar lamp");
    await db.update(users).set({ creditsBalance: 500 }).where(eq(users.id, alice.userId));

    const draft = await createWizardDraftProject(db, alice.userId, "project", now);
    const projectId = draft.project.id;
    const ch1 = draft.chapters.find((c) => c.number === 1)!;

    const launched: Array<{ id?: string; params: Record<string, unknown> }> = [];
    const launcher = {
      async create(opts: { id?: string; params: Record<string, unknown> }) {
        launched.push(opts);
        return { id: opts.id ?? `wf_${launched.length}` };
      },
    };
    const deps = { ...authDeps, workflowLauncher: launcher };

    // 1. Concurrent double-click on handleStartChapter
    const makeStartReq = () =>
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      });

    const [startA, startB] = await Promise.all([
      handleStartChapter(makeStartReq(), projectId, ch1.id, deps),
      handleStartChapter(makeStartReq(), projectId, ch1.id, deps),
    ]);
    expect(startA.status).toBe(202);
    expect(startB.status).toBe(202);
    const startBodies = (await Promise.all([startA.json(), startB.json()])) as Array<{
      ok: boolean;
      alreadyRunning?: boolean;
      runId?: string;
    }>;
    expect(startBodies.filter((b) => b.alreadyRunning === false)).toHaveLength(1);
    expect(startBodies.filter((b) => b.alreadyRunning === true)).toHaveLength(1);
    expect(launched).toHaveLength(1);
    expect(launched[0]?.id).toBe(launched[0]?.params.runId);

    const startResRows = await db
      .select()
      .from(creditReservations)
      .where(eq(creditReservations.chapterId, ch1.id));
    expect(startResRows).toHaveLength(1);
    const expectedStartCost = estimateChapterCredits(ch1.pageBudget);
    const [afterStartUser] = await db.select().from(users).where(eq(users.id, alice.userId));
    expect(afterStartUser?.creditsBalance).toBe(500 - expectedStartCost);

    // 2. Concurrent double-click on handleRequestChapterChanges
    await db.update(chapters).set({ status: "ready" }).where(eq(chapters.id, ch1.id));
    const makeReviseReq = () =>
      new Request(`https://collate.app/api/projects/${projectId}/chapters/${ch1.id}/revise`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://collate.app",
          cookie: alice.cookie,
        },
        body: JSON.stringify({ instructions: "Clarify the problem statement and tighten flow." }),
      });

    const [revA, revB] = await Promise.all([
      handleRequestChapterChanges(makeReviseReq(), projectId, ch1.id, deps),
      handleRequestChapterChanges(makeReviseReq(), projectId, ch1.id, deps),
    ]);
    expect([revA.status, revB.status].sort()).toEqual([202, 409]);
    expect(launched).toHaveLength(2);
    expect(launched[1]?.id).toBe(launched[1]?.params.runId);

    const afterRevResRows = await db
      .select()
      .from(creditReservations)
      .where(eq(creditReservations.chapterId, ch1.id));
    expect(afterRevResRows).toHaveLength(2);

    // 3. Insufficient credits rolls chapter status back cleanly so a later retry succeeds
    await db.update(chapters).set({ status: "ready" }).where(eq(chapters.id, ch1.id));
    await db.update(users).set({ creditsBalance: 0 }).where(eq(users.id, alice.userId));
    const lowCreditRev = await handleRequestChapterChanges(
      makeReviseReq(),
      projectId,
      ch1.id,
      deps
    );
    expect(lowCreditRev.status).toBe(402);
    const [rolledBackCh] = await db.select().from(chapters).where(eq(chapters.id, ch1.id));
    expect(rolledBackCh?.status).toBe("ready");

    // 4. Concurrent double-click on handleStartAssignment (initial creation + existing chapter restart)
    await db.update(users).set({ creditsBalance: 500 }).where(eq(users.id, alice.userId));
    const asgnDraft = await createWizardDraftProject(db, alice.userId, "assignment", now);
    await db.insert(questions).values({
      id: "q_race_1",
      projectId: asgnDraft.project.id,
      text: "Evaluate the impact of microgrid storage on rural clinics.",
      orderIndex: 1,
      createdAt: now,
    });
    const makeAsgnReq = () =>
      new Request(`https://collate.app/api/projects/${asgnDraft.project.id}/assignment/start`, {
        method: "POST",
        headers: { origin: "https://collate.app", cookie: alice.cookie },
      });

    const [asgnA, asgnB] = await Promise.all([
      handleStartAssignment(makeAsgnReq(), asgnDraft.project.id, deps),
      handleStartAssignment(makeAsgnReq(), asgnDraft.project.id, deps),
    ]);
    expect(asgnA.status).toBe(202);
    expect(asgnB.status).toBe(202);
    const asgnBodies = (await Promise.all([asgnA.json(), asgnB.json()])) as Array<{
      alreadyRunning?: boolean;
    }>;
    expect(asgnBodies.filter((b) => b.alreadyRunning === false)).toHaveLength(1);
    expect(asgnBodies.filter((b) => b.alreadyRunning === true)).toHaveLength(1);
    expect(launched).toHaveLength(3);
    expect(launched[2]?.id).toBe(launched[2]?.params.runId);

    const asgnResRows = await db
      .select()
      .from(creditReservations)
      .where(eq(creditReservations.projectId, asgnDraft.project.id));
    expect(asgnResRows).toHaveLength(1);

    // 5. Concurrent double-click on handleStartAssignment when Chapter 1 already exists (needs_attention retry)
    await db
      .update(chapters)
      .set({ status: "needs_attention" })
      .where(eq(chapters.projectId, asgnDraft.project.id));
    const [retryAsgnA, retryAsgnB] = await Promise.all([
      handleStartAssignment(makeAsgnReq(), asgnDraft.project.id, deps),
      handleStartAssignment(makeAsgnReq(), asgnDraft.project.id, deps),
    ]);
    expect(retryAsgnA.status).toBe(202);
    expect(retryAsgnB.status).toBe(202);
    const retryBodies = (await Promise.all([retryAsgnA.json(), retryAsgnB.json()])) as Array<{
      alreadyRunning?: boolean;
    }>;
    expect(retryBodies.filter((b) => b.alreadyRunning === false)).toHaveLength(1);
    expect(retryBodies.filter((b) => b.alreadyRunning === true)).toHaveLength(1);
    expect(launched).toHaveLength(4);
    expect(launched[3]?.id).toBe(launched[3]?.params.runId);

    const afterRetryAsgnRes = await db
      .select()
      .from(creditReservations)
      .where(eq(creditReservations.projectId, asgnDraft.project.id));
    expect(afterRetryAsgnRes).toHaveLength(2);
  });
});
