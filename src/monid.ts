export class MonidError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const OK = new Set(['SUCCEEDED', 'COMPLETED', 'SUCCESS', 'DONE', 'FINISHED']);
const FAIL = new Set(['FAILED', 'ERROR', 'TIMED_OUT', 'STOPPED', 'CANCELLED', 'CANCELED']);

type Json = any; // Monid response shapes vary per endpoint; we normalise defensively.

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
      const hint = res.status === 402 ? ' (insufficient balance: stop here, nothing more will be spent)' : '';
      throw new MonidError(res.status, `${json?.message ?? 'HTTP ' + res.status}${hint}`);
    }
    return { status: res.status, body: json };
  }

  discover = async (query: string) => (await this.call('POST', '/v1/discover', { query })).body;
  inspect = async (provider: string, endpoint: string) => (await this.call('POST', '/v1/inspect', { provider, endpoint })).body;
  balance = async () => (await this.call('GET', '/v1/wallet/balance')).body;

  async run(provider: string, endpoint: string, input: unknown): Promise<Json> {
    const r = await this.call('POST', '/v1/run', { provider, endpoint, input });
    const id = r.body?.runId ?? r.body?.id;
    if (r.status !== 202 || !id) return r.body;
    for (let i = 0; i < 60; i++) {
      await new Promise((res) => setTimeout(res, 2000));
      const s = (await this.call('GET', `/v1/runs/${id}`)).body;
      const st = String(s?.status ?? '').toUpperCase();
      if (OK.has(st)) return s;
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
    body?.output?.results,
    body?.output?.data,
    body?.result?.items,
    body?.result?.results,
    body?.data?.items,
    body?.data?.results,
  ];
  for (const c of candidates) if (Array.isArray(c)) return c;
  return [];
}

/** Find an email (and a verified hint) anywhere in a result object. */
export function findEmail(obj: Json): { email?: string; verified: boolean } {
  let email: string | undefined;
  let verified = false;
  const walk = (o: Json, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 4) return;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && /email/i.test(k) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) && !email) email = v.trim();
      if (/verif|valid|deliverab|status/i.test(k) && !/email_?address/i.test(k)) {
        if (v === true || (typeof v === 'string' && /^(verified|valid|deliverable)$/i.test(v))) verified = true;
      }
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(obj, 0);
  return { email, verified: email ? verified : false };
}
