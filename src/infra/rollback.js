// Node 22.13–22.15 supports DatabaseSync but not isTransaction. The caller
// owns a BEGIN and must not silently leak its transaction on those versions.
export function rollbackOwned(db) {
  if (db.isTransaction === false) return;
  try {
    db.exec("ROLLBACK");
  } catch (error) {
    // SQLite can implicitly abort the transaction, e.g. after an I/O error.
    // Preserve the original failure; never hide another rollback error.
    if (db.isTransaction !== undefined || error.code !== "ERR_SQLITE_ERROR" ||
        !/cannot rollback - no transaction is active/i.test(error.message)) throw error;
  }
}
