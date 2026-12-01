import "reflect-metadata";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { validateEnv, type Env } from "./config/env.js";
import { loadEnvFiles } from "./config/load-env-files.js";

// Fail fast, before Nest starts: a bad or missing variable prints one short message and exits.
// (Nest's own config validation surfaces as an unhandled rejection, which prints a stack.)
loadEnvFiles();
try {
  validateEnv(process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

// Imported only now: AppModule reads the environment while it is being loaded.
const { AppModule } = await import("./app.module.js");
const app = await NestFactory.create(AppModule);

// On SIGTERM or SIGINT Nest stops accepting requests, finishes the ones in flight,
// and runs the shutdown hooks (which close the database pool).
app.enableShutdownHooks();

const config = app.get<ConfigService<Env, true>>(ConfigService);
const host = config.get("HOST", { infer: true });
const port = config.get("PORT", { infer: true });
await app.listen(port, host);
console.log(`control plane listening on http://${host}:${String(port)} (try /health)`);
