// Uses only a fresh, uniquely named schema; never resets the application database.
process.env.BOOKSLOT_DB_TEST_MODE = "isolated-schema";
await import("../test/postgres.integration.mjs");
