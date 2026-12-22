# Backup and recovery procedure

Timezone for schedules and retention display: **Asia/Manila**.

## What a complete backup contains

A **.dsb** clinic backup is fully recoverable only when it includes:

1. Database tables and the relationships needed to reconnect documents to patients.
2. Original uploaded file bytes (X-rays, PDFs, prescription files, authorizations, Admin Sync scans, signatures).
3. A file manifest with identifiers, sizes, and SHA-256 checksums.
4. Schema/format version (`dsb-2` for this release).

A **.dump** PostgreSQL backup is schema and rows only. Keep it for database recovery. It does **not** contain uploaded X-rays or PDFs. The Admin page labels that limited coverage.

Older .dsb archives that stored table JSON without packed file bytes remain restorable as **database-only**. They are not file-complete recovery points.

If the API host is missing referenced X-rays or PDFs (common on Render’s ephemeral disk), **Create .dsb** still stores the database and marks coverage **incomplete**. That archive is not a full file recovery. Production restore of an incomplete archive stays blocked. Isolated restore can still drill table data.

After this release, successful uploads and generated prescription PDFs are also copied into `clinic_upload_blobs` (Postgres BYTEA, 8 MiB cap). A later `.dsb` can pack those bytes even if the Render disk was wiped. Files that disappeared **before** this table existed cannot be reconstructed. Inner `pg_dump` in a `.dsb` uses the same custom-format archive as **Create PostgreSQL backup** (not a huge plain SQL dump), so it fits in the `.dsb` without hitting Node maxBuffer or a 16 MB gzip cap.

Downloading a `.dsb` from Admin saves a **ZIP** (`README.txt`, `MANIFEST.json`, `archive.dsb.gz`). Windows Explorer can open the ZIP. Restore still uses Backup & Recovery; do not open `archive.dsb.gz` in Word or Photos. Older gzip-only `.dsb` files remain restorable.

## Independent storage

Recovery copies must live outside the application database and outside a temporary Render filesystem.

Set:

- `BACKUP_S3_BUCKET`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` (and endpoint/region as required), **or**
- `BACKUP_OFFSITE_DIR` on a durable disk that is not the Render ephemeral filesystem.

`BACKUP_ENCRYPTION_KEY` wraps archives. Keep it **outside** the archive. Never paste it into logs, backups of `admin_portal_backups`, or the Admin UI.

Until an object is re-read and checksum-matched, the UI reports off-site as not verified.

## Automatic scheduling

Saved `automatic` settings and `BACKUP_EXTERNAL_SCHEDULER=true` are **not** proof that jobs run.

Verified independent execution requires a host Cron Job (Render Cron) that either:

```text
cd backend
npm run backup:scheduled
```

or `POST /api/internal/backups/run` with header `x-backup-cron-secret: $BACKUP_CRON_SECRET`.

The catalog records `lastCronAt`. Recovery readiness treats the scheduler as verified only when that stamp is recent (48 hours). Missed runs, last errors, and duplicate same-day slots are tracked in settings (`lastDailyAt` / `lastWeeklyAt` / `lastMonthlyAt`). Failures notify administrators through the existing admin notification channel.

Default daily time: 02:00 Asia/Manila. On the 1st of the month, monthly is a separate slot from daily. Same-slot duplicate protection is per Manila date, not per clock timestamp.

## Restore (disposable drill)

Listing a PostgreSQL archive is **not** a restore.

1. Create a .dsb backup after synthetic X-rays and PDFs exist.
2. Run **Validate archive** (checksum/format only).
3. Run **isolated restore test**. That restores tables in a rolled-back transaction and opens packed files in a disposable directory. Success is stored on **that archive id and schema version only**.
4. A newer untested backup is not restore-verified because an older one passed.
5. Production restore stays disabled until `BACKUP_ALLOW_PRODUCTION_RESTORE=true` for a supervised window. Type `RESTORE`. A safety backup must succeed first. Then restore the database and unpack uploaded files onto the configured upload directories. Confirm document-to-patient links and that files open.

Packed `.dsb` file members must stay under these upload roots (relative to the restore working directory, or under the isolated drill directory):

- `uploads/prescriptions`
- `uploads/prescription-signatures`
- `uploads/dental-authorizations`
- `uploads/patient-portal`
- `uploads/admin-document-sync`
- `uploads/medical-documents`

Absolute paths, drive letters, UNC paths, `..` traversal, duplicate destinations, and symlink escapes are rejected. The complete manifest and checksums are checked before any database restore or file write. File bytes are staged under the allowed upload roots, then promoted only after the database restore commits. A durable journal under `uploads/.dsb-restore` records staged paths. If promotion fails after the database commit, the restore is recorded as failed with recovery stage `restore_files_pending`; retrying the same archive resumes file promotion without truncating again. The restore is not reported complete until both the database commit and file promotion succeed. Invalid archives abort without writing unrelated files.

Corrupt archives, missing packed files, wrong encryption keys, and interrupted jobs must fail. Do not treat them as successful restores.

## Migrations

```text
cd backend
npm run migrate:admin-backups
npm run migrate:admin-backup-offsite
```

Do not run these against production from an unattended agent.

Passing local tests does not mean production recovery is ready. Live Cron, off-site storage, and the deployed Render commit must be verified separately.

## Post-restore checks

- Patient portal documents, prescription PDFs, and X-rays open for the same patient ids as the backup.
- File checksums match the manifest.
- Sequences and foreign keys load. A `.dsb` restore takes `ACCESS EXCLUSIVE` locks on tables whose data is restored, then advances only those tables' owned SERIAL/IDENTITY sequences with transactional `ALTER SEQUENCE ... RESTART WITH`. The next value is `GREATEST(current next value, restored MAX + 1)` so an existing sequence is not rewound. Empty restored tables leave the next insert at a valid ID (`1` after `TRUNCATE RESTART IDENTITY` unless the sequence was already ahead). Excluded tables keep their rows and sequence state. `setval()` is not used. Concurrent inserts into restored tables wait on the table lock until the database transaction commits; the session advisory restore lock does not block ordinary application inserts after that commit, including during file promotion. PostgreSQL dump test restore still uses `pg_restore` for dump archives.
- Encryption key is present on the recovered host.
- Off-site copy still lists the archive used for the drill.
