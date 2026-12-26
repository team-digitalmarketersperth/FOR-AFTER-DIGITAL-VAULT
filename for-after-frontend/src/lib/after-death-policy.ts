/**
 * The renewal, cancellation and after-death notice shown before every purchase. The API refuses a purchase that did not
 * accept this version (backend: AFTER_DEATH_POLICY_VERSION in src/billing/billing-access.ts) and records it: change
 * both together.
 */
export const AFTER_DEATH_POLICY_VERSION = '2026-12-26';

export const AFTER_DEATH_POLICY = {
  title: 'Before you subscribe',
  paragraphs: [
    'Your plan renews automatically at the end of each month or year, and your saved payment method is charged, until you cancel. We email you 3 days and 1 day before each renewal.',
    'You can cancel at any time in Your plan, with Manage billing. You keep full access until the end of the period you have paid for, and then nothing more is charged. We don’t give refunds for a change of mind or unused time. This doesn’t limit your rights under consumer law, and we refund incorrect charges.',
    'Scheduled messages are only shared while your plan is active. Any that come due after it ends are not shared.',
    'If an authorised For After administrator verifies your death, messages you have scheduled are still shared at the times you chose. Your plan keeps renewing only while a message with a set end is still to be shared. After the last one, it ends at the close of the paid period. If a payment fails, we pause collecting it and review it, and messages may stop being shared.',
  ],
  acknowledgement:
    'I understand that my plan renews automatically until I cancel, that scheduled messages are only shared while it is active, and that after my verified death it keeps renewing until my last scheduled message has been shared.',
};
