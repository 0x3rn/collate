import { z } from "zod";
import { LLMError } from "../errors";

const DEFAULT_GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const VERTEX_OAUTH_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TIMEOUT_MS = 15_000;
const MAX_CACHED_TOKENS = 16;

const ALLOWED_TOKEN_HOSTS = new Set([
  "oauth2.googleapis.com",
  "accounts.google.com",
  "sts.googleapis.com",
]);

const GoogleServiceAccountSchema = z.object({
  type: z.literal("service_account"),
  project_id: z.string().trim().min(1).optional(),
  private_key_id: z.string().trim().min(1).optional(),
  private_key: z.string().trim().min(1),
  client_email: z.string().trim().email(),
  token_uri: z.string().trim().url().optional(),
});

export interface GoogleServiceAccount {
  type: "service_account";
  projectId?: string;
  privateKeyId?: string;
  privateKeyPem: string;
  clientEmail: string;
  tokenUri: string;
}

export interface GoogleAccessTokenResult {
  accessToken: string;
  projectId?: string;
  expiresAtMs: number;
}

export interface GoogleOAuthDeps {
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  timeoutMs?: number;
}

interface CachedTokenEntry {
  accessToken: string;
  projectId?: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedTokenEntry>();
const inFlightRequests = new Map<string, Promise<GoogleAccessTokenResult>>();

const OAuthTokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
});

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function utf8ToBase64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value));
}

function base64ToBytes(rawBase64: string): Uint8Array {
  const normalized = rawBase64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  const padding = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(`${normalized}${padding}`);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function validateTokenUri(rawUri?: string): string {
  const candidate = rawUri?.trim() || DEFAULT_GOOGLE_TOKEN_URI;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: "GOOGLE_SERVICE_ACCOUNT_JSON contains an invalid token_uri.",
      retryable: false,
    });
  }

  if (parsed.protocol !== "https:" || !ALLOWED_TOKEN_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: `GOOGLE_SERVICE_ACCOUNT_JSON token_uri host "${parsed.hostname}" is not an allowed Google OAuth host.`,
      retryable: false,
    });
  }

  return parsed.toString();
}

/**
 * Parses GOOGLE_SERVICE_ACCOUNT_JSON from either raw JSON or base64-encoded JSON.
 * Normalizes escaped newlines inside the PEM private key and enforces a Google-only token_uri allowlist.
 */
export function parseGoogleServiceAccountJson(raw: string): GoogleServiceAccount {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message:
        "GOOGLE_SERVICE_ACCOUNT_JSON is required when GEMINI_API_BACKEND is set to gcp/postpay.",
      retryable: false,
    });
  }

  let jsonText = trimmed;
  if (!trimmed.startsWith("{")) {
    try {
      jsonText = new TextDecoder().decode(base64ToBytes(trimmed)).trim();
    } catch {
      throw new LLMError({
        code: "CONFIG_ERROR",
        message:
          "GOOGLE_SERVICE_ACCOUNT_JSON must be a valid Google Cloud service account JSON object or base64-encoded JSON.",
        retryable: false,
      });
    }
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(jsonText);
  } catch {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: "GOOGLE_SERVICE_ACCOUNT_JSON could not be parsed as JSON.",
      retryable: false,
    });
  }

  const validated = GoogleServiceAccountSchema.safeParse(parsedUnknown);
  if (!validated.success) {
    const fields = validated.error.issues.map((i) => i.path.join(".") || "root").join(", ");
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: `GOOGLE_SERVICE_ACCOUNT_JSON is missing or has invalid fields (${fields}).`,
      retryable: false,
    });
  }

  const data = validated.data;
  const normalizedPem = data.private_key.replace(/\\n/g, "\n").trim();
  if (normalizedPem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message:
        "GOOGLE_SERVICE_ACCOUNT_JSON private_key must be PKCS#8 (BEGIN PRIVATE KEY), as downloaded from Google Cloud IAM.",
      retryable: false,
    });
  }
  if (
    !normalizedPem.includes("-----BEGIN PRIVATE KEY-----") ||
    !normalizedPem.includes("-----END PRIVATE KEY-----")
  ) {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message:
        "GOOGLE_SERVICE_ACCOUNT_JSON private_key does not contain a valid PKCS#8 PEM private key.",
      retryable: false,
    });
  }

  return {
    type: "service_account",
    projectId: data.project_id,
    privateKeyId: data.private_key_id,
    privateKeyPem: normalizedPem,
    clientEmail: data.client_email,
    tokenUri: validateTokenUri(data.token_uri),
  };
}

function decodePkcs8PemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  if (!body) {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: "GOOGLE_SERVICE_ACCOUNT_JSON private_key body is empty.",
      retryable: false,
    });
  }
  try {
    return base64ToBytes(body);
  } catch {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message: "GOOGLE_SERVICE_ACCOUNT_JSON private_key contains invalid base64.",
      retryable: false,
    });
  }
}

/**
 * Signs a Google OAuth 2.0 JWT bearer assertion using Web Crypto RS256 (Workers-native).
 */
export async function createGoogleServiceAccountJwt(
  sa: GoogleServiceAccount,
  options: { nowSec?: number; scope?: string } = {}
): Promise<string> {
  const nowSec = Math.floor(options.nowSec ?? Date.now() / 1000);
  const scope = options.scope ?? VERTEX_OAUTH_SCOPE;

  const header: Record<string, string> = {
    alg: "RS256",
    typ: "JWT",
    ...(sa.privateKeyId ? { kid: sa.privateKeyId } : {}),
  };

  const payload = {
    iss: sa.clientEmail,
    sub: sa.clientEmail,
    scope,
    aud: sa.tokenUri,
    iat: nowSec,
    exp: nowSec + 3600,
  };

  const signingInput = `${utf8ToBase64Url(JSON.stringify(header))}.${utf8ToBase64Url(JSON.stringify(payload))}`;
  const der = decodePkcs8PemToDer(sa.privateKeyPem);

  let cryptoKey: CryptoKey;
  try {
    const keyBuffer = new ArrayBuffer(der.byteLength);
    new Uint8Array(keyBuffer).set(der);
    cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      keyBuffer,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new LLMError({
      code: "CONFIG_ERROR",
      message:
        "Failed to import GOOGLE_SERVICE_ACCOUNT_JSON private_key as an RS256 PKCS#8 signing key.",
      retryable: false,
    });
  }

  const signatureBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signatureBuffer))}`;
}

function buildCacheKey(sa: GoogleServiceAccount): string {
  return `${sa.clientEmail}|${sa.privateKeyId ?? "default"}|${sa.tokenUri}`;
}

export function clearGoogleCloudAccessTokenCache(): void {
  tokenCache.clear();
  inFlightRequests.clear();
}

export function invalidateGoogleCloudAccessToken(rawServiceAccountJson?: string): void {
  if (!rawServiceAccountJson?.trim()) return;
  try {
    const sa = parseGoogleServiceAccountJson(rawServiceAccountJson);
    tokenCache.delete(buildCacheKey(sa));
  } catch {
    // Ignore parse errors during cache invalidation
  }
}

/**
 * Exchanges a GCP Service Account JSON for a short-lived Google Cloud OAuth2 access token,
 * caching the token in memory until 5 minutes before expiry and deduplicating concurrent refreshes.
 */
export async function getGoogleCloudAccessToken(
  rawServiceAccountJson: string,
  deps: GoogleOAuthDeps = {}
): Promise<GoogleAccessTokenResult> {
  const sa = parseGoogleServiceAccountJson(rawServiceAccountJson);
  const nowFn = deps.nowFn ?? (() => Date.now());
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS;
  const cacheKey = buildCacheKey(sa);

  const nowMs = nowFn();
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > nowMs) {
    return cached;
  }

  const existingInFlight = inFlightRequests.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async (): Promise<GoogleAccessTokenResult> => {
    const assertion = await createGoogleServiceAccountJwt(sa, {
      nowSec: Math.floor(nowFn() / 1000),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      const formBody = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      });

      response = await fetchFn(sa.tokenUri, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
        },
        body: formBody.toString(),
        signal: controller.signal,
      });
    } catch (err) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      throw new LLMError({
        code: isAbort ? "TIMEOUT" : "PROVIDER_UNAVAILABLE",
        message: isAbort
          ? `Google OAuth token exchange timed out after ${timeoutMs}ms`
          : `Network error contacting Google OAuth token endpoint: ${err instanceof Error ? err.message : String(err)}`,
        retryable: true,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new LLMError({
          code: "AUTH_ERROR",
          message: `Google Cloud service account OAuth failed (HTTP ${response.status}): ${errText}`,
          retryable: false,
          statusCode: response.status,
        });
      }
      throw new LLMError({
        code: "PROVIDER_UNAVAILABLE",
        message: `Google OAuth token endpoint failed (HTTP ${response.status}): ${errText}`,
        retryable: true,
        statusCode: response.status,
      });
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (err) {
      throw new LLMError({
        code: "AUTH_ERROR",
        message: "Google OAuth token endpoint returned non-JSON response.",
        retryable: false,
        cause: err,
      });
    }

    const parsed = OAuthTokenResponseSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new LLMError({
        code: "AUTH_ERROR",
        message: "Google OAuth token response did not include an access_token.",
        retryable: false,
      });
    }

    const expiresInSec = Math.min(3600, Math.max(60, Math.floor(parsed.data.expires_in ?? 3600)));
    const result: GoogleAccessTokenResult = {
      accessToken: parsed.data.access_token,
      projectId: sa.projectId,
      expiresAtMs: nowFn() + expiresInSec * 1000,
    };

    if (tokenCache.size >= MAX_CACHED_TOKENS) {
      const oldestKey = tokenCache.keys().next().value;
      if (oldestKey) tokenCache.delete(oldestKey);
    }
    tokenCache.set(cacheKey, result);
    return result;
  })();

  inFlightRequests.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}
