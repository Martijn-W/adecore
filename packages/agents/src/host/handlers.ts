import type { AGENT_REQUEST_SCHEMAS, AgentRequestType, ChatInfo } from '@adecore/agent-contracts';
import type { z } from 'zod';
import { ChatError } from '../chat-error.ts';
import type { ChatCore } from '../chat/chat-core.ts';
import type { ProviderAccountsService } from '../providers/accounts/service.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { UsageMonitor } from '../usage/limits/monitor.ts';
import type { UsageService } from '../usage/usage-service.ts';

type AgentRequestMap = {
    [T in AgentRequestType]: {
        payload: z.infer<(typeof AGENT_REQUEST_SCHEMAS)[T]['payload']>;
        result: z.infer<(typeof AGENT_REQUEST_SCHEMAS)[T]['result']>;
    };
};

export type AgentHandler<T extends AgentRequestType> = (
    payload: AgentRequestMap[T]['payload'],
    clientId: string
) => AgentRequestMap[T]['result'] | Promise<AgentRequestMap[T]['result']>;

export type AgentHandlers = { [T in AgentRequestType]: AgentHandler<T> };

type AccountRequestType = Extract<AgentRequestType, `accounts.${string}`>;
type UsageRequestType = Extract<AgentRequestType, `usage.${string}`>;
type ChatRequestType = Exclude<AgentRequestType, AccountRequestType | UsageRequestType>;

// A fork lands on a canvas and a summary goes back along its line, which a host of chats alone does not have.
function unsupported(what: string) {
    return (): never => {
        throw new ChatError('chat-unsupported', `This host does not ${what}`);
    };
}

// `slashCommands` stays, empty, since a client that validates `ChatInfo` whole requires it.
function withoutCommands({ skills: _skills, ...info }: ChatInfo): ChatInfo {
    return { ...info, slashCommands: [] };
}

/* The chat requests over a core, including the ones only a host with more than chats can answer, which say so. */
export function chatHandlers(chats: ChatCore, providers: ProviderRegistry): { [T in ChatRequestType]: AgentHandler<T> } {
    return {
        'provider.list': async () => ({ providers: await providers.list() }),
        'chat.create': (payload) => chats.create(payload),
        'chat.configure': (payload) => chats.configure(payload),
        // What a chat the host starts on its own is made with, while this client is connected.
        'chat.setPreferences': (payload, clientId) => {
            chats.composerPreferences.set(clientId, payload);

            return {};
        },
        'chat.attach': (payload, clientId) => chats.attachWithBookmarks(payload.chatId, clientId, payload.historyLimit, payload.since, payload.create),
        'chat.history': (payload) => chats.history(payload.chatId, payload.cursor, payload.limit),
        'chat.subagent': (payload, clientId) => chats.subagent(clientId, payload),
        'chat.stopSubagent': async (payload) => {
            await chats.stopSubagent(payload.chatId, payload.toolUseId);

            return {};
        },
        'chat.stopTask': async (payload) => {
            await chats.stopTask(payload.chatId, payload.taskId);

            return {};
        },
        'chat.goal': async (payload) => {
            await chats.goal(payload.chatId, payload.action);

            return {};
        },
        'chat.detach': (payload, clientId) => {
            chats.detach(payload.chatId, clientId);

            return {};
        },
        'chat.send': (payload) =>
            chats.send(
                payload.chatId,
                payload.text,
                {
                    delivery: payload.delivery,
                    mentions: payload.mentions,
                    skills: payload.skills,
                    chats: payload.chats,
                    quoteSource: payload.quoteSource,
                    references: payload.references
                },
                payload.attachments,
                payload.requestId
            ),
        'chat.uiChoice': (payload, clientId) => chats.choose(payload, clientId),
        'ui.link': (payload, clientId) => chats.linkUi(payload, clientId),
        'ui.diff': (payload, clientId) => chats.diffUi(payload, clientId),
        'ui.query': (payload, clientId) => chats.queryUi(payload, clientId),
        'chat.unqueue': (payload) => ({ message: chats.unqueue(payload.chatId, payload.messageId) }),
        'chat.editQueued': async (payload) => ({
            message: await chats.editQueued(
                payload.chatId,
                payload.messageId,
                payload.text,
                { mentions: payload.mentions, skills: payload.skills, chats: payload.chats, references: payload.references },
                payload.attachments
            )
        }),
        'chat.sendNow': (payload) => {
            chats.sendNow(payload.chatId, payload.messageId);

            return {};
        },
        'skills.list': async (payload) => ({ skills: await chats.skills(payload.chatId) }),
        'chat.compact': (payload) => {
            chats.compact(payload.chatId);

            return {};
        },
        'chat.clear': async (payload) => {
            await chats.clear(payload.chatId, payload.force === true);

            return {};
        },
        'chat.turnDiff': async (payload) => ({ diff: await chats.turnDiff(payload.chatId, payload.turnId) }),
        'chat.toolOutput': async (payload) => ({ output: await chats.toolOutput(payload.chatId, payload.itemId) }),
        'chat.backgroundOutput': (payload) => chats.backgroundOutput(payload.chatId, payload.taskId),
        'chat.fork': unsupported('fork chats'),
        'chat.forkInfo': unsupported('fork chats'),
        'chat.summarize': unsupported('fork chats'),
        'chat.continueOn': unsupported('continue a chat under another account'),
        'chat.cancel': (payload) => {
            chats.cancel(payload.chatId, payload.subagents === true, true);

            return {};
        },
        'chat.approve': (payload) => {
            chats.approve(payload.chatId, payload.requestId, payload.decision, payload.message);

            return {};
        },
        'chat.answer': (payload) => {
            chats.answer(payload.chatId, payload.requestId, payload.answers);

            return {};
        },
        'chat.dismiss': (payload) => {
            chats.dismiss(payload.chatId, payload.itemId);

            return {};
        },
        'chat.addBookmark': async (payload) => ({ bookmarks: await chats.addBookmark(payload.chatId, payload.itemId, payload.name) }),
        'chat.renameBookmark': async (payload) => ({ bookmarks: await chats.renameBookmark(payload.chatId, payload.itemId, payload.name) }),
        'chat.removeBookmark': async (payload) => ({ bookmarks: await chats.removeBookmark(payload.chatId, payload.itemId) }),
        'chat.removeVisual': async (payload) => ({ visuals: await chats.removeVisual(payload.chatId, payload.visualId) }),
        'chat.kill': async (payload) => {
            await chats.kill(payload.chatId);

            return {};
        },
        'chat.restart': async (payload) => {
            await chats.restart(payload.chatId);

            return {};
        },
        'chat.list': (payload) => ({ chats: payload.omitCommands ? chats.list().map(withoutCommands) : chats.list(), sendsOnce: true })
    };
}

export function accountHandlers(accounts: ProviderAccountsService): { [T in AccountRequestType]: AgentHandler<T> } {
    return {
        'accounts.list': () => accounts.snapshot(),
        'accounts.save': (payload) => accounts.save(payload.accounts),
        'accounts.reorder': (payload) => accounts.reorder(payload.kind, payload.ids),
        'accounts.shareConfig': (payload) => accounts.shareConfig(payload.id, payload.shared),
        'accounts.refresh': () => accounts.refresh(),
        'accounts.create': (payload) => accounts.create(payload),
        'accounts.watchLogin': (payload) => {
            void accounts.watchLogin(payload.id);

            return {};
        }
    };
}

export function usageHandlers(usage: UsageService, limits: UsageMonitor): { [T in UsageRequestType]: AgentHandler<T> } {
    return {
        'usage.summary': (payload) => usage.summary(payload),
        // While a client has the page open the host keeps scanning and reads the accounts nobody used here; every other client gets the event too.
        'usage.subscribe': (_payload, clientId) => {
            usage.follow(clientId);
            limits.watch(clientId);

            return {};
        },
        'usage.unsubscribe': (_payload, clientId) => {
            usage.unfollow(clientId);
            limits.unwatch(clientId);

            return {};
        },
        'usage.limits': () => limits.snapshot(),
        'usage.refreshLimits': async () => {
            await limits.refresh(true);

            return limits.snapshot();
        }
    };
}
