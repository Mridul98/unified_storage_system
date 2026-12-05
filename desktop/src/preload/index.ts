import { contextBridge, ipcRenderer } from 'electron'

export interface UpdateInfo {
  current: string
  latest: string
  url: string
  available: boolean
  changes: { version: string; notes: string[] }[]
}

export type BackendState = 'starting' | 'ready' | 'crashed' | 'stopped'

export interface BackendInfo {
  url: string
  token: string
}

export interface ContextMenuItem {
  id: string
  label?: string
  type?: 'separator'
  enabled?: boolean
  checked?: boolean
}

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  minimizeToTray: boolean
}

const api = {
  getBackend: (): Promise<BackendInfo | null> => ipcRenderer.invoke('backend:get'),
  getBackendState: (): Promise<{ state: BackendState; detail: string }> =>
    ipcRenderer.invoke('backend:state'),
  restartBackend: (): Promise<{ state: BackendState; detail: string }> =>
    ipcRenderer.invoke('backend:restart'),
  onBackendState: (cb: (s: { state: BackendState; detail: string }) => void): (() => void) => {
    const listener = (_e: unknown, s: { state: BackendState; detail: string }): void => cb(s)
    ipcRenderer.on('backend-state', listener)
    return () => ipcRenderer.removeListener('backend-state', listener)
  },

  saveFile: (defaultName: string, data: ArrayBuffer): Promise<boolean> =>
    ipcRenderer.invoke('dialog:save', defaultName, data),
  chooseFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:choose-folder'),
  writeInto: (relPath: string, data: ArrayBuffer): Promise<string> =>
    ipcRenderer.invoke('file:write-into', relPath, data),
  openDownloadFolder: (): Promise<void> => ipcRenderer.invoke('file:open-download-folder'),
  contextMenu: (items: ContextMenuItem[]): Promise<string | null> =>
    ipcRenderer.invoke('menu:context', items),
  openDataFolder: (): Promise<string> => ipcRenderer.invoke('shell:open-data'),

  getSettings: (): Promise<Settings> => ipcRenderer.invoke('settings:get'),
  setSettings: (patch: Partial<Settings>): Promise<Settings> =>
    ipcRenderer.invoke('settings:set', patch),
  setTheme: (mode: 'system' | 'light' | 'dark'): Promise<Settings> =>
    ipcRenderer.invoke('theme:set', mode),

  checkForUpdate: (): Promise<{ ok: true; info: UpdateInfo } | { ok: false; error: string }> =>
    ipcRenderer.invoke('app:check-update'),
  appInfo: (): Promise<{ version: string; platform: string; electron: string; chrome: string }> =>
    ipcRenderer.invoke('app:info'),

  onMenu: (cb: (action: string) => void): (() => void) => {
    const listener = (_e: unknown, action: string): void => cb(action)
    ipcRenderer.on('menu', listener)
    return () => ipcRenderer.removeListener('menu', listener)
  }
}

export type UniDriveBridge = typeof api

contextBridge.exposeInMainWorld('ud', api)
