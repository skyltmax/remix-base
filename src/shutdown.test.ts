import { describe, expect, it } from "vitest"
import { createShutdown } from "./shutdown.js"

const after = (ms: number, value: () => void) =>
  new Promise<void>(resolve =>
    setTimeout(() => {
      value()
      resolve()
    }, ms)
  )

describe("createShutdown", () => {
  it("runs last steps only after every other step has finished", async () => {
    const shutdown = createShutdown()
    const order: string[] = []
    shutdown.register(() => after(5, () => order.push("metrics")), { last: true })
    shutdown.register(() => after(30, () => order.push("app")))
    shutdown.register(() => after(10, () => order.push("cable")))

    await shutdown.run()

    expect(order).toEqual(["cable", "app", "metrics"])
  })

  it("rejects once the timeout passes", async () => {
    const shutdown = createShutdown()
    shutdown.setTimeout(20)
    shutdown.register(() => new Promise(() => {}))

    await expect(shutdown.run()).rejects.toThrow("Shutdown took longer than 20 ms")
  })

  it("rejects a timeout that is not a positive number", () => {
    const shutdown = createShutdown()

    expect(() => shutdown.setTimeout(0)).toThrow("Invalid shutdown timeout: 0")
    expect(() => shutdown.setTimeout(Number.NaN)).toThrow("Invalid shutdown timeout: NaN")
  })
})
