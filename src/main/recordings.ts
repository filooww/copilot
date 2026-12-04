import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ID = /^[A-Za-z0-9-]{8,64}$/
const EXT = new Set(['m4a', 'webm', 'mp4'])

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']

/** «4 дек 17.29»: a colon is not allowed in macOS file names. */
export function stamp(at: number): string {
  const d = new Date(at)
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getHours()}.${String(d.getMinutes()).padStart(2, '0')}`
}

/** «Собеседование Яндекс 4 дек 17.29»; the default profile name adds nothing and is left out. */
export function fileBase(at: number, profile?: string): string {
  const name = (profile ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30)
    .trim()
  return ['Собеседование', name && name !== 'Основной' ? name : '', stamp(at)].filter(Boolean).join(' ')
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
  begin(sessionId: string, ext: string, profile?: string): string {
    if (!ID.test(sessionId) || !EXT.has(ext)) throw new Error('неверные параметры записи')
    const dir = this.dir
    mkdirSync(dir, { recursive: true })
    const base = fileBase(Date.now(), profile)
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
