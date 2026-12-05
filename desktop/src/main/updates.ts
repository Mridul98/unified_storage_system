import { app } from 'electron'

const REPO = 'Mridul98/unified_storage_system'
const RELEASES_PREFIX = `https://github.com/${REPO}/releases/`

export interface UpdateInfo {
  current: string
  latest: string
  url: string
  available: boolean
  /** What changed in every release newer than this one, newest first. */
  changes: { version: string; notes: string[] }[]
}

/**
 * Turn a GitHub release body into plain bullet points. The text comes from the internet, so it
 * is only ever shown as text: markdown, links and HTML are stripped, never interpreted.
 */
function toNotes(body: unknown): string[] {
  if (typeof body !== 'string') return []
  const notes: string[] = []
  for (const raw of body.split(/\r?\n/)) {
    const m = /^\s*[*-]\s+(.*)$/.exec(raw)
    if (!m) continue
    const text = m[1]
      .replace(/\s+by\s+@\S+\s+in\s+\S+\s*$/i, '') // GitHub's "by @user in <link>" suffix
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/[*_`#]/g, '')
      .trim()
    if (text) notes.push(text.slice(0, 300))
    if (notes.length >= 12) break
  }
  return notes
}

function parse(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function newer(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

/** Ask GitHub for the newest published release and compare it with this app's version. */
export async function checkForUpdate(): Promise<UpdateInfo> {
  const current = app.getVersion()
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'UniDrive-update-check' },
    signal: AbortSignal.timeout(10000)
  })
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`)
  const list = (await res.json()) as {
    tag_name?: string
    html_url?: string
    draft?: boolean
    body?: string
  }[]
  let best: { tag: string; ver: [number, number, number]; url: string } | null = null
  const mine = parse(current)
  const found: { ver: [number, number, number]; version: string; notes: string[] }[] = []
  for (const r of Array.isArray(list) ? list : []) {
    if (r.draft || typeof r.tag_name !== 'string' || typeof r.html_url !== 'string') continue
    const ver = parse(r.tag_name)
    // Only ever link to this project's own release pages.
    if (!ver || !r.html_url.startsWith(RELEASES_PREFIX)) continue
    if (!best || newer(ver, best.ver)) best = { tag: r.tag_name, ver, url: r.html_url }
    if (mine && newer(ver, mine))
      found.push({ ver, version: r.tag_name.replace(/^v/, ''), notes: toNotes(r.body) })
  }
  if (!best || !mine)
    return { current, latest: best?.tag ?? current, url: RELEASES_PREFIX, available: false, changes: [] }
  const changes = found
    .sort((a, b) => (newer(a.ver, b.ver) ? -1 : 1))
    .map(({ version, notes }) => ({ version, notes }))
  return {
    current,
    latest: best.tag.replace(/^v/, ''),
    url: best.url,
    available: newer(best.ver, mine),
    changes
  }
}
