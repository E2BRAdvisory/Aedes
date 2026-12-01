import { memo } from 'react';

import { useMarkdownBody } from './useMarkdownBody';

export interface MessageBodyProps {
  /** Markdown source of the message (another participant's text). */
  text: string;
}

/**
 * The body of one chat message. The Markdown pipeline (`react-markdown`, `remark-gfm`, `rehype-sanitize`, see `MarkdownBody`) is a lazy
 * chunk, loaded when the first message is shown; until it arrives the source is shown as plain text (React text, never markup), and
 * then it is replaced by the rendered message. Memoised on the text.
 */
export const MessageBody = memo(function MessageBody({ text }: MessageBodyProps) {
  const Markdown = useMarkdownBody();
  if (Markdown === null) {
    return (
      <div className="ae-chat__markdown ae-chat__markdown--plain" dir="auto">
        {text}
      </div>
    );
  }
  return <Markdown text={text} />;
});
