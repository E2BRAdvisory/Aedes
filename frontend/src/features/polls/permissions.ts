import type { PollView, Role } from '../../core/signaling/protocol.gen';
import { canModerate } from '../moderation/permissions';

/**
 * Who may close or delete a poll (02 section 5.15): its creator or a presenter-level participant (the host counts). The hub decides
 * (`auth.forbidden` for anybody else); this only decides what the card offers. `isMine` comes in the view each recipient gets.
 */
export const canManagePoll = (poll: Pick<PollView, 'isMine'>, role: Role | null): boolean => poll.isMine || canModerate(role);

/** Share of the votes of an option, rounded to a whole percent; no votes at all is 0. */
export const voteShare = (votes: number, total: number): number => (total > 0 ? Math.min(100, Math.round((votes / total) * 100)) : 0);
