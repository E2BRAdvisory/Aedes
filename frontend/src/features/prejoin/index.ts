// Prejoin: device preview, name, picture and the join round trip. `Prejoin` is mounted by `app/routes/Join`.
export { Prejoin, type PrejoinProps } from './Prejoin';
export { Avatar, type AvatarProps } from './Avatar';
export { AvatarPicker, INITIALS_CHOICE, type AvatarChoice, type AvatarPickerProps } from './AvatarPicker';
export { DeviceSelect, type DeviceSelectProps } from './DeviceSelect';
export { NameField, type NameFieldProps } from './NameField';
export { PasswordDialog, type PasswordDialogMode, type PasswordDialogProps } from './PasswordDialog';
export { MediaErrors, type MediaIssue, type MediaIssueSource, type MediaErrorsProps } from './MediaErrors';
export { Preview, type PreviewProps } from './Preview';
export { processAvatarFile, AvatarError, AVATAR_SIZE, type AvatarCanvasDeps, type AvatarErrorCode } from './avatarImage';
export { randomName } from './randomName';
