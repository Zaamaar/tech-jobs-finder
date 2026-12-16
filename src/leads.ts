import { leadId } from './store.js';
import type { Lead, Segment } from './types.js';

type Raw = Record<string, any>;

const pick = (o: Raw, keys: string[]): string => {
  for (const k of keys) {
    const v = o?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object' && typeof v.name === 'string' && v.name.trim()) return v.name.trim();
  }
  return '';
};

const TECH_INDUSTRY = /information|software|internet|computer|telecom|technolog|\bit\b|outsourc|managed|cyber|security|cloud|data|saas|fintech|financial tech|network|semiconductor|digital|e-?commerce|online|gaming|electronic/i;
const STAFFING = /staffing|recruit|human resources/i;
/** Unknown industry is allowed (we can't tell); known non-tech industries (schools, retail...) are filtered out. */
export const isTechIndustry = (industry?: string, segment?: Segment): boolean =>
  !industry || TECH_INDUSTRY.test(industry) || (segment === 'recruiter' && STAFFING.test(industry));

export const emailTrusted = (l: Pick<Lead, 'emailStatus' | 'emailScore'>, minScore: number): boolean =>
  l.emailStatus === 'verified' || (l.emailScore ?? 0) >= minScore;

const domainOf = (u: string): string => u.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split(/[/?#]/)[0].toLowerCase();

export function classifySegment(title: string): Segment {
  if (/recruit|talent|\bhr\b|human resources|people (ops|partner|operations)|sourcer/i.test(title)) return 'recruiter';
  if (/cloud|devops|\bsre\b|reliability|platform|infrastructure|engineering manager|head of engineering|\bcto\b/i.test(title)) return 'cloud-devops';
  return 'it-support';
}

export function cleanFirstName(name: string): string {
  const parts = name
    .replace(/\b(dr|mr|mrs|ms|prof)\.?\s+/gi, '')
    .trim()
    .split(/\s+/);
  const f = parts[0] ?? '';
  if (!/^[\p{L}'’-]{2,}$/u.test(f)) return '';
  return f.charAt(0).toUpperCase() + f.slice(1);
}

export function normalizeLead(raw: Raw, hint?: Segment): Lead | null {
  const first = pick(raw, ['first_name', 'firstName']);
  const last = pick(raw, ['last_name', 'lastName']);
  const name = pick(raw, ['name', 'full_name', 'fullName', 'fullname', 'display_name']) || `${first} ${last}`.trim();
  if (!name) return null;
  const title = pick(raw, ['title', 'job_title', 'jobTitle', 'headline', 'position', 'occupation']);
  const company = pick(raw, ['company', 'company_name', 'companyName', 'organization', 'organization_name', 'current_company', 'employer', 'job_company_name']);
  const linkedin = pick(raw, ['linkedin', 'linkedin_url', 'linkedinUrl', 'profile_url', 'profileUrl', 'url']);
  const email = pick(raw, ['email', 'work_email', 'workEmail', 'email_address', 'emailAddress']).toLowerCase() || undefined;
  const statusRaw = String(raw.email_status ?? raw.emailStatus ?? raw.verified ?? '').toLowerCase();
  const emailStatus: Lead['emailStatus'] = !email ? undefined : /verif|valid|deliverable|true/.test(statusRaw) ? 'verified' : 'found';
  const base = {
    name,
    firstName: cleanFirstName(first || name),
    title,
    company,
    linkedin: linkedin || undefined,
    email,
    emailStatus,
    location: pick(raw, ['location', 'location_name', 'city', 'country', 'geo']) || undefined,
    companyDomain: domainOf(pick(raw, ['job_company_website', 'company_website', 'company_domain', 'website', 'domain'])) || undefined,
    industry: pick(raw, ['job_company_industry', 'company_industry', 'industry']) || undefined,
    segment: hint ?? classifySegment(title),
    status: 'new' as const,
    addedAt: new Date().toISOString(),
  };
  return { id: leadId(base), ...base };
}

/** Minimal RFC4180 CSV parser (quotes, commas, newlines in quotes). */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  const keys = head.map((h) => h.trim());
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

/** Household-name giants: their recruiters are flooded and route cold email to a system, so replies are rare. */
const GIANT_DOMAINS = [
  'amazon.com', 'amazon.co.uk', 'microsoft.com', 'google.com', 'apple.com', 'meta.com', 'fb.com', 'ibm.com', 'oracle.com', 'salesforce.com',
  'cisco.com', 'intel.com', 'sap.com', 'accenture.com', 'deloitte.com', 'pwc.com', 'kpmg.com', 'ey.com', 'capgemini.com', 'tcs.com',
  'infosys.com', 'wipro.com', 'cognizant.com', 'hcltech.com', 'dell.com', 'dellteam.com', 'hp.com', 'hpe.com', 'vmware.com', 'adobe.com',
  'mastercard.com', 'visa.com', 'stripe.com', 'paypal.com', 'jpmorgan.com', 'jpmchase.com', 'goldmansachs.com', 'siemens.com', 'bosch.com',
  'nvidia.com', 'uber.com', 'netflix.com', 'linkedin.com', 'atlassian.com', 'shopify.com', 'booking.com', 'airbnb.com', 'spotify.com',
  'bloomberg.net', 'bloomberg.com', 'citi.com', 'hsbc.com', 'barclays.com', 'ubs.com', 'sap.com', 'ericsson.com', 'nokia.com', 'vodafone.com',
];
const GIANT_NAMES = /^(amazon|aws|microsoft|google|alphabet|apple|meta|ibm|oracle|salesforce|cisco|intel|sap|accenture|deloitte|pwc|kpmg|ey|capgemini|tcs|tata consultancy|infosys|wipro|cognizant|hcl|dell|hp|hewlett|vmware|adobe|mastercard|visa|stripe|paypal|jpmorgan|goldman|siemens|bosch|nvidia|uber|netflix|linkedin|atlassian|shopify)\b/i;

export function isGiant(l: Pick<Lead, 'company' | 'companyDomain'>): boolean {
  const d = (l.companyDomain ?? '').toLowerCase();
  if (d && GIANT_DOMAINS.some((g) => d === g || d.endsWith('.' + g))) return true;
  return GIANT_NAMES.test((l.company ?? '').trim());
}
