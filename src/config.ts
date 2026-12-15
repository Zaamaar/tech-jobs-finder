import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Profile } from './types.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env yet: `outreach init` creates one */
}

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v.trim() === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/** Read lazily so tests can override env vars. */
export const settings = {
  get dataDir() {
    return process.env.OUTREACH_DATA_DIR ?? path.join(ROOT, 'data');
  },
  get dailyLimit() {
    return num(process.env.DAILY_LIMIT, 30);
  },
  get minDelaySec() {
    return num(process.env.MIN_DELAY_SEC, 90);
  },
  get maxDelaySec() {
    return num(process.env.MAX_DELAY_SEC, 240);
  },
  get sendWindow() {
    return process.env.SEND_WINDOW ?? '09:00-16:00';
  },
  get sendTimezone() {
    return process.env.SEND_TIMEZONE ?? 'Africa/Lagos';
  },
  get maxPerDomainPerDay() {
    return num(process.env.MAX_PER_DOMAIN_PER_DAY, 2);
  },
  get minEmailScore() {
    return num(process.env.MIN_EMAIL_SCORE, 85);
  },
  get industryFilter() {
    return (process.env.INDUSTRY_FILTER ?? 'true').toLowerCase() !== 'false';
  },
  get requireVerified() {
    return (process.env.REQUIRE_VERIFIED ?? 'true').toLowerCase() !== 'false';
  },
  get gmailUser() {
    return process.env.GMAIL_USER ?? '';
  },
  get gmailPass() {
    return (process.env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '');
  },
  get monidKey() {
    return process.env.MONID_API_KEY ?? '';
  },
  get llmProvider() {
    return (process.env.LLM_PROVIDER ?? 'none').toLowerCase();
  },
  get geminiKey() {
    return process.env.GEMINI_API_KEY ?? '';
  },
  get geminiModel() {
    return process.env.GEMINI_MODEL ?? 'gemini-2.5-flash';
  },
  get groqKey() {
    return process.env.GROQ_API_KEY ?? '';
  },
  get groqModel() {
    return process.env.GROQ_MODEL ?? 'llama-3.3-70b-versatile';
  },
};

export function loadProfile(): Profile {
  const p = path.join(ROOT, 'profile.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8')) as Profile;
  } catch (e) {
    throw new Error(`Cannot read ${p}. Run "npm run outreach -- init" first, then edit profile.json. (${(e as Error).message})`);
  }
}

export function loadMonidConfig(): import('./find.js').MonidCfg {
  const p = path.join(ROOT, 'monid.config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    throw new Error('monid.config.json not found. Copy monid.config.example.json and fill in provider/endpoint (see README step "Pin the Monid endpoints").');
  }
}
