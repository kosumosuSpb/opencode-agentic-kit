import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("SqliteStore composes domain repositories around one database", () => {
  const source = readFileSync(new URL("../src/infrastructure/sqlite-store.ts", import.meta.url), "utf8");
  assert.match(source, /new SqliteTaskRepository\(database\)/u);
  assert.match(source, /new SqliteDesignValidation\(database\)/u);
  assert.match(source, /new SqliteApprovalRepository\(database, this\.tasks, this\.designValidations\)/u);
  assert.match(source, /new SqliteTddRepository\(database, this\.tasks, this\.approvals\)/u);
  assert.match(source, /new SqliteReviewRepository\(database\)/u);
  assert.match(source, /new SqliteQualityRepository\(database, this\.tasks, this\.approvals\)/u);
});
