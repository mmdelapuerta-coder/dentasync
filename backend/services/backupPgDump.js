"use strict";

const { execFile } = require("child_process");
const { createCustomDump, safeToolError } = require("./backupPgCustom");

const MAX_INNER_DUMP_BYTES = 20 * 1024 * 1024;

function runVersion() {
  return new Promise((resolve) => {
    execFile("pg_dump", ["--version"], { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });
}

async function tryPgDump(env = process.env) {
  if (String(env.BACKUP_SKIP_PG_DUMP || "").toLowerCase() === "true") {
    return { status: "skipped", reason: "BACKUP_SKIP_PG_DUMP=true" };
  }
  const version = await runVersion();
  if (version.error) {
    return { status: "unavailable", reason: "pg_dump is not installed on this host." };
  }
  try {
    const dumped = await createCustomDump(env);
    if (!dumped?.buffer?.length) {
      return {
        status: "failed",
        reason: "pg_dump produced an empty custom archive.",
        postgresVersion: String(version.stdout || "").trim(),
      };
    }
    if (dumped.buffer.length > MAX_INNER_DUMP_BYTES) {
      return {
        status: "failed",
        reason: "Custom pg_dump exceeded 20 MB. Use Create PostgreSQL backup for the standalone .dump.",
        postgresVersion: String(version.stdout || "").trim(),
      };
    }
    return {
      status: "captured",
      format: "pg_dump_custom",
      postgresVersion: String(version.stdout || "").trim(),
      sqlBytes: dumped.buffer.length,
      gzipBytes: dumped.buffer.length,
      sqlGzipBase64: dumped.buffer.toString("base64"),
    };
  } catch (error) {
    const message = safeToolError(error.message || "pg_dump failed");
    const missing = /tools are missing|not installed on this host/i.test(message);
    return {
      status: missing ? "unavailable" : "failed",
      reason: message,
      postgresVersion: String(version.stdout || "").trim(),
    };
  }
}

module.exports = {
  tryPgDump,
};
