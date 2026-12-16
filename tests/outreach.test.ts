import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Lead } from '../src/types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OUTREACH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-test-'));
process.env.GMAIL_USER = 'me@gmail.com';
process.env.REQUIRE_VERIFIED = 'false'; // tests must not depend on a local .env
process.env.MIN_DELAY_SEC = '0';
process.env.MAX_DELAY_SEC = '0';
process.env.SEND_TIMEZONE = 'Africa/Lagos';

const { normalizeLead, parseCsv, classifySegment } = await import('../src/leads.js');
const { templateDraft, followUpDraft, validateDraft, draftLead } = await import('../src/draft.js');
const { runSend } = await import('../src/send.js');
const { upsertLeads, loadLeads, saveLeads, addSuppression } = await import('../src/store.js');
const { fillTemplate, extractItems, findEmail, assertProviderOk, MonidError } = await import('../src/monid.js');
const { planSearches, lookupEmails, searchPeople } = await import('../src/find.js');
const { isTechIndustry, emailTrusted } = await import('../src/leads.js');
const profile = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../profile.json'), 'utf8'));

const mk = (o: Record<string, unknown> = {}) =>
  normalizeLead({ name: 'Jane Doe', title: 'IT Support Manager', company: 'Acme', email: 'jane@acme.com', email_status: 'verified', ...o })!;

beforeEach(() => {
  for (const f of fs.readdirSync(process.env.OUTREACH_DATA_DIR!)) fs.rmSync(path.join(process.env.OUTREACH_DATA_DIR!, f));
});

describe('leads', () => {
  it('classifies segments', () => {
    expect(classifySegment('Senior Technical Recruiter')).toBe('recruiter');
    expect(classifySegment('Head of Infrastructure')).toBe('cloud-devops');
    expect(classifySegment('Service Desk Manager')).toBe('it-support');
  });
  it('normalizes varied provider field names', () => {
    const l = normalizeLead({ full_name: 'Dr. sipho Nkosi', job_title: 'DevOps Manager', company_name: 'Capitec', linkedin_url: 'https://linkedin.com/in/x', work_email: 'S@Capitec.com', email_status: 'valid' })!;
    expect(l.firstName).toBe('Sipho');
    expect(l.email).toBe('s@capitec.com');
    expect(l.emailStatus).toBe('verified');
    expect(l.segment).toBe('cloud-devops');
  });
  it('parses quoted CSV', () => {
    const rows = parseCsv('name,company,email\n"Doe, Jane","Acme ""Inc""",j@a.com\n');
    expect(rows[0]).toMatchObject({ name: 'Doe, Jane', company: 'Acme "Inc"', email: 'j@a.com' });
  });
});

describe('monid helpers', () => {
  it('fills templates keeping numeric types', () => {
    expect(fillTemplate({ q: '{{query}} x', limit: '{{limit}}' }, { query: 'a', limit: 10 })).toEqual({ q: 'a x', limit: 10 });
  });
  it('finds people wherever the provider nests them', () => {
    expect(extractItems({ output: { profiles: [{ full_name: 'A' }], total: 1 } })).toHaveLength(1);
    expect(extractItems({ output: { page: { weird: [{ linkedin_url: 'x', full_name: 'B' }] } } })).toHaveLength(1);
    expect(extractItems({ output: { filters: { a: [1, 2] } } })).toEqual([]);
  });
  it('extracts items and emails from odd shapes', () => {
    expect(extractItems({ output: { items: [{ a: 1 }] } })).toHaveLength(1);
    expect(findEmail({ result: { work_email: 'a@b.co', email_status: 'verified' } })).toEqual({ email: 'a@b.co', verified: true });
    expect(findEmail({ nothing: 1 })).toEqual({ email: undefined, verified: false });
  });
});

describe('provider errors', () => {
  it('surfaces a provider rate limit instead of treating it as "no email"', () => {
    expect(() => assertProviderOk({ status: 'COMPLETED', providerResponse: { httpStatus: 429, error: { retryAfterSeconds: 49002 } } })).toThrow(/Rate limited.*14h/);
    expect(() => assertProviderOk({ providerResponse: { httpStatus: 200 } })).not.toThrow();
  });
  it('marks only "valid" emails verified, not catch-all', () => {
    expect(findEmail({ emails: [{ email: 'a@b.co', status: 'valid' }] })).toEqual({ email: 'a@b.co', verified: true });
    expect(findEmail({ emails: [{ email: 'a@b.co', status: 'catch-all' }] })).toEqual({ email: 'a@b.co', verified: false });
  });
});

describe('draft safety', () => {
  it('template drafts pass validation for every segment', () => {
    for (const t of ['IT Support Manager', 'DevOps Manager', 'Technical Recruiter']) {
      const l = mk({ title: t });
      expect(validateDraft(templateDraft(l, profile), l, profile)).toEqual([]);
    }
  });
  it('rejects invented tools, links, spam', () => {
    const l = mk();
    const good = templateDraft(l, profile);
    expect(validateDraft({ ...good, body: good.body + ' I am CCNA certified.' }, l, profile).join()).toMatch(/ccna/i);
    expect(validateDraft({ ...good, body: good.body + ' See https://evil.example' }, l, profile).join()).toMatch(/no links/);
    expect(validateDraft({ ...good, subject: 'ACT NOW!!!' }, l, profile).join()).toMatch(/spammy/);
  });
  it('falls back to template when the LLM invents facts', async () => {
    process.env.LLM_PROVIDER = 'gemini';
    const l = mk();
    const llm = vi.fn().mockResolvedValue({ subject: 'Hello', body: 'I am a remote-ready CCNA expert based in Lagos, Nigeria.' });
    const r = await draftLead(l, profile, { useLlm: true, llm });
    expect(r.draft.source).toBe('template');
    expect(llm).toHaveBeenCalledTimes(2);
    expect(r.note).toMatch(/ccna/i);
  });
  it('accepts a clean LLM draft', async () => {
    process.env.LLM_PROVIDER = 'gemini';
    const l = mk();
    const body = `I'm an early-career cloud and IT support engineer based in Lagos, Nigeria, looking for a remote entry-level role in IT support. I'm open to contract work.\n\nAmongst other things, I was handed a broken microservices app and containerised it with Docker.\n\nCould you point me to who hires for service desk roles at Acme? Happy to send my CV if that would be useful.`;
    const r = await draftLead(l, profile, { useLlm: true, llm: async () => ({ subject: 'Remote IT support roles at Acme', body }) });
    expect(r.draft.source).toBe('llm');
    expect(r.draft.body.startsWith('Hi Jane,')).toBe(true);
    expect(r.draft.body).not.toMatch(/rather not hear|For context/i);
  });
});

describe('first email format', () => {
  it('has no links and offers the CV on request', () => {
    for (const t of ['IT Support Manager', 'DevOps Manager', 'Technical Recruiter']) {
      const d = templateDraft(mk({ title: t }), profile);
      expect(d.body).not.toMatch(/https?:|www\./);
      expect(d.body).toMatch(/send my CV/);
      expect(d.body.trim().endsWith(`${profile.name}\nLinkedIn: ${profile.handles.linkedin}\nMedium: ${profile.handles.medium}`)).toBe(true);
      expect(validateDraft(d, mk({ title: t }), profile)).toEqual([]);
    }
  });
  it('has no opt-out line and uses a real proof point, not "For context"', () => {
    const d = templateDraft(mk({ title: 'DevOps Manager' }), profile).body;
    expect(d).not.toMatch(/rather not hear|For context/i);
    expect(d).toMatch(/Amongst other things, /);
    expect(d.split(/\n\s*\n/).length).toBeGreaterThanOrEqual(5); // greeting, intro, proof, ask, sign-off
  });
  it('tailors the ask to the recipient role', () => {
    const a = templateDraft(mk({ title: 'IT Support Manager' }), profile).body;
    const b = templateDraft(mk({ title: 'Technical Recruiter' }), profile).body;
    expect(a).toMatch(/As IT Support Manager at Acme/);
    expect(a).toMatch(/service desk team hires remotely/);
    expect(b).toMatch(/As Technical Recruiter at Acme/);
    expect(b).toMatch(/openings suitable for remote contractors/);
  });
  it('follow-up may carry only the CV link and still passes checks', () => {
    const l = mk();
    l.draft = templateDraft(l, profile);
    const withCv = { ...profile, links: { ...profile.links, cv: 'https://me.dev/cv' } };
    const f = followUpDraft(l, withCv);
    expect(validateDraft(f, l, withCv, 'followup')).toEqual([]);
    expect(validateDraft({ ...f, body: f.body + ' https://x.io' }, l, withCv, 'followup').join()).toMatch(/only your CV link/);
  });
});

describe('send limits', () => {
  it('dedupes and honours the do-not-contact list', () => {
    addSuppression('@blocked.com');
    expect(upsertLeads([mk(), mk(), mk({ email: 'x@blocked.com', name: 'X Y' })])).toEqual({ added: 1, skipped: 2 });
  });

  const approved = (o: Record<string, unknown>) => {
    const l = mk(o);
    l.draft = templateDraft(l, profile);
    l.status = 'approved';
    return l;
  };
  const wed = new Date('2026-12-16T09:30:00Z');

  it('dry run sends nothing and changes nothing', async () => {
    saveLeads([approved({})]);
    const transport = { sendMail: vi.fn() };
    const s = await runSend(profile, { dryRun: true, now: wed, transport });
    expect(s.planned).toBe(1);
    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(loadLeads()[0].status).toBe('approved');
  });
  it('does not wipe leads added by another command while a send is running', async () => {
    saveLeads([approved({}), approved({ name: 'Bo Lee', email: 'bo@acme.com' })]);
    let first = true;
    const transport = { sendMail: vi.fn().mockImplementation(async () => {
      if (first) { first = false; upsertLeads([mk({ name: 'New Person', email: 'new@fresh.com' })]); } // `find` runs mid-send
      return { messageId: '<id@x>' };
    }) };
    await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    const all = loadLeads();
    expect(all.map((l) => l.email)).toContain('new@fresh.com');
    expect(all.filter((l) => l.status === 'sent')).toHaveLength(2);
  });
  it('sends everyone approved (no per-company or daily limits), records it, never re-sends', async () => {
    saveLeads([approved({}), approved({ name: 'Bo Lee', email: 'bo@acme.com' }), approved({ name: 'Cy Fox', email: 'cy@acme.com' }), approved({ name: 'Di Ray', email: 'di@other.com', email_status: 'found' })]);
    const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<id@x>' }) };
    const s = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(s.skipped).toEqual([]);
    expect(s.sent).toBe(4);
    expect(loadLeads().filter((l) => l.status === 'sent')).toHaveLength(4);
    const again = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(again.sent).toBe(0); // already sent are not re-sent
    // no send-hours restriction either
    const late = await runSend(profile, { dryRun: true, now: new Date('2026-12-19T22:00:00Z'), transport });
    expect(late.stoppedBecause).toBeUndefined();
  });
  it('REQUIRE_VERIFIED=true skips low-confidence guessed addresses', async () => {
    process.env.REQUIRE_VERIFIED = 'true';
    try {
      const guessed = approved({ name: 'Di Ray', email: 'di@other.com', email_status: 'found' });
      guessed.emailScore = 70;
      const good = approved({ name: 'Ed Fay', email: 'ed@other2.com', email_status: 'found' });
      good.emailScore = 95;
      saveLeads([guessed, good, approved({})]);
      const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<id@x>' }) };
      const s = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
      expect(s.sent).toBe(2);
      expect(s.skipped.map((k) => k.reason).join('|')).toMatch(/not verified/);
    } finally {
      delete process.env.REQUIRE_VERIFIED;
    }
  });
  it('sends a due follow-up once, 7+ days after the first email', async () => {
    const l = approved({});
    l.status = 'sent';
    l.sentAt = '2026-12-05T09:00:00Z';
    l.followUp = followUpDraft(l, profile);
    saveLeads([l]);
    const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<f>' }) };
    expect((await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} })).sent).toBe(1);
    expect(loadLeads()[0].status).toBe('followup-sent');
    expect((await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} })).sent).toBe(0);
  });
  it('has no daily cap: sends every approved lead, and --limit still works', async () => {
    saveLeads(Array.from({ length: 25 }, (_, i) => approved({ name: `P${i} Q`, email: `p${i}@d${i % 3}.com` })));
    const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<m>' }) };
    const first = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {}, limit: 5 });
    expect(first.sent).toBe(5);
    const rest = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(rest.sent).toBe(20); // many to the same domains, beyond 10/day: nothing blocks them
  });
  it('stops on an SMTP failure instead of hammering', async () => {
    saveLeads([approved({}), approved({ name: 'Bo Lee', email: 'bo@other.com' })]);
    const transport = { sendMail: vi.fn().mockRejectedValue(Object.assign(new Error('auth failed'), { responseCode: 535 })) };
    const s = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(s.sent).toBe(0);
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
    expect(s.stoppedBecause).toMatch(/SMTP error/);
  });
});

describe('rate limits', () => {
  it('reports the real reason for an HTTP 429 and carries the retry time', async () => {
    const { Monid } = await import('../src/monid.js');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: 'COMPLETED', providerResponse: { httpStatus: 429, error: { retryAfterSeconds: 60 } } }), { status: 429, headers: { 'content-type': 'application/json' } })));
    try {
      await new Monid('k').run('p', '/e', {});
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).toMatch(/rate limited, retry in 60s/);
      expect((e as InstanceType<typeof MonidError>).retryAfter).toBe(60);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  const row = { linkedin_url: 'linkedin.com/in/a', full_name: 'Ann Lee', job_title: 'IT Manager', job_company_name: 'Acme', job_company_industry: 'information technology and services' };
  const cfgs = [
    { name: 'main', provider: 'main', endpoint: '/s', input: { query: '{{query}}' } },
    { name: 'backup', provider: 'backup', endpoint: '/s', input: { query: '{{query}}' } },
  ];
  it('falls back to the next search provider on a 429 and remembers the pause', async () => {
    const paused: Record<string, number> = {};
    const hits: string[] = [];
    const run = async (p: string) => { hits.push(p); if (p === 'main') throw new MonidError(429, 'rate limited', 60); return { output: { data: [row] } }; };
    const plan = planSearches(['it-support'], ['South Africa', 'Ireland'], 2);
    const r = await searchPeople(cfgs, plan, { perSearch: 5, industryFilter: true }, run, () => {}, paused, async () => {}, () => 1_000);
    expect(r.leads).toHaveLength(2);
    expect(hits).toEqual(['main', 'backup', 'backup']); // main tried once, then skipped while paused
    expect(paused['people:main']).toBe(1_000 + 60_000);
  });
  it('waits out a short throttle when it is the only provider, then retries once', async () => {
    let clock = 0;
    let calls = 0;
    const run = async () => { calls++; if (calls === 1) throw new MonidError(429, 'rate limited', 60); return { output: { data: [row] } }; };
    const slept: number[] = [];
    const r = await searchPeople([cfgs[0]], planSearches(['it-support'], ['South Africa'], 1), { perSearch: 5, industryFilter: true }, run, () => {}, {}, async (ms) => { slept.push(ms); clock += ms; }, () => clock);
    expect(r.leads).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(60_000);
  });
  it('gives up cleanly (no crash) when every provider is throttled for hours', async () => {
    const run = async () => { throw new MonidError(429, 'rate limited', 50_000); };
    const r = await searchPeople(cfgs, planSearches(['it-support'], ['South Africa'], 1), { perSearch: 5, industryFilter: true }, run, () => {}, {}, async () => {}, () => 0);
    expect(r.leads).toEqual([]);
  });
});

describe('finding people and emails', () => {
  it('continues the search plan from an offset so each run finds new people', () => {
    const a = planSearches(['it-support', 'cloud-devops'], ['A', 'B', 'C'], 3, 0);
    const b = planSearches(['it-support', 'cloud-devops'], ['A', 'B', 'C'], 3, a[a.length - 1].i + 1);
    const key = (p: { region: string; segment: string; title: string }) => `${p.region}|${p.segment}|${p.title}`;
    expect(b.some((x) => a.map(key).includes(key(x)))).toBe(false);
  });
  it('remembers a rate-limited provider between runs and skips it', async () => {
    const l = mk({ name: 'Ann Lee', job_company_website: 'acme.com' }); delete l.email; delete l.emailStatus;
    const paused: Record<string, number> = {};
    const hits: string[] = [];
    const run = async (p: string) => { hits.push(p); if (p === 'primary') throw new MonidError(429, 'limited', 3600); return { output: { data: { email: 'ann@acme.com', score: 90 } } }; };
    const cfgs = [{ name: 'p', provider: 'primary', endpoint: '/x', input: {} }, { name: 'h', provider: 'hunter', endpoint: '/y', input: {} }];
    await lookupEmails([l], cfgs, 5, run, () => {}, paused, 1_000_000);
    expect(paused.p).toBe(1_000_000 + 3_600_000);
    const l2 = mk({ name: 'Bo Ray' }); delete l2.email; delete l2.emailStatus;
    hits.length = 0;
    await lookupEmails([l2], cfgs, 5, run, () => {}, paused, 1_000_001);
    expect(hits).toEqual(['hunter']); // primary not even tried
  });
  it('spreads a small search cap across regions and segments', () => {
    const plan = planSearches(['it-support', 'cloud-devops', 'recruiter'], ['South Africa', 'United Arab Emirates', 'United Kingdom', 'Netherlands'], 4);
    expect(plan).toHaveLength(4);
    expect(new Set(plan.map((p) => p.region)).size).toBe(4);
    expect(new Set(plan.map((p) => p.segment)).size).toBeGreaterThan(1);
  });
  it('never repeats a search', () => {
    const plan = planSearches(['it-support'], ['A', 'B'], 6);
    expect(new Set(plan.map((p) => `${p.region}|${p.title}`)).size).toBe(plan.length);
  });
  it('filters known non-tech industries, keeps tech and unknown', () => {
    expect(isTechIndustry('Information Technology & Services')).toBe(true);
    expect(isTechIndustry('Computer Software')).toBe(true);
    expect(isTechIndustry(undefined)).toBe(true);
    expect(isTechIndustry('Primary/Secondary Education')).toBe(false);
    expect(isTechIndustry('Retail')).toBe(false);
    expect(isTechIndustry('Civil Engineering')).toBe(false);
    expect(isTechIndustry('Staffing and Recruiting')).toBe(false);
    expect(isTechIndustry('Staffing and Recruiting', 'recruiter')).toBe(true);
  });
  it('treats provider-guessed emails by score; accept_all is not verified', () => {
    const hunter = (status: string, score: number) => ({ data: { email: 'a@b.co', score, accept_all: false, verification: { status } } });
    expect(findEmail(hunter('accept_all', 97))).toEqual({ email: 'a@b.co', verified: false, score: 97 });
    expect(findEmail(hunter('valid', 90))).toEqual({ email: 'a@b.co', verified: true, score: 90 });
    expect(emailTrusted({ emailStatus: 'found', emailScore: 97 }, 85)).toBe(true);
    expect(emailTrusted({ emailStatus: 'found', emailScore: 74 }, 85)).toBe(false);
    expect(emailTrusted({ emailStatus: 'verified' }, 85)).toBe(true);
    expect(emailTrusted({ emailStatus: 'found' }, 85)).toBe(false);
  });
  it('falls back to the next provider when one is rate limited, and stops using the limited one', async () => {
    const leads = [mk({ email: undefined, name: 'Ann Lee', email_status: undefined, job_company_website: 'https://www.acme.com/about' }), mk({ email: undefined, name: 'Bo Ray', email_status: undefined, job_company_website: 'bray.io' })];
    for (const l of leads) { delete l.email; delete l.emailStatus; }
    const calls: string[] = [];
    const run = async (provider: string, _e: string, input: any) => {
      calls.push(provider);
      if (provider === 'primary') throw new MonidError(429, 'provider returned HTTP 429. Rate limited: try again in about 14h.');
      return { output: { data: { email: `${input.queryParams.first_name}@${input.queryParams.domain}`.toLowerCase(), score: 95, verification: { status: 'accept_all' } } } };
    };
    const cfgs = [
      { name: 'p', provider: 'primary', endpoint: '/x', input: { linkedinUrl: '{{linkedin}}' }, inputByName: { fullName: '{{name}}' } },
      { name: 'h', provider: 'hunter', endpoint: '/y', needs: ['domain' as const], input: { queryParams: { domain: '{{domain}}', first_name: '{{first}}', last_name: '{{last}}' } } },
    ];
    const r = await lookupEmails(leads, cfgs, 10, run, () => {});
    expect(r.found).toBe(2);
    expect(calls.filter((c) => c === 'primary')).toHaveLength(1); // disabled after the first 429
    expect(leads[0].email).toBe('ann@acme.com');
    expect(leads[0].emailScore).toBe(95);
    expect(leads[0].emailStatus).toBe('found');
  });
  it('respects the lookup cap and skips providers whose needs are missing', async () => {
    const mkL = (n: string) => { const l = mk({ name: n, job_company_website: '' }); delete l.email; delete l.emailStatus; return l; };
    const leads = [mkL('Cy Dee'), mkL('Di Eve'), mkL('Ed Fay')];
    const run = vi.fn();
    const r = await lookupEmails(leads, [{ provider: 'h', endpoint: '/y', needs: ['domain'], input: { d: '{{domain}}' } }], 2, run, () => {});
    expect(run).not.toHaveBeenCalled(); // no domain, so provider skipped (nothing charged)
    expect(r.lookups).toBe(2);
  });
});

import { guessEmails, guessAndVerify, classifyReply } from '../src/smtpcheck.js';

describe('free mailbox check', () => {
  it('guesses common patterns, ignoring accents and punctuation', () => {
    const g = guessEmails('José', "O'Neil", 'www.Acme.com');
    expect(g[0]).toBe('jose.oneil@acme.com');
    expect(g).toContain('joneil@acme.com');
    expect(guessEmails('A', 'B', 'nodot')).toEqual([]);
  });
  it('classifies SMTP reply codes', () => {
    expect(classifyReply(250)).toBe('ok');
    expect(classifyReply(550)).toBe('no');
    expect(classifyReply(450)).toBe('maybe');
  });
  it('keeps only confirmed-valid, skips catch-all domains, stops on unreachable servers', async () => {
    const mk = (name: string, domain: string) => ({ id: name, name, firstName: name.split(' ')[0], company: 'X', companyDomain: domain, status: 'new' } as Lead);
    const leads = [mk('Ann Lee', 'good.com'), mk('Bob Ray', 'catch.com'), mk('Cy Day', 'catch.com'), mk('Di Fox', 'good.com')];
    const calls: string[] = [];
    const verify = async (e: string) => { calls.push(e); return e.endsWith('@catch.com') ? 'catchall' as const : e === 'ann.lee@good.com' || e === 'dilox@good.com' ? 'valid' as const : 'invalid' as const; };
    const r = await guessAndVerify(leads, verify, 50, () => {}, 4, 1);
    expect(leads[0].email).toBe('ann.lee@good.com');
    expect(leads[0].emailStatus).toBe('verified');
    expect(leads[1].email).toBeUndefined();
    expect(calls.filter((c) => c.endsWith('@catch.com')).length).toBe(1);
    expect(r.catchall).toBe(1);
  });
});

import net from 'node:net';
import { makeSmtpVerifier } from '../src/smtpcheck.js';

describe('smtp verifier against a fake server', () => {
  const serve = (catchAll: boolean) => new Promise<net.Server>((res) => {
    const srv = net.createServer((c) => {
      c.write('220 fake ESMTP\r\n');
      c.on('data', (d) => { for (const l of d.toString().split('\r\n').filter(Boolean)) {
        if (/^EHLO/.test(l)) c.write('250-fake\r\n250 SIZE\r\n');
        else if (/^(MAIL|RSET)/.test(l)) c.write('250 ok\r\n');
        else if (/^RCPT/.test(l)) c.write(catchAll || l.includes('real') ? '250 ok\r\n' : '550 5.1.1 no such user\r\n');
        else if (/^QUIT/.test(l)) c.end('221 bye\r\n'); } });
    }).listen(0, '127.0.0.1', () => res(srv));
  });
  it('valid / invalid / catch-all / unreachable', async () => {
    const a = await serve(false), b = await serve(true);
    const port = (s: net.Server) => (s.address() as net.AddressInfo).port;
    const v1 = makeSmtpVerifier({ from: 'a@b.co', mx: '127.0.0.1', port: port(a), timeoutMs: 2000 });
    expect(await v1('real@one.test')).toBe('valid');
    expect(await v1('ghost@two.test')).toBe('invalid');
    const v2 = makeSmtpVerifier({ from: 'a@b.co', mx: '127.0.0.1', port: port(b), timeoutMs: 2000 });
    expect(await v2('real@three.test')).toBe('catchall');
    const v3 = makeSmtpVerifier({ from: 'a@b.co', mx: '127.0.0.1', port: 1, timeoutMs: 1000 });
    expect(await v3('x@four.test')).toBe('unknown');
    a.close(); b.close();
  });
});

import { makeHunterFinder } from '../src/hunter.js';

describe('direct hunter', () => {
  const lead = { id: 'x', name: 'Ann Lee', firstName: 'Ann', company: 'Acme', companyDomain: 'acme.com', status: 'new' } as Lead;
  const resp = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: 'x', json: async () => body }) as unknown as Response;
  it('parses an email, sends the key in a header, uses the domain', async () => {
    let url = '', hdr: any;
    const f = makeHunterFinder('KEY', (async (u: any, init: any) => { url = String(u); hdr = init.headers; return resp(200, { data: { email: 'Ann.Lee@acme.com', score: 91, verification: { status: 'accept_all' } } }); }) as any);
    expect(await f(lead)).toEqual({ email: 'ann.lee@acme.com', score: 91, verified: false });
    expect(url).toContain('domain=acme.com'); expect(url).toContain('last_name=Lee'); expect(url).not.toContain('KEY'); expect(hdr['X-API-KEY']).toBe('KEY');
  });
  it('returns null when nothing is found and throws on rate limit', async () => {
    expect(await makeHunterFinder('K', (async () => resp(200, { data: { email: null } })) as any)(lead)).toBeNull();
    await expect(makeHunterFinder('K', (async () => resp(429, { errors: [{ details: 'limit' }] })) as any)(lead)).rejects.toMatchObject({ status: 429 });
  });
  it('lookupEmails uses hunter first, skips paid hunterio, pauses on 429 then falls back', async () => {
    const leads = [{ ...lead, id: '1' }, { ...lead, id: '2', name: 'Bo Ray', firstName: 'Bo' }] as Lead[];
    let n = 0;
    const direct = async (): Promise<any> => { if (++n === 1) return { email: 'a@acme.com', score: 90, verified: false }; const { HunterError } = await import('../src/hunter.js'); throw new HunterError(429, 'limit'); };
    const paid: string[] = [];
    const cfgs = [{ provider: 'hunterio', endpoint: '/e', input: {} }, { provider: 'other', endpoint: '/e', input: {} }] as any;
    const paused: Record<string, number> = {};
    const r = await lookupEmails(leads, cfgs, 10, async (p) => { paid.push(p); return { output: { email: 'b@acme.com', score: 88 } }; }, () => {}, paused, Date.now(), direct);
    expect(leads[0].email).toBe('a@acme.com');
    expect(leads[1].email).toBe('b@acme.com');
    expect(paid).toEqual(['hunterio']);
    expect(paused.hunter).toBeGreaterThan(Date.now());
    expect(r.found).toBe(2);
  });
});

import { isGiant } from '../src/leads.js';
describe('giants filter', () => {
  it('flags household names by domain or name, keeps small firms', () => {
    expect(isGiant({ company: 'Amazon Web Services (AWS)', companyDomain: 'aws.amazon.com' })).toBe(true);
    expect(isGiant({ company: 'Mastercard', companyDomain: undefined })).toBe(true);
    expect(isGiant({ company: 'Whatever', companyDomain: 'mail.microsoft.com' })).toBe(true);
    expect(isGiant({ company: 'TBAuctions', companyDomain: 'tbauctions.com' })).toBe(false);
    expect(isGiant({ company: 'Visage Labs', companyDomain: 'visagelabs.io' })).toBe(false);
  });
});

import { pickProofs } from '../src/draft.js';
describe('proof rotation', () => {
  it('is stable per lead but varies across people and segments', () => {
    const leads = Array.from({ length: 30 }, (_, i) => mk({ name: `Person ${i}`, email: `p${i}@acme.com`, title: 'DevOps Manager' }));
    expect(pickProofs(leads[0], profile)).toEqual(pickProofs(leads[0], profile));
    const used = new Set(leads.map((l) => pickProofs(l, profile).join('-')));
    expect(used.size).toBeGreaterThanOrEqual(4);
    const bodies = new Set(leads.map((l) => templateDraft(l, profile).body.split('\n\n')[2]));
    expect(bodies.size).toBeGreaterThanOrEqual(4);
  });
  it('keeps IT support proofs IT-related and DevOps proofs DevOps-related', () => {
    const itOk = new Set([8, 9, 11, 12, 7, 2, 6]);        // DNS, access/secrets, Linux, monitoring, IAM, alerting tool, write-ups
    const devopsOk = new Set([0, 1, 3, 4, 10]);            // pipeline, blue/green, SwiftDeploy, platform, Jenkins/Ansible
    for (let i = 0; i < 60; i++) {
      const it = pickProofs(mk({ name: `It ${i}`, email: `i${i}@a.com`, title: 'IT Support Manager' }), profile);
      expect(it.every((x) => x !== undefined && itOk.has(x))).toBe(true);
      const dv = pickProofs(mk({ name: `Dv ${i}`, email: `d${i}@a.com`, title: 'DevOps Manager' }), profile);
      expect(dv.every((x) => x !== undefined && devopsOk.has(x))).toBe(true);
    }
  });
});

import { isRoleProof } from '../src/draft.js';
describe('role wording', () => {
  it('introduces job-based proof as roles and project proof as things', () => {
    expect(isRoleProof(profile.highlights[10])).toBe(true);
    expect(isRoleProof(profile.highlights[0])).toBe(false);
    const bodies = Array.from({ length: 40 }, (_, i) => templateDraft(mk({ name: `Dev ${i}`, email: `d${i}@a.com`, title: 'DevOps Manager' }), profile).body);
    expect(bodies.some((b) => /Amongst other things, I built a CI\/CD pipeline[^\n]*And, amongst other roles, at Palette Labs/.test(b))).toBe(true);
    expect(bodies.every((b) => !/Amongst other things, at Palette/.test(b) && !/On top of that, at Palette/.test(b))).toBe(true);
  });
});

describe('paid lookup budget', () => {
  it('never calls paid providers when the guard says no, still uses free direct lookups', async () => {
    const leads = [mk({ name: 'A One', email: undefined }), mk({ name: 'B Two', email: undefined })].map((l, i) => ({ ...l, id: 'g' + i, email: undefined })) as Lead[];
    const paid = vi.fn(async () => ({ output: { email: 'x@acme.com', score: 99 } }));
    const direct = async (l: Lead) => (l.id === 'g0' ? { email: 'a@acme.com', score: 90, verified: false } : null);
    const cfgs = [{ provider: 'p', endpoint: '/e', input: {} }] as any;
    const r = await lookupEmails(leads, cfgs, 10, paid as any, () => {}, {}, Date.now(), direct, async () => false);
    expect(paid).not.toHaveBeenCalled();
    expect(r.found).toBe(1);
    expect(leads[1].email).toBeUndefined();
  });
  it('spends until the guard stops it', async () => {
    const leads = Array.from({ length: 4 }, (_, i) => ({ ...mk({ name: `P ${i}` }), id: 'h' + i, email: undefined })) as Lead[];
    let allowed = 2;
    const paid = vi.fn(async () => ({ output: { email: `e${Math.random()}@acme.com`, score: 99 } }));
    const cfgs = [{ provider: 'p', endpoint: '/e', input: {} }] as any;
    await lookupEmails(leads, cfgs, 10, paid as any, () => {}, {}, Date.now(), undefined, async () => allowed-- > 0);
    expect(paid).toHaveBeenCalledTimes(2);
  });
});
