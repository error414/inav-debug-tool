import net from 'node:net'
import { SerialPort } from 'serialport'
import type { FcLinkConfig } from '@shared/types'

export interface Link {
  write(data: Uint8Array): void
  close(): void
}

export interface LinkHandlers {
  onOpen(link: Link): void
  onData(data: Uint8Array): void
  /** Called once when the link fails to open or goes away on its own (not after `close()`). */
  onLost(reason: string | null): void
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** Opens a serial port or TCP connection to a flight controller. Returns a function that aborts / closes it. */
export function connectLink(config: Exclude<FcLinkConfig, { kind: 'none' }>, handlers: LinkHandlers): () => void {
  let done = false
  const lose = (reason: string | null): void => {
    if (done) return
    done = true
    handlers.onLost(reason)
  }

  if (config.kind === 'serial') {
    const port = new SerialPort({ path: config.path, baudRate: config.baudRate, autoOpen: false })
    const close = (): void => {
      done = true
      if (port.isOpen) port.close(() => undefined)
    }
    port.on('data', (d: Buffer) => !done && handlers.onData(d))
    port.on('error', (e) => {
      if (!port.isOpen) lose(errText(e))
    })
    port.on('close', () => lose(null))
    port.open((err) => {
      if (err) return lose(errText(err))
      if (done) return port.close(() => undefined)
      handlers.onOpen({ write: (d) => port.write(d), close })
    })
    return close
  }

  const sock = net.connect({ host: config.host, port: config.port })
  const close = (): void => {
    done = true
    sock.destroy()
  }
  sock.setNoDelay(true)
  sock.on('data', (d) => !done && handlers.onData(d as Buffer))
  sock.on('error', (e) => {
    sock.destroy()
    lose(errText(e))
  })
  sock.on('close', () => lose(null))
  sock.on('connect', () => handlers.onOpen({ write: (d) => sock.write(d), close }))
  return close
}
