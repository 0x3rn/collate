import { TRUSTED_INSTITUTIONAL_DOMAINS } from "@/config/research";
import type { SourceType } from "@/db/schema";
import type { RawSourceCandidate } from "@/lib/research/types";
import { buildPoliteUserAgent, fetchWithTimeout, parseSafeYear } from "./http";
import type { ConnectorEnv, ConnectorSearchOptions, SourceConnector } from "./types";

function classifyWebSourceType(url: string): SourceType {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const isInstitutional = TRUSTED_INSTITUTIONAL_DOMAINS.some((domain) =>
      domain.startsWith(".")
        ? host.endsWith(domain)
        : host === domain || host.endsWith(`.${domain}`)
    );
    return isInstitutional ? "institutional" : "web";
  } catch {
    return "web";
  }
}

const NON_PERSON_PIPE_SUFFIX_RE =
  /\b(academic|press|journal|journals|core|direct|online|nature|portfolio|central|scholar|library|society|university|institute|institutes|publishers?|publishing|media|health|organization|organisation|researchgate|academia|elsevier|springer|wiley|oxford|cambridge|pubmed|sciencedirect|frontiers|hindawi|taylor|francis|sage|mdpi|biorxiv|medrxiv|arxiv|ssrn|wikipedia|britannica|news|today|review|reports?|clinic|hospital|ministry|government|bank|commission|council|foundation|network|open\s+access)\b/i;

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

  // Extract trailing author from Academia.edu / ResearchGate page titles ("An AVO analysis project | D. Lumley"),
  // while routing known publisher/platform suffixes ("... | Oxford Academic") to publisher instead of authors.
  const authors: string[] = [];
  let publisher: string | null = null;
  const pipeAuthorMatch = title.match(
    /^(.{12,}?)\s*\|\s*([A-Z](?:\.[A-Z]?\.?\s+|\w+\s+)[A-Z][a-zA-Z'-]{1,25})$/
  );
  if (pipeAuthorMatch?.[1] && pipeAuthorMatch[2]) {
    title = pipeAuthorMatch[1].trim();
    const trailing = pipeAuthorMatch[2].trim();
    if (NON_PERSON_PIPE_SUFFIX_RE.test(trailing)) {
      publisher = trailing;
    } else {
      authors.push(trailing);
    }
  }

  return {
    url,
    doi: null,
    title,
    authors,
    year: parseSafeYear(item.published),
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
