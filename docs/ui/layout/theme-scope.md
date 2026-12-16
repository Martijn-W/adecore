# ThemeScope

A subtree in one side of the theme, whatever side the window is in: a preview of the light theme in a dark window, or a document drawn dark for a print or a picture while the app stays light.

```tsx
import { ThemeScope, useThemeScope } from '@adecore/ui';
```

<Demo src="layout/theme-scope" />

`ThemeScope` writes `data-theme` on its element, so the tokens and the `dark:` variant inside follow it (see [Theme](/ui/guide/theme)). It also tells the side through React context, for what draws in script and cannot read CSS: highlighted code, a diff or a diagram in a chat takes the side of the nearest scope over the one its host gives.

The element brings no ground of its own. Give it `bg-surface text-text` or the ground it stands for, so the side shows behind its content.

```tsx
<ThemeScope theme="dark" className="bg-surface p-4 text-text">
    <Document />
</ThemeScope>
```

## Props

| Prop | Type | Default | |
| --- | --- | --- | --- |
| `theme` | `'light' \| 'dark'` | | Required. The side everything inside draws in. |

`ThemeScope` takes the props of a `<div>`, plus `render`. A `data-theme` you pass yourself, as a prop or on the `render` element, loses to `theme`, so the CSS and the context always tell the same side. `ThemeScopeProps` and `ThemeSide` are exported types.

## Reading the side

`useThemeScope()` returns the side of the nearest scope, or `null` outside any, where the window's own theme holds. A component that draws in script asks it first and falls back to the app's theme:

```tsx
const side = useThemeScope() ?? appTheme;
```

Scopes nest, and the nearest one wins, to three deep from `<html>` for the CSS.

## Popups

Every popup, menu, tooltip and dialog portals to `<body>` (see [Floating layers](/ui/utilities/floating-layers)), so one opened from inside a scope draws in the window's theme, while the context still tells the scope's side to what it holds. When a popup has to match, make its popup element the scope through `render`, so its ground, border and shadow follow too, not only what it holds:

```tsx
<Menu.Popup render={<ThemeScope theme="dark" />}>
    <Menu.Item>Copy</Menu.Item>
</Menu.Popup>
```

`Menu.Popup`, `ContextMenu.Popup`, `Popover.Popup`, `PreviewCard.Popup` and `Dialog.Popup` take `render`. A [`Tooltip`](/ui/overlays/tooltip) has no popup element to hand one, so a tooltip always draws in the window's theme. A scope inside the popup, around its content, leaves the surface of the popup in the window's theme.
