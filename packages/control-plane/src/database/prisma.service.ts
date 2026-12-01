import { Inject, Injectable, Logger, type OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaPg } from "@prisma/adapter-pg";
import type { Env } from "../config/env.js";
import { PrismaClient } from "../generated/prisma/client.js";

/**
 * The one database client of the app. Nest creates it once and hands the same instance to
 * everything that asks for it (dependency injection).
 *
 * It connects lazily: the app can start while Postgres is down, and /health then reports "down".
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  readonly #logger = new Logger(PrismaService.name);

  constructor(@Inject(ConfigService) config: ConfigService<Env, true>) {
    super({
      adapter: new PrismaPg({ connectionString: config.get("DATABASE_URL", { infer: true }) }),
    });
  }

  /** Nest calls this on shutdown (SIGTERM): close the connection pool. */
  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.#logger.log("database connections closed");
  }
}
