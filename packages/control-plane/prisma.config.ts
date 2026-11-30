import { defineConfig } from "prisma/config";

// The CLI (generate, migrate) reads the database URL from here, not from schema.prisma.
export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: process.env["DATABASE_URL"] ?? "postgresql://arg:arg@127.0.0.1:5432/arg",
  },
});
