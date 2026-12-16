import { settings } from './config.js';
import type { Draft, Lead, Profile, Segment } from './types.js';

const MAX_WORDS = 170; // full email incl. greeting and signature

export type Kind = 'first' | 'followup';
export const CV_OFFER = "Happy to send my CV if that would be useful.";

/** Name plus plain-text usernames. First email: NO links (links hurt cold-email deliverability). Follow-up: at most the CV link. */
export function signature(profile: Profile, kind: Kind = 'first'): string {
  const lines = [profile.name];
  if (profile.handles?.linkedin) lines.push(`LinkedIn: ${profile.handles.linkedin}`);
  if (profile.handles?.medium) lines.push(`Medium: ${profile.handles.medium}`);
  if (kind === 'followup' && profile.links.cv) lines.push(profile.links.cv);
  return lines.join('\n');
}

export function assemble(core: string, lead: Lead, profile: Profile, kind: Kind = 'first'): string {
  const greet = lead.firstName ? `Hi ${lead.firstName},` : 'Hello,';
  return `${greet}\n\n${core.trim()}\n\nThanks,\n${signature(profile, kind)}`;
}

const roleOf = (lead: Lead) => (lead.title ? `As ${lead.title.replace(/^(the|a)\s+/i, '')}${lead.company ? ` at ${lead.company}` : ''}` : lead.company ? `At ${lead.company}` : 'In your role');

/** Rotate proof-point pairs across people (stable per lead) so recipients don't all get the same pitch. */
export function pickProofs(lead: Lead, profile: Profile): [number, number | undefined] {
  const angle = profile.angles[lead.segment];
  const pairs = angle.pairs?.filter((x) => x.length) ?? [];
  if (!pairs.length) return [angle.highlight, angle.also];
  let h = 0;
  for (const ch of lead.id || lead.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [a, b] = pairs[h % pairs.length];
  return [a, b];
}

/** Proof points that come from a job ("at <Company> ...") are introduced as roles, the rest as things done. */
export const isRoleProof = (s?: string) => !!s && /^at [A-Z]/.test(s);

export function templateDraft(lead: Lead, profile: Profile): Draft {
  const angle = profile.angles[lead.segment];
  const [pi, ai] = pickProofs(lead, profile);
  const proof = profile.highlights[pi] ?? profile.highlights[0] ?? '';
  const also = ai !== undefined ? profile.highlights[ai] : undefined;
  const ask = angle.ask.replaceAll('{company}', lead.company || 'your company');
  const core = `${angle.intro ?? profile.intro} I'm looking for ${angle.intent ?? profile.intent}.\n\n${proof ? `${isRoleProof(proof) ? 'Amongst other roles' : 'Amongst other things'}, ${proof}.${also ? ` ${isRoleProof(also) ? 'And, amongst other roles,' : 'On top of that,'} ${also}.` : ''}\n\n` : ''}${roleOf(lead)}, ${ask} ${CV_OFFER}`;
  const subject: Record<Segment, string> = {
    recruiter: `Entry-level remote IT/cloud roles${lead.company ? ` at ${lead.company}` : ''}`,
    'it-support': `Remote IT support roles${lead.company ? ` at ${lead.company}` : ''}: quick question`,
    'cloud-devops': `Junior cloud/DevOps roles${lead.company ? ` at ${lead.company}` : ''}: quick question`,
  };
  return { subject: subject[lead.segment], body: assemble(core, lead, profile), source: 'template', createdAt: new Date().toISOString() };
}

export function followUpDraft(lead: Lead, profile: Profile): Draft {
  const core = `Following up briefly on my note from last week. I'm still looking for ${profile.intent}. If there's nothing at ${lead.company || 'your company'} right now, a pointer to someone who hires for these roles would help a lot.`;
  return {
    subject: `Re: ${lead.draft?.subject ?? 'my note'}`,
    body: assemble(core, lead, profile, 'followup'),
    source: 'template',
    createdAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- validation

const KNOWN_TERMS = [
  'aws', 'azure', 'gcp', 'google cloud', 'oracle', 'oci', 'comptia', 'a+', 'network+', 'security+', 'ccna', 'terraform', 'kubernetes',
  'docker', 'ansible', 'jenkins', 'python', 'linux', 'itil', 'servicenow', 'jira', 'zendesk', 'active directory', 'office 365',
  'microsoft 365', 'vmware', 'powershell', 'github actions', 'prometheus', 'grafana', 'datadog', 'cloudwatch', 'react', 'javascript',
];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasTerm = (text: string, term: string) => new RegExp(`(?<![a-z0-9])${esc(term)}(?![a-z0-9])`, 'i').test(text);

/** Returns a list of problems. Empty list = safe to send. */
export function validateDraft(d: Pick<Draft, 'subject' | 'body'>, lead: Lead, profile: Profile, kind: Kind = 'first'): string[] {
  const issues: string[] = [];
  const words = d.body.trim().split(/\s+/).length;
  if (words > MAX_WORDS) issues.push(`too long (${words} words, max ${MAX_WORDS})`);
  if (!d.subject.trim() || d.subject.length > 90) issues.push('subject empty or over 90 characters');
  if (/!/.test(d.subject) || (/[A-Z]{6,}/.test(d.subject) && d.subject === d.subject.toUpperCase())) issues.push('spammy subject');
  if (/\[[^\]]*\]|\{\{|\}\}|<[^>]+>/.test(d.subject + d.body)) issues.push('contains a placeholder or markup');
  if (!/remote/i.test(d.body)) issues.push('does not state that you are looking for remote work');
  if (kind === 'first') {
    if (!/lagos|nigeria/i.test(d.body) && /nigeria|lagos/i.test(profile.location + profile.intro)) issues.push('does not mention where you are based');
    if (!/\b(cv|resume|résumé)\b/i.test(d.body)) issues.push('does not offer to send your CV');
    if (d.body.trim().split(/\n\s*\n/).length < 5) issues.push('needs separate paragraphs (intro, proof, ask) with a blank line between each');
  }

  const urls = d.body.match(/(https?:\/\/|www\.)\S+/gi) ?? [];
  if (kind === 'first' && urls.length) issues.push('first email must contain no links (offer the CV on request instead)');
  if (kind === 'followup') {
    const cv = profile.links.cv?.replace(/[).,]+$/, '');
    if (urls.length > 1 || urls.some((u) => u.replace(/[).,]+$/, '') !== cv)) issues.push('follow-up may contain only your CV link');
  }

  const allowedText = [JSON.stringify(profile), lead.title, lead.company].join(' ');
  for (const t of KNOWN_TERMS) {
    if (hasTerm(d.body, t) && !hasTerm(allowedText, t)) issues.push(`mentions "${t}", which is not in your profile`);
  }
  return issues;
}

// ------------------------------------------------------------------- LLM

export function buildPrompt(lead: Lead, profile: Profile) {
  const angle = profile.angles[lead.segment];
  const system = [
    'You write short, honest cold emails for a job seeker. Output ONLY JSON: {"subject": string, "body": string}.',
    'Rules for "body":',
    '- Exactly 3 short paragraphs of plain text, separated by a blank line (use \\n\\n), 80 to 115 words in total.',
    '- No greeting, no sign-off, no links, no emojis, no placeholders, no em dashes.',
    '- Paragraph 1: say who the candidate is (use candidate.intro) and that they are looking for candidate.intent. It must be clear the role is remote and that they are based in Nigeria.',
    '- Paragraph 2: use the TWO proof points at candidate.highlights[preferredHighlightIndexes[0]] and [preferredHighlightIndexes[1]], naturally and concretely, starting the paragraph with "Amongst other things, I ..." then "On top of that, ..." (never say "Recently"). If a proof point starts with "at <Company>" it is a job: introduce it with "Amongst other roles," (first) or "And, amongst other roles," (second) instead. Keep the specifics (tools, what it does). Never write "For context" or "For example".',
    '- Paragraph 3: one specific, low-pressure ask tailored to recipient.title and segment, then a short sentence offering to send the CV on request.',
    '- Use ONLY facts present in the JSON. Never invent experience, certifications, tools, or anything about the recipient or their company. Do not claim to have read their posts, site, or products. Do not flatter.',
    '- Never include any URL or link. Do not use the word "passionate". Do not say "I hope this email finds you well".',
    '"subject": under 60 characters, specific and plain, no exclamation marks.',
  ].join('\n');
  const user = JSON.stringify({
    candidate: { intro: angle.intro ?? profile.intro, intent: angle.intent ?? profile.intent, highlights: profile.highlights, preferredHighlightIndexes: pickProofs(lead, profile).map((x, i, arr) => x ?? arr[0]), certs: profile.certs },
    recipient: { firstName: lead.firstName, title: lead.title, company: lead.company, segment: lead.segment },
    suggestedAsk: angle.ask.replaceAll('{company}', lead.company || 'your company'),
  });
  return { system, user };
}

function parseJsonLoose(text: string): { subject: string; body: string } {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const o = JSON.parse(cleaned);
  if (typeof o.subject !== 'string' || typeof o.body !== 'string') throw new Error('LLM JSON missing subject/body');
  return { subject: o.subject.trim(), body: o.body.trim() };
}

async function callLlm(system: string, user: string): Promise<{ subject: string; body: string }> {
  const provider = settings.llmProvider;
  if (provider === 'gemini') {
    if (!settings.geminiKey) throw new Error('GEMINI_API_KEY is not set');
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${settings.geminiModel}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': settings.geminiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.7, responseMimeType: 'application/json' },
      }),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}${res.status === 429 ? ' (free-tier rate limit: wait a minute or lower --limit)' : ''}`);
    const data: any = await res.json();
    return parseJsonLoose(data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '');
  }
  if (provider === 'groq') {
    if (!settings.groqKey) throw new Error('GROQ_API_KEY is not set');
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.groqKey}` },
      body: JSON.stringify({
        model: settings.groqModel,
        temperature: 0.7,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    });
    if (!res.ok) throw new Error(`Groq HTTP ${res.status}${res.status === 429 ? ' (free-tier rate limit)' : ''}`);
    const data: any = await res.json();
    return parseJsonLoose(data?.choices?.[0]?.message?.content ?? '');
  }
  throw new Error(`LLM_PROVIDER "${provider}" is not an LLM provider`);
}

export interface DraftResult {
  draft: Draft;
  note?: string;
}

/** LLM draft with validation + one retry; falls back to the deterministic template. */
export async function draftLead(lead: Lead, profile: Profile, opts: { useLlm: boolean; llm?: typeof callLlm }): Promise<DraftResult> {
  if (opts.useLlm && ['gemini', 'groq'].includes(settings.llmProvider)) {
    const { system, user } = buildPrompt(lead, profile);
    const call = opts.llm ?? callLlm;
    let lastIssues: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await call(system, user);
        const draft: Draft = { subject: r.subject, body: assemble(r.body, lead, profile, 'first'), source: 'llm', createdAt: new Date().toISOString() };
        lastIssues = validateDraft(draft, lead, profile);
        if (!lastIssues.length) return { draft };
      } catch (e) {
        lastIssues = [(e as Error).message];
      }
    }
    return { draft: templateDraft(lead, profile), note: `LLM draft rejected (${lastIssues.join('; ')}), used template` };
  }
  return { draft: templateDraft(lead, profile) };
}
