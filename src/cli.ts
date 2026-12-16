import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { Command } from 'commander';
import { ROOT, loadMonidConfig, loadProfile, settings } from './config.js';
import { Monid } from './monid.js';
import { emailProviders, lookupEmails, peopleProviders, planSearches, searchPeople } from './find.js';
import { emailTrusted } from './leads.js';
import { hunterCredits, makeHunterFinder } from './hunter.js';
import { guessAndVerify, lastSmtpNote, makeSmtpVerifier } from './smtpcheck.js';
import { normalizeLead, parseCsv } from './leads.js';
import { draftLead, followUpDraft, validateDraft } from './draft.js';
import { REGIONS, TITLES } from './queries.js';
import { followUpDue, localDateKey, runSend } from './send.js';
import { addSuppression, loadLeads, loadPaused, loadSearchOffset, loadSendLog, saveLeads, savePaused, saveSearchOffset, upsertLeads } from './store.js';
import type { Lead, Segment } from './types.js';

const program = new Command().name('outreach').description('Find contacts, draft personalized emails, review, and send slowly from Gmail.');
const say = (s = '') => console.log(s);
const SEGMENTS: Segment[] = ['it-support', 'cloud-devops', 'recruiter'];

function saveDebug(file: string, data: unknown) {
  const dir = path.join(settings.dataDir, 'debug');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, file), JSON.stringify(data) + '\n');
}

program.command('init').description('Create .env and monid.config.json from the examples').action(() => {
  for (const [from, to] of [['.env.example', '.env'], ['monid.config.example.json', 'monid.config.json']]) {
    const dst = path.join(ROOT, to);
    if (fs.existsSync(dst)) say(`kept existing ${to}`);
    else { fs.copyFileSync(path.join(ROOT, from), dst); say(`created ${to}`); }
  }
  say('\nNext: edit .env (keys), profile.json (your facts, add links.cv), then run: npm run outreach -- doctor');
});

program.command('doctor').description('Check that everything is configured (never prints secrets)').action(() => {
  const ok = (b: boolean, label: string, fix = '') => say(`${b ? '✓' : '✗'} ${label}${b ? '' : '  → ' + fix}`);
  let profileOk = false;
  try { const p = loadProfile(); profileOk = true; ok(!!p.links.cv, 'profile.links.cv (only used in follow-ups and replies; first emails have no links)', 'host your CV (portfolio/Drive) and add the URL'); } catch (e) { ok(false, 'profile.json', (e as Error).message); }
  ok(profileOk, 'profile.json readable');
  ok(!!settings.hunterKey, 'HUNTER_API_KEY (optional: free ~50 lookups a month, used before paid Monid lookups)', 'sign up at hunter.io, copy the API key');
  ok(!!settings.monidKey, 'MONID_API_KEY', 'create at app.monid.ai/access/api-keys');
  ok(fs.existsSync(path.join(ROOT, 'monid.config.json')), 'monid.config.json', 'npm run outreach -- init');
  const llm = settings.llmProvider;
  ok(llm === 'none' || (llm === 'gemini' && !!settings.geminiKey) || (llm === 'groq' && !!settings.groqKey), `LLM_PROVIDER=${llm} has its key`, 'set GEMINI_API_KEY (or LLM_PROVIDER=none for templates)');
  ok(!!settings.gmailUser && !!settings.gmailPass, 'GMAIL_USER + GMAIL_APP_PASSWORD', 'see README step 4');
  say(`\nNo send caps. Pause between emails ${settings.minDelaySec}-${settings.maxDelaySec}s. Verified-only: ${settings.requireVerified}`);
});

program.command('probe').argument('[query...]', 'what to look for, e.g. "linkedin people search"').description('Discover Monid endpoints, or inspect one: probe inspect <provider> <endpoint>').action(async (query: string[]) => {
  const m = new Monid(settings.monidKey);
  if (query[0] === 'inspect') {
    say(JSON.stringify(await m.inspect(query[1], query[2]), null, 2));
  } else {
    say(JSON.stringify(await m.discover(query.join(' ')), null, 2));
  }
});

/** Paid-lookup guard: allows paid calls only while money spent since the first paid call is under the budget (default $0 = no paid lookups). */
export function makeSpendGuard(m: Monid, budget: number): () => Promise<boolean> {
  let start: number | undefined;
  const bal = async () => Number((await m.balance().catch(() => ({})))?.balance?.value ?? NaN);
  return async () => {
    if (!(budget > 0)) return false;
    const now = await bal();
    if (Number.isNaN(now)) return false;
    start ??= now;
    return start - now < budget;
  };
}

async function enrichStored(m: Monid, max: number, guard: () => Promise<boolean>): Promise<{ lookups: number; found: number; trusted: number }> {
  const cfg = loadMonidConfig();
  const providers = emailProviders(cfg);
  if (!providers.length) throw new Error('monid.config.json has no email provider (copy monid.config.example.json).');
  const leads = loadLeads();
  const before = new Set(leads.filter((l) => !l.email).map((l) => l.id));
  if (!before.size) return { lookups: 0, found: 0, trusted: 0 };
  let freeFound = 0;
  if (process.env.GUESS_EMAILS === 'true') {
    const verify = makeSmtpVerifier({ from: settings.gmailUser || 'check@example.com' });
    const g = await guessAndVerify(leads, verify, 200, say);
    freeFound = g.found;
    say(`Free check: ${g.tried} people tried → ${g.found} confirmed, ${g.catchall} catch-all domains skipped, ${g.unknown} unreachable.`);
    saveLeads(leads);
  }
  const paused = loadPaused();
  const r = await lookupEmails(leads, providers, max, (p, e, i) => m.run(p, e, i), say, paused, Date.now(), settings.hunterKey ? makeHunterFinder(settings.hunterKey) : undefined, guard);
  const lookups = r.lookups;
  const found = r.found + freeFound;
  savePaused(paused);
  saveLeads(leads);
  const trusted = leads.filter((l) => before.has(l.id) && l.email && emailTrusted(l, settings.minEmailScore)).length;
  return { lookups, found, trusted };
}

const balanceLine = async (m: Monid) => JSON.stringify((await m.balance().catch(() => ({})))?.balance ?? {});

program.command('find').description('Search Monid for people (saved even without email), then look up emails, until you have enough usable ones')
  .option('-s, --segment <segment>', 'it-support | cloud-devops | recruiter | all', 'all')
  .option('-r, --region <region...>', 'regions in priority order (default: built-in list)')
  .option('--per-search <n>', 'people per search call (about $0.001 each)', '10')
  .option('--max-search-calls <n>', 'cap on people-search calls this run', '8')
  .option('--max-email-lookups <n>', 'cap on leads to look up emails for this run', '20')
  .option('--budget <usd>', 'max dollars for PAID email lookups this run (0 = only free Hunter credits)', '0')
  .option('--target <n>', 'stop once this many new usable emails are found (0 = run all searches)', '8')
  .action(async (o) => {
    const cfg = loadMonidConfig();
    if (!cfg.people.provider || !cfg.people.endpoint) throw new Error('monid.config.json: "people" provider/endpoint not set');
    const m = new Monid(settings.monidKey);
    say(`Monid balance before: ${await balanceLine(m)}`);
    const segs: Segment[] = o.segment === 'all' ? SEGMENTS : [o.segment];
    const regions: string[] = o.region ?? REGIONS;
    const target = +o.target;
    let offset = loadSearchOffset();
    const guard = makeSpendGuard(m, +o.budget);
    let calls = 0, returned = 0, saved = 0, lookups = 0, found = 0, trusted = 0;
    while (calls < +o.maxSearchCalls && (+o.maxEmailLookups === 0 || lookups < +o.maxEmailLookups) && (target === 0 ? calls === 0 : trusted < target)) {
      const chunk = target === 0 ? +o.maxSearchCalls : Math.min(2, +o.maxSearchCalls - calls);
      const plan = planSearches(segs, regions, chunk, offset);
      if (!plan.length) break;
      offset = plan[plan.length - 1].i + 1;
      saveSearchOffset(offset);
      const paused = loadPaused();
      const r = await searchPeople(peopleProviders(cfg), plan, { perSearch: +o.perSearch, industryFilter: settings.industryFilter, avoidGiants: settings.avoidGiants }, (p, e, i) => m.run(p, e, i), say, paused);
      savePaused(paused);
      calls += plan.length;
      returned += r.returned;
      saved += upsertLeads(r.leads).added;
      const e = +o.maxEmailLookups === 0 ? { lookups: 0, found: 0, trusted: 0 } : await enrichStored(m, +o.maxEmailLookups - lookups, guard);
      lookups += e.lookups; found += e.found; trusted += e.trusted;
      if (e.lookups === 0 && r.leads.length === 0) break;
    }
    say(`\nSummary: ${calls} searches → ${returned} people returned → ${saved} new tech/IT leads saved → ${found} emails found → ${trusted} usable (verified or score ≥ ${settings.minEmailScore}).`);
    if (found) say(`Yield: ${Math.round((100 * found) / Math.max(1, lookups))}% of lookups found an email.`);
    say(`Monid balance after: ${await balanceLine(m)}`);
  });

program.command('enrich').description('Look up emails for saved leads that have none (no new searching)')
  .option('--budget <usd>', 'max dollars for PAID lookups (0 = only free Hunter credits)', '0')
  .option('--max-email-lookups <n>', 'cap on leads to look up this run', '20')
  .action(async (o) => {
    const m = new Monid(settings.monidKey);
    say(`Monid balance before: ${await balanceLine(m)}`);
    if (settings.hunterKey) say(`Hunter credits: ${await hunterCredits(settings.hunterKey).catch((e) => (e as Error).message)}`);
    const e = await enrichStored(m, +o.maxEmailLookups, makeSpendGuard(m, +o.budget));
    say(`\nEmail lookups: ${e.lookups} leads tried, ${e.found} emails found, ${e.trusted} usable. Run again for more.`);
    say(`Monid balance after: ${await balanceLine(m)}`);
  });

program.command('check <email>').description('Free mailbox check: does this address exist? (needs outbound port 25)').action(async (email: string) => {
  const r = await makeSmtpVerifier({ from: settings.gmailUser || 'check@example.com' })(email);
  say(`${email}: ${r}${r === 'valid' ? ' (mailbox exists, domain is not catch-all)' : r === 'catchall' ? ' (server accepts anything, cannot tell)' : r === 'invalid' ? ' (mailbox does not exist)' : ' (could not tell' + (lastSmtpNote ? ': ' + lastSmtpNote : '') + ')'}`);
});

program.command('reset-drafts').description('Discard unsent drafts (drafted/approved) so they can be re-drafted with the latest wording').action(() => {
  const leads = loadLeads();
  let n = 0;
  for (const l of leads) if (l.status === 'drafted' || l.status === 'approved') { l.status = 'new'; delete l.draft; n++; }
  saveLeads(leads);
  say(`${n} drafts discarded. Now run: npm run outreach -- draft`);
});

const normLinkedin = (u?: string) => (u ?? '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
const csvCell = (s: unknown) => { const v = String(s ?? ''); return /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v; };

program.command('export').description('Write saved leads that have no email to a CSV, to run through free email-finder web apps, then `import` the result')
  .option('--out <file>', 'where to write', path.join(settings.dataDir, 'leads-need-email.csv'))
  .action((o) => {
    const rows = loadLeads().filter((l) => !l.email && l.status === 'new');
    const header = ['name', 'first_name', 'last_name', 'title', 'company', 'domain', 'linkedin', 'location'];
    const lines = rows.map((l) => [l.name, l.firstName, l.name.split(/\s+/).slice(1).join(' '), l.title, l.company, l.companyDomain, l.linkedin, l.location].map(csvCell).join(','));
    fs.mkdirSync(path.dirname(o.out), { recursive: true });
    fs.writeFileSync(o.out, [header.join(','), ...lines].join('\n') + '\n');
    say(`${rows.length} leads without an email written to ${o.out}`);
    say('Upload it to a free finder (Apollo, Prospeo, Snov.io, Skrapp, Hunter web app), export the result with an "email" column, then: npm run outreach -- import <file.csv>');
  });

program.command('import <csv>').description('Import contacts from CSV. Rows that match a saved lead (by LinkedIn or name + company) fill in its email; new rows are added')
  .action((csv: string) => {
    const rows = parseCsv(fs.readFileSync(csv, 'utf8'));
    const leads = loadLeads();
    const byLinkedin = new Map(leads.filter((l) => !l.email && l.linkedin).map((l) => [normLinkedin(l.linkedin), l]));
    const byName = new Map(leads.filter((l) => !l.email).map((l) => [`${l.name}|${l.company}`.toLowerCase(), l]));
    let filled = 0;
    const fresh: Lead[] = [];
    for (const r of rows) {
      const n = normalizeLead({ ...r, email_status: r.email_status ?? 'found' });
      if (!n?.email) continue;
      const score = Number(r.score ?? r.confidence ?? r.email_score);
      const target = byLinkedin.get(normLinkedin(n.linkedin)) ?? byName.get(`${n.name}|${n.company}`.toLowerCase());
      if (target) {
        target.email = n.email; target.emailStatus = n.emailStatus ?? 'found'; target.emailScore = Number.isFinite(score) && score > 0 ? score : 90;
        byLinkedin.delete(normLinkedin(target.linkedin)); byName.delete(`${target.name}|${target.company}`.toLowerCase());
        filled++;
      } else { n.emailScore = Number.isFinite(score) && score > 0 ? score : 90; fresh.push(n); }
    }
    saveLeads(leads);
    const { added, skipped } = upsertLeads(fresh);
    say(`${rows.length} rows → ${filled} emails filled into saved leads, ${added} new contacts added, ${skipped} duplicates/suppressed.`);
    say('Emails from CSV are treated as score 90 unless the file has a score/confidence column. Set REQUIRE_VERIFIED=true to send only verified ones.');
  });

program.command('draft').description('Write a personalized draft for every new lead')
  .option('--limit <n>', 'max drafts', '30').option('--template', 'skip the LLM, use built-in templates').option('--followups', 'draft follow-ups for emails sent 7+ days ago')
  .action(async (o) => {
    const profile = loadProfile();
    const leads = loadLeads();
    const now = new Date();
    let n = 0;
    for (const l of leads) {
      if (n >= +o.limit) break;
      if (o.followups) {
        if (l.status === 'sent' && !l.followUp && followUpDue(l, now)) { l.followUp = followUpDraft(l, profile); n++; say(`follow-up drafted for ${l.name}`); }
        continue;
      }
      if (l.status !== 'new' || !l.email) continue;
      const { draft, note } = await draftLead(l, profile, { useLlm: !o.template });
      l.draft = draft; l.status = 'drafted'; n++;
      say(`drafted (${draft.source}) → ${l.name}, ${l.company}${note ? '  ⚠ ' + note : ''}`);
      saveLeads(leads);
      if (draft.source === 'llm') await new Promise((r) => setTimeout(r, 4500)); // stay under free-tier rate limits
    }
    saveLeads(leads);
    say(`\n${n} drafted. Next: npm run outreach -- review`);
  });

program.command('review').description('Read each draft and approve / reject / edit').action(async () => {
  const profile = loadProfile();
  const leads = loadLeads();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const todo = leads.filter((l) => l.status === 'drafted');
  say(`${todo.length} drafts to review.  [a]pprove  [r]eject  [e]dit  [s]kip  [q]uit\n`);
  for (const l of todo) {
    for (;;) {
      say('─'.repeat(70));
      say(`${l.name} · ${l.title || '?'} · ${l.company} · ${l.email} (${l.emailStatus}) · ${l.segment}`);
      say(`LinkedIn: ${l.linkedin ?? '-'}\nSubject: ${l.draft!.subject}\n\n${l.draft!.body}\n`);
      const issues = validateDraft(l.draft!, l, profile, 'first');
      if (issues.length) say(`⚠ checks failed: ${issues.join('; ')}\n`);
      const a = (await rl.question('> ')).trim().toLowerCase();
      if (a === 'a') { if (issues.length) { say('Fix the issues first (e)dit or reject.'); continue; } l.status = 'approved'; break; }
      if (a === 'r') { l.status = 'rejected'; break; }
      if (a === 's') break;
      if (a === 'q') { saveLeads(leads); rl.close(); return; }
      if (a === 'e') {
        const tmp = path.join(os.tmpdir(), `outreach-${l.id}.txt`);
        fs.writeFileSync(tmp, `${l.draft!.subject}\n---\n${l.draft!.body}`);
        spawnSync(process.env.EDITOR || 'nano', [tmp], { stdio: 'inherit' });
        const [subj, ...rest] = fs.readFileSync(tmp, 'utf8').split('\n---\n');
        l.draft = { ...l.draft!, subject: subj.trim(), body: rest.join('\n---\n').trim(), source: l.draft!.source };
      }
    }
    saveLeads(leads);
  }
  rl.close();
  say('Review done. Preview what would go out: npm run outreach -- send   (add --yes to really send)');
});

program.command('send').description('Preview (default) or send approved emails slowly').option('--yes', 'actually send (otherwise dry run)').option('--limit <n>', 'max emails this run').action(async (o) => {
  const profile = loadProfile();
  const s = await runSend(profile, { dryRun: !o.yes, limit: o.limit ? +o.limit : undefined, log: say });
  say(`\n${o.yes ? 'Sent' : 'Would send'} ${o.yes ? s.sent : s.planned}.${s.stoppedBecause ? ' Stopped: ' + s.stoppedBecause + '.' : ''}`);
  for (const k of s.skipped) say(`skipped ${k.email ?? k.id}: ${k.reason}`);
  if (!o.yes) say('\nThis was a dry run. Add --yes to send for real.');
});

program.command('status').description('Pipeline overview').action(() => {
  const leads = loadLeads();
  const counts: Record<string, number> = {};
  for (const l of leads) counts[l.status] = (counts[l.status] ?? 0) + 1;
  const log = loadSendLog();
  const now = new Date();
  const today = localDateKey(now, settings.sendTimezone);
  const sentToday = log.sends.filter((x) => localDateKey(new Date(x.at), settings.sendTimezone) === today).length;
  say(`Leads: ${leads.length}  ${JSON.stringify(counts)}  (${leads.filter((l) => !l.email).length} still without email: npm run outreach -- enrich)`);
  say(`Sent today: ${sentToday}`);
  const due = leads.filter((l) => l.status === 'sent' && followUpDue(l, now)).length;
  if (due) say(`${due} follow-ups due: npm run outreach -- draft --followups`);
  const seg = SEGMENTS.map((s) => `${s}: ${leads.filter((l) => l.segment === s).length}`).join('  ');
  say(seg);
});

program.command('mark <email> <state>').description('state = replied | bounced | dnc (do not contact)').action((email: string, state: string) => {
  if (!['replied', 'bounced', 'dnc'].includes(state)) throw new Error('state must be replied, bounced or dnc');
  const leads = loadLeads();
  const l = leads.find((x) => x.email?.toLowerCase() === email.toLowerCase());
  if (l) { l.status = state as Lead['status']; saveLeads(leads); }
  if (state === 'dnc' || state === 'bounced') addSuppression(email);
  say(l ? `marked ${email} as ${state}` : `${email} not in leads${state !== 'replied' ? ', but added to the do-not-contact list' : ''}`);
});

program.parseAsync().catch((e: Error) => { console.error('\nError: ' + e.message); process.exit(1); });
