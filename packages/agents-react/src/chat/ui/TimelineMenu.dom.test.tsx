import { afterEach, expect, test } from 'bun:test';
import type { ChatToolItem, ChatWorkflow } from '@adecore/agent-contracts';
import { ContextMenu, UIProvider } from '@adecore/ui';
import i18next from 'i18next';
import { act, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ChatHostProvider, type ChatHost } from '../../host/host';
import { ChatScopeContext, type ChatScope } from '../../scope';
import { EMPTY_TARGET, readTimelineTarget, type TimelineTarget } from '../logic/timeline-target';
import { Markdown } from './Markdown';
import { ReferenceLookupContext } from './reference-lookup';
import { ReferenceChip } from './ReferenceChip';
import { WorkflowRow } from './rows/WorkflowRow';
import { WorkRow } from './rows/WorkRows';
import { TimelineMenuPopup } from './TimelineMenu';

const scope = {
    id: 'menu-test',
    keyOf: (chatId: string) => `menu-test/${chatId}`,
    owns: (key: string) => key.startsWith('menu-test/'),
    transport: { status: 'open', request: async () => ({}), on: () => () => {}, subscribeStatus: () => () => {} }
} as unknown as ChatScope;

const command: ChatToolItem = {
    id: 'tool',
    kind: 'tool',
    createdAt: 1,
    turnId: 'turn',
    toolUseId: 'call',
    name: 'Bash',
    input: { command: 'make build' },
    output: 'done\n',
    state: 'done',
    parentToolUseId: null
};

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    root = null;
    container = null;
});

/* A thread as `Timeline` wires it: the trigger reads what the right-click landed on, the popup draws it. */
function Thread({ children }: { children: ReactNode }) {
    const thread = useRef<HTMLDivElement>(null);
    const [target, setTarget] = useState<TimelineTarget>(EMPTY_TARGET);

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger ref={thread} onContextMenu={(event) => setTarget(readTimelineTarget(event.target as HTMLElement, thread.current, []))}>
                {children}
            </ContextMenu.Trigger>
            <TimelineMenuPopup target={target} thread={thread} />
        </ContextMenu.Root>
    );
}

async function mount(children: ReactNode, host: Partial<ChatHost> = {}): Promise<void> {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    await act(async () =>
        root?.render(
            <UIProvider i18n={i18next}>
                <ChatHostProvider host={host}>
                    <ChatScopeContext.Provider value={scope}>
                        <Thread>{children}</Thread>
                    </ChatScopeContext.Provider>
                </ChatHostProvider>
            </UIProvider>
        )
    );
}

/* The words of the menu a right-click on `element` opens, a line for every separator. */
async function menuOn(element: Element): Promise<string[]> {
    await act(async () => {
        element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 10, clientY: 10 }));
    });

    const menu = document.querySelector('[role="menu"]');

    // A row's own text is its name; the shortcut beside it is an element.
    const nameOf = (row: Element): string =>
        [...row.childNodes]
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent)
            .join('')
            .trim();

    return [...(menu?.querySelectorAll('[role="menuitem"], [role="separator"]') ?? [])].map((row) =>
        row.getAttribute('role') === 'separator' ? '---' : nameOf(row)
    );
}

function find(text: string): Element {
    const element = [...(container?.querySelectorAll('*') ?? [])].findLast((candidate) => candidate.textContent === text);

    if (element === undefined) {
        throw new Error(`Nothing on the page reads "${text}"`);
    }

    return element;
}

test('plain text offers only to copy and to select', async () => {
    await mount(<Markdown text="Just words" />);

    expect(await menuOn(find('Just words'))).toEqual(['Copy', '---', 'Select all']);
});

test('a link that leaves the app opens and copies', async () => {
    await mount(<Markdown text="Read [the docs](https://example.com/docs) first" />);

    expect(await menuOn(find('the docs'))).toEqual(['Open link', '---', 'Copy', 'Copy link', '---', 'Select all']);
});

test('a call that ran a command copies it', async () => {
    await mount(<WorkRow tool={command} />);

    expect(await menuOn(find('make build'))).toEqual(['Copy', 'Copy command', '---', 'Select all']);
});

test('a reference that opens somewhere offers Open first', async () => {
    const opened: string[] = [];

    await mount(
        <ReferenceLookupContext value={{ items: [{ id: 'view-1', kind: 'note', name: 'Plan', group: 'views' }], open: (id) => void opened.push(id) }}>
            <ReferenceChip id="view-1" />
        </ReferenceLookupContext>
    );

    expect(await menuOn(find('#Plan'))).toEqual(['Open', '---', 'Copy', '---', 'Select all']);

    await act(async () => {
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((row) => row.textContent?.includes('Open'))?.click();
    });

    expect(opened).toEqual(['view-1']);
});

test('a workflow offers Stop last, and only while it runs', async () => {
    const running: ChatToolItem = { ...command, id: 'flow', name: 'Workflow', input: {}, output: null, state: 'running' };
    const workflow: ChatWorkflow = { taskId: 'task', name: 'Release', agents: [], phases: [] };

    await mount(<WorkflowRow chatId="chat" tool={running} workflow={workflow} />);
    expect(await menuOn(find('Workflow running'))).toEqual(['Copy', '---', 'Select all', '---', 'Stop']);

    await act(async () => root?.unmount());
    await mount(<WorkflowRow chatId="chat" tool={{ ...running, state: 'done' }} workflow={workflow} />);
    expect(await menuOn(find('Workflow done'))).toEqual(['Copy', '---', 'Select all']);
});
