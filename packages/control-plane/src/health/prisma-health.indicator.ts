import { Inject, Injectable } from "@nestjs/common";
import { HealthIndicatorService, type HealthIndicatorResult } from "@nestjs/terminus";
import { PrismaService } from "../database/prisma.service.js";

const PING_TIMEOUT_MS = 2000;

/** Terminus has no Prisma indicator, so this one runs `SELECT 1` and reports up or down. */
@Injectable()
export class PrismaHealthIndicator {
  constructor(
    @Inject(HealthIndicatorService) private readonly indicator: HealthIndicatorService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  async isHealthy(key: string): Promise<HealthIndicatorResult> {
    const check = this.indicator.check(key);
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), PING_TIMEOUT_MS).unref(),
        ),
      ]);
      return check.up();
    } catch {
      return check.down({ message: "database is not reachable" });
    }
  }
}
