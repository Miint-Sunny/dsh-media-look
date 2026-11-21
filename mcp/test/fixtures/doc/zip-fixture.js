import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

/** Store only the supplied parts in a fresh, test-owned ZIP file. */
export async function zipFixture(t, name, entries) {
  const dir = await mkdtemp(join(tmpdir(), 'look-doc-test-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  for (const [entry, bytes] of Object.entries(entries)) {
    await mkdir(dirname(join(dir, entry)), { recursive:true })
    await writeFile(join(dir, entry), bytes)
  }
  const path = join(dir, name)
  execFileSync('/usr/bin/zip', ['-q','-0', path, ...Object.keys(entries)], { cwd:dir })
  return path
}

export const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
export function rels(list) {
  return '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + list.map(([id,type,target,mode]) =>
    '<Relationship Id="' + id + '" Type="' + rel + '/' + type + '" Target="' + target + '"' + (mode ? ' TargetMode="' + mode + '"' : '') + '/>').join('') + '</Relationships>'
}

export function contentTypes(types) {
  return '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    Object.entries(types).map(([part, mime]) => '<Override PartName="/' + part + '" ContentType="application/vnd.openxmlformats-officedocument.' + mime + '+xml"/>').join('') + '</Types>'
}
