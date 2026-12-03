import { relaunch } from '@tauri-apps/plugin-process'
import { check, type DownloadEvent, type Update } from '@tauri-apps/plugin-updater'

/** Asks the release server for a newer version. Resolves to null when you are up to date. Throws if it can't be reached. */
export function findUpdate(): Promise<Update | null> {
  return check()
}

/** Downloads the installer (the plugin verifies its signature). Reports 0-100, or null when the size is unknown. */
export async function downloadUpdate(update: Update, onProgress?: (percent: number | null) => void): Promise<void> {
  let total = 0
  let received = 0
  await update.download((e: DownloadEvent) => {
    if (e.event === 'Started') {
      total = e.data.contentLength ?? 0
    } else if (e.event === 'Progress') {
      received += e.data.chunkLength
      onProgress?.(total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null)
    } else {
      onProgress?.(100)
    }
  })
}

/** Runs the installer. On Windows the app exits by itself and the installer reopens it, so relaunch() matters on other systems. */
export async function installUpdate(update: Update): Promise<void> {
  await update.install()
  await relaunch()
}