import { memo } from 'react';

import { useButtonFlag } from '../../../app/features';
import { useMarkdownBody } from './useMarkdownBody';

export interface MessageBodyProps {
  /** Markdown source of the message (another participant's text). */
  text: string;
  /** P5-T26: render headings (the meeting summary). */
  headings?: boolean | undefined;
}

/**
 * The body of one chat message. The Markdown pipeline (`react-markdown`, `remark-gfm`, `rehype-sanitize`, see `MarkdownBody`) is a lazy
 * chunk, loaded when the first message is shown; until it arrives the source is shown as plain text (React text, never markup), and
 * then it is replaced by the rendered message. When the operator switched `chat.markdown` off the message stays plain text for good
 * (the chunk is not even loaded). Memoised on the text.
 */
export const MessageBody = memo(function MessageBody({ text, headings }: MessageBodyProps) {
  const markdown = useButtonFlag('chat', 'markdown');
  const Markdown = useMarkdownBody(markdown);
  if (!markdown || Markdown === null) {
    return (
      <div className="ae-chat__markdown ae-chat__markdown--plain" dir="auto" translate="no">
        {text}
      </div>
    );
  }
  return <Markdown text={text} headings={headings} />;
});
