import { useCallback, useEffect, useState } from 'react'

/** useState that survives restarts (localStorage). Stored objects are merged over the defaults. */
export function usePersistentState<T>(key: string, initial: T): [T, (value: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      if (raw === null) return initial
      const parsed = JSON.parse(raw) as T
      if (initial && typeof initial === 'object' && !Array.isArray(initial)) return { ...initial, ...parsed }
      return parsed
    } catch {
      return initial
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value))
    } catch {
      // storage full or unavailable: settings simply do not persist
    }
  }, [key, value])
  return [value, setValue]
}

/** Stable callback wrapper around a throttled re-render tick. */
export function useTick(intervalMs: number, active = true): number {
  const [tick, setTick] = useState(0)
  const bump = useCallback(() => setTick((t) => t + 1), [])
  useEffect(() => {
    if (!active) return
    const id = setInterval(bump, intervalMs)
    return () => clearInterval(id)
  }, [intervalMs, active, bump])
  return tick
}
