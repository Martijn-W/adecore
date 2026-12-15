import { Icon, Tooltip } from '@adecore/ui';
import clsx from 'clsx';
import { ArrowUpRight, CircleOff } from 'lucide-react';
import { useContext, type HTMLAttributes, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { useChatHost } from '../../host/host';
import { threadMenuActions, type ThreadMenuAction } from '../logic/thread-menu-actions';
import { REFERENCE_GONE_TONE, REFERENCE_TONE, TOKEN_ICON, TOKEN_ICON_BOX, TOKEN_IN_MESSAGE } from './chips';
import { referenceGlyph } from './reference-icons';
import { ReferenceLookupContext } from './reference-lookup';
import { ReferenceTrail } from './ReferenceTrail';

interface TokenChipProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children'> {
    /* `gone` for a reference that stands for nothing any more, which a copy leaves as text. */
    kind: 'mention' | 'skill' | 'reference' | 'gone' | 'model' | 'account';
    /* The path, the skill's name, the reference's id or a model's or account's `<cli>/<id>`. */
    value?: string;
    /* The sigil the mark stands in for. Hidden, but a selection copies it with the name. */
    sigil?: string;
    icon: ReactNode;
    label: string;
    /* Muted words read before the label, such as the account a model runs on. A selection copies the sigil instead. */
    prefix?: string;
    /* What a selection copies in place of a label that is not the text, such as a model's id under its name. */
    spelled?: string;
    tone: string;
    onOpen?: () => void;
    ref?: Ref<HTMLSpanElement>;
}

/*
 * One token in the transcript. One that opens is a span with a button's role rather than a button,
 * since a button is a box with a baseline of its own and would not sit on the line the others sit on.
 * It stays out of prose, whose margins on an image would lift a host's picture mark off the line.
 */
export function TokenChip({ kind, value, sigil, icon, label, prefix, spelled, tone, onOpen, className, ...rest }: TokenChipProps) {
    const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>): void => {
        if (onOpen !== undefined && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            onOpen();
        }
    };

    return (
        <span
            {...rest}
            className={clsx(
                'not-prose',
                TOKEN_IN_MESSAGE,
                tone,
                onOpen !== undefined && 'cursor-pointer focus-visible:outline-2 focus-visible:outline-accent-on-surface',
                className
            )}
            data-chip={kind}
            data-chip-value={value}
            data-chip-name={kind === 'reference' ? label : undefined}
            role={onOpen === undefined ? undefined : 'button'}
            tabIndex={onOpen === undefined ? undefined : 0}
            onClick={onOpen}
            onKeyDown={onOpen === undefined ? undefined : onKeyDown}
        >
            {icon}
            {sigil !== undefined && <span className="sr-only">{sigil}</span>}
            {prefix !== undefined && <span className="text-text-muted select-none">{`${prefix} / `}</span>}
            {spelled === undefined ? (
                label
            ) : (
                <>
                    <span aria-hidden className="sr-only">
                        {spelled}
                    </span>
                    <span className="select-none">{label}</span>
                </>
            )}
        </span>
    );
}

/*
 * A view, node or chat a message points at, under the name it has now. One that went says so, under
 * `lastName` when the message knows what it was called, with `goneHint` on its tooltip when there is one.
 */
export function ReferenceChip({ id, lastName, goneHint }: { id: string; lastName?: string; goneHint?: string }) {
    const { t } = useTranslation('agent-chat');
    const { items, open, outside } = useContext(ReferenceLookupContext);
    const { ReferenceIcon } = useChatHost();
    const item = items.find((candidate) => candidate.id === id);
    const elsewhere = item === undefined ? (outside?.(id) ?? null) : null;

    const opening = (run: () => void): ThreadMenuAction => ({
        id: 'reference.open',
        group: 'open',
        label: t('common.action.open'),
        icon: ArrowUpRight,
        run
    });

    if (elsewhere !== null) {
        const opens = elsewhere.open;

        return (
            <TokenChip
                ref={threadMenuActions([opens !== null && opening(opens)])}
                kind="gone"
                icon={<Icon icon={elsewhere.icon} size={14} className={TOKEN_ICON} />}
                label={lastName || t('references.gone')}
                tone={clsx(REFERENCE_TONE, opens !== null && 'hover:bg-text/12')}
                onOpen={opens ?? undefined}
            />
        );
    }

    if (item === undefined) {
        const chip = (
            <TokenChip
                kind="gone"
                icon={<Icon icon={CircleOff} size={14} className={TOKEN_ICON} />}
                label={lastName || t('references.gone')}
                tone={REFERENCE_GONE_TONE}
            />
        );

        return goneHint === undefined ? (
            chip
        ) : (
            <Tooltip label={goneHint}>
                <span className="inline-flex">{chip}</span>
            </Tooltip>
        );
    }

    return (
        <TokenChip
            ref={threadMenuActions([open !== null && opening(() => open(item.id))])}
            kind="reference"
            value={item.id}
            sigil="#"
            icon={
                <>
                    {item.trail !== undefined && <ReferenceTrail trail={item.trail} hostIcon={ReferenceIcon} size={14} iconClassName={TOKEN_ICON_BOX} />}
                    {referenceGlyph(ReferenceIcon, { id: item.id, kind: item.kind, size: 14, className: TOKEN_ICON })}
                </>
            }
            label={item.name || t('references.untitled')}
            tone={clsx(REFERENCE_TONE, open !== null && 'hover:bg-text/12')}
            onOpen={open === null ? undefined : () => open(item.id)}
        />
    );
}
