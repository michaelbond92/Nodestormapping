import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Load nodestorm/.env.local (gitignored) into process.env, if it exists. Real env vars win. */
export function loadLocalEnv() {
  const file = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    ".env.local",
  );
  if (existsSync(file)) process.loadEnvFile(file);
}
