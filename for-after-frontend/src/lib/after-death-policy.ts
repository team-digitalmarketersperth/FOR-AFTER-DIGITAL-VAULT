/**
 * The after-death notice shown before every purchase. The API refuses a purchase that did not accept this version
 * (backend: AFTER_DEATH_POLICY_VERSION in src/billing/billing-access.ts) and records it: change both together.
 */
export const AFTER_DEATH_POLICY_VERSION = '2026-12-23';

export const AFTER_DEATH_POLICY = {
  title: 'After-death cancellation and scheduled messages',
  paragraphs: [
    'If an authorised For After administrator verifies your death, your subscription will be scheduled to end at the close of your current paid billing period and will not renew.',
    'Any scheduled messages that have not already been released will not be released after verification, even during the remaining paid period.',
  ],
  acknowledgement:
    'I understand that if an authorised For After administrator verifies my death, my subscription will end at the close of my current paid billing period and will not renew, and any scheduled messages that have not already been released will not be released.',
};
