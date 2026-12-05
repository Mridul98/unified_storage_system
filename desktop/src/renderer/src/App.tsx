import { useEffect, useState, type ReactNode } from 'react'
import { StoreProvider, useStore, type ViewId } from './store'
import { Icon, Logo, Meter, Modal, Spinner } from './ui'
import { FilesView } from './views/FilesView'
import { StorageView } from './views/StorageView'
import { AccountsView } from './views/AccountsView'
import { SettingsView } from './views/SettingsView'
import { ShowCodeModal } from './views/SettingsView'
import { fmtBytes } from './util'

const NAV: { id: ViewId; label: string; icon: string }[] = [
  { id: 'files', label: 'Files', icon: 'files' },
  { id: 'storage', label: 'Storage', icon: 'chart' },
  { id: 'accounts', label: 'Accounts', icon: 'users' },
  { id: 'settings', label: 'Settings', icon: 'gear' }
]

function Sidebar(): ReactNode {
  const { view, go, usage, backend } = useStore()
  return (
    <aside className="sidebar">
      <div className="side-brand">
        <Logo size={24} />
        <span>UniDrive</span>
      </div>
      <nav className="side-nav">
        {NAV.map((n) => (
          <button
            key={n.id}
            className={`side-item${view === n.id ? ' on' : ''}`}
            onClick={() => go(n.id)}
          >
            <Icon name={n.icon} size={17} />
            {n.label}
          </button>
        ))}
      </nav>
      <div className="side-foot">
        {usage && (
          <div className="side-pool" title={`${fmtBytes(usage.pool.free)} free of ${usage.pool.total === null ? '∞' : fmtBytes(usage.pool.total)}`}>
            <div className="side-pool-text">
              {usage.pool.total === null ? 'Unlimited pool' : `${fmtBytes(usage.pool.free)} free`}
            </div>
            {usage.pool.total !== null && <Meter used={usage.pool.used} total={usage.pool.total} height={4} />}
          </div>
        )}
        <div className={`engine-dot ${backend.state}`} title={`Engine: ${backend.state}`} />
      </div>
    </aside>
  )
}

function JobBanner(): ReactNode {
  const { api, job, setJob } = useStore()
  if (!job) return null
  return (
    <div className="job-banner">
      <Spinner />
      <span className="job-text">{job.text}</span>
      {job.jobId && api && (
        <button
          className="btn"
          onClick={async () => {
            try {
              await api.cancelJob(job.jobId!)
            } catch {
              /* the poller reports the final state */
            }
          }}
        >
          Cancel
        </button>
      )}
      <button className="icon-btn" aria-label="Dismiss" onClick={() => setJob(null)}>
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}

function Toasts(): ReactNode {
  const { toasts, dismissToast } = useStore()
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div className={`toast${t.err ? ' err' : ''}`} key={t.id} onClick={() => dismissToast(t.id)}>
          {t.msg}
        </div>
      ))}
    </div>
  )
}

function UploadQueue(): ReactNode {
  const { uploads, setUploads } = useStore()
  if (uploads.length === 0) return null
  const finished = uploads.filter((u) => u.done).length
  return (
    <div className="upload-queue" role="region" aria-label="Transfers">
      <div className="uq-head">
        <b>
          Transfers ({finished}/{uploads.length})
        </b>
        {finished > 0 && (
          <button
            className="uq-clear"
            onClick={() => setUploads((list) => list.filter((x) => !x.done))}
          >
            Clear finished
          </button>
        )}
      </div>
      <div className="uq-list">
      {uploads.map((u) => (
        <div className={`uq-item${u.error ? ' err' : ''}`} key={u.id}>
          <span className="uq-name" title={u.name}>
            {u.name}
          </span>
          <div className="uq-bar">
            <div
              className="uq-fill"
              style={{
                width: `${
                  u.stored !== undefined && u.storedTotal
                    ? Math.min(100, (u.stored / u.storedTotal) * 100)
                    : u.total
                      ? Math.min(100, (u.loaded / u.total) * 100)
                      : 0
                }%`
              }}
            />
          </div>
          <span className="uq-status">
            {u.error
              ? u.error
              : u.queued
                ? 'Waiting…'
                : u.done
                ? u.kind === 'download'
                  ? 'Saved'
                  : 'Done'
                : u.kind === 'download'
                  ? u.stored !== undefined && u.storedTotal
                    ? `Downloading from your drives · ${fmtBytes(u.stored)} / ${fmtBytes(u.storedTotal)}`
                    : u.loaded > 0
                      ? 'Saving…'
                      : 'Starting download…'
                  : u.stored !== undefined && u.storedTotal
                  ? `Uploading to your drives · ${fmtBytes(u.stored)} / ${fmtBytes(u.storedTotal)}`
                  : u.loaded >= u.total && u.total > 0
                    ? 'Preparing upload…'
                    : `Reading · ${fmtBytes(u.loaded)} / ${fmtBytes(u.total)}`}
          </span>
        </div>
      ))}
      </div>
    </div>
  )
}

/** A new computer is asking to join: show who, and let the person approve with its code. */
function PairingRequests(): ReactNode {
  const { api, toast } = useStore()
  const [pending, setPending] = useState<{ id: string; name: string }[]>([])
  const [open, setOpen] = useState(false)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!api) return
    let live = true
    const poll = async (): Promise<void> => {
      if (document.hidden) return
      try {
        const r = await api.pairingRequests()
        if (live) setPending(r.requests)
      } catch {
        /* pairing is optional; stay quiet */
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 15000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [api])

  const req = pending[0]
  if (!req || !api) return null

  const close = (): void => {
    setOpen(false)
    setCode('')
    setError(null)
  }

  return (
    <>
      <div className="job-banner">
        <Icon name="users" size={16} />
        <span className="job-text">“{req.name}” wants to join your UniDrive.</span>
        <button className="btn primary" onClick={() => setOpen(true)}>
          Review
        </button>
      </div>
      {open && (
        <Modal
          title="Let this computer in?"
          onClose={close}
          footer={
            <>
              <button
                className="btn"
                disabled={busy}
                onClick={async () => {
                  setBusy(true)
                  try {
                    await api.pairingDeny(req.id)
                    setPending((p) => p.filter((x) => x.id !== req.id))
                    close()
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                Deny
              </button>
              <button
                className="btn primary"
                disabled={busy || code.trim().length < 8}
                onClick={async () => {
                  setBusy(true)
                  setError(null)
                  try {
                    await api.pairingApprove(req.id, code.trim())
                    setPending((p) => p.filter((x) => x.id !== req.id))
                    toast(`“${req.name}” can now open your files.`)
                    close()
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Could not approve.')
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                Approve
              </button>
            </>
          }
        >
          <p>
            <b>{req.name}</b> asked to open your files. Only approve it if you started this on
            that computer just now.
          </p>
          <p>Type the code shown on that computer's screen:</p>
          <input
            className="text-input pair-input"
            autoFocus
            autoComplete="off"
            spellCheck={false}
            maxLength={20}
            placeholder="ABCD-EFGH"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {error && (
            <div className="view-error">
              <Icon name="warning" size={18} /> {error}
            </div>
          )}
        </Modal>
      )}
    </>
  )
}

/** Reminds people to keep a copy of the key: without it a lost computer means lost files. */
function UpdateBanner(): ReactNode {
  const { update, dismissUpdate } = useStore()
  const [open, setOpen] = useState(false)
  if (!update) return null
  const hasNotes = update.changes.some((c) => c.notes.length > 0)
  return (
    <div className="update-banner">
      <div className="job-banner">
        <Icon name="download" size={16} />
        <span className="job-text">
          UniDrive {update.latest} is available (you have {update.current}).
        </span>
        {hasNotes && (
          <button className="btn" onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide what\u2019s new' : 'What\u2019s new'}
          </button>
        )}
        <a className="btn primary" href={update.url} target="_blank" rel="noreferrer">
          Download
        </a>
        <button className="btn" onClick={dismissUpdate}>
          Not now
        </button>
      </div>
      {open && (
        <div className="update-notes">
          <p className="update-why">
            Updating gets you these improvements and fixes. Your files and accounts stay as they
            are.
          </p>
          {update.changes
            .filter((c) => c.notes.length > 0)
            .map((c) => (
              <div key={c.version}>
                <b>Version {c.version}</b>
                <ul>
                  {c.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </div>
            ))}
        </div>
      )}
    </div>
  )
}

function BackupNudge(): ReactNode {
  const { api, usage, go } = useStore()
  const [needed, setNeeded] = useState(false)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!api) return
    void api
      .keyBackup()
      .then((r) => setNeeded(!r.confirmed && r.has_files))
      .catch(() => undefined)
  }, [api, usage?.files])

  if (!needed) return null
  return (
    <>
      <div className="job-banner">
        <Icon name="warning" size={16} />
        <span className="job-text">
          Set a passphrase, or save your recovery code. If you lose every computer, one of them
          is the only way to open your files.
        </span>
        <button className="btn primary" onClick={() => go('settings')}>
          Set passphrase
        </button>
        <button className="btn" onClick={() => setOpen(true)}>
          Show code
        </button>
      </div>
      {open && (
        <ShowCodeModal
          backup
          onClose={() => {
            setOpen(false)
            void api?.keyBackup().then((r) => setNeeded(!r.confirmed && r.has_files))
          }}
        />
      )}
    </>
  )
}

function Splash(): ReactNode {
  const { backend, restartBackend } = useStore()
  return (
    <div className="splash">
      <Logo size={56} />
      {backend.state === 'crashed' ? (
        <>
          <h2>The engine stopped</h2>
          <pre className="splash-detail">{backend.detail}</pre>
          <button className="btn primary" onClick={() => void restartBackend()}>
            <Icon name="refresh" size={14} /> Try again
          </button>
        </>
      ) : (
        <>
          <Spinner />
          <h2>Starting the UniDrive engine…</h2>
          {backend.detail && <p className="splash-detail">{backend.detail}</p>}
        </>
      )}
    </div>
  )
}

function Shell(): ReactNode {
  const { view, backend } = useStore()
  if (backend.state !== 'ready') {
    return (
      <div className="app">
        <Sidebar />
        <main className="content">
          <Splash />
        </main>
        <Toasts />
      </div>
    )
  }
  return (
    <div className="app">
      <Sidebar />
      <main className="content">
        <JobBanner />
        <UpdateBanner />
        <PairingRequests />
        <BackupNudge />
        {view === 'files' && <FilesView />}
        {view === 'storage' && <StorageView />}
        {view === 'accounts' && <AccountsView />}
        {view === 'settings' && <SettingsView />}
      </main>
      <UploadQueue />
      <Toasts />
    </div>
  )
}

export default function App(): ReactNode {
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  )
}
