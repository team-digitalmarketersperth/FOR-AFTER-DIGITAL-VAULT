import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DeathVerificationCaseStatus, Prisma } from '../generated/prisma/client.js';
import type { Reporter } from '../death-verification/death-verification.service.js';
import { maskPrincipal } from '../otp-auth/otp-auth.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  activeRelationship,
  relationshipAuthority,
  type TrustedContactPrincipal,
} from '../trusted-contact-auth/trusted-contact-auth.service.js';
import { declinedRole } from '../trusted-contacts/trusted-contact-invitations.service.js';

// Same message for missing, deleted and someone else's relationship: never
// 403, which would confirm the id exists.
export const ACCOUNT_NOT_FOUND = 'Account not found.';

export type TrustedAccount = {
  trustedContactId: string;
  accountHolder: { displayName: string };
  relationship: string | null;
  hasPreservedContent: boolean;
  deathVerificationStatus: DeathVerificationCaseStatus | null;
  /** When the account holder named this contact: the list's order and its page cursor (with trustedContactId). */
  namedAt: Date;
};

export const TRUSTED_ACCOUNTS_PAGE_DEFAULT = 50;
export const TRUSTED_ACCOUNTS_PAGE_MAX = 100;
export type TrustedAccountsPage = { limit: number; cursor?: { namedAt: Date; id: string } };

// Existence probe only: at most one id per content type, never a count.
const anyActive = { where: { deletedAt: null }, select: { id: true }, take: 1 };

const accountSelect = {
  ...relationshipAuthority,
  id: true,
  createdAt: true,
  relationship: true,
  owner: {
    select: {
      firstName: true,
      lastName: true,
      messages: anyActive,
      memoryVaultItems: anyActive,
      myStoryResponses: anyActive,
      myWishResponses: anyActive,
      // The current (newest) case only.
      deathVerificationCases: {
        orderBy: [{ openedAt: 'desc' as const }, { id: 'desc' as const }],
        take: 1,
        select: { status: true },
      },
    },
  },
} satisfies Prisma.TrustedContactSelect;

const toAccount = ({
  id,
  createdAt,
  relationship,
  owner,
}: Prisma.TrustedContactGetPayload<{ select: typeof accountSelect }>): TrustedAccount => ({
  trustedContactId: id,
  accountHolder: {
    displayName: [owner.firstName, owner.lastName].filter(Boolean).join(' ') || 'Account holder',
  },
  relationship,
  hasPreservedContent:
    owner.messages.length +
      owner.memoryVaultItems.length +
      owner.myStoryResponses.length +
      owner.myWishResponses.length >
    0,
  deathVerificationStatus: owner.deathVerificationCases[0]?.status ?? null,
  namedAt: createdAt,
});

/**
 * What a signed-in Trusted Contact may see: the Customers who currently list
 * their email (or mobile, after SMS sign-in), a display name, a content-exists flag and the case status.
 * Never the Customer's email/mobile, recipients or any content.
 */
@Injectable()
export class TrustedContactPortalService {
  private readonly logger = new Logger(TrustedContactPortalService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * One page, oldest first (keyset on createdAt, id). A declined role is filtered in SQL (declinedRole is declinedAt
   * set), so every page is full until the last; the in-memory check stays as a guard. Relation reads are batched by
   * Prisma per relation, not per row.
   */
  async findAccounts(
    contact: TrustedContactPrincipal,
    page: TrustedAccountsPage = { limit: TRUSTED_ACCOUNTS_PAGE_DEFAULT },
  ): Promise<TrustedAccount[]> {
    const c = page.cursor;
    const candidates = await this.prisma.trustedContact.findMany({
      where: {
        AND: [
          activeRelationship(contact),
          { declinedAt: null },
          c ? { OR: [{ createdAt: { gt: c.namedAt } }, { createdAt: c.namedAt, id: { gt: c.id } }] } : {},
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: page.limit,
      select: accountSelect,
    });
    const rows = candidates.filter((row) => !declinedRole(row));
    this.logger.log(
      `trusted_contact_accounts_viewed ${maskPrincipal(contact)} accounts ${rows.length}`,
    );
    return rows.map(toAccount);
  }

  /** One account from the contact's own list; missing, declined or someone else's → 404. */
  async findAccount(contact: TrustedContactPrincipal, trustedContactId: string): Promise<TrustedAccount> {
    const row = await this.prisma.trustedContact.findFirst({
      where: { id: trustedContactId, ...activeRelationship(contact), declinedAt: null },
      select: accountSelect,
    });
    if (!row || declinedRole(row)) throw new NotFoundException(ACCOUNT_NOT_FOUND);
    return toAccount(row);
  }

  /** The route's relationship, only if it belongs to the signed-in contact. */
  async findRelationship(
    contact: TrustedContactPrincipal,
    trustedContactId: string,
  ): Promise<Reporter> {
    const row = await this.prisma.trustedContact.findFirst({
      where: { id: trustedContactId, ...activeRelationship(contact) },
      select: {
        id: true,
        ownerUserId: true,
        firstName: true,
        lastName: true,
        ...relationshipAuthority,
      },
    });
    // Declined looks exactly like missing or foreign: no enumeration.
    if (!row || declinedRole(row)) throw new NotFoundException(ACCOUNT_NOT_FOUND);
    const { declinedAt: _, ...reporter } = row;
    return reporter;
  }
}
