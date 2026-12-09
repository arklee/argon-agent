/** Process-realm lazy access to Koffi's CommonJS entry. */

import type koffi from 'koffi'
// Argon: local createLazyRequire shim replaces @deepseek-ai/dsh-lazy-require
import { createLazyRequire } from './lazy-require.ts'

/** Koffi runtime export type. */
export type Koffi = typeof koffi

/** Load Koffi on the first Win32 native operation. */
export const requireKoffi = createLazyRequire<Koffi>('koffi', import.meta.url)
