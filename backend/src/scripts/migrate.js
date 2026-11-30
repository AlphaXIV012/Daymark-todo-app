
import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { Client } = pg;

// Resolve backend/database/migrations relative to this file.
// This assumes migrate.js is located in backend/src/scripts/.
const migrationsDir = fileURLToPath(
  new URL("../../database/migrations/", import.meta.url)
);

async function ensureMigrationTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  // Compatibility with the earlier migration script
  // that created a "name" column instead of "filename".
  await client.query(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'schema_migrations'
          AND column_name = 'name'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'schema_migrations'
          AND column_name = 'filename'
      )
      THEN
        ALTER TABLE public.schema_migrations
        RENAME COLUMN name TO filename;
      END IF;
    END
    $$;
  `);
}

async function migrate() {
  const connectionString = process.env.DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "DATABASE_URL is not configured."
    );
  }

  // Keep this SSL configuration consistent with the
  // working PostgreSQL configuration in database.js.
  const client = new Client({
    connectionString,
    ssl:
      process.env.PGSSLMODE === "disable"
        ? false
        : { rejectUnauthorized: false },
  });

  let connected = false;

  try {
    await client.connect();
    connected = true;

    console.log("Connected to PostgreSQL.");

    await ensureMigrationTable(client);

    const entries = await readdir(migrationsDir, {
      withFileTypes: true,
    });

    const migrationFiles = entries
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".sql")
      )
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    if (migrationFiles.length === 0) {
      throw new Error(
        `No SQL migration files found in ${migrationsDir}`
      );
    }

    for (const filename of migrationFiles) {
      const migrationId = path.parse(filename).name;

      // Check both the filename and its original
      // extension-free identifier for compatibility.
      const existingMigration = await client.query(
        `
          SELECT 1
          FROM public.schema_migrations
          WHERE filename = ANY($1::text[])
        `,
        [[filename, migrationId]]
      );

      if (existingMigration.rowCount > 0) {
        console.log(`Skipping already applied: ${filename}`);
        continue;
      }

      const migrationPath = path.join(
        migrationsDir,
        filename
      );

      const sql = await readFile(
        migrationPath,
        "utf8"
      );

      if (!sql.trim()) {
        throw new Error(
          `Migration file is empty: ${filename}`
        );
      }

      console.log(`Applying migration: ${filename}`);

      await client.query("BEGIN");

      try {
        await client.query(sql);

        await client.query(
          `
            INSERT INTO public.schema_migrations (filename)
            VALUES ($1)
          `,
          [filename]
        );

        await client.query("COMMIT");

        console.log(`Successfully applied: ${filename}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});

        throw new Error(
          `Migration ${filename} failed: ${error.message}`,
          { cause: error }
        );
      }
    }

    console.log("All database migrations completed successfully.");
  } finally {
    if (connected) {
      await client.end();
    }
  }
}

migrate().catch((error) => {
  console.error("Database migration failed:", error);
  process.exitCode = 1;
});
