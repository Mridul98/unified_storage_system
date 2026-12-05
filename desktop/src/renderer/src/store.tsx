import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction
} from 'react'
import { Api } from './api'
import type { Usage } from './types'

export type ViewId = 'files' | 'storage' | 'accounts' | 'settings'
export type BackendState = 'starting' | 'ready' | 'crashed' | 'stopped'

export interface Toast {
  id: number
  msg: string
  err: boolean
}

export interface JobBanner {
  text: string
  jobId: string | null
}

export interface UpdateNotice {
  current: string
  latest: string
  url: string
  changes: { version: string; notes: string[] }[]
}

export interface UploadItem {
  id: number
  name: string
  kind?: 'upload' | 'download'
  loaded: number
  total: number
  /** Bytes already stored on the drives; set once the file has reached the engine. */
  stored?: number
  storedTotal?: number
  /** Waiting its turn: listed up front, started once the ones before it finish. */
  queued?: boolean
  error?: string
  done?: boolean
}

interface Store {
  api: Api | null
  backend: { state: BackendState; detail: string }
  restartBackend: () => Promise<void>
  view: ViewId
  go: (v: ViewId) => void
  /** Switch to Files at a specific folder. */
  openFolder: (path: string) => void
  filesTarget: { path: string; nonce: number } | null
  toasts: Toast[]
  toast: (msg: string, err?: boolean) => void
  dismissToast: (id: number) => void
  job: JobBanner | null
  setJob: (j: JobBanner | null) => void
  /** Upload queue lives here so progress survives switching tabs. */
  uploads: UploadItem[]
  setUploads: Dispatch<SetStateAction<UploadItem[]>>
  /** A newer release than the one installed, if the person hasn't dismissed it. */
  update: UpdateNotice | null
  dismissUpdate: () => void
  /** Ask GitHub now. Resolves with a short message for the person. */
  checkUpdate: () => Promise<string>
  usage: Usage | null
  refreshUsage: () => Promise<void>
  /** Views register handlers for native-menu actions (files:upload, …). */
  bindMenuAction: (action: string, cb: () => void) => () => void
}

const Ctx = createContext<Store | null>(null)

let toastSeq = 1

export function StoreProvider({ children }: { children: ReactNode }): ReactNode {
  const [api, setApi] = useState<Api | null>(null)
  const [backend, setBackend] = useState<{ state: BackendState; detail: string }>({
    state: 'starting',
    detail: ''
  })
  const [view, setView] = useState<ViewId>('files')
  const [filesTarget, setFilesTarget] = useState<{ path: string; nonce: number } | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [job, setJob] = useState<JobBanner | null>(null)
  const [uploads, setUploads] = useState<UploadItem[]>([])
  const [usage, setUsage] = useState<Usage | null>(null)
  const [update, setUpdate] = useState<UpdateNotice | null>(null)
  const menuHandlers = useRef(new Map<string, () => void>())

  const toast = useCallback((msg: string, err = false) => {
    const id = toastSeq++
    setToasts((t) => [...t.slice(-4), { id, msg, err }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), err ? 7000 : 4000)
  }, [])

  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id))
  }, [])

  useEffect(() => {
    const apply = (s: { state: BackendState; detail: string }): void => {
      setBackend(s)
      if (s.state === 'ready') {
        void window.ud.getBackend().then((info) => {
          if (info) setApi(new Api(info.url, info.token))
        })
      } else {
        setApi(null)
      }
    }
    void window.ud.getBackendState().then(apply)
    const off = window.ud.onBackendState(apply)
    return off
  }, [])

  const checkUpdate = useCallback(async (): Promise<string> => {
    const r = await window.ud.checkForUpdate()
    if (!r.ok) return `Couldn't check for updates (${r.error}).`
    let dismissed: string | null = null
    try {
      dismissed = localStorage.getItem('ud-dismissed-update')
    } catch {
      /* no storage: the banner simply shows again */
    }
    if (r.info.available) {
      setUpdate(dismissed === r.info.latest ? null : r.info)
      return `UniDrive ${r.info.latest} is available (you have ${r.info.current}).`
    }
    setUpdate(null)
    return `You're up to date (${r.info.current}).`
  }, [])

  const dismissUpdate = useCallback(() => {
    setUpdate((u) => {
      if (u) {
        try {
          localStorage.setItem('ud-dismissed-update', u.latest)
        } catch {
          /* ignore */
        }
      }
      return null
    })
  }, [])

  // Look for a new version shortly after start, then once a day.
  useEffect(() => {
    const first = window.setTimeout(() => void checkUpdate(), 8000)
    const daily = window.setInterval(() => void checkUpdate(), 24 * 60 * 60 * 1000)
    return () => {
      window.clearTimeout(first)
      window.clearInterval(daily)
    }
  }, [checkUpdate])

  const refreshUsage = useCallback(async () => {
    if (!api) return
    try {
      setUsage(await api.usage())
    } catch {
      /* the views report their own errors */
    }
  }, [api])

  useEffect(() => {
    void refreshUsage()
  }, [refreshUsage])

  useEffect(() => {
    const off = window.ud.onMenu((action) => {
      if (action.startsWith('nav:')) {
        setView(action.slice(4) as ViewId)
        return
      }
      const cb = menuHandlers.current.get(action)
      if (cb) {
        setView('files')
        cb()
      }
    })
    return off
  }, [])

  const bindMenuAction = useCallback((action: string, cb: () => void) => {
    menuHandlers.current.set(action, cb)
    return () => {
      if (menuHandlers.current.get(action) === cb) menuHandlers.current.delete(action)
    }
  }, [])

  const openFolder = useCallback((path: string) => {
    setFilesTarget({ path, nonce: Date.now() })
    setView('files')
  }, [])

  const restartBackend = useCallback(async () => {
    setBackend({ state: 'starting', detail: '' })
    await window.ud.restartBackend()
  }, [])

  const value = useMemo<Store>(
    () => ({
      api,
      backend,
      restartBackend,
      view,
      go: setView,
      openFolder,
      filesTarget,
      toasts,
      toast,
      dismissToast,
      job,
      setJob,
      uploads,
      setUploads,
      update,
      dismissUpdate,
      checkUpdate,
      usage,
      refreshUsage,
      bindMenuAction
    }),
    [
      api,
      backend,
      restartBackend,
      view,
      openFolder,
      filesTarget,
      toasts,
      toast,
      dismissToast,
      job,
      uploads,
      update,
      dismissUpdate,
      checkUpdate,
      usage,
      refreshUsage,
      bindMenuAction
    ]
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useStore(): Store {
  const s = useContext(Ctx)
  if (!s) throw new Error('useStore outside provider')
  return s
}
