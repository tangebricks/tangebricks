# Brand files

The tangebricks "tb" mark (two interlocking letters, tongue and groove). It is the product icon **for now**: it may change
before 1.0. Every file is an SVG with outlined paths (no live fonts), minified with svgo.

| File | What it is |
| --- | --- |
| `mark.svg` | The tb mark, platinum gradient, transparent background. For dark backgrounds. |
| `mark-mono-white.svg` | The mark in flat white. |
| `mark-mono-black.svg` | The mark in flat black, for light backgrounds. |
| `app-icon.svg` | 1024px rounded-square app icon: platinum mark on black. Studio's `favicon.svg` is this file. |
| `app-icon-maskable.svg` | Full-bleed square with the mark inside the maskable safe zone (Android adaptive icons). |
| `lockup-horizontal.svg` | Mark and "tangebricks" wordmark, platinum, for dark backgrounds. |
| `lockup-horizontal-on-light.svg` | The same lockup in near-black, for light backgrounds. |

Studio's icons in `apps/studio-web/public/` (`favicon.ico`, `apple-touch-icon.png`, `icons/icon-192.png`,
`icons/icon-512.png`, `icons/icon-maskable-512.png`) are PNG renders of `app-icon.svg` and `app-icon-maskable.svg`;
`apple-touch-icon.png` is `app-icon.svg` drawn square (iOS rounds the corners itself).
