import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { useThemeScope } from './theme-scope.ts';
import { ThemeScope } from './ThemeScope.tsx';

function Side() {
    return <span>{useThemeScope() ?? 'window'}</span>;
}

describe('a theme scope', () => {
    test('writes its side on its element, which a caller cannot override', () => {
        const markup = renderToStaticMarkup(
            <ThemeScope theme="dark" className="bg-surface" data-theme="light">
                text
            </ThemeScope>
        );

        expect(markup).toBe('<div class="bg-surface" data-theme="dark">text</div>');
    });

    test('tells what stands inside its side, and the nearest scope wins', () => {
        const markup = renderToStaticMarkup(
            <>
                <Side />
                <ThemeScope theme="light">
                    <Side />
                    <ThemeScope theme="dark">
                        <Side />
                    </ThemeScope>
                </ThemeScope>
            </>
        );

        expect(markup).toBe('<span>window</span><div data-theme="light"><span>light</span><div data-theme="dark"><span>dark</span></div></div>');
    });

    test('draws as the element it is handed', () => {
        const markup = renderToStaticMarkup(
            <ThemeScope theme="light" render={<article />}>
                <Side />
            </ThemeScope>
        );

        expect(markup).toBe('<article data-theme="light"><span>light</span></article>');
    });
});
