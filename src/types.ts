export type Segment = 'it-support' | 'cloud-devops' | 'recruiter';

export type Status =
  | 'new'
  | 'drafted'
  | 'approved'
  | 'rejected'
  | 'sent'
  | 'followup-sent'
  | 'bounced'
  | 'replied'
  | 'dnc';

export interface Draft {
  subject: string;
  body: string; // full text: greeting + core + opt-out + signature
  source: 'llm' | 'template';
  createdAt: string;
}

export interface Lead {
  id: string;
  name: string;
  firstName: string;
  title: string;
  company: string;
  linkedin?: string;
  email?: string;
  emailStatus?: 'verified' | 'found' | 'unknown';
  /** Provider confidence 0-100 for guessed/inferred addresses (e.g. Hunter). */
  emailScore?: number;
  companyDomain?: string;
  industry?: string;
  location?: string;
  segment: Segment;
  status: Status;
  draft?: Draft;
  followUp?: Draft;
  sentAt?: string;
  followUpSentAt?: string;
  messageId?: string;
  addedAt: string;
}

export interface Profile {
  name: string;
  location: string;
  /** One sentence introducing the candidate, e.g. "I'm an early-career cloud and IT support engineer based in Lagos, Nigeria." */
  intro: string;
  /** Completes "I'm looking for ...", must make clear it is remote. */
  intent: string;
  links: { github?: string; linkedin?: string; portfolio?: string; cv?: string };
  /** Plain-text usernames shown in the signature (not links, so first emails stay link-free). */
  handles?: { linkedin?: string; medium?: string };
  skills: string[];
  certs: string[];
  /** True, specific proof points. The drafter may use at most one per email. */
  highlights: string[];
  /** Per-segment proof point choice (index into highlights) and framing. */
  angles: Record<Segment, { highlight: number; also?: number; pairs?: number[][]; ask: string; intro?: string; intent?: string }>;
}
