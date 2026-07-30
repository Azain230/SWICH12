// Website Compliance Checker — deterministic (no LLM, no rate limits). Ported from
// the old backend's WebsiteService.js. It CRAWLS a small set of pages (homepage +
// footer/nav + contact/about + policy pages) instead of only the homepage, detects
// the five policy pages by SYNONYM (link text AND slug AND page content — "Returns &
// Exchanges" satisfies refund, "Delivery Information" satisfies shipping, "Privacy
// Statement" satisfies privacy), and extracts the business phone / email / address
// from wherever they appear.
//
// Self-contained: Node built-ins only, global fetch (Node 20+). Fuzzy helpers
// (companyNamesMatch, addressOverlap, normalize + their deps) are ported inline.

// ── Thresholds (hardcoded — mirror the old config.thresholds) ────────────────
const NAME_MATCH_THRESHOLD = 0.85;
const ADDRESS_MATCH_THRESHOLD = 0.50;

const UA = 'Mozilla/5.0 (compatible; SWICH-KYC/1.0)';
const MAX_CRAWL_PAGES = 40; // homepage + up to this many internal pages
const MAX_DEPTH = 3;        // homepage → link → link → link
const FETCH_BATCH = 6;      // pages fetched concurrently
const MAX_SITEMAP_URLS = 300;

// Below this much readable text across the WHOLE crawl, the site is not something we
// can honestly assess: almost always a client-rendered SPA whose HTML is an empty
// shell (the text arrives later via JavaScript, which we do not execute). Saying
// "policies missing" about a page we never actually read is a false rejection — the
// crawl reports `manual_review` instead. Tuned well below a real one-page site.
const MIN_READABLE_SITE_TEXT = 600;

// A single page holding less readable text than this is a SHELL — markup with no
// content, i.e. JavaScript-built. It matters for the HOMEPAGE specifically: the
// footer is where a business address and phone number live, so if the homepage is a
// shell we cannot see them and must not claim they are absent.
const MIN_READABLE_PAGE_TEXT = 500;

// Assets and API endpoints are not pages. Without this the crawler treats a site's
// fonts/CSS/JSON as "internal links" and burns its page budget on them.
const NON_PAGE_RE = /\.(css|js|mjs|map|json|xml|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|pdf|zip|gz|mp4|webm|mp3)(\?|#|$)|\/_next\/(static|image)\/|\/api\//i;

// Path/link tokens that mark a page as likely to CARRY policies — merchants very
// often bundle refund/cancellation clauses into Terms, Legal or FAQ rather than
// giving each policy its own page. These are crawled ahead of everything else.
const LEGAL_PATH_TOKENS = ['terms', 'term', 'tnc', 'tos', 'legal', 'policy', 'policies',
  'conditions', 'condition', 'agreement', 'faq', 'faqs', 'help', 'support',
  'returns', 'return', 'refund', 'refunds', 'exchange', 'exchanges',
  'cancellation', 'cancel', 'shipping', 'delivery', 'privacy'];

// ── SEMANTIC POLICY DETECTION ────────────────────────────────────────────────
// A policy exists when the site STATES A RULE about the topic — no matter what the
// page is called or whether the words "<x> policy" ever appear. A sentence counts
// only when it mentions the TOPIC *and* speaks in policy language (MODALITY).
const POLICY_TOPICS: Record<string, RegExp> = {
  terms_conditions: /\b(terms|agreement)\b/i,
  privacy_policy: /\b(privacy|personal (?:data|information)|data protection|cookies?|your information)\b/i,
  refund_policy: /\b(refunds?|refunded|returns?|returned|exchanges?|exchanged|money[-\s]?back|replacements?|taken back)\b/i,
  shipping_policy: /\b(shipping|shipped|ships?|delivery|delivered|deliver|dispatch(?:ed)?|courier|freight)\b/i,
  cancellation_policy: /\bcancell?ations?\b|\bcancell?ed\b|\bcancels?\b|\bcancelation\b|\border\b[^.]{0,60}\b(?:chang(?:e|ed)|modif(?:y|ied|ication))|\b(?:chang(?:e|ed)|modif(?:y|ied|ication))\w*\b[^.]{0,60}\border\b/i,
};

// Policy language, grouped so the strength of the statement can be scored.
const MODALITY: Record<string, RegExp> = {
  prohibition: /\b(no|not|never|cannot|can ?not|won'?t|will not|shall not|do(?:es)? not|is not|are not|refuse[ds]?|void|without)\b/i,
  permission: /\b(may|can|allowed|permitted|accept(?:ed|able)?|eligible|entitled|applicable|subject to|provided|only if|in case|reserves the right|at the discretion|based on)\b/i,
  timeframe: /\b(?:within|before|after|beyond|prior to|upon)\b[^.]{0,40}?\b(?:\d+\s*(?:day|days|hour|hours|week|weeks|month|months)|payment|delivery|dispatch|shipment|purchase|receipt|received)\b|\b\d+\s*(?:working|business)?\s*days?\b/i,
  charges: /\b(charges?|fees?|deduct(?:ed|ion)?|penalty|percent|%|compensation|liable|non[-\s]?refundable)\b/i,
};
const CONFIDENCE_BY_CUES = [0, 85, 92, 96, 99]; // index = how many cue groups matched

interface PageInfo { url: string; text: string; }
interface CrawledPage { url: string; html: string; }
interface PolicyStatement { evidence: string; source_page: string; confidence: number; cues: string[]; rank?: number; }
interface PolicyEvidenceEntry {
  policy: string;
  detected_by: 'content' | 'dedicated_page' | 'link';
  source_page: string;
  evidence: string;
  confidence: number;
  cues?: string[];
}

export interface WebsiteResult {
  checked_url: string | null;
  // Per-policy booleans
  terms_conditions: boolean;
  privacy_policy: boolean;
  refund_policy: boolean;
  shipping_policy: boolean;
  cancellation_policy: boolean;
  // Verdict + gaps
  overall_result: 'pass' | 'fail' | 'manual_review';
  missing: string[];
  confidence: number | null;
  reachable: boolean;
  failure_category: string | null;
  failure_detail?: string | null;
  http_status?: number | null;
  note?: string;
  // Contact / branding extraction
  business_address_found?: boolean;
  business_address: string | null;
  business_name: string | null;
  business_name_candidates?: string[];
  contact_number_found?: boolean;
  contact_number?: string | null;
  contact_email?: string | null;
  address_vs_utility_bill?: string;
  // Provenance / crawl telemetry
  policy_evidence?: Record<string, PolicyEvidenceEntry | null>;
  pages?: string[];
  pages_crawled?: number;
  readable_chars?: number;
  content_not_readable?: boolean;
  home_is_shell?: boolean;
}

/** Split page text into candidate policy statements (sentences / bullets). */
const sentencesOf = (text: string): string[] => text
  .split(/(?<=[.!?])\s+|•|•|‣|\||;/)
  .map((s) => s.replace(/\s+/g, ' ').trim())
  .filter((s) => s.length >= 25 && s.length <= 400);

const isLegalPage = (url: string): boolean => pathTokens(url).some((t) => LEGAL_PATH_TOKENS.includes(t));

/** Find the strongest sentence on any crawled page that STATES this policy. */
function findPolicyStatement(pages: PageInfo[], key: string): PolicyStatement | null {
  const topic = POLICY_TOPICS[key];
  if (!topic) return null;
  let best: PolicyStatement | null = null;
  for (const pg of pages) {
    const legal = isLegalPage(pg.url);
    // A page that IS this policy (…/refund-policy) is the most trustworthy place to
    // quote from — otherwise an overlapping clause elsewhere can win.
    const ownPage = pathTokens(pg.url).some((tk) => POLICY_SLUGS[key].some((s) => tk === s || tk.startsWith(s)));
    for (const s of sentencesOf(pg.text)) {
      if (!topic.test(s)) continue;
      const cues = Object.entries(MODALITY).filter(([, re]) => re.test(s)).map(([c]) => c);
      if (!cues.length) continue; // mentions the topic but states no rule
      const score = CONFIDENCE_BY_CUES[Math.min(cues.length, 4)] + (legal ? 3 : 0);
      const rank = score + (ownPage ? 100 : 0);
      if (!best || rank > (best.rank ?? -Infinity)) {
        best = { evidence: s, source_page: pg.url, confidence: Math.min(99, score), cues, rank };
      }
    }
  }
  if (best) delete best.rank;
  return best;
}

// Slug tokens that identify a policy in a URL path.
const POLICY_SLUGS: Record<string, string[]> = {
  terms_conditions: ['terms', 'tnc', 'conditions', 'tos'],
  privacy_policy: ['privacy'],
  refund_policy: ['return', 'returns', 'refund', 'refunds', 'exchange', 'exchanges'],
  shipping_policy: ['shipping', 'delivery', 'dispatch'],
  cancellation_policy: ['cancellation', 'cancel'],
};
// Human-readable SYNONYM phrases as they appear in link text / headings.
const POLICY_SYNONYMS: Record<string, string[]> = {
  terms_conditions: ['terms', 'conditions', 't&c', 'tnc', 'terms of service', 'terms of use', 'terms and conditions'],
  privacy_policy: ['privacy', 'privacy policy', 'privacy statement', 'privacy notice', 'data protection'],
  refund_policy: ['refund', 'return', 'returns', 'exchange', 'exchanges', 'returns & exchanges', 'money back', 'return policy'],
  shipping_policy: ['shipping', 'delivery', 'delivery information', 'shipping information', 'dispatch', 'shipping & delivery'],
  cancellation_policy: ['cancellation', 'cancel', 'order cancellation', 'cancellation policy'],
};
// Conventional URLs to probe when a policy isn't linked from the pages we saw.
const PROBE_SLUGS: Record<string, string[]> = {
  terms_conditions: ['/policies/terms-of-service', '/pages/terms-and-conditions', '/pages/terms'],
  privacy_policy: ['/policies/privacy-policy', '/pages/privacy-policy'],
  refund_policy: ['/policies/refund-policy', '/pages/return-exchange-policy', '/pages/refund-policy'],
  shipping_policy: ['/policies/shipping-policy', '/pages/shipping-policy', '/pages/delivery'],
  cancellation_policy: ['/policies/cancellation-policy', '/pages/cancellation-policy'],
};
// Pages worth crawling for contact info + nested policy links.
const INFO_PATH_TOKENS = ['contact', 'about', 'support', 'help', 'faq', 'faqs'];

const PK_CITIES = new Set(['karachi', 'lahore', 'islamabad', 'rawalpindi', 'faisalabad',
  'multan', 'peshawar', 'quetta', 'sialkot', 'gujranwala', 'hyderabad', 'sargodha']);
const STREET_KW = new Set(['road', 'street', 'plot', 'house', 'shop', 'floor', 'plaza',
  'market', 'block', 'phase', 'town', 'sector', 'mall', 'avenue', 'lane', 'building']);
const PHONE_RE = /(?:\+92|0092|0)\s?3\d{2}[\s-]?\d{7}|(?:\+92|0)\s?\d{2,3}[\s-]?\d{6,8}/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

function extractEmail(text: string, html: string): string | null {
  let mailto = (html.match(/mailto:([^"'?>\s]+)/i) || [])[1];
  if (mailto) { try { mailto = decodeURIComponent(mailto); } catch { /* keep raw */ } }
  const cand = mailto || (EMAIL_RE.exec(text) || [])[0] || null;
  if (!cand) return null;
  const cleaned = cand.replace(/%[0-9a-f]{2}/gi, ' ');
  const m = EMAIL_RE.exec(cleaned);
  const e = (m ? m[0] : cleaned).trim().toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e)) return null;
  if (/\.(png|jpe?g|gif|svg|webp|css|js)$/.test(e)) return null;
  if (/(example|sentry|wixpress|\.wixsite|godaddy|@sentry)/.test(e)) return null;
  return e;
}

// WHY a fetch failed, in the merchant's language.
export const WEBSITE_FAILURE: Record<string, string> = {
  dns_failure: 'the domain name could not be resolved (DNS lookup failed)',
  ssl_error: 'the site’s HTTPS security certificate could not be verified',
  timeout: 'the site did not respond in time',
  connection_refused: 'the server refused the connection',
  access_denied: 'the site refused automated access (HTTP 401/403)',
  not_found: 'the page was not found (HTTP 404)',
  server_error: 'the site returned a server error (HTTP 5xx)',
  unreachable: 'the site could not be opened',
};

/** Classify a fetch failure into one of WEBSITE_FAILURE's categories. */
function classifyFetchError(err: any): string {
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError') return 'timeout';
  const code = String(err?.cause?.code || err?.code || '');
  const msg = String(err?.cause?.message || err?.message || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_failure';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') return 'timeout';
  if (/^(CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS)/.test(code) || /certificate|self.signed|tls/i.test(msg)) return 'ssl_error';
  return 'unreachable';
}

interface FetchDetail { text: string | null; failure: string | null; status: number | null; }

/** Fetch a page, KEEPING the reason it failed. */
async function fetchDetailed(url: string, timeoutMs = 12000): Promise<FetchDetail> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) {
      const failure = res.status === 404 ? 'not_found'
        : (res.status === 401 || res.status === 403) ? 'access_denied'
          : res.status >= 500 ? 'server_error' : 'unreachable';
      return { text: null, failure, status: res.status };
    }
    return { text: await res.text(), failure: null, status: res.status };
  } catch (err) {
    return { text: null, failure: classifyFetchError(err), status: null };
  } finally { clearTimeout(t); }
}

/** Text-only wrapper — the crawler doesn't care WHY an individual page failed. */
async function fetchText(url: string, timeoutMs = 12000): Promise<string | null> {
  return (await fetchDetailed(url, timeoutMs)).text;
}

function extractLinks(html: string): Array<[string, string]> {
  const links: Array<[string, string]> = [];
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gis;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) links.push([m[1], m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()]);
  return links;
}
const visibleText = (html: string): string => html.replace(/<(script|style)[^>]*>.*?<\/\1>/gis, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const pathTokens = (href: string): string[] => href.toLowerCase().replace(/[?#].*$/, '').replace(/^https?:\/\/[^/]+/, '')
  .split(/[^a-z0-9]+/).filter(Boolean);

function absolutize(href: string, base: string): string | null {
  try { return new URL(href, base).href; } catch { return null; }
}

/** Canonical form for de-duplication: no fragment, no trailing slash. */
function canonical(u: string): string | null {
  try {
    const x = new URL(u);
    x.hash = '';
    x.pathname = x.pathname.replace(/\/+$/, '') || '/';
    return x.href;
  } catch { return null; }
}

/**
 * Every URL the site publishes about itself, via sitemap.xml (and any sitemap named
 * in robots.txt). Handles a sitemap INDEX by following one level down.
 */
async function discoverFromSitemap(origin: string): Promise<string[]> {
  const queue: string[] = [`${origin}/sitemap.xml`];
  const robots = await fetchText(`${origin}/robots.txt`, 6000);
  if (robots) {
    for (const m of robots.matchAll(/^\s*sitemap:\s*(\S+)/gim)) queue.push(m[1].trim());
  }
  const seen = new Set<string>();
  const out: string[] = [];
  while (queue.length && out.length < MAX_SITEMAP_URLS) {
    const u = queue.shift();
    if (!u || seen.has(u)) continue;
    seen.add(u);
    const xml = await fetchText(u, 8000);
    if (!xml) continue;
    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]);
    if (/<sitemapindex/i.test(xml)) queue.push(...locs); // index → more sitemaps
    else out.push(...locs);
  }
  return out.filter((u) => u.startsWith(origin) && !NON_PAGE_RE.test(u));
}

/** Legal/policy pages are worth more than the rest — crawl them first. */
function crawlPriority(url: string): number {
  const toks = pathTokens(url);
  if (toks.some((t) => LEGAL_PATH_TOKENS.includes(t))) return 2;
  if (toks.some((t) => INFO_PATH_TOKENS.includes(t))) return 1;
  return 0;
}

/** Crawl the whole site, breadth-first, and return every page we could read. */
async function crawlSite(startUrl: string, origin: string, homeHtml: string, probes: string[]): Promise<CrawledPage[]> {
  const pages: CrawledPage[] = [{ url: startUrl, html: homeHtml }];
  const seen = new Set<string>([canonical(startUrl) as string]);
  const queue: Array<{ url: string; depth: number }> = [];
  const enqueue = (raw: string | null, depth: number): void => {
    const u = raw ? canonical(raw) : null;
    if (!u || !u.startsWith(origin) || seen.has(u) || NON_PAGE_RE.test(u)) return;
    seen.add(u);
    queue.push({ url: u, depth });
  };

  (await discoverFromSitemap(origin)).forEach((u) => enqueue(u, 1));
  extractLinks(homeHtml).forEach(([href]) => enqueue(absolutize(href, startUrl), 1));
  probes.forEach((u) => enqueue(u, 1));

  while (queue.length && pages.length < MAX_CRAWL_PAGES) {
    queue.sort((a, b) => crawlPriority(b.url) - crawlPriority(a.url) || a.depth - b.depth);
    const batch = queue.splice(0, Math.min(FETCH_BATCH, MAX_CRAWL_PAGES - pages.length));
    const got = await Promise.all(batch.map(async (e) => ({ ...e, html: await fetchText(e.url, 9000) })));
    for (const g of got) {
      if (!g.html || g.html.length < 200) continue;
      pages.push({ url: g.url, html: g.html });
      if (g.depth < MAX_DEPTH) {
        extractLinks(g.html).forEach(([href]) => enqueue(absolutize(href, g.url), g.depth + 1));
      }
    }
  }
  return pages;
}

/** A link matches a policy if its slug tokens OR its anchor text say so. */
function linkMatchesPolicy(href: string, text: string, key: string): boolean {
  const toks = pathTokens(href);
  if (toks.some((tk) => POLICY_SLUGS[key].some((p) => tk === p || tk.startsWith(p)))) return true;
  return POLICY_SYNONYMS[key].some((syn) => text.includes(syn));
}

function addressPresent(text: string): boolean {
  const words = new Set((text.toLowerCase().match(/[a-z]+/g) || []));
  const hasCity = [...PK_CITIES].some((c) => words.has(c));
  const hasStreet = [...STREET_KW].some((s) => words.has(s));
  return text.toLowerCase().includes('address') || (hasCity && hasStreet);
}

/** The handful of HTML entities that actually turn up inside titles and meta tags. */
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”',
};
const decodeEntities = (s: string): string => String(s)
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);

/** The business/brand name the website presents itself under. Returns every distinct
 *  candidate, best first; the caller decides which matches. */
function extractBusinessNames(pages: CrawledPage[]): string[] {
  const out: string[] = [];
  const add = (v: string | undefined | null): void => {
    const s = decodeEntities(String(v || '')).replace(/\s+/g, ' ').trim();
    if (s.length < 2 || s.length > 80) return;
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  };
  for (const p of pages) {
    const h = p.html || '';
    add(h.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1]);
    add(h.match(/<meta[^>]+name=["']application-name["'][^>]+content=["']([^"']+)["']/i)?.[1]);
    // schema.org Organization / LocalBusiness — "name" inside a JSON-LD block.
    for (const m of h.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      for (const n of (m[1].match(/"name"\s*:\s*"([^"]{2,80})"/g) || [])) {
        add(n.replace(/^"name"\s*:\s*"/, '').replace(/"$/, ''));
      }
    }
    // <title>: sites write "Page - Brand" or "Brand | Page" — take both ends.
    const title = h.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
    if (title) {
      const parts = title.split(/\s[|–—-]\s/).map((s) => s.trim()).filter(Boolean);
      if (parts.length > 1) { add(parts[parts.length - 1]); add(parts[0]); } else add(title);
    }
    add(h.match(/<img[^>]+(?:class|id)=["'][^"']*logo[^"']*["'][^>]+alt=["']([^"']+)["']/i)?.[1]);
    add(h.match(/<img[^>]+alt=["']([^"']+)["'][^>]+(?:class|id)=["'][^"']*logo[^"']*["']/i)?.[1]);
  }
  return out;
}

// Footer scrapes routinely glue social-media links and emojis onto the address line
// (e.g. "…44000 Pakistan 📘 Facebook 📸 Instagram ▶️ YouTube 🎵 TikTok 2nd Floor").
// Those junk tokens then drag the token-overlap score against the merchant's declared
// outlet address BELOW the pass line even when the address itself matches. Strip the
// noise (emojis + known social-platform words) but KEEP the real address tokens.
const SOCIAL_JUNK = /\b(facebook|instagram|youtube|tiktok|twitter|linkedin|whatsapp|snapchat|pinterest|telegram|messenger|wechat|threads|follow\s+us)\b/gi;
function cleanWebsiteAddress(s: string | null): string | null {
  if (!s) return s;
  const out = s
    .replace(/[\p{Extended_Pictographic}️‍]/gu, ' ')   // emojis, variation selectors, ZWJ
    .replace(SOCIAL_JUNK, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+[—–-]+\s*$/g, '')                  // dangling trailing dash
    .trim();
  return out || null;
}

// Best-effort extraction of a printed business address line.
function extractAddress(text: string): string | null {
  const segments = text.split(/[|•·\n]|(?<=[a-z])\.\s|,\s(?=[A-Z])/).map((s) => s.trim());
  for (const seg of segments) {
    if (seg.length < 12 || seg.length > 160) continue;
    const low = seg.toLowerCase();
    const words = new Set(low.match(/[a-z]+/g) || []);
    const hasCity = [...PK_CITIES].some((c) => words.has(c));
    const hasStreet = [...STREET_KW].some((s) => words.has(s));
    if (hasCity && hasStreet) return cleanWebsiteAddress(seg.replace(/\s+/g, ' ').trim());
  }
  return null;
}

// ── PORTED FUZZY HELPERS (from utils/fuzzy.js) ───────────────────────────────

/** Levenshtein edit distance. */
function levenshtein(a: string, b: string): number {
  a = a || ''; b = b || '';
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

const normalize = (s: string): string => (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/** Similarity in [0,1] from edit distance on normalized strings. */
function similarity(a: string, b: string): number {
  const x = normalize(a), y = normalize(b);
  if (!x && !y) return 1;
  if (!x || !y) return 0;
  const dist = levenshtein(x, y);
  return 1 - dist / Math.max(x.length, y.length);
}

// Postal abbreviations folded to a canonical token so "St."=="Street", "Blk"=="Block".
const ADDRESS_ABBREV: Record<string, string> = {
  st: 'street', str: 'street', rd: 'road', ave: 'avenue', avn: 'avenue', av: 'avenue',
  ln: 'lane', blk: 'block', bl: 'block', ste: 'suite', apt: 'apartment', flr: 'floor',
  fl: 'floor', ph: 'phase', sec: 'sector', bldg: 'building', bnglw: 'bungalow',
  opp: 'opposite', near: 'near', hno: 'house', gali: 'street', chowk: 'chowk',
  rte: 'route', hwy: 'highway', khi: 'karachi', lhr: 'lahore', isb: 'islamabad',
  no: 'number', num: 'number', '#': 'number',
};
// Filler words that carry no distinguishing signal in an address.
const ADDRESS_STOP = new Set(['the', 'and', 'no', 'number', 'near', 'opposite',
  'main', 'pakistan', 'office', 'shop', 'plot', 'house', 'floor']);

/** Normalized, abbreviation-expanded address tokens (order is NOT preserved). */
function addressTokensList(s: string): string[] {
  return normalize(s).split(' ')
    .map((t) => ADDRESS_ABBREV[t] || t)
    .filter((t) => t && !ADDRESS_STOP.has(t));
}

function addressTokens(s: string): Set<string> {
  return new Set(addressTokensList(s).filter((t) => t.length > 1));
}

/** Token-overlap of `candidate` against a reference address. */
function addressOverlap(candidate: string, reference: string): { overlap: number; matched: string[] } {
  const ref = addressTokens(reference);
  if (ref.size === 0) return { overlap: 0, matched: [] };
  const cand = addressTokens(candidate);
  const matched = [...ref].filter((t) => cand.has(t));
  return { overlap: matched.length / ref.size, matched };
}

// Legal-form / business tokens that are NOT part of the distinctive company name.
const COMPANY_STOPWORDS = new Set(['messrs', 'private', 'pvt', 'limited', 'ltd',
  'smc', 'public', 'company', 'co', 'corporation', 'corp', 'incorporated', 'inc',
  'enterprises', 'enterprise', 'the', 'and']);

/** Canonical form of a company / firm name for comparison. */
function normalizeCompanyName(s: string): string {
  let t = String(s || '').toLowerCase();
  t = t.replace(/^\s*(m\s*\/\s*s\.?|m\.?\s*s\.?|messrs\.?)\s+/i, ' ');
  return t
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !COMPANY_STOPWORDS.has(w))
    .join(' ')
    .trim();
}

/** True if two company names are the same once legal prefixes/suffixes are normalized. */
function companyNamesMatch(a: string, b: string, threshold = 0.85): boolean {
  const na = normalizeCompanyName(a);
  const nb = normalizeCompanyName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  return similarity(na, nb) >= threshold;
}

// ── BLANK / NEUTRAL RESULT ───────────────────────────────────────────────────
function blank(note: string, url: string | null = null): WebsiteResult {
  return {
    checked_url: url,
    privacy_policy: false,
    terms_conditions: false,
    refund_policy: false,
    shipping_policy: false,
    cancellation_policy: false,
    business_address_found: false,
    business_address: null,
    business_name: null,
    contact_number_found: false,
    contact_number: null,
    contact_email: null,
    address_vs_utility_bill: 'no_bill_address',
    overall_result: 'manual_review',
    confidence: 0,
    note,
    // `missing` means "content we looked for on a site we could actually read, and
    // did not find". It must never carry a transport failure or rendering limitation.
    missing: [],
    reachable: true,
    failure_category: null,
    failure_detail: null,
  };
}

/**
 * Entry point — mirrors the old WebsiteService.check(url, outletAddress, expect).
 * Reachability-first; crawls homepage + internal pages; detects the five policies;
 * extracts contact phone/email/address/business name; computes the verdict.
 *
 * NEVER throws — every failure path returns a WebsiteResult.
 */
export async function checkWebsite(
  url: string | null,
  outletAddress: string | null,
  expect: { shortName?: string | null; companyName?: string | null } = {},
): Promise<WebsiteResult> {
  try {
    if (!url) {
      return { ...blank('No website URL provided.'), reachable: false };
    }
    const norm = /^https?:\/\//i.test(url) ? url : `https://${url}`;

    // Reachability is decided FIRST and on its own. If the site never opened we stop
    // here: policy detection on a page we never received would report every policy as
    // "missing", a statement about the site we have no evidence for.
    const homeRes = await fetchDetailed(norm);
    const home = homeRes.text;
    if (home === null) {
      const category = homeRes.failure || 'unreachable';
      return {
        ...blank(`The website could not be checked because ${WEBSITE_FAILURE[category]}.`, norm),
        reachable: false,
        failure_category: category,
        failure_detail: WEBSITE_FAILURE[category],
        http_status: homeRes.status,
      };
    }

    const base = norm.replace(/^(https?:\/\/[^/]+).*$/, '$1');
    const origin = (() => { try { return new URL(norm).origin; } catch { return base; } })();

    // ── Crawl the whole site ──────────────────────────────────────────────
    const probes = Object.values(PROBE_SLUGS).flat().map((s) => base + s);
    const pages = await crawlSite(norm, origin, home, probes);

    // ── Aggregate links + text across every page we saw ───────────────────
    const allLinks: Array<[string, string]> = [];
    let allText = '';
    let allHtml = '';
    const pageInfos: PageInfo[] = [];
    for (const p of pages) {
      const links = extractLinks(p.html);
      const text = visibleText(p.html);
      allLinks.push(...links);
      allText += `\n${text}`;
      allHtml += `\n${p.html}`;
      pageInfos.push({ url: p.url, text });
    }

    // ── Could we read this site at all? ───────────────────────────────────
    const readableChars = pageInfos.reduce((n, p) => n + p.text.trim().length, 0);
    if (readableChars < MIN_READABLE_SITE_TEXT) {
      return {
        ...blank('This website builds its content with JavaScript, which the automatic check cannot read. '
          + 'Its policies must be reviewed manually.', norm),
        pages: pageInfos.map((p) => p.url),
        pages_crawled: pages.length,
        readable_chars: readableChars,
        content_not_readable: true,
        reachable: true, // it opened fine — we just cannot read what it renders
        missing: [],
      };
    }

    // ── Detect each policy ────────────────────────────────────────────────
    const policies: Record<string, boolean> = {};
    const policyEvidence: Record<string, PolicyEvidenceEntry | null> = {};
    for (const key of Object.keys(POLICY_SLUGS)) {
      const link = allLinks.find(([href, txt]) => linkMatchesPolicy(href, txt, key));
      const slugPage = pageInfos.find((pg) =>
        pathTokens(pg.url).some((tk) => POLICY_SLUGS[key].some((s) => tk === s || tk.startsWith(s))));
      const stated = findPolicyStatement(pageInfos, key);

      policies[key] = Boolean(link || slugPage || stated);
      if (!policies[key]) { policyEvidence[key] = null; continue; }

      if (stated) {
        policyEvidence[key] = {
          policy: key, detected_by: 'content', source_page: stated.source_page,
          evidence: stated.evidence, confidence: stated.confidence, cues: stated.cues,
        };
      } else if (slugPage) {
        policyEvidence[key] = {
          policy: key, detected_by: 'dedicated_page', source_page: slugPage.url,
          evidence: `Dedicated page: ${slugPage.url}`, confidence: 90,
        };
      } else if (link) {
        policyEvidence[key] = {
          policy: key, detected_by: 'link', source_page: absolutize(link[0], norm) || norm,
          evidence: `Linked from the site as “${link[1] || link[0]}”`, confidence: 80,
        };
      }
    }

    // ── Contact details — scan the whole crawl, preferring contact/about pages ─
    const orderedText = [
      ...pageInfos.filter((p) => /contact|about|support|help/i.test(p.url)).map((p) => p.text),
      ...pageInfos.map((p) => p.text),
    ].join('\n');
    const contactNumber = PHONE_RE.exec(orderedText)?.[0] || null;
    const contactEmail = extractEmail(allText, allHtml);
    const businessAddress = extractAddress(orderedText);
    const addrOnSite = Boolean(businessAddress) || addressPresent(allText);

    // The site's own branding, for the Short Name check.
    const nameCandidates = extractBusinessNames(pages);
    const declaredName = expect.shortName || expect.companyName || '';
    const businessName = (declaredName
      && nameCandidates.find((n) => companyNamesMatch(declaredName, n, NAME_MATCH_THRESHOLD)))
      || nameCandidates[0] || null;

    const addr = addressOverlap(allText, outletAddress || '');
    const addrStatus = !outletAddress ? 'no_outlet_address'
      : addr.overlap >= ADDRESS_MATCH_THRESHOLD ? 'match'
        : addr.overlap === 0 ? 'mismatch' : 'uncertain';

    // Mandatory (missing → reject): five policy pages + an on-site business address.
    const mandatory = { ...policies, business_address_found: addrOnSite };
    const missing = Object.entries(mandatory).filter(([, v]) => !v).map(([k]) => k);

    // A NEGATIVE finding is only trustworthy if we could actually read the page it
    // would have been on. When the homepage is a JS shell, "missing" means "we could
    // not see it", not "it is not there".
    const homeIsShell = (pageInfos[0]?.text.trim().length ?? 0) < MIN_READABLE_PAGE_TEXT;
    const overall: WebsiteResult['overall_result'] =
      missing.length === 0 ? 'pass' : (homeIsShell ? 'manual_review' : 'fail');
    const shellNote = homeIsShell && missing.length
      ? `The homepage is built by JavaScript, which the automatic check cannot read, so `
        + `${missing.join(', ')} could not be confirmed either way. Needs a human look rather than a rejection.`
      : null;

    return {
      checked_url: norm,
      ...(policies as {
        terms_conditions: boolean; privacy_policy: boolean; refund_policy: boolean;
        shipping_policy: boolean; cancellation_policy: boolean;
      }),
      policy_evidence: policyEvidence,
      pages: pageInfos.map((p) => p.url),
      business_address_found: addrOnSite,
      business_address: businessAddress,
      business_name: businessName,
      business_name_candidates: nameCandidates,
      contact_number_found: Boolean(contactNumber),
      contact_number: contactNumber,
      contact_email: contactEmail,
      // NOTE: still called address_vs_utility_bill, but compares against the OUTLET address.
      address_vs_utility_bill: addrStatus,
      overall_result: overall,
      confidence: overall === 'pass' ? 95 : 100 - missing.length * 10,
      pages_crawled: pages.length,
      home_is_shell: homeIsShell,
      ...(shellNote ? { note: shellNote } : {}),
      missing,
      reachable: true,
      failure_category: null,
      failure_detail: null,
    };
  } catch (err: any) {
    // Absolute backstop — checkWebsite must NEVER throw.
    return {
      ...blank(`The website check failed unexpectedly: ${String(err?.message || err)}`,
        typeof url === 'string' ? url : null),
      reachable: false,
      failure_category: 'unreachable',
      failure_detail: WEBSITE_FAILURE.unreachable,
    };
  }
}
