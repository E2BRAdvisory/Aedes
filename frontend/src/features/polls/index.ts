// Polls UI (P5-T10). Mounted by the room page: `<PollsDialog />` and `<PollsNotices />`, plus the `PollsIcon` entry of the More menu (`PANEL_POLLS`).
export { PollsDialog, type PollsDialogProps } from './PollsDialog';
export { PollsNotices, newPollOf } from './PollsNotices';
export { PollsPanel, type PollsPanelProps } from './PollsPanel';
export { PollForm, type PollFormProps } from './PollForm';
export { PollCard, type PollCardProps } from './PollCard';
export { canManagePoll, voteShare } from './permissions';
export { PANEL_POLLS } from './panel';
export { PollsIcon } from './icons';
