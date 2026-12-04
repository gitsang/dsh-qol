/**
 * Browser half of dsh-mobile: overlay drawers for the NATIVE sidebars.
 *
 * Scope, deliberately minimal: on coarse-pointer (touch) devices with a
 * viewport below 1024px — the host's own sidebar auto-collapse breakpoint —
 * an expanded left sidebar or right panel floats OVER the conversation
 * instead of squeezing it. Nothing else about the host UI changes: same
 * sidebar components, same toggles, same slide animations, same widths.
 * On desktop (fine pointer) every rule is inert.
 *
 * How it works against the shipped ui-layout frame:
 *
 * - The frame is a 3-column grid whose inline `grid-template-columns` gives
 *   the sidebar/rightbar real tracks. We force the outer tracks to 0 with
 *   `!important` (inline styles lose to author `!important`), so the center
 *   always spans the frame.
 * - `.pI_x6G_sidebarCol` becomes an absolutely-positioned drawer. Its width
 *   follows the track the frame already solved, republished as a CSS variable
 *   by one rAF observer (the inline track value IS the animated width during
 *   the host's open/close transition, so the drawer slides for free). The
 *   column keeps `overflow:hidden`, and the shipped SidebarRoot already keeps
 *   its content at the last wide width while collapsing — so the collapse
 *   slide clips exactly like the host's own animation.
 * - `.pI_x6G_rightbarCol` becomes a full-frame, click-through overlay layer.
 *   The shipped right panel is already `position:absolute; right:0` inside it
 *   with its own width and slide transition, so it needs no geometry changes
 *   at all — it just anchors to the frame's right edge instead of a track.
 * - A backdrop div (below both drawers, above the conversation) closes the
 *   open drawer on tap: left via `ctx.layout.toggleSidebar()`, right via the
 *   panel's own collapse button (`[data-sidebar-right-toggle]`), so both
 *   close paths are the host's own actions.
 *
 * The hashed `pI_x6G_*` class names are the shipped ui-layout CSS-module
 * hashes; `[class*="sidebarCol"]` style selectors keep working across hash
 * changes, so we match on the stable suffix instead of the hash.
 */
window.__ModuleLoader__.load({
  id: '@gitsang/dsh-mobile',
  factory: () => {
    const module = { exports: {} }
    const exports = module.exports

    /** Media scope: touch device below the host's sidebar auto-collapse width. */
    const SCOPE = '(max-width: 1023px) and (pointer: coarse)'
    const CSS_ID = '@gitsang/dsh-mobile/drawers.css'

    const CSS = `
@media ${SCOPE} {
  /* Single full-width track: both drawer columns are absolutely positioned,
     so the center is the ONLY in-flow column and must own the whole frame.
     (Keeping three tracks would auto-place the center into the first 0px
     track once the sidebars leave the flow.) */
  [data-dsh-mobile-frame] {
    grid-template-columns: minmax(0, 1fr) !important;
  }
  /* Belt and braces: pin the center to the full track regardless of flow. */
  [data-dsh-mobile-frame] > [class*="centerCol"] {
    grid-column: 1 / -1;
    grid-row: 1;
  }
  /* Left sidebar: floating drawer. Expanded width = the frame's solved
     track; collapsed it stays visible as the native 56px icon rail, exactly
     like the web layout, so the expand toggle is always reachable. */
  [data-dsh-mobile-frame] > [class*="sidebarCol"] {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: var(--dsh-mobile-left-w, 56px);
    z-index: 31;
    border-right: none;
  }
  /* Shadow only while expanded over the conversation; the rail keeps the
     native border instead. */
  [data-dsh-mobile-frame]:not([data-sidebar-collapsed]) > [class*="sidebarCol"] {
    box-shadow: 4px 0 24px rgb(0 0 0 / 0.25);
  }
  [data-dsh-mobile-frame][data-sidebar-collapsed] > [class*="sidebarCol"] {
    border-right: 0.5px solid var(--dsw-alias-border-l3);
    box-shadow: none;
  }
  /* The conversation keeps room for the collapsed rail, like the web. */
  [data-dsh-mobile-frame][data-sidebar-collapsed] > [class*="centerCol"] {
    margin-left: var(--dsh-mobile-left-w, 56px);
  }
  /* Right column: full-frame click-through layer; the shipped panel keeps
     its own absolute right-edge anchoring, width, and slide transition.
     Its session wrappers are display:contents, so the panels themselves
     are the pointer-events targets. */
  [data-dsh-mobile-frame] > [class*="rightbarCol"] {
    position: absolute;
    inset: 0;
    z-index: 30;
    pointer-events: none;
  }
  /* Only the expanded panel takes pointer events: a collapsed panel is
     translated off-frame but still spans the right edge's hit area. */
  [data-dsh-mobile-frame] [data-sidebar-right-panel][data-sidebar-right-open] {
    pointer-events: auto;
  }
  /* No drag-resize handles on touch; the backdrop closes open drawers. */
  [data-dsh-mobile-frame] > [data-side] {
    display: none;
  }
  [data-dsh-mobile-backdrop] {
    position: absolute;
    inset: 0;
    z-index: 29;
    background: rgb(0 0 0 / 0.4);
  }
}
`

    /**
     * The live frame: the connected grid element carrying the inline track
     * template. The connection check matters — other plugins freeze panel
     * snapshots by cloning subtrees, and a detached clone must never win.
     */
    const findFrame = () => [...document.querySelectorAll('[class*="frame"]')].find((el) => el.isConnected && el.style.gridTemplateColumns !== '') ?? null
    /**
     * The left column width: the frame's solved track in BOTH states — the
     * full drawer width while expanded, the native 56px icon rail while
     * collapsed (the rail stays visible so the expand toggle is reachable).
     */
    const leftWidth = (frame) => parseFloat(frame.style.gridTemplateColumns) || 0
    /** @param {Element|null} frame @returns {Element|null} the expanded right panel, if any. */
    const rightPanel = (frame) => frame?.querySelector('[data-sidebar-right-panel][data-sidebar-right-open]') ?? null

    /**
     * Client plugin body.
     * @param {{ effect: Function, layout: { toggleSidebar: Function } }} ctx - client root context.
     */
    function apply(ctx) {
      ctx.effect(() => {
        for (const stale of document.querySelectorAll(`style[data-plugin-css="${CSS_ID}"]`)) stale.remove()
        const tag = document.createElement('style')
        tag.dataset.plugin = '@gitsang/dsh-mobile'
        tag.dataset.pluginCss = CSS_ID
        tag.textContent = CSS
        document.head.appendChild(tag)
        return () => tag.remove()
      }, 'dsh-mobile: drawer styles')

      ctx.effect(() => {
        const media = matchMedia(SCOPE)
        const backdrop = document.createElement('div')
        backdrop.dataset.dshMobileBackdrop = ''
        let frame = null
        let raf = 0

        /** One per-frame pass: publish the solved left width, manage the backdrop. */
        const sync = () => {
          raf = 0
          const next = findFrame()
          if (frame !== next) {
            frame?.removeAttribute('data-dsh-mobile-frame')
            frame?.style.removeProperty('--dsh-mobile-left-w')
            frame = next
          }
          if (frame === null) return
          if (!media.matches) {
            frame.removeAttribute('data-dsh-mobile-frame')
            frame.style.removeProperty('--dsh-mobile-left-w')
            backdrop.remove()
            return
          }
          frame.setAttribute('data-dsh-mobile-frame', '')
          const track = leftWidth(frame)
          frame.style.setProperty('--dsh-mobile-left-w', `${track}px`)
          const expanded = !frame.hasAttribute('data-sidebar-collapsed')
          if (expanded || rightPanel(frame) !== null) {
            if (backdrop.parentNode !== frame) frame.appendChild(backdrop)
          } else {
            backdrop.remove()
          }
        }
        const schedule = () => { raf ||= requestAnimationFrame(sync) }

        const onClick = (event) => {
          if (event.target !== backdrop || frame === null) return
          const panel = rightPanel(frame)
          if (panel !== null) {
            panel.querySelector('[data-sidebar-right-toggle]')?.click()
          } else if (!frame.hasAttribute('data-sidebar-collapsed')) {
            ctx.layout.toggleSidebar()
          }
        }

        const observer = new MutationObserver(schedule)
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['style', 'data-sidebar-collapsed', 'data-sidebar-right-open', 'data-sidebar-right-panel'],
        })
        media.addEventListener('change', schedule)
        backdrop.addEventListener('click', onClick)
        schedule()

        return () => {
          observer.disconnect()
          media.removeEventListener('change', schedule)
          backdrop.removeEventListener('click', onClick)
          if (raf !== 0) cancelAnimationFrame(raf)
          backdrop.remove()
          frame?.removeAttribute('data-dsh-mobile-frame')
          frame?.style.removeProperty('--dsh-mobile-left-w')
        }
      }, 'dsh-mobile: drawer backdrop + width sync')
    }

    exports.apply = apply
    exports.inject = ['layout']
    return module.exports
  },
})