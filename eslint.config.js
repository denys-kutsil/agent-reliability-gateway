import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/coverage/**",
      "**/cdk.out/**",
      "**/generated/**",
      "docs/diagrams/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs", ".dependency-cruiser.cjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // core is pure logic: infrastructure reaches it only through ports (see .dependency-cruiser.cjs)
    files: ["packages/core/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@aws-sdk/*",
                "@smithy/*",
                "@aws-lambda-powertools/*",
                "aws-cdk-lib",
                "aws-cdk-lib/*",
                "@nestjs/*",
                "@prisma/*",
                "express",
                "fastify",
                "pg",
                "ioredis",
                "redis",
              ],
              message: "core must not import infrastructure. Add a port and an adapter instead.",
            },
            {
              group: [
                "@arg/providers-mock",
                "@arg/rag",
                "@arg/llm",
                "@arg/providers-mock/*",
                "@arg/rag/*",
                "@arg/llm/*",
              ],
              message: "core must not import the mock providers, the RAG server or the LLM layer.",
            },
          ],
        },
      ],
    },
  },
  eslintConfigPrettier,
);
