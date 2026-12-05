import { resolve } from 'node:path'

export interface ReleaseFile { sha256: string, bytes: number, asset: string }

/** Every immutable release file. Format 9 (0.1.45, EF-3159) adds the full-workspace embed wrapper `embed.html`. */
export const releasePaths = ['workout.html', 'embed.html', 'efitware-codex.zip', 'efitware-claude.zip', 'efitware-coach.zip', 'contract/workout-view.schema.json', 'contract/compat-fixtures.json', 'contract/template-view.schema.json', 'contract/view-coverage.json', 'contract/program-view.schema.json', 'contract/schedule-view.schema.json', 'contract/calendar-view.schema.json', 'contract/goal-view.schema.json', 'contract/goal-plan-view.schema.json', 'contract/progress-view.schema.json', 'contract/exercise-progress-view.schema.json', 'contract/body-metric-view.schema.json', 'contract/library-view.schema.json', 'contract/exercise-view.schema.json', 'contract/context-view.schema.json', 'contract/memory-view.schema.json', 'contract/status-view.schema.json', 'contract/integration-view.schema.json', 'contract/receipts-view.schema.json', 'contract/workout-review-view.schema.json', 'contract/share-view.schema.json', 'contract/workout-library-view.schema.json'] as const

/** Where each release file is built before it is copied into the release directory. */
export const releaseSource = (path: string, packages: string) => {
  if (path === 'workout.html') return 'dist/card/workout.html'
  if (path === 'embed.html') return 'dist/embed/embed.html'
  return path.startsWith('contract/') ? path : resolve(packages, path)
}

const releaseSha256 = (files: Record<string, ReleaseFile>, path: string) => {
  const file = files[path]
  if (!file) throw new Error(`Release is missing ${path}`)
  return file.sha256
}

export const releaseManifest = ({ version, commit, serverContract, skillSha256, themeSha256, files }: { version: string, commit: string, serverContract: unknown, skillSha256: string, themeSha256: string, files: Record<string, ReleaseFile> }) => ({
  formatVersion: 9, version, commit, serverContract, skillSha256,
  cardSha256: releaseSha256(files, 'workout.html'), embedSha256: releaseSha256(files, 'embed.html'), themeSha256, files
})
