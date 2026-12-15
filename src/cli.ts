import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { Command } from 'commander';
import { ROOT, loadMonidConfig, loadProfile, settings } from './config.js';
import { Monid, MonidError, extractItems, fillTemplate, findEmail } from './monid.js';
import { normalizeLead, parseCsv } from './leads.js';
import { draftLead, followUpDraft, validateDraft } from './draft.js';
import { REGIONS, TITLES } from './queries.js';
import { dailyAllowance, followUpDue, inSendWindow, localDateKey, runSend } from './send.js';
import { addSuppression, loadLeads, loadSendLog, saveLeads, upsertLeads } from './store.js';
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
  ok(!!settings.monidKey, 'MONID_API_KEY', 'create at app.monid.ai/access/api-keys');
  ok(fs.existsSync(path.join(ROOT, 'monid.config.json')), 'monid.config.json', 'npm run outreach -- init');
  const llm = settings.llmProvider;
  ok(llm === 'none' || (llm === 'gemini' && !!settings.geminiKey) || (llm === 'groq' && !!settings.groqKey), `LLM_PROVIDER=${llm} has its key`, 'set GEMINI_API_KEY (or LLM_PROVIDER=none for templates)');
  ok(!!settings.gmailUser && !!settings.gmailPass, 'GMAIL_USER + GMAIL_APP_PASSWORD', 'see README step 4');
  say(`\nDaily cap ${settings.dailyLimit}, window ${settings.sendWindow} ${settings.sendTimezone}, verified-only: ${settings.requireVerified}`);
});

program.command('probe').argument('[query...]', 'what to look for, e.g. "linkedin people search"').description('Discover Monid endpoints, or inspect one: probe inspect <provider> <endpoint>').action(async (query: string[]) => {
  const m = new Monid(settings.monidKey);
  if (query[0] === 'inspect') {
    say(JSON.stringify(await m.inspect(query[1], query[2]), null, 2));
  } else {
    say(JSON.stringify(await m.discover(query.join(' ')), null, 2));
  }
});

program.command('find').description('Search Monid for people, then look up emails')
  .option('-s, --segment <segment>', 'it-support | cloud-devops | recruiter | all', 'all')
  .option('-r, --region <region...>', 'regions in priority order (default: built-in list)')
  .option('--per-search <n>', 'people per search call', '10')
  .option('--max-search-calls <n>', 'cap on people-search calls this run', '6')
  .option('--max-email-lookups <n>', 'cap on email lookups this run (free tier ≈ 30/day)', '30')
  .action(async (o) => {
    const cfg = loadMonidConfig();
    for (const k of ['people', 'email'] as const) if (!cfg[k].provider || !cfg[k].endpoint) throw new Error(`monid.config.json: "${k}" provider/endpoint not set (README: "Pin the Monid endpoints")`);
    const m = new Monid(settings.monidKey);
    const before = await m.balance().catch(() => undefined);
    const segs: Segment[] = o.segment === 'all' ? SEGMENTS : [o.segment];
    const regions: string[] = o.region ?? REGIONS;
    const found: Lead[] = [];
    let searches = 0;
    outer: for (const region of regions) for (const seg of segs) for (const title of TITLES[seg].slice(0, 2)) {
      if (searches >= +o.maxSearchCalls) break outer;
      searches++;
      const vars = { query: `${title} ${region}`, title, location: region, limit: +o.perSearch };
      try {
        const res = await m.run(cfg.people.provider, cfg.people.endpoint, fillTemplate(cfg.people.input, vars));
        const leads = extractItems(res).map((r) => normalizeLead(r, seg)).filter((l): l is Lead => !!l && !!l.company);
        for (const l of leads) l.location ??= region;
        say(`search ${searches}: "${vars.query}" → ${leads.length} people`);
        found.push(...leads);
      } catch (e) {
        say(`search failed: ${(e as Error).message}`);
        if (e instanceof MonidError && e.status === 402) break outer;
      }
    }
    let lookups = 0;
    for (const l of found) {
      if (l.email || lookups >= +o.maxEmailLookups) continue;
      lookups++;
      try {
        const tpl = l.linkedin ? cfg.email.input : (cfg.email as { inputByName?: Record<string, unknown> }).inputByName ?? cfg.email.input;
        const input = Object.fromEntries(Object.entries(fillTemplate(tpl, { name: l.name, company: l.company, linkedin: l.linkedin ?? '' }) as Record<string, unknown>).filter(([, v]) => v !== ''));
        const res = await m.run(cfg.email.provider, cfg.email.endpoint, input);
        saveDebug('email-lookups.jsonl', { lead: l.id, output: res?.output ?? null });
        const { email, verified } = findEmail(res?.output ?? res);
        if (email) { l.email = email.toLowerCase(); l.emailStatus = verified ? 'verified' : 'found'; }
      } catch (e) {
        say(`email lookup failed for ${l.name}: ${(e as Error).message}`);
        if (e instanceof MonidError && (e.status === 402 || e.status === 429)) { say('Stopping email lookups for this run.'); break; }
      }
    }
    const withEmail = found.filter((l) => l.email);
    const { added, skipped } = upsertLeads(withEmail);
    say(`\n${found.length} people found, ${withEmail.length} with emails (${withEmail.filter((l) => l.emailStatus === 'verified').length} verified). Saved ${added} new, ${skipped} duplicates/suppressed.`);
    const after = await m.balance().catch(() => undefined);
    if (before && after) say(`Monid balance before: ${JSON.stringify(before)}  after: ${JSON.stringify(after)}`);
  });

program.command('import <csv>').description('Import contacts from CSV (columns: name,title,company,email,linkedin,location; extras ignored)').action((csv: string) => {
  const rows = parseCsv(fs.readFileSync(csv, 'utf8'));
  const leads = rows.map((r) => normalizeLead({ ...r, email_status: r.email_status ?? 'found' })).filter((l): l is Lead => !!l && !!l.email);
  const { added, skipped } = upsertLeads(leads);
  say(`${rows.length} rows → ${leads.length} usable (need name + email). Saved ${added} new, ${skipped} duplicates/suppressed.`);
  say('Note: CSV emails are marked "found", not "verified". Send only works on verified unless REQUIRE_VERIFIED=false.');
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

program.command('status').description('Pipeline overview and today\'s allowance').action(() => {
  const leads = loadLeads();
  const counts: Record<string, number> = {};
  for (const l of leads) counts[l.status] = (counts[l.status] ?? 0) + 1;
  const log = loadSendLog();
  const now = new Date();
  const today = localDateKey(now, settings.sendTimezone);
  const sentToday = log.sends.filter((x) => localDateKey(new Date(x.at), settings.sendTimezone) === today).length;
  say(`Leads: ${leads.length}  ${JSON.stringify(counts)}`);
  say(`Today: ${sentToday} sent of ${dailyAllowance(log.firstSendAt, now, settings.dailyLimit)} allowed. Window open now: ${inSendWindow(now, settings.sendWindow, settings.sendTimezone)}`);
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
