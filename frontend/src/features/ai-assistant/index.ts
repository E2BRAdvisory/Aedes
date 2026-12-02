// AI assistant (P5-T26): the Assistant tab of the Tabularium, the settings modal, the summary and the Limen chip. The REST client, the SSE
// parser and the runner are plain TypeScript; the panel, the modal and the summary load as one lazy chunk.
export { AILimenChip } from './AILimenChip';
export { useAIAccess, type AIAccess } from './access';
export { askFromComposer, interceptAI, type AIInterception } from './intercept';
export { failureText } from './failureText';
export { useAITabulariumTabs } from './tab';
export { parseAITrigger } from './trigger';
