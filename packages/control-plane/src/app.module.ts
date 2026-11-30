import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { validateEnv } from "./config/env.js";
import { PrismaModule } from "./database/prisma.module.js";
import { HealthModule } from "./health/health.module.js";

@Module({
  imports: [
    // main.ts has already loaded the .env files and stopped on a bad environment.
    // Validating here too gives ConfigService typed, defaulted values (and covers tests).
    ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validate: validateEnv }),
    PrismaModule,
    HealthModule,
  ],
})
export class AppModule {}
