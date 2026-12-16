import { HunterError, type DirectFind } from './hunter.js';
import { MonidError, extractItems, fillTemplate, findEmail } from './monid.js';
import { isGiant, isTechIndustry, normalizeLead } from './leads.js';
import { TITLES } from './queries.js';
import type { Lead, Segment } from './types.js';

type Json = any;
export type RunFn = (provider: string, endpoint: string, input: unknown) => Promise<Json>;

export interface EmailProviderCfg {
  name?: string;
  provider: string;
  endpoint: string;
  input: Record<string, unknown>;
  /** Used when the lead has no LinkedIn URL. */
  inputByName?: Record<string, unknown>;
  /** Lead fields this provider needs; the provider is skipped for leads missing them. */
  needs?: ('linkedin' | 'domain')[];
}
export interface PeopleCfg { name?: string; provider: string; endpoint: string; input: Record<string, unknown> }
export interface MonidCfg {
  people: PeopleCfg;
  /** Tried in order when the main people provider is rate limited. */
  peopleFallbacks?: PeopleCfg[];
  emails?: EmailProviderCfg[];
  email?: EmailProviderCfg; // older single-provider config
}
export const peopleProviders = (c: MonidCfg): PeopleCfg[] => [c.people, ...(c.peopleFallbacks ?? [])];
export const emailProviders = (c: MonidCfg): EmailProviderCfg[] => c.emails ?? (c.email ? [c.email] : []);

/** Spread searches across regions and segments so a small cap is not spent entirely on one country. */
export interface Search { segment: Segment; region: string; title: string; i: number }
export function planSearches(segs: Segment[], regions: string[], maxCalls: number, offset = 0): Search[] {
  const plan: Search[] = [];
  const seen = new Set<string>();
  for (let i = offset; plan.length < maxCalls && i < offset + maxCalls * 30 + 30; i++) {
    const region = regions[i % regions.length];
    const segment = segs[i % segs.length];
    const titles = TITLES[segment];
    const title = titles[Math.floor(i / regions.length) % titles.length];
    const key = `${region}|${segment}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    plan.push({ segment, region, title, i });
  }
  return plan;
}

const prune = (o: unknown): unknown => {
  if (Array.isArray(o)) return o.map(prune);
  if (o && typeof o === 'object') {
    const entries = Object.entries(o).map(([k, v]) => [k, prune(v)] as const).filter(([, v]) => v !== '' && !(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0));
    return Object.fromEntries(entries);
  }
  return o;
};

const SHORT_WAIT_SEC = 75;

export async function searchPeople(
  providers: PeopleCfg[],
  plan: Search[],
  opts: { perSearch: number; industryFilter: boolean; avoidGiants?: boolean },
  run: RunFn,
  log: (s: string) => void,
  paused: Record<string, number> = {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<{ leads: Lead[]; returned: number }> {
  const found: Lead[] = [];
  let returned = 0;
  let n = 0;
  const keyOf = (c: PeopleCfg) => `people:${c.name ?? c.provider}`;
  for (const { segment, region, title } of plan) {
    n++;
    const vars = { query: `${title} ${region}`, title, location: region, limit: opts.perSearch };
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      const live = providers.filter((c) => (paused[keyOf(c)] ?? 0) <= now());
      if (!live.length) break;
      for (const c of live) {
        try {
          const res = await run(c.provider, c.endpoint, prune(fillTemplate(c.input, vars)));
          const all = extractItems(res).map((r) => normalizeLead(r, segment)).filter((l): l is Lead => !!l && !!l.company);
          const industryOk = opts.industryFilter ? all.filter((l) => isTechIndustry(l.industry, l.segment)) : all;
          const kept = opts.avoidGiants ? industryOk.filter((l) => !isGiant(l)) : industryOk;
          for (const l of kept) l.location ??= region;
          returned += all.length;
          log(`search ${n}: "${vars.query}" → ${all.length} people, ${kept.length} kept: tech/IT${opts.avoidGiants ? ', not a giant' : ''} (${c.name ?? c.provider})`);
          found.push(...kept);
          done = true;
          break;
        } catch (e) {
          const err = e as MonidError;
          log(`${c.name ?? c.provider} search: ${err.message}`);
          if (err.status === 402) return { leads: found, returned };
          if (err.status === 429) paused[keyOf(c)] = now() + (err.retryAfter ?? 300) * 1000;
        }
      }
      if (!done) {
        // every provider is paused: if one frees up soon, wait for it and try once more
        const soonest = Math.min(...providers.map((c) => paused[keyOf(c)] ?? 0));
        const waitMs = soonest - now();
        if (attempt === 0 && waitMs > 0 && waitMs <= SHORT_WAIT_SEC * 1000) {
          log(`all search providers are throttled; waiting ${Math.ceil(waitMs / 1000) + 2}s...`);
          await sleep(waitMs + 2000);
        } else break;
      }
    }
    if (!done) log(`search ${n} skipped: every search provider is rate limited right now`);
  }
  return { leads: found, returned };
}

/** Look up emails for leads that have none. Tries providers in order; a rate-limited provider is skipped for the rest of the run. */
export async function lookupEmails(leads: Lead[], cfgs: EmailProviderCfg[], max: number, run: RunFn, log: (s: string) => void, paused: Record<string, number> = {}, now = Date.now(), direct?: DirectFind, canSpend?: () => Promise<boolean>): Promise<{ lookups: number; found: number }> {
  let paidOk = true; // false once the paid-lookup budget is used up (or is zero)
  let directOn = !!direct && (paused.hunter ?? 0) <= now;
  const keyOf = (c: EmailProviderCfg) => c.name ?? c.provider;
  const disabled = new Set<number>();
  cfgs.forEach((c, i) => {
    if ((paused[keyOf(c)] ?? 0) > now) {
      disabled.add(i);
      log(`${keyOf(c)}: paused for about ${Math.ceil((paused[keyOf(c)] - now) / 3_600_000)}h (earlier rate limit), skipping`);
    }
  });
  let lookups = 0;
  let found = 0;
  for (const l of leads) {
    if (l.email) continue;
    if (lookups >= max || ((disabled.size >= cfgs.length || !paidOk) && !directOn)) break;
    lookups++;
    if (directOn && direct) {
      try {
        const r = await direct(l);
        if (r) { l.email = r.email; l.emailStatus = r.verified ? 'verified' : 'found'; l.emailScore = r.score; found++; continue; }
      } catch (e) {
        const st = e instanceof HunterError ? e.status : 0;
        log(`hunter: ${(e as Error).message}`);
        if (st === 401 || st === 403 || st === 429) { directOn = false; paused.hunter = now + (st === 429 ? 6 * 3600_000 : 24 * 3600_000); log('hunter: paused (free credits used up or key problem); falling back to Monid'); }
      }
    }
    for (let i = 0; i < cfgs.length; i++) {
      if (disabled.has(i) || !paidOk) continue;
      const c = cfgs[i];
      if (directOn && c.provider === 'hunterio') continue; // already tried Hunter directly, free
      if (c.needs?.some((n) => (n === 'linkedin' ? !l.linkedin : !l.companyDomain))) continue;
      const handle = l.linkedin?.match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1] ?? '';
      const vars = { name: l.name, first: l.firstName, last: l.name.split(/\s+/).slice(1).join(' '), company: l.company, linkedin: l.linkedin ?? '', domain: l.companyDomain ?? '', handle };
      const tpl = !l.linkedin && c.inputByName ? c.inputByName : c.input;
      if (canSpend && !(await canSpend())) { paidOk = false; log('paid lookups stopped: budget used up (raise it with --budget <dollars>). Free Hunter credits are used first.'); break; }
      try {
        const res = await run(c.provider, c.endpoint, prune(fillTemplate(tpl, vars)));
        const r = findEmail(res?.output ?? res);
        if (r.email) {
          l.email = r.email.toLowerCase();
          l.emailStatus = r.verified ? 'verified' : 'found';
          l.emailScore = r.score;
          found++;
          break;
        }
      } catch (e) {
        const st = e instanceof MonidError ? e.status : 0;
        log(`${c.name ?? c.provider}: ${(e as Error).message}`);
        if (st === 402) return { lookups, found };
        if (st === 429) {
          disabled.add(i);
          paused[keyOf(c)] = now + ((e as MonidError).retryAfter ?? 6 * 3600) * 1000;
        }
      }
    }
  }
  return { lookups, found };
}
