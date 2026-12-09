import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationPath = path.resolve(
  __dirname,
  "../migrations/0047_appointments_is_fit_in.sql",
);

async function run() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set.");
  }

  const sqlText = fs.readFileSync(migrationPath, "utf8");
  const statements = sqlText
    .split("--> statement-breakpoint")
    .map((chunk) => chunk.trim())
    .filter(Boolean);

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    for (const statement of statements) {
      await pool.query(statement);
    }
    const { rows } = await pool.query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type
         FROM information_schema.columns
        WHERE table_name = 'appointments' AND column_name = 'is_fit_in'`,
    );
    console.log("Migration 0047 applied successfully:", rows);
  } finally {
    await pool.end();
  }
}

run()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    console.error("Failed to apply migration 0047:", error);
    process.exit(1);
  });
