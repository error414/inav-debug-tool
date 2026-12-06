// Makes the PC simulator of the bridge reachable over TCP, so the app can connect to it like to an ESP32:
//   node firmware/host/tcp-bridge.mjs [path-to-sim] [port]
// then pick "TCP 127.0.0.1:5770" in the I2C simulator screen.
import { spawn } from 'node:child_process'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const exe = process.argv[2] ?? join(here, '..', '.pio', 'build', 'sim', process.platform === 'win32' ? 'program.exe' : 'program')
const port = Number(process.argv[3] ?? 5770)

const server = net.createServer((socket) => {
  // One simulated bridge per connection, like a board that resets when its port is opened.
  const sim = spawn(exe, [], { stdio: ['pipe', 'pipe', 'inherit'] })
  socket.setNoDelay(true)
  socket.pipe(sim.stdin)
  sim.stdout.pipe(socket)
  socket.on('error', () => undefined)
  sim.stdin.on('error', () => undefined)
  socket.on('close', () => sim.kill())
  sim.on('exit', () => socket.destroy())
  sim.on('error', (e) => {
    console.error(`Cannot start ${exe}: ${e.message}`)
    socket.destroy()
  })
})
server.listen(port, '127.0.0.1', () => console.log(`I2C bridge simulator on tcp://127.0.0.1:${port} (${exe})`))
