/**
 * Host half of dsh-mobile.
 *
 * One job: transparent brotli/gzip compression for large JSON responses (see
 * compress.js). The browser half — overlay drawers for the native sidebars on
 * narrow touch screens — ships via exports["./client"], discovered through the
 * package.json `dsh.client` declaration. This row keeps the plugin visible and
 * switchable on the Plugins page; the disposer restores the patched
 * `http.ServerResponse.prototype` on unload/reload.
 */
import { installResponseCompression } from './compress.js'

export const name = 'dsh-mobile'

/** @param {import('@deepseek-ai/cordis').Context} ctx - Host context. */
export function apply(ctx) {
  ctx.effect(() => installResponseCompression(), 'dsh-mobile: JSON response compression')
}