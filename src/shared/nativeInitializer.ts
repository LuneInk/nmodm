export interface NativeInitializerOptions {
  initializer?: string
  initializerDelayMs?: number
}

/** Keep function and delay variants mutually exclusive in Mod snapshots and TOML. */
export function nativeInitializer(options: NativeInitializerOptions): { function: string } | { delay: { ms: number } } | undefined {
  if (options.initializerDelayMs !== undefined) {
    if (options.initializer !== undefined || !Number.isSafeInteger(options.initializerDelayMs) || options.initializerDelayMs < 0) throw new Error('Invalid DLL initializer delay')
    return { delay: { ms: options.initializerDelayMs } }
  }
  if (options.initializer !== undefined) {
    if (typeof options.initializer !== 'string') throw new Error('Invalid DLL initializer function')
    return { function: options.initializer }
  }
  return undefined
}

export function renderNativeInitializer(options: NativeInitializerOptions): string | undefined {
  const value = nativeInitializer(options)
  if (!value) return undefined
  return 'function' in value ? `{ function = ${JSON.stringify(value.function)} }` : `{ delay = { ms = ${value.delay.ms} } }`
}
