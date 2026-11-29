/**
 * Auto-registering entrypoint for VEH runtime environment and filesystem interceptor.
 *
 * Preload this module at startup to activate VEH isolation:
 * ```sh
 * node --import ./packages/host/voice-edge/src/register.ts <entry>
 * ```
 *
 * @module @deepseek-ai/dsh-voice-edge/register
 */

import { installVehInterceptor } from './interceptor.ts'

installVehInterceptor()
