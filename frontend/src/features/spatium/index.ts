// Spatium (video grid). `Spatium` is the root component the room route mounts.
export { Grid, Grid as Spatium, type GridProps } from './Grid';
export { VideoTile, type VideoTileProps, type TileVariant } from './VideoTile';
export { AvatarFallback, initialsOf, type AvatarFallbackProps } from './AvatarFallback';
export { TileStatus, TileConnection, connectionKind, type TileFlags, type ConnectionKind } from './TileStatus';
export { TileMenu, type TileMenuItem, type TileMenuProps } from './TileMenu';
export { MediaUnlockContext, type MediaUnlockRegistry } from './media';
export { computeGrid, pickStage, type GridLayout, type TileDescriptor, type TileKind } from './layout';
export { isSafeImageSrc } from './safeImage';
export { SnapshotAction, useRoomSnapshot } from './SnapshotAction';
export { FullscreenAction } from './FullscreenAction';
export { DocumentPipAction, DocumentPipButton, DocumentPipPortal, useDocumentPip, type DocumentPipActionProps } from './PipAction';
export { useTileMediaMenuItems } from './TileMediaMenu';
export { CompactRoom } from './CompactRoom';
export { findTileVideo, listTileVideos } from './tileVideo';


// ---- P5-T21 ----
export { ScreenCameraLayout, type ScreenCameraLayoutProps } from './ScreenCameraLayout';
export { ScreenStage, type ScreenStageProps } from './ScreenStage';
export { useTouchZoom, type TouchZoom, type TouchZoomOptions } from './useTouchZoom';
export { composeTileMenuItems, setOwnPrivacy, useTileViewMenuItems } from './TileViewMenu';
export { toScreenCameraMode, fromScreenCameraMode, type ScreenCameraMode } from './layouts';
// ---- end P5-T21 ----
