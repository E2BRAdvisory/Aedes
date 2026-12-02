// Instrumenta (control dock). `Dock` is the root component the room route mounts.
export { Dock, type DockProps } from './Dock';
export { MicButton } from './MicButton';
export { CamButton, SwapCameraButton } from './CamButton';
export { ScreenButton } from './ScreenButton';
export { HandButton } from './HandButton';
export { DeviceMenu, type DeviceMenuProps } from './DeviceMenu';
export { useWakeLockMoreSlot } from './useWakeLockMoreSlot';
export { MoreMenu, featureEnabled, moreMenuIsEmpty, visibleSlots, type MoreMenuProps, type MoreMenuSlot, type OverflowControls } from './MoreMenu';
export { LeaveButton, type LeaveButtonProps } from './LeaveButton';
// P5-T23: keyboard layer, push-to-talk, dock visibility
export { PushToTalk, usePushToTalkButton, type PushToTalkProps } from './PushToTalk';
export { DockVisibility, type DockVisibilityProps } from './DockVisibility';
export { useDockShortcuts, type DockShortcutOptions } from './useDockShortcuts';
