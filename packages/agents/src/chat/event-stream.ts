/*
 * Reads a server-sent event stream and hands `onData` the data of each event, its `data:` lines joined.
 * It stops at the end of the stream, or after the chunk in which `onData` answered true; past `maxBytes` it throws `tooLarge`.
 */
export async function readEventData(
    body: AsyncIterable<Uint8Array>,
    maxBytes: number,
    tooLarge: string,
    onData: (data: string) => boolean | void
): Promise<void> {
    const decoder = new TextDecoder();
    const pieces: string[] = [];
    const lines: string[] = [];
    let afterCR = false;
    let bytes = 0;
    let done = false;

    for await (const chunk of body) {
        bytes += chunk.byteLength;

        if (bytes > maxBytes) {
            throw new Error(tooLarge);
        }

        const text = decoder.decode(chunk, { stream: true });

        if (!text) {
            continue;
        }

        // A CR already ended the line, even if its LF only arrives in this chunk.
        const breaks = /\r\n?|\n/g;
        let start = afterCR && text.startsWith('\n') ? 1 : 0;
        breaks.lastIndex = start;
        afterCR = text.endsWith('\r');

        // A large tool call can span many chunks. Scan each once and join only at a line break.
        for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
            const tail = text.slice(start, match.index);
            const line = pieces.length === 0 ? tail : pieces.join('') + tail;
            pieces.length = 0;
            start = breaks.lastIndex;

            if (line.startsWith('data:')) {
                lines.push(line.slice(5).trimStart());
            } else if (line === '' && lines.length > 0) {
                const data = lines.join('\n');
                lines.length = 0;

                if (data !== '' && onData(data) === true) {
                    done = true;
                }
            }
        }

        if (done) {
            return;
        }

        if (start < text.length) {
            pieces.push(text.slice(start));
        }
    }
}
