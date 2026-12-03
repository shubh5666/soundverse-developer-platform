import "dotenv/config";
import { createApp } from "./app";
import { config } from "./config";
import { closeDatabase } from "./db/pool";
import { migrate } from "./db/migrate";

export async function startServer(): Promise<void> {
  await migrate();
  const app = createApp();
  const server = app.listen(config.port, () => {
    console.log(`Soundverse API listening on ${config.appBaseUrl}`);
  });
  const shutdown = () => {
    server.close(() => {
      void closeDatabase().finally(() => process.exit(0));
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1]?.endsWith("index.ts") || process.argv[1]?.endsWith("index.js")) {
  startServer().catch(async (error) => {
    console.error(error);
    await closeDatabase();
    process.exitCode = 1;
  });
}
