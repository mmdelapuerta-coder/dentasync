"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const dotenv = require("dotenv");
const { Pool } = require("pg");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const dbName = `ds_book_mig_${process.pid}_${Date.now().toString(36)}`;
const adminPool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST || "localhost",
  database: "postgres",
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT || 5432),
});

test("069 adds cancellation columns on a table that never had them, and is idempotent", async (t) => {
  await adminPool.query(`CREATE DATABASE ${dbName}`);
  const db = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST || "localhost",
    database: dbName,
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT || 5432),
  });
  t.after(async () => {
    await db.end().catch(() => {});
    await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    await adminPool.end().catch(() => {});
  });

  await db.query(`
    CREATE TABLE patient_portal_appointments (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT,
      status TEXT,
      branch_id BIGINT,
      appointment_date DATE,
      appointment_time TIME
    );
  `);

  const sql = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "069_appointment_booking_limits.sql"),
    "utf8"
  );
  await db.query(sql);
  await db.query(sql);

  const columns = await db.query(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_name = 'patient_portal_appointments'
       AND column_name IN ('cancellation_reason', 'cancelled_at', 'cancelled_by', 'cancelled_by_role')
     ORDER BY column_name`
  );
  assert.deepEqual(
    columns.rows.map((row) => row.column_name),
    ["cancellation_reason", "cancelled_at", "cancelled_by", "cancelled_by_role"]
  );
});
