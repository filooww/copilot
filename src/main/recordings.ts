import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const ID = /^[A-Za-z0-9-]{8,64}$/
const EXT = new Set(['m4a', 'webm'])

function stamp(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`
}

/** Audio files of sessions, one per uninterrupted run. The session id's first 8 characters tie a file to its session. */
export class Recordings {
  private open = new Map<string, string>()

  constructor(readonly dir: string) {}

  begin(sessionId: string, ext: string): void {
    if (!ID.test(sessionId) || !EXT.has(ext)) return
    mkdirSync(this.dir, { recursive: true })
    const base = `Copilot ${stamp(Date.now())} ${sessionId.slice(0, 8)}`
    let path = join(this.dir, `${base}.${ext}`)
    for (let n = 2; existsSync(path); n++) path = join(this.dir, `${base} (${n}).${ext}`)
    this.open.set(sessionId, path)
  }

  append(sessionId: string, data: ArrayBuffer): void {
    const path = this.open.get(sessionId)
    if (path && data instanceof ArrayBuffer) appendFileSync(path, Buffer.from(data))
  }

  end(sessionId: string): void {
    this.open.delete(sessionId)
  }

  files(sessionId: string): string[] {
    if (!ID.test(sessionId) || !existsSync(this.dir)) return []
    const key = ` ${sessionId.slice(0, 8)}`
    return readdirSync(this.dir)
      .filter((f) => f.startsWith('Copilot ') && f.includes(key) && EXT.has(f.split('.').pop() ?? ''))
      .sort()
      .map((f) => join(this.dir, f))
  }

  remove(sessionId: string): void {
    this.end(sessionId)
    for (const f of this.files(sessionId)) rmSync(f, { force: true })
  }

  removeAll(): void {
    this.open.clear()
    if (!existsSync(this.dir)) return
    for (const f of readdirSync(this.dir)) if (f.startsWith('Copilot ') && EXT.has(f.split('.').pop() ?? '')) rmSync(join(this.dir, f), { force: true })
  }
}
