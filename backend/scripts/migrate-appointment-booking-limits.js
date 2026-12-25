"use strict";

const db = require("../db");
const { applyAppointmentBookingLimitsSchema } = require("../services/bookingLimits");

async function migrate() {
  const result = await applyAppointmentBookingLimitsSchema(db);
  console.log(`Applied migrations/${result.file} (appointment booking limits).`);
}

if (require.main === module) {
  migrate()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error("Appointment booking limits migration failed:", error.message);
      process.exit(1);
    });
}

module.exports = { migrate };
