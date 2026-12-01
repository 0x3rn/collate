import type { WritingComplexity } from "@/db/schema";

/**
 * Produces the drafting complexity instruction combining the academic level and the
 * user-selected writing complexity ("simplified", "moderate", "advanced").
 * Appended as a single line right after Academic level in the drafting prompt; it never
 * replaces the evidence rules.
 */

const PLAIN_WORDS =
  'Prefer plain words to inflated ones ("use" not "utilise", "show" not "elucidate", "help" not "facilitate").';

function complexityOverlay(complexity: WritingComplexity | null | undefined): string {
  if (complexity === "simplified") {
    return "WRITING STYLE (simplified — clear and direct): Keep every paragraph straightforward and easy to follow without losing scientific accuracy or academic credibility. Use direct sentences (mostly 14 to 22 words), explain specialised terms cleanly on first use, present findings plainly without unnecessary jargon or convoluted statistical detours, and favour clarity over ornate wording.";
  }
  if (complexity === "advanced") {
    return "WRITING STYLE (advanced — technical and analytical): Use full disciplinary depth, precise technical terminology, and nuanced critical comparison suitable for specialist readers, while remaining clear, concise, and free of hollow verbosity.";
  }
  return "";
}

export function writingStyleForLevel(
  level: string | null | undefined,
  writingComplexity?: WritingComplexity | null
): string {
  const l = (level ?? "").toLowerCase();
  let base: string;

  if (/high school|secondary|senior school|a-level|a level|waec|ssce/.test(l)) {
    base = [
      "WRITING LEVEL (secondary school): Write so a strong secondary-school student could have written it and any classmate can follow it.",
      "Use clear, everyday vocabulary and mostly short sentences (about 12 to 20 words). Explain any technical term in simple words the first time it appears.",
      `Avoid academic jargon, long chains of clauses and abstract nouns. ${PLAIN_WORDS} Keep a formal, school-report tone: clear and correct, never childish or chatty.`,
    ].join(" ");
  } else if (/diploma|hnd|ond|certificate/.test(l)) {
    base = [
      "WRITING LEVEL (diploma / HND): Write in clear, practical academic English.",
      "Use mostly short to medium sentences and explain specialised terms briefly when they first appear.",
      `Avoid dense jargon and ornate phrasing. ${PLAIN_WORDS}`,
    ].join(" ");
  } else if (/phd|doctor/.test(l)) {
    base = [
      "WRITING LEVEL (doctoral): Use a precise, critical academic register suitable for a doctoral thesis.",
      "Technical vocabulary and complex arguments are expected, but keep each sentence readable and avoid needless wordiness.",
    ].join(" ");
  } else if (/master|msc|mba|ma\b|postgraduate/.test(l)) {
    base = [
      "WRITING LEVEL (master's): Use a precise academic register with clear structure.",
      "Use technical terms without over-explaining, but avoid needless complexity, padding and inflated vocabulary.",
    ].join(" ");
  } else if (/professional|independent/.test(l)) {
    base = [
      "WRITING LEVEL (professional): Write clearly for an informed reader who is not a specialist in this field.",
      `Be precise but accessible, explain specialised terms briefly, and avoid academic jargon. ${PLAIN_WORDS}`,
    ].join(" ");
  } else {
    // Undergraduate, and the default when no level was chosen.
    base = [
      "WRITING LEVEL (undergraduate): Write like a strong final-year undergraduate, not a doctoral thesis.",
      "Balance academic and plain vocabulary, keep most sentences to a medium length, and briefly explain specialised terms the first time they appear.",
      `Avoid dense jargon, stacked clauses and showy words. ${PLAIN_WORDS}`,
    ].join(" ");
  }

  const overlay = complexityOverlay(writingComplexity);
  return overlay ? `${base} ${overlay}` : base;
}
