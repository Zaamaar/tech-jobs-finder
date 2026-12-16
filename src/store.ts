import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { settings } from './config.js';
import type { Lead } from './types.js';

const file = (name: string) => path.join(settings.dataDir, name);

function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8')) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw e;
  }
}

function writeJson(name: string, data: unknown): void {
  fs.mkdirSync(settings.dataDir, { recursive: true });
  const tmp = file(name) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file(name));
}

export const leadKey = (l: Pick<Lead, 'email' | 'linkedin' | 'name' | 'company'>): string =>
  (l.email || l.linkedin || `${l.name}|${l.company}`).trim().toLowerCase();

export const leadId = (l: Pick<Lead, 'email' | 'linkedin' | 'name' | 'company'>): string =>
  crypto.createHash('sha1').update(leadKey(l)).digest('hex').slice(0, 10);

export const loadLeads = (): Lead[] => readJson<Lead[]>('leads.json', []);
/** Save one lead without clobbering leads other commands added meanwhile (e.g. `find` during a long `send`). */
export const updateLead = (lead: Lead): void => {
  const all = loadLeads();
  const i = all.findIndex((l) => l.id === lead.id);
  if (i === -1) all.push(lead); else all[i] = lead;
  saveLeads(all);
};
export const saveLeads = (leads: Lead[]): void => writeJson('leads.json', leads);

export function loadSuppression(): string[] {
  return readJson<string[]>('suppression.json', []).map((s) => s.toLowerCase());
}

export function addSuppression(entry: string): void {
  const list = new Set(loadSuppression());
  list.add(entry.trim().toLowerCase());
  writeJson('suppression.json', [...list]);
}

export function isSuppressed(email: string | undefined, list = loadSuppression()): boolean {
  if (!email) return false;
  const e = email.toLowerCase();
  const domain = '@' + e.split('@')[1];
  return list.includes(e) || list.includes(domain);
}

export function upsertLeads(incoming: Lead[]): { added: number; skipped: number } {
  const leads = loadLeads();
  const keys = new Set(leads.map(leadKey));
  const suppression = loadSuppression();
  let added = 0;
  let skipped = 0;
  for (const l of incoming) {
    const k = leadKey(l);
    if (keys.has(k) || isSuppressed(l.email, suppression)) {
      skipped++;
      continue;
    }
    keys.add(k);
    leads.push(l);
    added++;
  }
  saveLeads(leads);
  return { added, skipped };
}

export interface SendLog {
  firstSendAt?: string;
  sends: { leadId: string; at: string; to: string; messageId: string; kind: 'first' | 'followup' }[];
}
export const loadSendLog = (): SendLog => readJson<SendLog>('sendlog.json', { sends: [] });
export const saveSendLog = (log: SendLog): void => writeJson('sendlog.json', log);

/** provider name -> epoch ms until which it is rate limited (remembered between runs). */
export const loadPaused = (): Record<string, number> => readJson<Record<string, number>>('provider-pause.json', {});
export const savePaused = (p: Record<string, number>): void => writeJson('provider-pause.json', p);
/** Where the next `find` continues in the search plan, so every run returns new people. */
export const loadSearchOffset = (): number => readJson<{ offset: number }>('search-state.json', { offset: 0 }).offset;
export const saveSearchOffset = (offset: number): void => writeJson('search-state.json', { offset });
