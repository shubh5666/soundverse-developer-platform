import { closeDatabase, query } from "./pool";

/** Plan seed data lives in the first migration so direct database plan edits survive restarts. */
export async function seed(): Promise<void> {
  const result = await query<{ count: string }>("SELECT count(*)::text AS count FROM plans");
  if (Number(result.rows[0]?.count ?? 0) < 3) {
    throw new Error("Expected Sandbox, Starter, and Growth plans after migrations.");
  }
  console.log("Database seed verified (plans are migration-managed and runtime-configurable).");
}

if (process.argv[1]?.endsWith("seed.ts") || process.argv[1]?.endsWith("seed.js")) {
  seed()
    .then(() => closeDatabase())
    .catch(async (error) => {
      console.error(error);
      await closeDatabase();
      process.exitCode = 1;
    });
}
