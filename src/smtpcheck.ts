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
export let lastSmtpNote = '';

type Reply = { code: number; text: string };

/** One SMTP conversation over a socket, reading multi-line replies. Every failure rejects the pending call (never hangs). */
function session(host: string, timeoutMs: number, port = 25): Promise<{ send: (line: string) => Promise<Reply>; close: () => void; greeting: Reply }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    let buf = '';
    let pending: { res: (r: Reply) => void; rej: (e: Error) => void } | null = null;
    let dead: Error | null = null;
    let timer: NodeJS.Timeout | undefined;
    const fail = (e: Error) => {
      if (dead) return;
      dead = e;
      clearTimeout(timer);
      sock.destroy();
      pending?.rej(e);
      pending = null;
    };
    const next = (): Promise<Reply> => new Promise<Reply>((res, rej) => {
      if (dead) return rej(dead);
      pending = { res, rej };
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error('timeout')), timeoutMs);
      flush();
    });
    // a reply is complete at the first line shaped "250 text" (space after the code); extra data stays buffered
    const flush = () => {
      if (!pending) return;
      const lines = buf.split(/\r?\n/);
      const doneAt = lines.findIndex((ln) => /^\d{3}( |$)/.test(ln));
      if (doneAt === -1) return;
      const reply = { code: +lines[doneAt].slice(0, 3), text: lines.slice(0, doneAt + 1).join(' ') };
      buf = lines.slice(doneAt + 1).join('\n');
      clearTimeout(timer);
      const p = pending; pending = null;
      p.res(reply);
    };
    sock.setEncoding('utf8');
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('connection closed by server')));
    sock.on('data', (d: string) => { buf += d; flush(); });
    sock.once('connect', async () => {
      try {
        const greeting = await next();
        resolve({
          greeting,
          send: (line) => { if (dead) return Promise.reject(dead); sock.write(line + '\r\n'); return next(); },
          close: () => { if (!dead) { try { sock.write('QUIT\r\n'); } catch { /* ignore */ } } clearTimeout(timer); sock.destroy(); },
        });
      } catch (e) { reject(e); }
    });
    sock.once('error', reject); // connection refused / unreachable before connect
    timer = setTimeout(() => { fail(new Error('connect timeout')); reject(new Error('connect timeout')); }, timeoutMs);
  });
}

export function classifyReply(code: number): 'ok' | 'no' | 'maybe' {
  if (code === 250 || code === 251) return 'ok';
  if (code === 550 || code === 551 || code === 553 || code === 554) return 'no';
  return 'maybe'; // 4xx greylisting/temporary, 5xx policy blocks, anything odd
}

const domainCache = new Map<string, { mx: string[]; catchall?: boolean }>();

/** Real verifier. Probes the address plus a random one on the same domain to detect catch-all servers. */
export function makeSmtpVerifier(opts: { from: string; helo?: string; timeoutMs?: number; port?: number; mx?: string } ): SmtpVerify {
  const timeoutMs = opts.timeoutMs ?? 8_000;
  const helo = opts.helo ?? 'mail.local';
  return async (email) => {
    const domain = email.split('@')[1]?.toLowerCase();
    if (!domain) return 'unknown';
    let info = domainCache.get(domain);
    if (!info) {
      if (opts.mx) info = { mx: [opts.mx] };
      else try {
        const mx = (await dns.resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((m) => m.exchange);
        info = { mx };
      } catch { info = { mx: [] }; }
      domainCache.set(domain, info);
    }
    if (!info.mx.length) return 'invalid'; // domain cannot receive mail
    let s;
    try { s = await session(info.mx[0], timeoutMs, opts.port); } catch (e) { lastSmtpNote = `${info.mx[0]}: ${(e as Error).message}`; return 'unknown'; }
    try {
      if (s.greeting.code !== 220) { lastSmtpNote = `greeting: ${s.greeting.text.slice(0, 120)}`; return 'unknown'; }
      const ehlo = await s.send(`EHLO ${helo}`);
      if (ehlo.code !== 250) { const h = await s.send(`HELO ${helo}`); if (h.code !== 250) return 'unknown'; }
      const mf = await s.send(`MAIL FROM:<${opts.from}>`);
      if (mf.code !== 250) { lastSmtpNote = `MAIL FROM: ${mf.text.slice(0, 120)}`; return 'unknown'; }
      const rc = classifyReply((await s.send(`RCPT TO:<${email}>`)).code);
      if (rc === 'no') return 'invalid';
      if (rc === 'maybe') { lastSmtpNote = 'RCPT TO not clear (temporary or policy reply)'; return 'unknown'; }
      if (info.catchall === undefined) {
        const probe = `zz${Math.random().toString(36).slice(2, 10)}qx@${domain}`;
        await s.send('RSET');
        await s.send(`MAIL FROM:<${opts.from}>`);
        info.catchall = classifyReply((await s.send(`RCPT TO:<${probe}>`)).code) === 'ok';
      }
      return info.catchall ? 'catchall' : 'valid';
    } catch (e) { lastSmtpNote = (e as Error).message; return 'unknown'; } finally { s.close(); }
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

/** Try patterns for each lead with a domain and no email; keep only confirmed-valid addresses. Free (no Monid spend). Runs several people in parallel. */
export async function guessAndVerify(
  leads: Lead[], verify: SmtpVerify, max: number, log: (s: string) => void, maxPatterns = 4, concurrency = 6,
): Promise<{ tried: number; found: number; catchall: number; unknown: number }> {
  const stat = { tried: 0, found: 0, catchall: 0, unknown: 0 };
  const catchallDomains = new Set<string>();
  const unknownByDomain = new Map<string, number>();
  const queue = leads.filter((l) => !l.email && l.companyDomain).slice(0, max);
  let done = 0;
  const one = async (l: Lead) => {
    const domain = l.companyDomain!.toLowerCase().replace(/^www\./, '');
    const tag = () => `[${++done}/${queue.length}] ${l.name} @ ${domain}`;
    if (catchallDomains.has(domain)) { log(`${tag()}: catch-all domain, skipped`); return; }
    if ((unknownByDomain.get(domain) ?? 0) >= 2) { log(`${tag()}: server not answering, skipped`); return; }
    const last = l.name.split(/\s+/).slice(1).join(' ');
    const guesses = guessEmails(l.firstName || l.name.split(/\s+/)[0], last.split(/\s+/).pop() ?? '', domain).slice(0, maxPatterns);
    if (!guesses.length) { log(`${tag()}: no usable name/domain, skipped`); return; }
    stat.tried++;
    let outcome = 'none of the guesses exist';
    for (const g of guesses) {
      const r = await verify(g);
      if (r === 'valid') { l.email = g; l.emailStatus = 'verified'; l.emailScore = 100; stat.found++; outcome = `✓ ${g}`; break; }
      if (r === 'catchall') { catchallDomains.add(domain); stat.catchall++; outcome = 'catch-all domain, cannot tell'; break; }
      if (r === 'unknown') { unknownByDomain.set(domain, (unknownByDomain.get(domain) ?? 0) + 1); stat.unknown++; outcome = `unreachable (${lastSmtpNote || 'no answer'})`; break; }
    }
    log(`${tag()}: ${outcome}`);
  };
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => { while (i < queue.length) await one(queue[i++]); }));
  return stat;
}
