import type { RenderOptions } from 'pele';

/* The variable of Pele each token of the theme fills. Borders carry an alpha, so every color is resolved over the ground. */
export const DIAGRAM_TOKENS: Readonly<Record<string, string>> = {
    '--pele-bg': '--chat-code-bg',
    '--pele-fg': '--text',
    '--pele-muted': '--text-muted',
    '--pele-line': '--text-muted',
    '--pele-surface': '--surface-raised',
    '--pele-surface-alt': '--surface',
    '--pele-border': '--border-strong',
    '--pele-accent': '--accent',
    '--pele-critical': '--status-error',
    '--pele-series-1': '--accent',
    '--pele-series-2': '--chart-2',
    '--pele-series-3': '--chart-3',
    '--pele-series-4': '--chart-4',
    '--pele-series-5': '--chart-5',
    '--pele-series-6': '--chart-6'
};

export const GROUND_TOKEN = DIAGRAM_TOKENS['--pele-bg']!;

export interface DiagramFont {
    family: string;
    mono: string;
    size: number;
}

export interface DiagramLayout {
    svg: string;
    width: number;
    height: number;
}

const MAX_LAYOUTS = 64;

/* What a source laid out to in a font. A row that scrolls back in draws from it before its first paint, so it keeps its height. */
const layouts = new Map<string, DiagramLayout>();

/* Which source in which font a drawing is of, so a block tells a drawing of what it shows now from one it still shows. */
export function layoutKey(source: string, font: DiagramFont): string {
    return `${font.family}\0${font.mono}\0${font.size}\0${source}`;
}

export function knownLayout(source: string, font: DiagramFont): DiagramLayout | undefined {
    const key = layoutKey(source, font);
    const known = layouts.get(key);

    if (known !== undefined) {
        // A layout that was asked for goes to the end, so the one unused longest falls out first.
        layouts.delete(key);
        layouts.set(key, known);
    }

    return known;
}

export function rememberLayout(source: string, font: DiagramFont, layout: DiagramLayout): void {
    const key = layoutKey(source, font);
    layouts.delete(key);
    layouts.set(key, layout);

    const oldest = layouts.keys().next();

    if (layouts.size > MAX_LAYOUTS && !oldest.done) {
        layouts.delete(oldest.value);
    }
}

/* Drops every layout kept, so a test draws its own. */
export function forgetDiagramLayouts(): void {
    layouts.clear();
}

/*
 * At the size it was laid out at, since an image has no container to shrink to. No links and no images, and no
 * math or icon resolver, which are the only markup Pele inserts unfiltered. What comes out is drawn as an image as
 * well, which never runs script and loads nothing, whatever the text of the diagram says.
 */
export function renderOptions(font: DiagramFont, idPrefix: string): RenderOptions {
    return {
        responsive: false,
        idPrefix,
        fontFamily: font.family,
        fontFamilyMono: font.mono,
        fontSize: font.size,
        links: false,
        images: false
    };
}

const ROOT = /<svg\b[^>]*>/;
const STYLE = /\sstyle="/;

function attributeText(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/*
 * The drawing with the colors set on its root. An image does not see the variables of the page, so they are
 * written in, and a change of the theme only writes them again.
 */
export function themedSvg(svg: string, colors: Readonly<Record<string, string>>): string {
    const root = ROOT.exec(svg);

    if (root === null) {
        return svg;
    }

    const variables = attributeText(
        Object.entries(colors)
            .map(([name, value]) => `${name}:${value};`)
            .join('')
    );

    const tag = STYLE.test(root[0]) ? root[0].replace(STYLE, (style) => style + variables) : root[0].replace(/^<svg\b/, `<svg style="${variables}"`);

    return svg.slice(0, root.index) + tag + svg.slice(root.index + root[0].length);
}

export function svgDataUrl(svg: string): string {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
