'use strict';
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async transaction => {
      await queryInterface.addColumn('products', 'stock', { type: Sequelize.INTEGER, allowNull: true, defaultValue: null }, { transaction });
      await queryInterface.sequelize.query('ALTER TABLE "products" ADD CONSTRAINT "products_stock_nonnegative" CHECK ("stock" IS NULL OR "stock" >= 0)', { transaction });
    });
  },
  async down(queryInterface) {
    await queryInterface.removeColumn('products', 'stock');
  },
};
