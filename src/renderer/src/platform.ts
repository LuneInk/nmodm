/** Only the native host installs this bridge. The Electron compatibility
 * renderer and the isolated browser preview keep their own capabilities. */
export const nativeDesktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
