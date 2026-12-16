import { expect, test } from 'bun:test';
import { ThemeScope } from '@adecore/ui';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatHostProvider, type ChatHostLayer } from './host';
import { useHostCodeMode } from './host-hooks';

function Mode() {
    return <span>{useHostCodeMode()}</span>;
}

const darkHost: ChatHostLayer = {
    code: { useMode: () => 'dark', useThemes: () => ({ light: 'github-light', dark: 'github-dark' }), custom: [] }
};

test('code draws in the side the host gives outside any theme scope', () => {
    expect(
        renderToStaticMarkup(
            <ChatHostProvider host={darkHost}>
                <Mode />
            </ChatHostProvider>
        )
    ).toBe('<span>dark</span>');
});

test('code draws in the side of the nearest theme scope over the one the host gives', () => {
    const markup = renderToStaticMarkup(
        <ChatHostProvider host={darkHost}>
            <ThemeScope theme="light">
                <Mode />
                <ThemeScope theme="dark">
                    <Mode />
                </ThemeScope>
            </ThemeScope>
        </ChatHostProvider>
    );

    expect(markup).toBe('<div data-theme="light"><span>light</span><div data-theme="dark"><span>dark</span></div></div>');
});

test('a host inside a theme scope still yields to the scope', () => {
    const markup = renderToStaticMarkup(
        <ThemeScope theme="light">
            <ChatHostProvider host={darkHost}>
                <Mode />
            </ChatHostProvider>
        </ThemeScope>
    );

    expect(markup).toBe('<div data-theme="light"><span>light</span></div>');
});
