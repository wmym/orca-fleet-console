import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      orca: fileURLToPath(new URL('./testing/orca-stub.tsx', import.meta.url))
    }
  },
  test: {
    include: [
      'worker/**/*.test.{mjs,ts}',
      'editor/**/*.test.{ts,tsx}',
      'shared/**/*.test.{mjs,ts}',
      // 波次 3 右栏迷你面板（src/panel-mini.tsx + src/mini-projection.mjs）。
      'src/**/*.test.{mjs,ts,tsx}'
    ],
    environment: 'node'
  }
})
