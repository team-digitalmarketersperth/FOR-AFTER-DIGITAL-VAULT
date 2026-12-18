import { describe, expect, it } from 'vitest';
import { bootstrapAction, type AdminRow } from './bootstrap-super-admin.js';

const admin = (over: Partial<AdminRow> = {}): AdminRow => ({
  id: 'a1',
  email: 'owner+admin@example.com',
  role: 'ADMIN',
  status: 'ACTIVE',
  deletedAt: null,
  passwordChangedAt: new Date(),
  mfaEnabled: true,
  invitationLive: false,
  ...over,
});

describe('bootstrapAction', () => {
  it('invites only when no admin exists at all', () => {
    expect(bootstrapAction('owner+admin@example.com', [])).toBe('invite');
  });

  it('never elevates anyone once a SUPER_ADMIN exists, whatever the email', () => {
    expect(bootstrapAction('owner+admin@example.com', [admin({ role: 'SUPER_ADMIN', id: 's1', email: 'other@example.com' }), admin()])).toBe('done');
  });

  it('waits until the invited admin has set a password and enrolled TOTP', () => {
    expect(bootstrapAction('owner+admin@example.com', [admin({ passwordChangedAt: null, invitationLive: true })])).toBe('waiting');
    expect(bootstrapAction('owner+admin@example.com', [admin({ mfaEnabled: false })])).toBe('waiting');
  });

  it('re-sends the invitation only when it expired or was never delivered and no password is set', () => {
    expect(bootstrapAction('owner+admin@example.com', [admin({ passwordChangedAt: null })])).toBe('reinvite');
    expect(bootstrapAction('someone@example.com', [admin({ passwordChangedAt: null })])).toMatch(/^refuse/);
    expect(bootstrapAction('owner+admin@example.com', [admin({ passwordChangedAt: null, status: 'SUSPENDED' as AdminRow['status'] })])).toMatch(/^refuse/);
  });

  it('promotes the single enrolled admin with the configured email (case-insensitive)', () => {
    expect(bootstrapAction(' Owner+Admin@Example.com ', [admin()])).toBe('promote');
  });

  it('refuses another email, inactive or deleted admins, and more than one admin', () => {
    expect(bootstrapAction('someone@example.com', [admin()])).toMatch(/^refuse/);
    expect(bootstrapAction('owner+admin@example.com', [admin({ status: 'SUSPENDED' as AdminRow['status'] })])).toMatch(/^refuse/);
    expect(bootstrapAction('owner+admin@example.com', [admin({ deletedAt: new Date() })])).toMatch(/^refuse/);
    expect(bootstrapAction('owner+admin@example.com', [admin(), admin({ id: 'a2', email: 'x@example.com' })])).toMatch(/^refuse/);
  });
});
