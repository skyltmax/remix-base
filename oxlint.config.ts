import { config } from "@signmax/config/oxlint"
import { defineConfig } from "oxlint"

export default defineConfig({ extends: [config], ignorePatterns: ["reset.d.ts", "vitest.config.ts", ".claude/**"] })
