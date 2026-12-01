// Shared media player (P5-T09). Mounted by the room page: `<Player />` and `<ShareVideoDialog />`. The settings card is `features/settings/VideoShare`.
export { Player, type PlayerProps } from './Player';
export { ShareVideoDialog, type ShareVideoDialogProps } from './ShareVideoDialog';
export { ShareVideoForm, type ShareVideoFormProps } from './ShareVideoForm';
export { openShareVideoDialog, playerSharingAvailable, playerTileMenuItems, shareVideoFromChat, sharePlayerUrl, usePlayerSharingAvailable, type PlayerPeerTarget } from './commands';
export { usePlayerTileMenuItems } from './usePlayerTileMenuItems';
export { resolvePlayerSource, type PlayerSource } from './source';
