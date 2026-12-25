"use strict";

const db = require("../db");
const { applyDocumentUploadConsentSchema } = require("../services/documentUploadConsent");

async function migrate() {
  const result = await applyDocumentUploadConsentSchema(db);
  console.log(`Applied migrations/${result.file} (patient document-upload consent).`);
}

if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("Document-upload consent migration failed:", error.message);
      process.exit(1);
    });
}

module.exports = { migrate };
