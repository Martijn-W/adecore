# Theme

`@adecore/ui/theme.css` holds the tokens every component draws with. Each color token has a light and a dark value, switched by `data-theme="light"` or `data-theme="dark"` on `<html>`.

`data-theme` also works on any element inside the page, as a scope: a light subtree in a dark window, such as a message drawn on white as its sender made it, or a dark one in a light window. The tokens and the `dark:` variant follow the nearest scope, up to three scopes deep from `<html>`.

```tsx
<article data-theme="light" className="bg-surface text-text">
    {/* Components in here draw their light look, also when the window is dark. */}
</article>
```

The attribute reaches only the CSS. [`ThemeScope`](/ui/layout/theme-scope) writes it and tells the side through context as well, so what draws in script, such as highlighted code or a diagram, follows the scope too.

The theme maps the tokens onto Tailwind utilities (`bg-surface`, `text-text-muted`, `border-border`, `shadow-float`) and clears Tailwind's default palette with `--color-*: initial`. Components and your app can reach only these colors until you add your own.

## Ground and surfaces

`--bg` is the page. Panels and cards are `--surface`; popups, menus and dialogs float on `--surface-raised`. `--surface-sunken` is the recessed track of a segmented control, or a field without a box. `--track` is what a bar or ring fills, an alpha that holds on any surface. `--surface-hover` is lighter than `--surface-active`, so pressed outranks hover. `--field` is what a person types or picks in, a step lighter than the panel in the dark theme. `--thumb` is the knob of a slider or switch, set apart from its track in both themes. `--scrollbar-thumb`, `--scrollbar-thumb-hover`, `--scrollbar-thumb-active` and `--scrollbar-track` color the overlay bars of a [`ScrollArea`](/ui/layout/scroll-area), alphas over whatever the bar floats on.

<TokenTable group="ground" />

## Borders

A border is an alpha over whatever is behind it, never a gray of its own (see [Principles](/ui/guide/principles#borders-are-alpha)). `--border-soft` is the hairline between rows, `--border-strong` the outline of a control that has to read as one.

<TokenTable group="border" />

`--separator` is opaque and fills the space between separated panels. To match borders to those gaps, set `--border: var(--separator)` in both theme scopes.

## Text

<TokenTable group="text" />

## Accent

The accent marks the primary button, the focus outline, a picked choice and the text selection. The default is a neutral blue; your app sets its own ([below](#your-own-accent)).

`--accent-on-surface` is the accent as text, an icon or the focus outline on a ground. It is the accent itself until an app sets a version that reads on its surface. `text-accent` and the focus outline take it; `bg-accent` and `border-accent` keep the exact accent.

<TokenTable group="accent" />

## Status

Four tokens mark the state something is in (running, waiting on a person, idle, failed). `--positive` fills a step that went well.

<TokenTable group="status" />

## Shadows

`--float-shadow` lifts everything that floats: menus, dialogs, tooltips, toasts. `--raised-shadow` is the small lift of a picked segment off its track, and `--thumb-shadow` the edge and lift of a thumb.

<TokenTable group="shadow" />

## Media

These tokens color a control drawn over a picture, such as the handle of a [`Wipe`](/ui/layout/wipe). They keep one value in both themes.

<TokenTable group="media" />

## Chart series

Chart series colors in order: the accent, then orange, aqua, yellow, magenta and green. The order is checked for color vision deficiency on both grounds. A series without its own tone takes the next one, as in [`@adecore/charts`](/charts/).

<TokenTable group="chart" />

## File icons

The palette [`FileIcon`](/ui/display/file-icon) colors file types with. The theme never tints a file icon, so TypeScript stays blue everywhere.

<TokenTable group="file-icon" />

## Layers

All z-indexes live here, so a new popup takes a named step instead of a number. A dialog sits under the menus and selects it opens, tooltips over both, and the [shortcut hints](/ui/display/shortcut-hints) over everything. Reach a step with `z-(--z-popup)`.

<TokenTable group="layer" />

<TokenTable group="other" />

## Type scale

Sizes are rem, rounded to whole pixels, against the font size your app sets on `<html>`. 15px reads well in a desktop app. Code keeps an absolute size.

`2xs` (12px at a 15px root) is only for a small label in a row of `xs`, such as a [`Pill`](/ui/actions/pill). Nothing goes below it.

<TokenTable group="type" />

<TokenTable group="leading" />

## Radius

<TokenTable group="radius" />

## Code

Code (an editor, a grid of database values, a statement) has one size apart from the type scale. `--code-font-size` and `--code-line-height` default to `--text-code` and its line height. Set them on `<html>`, for example from an editor font setting, and every code view follows. Utilities reach them as `text-(length:--code-font-size)` and `leading-(--code-line-height)`.

<TokenTable group="code" />

## Spacing and fonts

The spacing unit is rounded, so every step lands on a whole pixel. Override `--font-mono` on `<html>` when a person picks a monospace font; `font-mono` follows.

<TokenTable group="spacing" />

<TokenTable group="font" />

## Your own accent

Set the accent after the theme import, in both forms. `--accent-rgb` is the same color as channels, for tokens that add an alpha, such as the text selection.

```css
@import "tailwindcss";
@import "@adecore/ui/theme.css";

:root {
    --accent: #7c3aed;
    --accent-rgb: 124 58 237;
}
```

`--accent-soft` follows by itself. Set `--accent-text` if white does not read on your accent, and `--accent-on-surface` if the accent itself does not reach 3:1 against `--surface` as text or as the focus outline. For a separate dark accent, repeat the rule under `[data-theme="dark"]`.

## Your own colors

Add a token in both themes and map it onto a Tailwind color:

```css
:root, [data-theme="light"] {
    --brand: #0f766e;
}

[data-theme="dark"] {
    --brand: #2dd4bf;
}

@theme inline {
    --color-brand: var(--brand);
}
```

Now `bg-brand`, `text-brand` and `border-brand/40` exist. `inline` makes the utility follow `data-theme`. A token derived with `var()` resolves where it is declared, so declare it in the same rule as the tokens it reads.

## Rules the utilities cannot write

A few classes cover what a utility cannot express: Base UI state attributes, pseudo-elements, keyframes. Use them for something that has to look like a component.

| Class | What it draws |
| --- | --- |
| `.icon-btn`, `.icon-btn-sm`, `.icon-btn-xs`, `.icon-btn-2xs` | The square of an icon button and its pressed and disabled states. |
| `.field`, `.field-sm` | A text field's border, height and focus outline. |
| `.menu-popup`, `.picker-popup`, `.menu-item` | A menu's surface and a row in it, with its highlighted and disabled states. |
| `.cursor-row` | A row of a list the arrow keys walk that is not a Base UI menu, with `data-active="true"` on the current one. |
| `.dialog-popup`, `.dialog-backdrop`, `.lightbox-frame`, `.lightbox-backdrop` | A dialog's surface and dim, and a dialog that shows only a picture. |
| `.tooltip-positioner`, `.tooltip-popup` | A tooltip that fades in from the side of its trigger. |
| `.focus-ring`, `.focus-ring-within` | The keyboard focus outline on something that is not a button, or on a card around a focused field. |
| `.scroll-fade-x`, `.scroll-fade-top` | A fade at an edge that still hides content, switched on by `data-fade-start` and `data-fade-end`. `.scroll-fade-x` takes its width from `--fade-size`. |
| `.file-icon` | A file icon outside the tree: the hue the sprite gives its file type, or the muted text color. |

Every class sits in Tailwind's `components` layer, so a utility on the same element still wins.
