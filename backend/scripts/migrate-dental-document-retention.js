"use strict";

const db = require("../db");
const { applyDentalDocumentRetentionSchema } = require("../services/clinicalDocuments");

async function migrate() {
  const result = await applyDentalDocumentRetentionSchema(db);
  console.log(`Applied migrations/${result.file} (dental document 5-year retention).`);
}

if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("Dental document retention migration failed:", error.message);
      process.exit(1);
    });
}

module.exports = { migrate };
