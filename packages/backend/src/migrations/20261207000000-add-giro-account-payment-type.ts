/**
 * Adds the `giroAccount` value to the Postgres enum type behind
 * `Accounts.defaultPaymentType`.
 *
 * Only that one column is a native enum. `Transactions.paymentType` and
 * `TransactionTemplates.paymentType` are plain `varchar` columns (created by
 * historical migrations), so they need no schema change — any value the app
 * validates will pass through them.
 *
 * `ALTER TYPE ... ADD VALUE` cannot run inside a transaction block on
 * PostgreSQL < 12, so this migration deliberately issues the statement
 * without an explicit Sequelize transaction (sequelize-cli does not wrap it
 * either). On postgres:16 they would succeed either way.
 *
 * `down` is intentionally a no-op: PostgreSQL has no `DROP ENUM VALUE`, and
 * leaving the value in place keeps older application versions able to read
 * every row; their input validation simply rejects it going forward.
 */
module.exports = {
  up: async (queryInterface): Promise<void> => {
    await queryInterface.sequelize.query(
      `ALTER TYPE "enum_Accounts_defaultPaymentType" ADD VALUE IF NOT EXISTS 'giroAccount';`,
    );
  },

  down: async (): Promise<void> => {
    // No-op — see the header comment. PostgreSQL cannot remove enum values.
  },
};
