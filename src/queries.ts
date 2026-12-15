import type { Segment } from './types.js';

export const TITLES: Record<Segment, string[]> = {
  'it-support': ['IT Support Manager', 'Service Desk Manager', 'IT Operations Manager', 'Head of IT'],
  'cloud-devops': ['DevOps Manager', 'Platform Engineering Manager', 'Cloud Operations Manager', 'Head of Infrastructure'],
  recruiter: ['Technical Recruiter', 'IT Recruiter', 'Talent Acquisition Specialist'],
};

/** Priority order: closest time zones and best remote-friendliness first. Edit freely. */
export const REGIONS = ['South Africa', 'United Arab Emirates', 'United Kingdom', 'Netherlands', 'Germany', 'Ireland', 'Canada', 'United States', 'Australia', 'Singapore'];
