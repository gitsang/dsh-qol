# @gitsang/dsh-mobile

Minimal mobile adaptation for the DSH web UI. Two features, nothing else:

1. **Overlay drawers** — on touch devices below 1024px (the host's own sidebar
   auto-collapse breakpoint), an expanded left sidebar or right panel floats
   over the conversation instead of squeezing it. The native sidebar
   components, toggles, widths, and slide animations are untouched; a tap on
   the backdrop closes the open drawer through the host's own actions.
   Desktop (fine pointer) is a complete no-op.
2. **Transparent JSON compression** — the host half patches
   `http.ServerResponse.prototype` so JSON responses ≥ 4 KiB are served
   brotli (quality 5) or gzip (level 6) per `Accept-Encoding`. Long-session
   history pages shrink by an order of magnitude; browsers decompress
   transparently. SSE, binary, small, and already-encoded responses pass
   through untouched. The patch is restored on plugin unload.

## Install

As part of the `@gitsang/dsh-qol` bundle (row id `mobile`), or standalone:

```sh
dsh plugin --profile web add @gitsang/dsh-mobile
```

## Test

```sh
node --test test/*.test.mjs
```

## License

MIT