import { expect, it } from 'vitest'
import { releaseManifest, releasePaths, releaseSource } from '../scripts/releaseManifest'

it('ships the embed wrapper as a hashed format 9 release file', () => {
  expect(releasePaths).toContain('embed.html')
  expect(new Set(releasePaths).size).toBe(releasePaths.length)
  expect(releaseSource('embed.html', '/packages')).toBe('dist/embed/embed.html')
  const files = Object.fromEntries(releasePaths.map((path, at) => [path, { sha256: at.toString(16).padStart(64, '0'), bytes: at + 1, asset: path.split('/').at(-1)! }]))
  const manifest = releaseManifest({ version: '0.1.45', commit: 'a'.repeat(40), serverContract: {}, skillSha256: 'b'.repeat(64), themeSha256: 'c'.repeat(64), files })
  expect(manifest.formatVersion).toBe(9)
  expect(manifest.files['embed.html']).toEqual({ sha256: files['embed.html']!.sha256, bytes: files['embed.html']!.bytes, asset: 'embed.html' })
  expect(manifest.embedSha256).toBe(files['embed.html']!.sha256)
  expect(manifest.cardSha256).toBe(files['workout.html']!.sha256)
  expect(() => releaseManifest({ ...manifest, files: { 'workout.html': files['workout.html']! } })).toThrow('embed.html')
})
