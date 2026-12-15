import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderRegistry } from '../providers/registry.ts';
import { claudeProvider } from '../testing/providers.ts';
import { AttachmentStore } from './attachment-store.ts';
import { ChatCore } from './chat-core.ts';
import { ChatStore } from './chat-store.ts';

const providers = new ProviderRegistry({
    detect: async () => ({ installed: true, version: 'test' }),
    providers: [
        {
            ...claudeProvider,
            createBackend: () => ({
                running: true,
                pid: null,
                start: async () => undefined,
                sendTurn: () => undefined,
                compact: () => undefined,
                interrupt: () => undefined,
                respondApproval: () => false,
                respondQuestion: () => false,
                stop: () => undefined,
                dispose: async () => undefined
            })
        }
    ]
});

test('a send repeated under its request id answers as the first and sends nothing twice', async () => {
    const home = await mkdtemp(join(tmpdir(), 'adecore-send-repeat-'));
    const attachments = new AttachmentStore(home);
    const manager = new ChatCore({ attachments, store: new ChatStore(home, { attachments }), providers });

    try {
        await manager.create({ chatId: 'chat', cwd: home });
        const first = await manager.send('chat', 'Set up the API', {}, [], 'request-1');
        // The answer was lost with the connection; the client sends the same message again.
        const repeat = await manager.send('chat', 'Set up the API', {}, [], 'request-1');
        const other = await manager.send('chat', 'Then the tests', {}, [], 'request-2');

        expect(repeat).toEqual(first);
        expect(other.turnId).not.toBe(first.turnId);
        expect(
            manager
                .get('chat')
                ?.thread.list()
                .filter((item) => item.kind === 'user')
                .map((item) => item.kind === 'user' && item.text)
        ).toEqual(['Set up the API']);
        expect(manager.get('chat')?.info.queue?.map((message) => message.text)).toEqual(['Then the tests']);
    } finally {
        await manager.shutdown();
        await rm(home, { recursive: true, force: true });
    }
});
