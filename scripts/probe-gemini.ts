import fs from "node:fs";
import path from "node:path";
import {
  buildGoogleRequestBody,
  parseGoogleResponse,
  resolveGeminiBackend,
  resolveGoogleEndpointWithAuth,
  type GoogleProviderEnv,
} from "../src/lib/ai/providers/google";
import { sanitizeErrorMessage } from "../src/lib/ai/errors";

function loadDotVars(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const result: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

function readWranglerProdVars(): Record<string, string> {
  const filePath = path.resolve(process.cwd(), "wrangler.jsonc");
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  const stripped = raw
    .split(/\r?\n/)
    .map((line) => {
      let inStr = false;
      let escaped = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\" && inStr) {
          escaped = true;
          continue;
        }
        if (ch === '"') {
          inStr = !inStr;
          continue;
        }
        if (!inStr && ch === "/" && line[i + 1] === "/") {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n")
    .replace(/,\s*([}\]])/g, "$1");
  try {
    const cfg = JSON.parse(stripped) as { vars?: Record<string, string> };
    return cfg.vars ?? {};
  } catch {
    return {};
  }
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

async function main() {
  const wranglerVars = readWranglerProdVars();
  const devVars = loadDotVars(path.resolve(process.cwd(), ".dev.vars"));
  const merged: GoogleProviderEnv = {
    ...wranglerVars,
    ...devVars,
    ...(process.env as Record<string, string | undefined>),
  };

  const backendOverride = parseArg("--backend");
  if (backendOverride) {
    merged.GEMINI_API_BACKEND = backendOverride;
  }
  const model = parseArg("--model") || wranglerVars.LLM_MODEL_CLASSIFY || "gemini-4-hydrogen";
  const backend = resolveGeminiBackend(merged.GEMINI_API_BACKEND);

  console.log(
    `Probing Gemini model "${model}" using backend "${backend}" (raw: "${merged.GEMINI_API_BACKEND ?? "default"}")...`
  );

  const startedAt = Date.now();
  const endpoint = await resolveGoogleEndpointWithAuth(model, merged, {
    workflowId: "probe-gemini",
    step: "cli-probe",
    task: "classify",
  });

  console.log(`Endpoint: ${endpoint.endpointUsed} -> ${endpoint.url}`);
  const body = buildGoogleRequestBody({
    model,
    task: "classify",
    messages: [{ role: "user", content: 'Reply with only the word "OK".' }],
    maxTokens: 32,
    temperature: 0,
  });

  const res = await fetch(endpoint.url, {
    method: "POST",
    headers: endpoint.headers,
    body: JSON.stringify(body),
  });

  const elapsedMs = Date.now() - startedAt;
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.error(
      `FAILED (HTTP ${res.status} in ${elapsedMs}ms): ${sanitizeErrorMessage(errText)}`
    );
    process.exit(1);
  }

  const json = await res.json();
  const parsed = parseGoogleResponse(json, model);
  console.log(
    `SUCCESS (${elapsedMs}ms) | model=${parsed.model} | in=${parsed.usage.inputTokens} out=${parsed.usage.outputTokens} | text=${JSON.stringify(parsed.text.trim())}`
  );
}

main().catch((err) => {
  console.error(`ERROR: ${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}`);
  process.exit(1);
});
