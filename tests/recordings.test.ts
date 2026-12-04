import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fileBase, Recordings } from '../src/main/recordings'

const ID = '0f8c2a1e-1111-4222-8333-944455556666'
let root = ''
let chosen: string | null = null
const make = () => new Recordings(join(root, 'index.json'), join(root, 'default'), () => chosen)

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rec-'))
  chosen = null
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('Recordings', () => {
  it('names files short and readable', () => {
    const at = new Date(2026, 11, 4, 17, 9).getTime()
    expect(fileBase(at)).toBe('Собеседование 4 дек 17.09')
    expect(fileBase(at, 'Основной')).toBe('Собеседование 4 дек 17.09')
    expect(fileBase(at, ' Яндекс / Backend: ')).toBe('Собеседование Яндекс Backend 4 дек 17.09')
  })

  it('appends chunks into one file per run and finds it by session', () => {
    const r = make()
    r.begin(ID, 'm4a')
    r.append(ID, new Uint8Array([1, 2]).buffer)
    r.append(ID, new Uint8Array([3]).buffer)
    r.end(ID)
    r.append(ID, new Uint8Array([9]).buffer)
    const files = r.files(ID)
    expect(files).toHaveLength(1)
    expect([...readFileSync(files[0])]).toEqual([1, 2, 3])
    r.begin(ID, 'mp4')
    expect(r.files(ID)).toHaveLength(2)
  })

  it('writes to the chosen folder and still finds older files after it changes', () => {
    const r = make()
    r.begin(ID, 'm4a')
    chosen = join(root, 'mine')
    r.begin(ID, 'mp4')
    const files = make().files(ID)
    expect(files.map((f) => f.startsWith(join(root, 'default')))).toEqual([true, false])
    expect(files[1].startsWith(chosen)).toBe(true)
  })

  it('rejects path tricks and unknown formats', () => {
    const r = make()
    expect(() => r.begin('../../etc/passwd', 'm4a')).toThrow()
    expect(() => r.begin(ID, 'sh')).toThrow()
    r.append(ID, new Uint8Array([1]).buffer)
    expect(r.files(ID)).toEqual([])
  })

  it('deletes only its own files', () => {
    chosen = join(root, 'mine')
    const r = make()
    r.begin(ID, 'webm')
    writeFileSync(join(chosen, 'notes.txt'), 'x')
    r.remove(ID)
    expect(readdirSync(chosen)).toEqual(['notes.txt'])
    r.begin(ID, 'm4a')
    r.removeAll()
    expect(readdirSync(chosen)).toEqual(['notes.txt'])
    expect(r.files(ID)).toEqual([])
  })
})
