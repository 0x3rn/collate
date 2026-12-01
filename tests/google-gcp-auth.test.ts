import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveModelForTask } from "@/config/ai-models";
import { createDb, type AppDb } from "@/db/client";
import { listJobLogsByWorkflow } from "@/db/queries/jobs-log";
import {
  callLLM,
  hasConfiguredGoogleCredentials,
  hasConfiguredLlmProvider,
  resolveGeminiBackend,
  resolveGoogleEndpoint,
  resolveGoogleEndpointWithAuth,
  type AIGatewayEnv,
} from "@/lib/ai/call-llm";
import { LLMError, sanitizeErrorMessage } from "@/lib/ai/errors";
import {
  clearGoogleCloudAccessTokenCache,
  createGoogleServiceAccountJwt,
  getGoogleCloudAccessToken,
  parseGoogleServiceAccountJson,
} from "@/lib/ai/providers/google-gcp-auth";
import { createInMemoryD1, type InMemoryD1Context } from "./helpers/in-memory-d1";

let testPublicKey: CryptoKey;
let testPrivateKeyPem: string;
let testServiceAccountJson: string;
let testServiceAccountBase64: string;

function derToPem(der: ArrayBuffer): string {
  const bytes = new Uint8Array(der);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`;
}

function base64UrlToUint8Array(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = padded.length % 4 === 0 ? 0 : 4 - (padded.length % 4);
  const binary = atob(`${padded}${"=".repeat(padLen)}`);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

beforeAll(async () => {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  );
  testPublicKey = keyPair.publicKey;
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
  testPrivateKeyPem = derToPem(pkcs8);
  const saObj = {
    type: "service_account",
    project_id: "collate-gcp-project",
    private_key_id: "key-test-001",
    private_key: testPrivateKeyPem,
    client_email: "collate-vertex@collate-gcp-project.iam.gserviceaccount.com",
    token_uri: "https://oauth2.googleapis.com/token",
  };
  testServiceAccountJson = JSON.stringify(saObj);
  testServiceAccountBase64 = Buffer.from(testServiceAccountJson, "utf8").toString("base64");
});

beforeEach(() => {
  clearGoogleCloudAccessTokenCache();
});

describe("GCP Service Account OAuth2 authentication (Workers-native RS256)", () => {
  it("parses raw JSON, base64-encoded JSON, and literal escaped PEM newlines cleanly", () => {
    const fromRaw = parseGoogleServiceAccountJson(testServiceAccountJson);
    expect(fromRaw.clientEmail).toBe("collate-vertex@collate-gcp-project.iam.gserviceaccount.com");
    expect(fromRaw.projectId).toBe("collate-gcp-project");
    expect(fromRaw.privateKeyId).toBe("key-test-001");
    expect(fromRaw.tokenUri).toBe("https://oauth2.googleapis.com/token");

    const fromB64 = parseGoogleServiceAccountJson(`  ${testServiceAccountBase64}\n `);
    expect(fromB64.clientEmail).toBe(fromRaw.clientEmail);
    expect(fromB64.privateKeyPem).toBe(fromRaw.privateKeyPem);

    const doubleEscaped = JSON.stringify({
      type: "service_account",
      client_email: "escaped@collate-gcp-project.iam.gserviceaccount.com",
      private_key: testPrivateKeyPem.replace(/\n/g, "\\n"),
    });
    const parsedEscaped = parseGoogleServiceAccountJson(doubleEscaped);
    expect(parsedEscaped.privateKeyPem).toContain("\n");
    expect(parsedEscaped.tokenUri).toBe("https://oauth2.googleapis.com/token");
  });

  it("rejects malformed JSON, PKCS#1 keys, and non-Google token_uri hosts (SSRF guard)", () => {
    expect(() => parseGoogleServiceAccountJson("")).toThrow(LLMError);
    expect(() => parseGoogleServiceAccountJson("{bad-json")).toThrow(LLMError);
    expect(() => parseGoogleServiceAccountJson("not-base64!!!")).toThrow(LLMError);
    expect(() =>
      parseGoogleServiceAccountJson(
        JSON.stringify({
          type: "authorized_user",
          client_email: "a@b.com",
          private_key: testPrivateKeyPem,
        })
      )
    ).toThrow(LLMError);

    expect(() =>
      parseGoogleServiceAccountJson(
        JSON.stringify({
          type: "service_account",
          client_email: "a@b.iam.gserviceaccount.com",
          private_key: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
        })
      )
    ).toThrow(/PKCS#8/i);

    expect(() =>
      parseGoogleServiceAccountJson(
        JSON.stringify({
          type: "service_account",
          client_email: "a@b.iam.gserviceaccount.com",
          private_key: testPrivateKeyPem,
          token_uri: "https://evil.example/token",
        })
      )
    ).toThrow(/not an allowed Google OAuth host/i);

    expect(() =>
      parseGoogleServiceAccountJson(
        JSON.stringify({
          type: "service_account",
          client_email: "a@b.iam.gserviceaccount.com",
          private_key: testPrivateKeyPem,
          token_uri: "http://oauth2.googleapis.com/token",
        })
      )
    ).toThrow(/not an allowed Google OAuth host/i);
  });

  it("signs a cryptographically verifiable RS256 JWT assertion and detects payload tampering", async () => {
    const sa = parseGoogleServiceAccountJson(testServiceAccountJson);
    const jwt = await createGoogleServiceAccountJwt(sa, { nowSec: 1_800_000_000 });
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[0]!))) as {
      alg: string;
      typ: string;
      kid: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(parts[1]!))) as {
      iss: string;
      sub: string;
      scope: string;
      aud: string;
      iat: number;
      exp: number;
    };

    expect(header).toEqual({ alg: "RS256", typ: "JWT", kid: "key-test-001" });
    expect(payload).toEqual({
      iss: sa.clientEmail,
      sub: sa.clientEmail,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });

    const sigBytes = base64UrlToUint8Array(parts[2]!);
    const sigBuf = new ArrayBuffer(sigBytes.byteLength);
    new Uint8Array(sigBuf).set(sigBytes);
    const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);

    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      testPublicKey,
      sigBuf,
      signingInput
    );
    expect(valid).toBe(true);

    // Tamper with payload and verify cryptographic rejection
    const tamperedInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}x`);
    const tamperedValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      testPublicKey,
      sigBuf,
      tamperedInput
    );
    expect(tamperedValid).toBe(false);
  });

  it("caches tokens until 5 minutes before expiry, deduplicates concurrent fetches, and classifies OAuth errors", async () => {
    let oauthCalls = 0;
    let nowMs = 1_800_000_000_000;

    const mockFetch: typeof fetch = async (input, init) => {
      oauthCalls += 1;
      expect(String(input)).toBe("https://oauth2.googleapis.com/token");
      expect(init?.method).toBe("POST");
      const bodyStr = String(init?.body ?? "");
      expect(bodyStr).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer");
      expect(bodyStr).toContain("assertion=");

      return Response.json({
        access_token: `ya29.token-${oauthCalls}`,
        expires_in: 3600,
        token_type: "Bearer",
      });
    };

    // Concurrent calls deduplicate into a single OAuth request
    const [t1, t2] = await Promise.all([
      getGoogleCloudAccessToken(testServiceAccountJson, { fetchFn: mockFetch, nowFn: () => nowMs }),
      getGoogleCloudAccessToken(testServiceAccountJson, { fetchFn: mockFetch, nowFn: () => nowMs }),
    ]);
    expect(oauthCalls).toBe(1);
    expect(t1.accessToken).toBe("ya29.token-1");
    expect(t2.accessToken).toBe("ya29.token-1");

    // 50 minutes later: still cached
    nowMs += 50 * 60 * 1000;
    const t3 = await getGoogleCloudAccessToken(testServiceAccountJson, {
      fetchFn: mockFetch,
      nowFn: () => nowMs,
    });
    expect(oauthCalls).toBe(1);
    expect(t3.accessToken).toBe("ya29.token-1");

    // 56 minutes after mint (inside 5-minute refresh buffer): mints fresh token
    nowMs += 6 * 60 * 1000;
    const t4 = await getGoogleCloudAccessToken(testServiceAccountJson, {
      fetchFn: mockFetch,
      nowFn: () => nowMs,
    });
    expect(oauthCalls).toBe(2);
    expect(t4.accessToken).toBe("ya29.token-2");

    // Error classification: 400 -> non-retryable AUTH_ERROR; 503 -> retryable PROVIDER_UNAVAILABLE
    clearGoogleCloudAccessTokenCache();
    await expect(
      getGoogleCloudAccessToken(testServiceAccountJson, {
        fetchFn: async () => new Response('{"error":"invalid_grant"}', { status: 400 }),
      })
    ).rejects.toMatchObject({ code: "AUTH_ERROR", retryable: false, statusCode: 400 });

    await expect(
      getGoogleCloudAccessToken(testServiceAccountJson, {
        fetchFn: async () => new Response("Service unavailable", { status: 503 }),
      })
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: true, statusCode: 503 });
  });

  it("redacts PEM private keys, JSON private_key fields, ya29 OAuth tokens, and JWT assertions from errors", () => {
    const fakeYa29 = ["ya29.", "a0AfH6SMFakeOAuthToken123456"].join("");
    const raw = `OAuth error with ${testPrivateKeyPem} and "private_key":"secret-pem-inline" and ${fakeYa29} and assertion=eyJ.abc.def`;
    const clean = sanitizeErrorMessage(raw);
    expect(clean).not.toContain("BEGIN PRIVATE KEY");
    expect(clean).not.toContain("secret-pem-inline");
    expect(clean).not.toContain("a0AfH6SMFakeOAuthToken");
    expect(clean).not.toContain("eyJ.abc.def");
    expect(clean).toContain("[REDACTED_PRIVATE_KEY]");
    expect(clean).toContain("[REDACTED_GOOGLE_TOKEN]");
    expect(clean).toContain("assertion=[REDACTED]");
  });
});

describe("GEMINI_API_BACKEND toggle (api prepay vs gcp postpay vs vertex-express)", () => {
  let ctx: InMemoryD1Context;
  let db: AppDb;

  beforeEach(() => {
    ctx = createInMemoryD1();
    ctx.applyMigrations();
    db = createDb(ctx.d1);
  });

  afterEach(() => {
    ctx.close();
  });

  it("maps api/prepay, gcp/postpay, and vertex-express toggle values and detects credentials accurately", () => {
    expect(resolveGeminiBackend("api")).toBe("ai-studio");
    expect(resolveGeminiBackend("prepay")).toBe("ai-studio");
    expect(resolveGeminiBackend("ai-studio")).toBe("ai-studio");
    expect(resolveGeminiBackend("gcp")).toBe("gcp");
    expect(resolveGeminiBackend("postpay")).toBe("gcp");
    expect(resolveGeminiBackend("vertex-gcp")).toBe("gcp");
    expect(resolveGeminiBackend("vertex-oauth")).toBe("gcp");
    expect(resolveGeminiBackend("vertex-express")).toBe("vertex-express");
    expect(resolveGeminiBackend(undefined)).toBe("vertex-express");

    // Pure GCP postpay env (no GEMINI_API_KEY) is recognized as configured and picks Gemini defaults
    const gcpOnlyEnv: AIGatewayEnv = {
      GEMINI_API_BACKEND: "gcp",
      GOOGLE_SERVICE_ACCOUNT_JSON: testServiceAccountBase64,
    };
    expect(hasConfiguredGoogleCredentials(gcpOnlyEnv)).toBe(true);
    expect(hasConfiguredLlmProvider(gcpOnlyEnv)).toBe(true);
    expect(resolveModelForTask("draft", gcpOnlyEnv)).toBe("gemini-4-neon");

    // In gcp mode, having only GEMINI_API_KEY without GOOGLE_SERVICE_ACCOUNT_JSON is NOT configured
    expect(
      hasConfiguredGoogleCredentials({
        GEMINI_API_BACKEND: "gcp",
        GEMINI_API_KEY: "AIzaOnlyApiKey",
      })
    ).toBe(false);
    expect(
      hasConfiguredLlmProvider({
        GEMINI_API_BACKEND: "gcp",
        GEMINI_API_KEY: "AIzaOnlyApiKey",
      })
    ).toBe(false);
  });

  it("switches cleanly between gcp (postpay OAuth) and api (prepay API key) by changing only GEMINI_API_BACKEND", async () => {
    const dualSecretEnv: AIGatewayEnv = {
      GEMINI_API_BACKEND: "gcp",
      GEMINI_API_KEY: "test-prepay-api-key",
      GOOGLE_SERVICE_ACCOUNT_JSON: testServiceAccountBase64,
      GOOGLE_CLOUD_PROJECT: "545937744162",
      APP_ENV: "prod",
    };

    const requests: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requests.push({ url, headers });

      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "ya29.gcp-postpay-token", expires_in: 3600 });
      }
      return Response.json({
        modelVersion: "gemini-4-neon",
        candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "OK" }] } }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 },
      });
    };

    // 1) Toggle = "gcp" -> calls OAuth token endpoint then Vertex AI with Authorization: Bearer
    const gcpResult = await callLLM(
      {
        workflowId: "wf_toggle_gcp",
        step: "probe_gcp",
        task: "draft",
        messages: [{ role: "user", content: "Ping" }],
        maxTokens: 64,
      },
      { db, env: dualSecretEnv, fetchFn: mockFetch }
    );

    expect(gcpResult.endpointUsed).toBe("google-vertex-gcp");
    expect(gcpResult.text).toBe("OK");
    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe("https://oauth2.googleapis.com/token");
    expect(requests[1]!.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/545937744162/locations/global/publishers/google/models/gemini-4-neon:generateContent"
    );
    expect(requests[1]!.headers.authorization).toBe("Bearer ya29.gcp-postpay-token");
    expect(requests[1]!.headers["x-goog-api-key"]).toBeUndefined();

    // 2) Flip ONLY GEMINI_API_BACKEND to "api" -> calls Google AI Studio with x-goog-api-key
    requests.length = 0;
    const apiResult = await callLLM(
      {
        workflowId: "wf_toggle_api",
        step: "probe_api",
        task: "draft",
        messages: [{ role: "user", content: "Ping" }],
        maxTokens: 64,
      },
      { db, env: { ...dualSecretEnv, GEMINI_API_BACKEND: "api" }, fetchFn: mockFetch }
    );

    expect(apiResult.endpointUsed).toBe("google-ai-studio");
    expect(apiResult.text).toBe("OK");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent"
    );
    expect(requests[0]!.headers["x-goog-api-key"]).toBe("test-prepay-api-key");
    expect(requests[0]!.headers.authorization).toBeUndefined();
  });

  it("falls back to service account project_id, supports regional/gateway GCP routing, and evicts cached token on 401", async () => {
    // Falls back to project_id inside GOOGLE_SERVICE_ACCOUNT_JSON when GOOGLE_CLOUD_PROJECT is omitted
    const endpoint = await resolveGoogleEndpointWithAuth(
      "gemini-4-hydrogen",
      {
        GEMINI_API_BACKEND: "gcp",
        GOOGLE_SERVICE_ACCOUNT_JSON: testServiceAccountJson,
      },
      { workflowId: "wf_fallback" },
      {
        fetchFn: async () => Response.json({ access_token: "ya29.fallback", expires_in: 3600 }),
      }
    );
    expect(endpoint.url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/collate-gcp-project/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent"
    );
    expect(endpoint.headers.authorization).toBe("Bearer ya29.fallback");

    // Regional + Cloudflare AI Gateway routing in gcp mode
    const regionalGateway = resolveGoogleEndpoint(
      "gemini-3.8-flash",
      {
        GEMINI_API_BACKEND: "gcp",
        GOOGLE_SERVICE_ACCOUNT_JSON: testServiceAccountJson,
        GOOGLE_CLOUD_PROJECT: "545937744162",
        GOOGLE_CLOUD_LOCATION: "us-central1",
        USE_CLOUDFLARE_AI_GATEWAY: "true",
        CLOUDFLARE_ACCOUNT_ID: "acct_1",
        CLOUDFLARE_AI_GATEWAY_ID: "gw_1",
        CLOUDFLARE_AI_GATEWAY_TOKEN: "cf_tok",
      },
      { workflowId: "wf_gw" },
      { gcpAccessToken: "ya29.regional" }
    );
    expect(regionalGateway.endpointUsed).toBe("cloudflare-ai-gateway");
    expect(regionalGateway.url).toBe(
      "https://gateway.ai.cloudflare.com/v1/acct_1/gw_1/google-vertex-ai/v1/projects/545937744162/locations/us-central1/publishers/google/models/gemini-3.8-flash:generateContent"
    );
    expect(regionalGateway.headers.authorization).toBe("Bearer ya29.regional");
    expect(regionalGateway.headers["cf-aig-authorization"]).toBe("Bearer cf_tok");

    // 401 from Vertex AI evicts cached token so subsequent call re-mints a new token
    clearGoogleCloudAccessTokenCache();
    let tokenCount = 0;
    let vertexCalls = 0;
    const rotatingFetch: typeof fetch = async (input) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        tokenCount += 1;
        return Response.json({ access_token: `ya29.rotated-${tokenCount}`, expires_in: 3600 });
      }
      vertexCalls += 1;
      if (vertexCalls === 1) {
        return new Response("UNAUTHENTICATED", { status: 401 });
      }
      return Response.json({
        modelVersion: "gemini-4-hydrogen",
        candidates: [
          { finishReason: "STOP", content: { role: "model", parts: [{ text: "Recovered" }] } },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      });
    };

    const gcpEnv: AIGatewayEnv = {
      GEMINI_API_BACKEND: "gcp",
      GOOGLE_SERVICE_ACCOUNT_JSON: testServiceAccountJson,
      GOOGLE_CLOUD_PROJECT: "545937744162",
    };

    await expect(
      callLLM(
        {
          workflowId: "wf_401_evict",
          step: "first_attempt",
          task: "classify",
          messages: [{ role: "user", content: "Hi" }],
          maxTokens: 32,
        },
        { db, env: gcpEnv, fetchFn: rotatingFetch }
      )
    ).rejects.toMatchObject({ code: "AUTH_ERROR", statusCode: 401 });

    // Failed attempt logged to jobs_log with redacted error
    const logsAfter401 = await listJobLogsByWorkflow(db, "wf_401_evict");
    expect(logsAfter401).toHaveLength(1);
    expect(logsAfter401[0]!.status).toBe("failed");

    const recovered = await callLLM(
      {
        workflowId: "wf_401_evict",
        step: "second_attempt",
        task: "classify",
        messages: [{ role: "user", content: "Hi" }],
        maxTokens: 32,
      },
      { db, env: gcpEnv, fetchFn: rotatingFetch }
    );
    expect(recovered.text).toBe("Recovered");
    expect(tokenCount).toBe(2);
  });
});
