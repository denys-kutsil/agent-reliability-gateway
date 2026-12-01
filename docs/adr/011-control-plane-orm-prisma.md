# ADR-011: Prisma as the ORM of the control plane

Status: accepted.

## Context

The control plane (NestJS) stores users, refresh tokens, password resets, API key hashes and route
rules in PostgreSQL. It needs typed queries and a way to evolve the schema.

## Decision

Use Prisma (client 7.x with the `@prisma/adapter-pg` driver adapter). The schema lives in
`packages/control-plane/prisma/schema.prisma`. The generated client is not committed; `pnpm install`
runs `prisma generate`. `PrismaService` is a Nest provider and closes the pool on shutdown.

## Consequences

- Query results are fully typed from one schema file, without decorators on entity classes.
- Terminus has no Prisma health indicator, so `PrismaHealthIndicator` runs `SELECT 1` itself.
- A second tool (the Prisma CLI) and a generate step exist. TypeORM would have fit Nest's decorator
  style more closely, but would give less type safety on queries.
- The gateway core never imports Prisma. Only the control plane does.
