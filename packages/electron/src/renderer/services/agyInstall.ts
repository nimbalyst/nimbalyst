/** Antigravity CLI sign-in, shared by the Gemini settings page and the transcript's sign-in notice. */

export interface AgyLoginStatus {
  installed: boolean;
  signedIn: boolean;
  email?: string;
}

export async function readAgyLoginStatus(): Promise<AgyLoginStatus> {
  try {
    return ((await window.electronAPI.invoke('gemini-agy:login-status')) as AgyLoginStatus) ?? { installed: false, signedIn: false };
  } catch {
    return { installed: false, signedIn: false };
  }
}

/** Runs `agy login` (opens the browser) and resolves when it exits. */
export async function runAgyLogin(): Promise<{ success: boolean; error?: string }> {
  try {
    return ((await window.electronAPI.invoke('gemini-agy:login')) as { success: boolean; error?: string }) ?? { success: false };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
