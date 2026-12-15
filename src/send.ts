import nodemailer from 'nodemailer';
import { settings } from './config.js';
import { validateDraft } from './draft.js';
import { emailTrusted } from './leads.js';
import { isSuppressed, loadLeads, loadSendLog, loadSuppression, saveLeads, saveSendLog } from './store.js';
import type { Lead, Profile } from './types.js';

export const parseWindow = (w: string): { start: number; end: number } => {
  const m = w.match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`SEND_WINDOW "${w}" must look like 09:00-16:00`);
  return { start: +m[1] * 60 + +m[2], end: +m[3] * 60 + +m[4] };
};

function partsIn(tz: string, now: Date) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  return Object.fromEntries(f.formatToParts(now).map((p) => [p.type, p.value])) as Record<string, string>;
}

export const localDateKey = (now: Date, tz: string): string => {
  const p = partsIn(tz, now);
  return `${p.year}-${p.month}-${p.day}`;
};

/** Mon-Fri, inside the window, in the given timezone. */
export function inSendWindow(now: Date, window: string, tz: string): boolean {
  const p = partsIn(tz, now);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  const mins = +p.hour * 60 + +p.minute;
  const { start, end } = parseWindow(window);
  return mins >= start && mins < end;
}

/** Warm-up: 10/day in week 1, 20/day in week 2, then the configured cap. */
export function dailyAllowance(firstSendAt: string | undefined, now: Date, cap: number): number {
  const days = firstSendAt ? Math.floor((now.getTime() - new Date(firstSendAt).getTime()) / 86_400_000) : 0;
  const ramp = days < 7 ? 10 : days < 14 ? 20 : cap;
  return Math.min(ramp, cap);
}

export interface Transport {
  sendMail(o: Record<string, unknown>): Promise<{ messageId: string }>;
}

export function gmailTransport(): Transport {
  if (!settings.gmailUser || !settings.gmailPass) throw new Error('GMAIL_USER / GMAIL_APP_PASSWORD are not set (see README step 4).');
  return nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: settings.gmailUser, pass: settings.gmailPass } }) as unknown as Transport;
}

export interface SendOptions {
  dryRun: boolean;
  limit?: number;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
  transport?: Transport;
  log?: (s: string) => void;
}
export interface SendSummary {
  sent: number;
  planned: number;
  skipped: { id: string; email?: string; reason: string }[];
  stoppedBecause?: string;
}

const domainOf = (e: string) => e.split('@')[1]?.toLowerCase() ?? '';

export async function runSend(profile: Profile, opts: SendOptions): Promise<SendSummary> {
  const clock = () => opts.now ?? new Date(); // real clock unless a fixed one is injected (tests)
  const now = clock();
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sendLog = loadSendLog();
  const tz = settings.sendTimezone;
  const today = localDateKey(now, tz);
  const sentToday = sendLog.sends.filter((s) => localDateKey(new Date(s.at), tz) === today);
  const allowance = dailyAllowance(sendLog.firstSendAt, now, settings.dailyLimit);
  let budget = Math.min(allowance - sentToday.length, opts.limit ?? Infinity);
  const summary: SendSummary = { sent: 0, planned: 0, skipped: [] };

  if (!opts.dryRun && !inSendWindow(now, settings.sendWindow, tz)) {
    summary.stoppedBecause = `outside send window (${settings.sendWindow} ${tz}, Mon-Fri)`;
    return summary;
  }
  if (budget <= 0) {
    summary.stoppedBecause = `daily allowance reached (${sentToday.length}/${allowance} today)`;
    return summary;
  }

  const leads = loadLeads();
  const suppression = loadSuppression();
  const perDomain = new Map<string, number>();
  for (const s of sentToday) perDomain.set(domainOf(s.to), (perDomain.get(domainOf(s.to)) ?? 0) + 1);

  const queue = leads.filter((l) => l.status === 'approved' || (l.status === 'sent' && l.followUp && !l.followUpSentAt && followUpDue(l, now)));
  const transport = opts.dryRun ? undefined : (opts.transport ?? gmailTransport());

  for (const lead of queue) {
    if (budget <= 0) break;
    const isFollowUp = lead.status === 'sent';
    const draft = isFollowUp ? lead.followUp! : lead.draft;
    const skip = (reason: string) => summary.skipped.push({ id: lead.id, email: lead.email, reason });
    if (!draft || !lead.email) { skip('no draft or no email'); continue; }
    if (isSuppressed(lead.email, suppression)) { skip('on do-not-contact list'); continue; }
    if (settings.requireVerified && !emailTrusted(lead, settings.minEmailScore)) { skip(`email not verified and provider score below ${settings.minEmailScore}`); continue; }
    const issues = validateDraft(draft, lead, profile, isFollowUp ? 'followup' : 'first');
    if (issues.length) { skip('draft failed checks: ' + issues.join('; ')); continue; }
    const dom = domainOf(lead.email);
    if ((perDomain.get(dom) ?? 0) >= settings.maxPerDomainPerDay) { skip(`already ${settings.maxPerDomainPerDay} emails to ${dom} today`); continue; }

    summary.planned++;
    if (opts.dryRun) {
      log(`[dry-run] would send ${isFollowUp ? 'follow-up' : 'email'} to ${lead.name} <${lead.email}>`);
      perDomain.set(dom, (perDomain.get(dom) ?? 0) + 1);
      budget--;
      continue;
    }

    try {
      const info = await transport!.sendMail({
        from: `${profile.name} <${settings.gmailUser}>`,
        to: lead.email,
        subject: draft.subject,
        text: draft.body,
        headers: { 'List-Unsubscribe': `<mailto:${settings.gmailUser}?subject=unsubscribe>` },
      });
      const at = clock().toISOString();
      if (isFollowUp) { lead.followUpSentAt = at; lead.status = 'followup-sent'; }
      else { lead.sentAt = at; lead.status = 'sent'; lead.messageId = info.messageId; }
      sendLog.firstSendAt ??= at;
      sendLog.sends.push({ leadId: lead.id, at, to: lead.email, messageId: info.messageId, kind: isFollowUp ? 'followup' : 'first' });
      saveLeads(leads);
      saveSendLog(sendLog);
      perDomain.set(dom, (perDomain.get(dom) ?? 0) + 1);
      summary.sent++;
      budget--;
      log(`sent to ${lead.name} <${lead.email}>`);
    } catch (e) {
      const err = e as { responseCode?: number; message: string };
      if (err.responseCode && err.responseCode >= 550 && err.responseCode < 560) {
        lead.status = 'bounced';
        saveLeads(leads);
        skip(`rejected by mail server: ${err.message}`);
        continue;
      }
      summary.stoppedBecause = `SMTP error, stopped to protect your account: ${err.message}`;
      break;
    }
    if (budget > 0) {
      const ms = (settings.minDelaySec + Math.random() * Math.max(0, settings.maxDelaySec - settings.minDelaySec)) * 1000;
      log(`waiting ${Math.round(ms / 1000)}s before the next one...`);
      await sleep(ms);
    }
  }
  return summary;
}

export function followUpDue(lead: Lead, now: Date, days = 7): boolean {
  return !!lead.sentAt && !lead.followUpSentAt && now.getTime() - new Date(lead.sentAt).getTime() >= days * 86_400_000;
}
