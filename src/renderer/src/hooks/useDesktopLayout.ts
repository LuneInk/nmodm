import { useEffect, useLayoutEffect } from 'react'

// Desktop focus and leave guards must be ready before the next paint.
// The static markup tests have no window or layout to synchronize.
export const useDesktopLayout = typeof window === 'undefined' ? useEffect : useLayoutEffect
