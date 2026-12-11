export type Country = string; // ISO 3166-1 alpha-2, lower case, e.g. "gb"
export type Depth = 'quick' | 'full';
export type SourceId = 'web' | 'appstore' | 'github';
export type QueryAngle =
  | 'job'
  | 'audience'
  | 'alternative-to'
  | 'app-for'
  | 'country'
  | 'user-wording'
  | 'broadened';

export interface Idea {
  raw: string;
  job: string;
  audience: string;
  where: string;
  platform: string;
}
export interface Query {
  text: string;
  angle: QueryAngle;
}
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  source: SourceId;
  query: string;
  appStoreId?: string;
}
export interface OpenedPage {
  url: string;
  finalUrl: string;
  status: number;
  title: string;
  text: string;
  links: string[];
  fetchedAt: string;
  fromCache: boolean;
  empty: boolean;
  /**
   * Set by the plain fetch when it loaded an HTML body (2xx) and found under MIN_TEXT_CHARS of text: a page scripts may
   * build, so the only kind the optional browser retries. Absent for a PDF, an image, an oversize body or any failure.
   */
  thin?: boolean;
  /** Why the page was not opened, when this tool refused to (a private address). Shown under "What I could not check". */
  reason?: string;
}
// links: every <a href> on the page, resolved against finalUrl to an absolute address.
// status: HTTP status, 0 for a network error or timeout, -1 for a robots.txt disallow (page not fetched).
export interface Candidate {
  key: string;
  name: string;
  url: string;
  firstFoundIn: { source: SourceId | 'page'; query: string };
  appStoreId?: string;
}
// firstFoundIn.source === 'page' means the name was discovered on an opened page (a comparison or "alternatives" page); query then holds that page's url.
export interface NamedProduct {
  name: string;
  url: string;
}
export interface Classification {
  label: 'direct' | 'partial' | 'not-relevant';
  evidence: string;
  sameJob: boolean;
  sameAudience: boolean;
  liveInCountry: boolean;
  namedProducts: NamedProduct[];
}
export interface Facts {
  price?: string;
  isFree?: boolean;
  freeTier?: boolean;
  based?: string;
  platform?: string;
  lastUpdate?: string;
  ratingsCount?: number;
}
// isFree: the product costs nothing to use (store price "Free", or a free plan with no time limit). Drives CROWDED rule 2 and the Free incumbent flag.
// freeTier: a free plan or trial exists beside paid plans. Shown in the report's "Free tier" column only. docs/rival-rule.md defines both.
export interface Earning {
  who: string;
  amount?: string;
  kind: 'verified' | 'self-reported';
  verifier?: string;
  teamSize?: number;
  url: string;
}
export interface Unchecked {
  what: string;
  reason: string;
}
export type VerdictName = 'CROWDED' | 'CONTESTED' | 'OPEN ON THESE SOURCES';
export interface Flags {
  freeIncumbent: boolean;
  someoneSmallEarns: boolean;
  lowConfidence: boolean;
}
export interface Thresholds {
  crowdedDirectRivals: number;
  crowdedFreeRatings: number;
  lowConfidenceMinPages: number;
}
export interface Rival {
  name: string;
  url: string;
  label: 'direct' | 'partial';
  evidence: string;
  facts: Facts;
  appStoreId?: string;
  firstFoundIn: Candidate['firstFoundIn'];
}
export interface Report {
  idea: string;
  understood: Idea;
  country: Country;
  checkedOn: string;
  pagesOpened: number;
  sourcesUnavailable: string[];
  direct: Rival[];
  partial: Rival[];
  earnings: Earning[];
  unchecked: Unchecked[];
  verdict: VerdictName;
  verdictReason: string;
  flags: Flags;
  thresholds: Thresholds;
  cappedAt?: number;
  model: string;
  searchProvider: string;
}
export interface RunResult {
  report: Report;
  runDir: string;
  cost: { modelUsd: number; searchUsd: number; usd: number; searchCalls: number; seconds: number };
}
// pagesOpened counts pages fetched this run (cached or not) that loaded and were not empty. Failed, empty and robots-blocked pages go to `unchecked`. The --max-pages cap counts fetch attempts, since attempts are what cost time.
