import * as Sentry from "@sentry/react-router"
import chalk from "chalk"
import closeWithGrace from "close-with-grace"

export type ShutdownStep = () => Promise<void>

export interface ShutdownStepOptions {
  last?: boolean
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000

export interface Shutdown {
  register: (step: ShutdownStep, options?: ShutdownStepOptions) => void
  setTimeout: (ms: number) => void
  run: (err?: Error) => Promise<void>
}

export function createShutdown(): Shutdown {
  const steps: ShutdownStep[] = []
  const lastSteps: ShutdownStep[] = []
  let timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS

  const runSteps = async () => {
    await Promise.all(steps.map(step => step()))
    await Promise.all(lastSteps.map(step => step()))
  }

  return {
    register(step, { last = false } = {}) {
      ;(last ? lastSteps : steps).push(step)
    },
    setTimeout(ms) {
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new Error(`Invalid shutdown timeout: ${String(ms)}`)
      }
      timeoutMs = ms
    },
    async run(err) {
      if (err) {
        console.error(chalk.red(err))
        console.error(chalk.red(err.stack))
        Sentry.captureException(err)
        await Sentry.flush(500)
      }

      let timer: NodeJS.Timeout | undefined
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Shutdown took longer than ${timeoutMs} ms`)), timeoutMs)
      })
      try {
        await Promise.race([runSteps(), timedOut])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

const shutdown = createShutdown()
let installed = false

export function onShutdown(step: ShutdownStep, options?: ShutdownStepOptions) {
  shutdown.register(step, options)
  if (!installed) {
    installed = true
    closeWithGrace({ delay: false }, async ({ err }) => shutdown.run(err))
  }
}

export function setShutdownTimeout(ms: number) {
  shutdown.setTimeout(ms)
}
