import pg from 'pg';

/**
 * PROD-006: registration now answers 202 for every address and a Customer
 * cannot sign in until the emailed link is used. Suites that only need a
 * signed-in Customer mark their own fictional user verified, exactly as the
 * link would (emailVerifiedAt), after a real registration. Suites that test
 * verification itself (auth, account, account-recovery) use the email.
 */
export const verifyEmail = async (email: string) => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(
      `UPDATE "User" SET "emailVerifiedAt" = now() WHERE email = $1 AND "emailVerifiedAt" IS NULL`,
      [email.trim().toLowerCase()],
    );
  } finally {
    await client.end();
  }
};
