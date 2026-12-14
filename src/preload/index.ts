import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { AdsbSimStatus } from '@shared/adsb'
import type { I2cDeviceConfig, I2cMemorySnapshot, I2cSimStatus, I2cTraceRecord } from '@shared/i2cDevices'
import type { MspDebugApi, SessionStatus, WireEntry } from '@shared/types'

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, value: T): void => cb(value)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: MspDebugApi = {
  listPorts: () => ipcRenderer.invoke('ports:list'),
  start: (config) => ipcRenderer.invoke('proxy:start', config),
  stop: () => ipcRenderer.invoke('proxy:stop'),
  getStatus: () => ipcRenderer.invoke('proxy:status'),
  inject: (req) => ipcRenderer.invoke('proxy:inject', req),
  onEntries: (cb) => subscribe<WireEntry[]>('proxy:entries', cb),
  onStatus: (cb) => subscribe<SessionStatus>('proxy:status', cb),
  pickDefinitions: () => ipcRenderer.invoke('defs:pick'),
  getCustomDefinitions: () => ipcRenderer.invoke('defs:get'),
  setCustomDefinitions: (defs) => ipcRenderer.invoke('defs:set', defs),
  saveFile: (defaultName, content) => ipcRenderer.invoke('file:save', defaultName, content),
  getMcp: () => ipcRenderer.invoke('mcp:get'),
  setMcp: (settings) => ipcRenderer.invoke('mcp:set', settings),
  debugStart: (fc) => ipcRenderer.invoke('dbglog:start', fc),
  debugStop: () => ipcRenderer.invoke('dbglog:stop'),
  debugStatus: () => ipcRenderer.invoke('dbglog:status'),
  debugSend: (bytes) => ipcRenderer.invoke('dbglog:send', bytes),
  onDebugEntries: (cb) => subscribe<WireEntry[]>('dbglog:entries', cb),
  onDebugStatus: (cb) => subscribe<SessionStatus>('dbglog:status', cb),
  adsbStart: (settings, vehicles) => ipcRenderer.invoke('adsb:start', settings, vehicles),
  adsbStop: () => ipcRenderer.invoke('adsb:stop'),
  adsbSetVehicles: (vehicles) => ipcRenderer.invoke('adsb:vehicles', vehicles),
  adsbResetPositions: () => ipcRenderer.invoke('adsb:reset'),
  adsbStatus: () => ipcRenderer.invoke('adsb:status'),
  onAdsbStatus: (cb) => subscribe<AdsbSimStatus>('adsb:status', cb),
  i2cStart: (settings, devices) => ipcRenderer.invoke('i2c:start', settings, devices),
  i2cStop: () => ipcRenderer.invoke('i2c:stop'),
  i2cSetDevices: (devices) => ipcRenderer.invoke('i2c:devices', devices),
  i2cSetTrace: (on) => ipcRenderer.invoke('i2c:trace', on),
  i2cSetListenOnly: (on) => ipcRenderer.invoke('i2c:listen', on),
  i2cHoldLines: (lines, durationUs) => ipcRenderer.invoke('i2c:hold', lines, durationUs),
  i2cReleaseHold: () => ipcRenderer.invoke('i2c:release'),
  i2cGetDevices: () => ipcRenderer.invoke('i2c:getDevices'),
  onI2cDevices: (cb) => subscribe<I2cDeviceConfig[]>('i2c:devicesChanged', cb),
  i2cWriteMemory: (id, offset, data) => ipcRenderer.invoke('i2c:write', id, offset, data),
  i2cStatus: () => ipcRenderer.invoke('i2c:status'),
  i2cMemory: () => ipcRenderer.invoke('i2c:memory'),
  onI2cStatus: (cb) => subscribe<I2cSimStatus>('i2c:status', cb),
  onI2cMemory: (cb) => subscribe<I2cMemorySnapshot>('i2c:memory', cb),
  onI2cTrace: (cb) => subscribe<I2cTraceRecord[]>('i2c:trace', cb)
}

contextBridge.exposeInMainWorld('mspDebug', api)
