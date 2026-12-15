import { isTrustedInstitutionalHost } from "@/config/research";
import type { SourceType } from "@/db/schema";
import type { RawSourceCandidate } from "@/lib/research/types";
import { buildPoliteUserAgent, fetchWithTimeout, parseSafeYear } from "./http";
import type { ConnectorEnv, ConnectorSearchOptions, SourceConnector } from "./types";

const KNOWN_INSTITUTIONAL_PUBLISHERS: ReadonlyArray<readonly [string, string]> = [
  ["worldbank.org", "World Bank"],
  ["imf.org", "International Monetary Fund"],
  ["who.int", "World Health Organization"],
  ["un.org", "United Nations"],
  ["oecd.org", "OECD"],
  ["unesco.org", "UNESCO"],
  ["cbn.gov.ng", "Central Bank of Nigeria"],
  ["cdc.gov", "Centers for Disease Control and Prevention"],
  ["nih.gov", "National Institutes of Health"],
];

function inferInstitutionalPublisher(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const [domain, label] of KNOWN_INSTITUTIONAL_PUBLISHERS) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        return label;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function classifyWebSourceType(url: string): SourceType {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return isTrustedInstitutionalHost(host) ? "institutional" : "web";
  } catch {
    return "web";
  }
}

/**
 * Extracts a high-confidence publication year from structured URL paths (e.g.
 * `/wp-content/uploads/2025/10/...`, `/journals/018/2023/020/...`, `/2024/06/report`)
 * when a web search API omits `published_date`.
 */
export function extractYearFromStructuredUrl(rawUrl: string): number | null {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return null;
  }
  const patterns = [
    /\/(19[9]\d|20[0-3]\d)\/(?:0?[1-9]|1[0-2])(?:\/|$)/,
    /\/journals\/[^/]+\/(19[9]\d|20[0-3]\d)\//i,
    /\/(?:articles?|papers?|publications?|reports?|insights?|blog|news|working-papers?)\/(19[9]\d|20[0-3]\d)(?:\/|$)/i,
    /(?:^|\/)(19[9]\d|20[0-3]\d)-[01]\d-[0-3]\d(?:\/|-|$)/,
  ];
  for (const re of patterns) {
    const m = pathname.match(re);
    if (m?.[1]) {
      const parsed = parseSafeYear(m[1]);
      if (parsed) return parsed;
    }
  }
  return null;
}

const NON_PERSON_PIPE_SUFFIX_RE =
  /\b(academic|press|journal|journals|core|direct|online|nature|portfolio|central|scholar|library|society|university|institute|institutes|publishers?|publishing|media|health|organization|organisation|researchgate|academia|elsevier|springer|wiley|oxford|cambridge|pubmed|sciencedirect|frontiers|hindawi|taylor|francis|sage|mdpi|biorxiv|medrxiv|arxiv|ssrn|wikipedia|britannica|news|today|review|reports?|clinic|hospital|ministry|government|bank|commission|council|foundation|network|open\s+access|testing|labs|laboratories|laboratory|engineering|systems|solutions|technologies|ltd|llc|inc|corp|corporation)\b/i;

const AUTHOR_PROFILE_PIPE_HOSTS = ["academia.edu", "researchgate.net"] as const;

function isAuthorProfilePipeHost(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return AUTHOR_PROFILE_PIPE_HOSTS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function normalizeWebCandidate(item: {
  url: string;
  title: string;
  content?: string;
  published?: string;
  connectorName: "tavily" | "brave";
  now: Date;
}): RawSourceCandidate | null {
  let url = item.url.trim();
  let title = item.title.trim();
  if (!url || !title) return null;

  // Reject raw-URL titles (e.g. "https://femsbukjournals.org.ng/..." or bare PDF filenames)
  // that produce broken cite keys like "@httpsfemsbukjournd" and carry no bibliographic metadata.
  if (/^(?:https?:\/\/|www\.)/i.test(title)) {
    return null;
  }
  if (!/\s/.test(title) && /\.(?:pdf|docx?|html?)$/i.test(title)) {
    return null;
  }

  // Canonicalize raw arXiv PDF URLs to /abs/ so deduplication merges with arXiv API metadata
  // instead of creating authorless PDF filename citations like "(RevECIPeru2025.0008 n.d.)".
  const arxivPdfMatch = url.match(
    /^https?:\/\/arxiv\.org\/pdf\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)(?:\.pdf)?/i
  );
  let sourceType = classifyWebSourceType(url);
  let openAccessPdfUrl: string | null = null;
  if (arxivPdfMatch?.[1]) {
    // Skip opaque PDF-filename titles (e.g. "RevECIPeru2025.0008") from web search; arXiv API supplies clean metadata.
    if (!/\s/.test(title) && /[0-9]/.test(title)) {
      return null;
    }
    openAccessPdfUrl = `https://arxiv.org/pdf/${arxivPdfMatch[1]}`;
    url = `https://arxiv.org/abs/${arxivPdfMatch[1]}`;
    sourceType = "preprint";
  }

  // Extract trailing author ONLY on author-profile hosts (Academia.edu / ResearchGate: "An AVO analysis project | D. Lumley").
  // On all other websites ("Material Outgassing in Space Engineering | Resonate Testing", "... | Oxford Academic"),
  // a trailing `| Site Name` is the corporate/site publisher, never a human author.
  const authors: string[] = [];
  let publisher: string | null = null;
  const pipeAuthorMatch = title.match(
    /^(.{12,}?)\s*\|\s*([A-Z](?:\.[A-Z]?\.?\s+|\w+\s+)[A-Z][a-zA-Z'-]{1,25})$/
  );
  if (pipeAuthorMatch?.[1] && pipeAuthorMatch[2]) {
    title = pipeAuthorMatch[1].trim();
    const trailing = pipeAuthorMatch[2].trim();
    if (isAuthorProfilePipeHost(url) && !NON_PERSON_PIPE_SUFFIX_RE.test(trailing)) {
      authors.push(trailing);
    } else {
      publisher = trailing;
    }
  }

  if (!publisher && sourceType === "institutional") {
    publisher = inferInstitutionalPublisher(url);
  }

  const year = parseSafeYear(item.published) ?? extractYearFromStructuredUrl(url);

  return {
    url,
    doi: null,
    title,
    authors,
    year,
    publisher,
    venue: null,
    sourceType,
    connectorName: item.connectorName,
    citationCount: null,
    abstractText: item.content?.trim() || null,
    openAccessPdfUrl,
    retrievedAt: item.now,
  };
}

export const tavilyConnector: SourceConnector = {
  name: "tavily",
  kind: "web",
  isEnabled: (env: ConnectorEnv) => Boolean(env.TAVILY_API_KEY?.trim()),
  async search(query: string, opts: ConnectorSearchOptions): Promise<RawSourceCandidate[]> {
    const apiKey = opts.env.TAVILY_API_KEY?.trim();
    if (!apiKey) return [];

    const res = await fetchWithTimeout(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          search_depth: "advanced",
          max_results: Math.min(10, opts.maxResults),
        }),
      },
      opts.timeoutMs,
      opts.fetchFn
    );
    if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);

    const data = (await res.json()) as {
      results?: Array<{ url?: string; title?: string; content?: string; published_date?: string }>;
    };

    const out: RawSourceCandidate[] = [];
    for (const item of data.results ?? []) {
      const candidate = normalizeWebCandidate({
        url: item.url ?? "",
        title: item.title ?? "",
        content: item.content,
        published: item.published_date,
        connectorName: "tavily",
        now: opts.now,
      });
      if (candidate) out.push(candidate);
    }

    return out;
  },
};

export const braveSearchConnector: SourceConnector = {
  name: "brave",
  kind: "web",
  isEnabled: (env: ConnectorEnv) => Boolean(env.BRAVE_SEARCH_API_KEY?.trim()),
  async search(query: string, opts: ConnectorSearchOptions): Promise<RawSourceCandidate[]> {
    const apiKey = opts.env.BRAVE_SEARCH_API_KEY?.trim();
    if (!apiKey) return [];

    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(10, opts.maxResults)}`;
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          accept: "application/json",
          "x-subscription-token": apiKey,
          "user-agent": buildPoliteUserAgent(opts.env.SCHOLARLY_CONTACT_EMAIL),
        },
      },
      opts.timeoutMs,
      opts.fetchFn
    );
    if (!res.ok) throw new Error(`Brave Search HTTP ${res.status}`);

    const data = (await res.json()) as {
      web?: {
        results?: Array<{ url?: string; title?: string; description?: string; page_age?: string }>;
      };
    };

    const out: RawSourceCandidate[] = [];
    for (const item of data.web?.results ?? []) {
      const candidate = normalizeWebCandidate({
        url: item.url ?? "",
        title: item.title ?? "",
        content: item.description,
        published: item.page_age,
        connectorName: "brave",
        now: opts.now,
      });
      if (candidate) out.push(candidate);
    }

    return out;
  },
};
