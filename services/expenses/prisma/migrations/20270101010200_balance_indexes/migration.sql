CREATE INDEX "Expense_groupId_currency_deletedAt_createdAt_id_idx" ON "Expense"("groupId", "currency", "deletedAt", "createdAt", "id");
CREATE INDEX "ExpenseSettlement_groupId_currency_confirmedAt_idx" ON "ExpenseSettlement"("groupId", "currency", "confirmedAt");
