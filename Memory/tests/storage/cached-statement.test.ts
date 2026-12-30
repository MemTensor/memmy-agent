import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { cachedStatement } from "../../src/storage/cached-statement.js";
import { JobLeaseLostError, protectJobLeaseWrites, withJobLeaseGuard } from "../../src/storage/job-lease-context.js";

it("still checks the active lease when a write statement is reused", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE jobs (id INTEGER)");
    const insert = "INSERT INTO jobs (id) VALUES (?)";
    cachedStatement(db, insert).run(1);
    protectJobLeaseWrites(db);
    let held = true;
    withJobLeaseGuard({ id: "test-job" }, () => held, () => {
      cachedStatement(db, insert).run(2);
      held = false;
      expect(() => cachedStatement(db, insert).run(3)).toThrow(JobLeaseLostError);
    });
    expect(db.prepare("SELECT id FROM jobs ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
  } finally {
    db.close();
  }
});
