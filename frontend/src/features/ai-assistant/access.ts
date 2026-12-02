/**
 * What this participant may do with the assistant now: the server's switches (room policy at join, `GET /ai/providers`) and the operator's
 * button flags (`buttons.ai.*`). Entry-bundle code: a few selectors over `aiStore`, `roomStore` and the flag table.
 */
import { useButtonFlag } from '../../app/features';
import { useAIStore } from '../../store/aiStore';
import { useRoomStore } from '../../store/roomStore';

export interface AIAccess {
  /** The server offers the assistant in this room. */
  enabled: boolean;
  /** `@ai` questions and the assistant tab (`buttons.ai.chat`). */
  chat: boolean;
  /** Share an answer with the room (`buttons.ai.broadcast`, the room policy and a server provider). */
  broadcast: boolean;
  /** "Summarize meeting" (`buttons.ai.summary`, the server switch, and the role when it is presenter-only). */
  summary: boolean;
}

export function useAIAccess(): AIAccess {
  const chatFlag = useButtonFlag('ai', 'chat');
  const summaryFlag = useButtonFlag('ai', 'summary');
  const broadcastFlag = useButtonFlag('ai', 'broadcast');
  const policy = useAIStore((s) => s.policy);
  const config = useAIStore((s) => s.config);
  const role = useRoomStore((s) => s.role);
  const enabled = (policy?.enabled ?? false) || config.enabled;
  const presenterLevel = role === 'host' || role === 'presenter';
  return {
    enabled,
    chat: enabled && chatFlag && (policy?.privateAllowed ?? config.enabled),
    broadcast: enabled && broadcastFlag && (policy?.broadcastAllowed ?? false) && config.features.allowBroadcast,
    summary: enabled && summaryFlag && config.features.summarize.enabled && (!config.features.summarize.presenterOnly || presenterLevel),
  };
}
