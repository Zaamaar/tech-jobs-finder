import nodemailer from 'nodemailer';
import { settings } from './config.js';
import { validateDraft } from './draft.js';
import { emailTrusted } from './leads.js';
import { isSuppressed, loadLeads, loadSendLog, loadSuppression, saveSendLog, updateLead } from './store.js';
import type { Lead, Profile } from './types.js';

function partsIn(tz: string, now: Date) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' });
  return Object.fromEntries(f.formatToParts(now).map((p) => [p.type, p.value])) as Record<string, string>;
}

export const localDateKey = (now: Date, tz: string): string => {
  const p = partsIn(tz, now);
  return `${p.year}-${p.month}-${p.day}`;
};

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


export async function runSend(profile: Profile, opts: SendOptions): Promise<SendSummary> {
  const clock = () => opts.now ?? new Date(); // real clock unless a fixed one is injected (tests)
  const now = clock();
  const log = opts.log ?? (() => {});
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const sendLog = loadSendLog();
  let budget = opts.limit ?? Infinity; // no daily cap: only an explicit --limit stops a run early
  const summary: SendSummary = { sent: 0, planned: 0, skipped: [] };


  const leads = loadLeads();
  const suppression = loadSuppression();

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

    summary.planned++;
    if (opts.dryRun) {
      log(`[dry-run] would send ${isFollowUp ? 'follow-up' : 'email'} to ${lead.name} <${lead.email}>`);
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
      updateLead(lead);
      saveSendLog(sendLog);
      summary.sent++;
      budget--;
      log(`sent to ${lead.name} <${lead.email}>`);
    } catch (e) {
      const err = e as { responseCode?: number; message: string };
      if (err.responseCode && err.responseCode >= 550 && err.responseCode < 560) {
        lead.status = 'bounced';
        updateLead(lead);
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
