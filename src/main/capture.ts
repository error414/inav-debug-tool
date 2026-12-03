import type { WireEntry } from '@shared/types'

const MAX_ENTRIES = 50_000

interface Waiter {
  match: (entry: WireEntry) => boolean
  resolve: (entry: WireEntry | null) => void
  timer: NodeJS.Timeout
}

/** Keeps the most recent traffic in the main process so it can be queried without the UI (MCP server). */
export class Capture {
  private entries: WireEntry[] = []
  private waiters = new Set<Waiter>()

  add(batch: WireEntry[]): void {
    for (const entry of batch) {
      this.entries.push(entry)
      for (const waiter of this.waiters) {
        if (!waiter.match(entry)) continue
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        waiter.resolve(entry)
      }
    }
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES)
  }

  all(): readonly WireEntry[] {
    return this.entries
  }

  /** Resolves with the first future entry that matches, or null after the timeout. */
  waitFor(match: (entry: WireEntry) => boolean, timeoutMs: number): Promise<WireEntry | null> {
    return new Promise((resolve) => {
      const waiter: Waiter = {
        match,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolve(null)
        }, timeoutMs)
      }
      this.waiters.add(waiter)
    })
  }
}
