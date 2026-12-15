export class MonidError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfter?: number, // seconds, when a provider rate limit says how long to wait
  ) {
    super(message);
  }
}

const OK = new Set(['SUCCEEDED', 'COMPLETED', 'SUCCESS', 'DONE', 'FINISHED']);
const FAIL = new Set(['FAILED', 'ERROR', 'TIMED_OUT', 'STOPPED', 'CANCELLED', 'CANCELED']);

type Json = any; // Monid response shapes vary per endpoint; we normalise defensively.

/** The run itself can be COMPLETED while the provider behind it refused (e.g. 429 rate limit). Surface that. */
export function assertProviderOk(body: Json): void {
  const pr = body?.providerResponse;
  const code = Number(pr?.httpStatus ?? 0);
  if (code >= 400) {
    const wait = pr?.error?.retryAfterSeconds;
    const hint = code === 429 && wait ? ` Rate limited: try again in about ${Math.ceil(wait / 3600)}h.` : '';
    throw new MonidError(code, `provider returned HTTP ${code}.${hint}`, typeof wait === 'number' ? wait : undefined);
  }
}

export class Monid {
  constructor(
    private key: string,
    private base = 'https://api.monid.ai',
  ) {
    if (!key) throw new Error('MONID_API_KEY is not set (see README).');
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; body: Json }> {
    const res = await fetch(this.base + path, {
      method,
      headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok && res.status !== 202) {
      const ra = json?.providerResponse?.error?.retryAfterSeconds ?? (Number(res.headers.get('retry-after')) || undefined);
      const retryAfter = typeof ra === 'number' ? ra : undefined;
      let msg = json?.message ?? `HTTP ${res.status}`;
      if (res.status === 429) msg = `rate limited${retryAfter ? `, retry in ${retryAfter >= 3600 ? Math.ceil(retryAfter / 3600) + 'h' : retryAfter + 's'}` : ''} (nothing charged)`;
      if (res.status === 402) msg += ' (insufficient balance: stop here, nothing more will be spent)';
      throw new MonidError(res.status, msg, retryAfter);
    }
    return { status: res.status, body: json };
  }

  discover = async (query: string) => (await this.call('POST', '/v1/discover', { query })).body;
  inspect = async (provider: string, endpoint: string) => (await this.call('POST', '/v1/inspect', { provider, endpoint })).body;
  balance = async () => (await this.call('GET', '/v1/wallet/balance')).body;

  async run(provider: string, endpoint: string, input: unknown): Promise<Json> {
    const r = await this.call('POST', '/v1/run', { provider, endpoint, input });
    const id = r.body?.runId ?? r.body?.id;
    const st0 = String(r.body?.status ?? '').toUpperCase();
    if (!id || OK.has(st0) || FAIL.has(st0)) {
      if (FAIL.has(st0)) throw new MonidError(502, `Run ${id} ended with status ${st0}`);
      assertProviderOk(r.body);
      return r.body;
    }
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 2000));
      const s = (await this.call('GET', `/v1/runs/${id}`)).body;
      const st = String(s?.status ?? '').toUpperCase();
      if (OK.has(st)) {
        assertProviderOk(s);
        return s;
      }
      if (FAIL.has(st)) throw new MonidError(502, `Run ${id} ended with status ${st}`);
    }
    throw new MonidError(408, `Run ${id} still not finished after 120s`);
  }
}

/** Replace {{vars}} in a JSON template. A string that is exactly "{{x}}" keeps the variable's type. */
export function fillTemplate(tpl: unknown, vars: Record<string, string | number>): unknown {
  if (typeof tpl === 'string') {
    const exact = tpl.match(/^\{\{(\w+)\}\}$/);
    if (exact) return vars[exact[1]] ?? '';
    return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ''));
  }
  if (Array.isArray(tpl)) return tpl.map((t) => fillTemplate(t, vars));
  if (tpl && typeof tpl === 'object') {
    return Object.fromEntries(Object.entries(tpl).map(([k, v]) => [k, fillTemplate(v, vars)]));
  }
  return tpl;
}

/** Pull the list of result rows out of whatever shape a run returns. */
export function extractItems(body: Json): Json[] {
  const candidates = [
    body,
    body?.output,
    body?.result,
    body?.results,
    body?.data,
    body?.items,
    body?.output?.items,
    body?.output?.profiles,
    body?.output?.people,
    body?.output?.leads,
    body?.output?.results,
    body?.output?.data,
    body?.result?.items,
    body?.result?.results,
    body?.data?.items,
    body?.data?.results,
  ];
  for (const c of candidates) if (Array.isArray(c)) return c;
  // last resort: the first array of person-like objects anywhere in the output
  const looksLikePerson = (o: Json) => o && typeof o === 'object' && ('linkedin_url' in o || 'full_name' in o || 'fullName' in o);
  const dig = (o: Json, depth: number): Json[] | undefined => {
    if (Array.isArray(o)) return o.length && looksLikePerson(o[0]) ? o : undefined;
    if (o && typeof o === 'object' && depth < 5) for (const v of Object.values(o)) { const r = dig(v, depth + 1); if (r) return r; }
    return undefined;
  };
  return dig(body?.output ?? body, 0) ?? [];
}

/** Find an email anywhere in a result: verified only if the provider's check says "valid" (accept_all/catch-all/unknown are NOT verified). */
export function findEmail(obj: Json): { email?: string; verified: boolean; score?: number } {
  const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  let email: string | undefined;
  let verified = false;
  let score: number | undefined;
  const isValid = (v: Json) => v === true || /^(valid|verified|deliverable)$/i.test(String(v ?? ''));
  const walk = (o: Json, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 5) return;
    const entries = Object.entries(o);
    const addr = entries.find(([k, v]) => typeof v === 'string' && EMAIL.test(v) && /email|address/i.test(k))?.[1] as string | undefined;
    if (addr && (!email || addr === email)) {
      email = addr.trim();
      if (typeof o.score === 'number') score = o.score;
      const check = entries.find(([k, v]) => /status|check|verif|valid|deliver|result/i.test(k) && v !== null && v !== undefined && typeof v !== 'string' ? true : /status|check|verif|valid|deliver|result/i.test(k) && typeof v === 'string');
      if (check) {
        const val = check[1] && typeof check[1] === 'object' ? (check[1] as Json).status : check[1];
        if (isValid(val)) verified = true;
      }
    } else if (!email) {
      for (const [, v] of entries) if (typeof v === 'string' && EMAIL.test(v)) { email = v.trim(); break; }
    }
    for (const [, v] of entries) if (v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(obj, 0);
  return { email, verified: email ? verified : false, score: email ? score : undefined };
}
