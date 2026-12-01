import { Controller, Get, Inject } from "@nestjs/common";
import { HealthCheck, HealthCheckService } from "@nestjs/terminus";
import { PrismaHealthIndicator } from "./prisma-health.indicator.js";

@Controller("health")
export class HealthController {
  constructor(
    @Inject(HealthCheckService) private readonly health: HealthCheckService,
    @Inject(PrismaHealthIndicator) private readonly database: PrismaHealthIndicator,
  ) {}

  /** 200 when everything is up, 503 (Terminus does this) when any check is down. */
  @Get()
  @HealthCheck()
  check() {
    return this.health.check([() => this.database.isHealthy("database")]);
  }
}
