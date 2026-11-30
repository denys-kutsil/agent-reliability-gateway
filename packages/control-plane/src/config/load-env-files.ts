/**
 * Loads .env files into process.env. Files are optional: the app starts without any.
 * A variable that is already set is never overwritten, so the real environment wins,
 * and the package-level file wins over the repo-level one.
 */
export function loadEnvFiles(files: readonly string[] = [".env", "../../.env"]): void {
  for (const file of files) {
    try {
      process.loadEnvFile(file);
    } catch {
      // file not found: fine
    }
  }
}
