---
paths:
  - "packages/electron/src/renderer/**/*.tsx"
  - "packages/runtime/src/**/*.tsx"
  - "packages/collab-client/src/**/*.tsx"
  - "packages/extensions/**/*.tsx"
---

## Use @floating-ui/react for all popover, tooltip, and menu positioning

Never hand-compute `position: fixed` coordinates from `getBoundingClientRect()` and `window.innerHeight`; it breaks at viewport edges, inside transformed containers, and on scroll.

- Always render through `FloatingPortal` to escape `overflow: hidden`.
- Context menus add `useDismiss`, `useRole('menu')`, and `useInteractions`.
