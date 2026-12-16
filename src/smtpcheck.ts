import dns from 'node:dns/promises';
import net from 'node:net';
import type { Lead } from './types.js';

/**
 * Free mailbox check: ask the company's mail server whether an address exists (RCPT TO), without sending anything.
 * Needs outbound port 25 (works from many home networks, blocked on most clouds).
 *  valid     - server accepted the address AND rejected a random one (so it is not a catch-all)
 *  invalid   - server said the mailbox does not exist (5.1.1 / 550 user unknown)
 *  catchall  - server accepts any address, so we cannot know
 *  unknown   - blocked, timeout, greylisted, or ambiguous; never treated as usable
 */
export type SmtpResult = 'valid' | 'invalid' | 'catchall' | 'unknown';
export type SmtpVerify = (email: string) => Promise<SmtpResult>;

type Reply = { code: number; text: string };

/** One SMTP conversation over a socket, reading multi-line replies. */
function session(host: string, timeoutMs: number): Promise<{ send: (line: string) => Promise<Reply>; close: () => void; greeting: Reply }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port: 25 });
    let buf = '';
    let waiter: ((r: Reply) => void) | null = null;
    let failed: ((e: Error) => void) | null = reject;
    const timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
    const fail = (e: Error) => { sock.destroy(); failed?.(e); };
    sock.setEncoding('utf8');
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('closed')));
    sock.on('data', (d: string) => {
      buf += d;
      const lines = buf.split(/\r?\n/);
      // a reply is complete when a line looks like "250 text" (space after the code)
      const doneAt = lines.findIndex((ln) => /^\d{3} /.test(ln) || /^\d{3}$/.test(ln));
      if (doneAt === -1) return;
      const last = lines[doneAt];
      buf = lines.slice(doneAt + 1).join('\n');
      const r = { code: +last.slice(0, 3), text: lines.slice(0, doneAt + 1).join(' ') };
      const w = waiter; waiter = null;
      w?.(r);
    });
    const read = () => new Promise<Reply>((res, rej) => { waiter = res; failed = rej; });
    sock.once('connect', async () => {
      try {
        const greeting = await read();
        clearTimeout(timer);
        const t2 = () => setTimeout(() => fail(new Error('timeout')), timeoutMs);
        resolve({
          greeting,
          send: async (line) => { const t = t2(); sock.write(line + '\r\n'); try { return await read(); } finally { clearTimeout(t); } },
          close: () => { try { sock.write('QUIT\r\n'); } catch { /* ignore */ } sock.destroy(); },
        });
      } catch (e) { fail(e as Error); }
    });
  });
}

export function classifyReply(code: number): 'ok' | 'no' | 'maybe' {
  if (code === 250 || code === 251) return 'ok';
  if (code === 550 || code === 551 || code === 553 || code === 554) return 'no';
  return 'maybe'; // 4xx greylisting/temporary, 5xx policy blocks, anything odd
}

const domainCache = new Map<string, { mx: string[]; catchall?: boolean }>();

/** Real verifier. Probes the address plus a random one on the same domain to detect catch-all servers. */
export function makeSmtpVerifier(opts: { from: string; helo?: string; timeoutMs?: number } ): SmtpVerify {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const helo = opts.helo ?? 'mail.local';
  return async (email) => {
    const domain = email.split('@')[1]?.toLowerCase();
    if (!domain) return 'unknown';
    let info = domainCache.get(domain);
    if (!info) {
      try {
        const mx = (await dns.resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
        info = { mx };
      } catch { info = { mx: [] }; }
      domainCache.set(domain, info);
    }
    if (!info.mx.length) return 'invalid'; // domain cannot receive mail
    let s;
    try { s = await session(info.mx[0], timeoutMs); } catch { return 'unknown'; }
    try {
      if (s.greeting.code !== 220) return 'unknown';
      const ehlo = await s.send(`EHLO ${helo}`);
      if (ehlo.code !== 250) { const h = await s.send(`HELO ${helo}`); if (h.code !== 250) return 'unknown'; }
      const mf = await s.send(`MAIL FROM:<${opts.from}>`);
      if (mf.code !== 250) return 'unknown';
      const rc = classifyReply((await s.send(`RCPT TO:<${email}>`)).code);
      if (rc === 'no') return 'invalid';
      if (rc === 'maybe') return 'unknown';
      if (info.catchall === undefined) {
        const probe = `zz${Math.random().toString(36).slice(2, 10)}qx@${domain}`;
        await s.send('RSET');
        await s.send(`MAIL FROM:<${opts.from}>`);
        info.catchall = classifyReply((await s.send(`RCPT TO:<${probe}>`)).code) === 'ok';
      }
      return info.catchall ? 'catchall' : 'valid';
    } catch { return 'unknown'; } finally { s.close(); }
  };
}

const clean = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');

/** Most common corporate patterns, most likely first. */
export function guessEmails(first: string, last: string, domain: string): string[] {
  const f = clean(first), l = clean(last), d = domain.toLowerCase().replace(/^www\./, '');
  if (!f || !l || !d.includes('.')) return [];
  const local = [`${f}.${l}`, `${f}${l}`, `${f[0]}${l}`, `${f}`, `${f}${l[0]}`, `${f[0]}.${l}`, `${l}.${f}`, `${f}_${l}`];
  return [...new Set(local)].map((x) => `${x}@${d}`);
}

/** Try patterns for each lead with a domain and no email; keep only confirmed-valid addresses. Free (no Monid spend). */
export async function guessAndVerify(
  leads: Lead[], verify: SmtpVerify, max: number, log: (s: string) => void, maxPatterns = 4,
): Promise<{ tried: number; found: number; catchall: number; unknown: number }> {
  const stat = { tried: 0, found: 0, catchall: 0, unknown: 0 };
  const catchallDomains = new Set<string>();
  const unknownByDomain = new Map<string, number>();
  for (const l of leads) {
    if (l.email || !l.companyDomain || stat.tried >= max) continue;
    const domain = l.companyDomain.toLowerCase();
    if (catchallDomains.has(domain)) continue;
    if ((unknownByDomain.get(domain) ?? 0) >= 2) continue; // server won't talk to us; stop hammering it
    const last = l.name.split(/\s+/).slice(1).join(' ');
    const guesses = guessEmails(l.firstName || l.name.split(/\s+/)[0], last.split(/\s+/).pop() ?? '', domain).slice(0, maxPatterns);
    if (!guesses.length) continue;
    stat.tried++;
    for (const g of guesses) {
      const r = await verify(g);
      if (r === 'valid') { l.email = g; l.emailStatus = 'verified'; l.emailScore = 100; stat.found++; log(`  ✓ ${l.name} → ${g}`); break; }
      if (r === 'catchall') { catchallDomains.add(domain); stat.catchall++; break; }
      if (r === 'unknown') { unknownByDomain.set(domain, (unknownByDomain.get(domain) ?? 0) + 1); stat.unknown++; break; }
    }
  }
  return stat;
}
