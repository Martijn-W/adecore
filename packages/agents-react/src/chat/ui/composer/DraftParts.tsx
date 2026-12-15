import type { ChatAttachmentUpload } from '@adecore/agent-contracts';
import { ContextMenu, Icon, IconButton, Tooltip } from '@adecore/ui';
import { CornerLeftUp, Paperclip, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useChatScope } from '../../../scope';
import { formatBytes, isImageAttachment, uploadBytes } from '../../attachments';
import { jumpToTimelineItem } from '../../timeline-scroll';
import { UploadThumb } from '../UploadThumb';

const ROW = 'px-5 pt-4 @max-md/composer:px-3.5 @max-md/composer:pt-3';

interface DraftQuoteProps {
    chatId: string;
    quote: string;
    /* The reply the quote came from, which a click scrolls to; null for a quote that names none. */
    source: string | null;
    onRemove(): void;
    onSourceGone(): void;
}

export function DraftQuote({ chatId, quote, source, onRemove, onSourceGone }: DraftQuoteProps) {
    const { t } = useTranslation('agent-chat');
    const scope = useChatScope();
    const goToSource = source === null ? null : () => void jumpToTimelineItem(scope.keyOf(chatId), source, { flash: true, onMissing: onSourceGone });

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger className={`flex items-center gap-2 ${ROW}`}>
                {goToSource === null ? (
                    <span className="min-w-0 grow truncate border-l-2 border-border-strong pl-2.5 text-xs text-text-muted">{quote}</span>
                ) : (
                    <Tooltip label={t('composer.quote.goToSource')}>
                        <button
                            type="button"
                            className="min-w-0 grow truncate border-l-2 border-border-strong pl-2.5 text-left text-xs text-text-muted hover:text-text"
                            onClick={goToSource}
                        >
                            {quote}
                        </button>
                    </Tooltip>
                )}
                <IconButton icon={X} size="2xs" label={t('composer.quote.remove')} onClick={onRemove} />
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                {goToSource !== null && (
                    <>
                        <ContextMenu.Item onClick={goToSource}>
                            <Icon icon={CornerLeftUp} size={14} /> {t('composer.quote.goToSource')}
                        </ContextMenu.Item>
                        <ContextMenu.Separator />
                    </>
                )}
                <RemoveItem onRemove={onRemove} />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

function RemoveItem({ onRemove }: { onRemove(): void }) {
    const { t } = useTranslation('agent-chat');

    return (
        <ContextMenu.Item className="text-status-error" onClick={onRemove}>
            <Icon icon={X} size={14} /> {t('common.action.remove')}
        </ContextMenu.Item>
    );
}

/* The files the message carries: an image as a thumbnail, anything else by its name and size. */
export function DraftAttachments({ attachments, onRemove }: { attachments: readonly ChatAttachmentUpload[]; onRemove(index: number): void }) {
    const { t } = useTranslation('agent-chat');

    return (
        <div className={`flex flex-wrap gap-2 ${ROW}`}>
            {attachments.map((attachment, index) => (
                <ContextMenu.Root key={`${attachment.name}-${index}`}>
                    <ContextMenu.Trigger className="group/thumb relative">
                        {isImageAttachment(attachment.mime) ? (
                            <UploadThumb upload={attachment} />
                        ) : (
                            <span className="flex h-14 w-36 flex-col justify-center gap-0.5 rounded-lg border border-border bg-surface-sunken px-2.5">
                                <span className="flex items-center gap-1.5 text-xs text-text">
                                    <Icon icon={Paperclip} size={12} className="shrink-0 text-text-faint" />
                                    <span className="truncate">{attachment.name}</span>
                                </span>
                                <span className="pl-5 text-xs text-text-faint">{formatBytes(uploadBytes(attachment))}</span>
                            </span>
                        )}
                        <IconButton
                            icon={X}
                            size="2xs"
                            label={t('composer.removeAttachment', { name: attachment.name })}
                            className="absolute -top-1.5 -right-1.5 border border-border bg-surface-raised opacity-0 transition-opacity group-hover/thumb:opacity-100 focus-visible:opacity-100"
                            onClick={() => onRemove(index)}
                        />
                    </ContextMenu.Trigger>
                    <ContextMenu.Popup>
                        <RemoveItem onRemove={() => onRemove(index)} />
                    </ContextMenu.Popup>
                </ContextMenu.Root>
            ))}
        </div>
    );
}
