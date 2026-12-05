import {
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode
} from 'react'
import { Api, ApiError, pollJob } from '../api'
import { useStore, type UploadItem } from '../store'
import type { DriveInfo, Entry } from '../types'
import { fmtBytes, fmtDate, joinPath, parentOf, sortEntries } from '../util'
import { EmptyState, Icon, Logo, Modal, Spinner, catDot } from '../ui'

type ModalState =
  | null
  | { kind: 'mkdir' }
  | { kind: 'rename'; entry: Entry }
  | { kind: 'move'; entry: Entry }
  | { kind: 'delete'; entry: Entry }
  | { kind: 'bulkDelete'; entries: Entry[] }
  | { kind: 'bulkMove'; entries: Entry[] }
  | { kind: 'locations'; entry: Entry }

let uploadSeq = 1

/** A file to upload, with the folder (relative to where it was dropped) it sits in. */
type Picked = { file: File; dir: string }

/** Everything found in a drop: files with their folders, plus every folder (even empty ones). */
type Dropped = { files: Picked[]; dirs: string[] }

const readBatch = (r: FileSystemDirectoryReader): Promise<FileSystemEntry[]> =>
  new Promise((res, rej) => r.readEntries(res, rej))

async function walkEntry(entry: FileSystemEntry, dir: string, out: Dropped): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((res, rej) =>
      (entry as FileSystemFileEntry).file(res, rej)
    )
    out.files.push({ file, dir })
    return
  }
  const sub = dir ? `${dir}/${entry.name}` : entry.name
  out.dirs.push(sub)
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  // readEntries returns at most ~100 items per call: keep asking until it is empty.
  for (;;) {
    const batch = await readBatch(reader)
    if (batch.length === 0) break
    for (const child of batch) await walkEntry(child, sub, out)
  }
}

/** Turn a drop into files and folders. Must start synchronously inside the drop handler. */
async function collectDropped(dt: DataTransfer): Promise<Dropped> {
  const out: Dropped = { files: [], dirs: [] }
  const entries = Array.from(dt.items)
    .map((i) => (i.kind === 'file' ? i.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => e !== null)
  if (entries.length === 0) {
    for (const file of Array.from(dt.files)) out.files.push({ file, dir: '' })
    return out
  }
  for (const e of entries) await walkEntry(e, '', out)
  return out
}

export function FilesView(): ReactNode {
  const store = useStore()
  const { api, toast, setJob, refreshUsage, filesTarget, bindMenuAction, setUploads } = store
  const [cwd, setCwd] = useState('/')
  const [entries, setEntries] = useState<Entry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [anchor, setAnchor] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Entry[] | null>(null)
  const [searching, setSearching] = useState(false)
  const [tick, setTick] = useState(0) // bumped after changes so open search results refresh
  // A single picked row is "the selection" for keyboard shortcuts; several are a bulk selection.
  const selected = picked.length === 1 ? picked[0] : null
  const setSelected = useCallback((p: string | null) => {
    setPicked(p ? [p] : [])
    setAnchor(p)
  }, [])
  const [accounts, setAccounts] = useState<DriveInfo[]>([])
  const [targets, setTargets] = useState<string[]>([])
  const [showTargets, setShowTargets] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [modal, setModal] = useState<ModalState>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)

  const reload = useCallback(
    async (path: string) => {
      if (!api) return
      setLoading(true)
      setError(null)
      setTick((t) => t + 1)
      try {
        const r = await api.ls(path)
        setEntries(sortEntries(r.entries))
        setSelected(null)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setLoading(false)
      }
    },
    [api]
  )

  useEffect(() => {
    void reload(cwd)
  }, [cwd, reload])

  /* Search the whole drive by name as the person types. */
  useEffect(() => {
    const q = query.trim()
    if (!api || !q) {
      setResults(null)
      setSearching(false)
      return
    }
    setSearching(true)
    let live = true
    const timer = window.setTimeout(() => {
      api
        .search(q)
        .then((r) => {
          if (live) setResults(sortEntries(r.entries))
        })
        .catch((e) => {
          if (live) toast(e instanceof Error ? e.message : 'Search failed', true)
        })
        .finally(() => {
          if (live) setSearching(false)
        })
    }, 250)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [api, query, tick, toast])

  const rows = query.trim() ? (results ?? []) : entries

  useEffect(() => {
    if (!api) return
    void api.accounts().then((r) => setAccounts(r.accounts)).catch(() => undefined)
  }, [api])

  /* Pick up changes other computers made: the engine syncs in the background, so quietly
     redraw the list now and then (no spinner, no lost selection) and when the window
     regains focus. */
  useEffect(() => {
    if (!api) return
    const quiet = async (): Promise<void> => {
      if (document.hidden || modal) return
      try {
        const r = await api.ls(cwd)
        const next = sortEntries(r.entries)
        setEntries((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
        void refreshUsage()
      } catch {
        /* the next manual refresh reports problems */
      }
    }
    const timer = window.setInterval(() => void quiet(), 20000)
    window.addEventListener('focus', quiet)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', quiet)
    }
  }, [api, cwd, modal, refreshUsage])

  useEffect(() => {
    if (filesTarget) setCwd(filesTarget.path)
  }, [filesTarget])

  /* ------------------------------------------------------------ uploads */

  const uploadFiles = useCallback(
    async (picked: Picked[], dirs: string[] = []) => {
      if (!api || (picked.length === 0 && dirs.length === 0)) return
      // List everything in the transfers panel straight away; each starts when its turn comes.
      const jobs = picked.map((p) => ({ ...p, id: uploadSeq++ }))
      setUploads((u) => [
        ...u,
        ...jobs.map(({ file, dir, id }) => ({
          id,
          name: dir ? `${dir}/${file.name}` : file.name,
          loaded: 0,
          total: file.size,
          queued: true
        }))
      ])
      // Recreate dropped folders first (parents before children). One that already exists is fine.
      const wanted = new Set<string>(dirs)
      for (const p of picked) {
        const parts = p.dir ? p.dir.split('/') : []
        for (let i = 1; i <= parts.length; i++) wanted.add(parts.slice(0, i).join('/'))
      }
      const failedDirs = new Set<string>()
      for (const d of Array.from(wanted).sort((a, b) => a.split('/').length - b.split('/').length)) {
        try {
          await api.mkdir(joinPath(cwd, d))
        } catch (e) {
          if (!(e instanceof ApiError && /already exists/i.test(e.message))) {
            failedDirs.add(d)
            toast(`Couldn't create folder "${d}": ${e instanceof Error ? e.message : String(e)}`, true)
          }
        }
      }
      for (const { file: f, dir: sub, id } of jobs) {
        const patch = (p: Partial<UploadItem>): void =>
          setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...p } : x)))
        if ([...failedDirs].some((d) => sub === d || sub.startsWith(d + '/'))) {
          patch({ queued: false, error: `Skipped: couldn't create its folder "${sub}"`, done: true })
          continue
        }
        const target = sub ? joinPath(cwd, sub) : cwd
        patch({ queued: false })
        const explain = (e: unknown): string => {
          const msg = e instanceof Error ? e.message : String(e)
          return `Couldn't upload "${f.name}" (${fmtBytes(f.size)}) to ${target}: ${msg}`
        }
        const onStored = (stored: number, storedTotal: number): void => patch({ stored, storedTotal })
        try {
          await api.upload(f, target, targets, false, (loaded, total) => patch({ loaded, total }), undefined, onStored)
          patch({ done: true })
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e)
          if (e instanceof ApiError && /already exists/i.test(msg)) {
            if (window.confirm(`"${f.name}" already exists here. Replace it?`)) {
              try {
                await api.upload(f, target, targets, true, (loaded, total) => patch({ loaded, total }), undefined, onStored)
                patch({ done: true })
              } catch (e2) {
                patch({ error: explain(e2), done: true })
              }
            } else {
              patch({ error: 'Skipped (already exists)', done: true })
            }
          } else {
            patch({ error: explain(e), done: true })
          }
        }
      }
      setTimeout(() => {
        setUploads((u) => (u.every((x) => x.done) ? [] : u))
      }, 2500)
      void reload(cwd)
      void refreshUsage()
    },
    [api, cwd, targets, reload, refreshUsage, setUploads, toast]
  )

  /** Refresh = pick up other computers' changes from the drives, then reload the list. */
  const syncNow = useCallback(async () => {
    if (!api) return
    setJob({ text: 'Checking your drives for changes from other computers…', jobId: null })
    try {
      const job = await api.sync()
      const done = await pollJob(api, job.id, (m) => setJob({ text: m, jobId: null }))
      if (done.status !== 'done') toast(done.message || 'Could not check for changes.', true)
      else {
        const r = done.result as { unreadable?: number; unreachable?: string[] } | null
        if (r?.unreadable)
          toast(
            `${r.unreadable} stored piece(s) can't be read with this computer's key. ` +
              'Run "unidrive key import" with the key from the other computer.',
            true
          )
        else if (r?.unreachable?.length)
          toast(`Couldn't read: ${r.unreachable.join(', ')}. Their files were left as they were.`, true)
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not check for changes.', true)
    } finally {
      setJob(null)
      void reload(cwd)
      void refreshUsage()
    }
  }, [api, cwd, reload, refreshUsage, setJob, toast])

  /* ----------------------------------------------------------- download */

  /**
   * Fetch one file from the drives, showing it in the transfers panel with real progress.
   * The caller saves the file, then calls `finish()` so the panel shows it as saved.
   */
  const fetchTracked = useCallback(
    async (
      entry: Entry,
      queuedId?: number
    ): Promise<{ name: string; data: ArrayBuffer; finish: () => void }> => {
      if (!api) throw new Error('Not connected to the engine.')
      const id = queuedId ?? uploadSeq++
      if (queuedId === undefined)
        setUploads((u) => [
          ...u,
          { id, kind: 'download', name: entry.name, loaded: 0, total: entry.size }
        ])
      const patch = (p: Partial<UploadItem>): void =>
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, ...p } : x)))
      const clearSoon = (): void => {
        window.setTimeout(() => setUploads((u) => (u.every((x) => x.done) ? [] : u)), 4000)
      }
      try {
        patch({ queued: false })
        const got = await api.download(entry.path, (stored, storedTotal) =>
          patch({ stored, storedTotal })
        )
        patch({ loaded: Math.max(entry.size, 1) })
        return {
          ...got,
          finish: () => {
            patch({ done: true })
            clearSoon()
          }
        }
      } catch (e) {
        patch({
          error: `Couldn't download "${entry.name}": ${e instanceof Error ? e.message : String(e)}`,
          done: true
        })
        clearSoon()
        throw e
      }
    },
    [api, setUploads]
  )

  const download = useCallback(
    async (entry: Entry) => {
      if (!api) return
      try {
        const { name, data, finish } = await fetchTracked(entry)
        const saved = await window.ud.saveFile(name, data)
        finish()
        toast(saved ? `Saved ${name}` : 'Download cancelled')
      } catch (e) {
        toast(e instanceof Error ? e.message : 'Download failed', true)
      }
    },
    [api, toast, fetchTracked]
  )

  /** Save several files and/or whole folders into one folder the person picks once. */
  const downloadMany = useCallback(
    async (items: Entry[]) => {
      if (!api) return
      const folder = await window.ud.chooseFolder()
      if (!folder) return
      const files: { entry: Entry; rel: string }[] = []
      const failed: string[] = []
      try {
        setJob({ text: 'Listing the files to download…', jobId: null })
        const walk = async (e: Entry, prefix: string): Promise<void> => {
          if (!e.is_dir) {
            files.push({ entry: e, rel: prefix + e.name })
            return
          }
          const r = await api.ls(e.path)
          for (const c of r.entries) await walk(c, prefix + e.name + '/')
        }
        for (const it of items) await walk(it, '')
        if (files.length > 200 && !window.confirm(`Download ${files.length} files?`)) return
        // Show every file in the transfers panel now; they download one after another.
        const ids = files.map(() => uploadSeq++)
        setUploads((u) => [
          ...u,
          ...files.map(({ entry }, i) => ({
            id: ids[i],
            kind: 'download' as const,
            name: entry.name,
            loaded: 0,
            total: entry.size,
            queued: true
          }))
        ])
        let done = 0
        for (const [i, { entry, rel }] of files.entries()) {
          setJob({
            text: `Downloading ${done + 1} of ${files.length}: ${entry.name}`,
            jobId: null
          })
          try {
            const { data, finish } = await fetchTracked(entry, ids[i])
            await window.ud.writeInto(rel, data)
            finish()
            done += 1
          } catch (e) {
            failed.push(`${entry.name} (${e instanceof Error ? e.message : 'failed'})`)
          }
        }
        if (failed.length)
          toast(
            `Saved ${done} of ${files.length} files. Could not download: ${failed.join('; ')}`,
            true
          )
        else toast(`Saved ${done} file${done === 1 ? '' : 's'}`)
        if (done > 0) void window.ud.openDownloadFolder()
      } catch (e) {
        toast(e instanceof Error ? e.message : 'Download failed', true)
      } finally {
        setJob(null)
      }
    },
    [api, setJob, toast, fetchTracked]
  )

  const open = useCallback(
    (entry: Entry) => {
      if (entry.is_dir) {
        setQuery('')
        setCwd(entry.path)
      } else void download(entry)
    },
    [download]
  )

  /* ------------------------------------------------------ context menus */

  const rowMenu = useCallback(
    async (entry: Entry) => {
      const items = [
        { id: 'open', label: entry.is_dir ? 'Open' : 'Download' },
        ...(entry.is_dir ? [{ id: 'downloadFolder', label: 'Download folder…' }] : []),
        ...(query.trim() ? [{ id: 'reveal', label: 'Show in folder' }] : []),
        { id: 'rename', label: 'Rename…' },
        { id: 'move', label: 'Move to…' },
        ...(entry.is_dir ? [] : [{ id: 'locations', label: 'Save to… (copies)' }]),
        { id: 'sep', type: 'separator' as const },
        { id: 'delete', label: 'Delete' }
      ]
      const clicked = await window.ud.contextMenu(items)
      if (clicked === 'open') open(entry)
      else if (clicked === 'downloadFolder') void downloadMany([entry])
      else if (clicked === 'reveal') {
        setQuery('')
        setCwd(parentOf(entry.path))
        setSelected(entry.path)
      } else if (clicked === 'rename') setModal({ kind: 'rename', entry })
      else if (clicked === 'move') setModal({ kind: 'move', entry })
      else if (clicked === 'locations') setModal({ kind: 'locations', entry })
      else if (clicked === 'delete') setModal({ kind: 'delete', entry })
    },
    [open, query, setSelected, downloadMany]
  )

  const bulkMenu = useCallback(
    async (items: Entry[]) => {
      const clicked = await window.ud.contextMenu([
        { id: 'download', label: `Download ${items.length} items…` },
        { id: 'move', label: `Move ${items.length} items to…` },
        { id: 'sep', type: 'separator' as const },
        { id: 'delete', label: `Delete ${items.length} items` }
      ])
      if (clicked === 'download') void downloadMany(items)
      else if (clicked === 'move') setModal({ kind: 'bulkMove', entries: items })
      else if (clicked === 'delete') setModal({ kind: 'bulkDelete', entries: items })
    },
    [downloadMany]
  )

  const blankMenu = useCallback(async () => {
    const clicked = await window.ud.contextMenu([
      { id: 'upload', label: 'Upload…' },
      { id: 'mkdir', label: 'New folder…' },
      { id: 'sep', type: 'separator' },
      { id: 'refresh', label: 'Refresh' }
    ])
    if (clicked === 'upload') inputRef.current?.click()
    else if (clicked === 'mkdir') setModal({ kind: 'mkdir' })
    else if (clicked === 'refresh') void reload(cwd)
  }, [reload, cwd])

  /* --------------------------------------------------------- menu binds */

  useEffect(() => {
    const offs = [
      bindMenuAction('files:upload', () => inputRef.current?.click()),
      bindMenuAction('files:new-folder', () => setModal({ kind: 'mkdir' })),
      bindMenuAction('files:refresh', () => void syncNow())
    ]
    return () => offs.forEach((f) => f())
  }, [bindMenuAction, syncNow])

  /* ------------------------------------------------------------ keyboard */

  useEffect(() => {
    const h = (e: KeyboardEvent): void => {
      if (modal) return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return
      const sel = rows.find((x) => x.path === selected)
      const bulk = rows.filter((x) => picked.includes(x.path))
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setPicked(rows.map((x) => x.path))
      } else if (e.key === 'Escape' && (picked.length > 0 || query)) {
        setSelected(null)
        setQuery('')
      } else if (bulk.length > 1 && e.key === 'Delete') {
        e.preventDefault()
        setModal({ kind: 'bulkDelete', entries: bulk })
      } else if (e.key === 'F5') {
        e.preventDefault()
        void syncNow()
      } else if (sel && e.key === 'Enter') {
        e.preventDefault()
        open(sel)
      } else if (sel && e.key === 'F2') {
        e.preventDefault()
        setModal({ kind: 'rename', entry: sel })
      } else if (sel && e.key === 'Delete') {
        e.preventDefault()
        setModal({ kind: 'delete', entry: sel })
      } else if (e.key === 'Backspace') {
        e.preventDefault()
        if (cwd !== '/') setCwd(parentOf(cwd))
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [rows, picked, query, selected, cwd, modal, open, syncNow, setSelected])

  /* ---------------------------------------------------------------- dnd */

  const onDragEnter = (e: ReactDragEvent): void => {
    if (!e.dataTransfer.types.includes('Files')) return
    dragDepth.current++
    setDragging(true)
  }
  const onDragLeave = (): void => {
    dragDepth.current--
    if (dragDepth.current <= 0) setDragging(false)
  }
  const onDrop = (e: ReactDragEvent): void => {
    e.preventDefault()
    dragDepth.current = 0
    setDragging(false)
    const dt = e.dataTransfer
    // Folders are only readable while the drop event is being handled, so start right away.
    void collectDropped(dt)
      .then((d) => uploadFiles(d.files, d.dirs))
      .catch((err) =>
        toast(`Couldn't read what you dropped: ${err instanceof Error ? err.message : String(err)}`, true)
      )
  }

  /* ----------------------------------------------------------- selection */

  const toggleRow = (e: Entry): void => {
    setPicked((cur) => (cur.includes(e.path) ? cur.filter((p) => p !== e.path) : [...cur, e.path]))
    setAnchor(e.path)
  }

  /** Click = select just this row; Ctrl/Cmd+click toggles; Shift+click selects a range. */
  const clickRow = (e: Entry, ev: ReactMouseEvent): void => {
    if (ev.metaKey || ev.ctrlKey) {
      toggleRow(e)
    } else if (ev.shiftKey && anchor) {
      const a = rows.findIndex((x) => x.path === anchor)
      const b = rows.findIndex((x) => x.path === e.path)
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a]
        setPicked(rows.slice(lo, hi + 1).map((x) => x.path))
        return
      }
      setSelected(e.path)
    } else {
      setSelected(e.path)
    }
  }

  /* -------------------------------------------------------------- render */

  const crumbs = cwd === '/' ? [''] : cwd.split('/')
  const enabledAccounts = accounts.filter((a) => a.enabled && a.status === 'ok')

  return (
    <div
      className="view files-view"
      onDragEnter={onDragEnter}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          void uploadFiles(files.map((file) => ({ file, dir: '' })))
        }}
      />

      <div className="toolbar">
        <nav className="breadcrumbs" aria-label="Path">
          {crumbs.map((c, i) => {
            const path = i === 0 ? '/' : '/' + crumbs.slice(1, i + 1).filter(Boolean).join('/')
            const label = i === 0 ? 'My drive' : c
            return (
              <span key={i}>
                {i > 0 && <span className="crumb-sep">›</span>}
                <button
                  className={`crumb${i === crumbs.length - 1 ? ' current' : ''}`}
                  onClick={() => setCwd(path)}
                >
                  {label}
                </button>
              </span>
            )
          })}
        </nav>
        <div className="search-box">
          <Icon name="search" size={14} />
          <input
            className="search-input"
            value={query}
            placeholder="Search all files…"
            aria-label="Search all files"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
          />
          {query && (
            <button className="icon-btn" aria-label="Clear search" onClick={() => setQuery('')}>
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
        <div className="toolbar-actions">
          <div className="save-to">
            <button
              className="btn"
              onClick={() => setShowTargets((v) => !v)}
              title="Choose which accounts new uploads go to"
            >
              <Icon name="layers" size={14} />
              {targets.length === 0 ? 'Save to: Auto' : `Save to: ${targets.length}`}
            </button>
            {showTargets && (
              <div className="popover" onMouseLeave={() => setShowTargets(false)}>
                <label className="pop-row">
                  <input type="checkbox" checked={targets.length === 0} onChange={() => setTargets([])} />
                  <span>Automatic (most free space)</span>
                </label>
                <div className="pop-sep" />
                {enabledAccounts.length === 0 && <div className="pop-empty">No connected accounts</div>}
                {enabledAccounts.map((a) => (
                  <label className="pop-row" key={a.id}>
                    <input
                      type="checkbox"
                      checked={targets.includes(a.id)}
                      onChange={(e) =>
                        setTargets((t) => (e.target.checked ? [...t, a.id] : t.filter((x) => x !== a.id)))
                      }
                    />
                    <span>{a.label}</span>
                  </label>
                ))}
                {targets.length > 1 && <p className="pop-note">A full copy is kept on each ticked account.</p>}
              </div>
            )}
          </div>
          <button className="btn" onClick={() => setModal({ kind: 'mkdir' })}>
            <Icon name="plus" size={14} /> New folder
          </button>
          <button className="btn" onClick={() => void syncNow()} title="Refresh and check for changes from other computers (F5)">
            <Icon name="refresh" size={14} />
          </button>
          <button className="btn primary" onClick={() => inputRef.current?.click()}>
            <Icon name="upload" size={14} /> Upload
          </button>
        </div>
      </div>

      {error ? (
        <div className="view-error">
          <Icon name="warning" size={18} /> {error}
        </div>
      ) : loading ? (
        <div className="view-loading">
          <Spinner /> Loading…
        </div>
      ) : query.trim() && rows.length === 0 ? (
        searching ? (
          <div className="view-loading">
            <Spinner /> Searching…
          </div>
        ) : (
          <EmptyState icon="search" title="Nothing found" hint={<>No file or folder name contains “{query.trim()}”.</>} />
        )
      ) : rows.length === 0 ? (
        <EmptyState
          icon="files"
          title="This folder is empty"
          hint={
            <>
              Drop files anywhere in this window, or press <b>Upload</b>.
            </>
          }
        />
      ) : (
        <>
        {query.trim() && (
          <div className="search-note">
            {rows.length} result{rows.length === 1 ? '' : 's'} for “{query.trim()}” in the whole drive
            {rows.length >= 200 ? ' (showing the first 200)' : ''}
          </div>
        )}
        {picked.length > 1 && (
          <div className="bulk-bar" role="toolbar" aria-label="Selected items">
            <b>{picked.length} selected</b>
            <button
              className="btn"
              onClick={() => void downloadMany(rows.filter((x) => picked.includes(x.path)))}
            >
              <Icon name="download" size={14} /> Download
            </button>
            <button
              className="btn"
              onClick={() => setModal({ kind: 'bulkMove', entries: rows.filter((x) => picked.includes(x.path)) })}
            >
              <Icon name="move" size={14} /> Move to…
            </button>
            <button
              className="btn danger"
              onClick={() => setModal({ kind: 'bulkDelete', entries: rows.filter((x) => picked.includes(x.path)) })}
            >
              <Icon name="trash" size={14} /> Delete
            </button>
            <button className="btn" onClick={() => setSelected(null)}>
              Clear
            </button>
          </div>
        )}
        <table
          className="file-table"
          onContextMenu={(e) => {
            e.preventDefault()
            void blankMenu()
          }}
        >
          <thead>
            <tr>
              <th className="col-check">
                <input
                  type="checkbox"
                  aria-label="Select all"
                  checked={rows.length > 0 && picked.length === rows.length}
                  ref={(el) => {
                    if (el) el.indeterminate = picked.length > 0 && picked.length < rows.length
                  }}
                  onChange={(ev) => setPicked(ev.target.checked ? rows.map((x) => x.path) : [])}
                />
              </th>
              <th className="col-name">Name</th>
              <th className="col-size">Size</th>
              <th className="col-mod">Modified</th>
              <th className="col-loc">Stored on</th>
              <th className="col-act" />
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => (
              <tr
                key={e.path}
                className={picked.includes(e.path) ? 'sel' : undefined}
                onClick={(ev) => clickRow(e, ev)}
                onDoubleClick={() => open(e)}
                onContextMenu={(ev) => {
                  ev.preventDefault()
                  ev.stopPropagation()
                  if (picked.length > 1 && picked.includes(e.path)) {
                    void bulkMenu(rows.filter((x) => picked.includes(x.path)))
                    return
                  }
                  setSelected(e.path)
                  void rowMenu(e)
                }}
              >
                <td className="col-check" onClick={(ev) => ev.stopPropagation()}>
                  <input
                    type="checkbox"
                    aria-label={`Select ${e.name}`}
                    checked={picked.includes(e.path)}
                    onChange={() => toggleRow(e)}
                  />
                </td>
                <td className="col-name">
                  <span className="name-cell">
                    {e.is_dir ? <Icon name="folder" size={17} className="dir-icon" /> : catDot(e.category)}
                    <span className="fname-wrap">
                      <span className="fname" title={e.name}>
                        {e.name}
                      </span>
                      {query.trim() && (
                        <span className="fpath" title={parentOf(e.path)}>
                          {parentOf(e.path) === '/' ? 'My drive' : parentOf(e.path)}
                        </span>
                      )}
                    </span>
                  </span>
                </td>
                <td className="col-size num">{e.is_dir ? '—' : fmtBytes(e.size)}</td>
                <td className="col-mod">{fmtDate(e.modified_at)}</td>
                <td className="col-loc">
                  {!e.is_dir && e.copies.length > 0 && (
                    <span className="loc-chips">
                      {e.copies.map((copy, i) => {
                        // The engine already reports the drives by their full account name (the email).
                        const text = copy.join(' + ')
                        return (
                          <span className="chip loc" key={i} title={text}>
                            {text}
                          </span>
                        )
                      })}
                    </span>
                  )}
                </td>
                <td className="col-act">
                  <button
                    className="icon-btn"
                    aria-label={`Actions for ${e.name}`}
                    onClick={(ev) => {
                      ev.stopPropagation()
                      setSelected(e.path)
                      void rowMenu(e)
                    }}
                  >
                    <Icon name="kebab" size={15} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </>
      )}

      {dragging && (
        <div className="drop-overlay">
          <div className="drop-card">
            <Logo size={40} />
            <p>
              Drop to upload to <b>{cwd === '/' ? 'My drive' : cwd}</b>
            </p>
          </div>
        </div>
      )}

      {modal?.kind === 'mkdir' && (
        <NameModal
          title="New folder"
          initial=""
          placeholder="Folder name"
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            if (!api) return
            await api.mkdir(joinPath(cwd, name))
            void reload(cwd)
            toast(`Created "${name}"`)
          }}
        />
      )}

      {modal?.kind === 'rename' && (
        <NameModal
          title={`Rename "${modal.entry.name}"`}
          initial={modal.entry.name}
          placeholder="New name"
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            if (!api) return
            const e = modal.entry
            if (name === e.name) return
            await api.move(e.path, joinPath(parentOf(e.path), name))
            void reload(cwd)
            void refreshUsage()
            toast('Renamed')
          }}
        />
      )}

      {modal?.kind === 'delete' && (
        <Modal
          title={`Delete "${modal.entry.name}"?`}
          onClose={() => setModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setModal(null)}>Cancel</button>
              <button
                className="btn danger solid"
                onClick={async () => {
                  if (!api) return
                  const e = modal.entry
                  setModal(null)
                  try {
                    const r = await api.remove(e.path, e.is_dir)
                    void reload(cwd)
                    void refreshUsage()
                    toast(`Deleted ${r.deleted_files} file${r.deleted_files === 1 ? '' : 's'} from every drive`)
                  } catch (err) {
                    toast(err instanceof Error ? err.message : 'Delete failed', true)
                  }
                }}
              >
                Delete
              </button>
            </>
          }
        >
          <p>
            {modal.entry.is_dir
              ? 'This folder and everything inside it will be deleted from every drive in the pool.'
              : 'This file will be deleted from every drive in the pool (including extra copies).'}
          </p>
        </Modal>
      )}

      {modal?.kind === 'move' && api && (
        <MoveModal
          api={api}
          entries={[modal.entry]}
          onClose={() => setModal(null)}
          onMoved={() => {
            void reload(cwd)
            void refreshUsage()
            toast('Moved')
          }}
        />
      )}

      {modal?.kind === 'bulkMove' && api && (
        <MoveModal
          api={api}
          entries={modal.entries}
          onClose={() => setModal(null)}
          onMoved={() => {
            setSelected(null)
            void reload(cwd)
            void refreshUsage()
            toast(`Moved ${modal.entries.length} items`)
          }}
        />
      )}

      {modal?.kind === 'bulkDelete' && (
        <Modal
          title={`Delete ${modal.entries.length} items?`}
          onClose={() => setModal(null)}
          footer={
            <>
              <button className="btn" onClick={() => setModal(null)}>Cancel</button>
              <button
                className="btn danger solid"
                onClick={async () => {
                  if (!api) return
                  const items = modal.entries
                  setModal(null)
                  let files = 0
                  const failed: string[] = []
                  for (const it of items) {
                    try {
                      files += (await api.remove(it.path, it.is_dir)).deleted_files
                    } catch (err) {
                      failed.push(`${it.name} (${err instanceof Error ? err.message : 'failed'})`)
                    }
                  }
                  setSelected(null)
                  void reload(cwd)
                  void refreshUsage()
                  if (failed.length)
                    toast(`Deleted ${items.length - failed.length} of ${items.length}. Could not delete: ${failed.join('; ')}`, true)
                  else toast(`Deleted ${items.length} items (${files} file${files === 1 ? '' : 's'}) from every drive`)
                }}
              >
                Delete {modal.entries.length} items
              </button>
            </>
          }
        >
          <p>These will be deleted from every drive in the pool, including extra copies. Folders are deleted with everything inside them.</p>
          <ul className="modal-list">
            {modal.entries.slice(0, 8).map((x) => (
              <li key={x.path}>{x.name}</li>
            ))}
            {modal.entries.length > 8 && <li>…and {modal.entries.length - 8} more</li>}
          </ul>
        </Modal>
      )}

      {modal?.kind === 'locations' && api && (
        <LocationsModal
          api={api}
          entry={modal.entry}
          accounts={accounts}
          onClose={() => setModal(null)}
          toast={toast}
          setJob={setJob}
          onDone={() => {
            void reload(cwd)
            void refreshUsage()
          }}
        />
      )}
    </div>
  )
}

/* ------------------------------------------------------------- modals */

function NameModal({
  title,
  initial,
  placeholder,
  onClose,
  onSubmit
}: {
  title: string
  initial: string
  placeholder: string
  onClose: () => void
  onSubmit: (name: string) => Promise<void>
}): ReactNode {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ref = useRef<HTMLInputElement>(null)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const submit = async (): Promise<void> => {
    const n = name.trim()
    if (!n || n === initial || busy) return
    setBusy(true)
    setErr(null)
    try {
      await onSubmit(n)
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim()} onClick={() => void submit()}>
            {busy ? 'Working…' : 'OK'}
          </button>
        </>
      }
    >
      <input
        ref={ref}
        className="text-input"
        value={name}
        placeholder={placeholder}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && void submit()}
      />
      {err && <p className="form-error">{err}</p>}
    </Modal>
  )
}

function MoveModal({
  api,
  entries,
  onClose,
  onMoved
}: {
  api: Api
  entries: Entry[]
  onClose: () => void
  onMoved: () => void
}): ReactNode {
  const entry = entries[0]
  const moving = new Set(entries.map((x) => x.path))
  const [dir, setDir] = useState(parentOf(entry.path))
  const [dirs, setDirs] = useState<Entry[]>([])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    void api
      .ls(dir)
      .then((r) => {
        if (live) setDirs(r.entries.filter((e) => e.is_dir && !moving.has(e.path)))
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [dir, api]) // eslint-disable-line react-hooks/exhaustive-deps

  const submit = async (): Promise<void> => {
    setBusy(true)
    setErr(null)
    try {
      const failed: string[] = []
      let moved = 0
      for (const it of entries) {
        const dst = joinPath(dir, it.name)
        if (dst === it.path) continue
        if (dst === it.path || dst.startsWith(it.path + '/')) {
          failed.push(`${it.name} (can't move a folder into itself)`)
          continue
        }
        try {
          await api.move(it.path, dst)
          moved += 1
        } catch (e) {
          failed.push(`${it.name} (${e instanceof Error ? e.message : 'failed'})`)
        }
      }
      if (moved > 0) onMoved()
      if (failed.length) {
        setErr(`Could not move: ${failed.join('; ')}`)
        return
      }
      onClose()
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={entries.length === 1 ? `Move "${entry.name}" to…` : `Move ${entries.length} items to…`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void submit()}>
            Move here
          </button>
        </>
      }
    >
      <div className="picker-path">
        <button className="crumb" onClick={() => setDir(parentOf(dir))} disabled={dir === '/'}>
          <Icon name="home" size={13} />
        </button>
        <span className="picker-cwd">{dir}</span>
      </div>
      <div className="picker-list">
        {dirs.length === 0 && <div className="pop-empty">No subfolders</div>}
        {dirs.map((d) => (
          <button className="picker-row" key={d.path} onClick={() => setDir(d.path)}>
            <Icon name="folder" size={15} className="dir-icon" /> {d.name}
          </button>
        ))}
      </div>
      <p className="pop-note">
        Click a folder to open it. The file moves into <b>{dir}</b>.
      </p>
      {err && <p className="form-error">{err}</p>}
    </Modal>
  )
}

function LocationsModal({
  api,
  entry,
  accounts,
  onClose,
  toast,
  setJob,
  onDone
}: {
  api: Api
  entry: Entry
  accounts: DriveInfo[]
  onClose: () => void
  toast: (m: string, err?: boolean) => void
  setJob: (j: { text: string; jobId: string | null } | null) => void
  onDone: () => void
}): ReactNode {
  // The file reports its drives by label; the checkboxes work with account ids.
  const [picked, setPicked] = useState<string[]>(
    accounts.filter((a) => entry.locations.includes(a.label)).map((a) => a.id)
  )
  const split = entry.copies.length > 1

  const submit = async (): Promise<void> => {
    if (picked.length === 0) return
    onClose()
    setJob({ text: `Updating where "${entry.name}" is kept…`, jobId: null })
    try {
      const job = await api.setLocations(entry.path, picked)
      const done = await pollJob(api, job.id, (m) => setJob({ text: m, jobId: null }))
      setJob(null)
      if (done.status === 'done') {
        toast(`"${entry.name}" now kept on ${picked.length} account${picked.length === 1 ? '' : 's'}`)
        onDone()
      } else {
        toast(done.message || 'Could not update locations.', true)
      }
    } catch (e) {
      setJob(null)
      toast(e instanceof Error ? e.message : 'Could not update locations.', true)
    }
  }

  return (
    <Modal
      title={`Where "${entry.name}" is kept`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={picked.length === 0} onClick={() => void submit()}>
            Apply
          </button>
        </>
      }
    >
      {split && (
        <p className="pop-note">
          This file is split across accounts. Ticking accounts keeps a <b>full copy</b> on each
          one instead; untick to remove copies.
        </p>
      )}
      <p className="pop-note">
        To move the file to another drive, tick the new drive and untick the current one.
      </p>
      <div className="check-list">
        {accounts
          .filter((a) => a.enabled || picked.includes(a.id))
          .map((a) => (
            <label className="pop-row" key={a.id}>
              <input
                type="checkbox"
                checked={picked.includes(a.id)}
                disabled={!a.enabled}
                onChange={(e) =>
                  setPicked((p) => (e.target.checked ? [...p, a.id] : p.filter((x) => x !== a.id)))
                }
              />
              <span>{a.label}</span>
              {!a.enabled && <span className="chip">paused</span>}
              {a.status !== 'ok' && (
                <span className="chip bad">{a.status === 'auth_expired' ? 'expired' : 'unreachable'}</span>
              )}
            </label>
          ))}
      </div>
    </Modal>
  )
}
