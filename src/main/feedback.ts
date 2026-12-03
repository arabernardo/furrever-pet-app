import { getVersion } from '@tauri-apps/api/app'
import { openUrl } from '@tauri-apps/plugin-opener'
import { FEEDBACK_FORM_URL, FEEDBACK_VERSION_ENTRY } from '@/shared/appInfo'

/** Opens the feedback form in the browser, with the app version already filled in. */
export async function openFeedback(): Promise<void> {
  try {
    let url = FEEDBACK_FORM_URL
    const version = await getVersion().catch(() => '')
    if (FEEDBACK_VERSION_ENTRY && version) {
      url += `?usp=pp_url&entry.${FEEDBACK_VERSION_ENTRY}=${encodeURIComponent(version)}`
    }
    await openUrl(url)
  } catch (err) {
    console.warn('[feedback] could not open the form', err)
  }
}