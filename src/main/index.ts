import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { join, basename } from 'node:path'
import { promises as fs } from 'node:fs'
import { SerialPort } from 'serialport'
import type { AdsbSimSettings, AdsbVehicleConfig } from '@shared/adsb'
import type { I2cHoldLines } from '@shared/i2cBridge'
import type { I2cDeviceConfig, I2cSimSettings } from '@shared/i2cDevices'
import { AdsbSimulator } from './adsbSim'
import { Capture } from './capture'
import { readCustomDefinitions, reloadDefs } from './definitions'
import { I2cSimulator } from './i2cSim'
import { McpHost } from './mcp'
import { ProxySession } from './proxy'
import type { CustomDefinitions, FcLinkConfig, InjectRequest, McpSettings, PortInfo, SessionConfig } from '@shared/types'

let win: BrowserWindow | null = null

const capture = new Capture()

const session = new ProxySession({
  entries: (entries) => {
    capture.add(entries)
    win?.webContents.send('proxy:entries', entries)
  },
  status: (status) => win?.webContents.send('proxy:status', status)
})

const customDefsPath = (): string => join(app.getPath('userData'), 'custom-definitions.json')

/** Session of the stand-alone debug log screen: flight controller link only, nothing is forwarded anywhere. */
const debugSession = new ProxySession({
  entries: (entries) => win?.webContents.send('dbglog:entries', entries),
  status: (status) => win?.webContents.send('dbglog:status', status)
})

const adsb = new AdsbSimulator((status) => win?.webContents.send('adsb:status', status))

const i2c = new I2cSimulator({
  status: (status) => win?.webContents.send('i2c:status', status),
  memory: (snapshot) => win?.webContents.send('i2c:memory', snapshot),
  trace: (records) => win?.webContents.send('i2c:trace', records),
  devices: (devices) => win?.webContents.send('i2c:devicesChanged', devices)
})

const mcp = new McpHost({ session, capture, i2c })
const mcpSettingsPath = (): string => join(app.getPath('userData'), 'mcp.json')

async function applyMcp(settings: McpSettings, persist: boolean): Promise<ReturnType<McpHost['status']>> {
  const status = await mcp.apply(settings)
  if (persist) await fs.writeFile(mcpSettingsPath(), JSON.stringify(settings), 'utf8')
  return status
}

/** Restores the MCP server the way the user left it. */
async function restoreMcp(): Promise<void> {
  try {
    const saved = JSON.parse(await fs.readFile(mcpSettingsPath(), 'utf8')) as Partial<McpSettings>
    await applyMcp({ ...mcp.status().settings, ...saved }, false)
  } catch {
    // never configured: the server stays off
  }
}

function registerIpc(): void {
  ipcMain.handle('ports:list', async (): Promise<PortInfo[]> => {
    const ports = await SerialPort.list()
    return ports.map((p) => {
      const friendly = (p as { friendlyName?: string }).friendlyName
      const extra = friendly && friendly !== p.path ? friendly : p.manufacturer
      return { path: p.path, label: extra ? `${p.path} - ${extra}` : p.path }
    })
  })
  ipcMain.handle('proxy:start', (_e, config: SessionConfig) => session.start(config))
  ipcMain.handle('proxy:stop', () => session.stop())
  ipcMain.handle('proxy:status', () => session.status())
  ipcMain.handle('proxy:inject', (_e, req: InjectRequest) => session.inject(req))

  ipcMain.handle('defs:pick', async (): Promise<CustomDefinitions | null> => {
    if (!win) return null
    const res = await dialog.showOpenDialog(win, {
      title: 'Load MSP message definitions',
      properties: ['openFile'],
      filters: [
        { name: 'JSON', extensions: ['json'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    if (res.canceled || !res.filePaths[0]) return null
    return { fileName: basename(res.filePaths[0]), text: await fs.readFile(res.filePaths[0], 'utf8') }
  })
  ipcMain.handle('defs:get', () => readCustomDefinitions(customDefsPath()))
  ipcMain.handle('defs:set', async (_e, defs: CustomDefinitions | null) => {
    if (defs) await fs.writeFile(customDefsPath(), JSON.stringify(defs), 'utf8')
    else await fs.rm(customDefsPath(), { force: true })
    await reloadDefs(customDefsPath())
  })

  ipcMain.handle('mcp:get', () => mcp.status())
  ipcMain.handle('mcp:set', (_e, settings: McpSettings) => applyMcp(settings, true))

  ipcMain.handle('dbglog:start', (_e, fc: FcLinkConfig) => debugSession.start({ fc, net: null, dropClientOnFcLoss: false }))
  ipcMain.handle('dbglog:stop', () => debugSession.stop())
  ipcMain.handle('dbglog:status', () => debugSession.status())
  ipcMain.handle('dbglog:send', (_e, bytes: Uint8Array) => debugSession.inject({ target: 'fc', bytes, swallowReply: false }))

  ipcMain.handle('adsb:start', (_e, settings: AdsbSimSettings, vehicles: AdsbVehicleConfig[]) => adsb.start(settings, vehicles))
  ipcMain.handle('adsb:stop', () => adsb.stop())
  ipcMain.handle('adsb:vehicles', (_e, vehicles: AdsbVehicleConfig[]) => adsb.setVehicles(vehicles))
  ipcMain.handle('adsb:reset', () => adsb.resetPositions())
  ipcMain.handle('adsb:status', () => adsb.status())

  ipcMain.handle('i2c:start', (_e, settings: I2cSimSettings, devices: I2cDeviceConfig[]) => i2c.start(settings, devices))
  ipcMain.handle('i2c:stop', () => i2c.stop())
  ipcMain.handle('i2c:devices', (_e, devices: I2cDeviceConfig[]) => i2c.setDevices(devices))
  ipcMain.handle('i2c:trace', (_e, on: boolean) => i2c.setTrace(on))
  ipcMain.handle('i2c:listen', (_e, on: boolean) => i2c.setListenOnly(on))
  const attempt = async (run: () => Promise<unknown>): Promise<{ ok: boolean; error?: string }> => {
    try {
      await run()
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  ipcMain.handle('i2c:hold', (_e, lines: I2cHoldLines, durationUs: number) => attempt(() => i2c.holdLines(lines, durationUs)))
  ipcMain.handle('i2c:release', () => attempt(() => i2c.releaseHold()))
  ipcMain.handle('i2c:getDevices', () => i2c.devices())
  ipcMain.handle('i2c:write', async (_e, id: string, offset: number, data: Uint8Array) => {
    try {
      await i2c.writeMemory(id, offset, data)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
  ipcMain.handle('i2c:status', () => i2c.status())
  ipcMain.handle('i2c:memory', () => i2c.memory())

  ipcMain.handle('file:save', async (_e, defaultName: string, content: string): Promise<boolean> => {
    if (!win) return false
    const res = await dialog.showSaveDialog(win, { defaultPath: defaultName })
    if (res.canceled || !res.filePath) return false
    await fs.writeFile(res.filePath, content, 'utf8')
    return true
  })
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1560,
    height: 940,
    minWidth: 1000,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#111318',
    title: 'INAV Debug Tool',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win?.show())
  win.on('closed', () => {
    win = null
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) void win.loadURL(devUrl)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))

  // Development hooks for automated smoke tests:
  //   MSP_DEBUG_AUTOSTART=<SessionConfig JSON>  starts a session right away
  //   MSP_DEBUG_SHOT=<file.png>                 saves a screenshot and quits
  //   MSP_DEBUG_SHOT_JS=<script>                runs in the page before the screenshot
  const autostart = process.env['MSP_DEBUG_AUTOSTART']
  const shot = process.env['MSP_DEBUG_SHOT']
  if (autostart || shot) {
    win.webContents.once('did-finish-load', () => {
      if (autostart) void session.start(JSON.parse(autostart) as SessionConfig).catch((e) => console.error(e))
      if (!shot) return
      const delay = Number(process.env['MSP_DEBUG_SHOT_DELAY'] ?? 2500)
      setTimeout(async () => {
        if (!win) return
        const js = process.env['MSP_DEBUG_SHOT_JS']
        if (js) {
          const result: unknown = await win.webContents.executeJavaScript(js, true).catch((e) => String(e))
          console.log('SHOT_JS_RESULT', JSON.stringify(result))
          await new Promise((r) => setTimeout(r, 700))
        }
        const image = await win.webContents.capturePage()
        await fs.writeFile(shot, image.toPNG())
        app.quit()
      }, delay)
    })
  }
}

void app.whenReady().then(async () => {
  registerIpc()
  await reloadDefs(customDefsPath())
  await restoreMcp()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  adsb.stop()
  i2c.stop()
  void Promise.all([session.stop(), debugSession.stop(), mcp.stop()]).finally(() => app.quit())
})
