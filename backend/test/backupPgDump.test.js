"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { tryPgDump } = require("../services/backupPgDump");
const { connectionArgs } = require("../services/backupPgCustom");

test("tryPgDump skips when BACKUP_SKIP_PG_DUMP is true", async () => {
  const result = await tryPgDump({ BACKUP_SKIP_PG_DUMP: "true" });
  assert.equal(result.status, "skipped");
});

test("connectionArgs used by inner pg_dump match custom dump host user and database", () => {
  const args = connectionArgs({
    DATABASE_URL: "postgres://clinic:secret@db.example:5432/dentasync",
  });
  assert.deepEqual(args, ["-h", "db.example", "-p", "5432", "-U", "clinic", "-d", "dentasync"]);
});
