import {
    inPickerOrder,
    separatesGroups,
    UsageProviderSchema,
    type AgentKind,
    type ChatUsage,
    type ModelInfo,
    type ModelOptionDescriptor,
    type ModelSelection,
    type ProviderInfo,
    type RuntimeMode
} from '@adecore/agent-contracts';
import { Icon, Menu, Tooltip, useNow } from '@adecore/ui';
import { formatPercent, formatTokens } from '@adecore/ui/format';
import clsx from 'clsx';
import {
    Activity,
    TriangleAlert,
    ChevronDown,
    ChevronRight,
    ChevronUp,
    FilePen,
    Gauge,
    Hand,
    Search,
    Settings,
    Shield,
    ShieldAlert,
    ShieldQuestionMark,
    SlidersHorizontal,
    Star,
    type LucideIcon
} from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { limitsOfAccount, sessionWindow } from '../../agents/account-limits';
import { AccountDot } from '../../agents/AccountDot';
import { accountColor, canContinueOn } from '../../agents/accounts';
import { AgentIcon } from '../../agents/AgentIcon';
import { modelName } from '../../agents/model-name';
import { localizedOption } from '../../agents/option-words';
import type { ChatThreadInfo } from '../../chat-sink';
import { useChatHost } from '../../host/host';
import { PROVIDER_COLORS } from '../../usage/format';
import { useUsageLimits } from '../../usage/limits';
import type { AccountChoice } from '../account-choice';
import { CONTEXT_OPTION, contextFraction, contextSegments, orderOptions, type ContextPart } from '../logic/context-usage';
import { EFFORT_OPTION } from '../logic/effort';
import { favoritesFirst, searchModels, shortlistOf, wantsModelSearch } from '../logic/picker-entries';
import { favoriteModelsOf, toggleFavoriteModel, useChatPreferences } from '../preferences';
import { isKnownRuntimeMode, RUNTIME_MODES } from '../runtime-modes';
import { ModelMarks } from './ModelMarks';
import { SessionLine } from './SessionLine';

const MINUTE_MS = 60_000;

const MODE_ICONS: Record<RuntimeMode, LucideIcon> = {
    supervised: Hand,
    'auto-accept-edits': FilePen,
    auto: Shield,
    'full-access': ShieldAlert
};

function modeIcon(mode: string): LucideIcon {
    return isKnownRuntimeMode(mode) ? MODE_ICONS[mode] : ShieldQuestionMark;
}

// More choices than this do not fit beside the label, so they go in a submenu of their own.
const INLINE_CHOICES = 3;

const PART_COLORS: Record<ContextPart, string> = {
    toolOutput: 'bg-chart-context-tools',
    filesRead: 'bg-chart-context-files',
    conversation: 'bg-chart-context-conversation',
    system: 'bg-chart-context-system'
};

const RING_RADIUS = 5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

interface RunSettingsProps {
    disabled?: boolean;
    /* Whose models may be picked: every installed chat CLI before the first message, the chat's own after it. */
    providers: ProviderInfo[];
    provider: AgentKind;
    selection: ModelSelection;
    model: ModelInfo | undefined;
    /* As the host reports it, so possibly a mode of a newer host that this version shows as set there. */
    runtimeMode: ChatThreadInfo['runtimeMode'];
    effectiveRuntimeMode?: ChatThreadInfo['effectiveRuntimeMode'];
    permissionMode?: string;
    /* Controlled, so `/model` in the composer can open the same menu a click on the pill does. */
    open: boolean;
    onOpenChange(open: boolean): void;
    onModel(provider: AgentKind, slug: string): void;
    onOption(id: string, value: string | boolean): void;
    onMode(mode: RuntimeMode): void;
    usage: ChatUsage;
    /* While a turn runs, or without a machine, compacting has to wait. */
    compactDisabled: boolean;
    onCompact(): void;
    /* Null while the chat's CLI has fewer than two accounts that are on. */
    account: AccountPick | null;
    /* The color a person gave the account the chat runs under, which tints the mark also when it is the only account. */
    accountColorId?: string;
}

interface AccountPick {
    choice: AccountChoice;
    /* Once the chat spoke, only an account that reads its conversation can take it over. */
    started: boolean;
    onPick(id: string): void;
}

function optionSummary(option: ModelOptionDescriptor, selection: ModelSelection): string | null {
    const value = selection.options[option.id];

    if (option.type === 'select') {
        return option.choices.find((choice) => choice.id === (value ?? option.defaultChoice))?.label ?? null;
    }

    return (value ?? option.defaultValue) === true ? option.label : null;
}

function optionIcon(option: ModelOptionDescriptor): LucideIcon {
    return option.type === 'boolean' ? Gauge : option.id === CONTEXT_OPTION ? Activity : SlidersHorizontal;
}

function contextTone(fraction: number): string {
    return fraction >= 0.9 ? 'text-status-error' : fraction >= 0.7 ? 'text-status-needs-you' : 'text-text';
}

// A radio group holds one string, so a model is named by its provider and its slug together.
function modelValue(provider: AgentKind, slug: string): string {
    return `${provider}/${slug}`;
}

/* Each provider's current or legacy models; a provider with none of them is left out. */
function modelGroupsOf(providers: ProviderInfo[], legacy: boolean): Array<{ entry: ProviderInfo; models: ModelInfo[] }> {
    return inPickerOrder(providers)
        .map((entry) => ({ entry, models: entry.models.filter((row) => (row.legacy === true) === legacy) }))
        .filter((group) => group.models.length > 0);
}

/*
 * Everything that decides how the next turn runs, behind one pill: the model, its own knobs and the
 * permission mode. Model and effective permissions stay visible as the composer narrows.
 */
export function RunSettings({
    disabled = false,
    providers,
    provider,
    selection,
    model,
    runtimeMode,
    effectiveRuntimeMode,
    permissionMode,
    open,
    onOpenChange,
    onModel,
    onOption,
    onMode,
    usage,
    compactDisabled,
    onCompact,
    account,
    accountColorId
}: RunSettingsProps) {
    const { t } = useTranslation('agent-chat');
    const { accents } = useChatHost();
    const [query, setQuery] = useState('');
    const searchRef = useRef<HTMLInputElement>(null);
    const owner = providers.find((entry) => entry.kind === provider);
    const current = modelName(selection.model, owner?.models);
    // Claude's mark already says whose model it is, so the pill drops the maker's name in front of it.
    const pillName = provider === 'claude' || provider === 'anthropic-claude-api' ? current.replace(/^Claude /, '') : current;
    const options = orderOptions((model?.options ?? []).map(localizedOption));

    const summary = options.flatMap((option) => {
        const label = optionSummary(option, selection);

        return label === null ? [] : [{ id: option.id, label, ring: option.id === CONTEXT_OPTION }];
    });

    // A CLI without a context choice still fills one, so the ring stands on its own next to the size.
    const hasContextOption = options.some((option) => option.id === CONTEXT_OPTION);
    const standaloneContext = !hasContextOption && Boolean(usage.contextWindow);

    if (standaloneContext) {
        summary.push({ id: CONTEXT_OPTION, label: formatTokens(usage.contextWindow ?? 0), ring: true });
    }

    // Reasoning and the other knobs read as words after the model's name; the context stands apart with its ring.
    const words = summary.filter((entry) => !entry.ring).sort((a, b) => Number(b.id === EFFORT_OPTION) - Number(a.id === EFFORT_OPTION));
    const context = summary.find((entry) => entry.ring) ?? null;
    const usageKind = UsageProviderSchema.safeParse(provider);
    const providerColor = usageKind.success ? PROVIDER_COLORS[usageKind.data] : null;
    // A chosen account without a color of its own still reads apart by the provider's; a sole one without a color keeps the mark as it is.
    const accountTint = accountColor(accountColorId, accents.all) ?? (account?.choice.current ? providerColor : null);

    const grouped = providers.length > 1;
    const live = modelGroupsOf(providers, false);
    const legacy = modelGroupsOf(providers, true);
    const chosenLegacy = owner?.models.find((row) => row.legacy && row.slug === selection.model);
    const chosenModel = modelValue(provider, selection.model);
    const shownMode = effectiveRuntimeMode ?? runtimeMode;
    const fullAccess = shownMode === 'full-access';
    const permissionFallback = permissionMode !== undefined && effectiveRuntimeMode !== runtimeMode;
    const modeWord = (mode: string, form: 'label' | 'short'): string => (isKnownRuntimeMode(mode) ? t(`modes.${mode}.${form}`) : t(`modes.unknown.${form}`));
    const effectiveLabel = effectiveRuntimeMode === undefined ? permissionMode : modeWord(effectiveRuntimeMode, 'label');
    const permissionHint = permissionFallback ? t('pickers.mode.effective', { effective: effectiveLabel, requested: modeWord(runtimeMode, 'label') }) : null;

    const chooseModel = (value: string): void => {
        const slash = value.indexOf('/');
        onModel(value.slice(0, slash) as AgentKind, value.slice(slash + 1));
    };

    const searchable = wantsModelSearch(providers);
    const favorites = useChatPreferences((preferences) => preferences.favoriteModels);

    const favoritesOf = (kind: AgentKind): ReadonlySet<string> => favoriteModelsOf(favorites, kind);

    const found = query.trim() === '' ? null : searchModels(inPickerOrder(providers), query, favoritesOf);

    // The menu moves the focus to its popup as it opens, so the search field takes it a frame later.
    useEffect(() => {
        if (!open || !searchable) {
            return;
        }

        const frame = requestAnimationFrame(() => searchRef.current?.focus());

        return () => cancelAnimationFrame(frame);
    }, [open, searchable]);

    const changeOpen = (next: boolean): void => {
        if (!next) {
            setQuery('');
        }

        onOpenChange(next);
    };

    // An item the arrow keys moved to has the focus; typing there still goes to the search.
    const onPopupKey = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!searchable || event.target === searchRef.current || event.metaKey || event.ctrlKey || event.altKey) {
            return;
        }

        const typed = event.key.length === 1 && event.key !== ' ';

        if (!typed && event.key !== 'Backspace') {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        setQuery((now) => (typed ? now + event.key : now.slice(0, -1)));
        searchRef.current?.focus();
    };

    // The menu reads letters as a jump to an item and arrows as moving through them; the field keeps what it types.
    const onSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.key === 'Escape' && query !== '') {
            event.preventDefault();
            event.stopPropagation();
            setQuery('');

            return;
        }

        if (event.key === 'Enter') {
            event.preventDefault();
            const first = found?.[0];

            if (first !== undefined) {
                onModel(first.entry.kind, first.models[0]!.slug);
                changeOpen(false);
            }

            return;
        }

        if (event.key !== 'Escape' && event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Tab') {
            event.stopPropagation();
        }
    };

    // The name wraps rather than truncates, so a long name a provider gives is read whole.
    const modelRow = (entry: ProviderInfo, row: ModelInfo) => {
        const starred = favoritesOf(entry.kind).has(row.slug);

        return (
            <Menu.Row key={row.slug} aria-label={row.name}>
                <Menu.RadioItem value={modelValue(entry.kind, row.slug)}>
                    <AgentIcon kind={entry.kind} size={14} className="shrink-0" />
                    <span className="min-w-0 break-words">{row.name}</span>
                    <ModelMarks model={row} />
                </Menu.RadioItem>
                <Menu.RowAction
                    icon={Star}
                    label={starred ? t('pickers.model.unstar') : t('pickers.model.star')}
                    iconClassName={starred ? 'fill-current text-accent' : 'text-text-faint'}
                    closeOnClick={false}
                    onClick={() => toggleFavoriteModel(entry.kind, row.slug)}
                />
            </Menu.Row>
        );
    };

    // Every model of one provider, the starred ones first and the rest under a label per maker where the provider names them.
    const byMaker = (entry: ProviderInfo, models: ModelInfo[]) => {
        const starred = favoritesOf(entry.kind);

        return favoritesFirst(models, starred).map((row, i, sorted) => {
            const previous = sorted[i - 1];

            const labeled =
                row.vendor !== undefined && !starred.has(row.slug) && (previous === undefined || starred.has(previous.slug) || previous.vendor !== row.vendor);

            return (
                <Fragment key={row.slug}>
                    {labeled && <Menu.GroupLabel>{row.vendor}</Menu.GroupLabel>}
                    {modelRow(entry, row)}
                </Fragment>
            );
        });
    };

    // A provider with many models shows the starred ones, the default and the chosen one, with all of them one submenu away.
    const providerModels = (entry: ProviderInfo, models: ModelInfo[]) => {
        const starred = favoritesOf(entry.kind);
        const shortlist = shortlistOf(entry.kind, models, { provider, model: selection.model }, starred);

        if (shortlist === null) {
            return [...models.filter((row) => starred.has(row.slug)), ...models.filter((row) => !starred.has(row.slug))].map((row) => modelRow(entry, row));
        }

        return (
            <>
                {shortlist.map((row) => modelRow(entry, row))}
                <Menu.SubmenuRoot>
                    <Menu.SubmenuTrigger className="text-text-muted">{t('pickers.model.allGroup', { count: models.length })}</Menu.SubmenuTrigger>
                    <Menu.Popup className="w-80">
                        <Menu.RadioGroup value={chosenModel} onValueChange={chooseModel}>
                            {byMaker(entry, models)}
                        </Menu.RadioGroup>
                    </Menu.Popup>
                </Menu.SubmenuRoot>
            </>
        );
    };

    const modelGroups = (groups: typeof live) =>
        groups.map(({ entry, models }, i) => (
            <Fragment key={entry.kind}>
                {separatesGroups(groups[i - 1]?.entry.kind, entry.kind) && <Menu.Separator />}
                <Menu.Group>
                    {grouped && (
                        <Menu.GroupLabel className="flex items-center gap-1.5">
                            <AgentIcon kind={entry.kind} size={12} />
                            {entry.name}
                        </Menu.GroupLabel>
                    )}
                    {providerModels(entry, models)}
                </Menu.Group>
            </Fragment>
        ));

    return (
        <Menu.Root open={open} onOpenChange={changeOpen} highlightItemOnHover={!searchable}>
            <Tooltip label={permissionHint ?? t('pickers.settings.title')} kbd="/model">
                {/* Styled from `open`: the tooltip puts `data-popup-open` on the same trigger. */}
                <Menu.Trigger
                    disabled={disabled}
                    className={clsx(
                        'flex h-8 min-w-0 items-center gap-2 rounded-full border border-transparent pr-3 pl-2.5 text-xs whitespace-nowrap text-text-muted @max-xl/composer:gap-1.5 @max-sm/composer:pr-2.5',
                        open ? 'bg-surface-hover text-text' : 'hover:bg-surface-hover'
                    )}
                >
                    {/* An account of its own tints the mark; its name stays in the menu. */}
                    <span className="flex shrink-0" style={accountTint === null ? undefined : { color: accountTint }}>
                        <AgentIcon kind={provider} size={14} />
                    </span>
                    {/* The composer's width decides how much is said: the window's size and the mode's name give way first, never the model's version. */}
                    <span className="flex min-w-0 items-center gap-2 overflow-hidden @max-xl/composer:gap-1.5">
                        <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate font-medium text-text">{pillName}</span>
                            {words.map((entry) => (
                                <span key={entry.id} className={clsx('shrink-0', entry.id !== EFFORT_OPTION && '@max-xl/composer:hidden')}>
                                    {entry.label}
                                </span>
                            ))}
                        </span>
                        {context !== null && (
                            <span className="flex shrink-0 items-center gap-2 @max-xl/composer:gap-1.5">
                                <span className="text-text-faint">·</span>
                                <ContextRing usage={usage} />
                                <span className="@max-xl/composer:hidden">{context.label}</span>
                            </span>
                        )}
                        <span className="shrink-0 text-text-faint">·</span>
                        <span className={clsx('flex shrink-0 items-center gap-1', fullAccess && 'text-status-needs-you')}>
                            <Icon icon={modeIcon(shownMode)} size={12} className="shrink-0" />
                            <span className="@max-xl/composer:hidden">
                                {effectiveRuntimeMode === undefined && permissionMode !== undefined ? permissionMode : modeWord(shownMode, 'short')}
                            </span>
                            {permissionFallback && <Icon icon={TriangleAlert} size={12} className="shrink-0 text-status-needs-you" />}
                        </span>
                    </span>
                    <Icon icon={open ? ChevronUp : ChevronDown} size={12} className="shrink-0 @max-sm/composer:hidden" />
                </Menu.Trigger>
            </Tooltip>
            <Menu.Popup side="top" sideOffset={8} align="start" className="w-80" onKeyDownCapture={onPopupKey}>
                {providers.length === 0 && <div className="px-2.5 py-3 text-xs text-text-faint">{t('pickers.model.noProvider')}</div>}
                {searchable && (
                    <div className="flex items-center gap-2 border-b border-border px-2.5">
                        <Icon icon={Search} size={14} className="shrink-0 text-text-faint" />
                        <input
                            ref={searchRef}
                            className="h-8 w-full bg-transparent text-sm text-text outline-none placeholder:text-text-faint"
                            placeholder={t('pickers.model.search')}
                            aria-label={t('pickers.model.search')}
                            spellCheck={false}
                            value={query}
                            onChange={(event) => setQuery(event.target.value)}
                            onKeyDown={onSearchKey}
                        />
                    </div>
                )}
                {found !== null && found.length === 0 && <div className="px-2.5 py-3 text-xs text-text-faint">{t('pickers.model.noMatch')}</div>}
                {found !== null && found.length > 0 && (
                    <Menu.RadioGroup value={chosenModel} onValueChange={chooseModel}>
                        {found.map(({ entry, models }, i) => (
                            <Fragment key={entry.kind}>
                                {separatesGroups(found[i - 1]?.entry.kind, entry.kind) && <Menu.Separator />}
                                <Menu.Group>
                                    {grouped && (
                                        <Menu.GroupLabel className="flex items-center gap-1.5">
                                            <AgentIcon kind={entry.kind} size={12} />
                                            {entry.name}
                                        </Menu.GroupLabel>
                                    )}
                                    {byMaker(entry, models)}
                                </Menu.Group>
                            </Fragment>
                        ))}
                    </Menu.RadioGroup>
                )}
                {found === null && (
                    <>
                        <Menu.RadioGroup value={chosenModel} onValueChange={chooseModel}>
                            {modelGroups(live)}
                        </Menu.RadioGroup>
                        {legacy.length > 0 && (
                            <Menu.SubmenuRoot>
                                <Menu.SubmenuTrigger className="text-text-muted">
                                    <span className="min-w-0 grow truncate">
                                        {t('pickers.model.legacyGroup', { count: legacy.reduce((count, group) => count + group.models.length, 0) })}
                                    </span>
                                    {chosenLegacy && <Menu.Hint className="truncate">{chosenLegacy.name}</Menu.Hint>}
                                </Menu.SubmenuTrigger>
                                <Menu.Popup className="min-w-56">
                                    <Menu.RadioGroup value={chosenModel} onValueChange={chooseModel}>
                                        {modelGroups(legacy)}
                                    </Menu.RadioGroup>
                                </Menu.Popup>
                            </Menu.SubmenuRoot>
                        )}
                        <Menu.Separator />
                        {account !== null && <AccountSubmenu provider={provider} account={account} />}
                        <Menu.SubmenuRoot>
                            <Menu.SubmenuTrigger className="text-text-muted">
                                <Icon
                                    icon={modeIcon(runtimeMode)}
                                    size={14}
                                    className={clsx('shrink-0', fullAccess ? 'text-status-needs-you' : 'text-text-faint')}
                                />
                                <span className="min-w-0 grow truncate">{t('pickers.mode.label')}</span>
                                <Menu.Hint className="truncate">{modeWord(runtimeMode, 'label')}</Menu.Hint>
                            </Menu.SubmenuTrigger>
                            <Menu.Popup className="w-72">
                                {permissionHint !== null && <p className="px-2.5 py-2 text-xs text-text-muted">{permissionHint}</p>}
                                <Menu.RadioGroup value={runtimeMode} onValueChange={(mode: RuntimeMode) => onMode(mode)}>
                                    {RUNTIME_MODES.map((mode) => (
                                        <Menu.RadioItem key={mode} value={mode} className="items-start">
                                            {/* The hint makes the row two lines high; the box keeps the icon on the label's line. */}
                                            <span className="grid h-lh w-4 shrink-0 place-items-center">
                                                <Icon
                                                    icon={MODE_ICONS[mode]}
                                                    size={14}
                                                    className={mode === 'full-access' ? 'text-status-needs-you' : 'text-text-faint'}
                                                />
                                            </span>
                                            <span className="flex min-w-0 grow flex-col">
                                                {t(`modes.${mode}.label`)}
                                                <span className="text-xs text-text-faint">{t(`modes.${mode}.hint`)}</span>
                                            </span>
                                        </Menu.RadioItem>
                                    ))}
                                </Menu.RadioGroup>
                            </Menu.Popup>
                        </Menu.SubmenuRoot>
                        {options.map((option) => (
                            <OptionRow key={option.id} option={option} selection={selection} onChange={(value) => onOption(option.id, value)} />
                        ))}
                        {(hasContextOption || standaloneContext) && (
                            <>
                                <Menu.Separator />
                                <ContextUsage usage={usage} disabled={compactDisabled} onCompact={onCompact} />
                            </>
                        )}
                    </>
                )}
            </Menu.Popup>
        </Menu.Root>
    );
}

/*
 * The account the next turn runs under, for the chat's own CLI. Before the first turn any of them;
 * after it one that reads the conversation, since the others would start it over, and a fork is how
 * the conversation goes along to those. A switch applies from the next turn.
 */
function AccountSubmenu({ provider, account }: { provider: AgentKind; account: AccountPick }) {
    const host = useChatHost();
    const { t } = useTranslation('agent-chat');
    const { choice, started, onPick } = account;

    return (
        <Menu.SubmenuRoot>
            <Menu.SubmenuTrigger className="text-text-muted">
                <span className="grid w-3.5 shrink-0 place-items-center">
                    <AccountDot color={choice.current?.account.color} />
                </span>
                <span className="min-w-0 grow truncate">{t('pickers.account.label')}</span>
                <Menu.Hint className="truncate">{choice.current === null ? choice.currentId : choice.nameOf(choice.current)}</Menu.Hint>
            </Menu.SubmenuTrigger>
            <Menu.Popup className="min-w-64">
                <Menu.Group>
                    <Menu.GroupLabel className="flex items-center gap-1.5">
                        <AgentIcon kind={provider} size={12} />
                        {choice.providerName}
                    </Menu.GroupLabel>
                    <Menu.RadioGroup value={choice.currentId} onValueChange={(id: string) => onPick(id)}>
                        <AccountRows choice={choice} locked={(id) => started && !canContinueOn(choice.accounts, provider, choice.currentId, id)} />
                    </Menu.RadioGroup>
                </Menu.Group>
                <Menu.Separator />
                <Menu.Item className="text-text-muted" onClick={() => host.openSettings('providers')}>
                    <Icon icon={Settings} size={14} className="shrink-0 text-text-faint" />
                    {t('pickers.account.manage')}
                </Menu.Item>
            </Menu.Popup>
        </Menu.SubmenuRoot>
    );
}

/* Mounted only while the submenu is open, since asking for the plan windows starts a CLI per account. */
function AccountRows({ choice, locked }: { choice: AccountChoice; locked(id: string): boolean }) {
    const { t } = useTranslation('agent-chat');
    const limits = useUsageLimits();
    const now = useNow(MINUTE_MS);

    return choice.offered.map((entry) => {
        const session = sessionWindow(limitsOfAccount(limits, entry.id));
        const disabled = locked(entry.id);

        const row = (
            <Menu.RadioItem key={entry.id} value={entry.id} disabled={disabled} className="items-start data-disabled:opacity-50">
                <span className="flex min-w-0 grow flex-col">
                    <span className="flex min-w-0 items-center gap-2">
                        <AccountDot color={entry.account.color} />
                        <span className="truncate">{choice.nameOf(entry)}</span>
                    </span>
                    {session !== null && <SessionLine window={session} now={now} />}
                </span>
            </Menu.RadioItem>
        );

        return disabled ? (
            <Tooltip key={entry.id} label={t('pickers.account.forkToSwitch', { account: choice.nameOf(entry) })} side="right" sideOffset={12}>
                {row}
            </Tooltip>
        ) : (
            row
        );
    });
}

/* How full the context is, drawn small enough to sit in the pill beside the window's size. */
function ContextRing({ usage }: { usage: ChatUsage }) {
    const fraction = contextFraction(usage);

    return (
        <svg width="14" height="14" viewBox="0 0 14 14" className={clsx('shrink-0', contextTone(fraction))} aria-hidden="true">
            <circle cx="7" cy="7" r={RING_RADIUS} fill="none" strokeWidth="2" className="stroke-track" />
            <circle
                cx="7"
                cy="7"
                r={RING_RADIUS}
                fill="none"
                strokeWidth="2"
                stroke="currentColor"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
                transform="rotate(-90 7 7)"
            />
        </svg>
    );
}

/* How full the context is and what fills it, and the one thing to do about a full context. */
function ContextUsage({ usage, disabled, onCompact }: { usage: ChatUsage; disabled: boolean; onCompact(): void }) {
    const { t } = useTranslation('agent-chat');
    const fraction = contextFraction(usage);
    const percent = Math.round(fraction * 100);
    const segments = contextSegments(usage);
    const used = formatTokens(usage.contextTokens);
    // After a compaction whose CLI named no size, 0 is not how full the context is.
    const pending = usage.contextPending === true;

    return (
        <Menu.Group className="flex flex-col gap-2 px-2.5 py-1.5">
            <div className="flex items-center gap-2">
                <Menu.GroupLabel unstyled className="min-w-0 grow truncate text-sm font-medium text-text">
                    {t('contextMeter.title')}
                </Menu.GroupLabel>
                <span className={clsx('shrink-0 text-xs tabular-nums', fraction >= 0.7 ? contextTone(fraction) : 'text-text-faint')}>
                    {pending
                        ? t('contextMeter.pending')
                        : usage.contextWindow
                          ? t('contextMeter.of', { used, window: formatTokens(usage.contextWindow) })
                          : t('contextMeter.used', { tokens: used })}
                </span>
            </div>
            {usage.contextWindow && !pending ? (
                <div
                    role="meter"
                    aria-valuenow={percent}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={t('contextMeter.aria', { percent })}
                    className="flex h-1.5 overflow-hidden rounded-full bg-track"
                >
                    {segments ? (
                        segments.map((segment) => (
                            <div
                                key={segment.part}
                                className={clsx('h-full shrink-0', PART_COLORS[segment.part])}
                                style={{ width: `${segment.fraction * 100}%` }}
                            />
                        ))
                    ) : (
                        <div className={clsx('h-full rounded-full bg-current', contextTone(fraction))} style={{ width: `${percent}%` }} />
                    )}
                </div>
            ) : null}
            {segments && (
                <div className="flex flex-col gap-0.5 text-xs">
                    {segments.map((segment) => (
                        <div key={segment.part} className="flex items-center gap-2">
                            <span aria-hidden="true" className={clsx('size-2 shrink-0 rounded-xs', PART_COLORS[segment.part])} />
                            <span className="min-w-0 grow truncate text-text-muted">{t(`contextMeter.parts.${segment.part}`)}</span>
                            <span className="shrink-0 text-text-faint tabular-nums">
                                {t('contextMeter.estimate', { tokens: formatTokens(segment.tokens) })}
                            </span>
                        </div>
                    ))}
                </div>
            )}
            <div className="flex items-center gap-2 text-xs text-text-faint tabular-nums">
                <span className="min-w-0 grow truncate">
                    {usage.contextWindow && !pending ? t('contextMeter.percentUsed', { percent: formatPercent(fraction * 100) }) : null}
                </span>
                <Menu.Item
                    unstyled
                    className="flex shrink-0 cursor-default items-center gap-0.5 rounded font-medium text-accent outline-none data-disabled:opacity-50 data-highlighted:underline"
                    // A CLI can report the system prompt before any turn, which leaves nothing of the conversation to compact.
                    disabled={disabled || usage.contextTokens === 0 || usage.turns === 0}
                    onClick={onCompact}
                >
                    {t('contextMeter.compactNow')}
                    <Icon icon={ChevronRight} size={12} />
                </Menu.Item>
            </div>
        </Menu.Group>
    );
}

/*
 * One of the model's own knobs: a few choices side by side, more of them in a submenu, a checkbox for
 * a boolean. Every choice is a menu item, so the arrow keys reach it.
 */
function OptionRow({ option, selection, onChange }: { option: ModelOptionDescriptor; selection: ModelSelection; onChange(value: string | boolean): void }) {
    const icon = <Icon icon={optionIcon(option)} size={14} className="shrink-0 text-text-faint" />;

    if (option.type === 'boolean') {
        const checked = (selection.options[option.id] ?? option.defaultValue) === true;

        const item = (
            <Menu.CheckboxItem indicator="end" className="text-text-muted" checked={checked} onCheckedChange={onChange} closeOnClick={false}>
                {icon}
                <span className="min-w-0 grow truncate">{option.label}</span>
            </Menu.CheckboxItem>
        );

        return option.description ? (
            <Tooltip label={option.description} side="right" sideOffset={12}>
                {item}
            </Tooltip>
        ) : (
            item
        );
    }

    const value = String(selection.options[option.id] ?? option.defaultChoice);

    if (option.choices.length > INLINE_CHOICES) {
        return (
            <Menu.SubmenuRoot>
                <Menu.SubmenuTrigger className="text-text-muted">
                    {icon}
                    <span className="min-w-0 grow truncate">{option.label}</span>
                    <Menu.Hint>{option.choices.find((choice) => choice.id === value)?.label}</Menu.Hint>
                </Menu.SubmenuTrigger>
                <Menu.Popup className="min-w-56">
                    <Menu.RadioGroup value={value} onValueChange={(next: string) => onChange(next)}>
                        {option.choices.map((choice) => (
                            <Menu.RadioItem key={choice.id} value={choice.id} className={choice.description ? 'items-start' : undefined}>
                                <span className="flex min-w-0 grow flex-col">
                                    {choice.label}
                                    {choice.description && <span className="text-xs text-text-faint">{choice.description}</span>}
                                </span>
                            </Menu.RadioItem>
                        ))}
                    </Menu.RadioGroup>
                </Menu.Popup>
            </Menu.SubmenuRoot>
        );
    }

    return (
        <div className="flex items-center gap-2.5 px-2.5 py-1.5 text-sm text-text-muted">
            {icon}
            <span className="min-w-0 grow truncate">{option.label}</span>
            <Menu.RadioGroup
                value={value}
                onValueChange={(next: string) => onChange(next)}
                aria-label={option.label}
                className="flex gap-0.5 rounded-md bg-surface-sunken p-0.5 dark:bg-surface-idle"
            >
                {option.choices.map((choice) => (
                    <Menu.RadioItem
                        unstyled
                        key={choice.id}
                        value={choice.id}
                        className={clsx(
                            'flex h-6 cursor-default items-center rounded px-2 text-xs outline-none',
                            choice.id === value ? 'bg-surface-active text-text' : 'text-text-muted data-highlighted:text-text'
                        )}
                    >
                        {choice.label}
                    </Menu.RadioItem>
                ))}
            </Menu.RadioGroup>
        </div>
    );
}
