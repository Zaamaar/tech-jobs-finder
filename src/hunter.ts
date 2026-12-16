import type { Lead } from './types.js';

/** Direct Hunter.io Email Finder (free plan: about 50 credits a month; a credit is used only when an email is found). */
export class HunterError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export type DirectFind = (l: Lead) => Promise<{ email: string; score: number; verified: boolean } | null>;

export function makeHunterFinder(key: string, fetchFn: typeof fetch = fetch): DirectFind {
  return async (l) => {
    const parts = l.name.trim().split(/\s+/);
    const first = l.firstName || parts[0];
    const last = parts.slice(1).join(' ');
    if (!first || !last || (!l.companyDomain && !l.company)) return null;
    const u = new URL('https://api.hunter.io/v2/email-finder');
    if (l.companyDomain) u.searchParams.set('domain', l.companyDomain);
    else u.searchParams.set('company', l.company);
    u.searchParams.set('first_name', first);
    u.searchParams.set('last_name', last);
    const res = await fetchFn(u, { headers: { 'X-API-KEY': key } });
    if (res.status === 404) return null;
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      const d = body?.errors?.[0]?.details || body?.errors?.[0]?.id || res.statusText;
      throw new HunterError(res.status, `Hunter HTTP ${res.status}: ${d}`);
    }
    const d = body?.data;
    if (!d?.email) return null;
    return { email: String(d.email).toLowerCase(), score: Number(d.score ?? 0), verified: d.verification?.status === 'valid' };
  };
}

/** Free: remaining Hunter credits (does not use a credit). */
export async function hunterCredits(key: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const res = await fetchFn('https://api.hunter.io/v2/account', { headers: { 'X-API-KEY': key } });
  const b = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new HunterError(res.status, `Hunter HTTP ${res.status}`);
  const r = b?.data?.requests ?? {};
  const c = r.credits ?? r.searches;
  return c ? `${c.used ?? '?'} used of ${c.available ?? '?'} this period` : 'unknown';
}
