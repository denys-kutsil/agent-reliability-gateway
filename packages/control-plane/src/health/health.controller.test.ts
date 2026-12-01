import "reflect-metadata";
import { ServiceUnavailableException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TerminusModule } from "@nestjs/terminus";
import { describe, expect, it, vi } from "vitest";
import { PrismaService } from "../database/prisma.service.js";
import { HealthController } from "./health.controller.js";
import { PrismaHealthIndicator } from "./prisma-health.indicator.js";

/** Builds the health module around a fake database client, so no Postgres is needed. */
async function controllerWith(queryRaw: () => Promise<unknown>) {
  const module = await Test.createTestingModule({
    imports: [TerminusModule],
    controllers: [HealthController],
    providers: [
      PrismaHealthIndicator,
      { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
    ],
  }).compile();
  return module.get(HealthController);
}

describe("GET /health", () => {
  it("reports ok when the database answers", async () => {
    const controller = await controllerWith(() => Promise.resolve([{ "?column?": 1 }]));
    await expect(controller.check()).resolves.toMatchObject({
      status: "ok",
      info: { database: { status: "up" } },
    });
  });

  it("answers 503 and reports the database as down when the query fails", async () => {
    const controller = await controllerWith(() => Promise.reject(new Error("connection refused")));
    const error = await controller.check().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getResponse()).toMatchObject({
      status: "error",
      error: { database: { status: "down" } },
    });
  });

  it("reports down instead of hanging when the database does not answer", async () => {
    vi.useFakeTimers();
    try {
      const controller = await controllerWith(() => new Promise(() => undefined));
      const result = controller.check().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(2500);
      expect(await result).toBeInstanceOf(ServiceUnavailableException);
    } finally {
      vi.useRealTimers();
    }
  });
});
