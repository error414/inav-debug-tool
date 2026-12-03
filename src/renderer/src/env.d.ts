/// <reference types="vite/client" />
import type { MspDebugApi } from '@shared/types'

declare global {
  interface Window {
    mspDebug: MspDebugApi
  }
}
