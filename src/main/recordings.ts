import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ID = /^[A-Za-z0-9-]{8,64}$/
const EXT = new Set(['m4a', 'webm', 'mp4'])

function stamp(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}`
}

/**
 * Recording files, one per run of the record switch. The folder is the user's choice and may change between runs,
 * so an index remembers where each session's files went; delete only ever touches files from that index.
 */
export class Recordings {
  private open = new Map<string, string>()

  constructor(
    private indexPath: string,
    readonly defaultDir: string,
    private chosenDir: () => string | null
  ) {}

  get dir(): string {
    return this.chosenDir() || this.defaultDir
  }

  private read(): Record<string, string[]> {
    try {
      const v = JSON.parse(readFileSync(this.indexPath, 'utf8')) as unknown
      return v && typeof v === 'object' ? (v as Record<string, string[]>) : {}
    } catch {
      return {}
    }
  }

  private write(idx: Record<string, string[]>): void {
    writeFileSync(this.indexPath, JSON.stringify(idx))
  }

  /** Throws when the folder can't be written, so the caller can tell the user. */
  begin(sessionId: string, ext: string): string {
    if (!ID.test(sessionId) || !EXT.has(ext)) throw new Error('неверные параметры записи')
    const dir = this.dir
    mkdirSync(dir, { recursive: true })
    const base = `Copilot ${stamp(Date.now())}`
    let path = join(dir, `${base}.${ext}`)
    for (let n = 2; existsSync(path); n++) path = join(dir, `${base} (${n}).${ext}`)
    writeFileSync(path, '', { flag: 'wx' })
    const idx = this.read()
    idx[sessionId] = [...(idx[sessionId] ?? []), path]
    this.write(idx)
    this.open.set(sessionId, path)
    return path
  }

  append(sessionId: string, data: ArrayBuffer): void {
    const path = this.open.get(sessionId)
    if (path && data instanceof ArrayBuffer) appendFileSync(path, Buffer.from(data))
  }

  end(sessionId: string): void {
    this.open.delete(sessionId)
  }

  files(sessionId: string): string[] {
    return (this.read()[sessionId] ?? []).filter((f) => existsSync(f))
  }

  remove(sessionId: string): void {
    this.end(sessionId)
    const idx = this.read()
    for (const f of idx[sessionId] ?? []) rmSync(f, { force: true })
    delete idx[sessionId]
    this.write(idx)
  }

  removeAll(): void {
    for (const id of Object.keys(this.read())) this.remove(id)
    this.open.clear()
  }
}
