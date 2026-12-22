"use strict";

const { execFile, spawn } = require("child_process");
const zlib = require("zlib");
const { connectionArgs, toolEnv, safeToolError } = require("./backupPgCustom");

const MAX_INNER_DUMP_GZIP_BYTES = 16 * 1024 * 1024;

function runVersion() {
  return new Promise((resolve) => {
    execFile("pg_dump", ["--version"], { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ error, stdout, stderr });
    });
  });
}

function capturePlainDump(env = process.env) {
  return new Promise((resolve) => {
    const args = ["--no-owner", "--no-acl", "--format=plain", ...connectionArgs(env)];
    const child = spawn("pg_dump", args, { env: toolEnv(env), windowsHide: true });
    const gzip = zlib.createGzip();
    const out = [];
    let sqlBytes = 0;
    let gzipBytes = 0;
    let stderr = "";
    let spawnError = null;
    let timedOut = false;
    let tooLarge = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 180_000);

    child.stdout.on("data", (chunk) => {
      sqlBytes += chunk.length;
      gzip.write(chunk);
    });
    child.stdout.on("end", () => gzip.end());
    gzip.on("data", (chunk) => {
      gzipBytes += chunk.length;
      if (gzipBytes > MAX_INNER_DUMP_GZIP_BYTES) {
        tooLarge = true;
        child.kill();
        return;
      }
      out.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on("error", (error) => {
      spawnError = error;
    });

    let gzipEnded = false;
    let exitCode = null;
    const finish = () => {
      if (!gzipEnded || exitCode === null) return;
      clearTimeout(timer);
      const gzipped = Buffer.concat(out);
      if (tooLarge) {
        resolve({
          error: new Error("Inner pg_dump exceeded 16 MB gzip. Use Create PostgreSQL backup for the full dump."),
          stderr,
          sqlBytes,
          gzipped,
        });
        return;
      }
      if (spawnError || timedOut || exitCode !== 0) {
        resolve({
          error: spawnError || new Error(timedOut ? "pg_dump timed out" : "pg_dump failed"),
          stderr,
          sqlBytes,
          gzipped,
        });
        return;
      }
      resolve({ error: null, stderr, sqlBytes, gzipped });
    };
    gzip.on("end", () => {
      gzipEnded = true;
      finish();
    });
    gzip.on("error", (error) => {
      spawnError = error;
      gzipEnded = true;
      finish();
    });
    child.on("close", (code) => {
      exitCode = code == null ? 1 : code;
      if (!child.stdout.readableEnded) gzip.end();
      finish();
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
  const dump = await capturePlainDump(env);
  if (dump.error) {
    return {
      status: "failed",
      reason: safeToolError(dump.stderr || dump.error.message || "pg_dump failed"),
      postgresVersion: String(version.stdout || "").trim(),
    };
  }
  return {
    status: "captured",
    postgresVersion: String(version.stdout || "").trim(),
    sqlBytes: dump.sqlBytes,
    gzipBytes: dump.gzipped.length,
    sqlGzipBase64: dump.gzipped.toString("base64"),
  };
}

module.exports = {
  tryPgDump,
};
