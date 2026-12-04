import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Recordings } from '../src/main/recordings'

const ID = '0f8c2a1e-1111-4222-8333-944455556666'
let dir = ''

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('Recordings', () => {
  it('appends chunks into one file per run and finds it by session', () => {
    dir = mkdtempSync(join(tmpdir(), 'rec-'))
    const r = new Recordings(dir)
    r.begin(ID, 'm4a')
    r.append(ID, new Uint8Array([1, 2]).buffer)
    r.append(ID, new Uint8Array([3]).buffer)
    r.end(ID)
    r.append(ID, new Uint8Array([9]).buffer)
    const files = r.files(ID)
    expect(files).toHaveLength(1)
    expect([...readFileSync(files[0])]).toEqual([1, 2, 3])
    r.begin(ID, 'm4a')
    r.append(ID, new Uint8Array([4]).buffer)
    expect(r.files(ID)).toHaveLength(2)
  })

  it('rejects path tricks and unknown formats', () => {
    dir = mkdtempSync(join(tmpdir(), 'rec-'))
    const r = new Recordings(dir)
    r.begin('../../etc/passwd', 'm4a')
    r.begin(ID, 'sh')
    r.append(ID, new Uint8Array([1]).buffer)
    expect(readdirSync(dir)).toEqual([])
    expect(r.files('../x')).toEqual([])
  })

  it('removes only recordings', () => {
    dir = mkdtempSync(join(tmpdir(), 'rec-'))
    const r = new Recordings(dir)
    r.begin(ID, 'webm')
    r.append(ID, new Uint8Array([1]).buffer)
    writeFileSync(join(dir, 'notes.txt'), 'x')
    r.remove(ID)
    expect(readdirSync(dir)).toEqual(['notes.txt'])
    r.begin(ID, 'm4a')
    r.append(ID, new Uint8Array([1]).buffer)
    r.removeAll()
    expect(readdirSync(dir)).toEqual(['notes.txt'])
  })
})
