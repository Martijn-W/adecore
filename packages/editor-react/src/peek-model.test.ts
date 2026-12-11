import './test-setup.ts';
import { describe, expect, test } from 'bun:test';
import { definitionSnippetOf, distinguishingFolders, highlightedLinesOf, peekFilesOf, snippetOf, visualColumnOf } from './peek-model.ts';

const at = (line: number, character: number) => ({ line, character });
const place = (uri: string, line: number) => ({ uri, range: { start: at(line, 2), end: at(line, 6) } });

describe('the places of a peek', () => {
    test('groups by file with the open file first, the others in the order given, and each file by line', () => {
        const texts: Record<string, string> = { 'file:///a.ts': 'one\n  two\nthree', 'file:///b.ts': 'x\n\ty\nz' };
        const files = peekFilesOf([place('file:///b.ts', 1), place('file:///a.ts', 2), place('file:///a.ts', 1)], 'file:///a.ts', (uri) => texts[uri] ?? null);

        expect(files.map((file) => file.uri)).toEqual(['file:///a.ts', 'file:///b.ts']);
        expect(files[0]!.places.map((entry) => [entry.id, entry.line, entry.text])).toEqual([
            ['0:0', 1, 'two'],
            ['0:1', 2, 'three']
        ]);
        expect(files[1]!.places[0]).toMatchObject({ id: '1:0', text: 'y' });
    });

    test('has no line for a file whose text is not at hand', () => {
        expect(peekFilesOf([place('file:///a.ts', 1)], 'file:///x.ts', () => null)[0]!.places[0]!.text).toBe('');
    });

    test('finds the name in the trimmed line of a place', () => {
        const files = peekFilesOf([place('file:///a.ts', 1), place('file:///a.ts', 2)], 'file:///a.ts', () => 'one\n  two\nxx');

        expect(files[0]!.places.map((entry) => entry.name)).toEqual([{ start: 0, end: 3 }, null]);
        expect(peekFilesOf([place('file:///a.ts', 1)], 'file:///a.ts', () => null)[0]!.places[0]!.name).toBeNull();
    });

    test('takes a few lines around the reference for the preview', () => {
        const text = Array.from({ length: 30 }, (_, index) => `line ${index}`).join('\n');
        const snippet = snippetOf(text, 15, place('', 15).range);

        expect(snippet.startLine).toBe(12);
        expect(snippet.text.split('\n')).toHaveLength(12);
        expect(snippet.text.split('\n')[snippet.active]).toBe('line 15');
        expect(snippet.name).toEqual({ start: 2, end: 6 });
        expect(snippetOf(text, 1, place('', 1).range)).toMatchObject({ startLine: 0, active: 1 });
        expect(snippetOf('a\nb', 1, place('', 1).range).text).toBe('a\nb');
    });

    test('counts a tab as the stop it reaches', () => {
        expect(visualColumnOf('\t\tfoo', 2, 4)).toBe(8);
        expect(visualColumnOf('a\tb', 2, 4)).toBe(4);
        expect(visualColumnOf('abc', 9, 4)).toBe(3);
    });
});

describe('definitionSnippetOf', () => {
    const text = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n');

    const at = (line: number) => ({ line, character: 0 });

    const range = { start: at(0), end: at(0) };

    test('takes the lines of the declaration, and a screenful of a long one', () => {
        expect(definitionSnippetOf(text, 5, { start: at(4), end: at(8) }, range)).toMatchObject({
            startLine: 4,
            active: 1,
            text: 'line 4\nline 5\nline 6\nline 7\nline 8'
        });

        const long = definitionSnippetOf(text, 5, { start: at(4), end: at(50) }, range);

        expect(long.text.split('\n')).toHaveLength(25);
    });

    test('starts a little above the name when the server gave no declaration', () => {
        expect(definitionSnippetOf(text, 10, null, range)).toMatchObject({ startLine: 8, active: 2 });
        expect(definitionSnippetOf(text, 0, null, range).startLine).toBe(0);
    });
});

describe('highlightedLinesOf', () => {
    const code = (...lines: string[]) =>
        `<pre class="shiki github-light" style="color:#24292e"><code>${lines.map((line) => `<span class="line">${line}</span>`).join('\n')}</code></pre>`;

    test('gives the markup inside each line, nested tokens and empty lines included', () => {
        expect(highlightedLinesOf(code('<span style="color:#d73a49">const</span> a = 1;', '', '<span style="color:#6a737d">// x</span>'), 3)).toEqual([
            '<span style="color:#d73a49">const</span> a = 1;',
            '',
            '<span style="color:#6a737d">// x</span>'
        ]);
    });

    test('gives nothing when the lines do not add up to what was asked, or the code is not highlighted markup', () => {
        expect(highlightedLinesOf(code('a', 'b'), 3)).toBeNull();
        expect(highlightedLinesOf('const a = 1;', 1)).toBeNull();
        expect(highlightedLinesOf('<pre><code>plain text</code></pre>', 1)).toBeNull();
    });
});

describe('distinguishingFolders', () => {
    test('shows the folders that tell files with one name apart, and nothing for a name of its own', () => {
        expect(distinguishingFolders(['src/a/TestData.php', 'src/b/TestData.php', 'src/Other.php'])).toEqual(['a', 'b', '']);
    });

    test('goes up as many folders as it takes', () => {
        expect(distinguishingFolders(['tests/one/Fixtures/Data.php', 'tests/two/Fixtures/Data.php', 'tests/one/Data.php'])).toEqual([
            'one/Fixtures',
            'two/Fixtures',
            'one'
        ]);
    });

    test('repeated paths do not compete and a suffix can be the entire shorter path', () => {
        expect(distinguishingFolders(['src/index.ts', 'pkg/src/index.ts', 'src/index.ts', 'lib/a.ts', 'lib/a.ts'])).toEqual(['src', 'pkg/src', 'src', '', '']);
    });

    test('tells a file in the root from one in a folder', () => {
        expect(distinguishingFolders(['a.ts', 'src/a.ts'])).toEqual(['', 'src']);
    });
});
