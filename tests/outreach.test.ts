import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OUTREACH_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'outreach-test-'));
process.env.GMAIL_USER = 'me@gmail.com';
process.env.MIN_DELAY_SEC = '0';
process.env.MAX_DELAY_SEC = '0';
process.env.SEND_TIMEZONE = 'Africa/Lagos';
process.env.SEND_WINDOW = '09:00-16:00';

const { normalizeLead, parseCsv, classifySegment } = await import('../src/leads.js');
const { templateDraft, followUpDraft, validateDraft, draftLead, OPT_OUT } = await import('../src/draft.js');
const { dailyAllowance, inSendWindow, runSend } = await import('../src/send.js');
const { upsertLeads, loadLeads, saveLeads, addSuppression } = await import('../src/store.js');
const { fillTemplate, extractItems, findEmail, assertProviderOk } = await import('../src/monid.js');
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
  it('rejects invented tools, unknown links, missing opt-out, spam', () => {
    const l = mk();
    const good = templateDraft(l, profile);
    expect(validateDraft({ ...good, body: good.body + ' I am CCNA certified.' }, l, profile).join()).toMatch(/ccna/i);
    expect(validateDraft({ ...good, body: good.body + ' See https://evil.example' }, l, profile).join()).toMatch(/no links/);
    expect(validateDraft({ ...good, body: good.body.replace(OPT_OUT, '') }, l, profile).join()).toMatch(/opt-out/);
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
    const body = `I'm an early-career cloud and IT support engineer based in Lagos, Nigeria, looking for a remote entry-level role in IT support. I'm open to contract work.\n\nI tracked down a DNS resolver failure that was blocking AWS CLI access. Could you point me to who hires for service desk roles at Acme? Happy to send my CV if that would be useful.`;
    const r = await draftLead(l, profile, { useLlm: true, llm: async () => ({ subject: 'Remote IT support roles at Acme', body }) });
    expect(r.draft.source).toBe('llm');
    expect(r.draft.body.startsWith('Hi Jane,')).toBe(true);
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
  it('ramps 10 → 20 → cap', () => {
    const now = new Date('2026-03-01T10:00:00Z');
    expect(dailyAllowance(undefined, now, 30)).toBe(10);
    expect(dailyAllowance('2026-02-20T10:00:00Z', now, 30)).toBe(20);
    expect(dailyAllowance('2026-01-01T10:00:00Z', now, 30)).toBe(30);
    expect(dailyAllowance('2026-01-01T10:00:00Z', now, 15)).toBe(15);
  });
  it('only sends Mon-Fri inside the window (Lagos time)', () => {
    expect(inSendWindow(new Date('2026-12-16T09:30:00Z'), '09:00-16:00', 'Africa/Lagos')).toBe(true); // Wed 10:30 WAT
    expect(inSendWindow(new Date('2026-12-16T03:00:00Z'), '09:00-16:00', 'Africa/Lagos')).toBe(false);
    expect(inSendWindow(new Date('2026-12-19T09:30:00Z'), '09:00-16:00', 'Africa/Lagos')).toBe(false); // Saturday
  });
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
  it('sends, records, and enforces per-domain + verified + window rules', async () => {
    saveLeads([approved({}), approved({ name: 'Bo Lee', email: 'bo@acme.com' }), approved({ name: 'Cy Fox', email: 'cy@acme.com' }), approved({ name: 'Di Ray', email: 'di@other.com', email_status: 'found' })]);
    const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<id@x>' }) };
    const s = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(s.sent).toBe(2); // 2 per domain cap; third acme skipped; unverified skipped
    expect(s.skipped.map((k) => k.reason).join('|')).toMatch(/already 2 emails to acme.com/);
    expect(s.skipped.map((k) => k.reason).join('|')).toMatch(/not marked verified/);
    expect(loadLeads().filter((l) => l.status === 'sent')).toHaveLength(2);
    const again = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(again.sent).toBe(0); // already sent are not re-sent
    const closed = await runSend(profile, { dryRun: false, now: new Date('2026-12-16T22:00:00Z'), transport });
    expect(closed.stoppedBecause).toMatch(/outside send window/);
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
  it('respects the week-1 allowance of 10', async () => {
    saveLeads(Array.from({ length: 15 }, (_, i) => approved({ name: `P${i} Q`, email: `p${i}@d${i}.com` })));
    const transport = { sendMail: vi.fn().mockResolvedValue({ messageId: '<m>' }) };
    const s = await runSend(profile, { dryRun: false, now: wed, transport, sleep: async () => {} });
    expect(s.sent).toBe(10);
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
