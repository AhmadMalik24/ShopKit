'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async transaction => {
      // Revoke ambiguous legacy sessions: retaining one duplicate could revive a
      // consumed token. Fresh logins use unique random JWT IDs.
      await queryInterface.sequelize.query(`
        DELETE FROM refresh_tokens
        WHERE token_hash IN (
          SELECT token_hash FROM refresh_tokens GROUP BY token_hash HAVING COUNT(*) > 1
        )
      `, { transaction });
      await queryInterface.addIndex('refresh_tokens', ['token_hash'], {
        name: 'refresh_tokens_token_hash_unique', unique: true, transaction,
      });
    });
  },
  async down(queryInterface) {
    await queryInterface.removeIndex('refresh_tokens', 'refresh_tokens_token_hash_unique');
    // Removed ambiguous sessions cannot be restored; users sign in again.
  },
};
