package protocol

// wireSurfaceWant is the listing that TestWireSurface compares with the source: the
// wire contract of the payloads (types, JSON tags, every exported constant with its
// exact value) as it was when the payload files of P2-T02 and P2-T03 were
// integrated, apart from the renames of that integration (the constants named
// <Scope><Thing>Max<Unit> and the merge of DCChatKind into ChatKind, same values).
const wireSurfaceWant = `type AICancel struct
  AICancel.RequestID string json:"requestId"
type AICapability string
type AIChunk struct
  AIChunk.RequestID string json:"requestId"
  AIChunk.Seq int json:"seq"
  AIChunk.Delta string json:"delta"
  AIChunk.RequestedBy string json:"requestedBy"
  AIChunk.RequesterName string json:"requesterName,omitempty"
  AIChunk.ProviderName string json:"providerName,omitempty"
  AIChunk.Model string json:"model,omitempty"
  AIChunk.Prompt string json:"prompt,omitempty"
type AIDone struct
  AIDone.RequestID string json:"requestId"
  AIDone.FinishReason AIFinishReason json:"finishReason"
  AIDone.Text string json:"text"
  AIDone.Usage *AIUsage json:"usage,omitempty"
  AIDone.RequestedBy string json:"requestedBy"
type AIError struct
  AIError.RequestID string json:"requestId"
  AIError.Code ErrorCode json:"code"
  AIError.Message string json:"message"
  AIError.RequestedBy string json:"requestedBy"
type AIExcerptLine struct
  AIExcerptLine.PeerID string json:"peerId"
  AIExcerptLine.Text string json:"text"
  AIExcerptLine.At int64 json:"at"
type AIFeature struct
  AIFeature.Enabled bool json:"enabled"
  AIFeature.Broadcast bool json:"broadcast"
  AIFeature.BYOK bool json:"byok"
type AIFinishReason string
type AIParams struct
  AIParams.Temperature *float64 json:"temperature,omitempty"
  AIParams.MaxTokens *int json:"maxTokens,omitempty"
type AIPolicy struct
  AIPolicy.Enabled bool json:"enabled"
  AIPolicy.BroadcastAllowed bool json:"broadcastAllowed"
  AIPolicy.BroadcastProviders []AIPolicyProvider json:"broadcastProviders"
  AIPolicy.PrivateAllowed bool json:"privateAllowed"
  AIPolicy.BYOKAllowed bool json:"byokAllowed"
type AIPolicyProvider struct
  AIPolicyProvider.ID string json:"id"
  AIPolicyProvider.Name string json:"name"
  AIPolicyProvider.DefaultModel string json:"defaultModel"
  AIPolicyProvider.Models []string json:"models"
type AIRequest struct
  AIRequest.RequestID string json:"requestId,omitempty"
  AIRequest.Prompt string json:"prompt"
  AIRequest.Capability AICapability json:"capability,omitempty"
  AIRequest.ProviderID string json:"providerId,omitempty"
  AIRequest.Model string json:"model,omitempty"
  AIRequest.Excerpt []AIExcerptLine json:"excerpt,omitempty"
  AIRequest.Params *AIParams json:"params,omitempty"
type AIRequestResult struct
  AIRequestResult.RequestID string json:"requestId"
  AIRequestResult.ProviderID string json:"providerId"
  AIRequestResult.Model string json:"model"
type AIUsage struct
  AIUsage.PromptTokens int json:"promptTokens"
  AIUsage.CompletionTokens int json:"completionTokens"
type APITokenGrant struct
  APITokenGrant.APIToken string json:"apiToken"
  APITokenGrant.ExpiresAt int64 json:"expiresAt"
type Ack struct
  Ack.OK bool json:"ok"
  Ack.Result json.RawMessage json:"result,omitempty" tstype:"unknown"
  Ack.Error *ErrorBody json:"error,omitempty"
type AnnotateClear struct
  AnnotateClear.(embedded) AnnotateTarget tstype:",extends"
  AnnotateClear.DrawerID string json:"drawerId,omitempty"
  AnnotateClear.ClearAll bool json:"clearAll,omitempty"
type AnnotateLaser struct
  AnnotateLaser.(embedded) AnnotateTarget tstype:",extends"
  AnnotateLaser.Point Sealable json:"point" tstype:"Sealable<Point>"
  AnnotateLaser.End bool json:"end"
  AnnotateLaser.DrawerID string json:"drawerId,omitempty"
type AnnotatePermissions struct
  AnnotatePermissions.(embedded) AnnotateTarget tstype:",extends"
  AnnotatePermissions.Allowed bool json:"allowed"
type AnnotateRef struct
  AnnotateRef.(embedded) AnnotateTarget tstype:",extends"
  AnnotateRef.AnnotationID string json:"annotationId"
type AnnotateShapeCreate struct
  AnnotateShapeCreate.(embedded) AnnotateTarget tstype:",extends"
  AnnotateShapeCreate.AnnotationID string json:"annotationId"
  AnnotateShapeCreate.Shape Sealable json:"shape" tstype:"Sealable<ShapeBody>"
  AnnotateShapeCreate.DrawerID string json:"drawerId,omitempty"
type AnnotateShapeMove struct
  AnnotateShapeMove.(embedded) AnnotateTarget tstype:",extends"
  AnnotateShapeMove.AnnotationID string json:"annotationId"
  AnnotateShapeMove.Points Sealable json:"points" tstype:"Sealable<Point[]>"
type AnnotateStroke struct
  AnnotateStroke.(embedded) AnnotateTarget tstype:",extends"
  AnnotateStroke.Stroke Sealable json:"stroke" tstype:"Sealable<StrokeBody>"
  AnnotateStroke.End bool json:"end"
  AnnotateStroke.DrawerID string json:"drawerId,omitempty"
type AnnotateTarget struct
  AnnotateTarget.ScreenOwnerID string json:"screenOwnerId"
type AnnotateText struct
  AnnotateText.(embedded) AnnotateTarget tstype:",extends"
  AnnotateText.AnnotationID string json:"annotationId"
  AnnotateText.Text Sealable json:"text" tstype:"Sealable<TextBody>"
  AnnotateText.DrawerID string json:"drawerId,omitempty"
type AnnotateTextMove struct
  AnnotateTextMove.(embedded) AnnotateTarget tstype:",extends"
  AnnotateTextMove.AnnotationID string json:"annotationId"
  AnnotateTextMove.Pos Sealable json:"pos" tstype:"Sealable<Point>"
type AnnotationsState struct
  AnnotationsState.Disabled []string json:"disabled"
  AnnotationsState.Shapes []StoredShape json:"shapes"
  AnnotationsState.Texts []StoredText json:"texts"
type AuthLevel uint8
type BreakoutBroadcast struct
  BreakoutBroadcast.Message string json:"message"
  BreakoutBroadcast.RoomIndex *int json:"roomIndex,omitempty"
type BreakoutBroadcastResult struct
  BreakoutBroadcastResult.Delivered int json:"delivered"
type BreakoutClose struct
type BreakoutHelp struct
  BreakoutHelp.PeerName string json:"peerName"
  BreakoutHelp.At int64 json:"at"
type BreakoutHelpNotice struct
  BreakoutHelpNotice.RoomIndex int json:"roomIndex"
  BreakoutHelpNotice.RoomName string json:"roomName"
  BreakoutHelpNotice.PeerName string json:"peerName"
type BreakoutHelpReq struct
type BreakoutHelpResult struct
  BreakoutHelpResult.Pending bool json:"pending"
type BreakoutJoin struct
  BreakoutJoin.RoomIndex int json:"roomIndex"
type BreakoutMember struct
  BreakoutMember.PeerID string json:"peerId"
  BreakoutMember.DisplayName string json:"displayName"
  BreakoutMember.Presenter bool json:"presenter"
type BreakoutMessage struct
  BreakoutMessage.Message string json:"message"
  BreakoutMessage.FromName string json:"fromName"
  BreakoutMessage.FromPeerID string json:"fromPeerId"
type BreakoutMoveOrder struct
  BreakoutMoveOrder.RoomID string json:"roomId"
  BreakoutMoveOrder.RoomName string json:"roomName"
  BreakoutMoveOrder.IsMain bool json:"isMain"
  BreakoutMoveOrder.Reason BreakoutMoveReason json:"reason"
  BreakoutMoveOrder.Ticket string json:"ticket"
  BreakoutMoveOrder.ExpiresAt int64 json:"expiresAt"
type BreakoutMoveReason string
type BreakoutMoveReq struct
  BreakoutMoveReq.RoomIndex int json:"roomIndex"
type BreakoutMoveResult struct
  BreakoutMoveResult.Moved bool json:"moved"
type BreakoutOpen struct
  BreakoutOpen.Rooms []string json:"rooms"
  BreakoutOpen.DurationMin int json:"durationMin"
  BreakoutOpen.AllowReturn bool json:"allowReturn"
  BreakoutOpen.Assignments map[string]int json:"assignments"
type BreakoutOpenResult struct
  BreakoutOpenResult.SessionID string json:"sessionId"
  BreakoutOpenResult.Rooms []BreakoutRoomRef json:"rooms"
  BreakoutOpenResult.Skipped []string json:"skipped,omitempty"
type BreakoutRef struct
  BreakoutRef.Main string
  BreakoutRef.Index int
  BreakoutRef.Suffix string
type BreakoutReturn struct
type BreakoutRoomRef struct
  BreakoutRoomRef.Index int json:"index"
  BreakoutRoomRef.Name string json:"name"
type BreakoutRoomView struct
  BreakoutRoomView.Index int json:"index"
  BreakoutRoomView.Name string json:"name"
  BreakoutRoomView.Members []BreakoutMember json:"members"
  BreakoutRoomView.Help *BreakoutHelp json:"help,omitempty"
type BreakoutState struct
  BreakoutState.Active bool json:"active"
  BreakoutState.IsManager bool json:"isManager"
  BreakoutState.Now int64 json:"now"
  BreakoutState.IsMain bool json:"isMain"
  BreakoutState.Room *BreakoutRoomRef json:"room,omitempty"
  BreakoutState.EndsAt int64 json:"endsAt"
  BreakoutState.AllowReturn bool json:"allowReturn"
  BreakoutState.HelpRequested bool json:"helpRequested"
  BreakoutState.MainMembers []BreakoutMember json:"mainMembers,omitempty"
  BreakoutState.Rooms []BreakoutRoomView json:"rooms,omitempty"
type BreakoutStatePush struct
  BreakoutStatePush.State BreakoutState json:"state"
  BreakoutStatePush.Reason BreakoutStateReason json:"reason,omitempty"
type BreakoutStateReason string
type BreakoutStateRequest struct
type BreakoutTicket struct
  BreakoutTicket.RoomID string json:"roomId"
  BreakoutTicket.Ticket string json:"ticket"
  BreakoutTicket.ExpiresAt int64 json:"expiresAt"
type BreakoutWarning struct
  BreakoutWarning.EndsAt int64 json:"endsAt"
  BreakoutWarning.RemainingMs int64 json:"remainingMs"
type CaptionConsent struct
  CaptionConsent.Accepted bool json:"accepted"
type CaptionEngine string
type CaptionFeature struct
  CaptionFeature.WebSpeech bool json:"webSpeech"
  CaptionFeature.Whisper WhisperFeature json:"whisper"
type CaptionRelay struct
  CaptionRelay.Body Sealable json:"body" tstype:"Sealable<SpeechBody>"
type CaptionRequestStart struct
  CaptionRequestStart.Language string json:"language"
  CaptionRequestStart.Engine CaptionEngine json:"engine"
type CaptionState struct
  CaptionState.Active bool json:"active"
  CaptionState.Language string json:"language"
  CaptionState.Engine CaptionEngine json:"engine"
  CaptionState.RequestedBy string json:"requestedBy"
type CaptionStop struct
type ChatBody struct
  ChatBody.MsgID string json:"msgId"
  ChatBody.Text string json:"text"
  ChatBody.Kind ChatKind json:"kind"
  ChatBody.Private bool json:"private"
  ChatBody.ReplyTo string json:"replyTo,omitempty"
  ChatBody.GifURL string json:"gifUrl,omitempty"
type ChatKind string
type ChatRelay struct
  ChatRelay.Body Sealable json:"body" tstype:"Sealable<ChatBody>"
  ChatRelay.Recipients []string json:"recipients,omitempty"
type ChatRelayResult struct
  ChatRelayResult.Delivered int json:"delivered"
type ChatRoomEmoji struct
  ChatRoomEmoji.Emoji string json:"emoji"
  ChatRoomEmoji.Shortcodes string json:"shortcodes,omitempty"
type Class uint8
type ClientMeta struct
  ClientMeta.App string json:"app"
  ClientMeta.Version string json:"version"
  ClientMeta.OS string json:"os,omitempty"
  ClientMeta.OSVersion string json:"osVersion,omitempty"
  ClientMeta.Browser string json:"browser,omitempty"
  ClientMeta.BrowserVersion string json:"browserVersion,omitempty"
  ClientMeta.Device DeviceClass json:"device,omitempty"
type CloseCode int
type CodedError struct
  CodedError.Code ErrorCode
  CodedError.Message string
  CodedError.Field string
  CodedError.RetryAfterMs int64
type ConnState string
type DCChatDelete struct
  DCChatDelete.T DCType json:"t"
  DCChatDelete.MsgID string json:"msgId"
type DCChatEdit struct
  DCChatEdit.T DCType json:"t"
  DCChatEdit.MsgID string json:"msgId"
  DCChatEdit.Text string json:"text"
type DCChatMsg struct
  DCChatMsg.T DCType json:"t"
  DCChatMsg.MsgID string json:"msgId"
  DCChatMsg.Text string json:"text"
  DCChatMsg.Kind ChatKind json:"kind"
  DCChatMsg.Private bool json:"private"
  DCChatMsg.ReplyTo string json:"replyTo,omitempty"
  DCChatMsg.GifURL string json:"gifUrl,omitempty"
  DCChatMsg.SentAt int64 json:"sentAt"
type DCChatReaction struct
  DCChatReaction.T DCType json:"t"
  DCChatReaction.MsgID string json:"msgId"
  DCChatReaction.Emoji string json:"emoji"
  DCChatReaction.Op DCReactionOp json:"op"
type DCEditorLock struct
  DCEditorLock.T DCType json:"t"
  DCEditorLock.Locked bool json:"locked"
type DCEditorOpen struct
  DCEditorOpen.T DCType json:"t"
type DCFileAccept struct
  DCFileAccept.T DCType json:"t"
  DCFileAccept.TransferID string json:"transferId"
  DCFileAccept.ResumeFrom int64 json:"resumeFrom,omitempty"
type DCFileAck struct
  DCFileAck.T DCType json:"t"
  DCFileAck.TransferID string json:"transferId"
  DCFileAck.OK bool json:"ok"
  DCFileAck.SHA256Match *bool json:"sha256Match,omitempty"
type DCFileCancel struct
  DCFileCancel.T DCType json:"t"
  DCFileCancel.TransferID string json:"transferId"
  DCFileCancel.By DCFileCancelBy json:"by"
  DCFileCancel.Reason string json:"reason,omitempty"
type DCFileCancelBy string
type DCFileDone struct
  DCFileDone.T DCType json:"t"
  DCFileDone.TransferID string json:"transferId"
  DCFileDone.TotalBytes int64 json:"totalBytes"
  DCFileDone.Chunks int64 json:"chunks"
  DCFileDone.SHA256 string json:"sha256,omitempty"
type DCFileOffer struct
  DCFileOffer.T DCType json:"t"
  DCFileOffer.TransferID string json:"transferId"
  DCFileOffer.Name string json:"name"
  DCFileOffer.Size int64 json:"size"
  DCFileOffer.Mime string json:"mime"
  DCFileOffer.ChunkBytes int json:"chunkBytes"
  DCFileOffer.SHA256 bool json:"sha256"
  DCFileOffer.Private bool json:"private"
type DCFileProgress struct
  DCFileProgress.T DCType json:"t"
  DCFileProgress.TransferID string json:"transferId"
  DCFileProgress.ReceivedBytes int64 json:"receivedBytes"
type DCFileReject struct
  DCFileReject.T DCType json:"t"
  DCFileReject.TransferID string json:"transferId"
  DCFileReject.Reason DCFileRejectReason json:"reason"
type DCFileRejectReason string
type DCFrag struct
  DCFrag.T DCType json:"t"
  DCFrag.FID string json:"fid"
  DCFrag.I int json:"i"
  DCFrag.N int json:"n"
  DCFrag.D string json:"d"
type DCMicVolume struct
  DCMicVolume.T DCType json:"t"
  DCMicVolume.V int json:"v"
type DCReactionOp string
type DCSpeech struct
  DCSpeech.T DCType json:"t"
  DCSpeech.Text string json:"text"
  DCSpeech.Final bool json:"final"
  DCSpeech.Lang string json:"lang,omitempty"
  DCSpeech.At int64 json:"at"
type DCType string
type DecodeLimits struct
  DecodeLimits.MaxDepth int
  DecodeLimits.MaxTokens int
type DenyReason string
type Deprecation struct
  Deprecation.Type MessageType json:"type"
  Deprecation.Field string json:"field,omitempty"
  Deprecation.RemoveIn string json:"removeIn"
  Deprecation.Note string json:"note,omitempty"
type DeviceClass string
type Direction uint8
type Envelope struct
  Envelope.ID string json:"id"
  Envelope.Type MessageType json:"type"
  Envelope.RoomID string json:"roomId,omitempty"
  Envelope.SenderID string json:"senderId,omitempty"
  Envelope.TargetPeerID string json:"targetPeerId,omitempty"
  Envelope.Payload json.RawMessage json:"payload,omitempty" tstype:"unknown"
  Envelope.Timestamp int64 json:"timestamp"
  Envelope.AckOf string json:"ackOf,omitempty"
type ErrorBody struct
  ErrorBody.Code ErrorCode json:"code"
  ErrorBody.Message string json:"message"
  ErrorBody.RetryAfterMs int64 json:"retryAfterMs,omitempty"
  ErrorBody.Field string json:"field,omitempty"
type ErrorCode string
type Features struct
  Features.Lobby bool json:"lobby"
  Features.Breakout bool json:"breakout"
  Features.Polls bool json:"polls"
  Features.Whiteboard bool json:"whiteboard"
  Features.Annotate bool json:"annotate"
  Features.Editor bool json:"editor"
  Features.FileTransfer FileFeature json:"fileTransfer"
  Features.Captions CaptionFeature json:"captions"
  Features.Translation TranslationFeature json:"translation"
  Features.AI AIFeature json:"ai"
  Features.GifSearch bool json:"gifSearch"
  Features.Geo bool json:"geo"
  Features.Player bool json:"player"
  Features.Recording bool json:"recording"
  Features.Ban bool json:"ban"
  Features.E2EERelay bool json:"e2eeRelay"
  Features.Survey LinkFeature json:"survey"
  Features.Redirect LinkFeature json:"redirect"
  Features.HostProtected bool json:"hostProtected"
  Features.UserAuth bool json:"userAuth"
type FileAbort struct
  FileAbort.TransferID string json:"transferId"
type FileFeature struct
  FileFeature.Enabled bool json:"enabled"
  FileFeature.MaxBytes int64 json:"maxBytes"
type FileMeta struct
  FileMeta.Name string json:"name"
  FileMeta.Size int64 json:"size"
  FileMeta.Mime string json:"mime"
  FileMeta.SHA256 bool json:"sha256,omitempty"
type FileMetaMsg struct
  FileMetaMsg.TransferID string json:"transferId"
  FileMetaMsg.Meta Sealable json:"meta" tstype:"Sealable<FileMeta>"
type FileMetaResult struct
  FileMetaResult.Delivered int json:"delivered"
type FileReceiveAbort struct
  FileReceiveAbort.TransferID string json:"transferId"
type GeoDeny struct
  GeoDeny.RequestID string json:"requestId"
  GeoDeny.Reason GeoDenyReason json:"reason"
type GeoDenyReason string
type GeoGrant struct
  GeoGrant.RequestID string json:"requestId"
  GeoGrant.Position Sealable json:"position" tstype:"Sealable<GeoPosition>"
type GeoPosition struct
  GeoPosition.Lat float64 json:"lat"
  GeoPosition.Lon float64 json:"lon"
  GeoPosition.Accuracy float64 json:"accuracy"
  GeoPosition.Altitude *float64 json:"altitude,omitempty"
  GeoPosition.Timestamp int64 json:"timestamp"
type GeoRequest struct
  GeoRequest.RequestID string json:"requestId"
type HeartbeatConfig struct
  HeartbeatConfig.PingIntervalMs int json:"pingIntervalMs"
  HeartbeatConfig.ClientIdleProbeMs int json:"clientIdleProbeMs"
  HeartbeatConfig.ClientProbeTimeoutMs int json:"clientProbeTimeoutMs"
type ICEConfig struct
  ICEConfig.Servers []ICEServer json:"servers"
  ICEConfig.TransportPolicy ICETransportPolicy json:"transportPolicy"
  ICEConfig.ExpiresAt int64 json:"expiresAt"
type ICEServer struct
  ICEServer.URLs []string json:"urls"
  ICEServer.Username string json:"username,omitempty"
  ICEServer.Credential string json:"credential,omitempty"
type ICETransportPolicy string
type IdentityKind string
type IdentitySummary struct
  IdentitySummary.Authenticated bool json:"authenticated"
  IdentitySummary.Kind IdentityKind json:"kind"
  IdentitySummary.DisplayName string json:"displayName,omitempty"
  IdentitySummary.NameLocked bool json:"nameLocked"
  IdentitySummary.PresenterHint bool json:"presenterHint"
type KickKind string
type LeaveReason string
type Limits struct
  Limits.MaxEnvelopeBytes int json:"maxEnvelopeBytes"
  Limits.MaxWbObjectBytes int json:"maxWbObjectBytes"
  Limits.ChatMaxChars int json:"chatMaxChars"
  Limits.DisplayNameMax int json:"displayNameMax"
  Limits.MaxParticipants int json:"maxParticipants"
  Limits.PollMaxPerRoom int json:"pollMaxPerRoom"
  Limits.PollMaxOptions int json:"pollMaxOptions"
  Limits.BreakoutMaxRooms int json:"breakoutMaxRooms"
  Limits.AckTimeoutMs int json:"ackTimeoutMs"
type LinkFeature struct
  LinkFeature.Active bool json:"active"
  LinkFeature.URL string json:"url,omitempty"
type LobbyAccept struct
type LobbyAcceptAll struct
type LobbyAdmitted struct
  LobbyAdmitted.By string json:"by,omitempty"
type LobbyChangedResult struct
  LobbyChangedResult.Changed bool json:"changed"
type LobbyCountResult struct
  LobbyCountResult.Count int json:"count"
type LobbyEntry struct
  LobbyEntry.PeerID string json:"peerId"
  LobbyEntry.DisplayName string json:"displayName"
  LobbyEntry.Avatar string json:"avatar,omitempty"
  LobbyEntry.WaitingSince int64 json:"waitingSince"
  LobbyEntry.Authenticated bool json:"authenticated"
type LobbyList struct
  LobbyList.Entries []LobbyEntry json:"entries"
type LobbyReject struct
type LobbyRejectAll struct
type LobbyRejectReason string
type LobbyRejected struct
  LobbyRejected.Reason LobbyRejectReason json:"reason"
  LobbyRejected.By string json:"by,omitempty"
type LobbySet struct
  LobbySet.Enabled bool json:"enabled"
type LobbyWaiting struct
  LobbyWaiting.Position int json:"position"
  LobbyWaiting.Since int64 json:"since"
type MessageType string
type ModerationBan struct
  ModerationBan.Reason string json:"reason,omitempty"
type ModerationEjectAll struct
  ModerationEjectAll.Reason string json:"reason,omitempty"
type ModerationHide struct
type ModerationKick struct
  ModerationKick.Reason string json:"reason,omitempty"
type ModerationMute struct
type ModerationNoiseSuppression struct
  ModerationNoiseSuppression.Enabled bool json:"enabled"
type ModerationRecordingNotice struct
  ModerationRecordingNotice.Active bool json:"active"
  ModerationRecordingNotice.Text string json:"text,omitempty"
type ModerationResult struct
  ModerationResult.Affected []string json:"affected"
  ModerationResult.Banned bool json:"banned,omitempty"
type ModerationRoleSet struct
  ModerationRoleSet.Role Role json:"role"
type ModerationStopScreen struct
type Payload any
type PeerChanges struct
  PeerChanges.DisplayName *string json:"displayName,omitempty"
  PeerChanges.Avatar *string json:"avatar,omitempty"
  PeerChanges.Role *Role json:"role,omitempty"
  PeerChanges.Media *PeerMediaPatch json:"media,omitempty"
  PeerChanges.Connection *ConnState json:"connection,omitempty"
type PeerClient struct
  PeerClient.OS string json:"os,omitempty"
  PeerClient.Browser string json:"browser,omitempty"
  PeerClient.Device DeviceClass json:"device,omitempty"
type PeerInfo struct
  PeerInfo.PeerID string json:"peerId"
  PeerInfo.DisplayName string json:"displayName"
  PeerInfo.Avatar string json:"avatar,omitempty"
  PeerInfo.Role Role json:"role"
  PeerInfo.Media PeerMedia json:"media"
  PeerInfo.Client *PeerClient json:"client,omitempty"
  PeerInfo.JoinedAt int64 json:"joinedAt"
  PeerInfo.Connection ConnState json:"connection"
  PeerInfo.Authenticated bool json:"authenticated"
  PeerInfo.NameVerified bool json:"nameVerified"
type PeerMedia struct
  PeerMedia.HasAudio bool json:"hasAudio"
  PeerMedia.HasVideo bool json:"hasVideo"
  PeerMedia.Audio bool json:"audio"
  PeerMedia.Video bool json:"video"
  PeerMedia.Screen bool json:"screen"
  PeerMedia.Hand bool json:"hand"
  PeerMedia.Rec bool json:"rec"
  PeerMedia.Privacy bool json:"privacy"
type PeerMediaPatch struct
  PeerMediaPatch.HasAudio *bool json:"hasAudio,omitempty"
  PeerMediaPatch.HasVideo *bool json:"hasVideo,omitempty"
  PeerMediaPatch.Audio *bool json:"audio,omitempty"
  PeerMediaPatch.Video *bool json:"video,omitempty"
  PeerMediaPatch.Screen *bool json:"screen,omitempty"
  PeerMediaPatch.Hand *bool json:"hand,omitempty"
  PeerMediaPatch.Rec *bool json:"rec,omitempty"
  PeerMediaPatch.Privacy *bool json:"privacy,omitempty"
type PeerRename struct
  PeerRename.DisplayName string json:"displayName"
  PeerRename.Avatar *string json:"avatar,omitempty"
type PeerStatus struct
  PeerStatus.Media PeerMediaPatch json:"media"
type PlayerClose struct
type PlayerOpen struct
  PlayerOpen.URL string json:"url"
type PlayerState struct
  PlayerState.URL string json:"url"
  PlayerState.OpenedBy string json:"openedBy"
  PlayerState.OpenedAt int64 json:"openedAt"
type Point struct
  Point.X float64 json:"x"
  Point.Y float64 json:"y"
type PollCreate struct
  PollCreate.Question string json:"question"
  PollCreate.Options []string json:"options"
  PollCreate.Anonymous bool json:"anonymous"
type PollCreateResult struct
  PollCreateResult.PollID string json:"pollId"
type PollDeleted struct
  PollDeleted.PollID string json:"pollId"
  PollDeleted.DeletedBy string json:"deletedBy"
type PollList struct
  PollList.Polls []PollView json:"polls"
type PollListRequest struct
type PollOptionView struct
  PollOptionView.Text string json:"text"
  PollOptionView.Votes int json:"votes"
  PollOptionView.Voters []string json:"voters,omitempty"
type PollRef struct
  PollRef.PollID string json:"pollId"
type PollUpdate struct
  PollUpdate.Poll PollView json:"poll"
  PollUpdate.CreatedBy string json:"createdBy,omitempty"
  PollUpdate.ClosedBy string json:"closedBy,omitempty"
type PollView struct
  PollView.ID string json:"id"
  PollView.Question string json:"question"
  PollView.Anonymous bool json:"anonymous"
  PollView.Open bool json:"open"
  PollView.CreatedAt int64 json:"createdAt"
  PollView.CreatorName string json:"creatorName"
  PollView.IsMine bool json:"isMine"
  PollView.MyVote int json:"myVote"
  PollView.TotalVotes int json:"totalVotes"
  PollView.Options []PollOptionView json:"options"
type PollVote struct
  PollVote.PollID string json:"pollId"
  PollVote.Option int json:"option"
type ProtocolVersion struct
  ProtocolVersion.Major int json:"major"
  ProtocolVersion.Minor int json:"minor"
type RecordingNotice ModerationRecordingNotice
type RestartReason string
type Role string
type RoomDenied struct
  RoomDenied.Reason DenyReason json:"reason"
  RoomDenied.Detail string json:"detail,omitempty"
  RoomDenied.RetryAfterMs int64 json:"retryAfterMs,omitempty"
  RoomDenied.LoginURL string json:"loginUrl,omitempty"
type RoomJoin struct
  RoomJoin.DisplayName string json:"displayName"
  RoomJoin.Avatar string json:"avatar,omitempty"
  RoomJoin.ClientUUID string json:"clientUuid"
  RoomJoin.Password string json:"password,omitempty"
  RoomJoin.BreakoutTicket string json:"breakoutTicket,omitempty"
  RoomJoin.Media PeerMedia json:"media"
  RoomJoin.Client PeerClient json:"client"
  RoomJoin.DurationSec int json:"durationSec,omitempty"
  RoomJoin.Notify *bool json:"notify,omitempty"
type RoomJoinLockSet struct
  RoomJoinLockSet.Enabled bool json:"enabled"
type RoomJoined struct
  RoomJoined.RoomID string json:"roomId"
  RoomJoined.MainRoomID string json:"mainRoomId"
  RoomJoined.Resumed bool json:"resumed"
  RoomJoined.Self PeerInfo json:"self"
  RoomJoined.Peers []PeerInfo json:"peers"
  RoomJoined.Room RoomState json:"room"
  RoomJoined.ICE ICEConfig json:"ice"
  RoomJoined.Polls []PollView json:"polls"
  RoomJoined.Breakout *BreakoutState json:"breakout,omitempty"
  RoomJoined.Lobby []LobbyEntry json:"lobby,omitempty"
  RoomJoined.Wb WbMeta json:"wb"
  RoomJoined.Annotations AnnotationsState json:"annotations"
  RoomJoined.Player *PlayerState json:"player,omitempty"
  RoomJoined.Captions *CaptionState json:"captions,omitempty"
  RoomJoined.RecordingNotice *RecordingNotice json:"recordingNotice,omitempty"
  RoomJoined.AIPolicy AIPolicy json:"aiPolicy"
  RoomJoined.APIToken APITokenGrant json:"apiToken"
type RoomLeave struct
  RoomLeave.Reason RoomLeaveReason json:"reason,omitempty"
type RoomLeaveReason string
type RoomLock struct
  RoomLock.Password string json:"password"
type RoomPasswordCheck struct
  RoomPasswordCheck.Password string json:"password"
type RoomPasswordCheckResult struct
  RoomPasswordCheckResult.Locked bool json:"locked"
  RoomPasswordCheckResult.OK bool json:"ok"
type RoomPeerJoined struct
  RoomPeerJoined.Peer PeerInfo json:"peer"
type RoomPeerLeft struct
  RoomPeerLeft.PeerID string json:"peerId"
  RoomPeerLeft.Reason LeaveReason json:"reason"
type RoomPeerUpdated struct
  RoomPeerUpdated.PeerID string json:"peerId"
  RoomPeerUpdated.Changes PeerChanges json:"changes"
type RoomState struct
  RoomState.Locked bool json:"locked"
  RoomState.JoinLocked bool json:"joinLocked"
  RoomState.LobbyEnabled bool json:"lobbyEnabled"
  RoomState.MaxParticipants int json:"maxParticipants"
  RoomState.HostID string json:"hostId,omitempty"
  RoomState.TimeLimit *TimeLimitState json:"timeLimit,omitempty"
  RoomState.CreatedAt int64 json:"createdAt"
type RoomUnlock struct
type RoomUpdated struct
  RoomUpdated.Locked *bool json:"locked,omitempty"
  RoomUpdated.JoinLocked *bool json:"joinLocked,omitempty"
  RoomUpdated.LobbyEnabled *bool json:"lobbyEnabled,omitempty"
  RoomUpdated.HostID *string json:"hostId,omitempty"
  RoomUpdated.By string json:"by,omitempty"
  RoomUpdated.ByName string json:"byName,omitempty"
type Sealable json.RawMessage
type Sealed struct
  Sealed.Enc string json:"enc"
  Sealed.IV string json:"iv"
  Sealed.CT string json:"ct"
  Sealed.KID string json:"kid,omitempty"
type ServerMeta struct
  ServerMeta.Version string json:"version"
  ServerMeta.Node string json:"node,omitempty"
type SessionError struct
  SessionError.(embedded) ErrorBody tstype:",extends"
  SessionError.RefID string json:"refId,omitempty"
  SessionError.RefType MessageType json:"refType,omitempty"
  SessionError.Fatal bool json:"fatal"
type SessionHello struct
  SessionHello.Protocol ProtocolVersion json:"protocol"
  SessionHello.Client ClientMeta json:"client"
  SessionHello.Capabilities []string json:"capabilities,omitempty"
  SessionHello.Locale string json:"locale,omitempty"
type SessionICERefresh struct
type SessionKicked struct
  SessionKicked.Kind KickKind json:"kind"
  SessionKicked.By string json:"by,omitempty"
  SessionKicked.ByName string json:"byName,omitempty"
  SessionKicked.Reason string json:"reason,omitempty"
  SessionKicked.Banned bool json:"banned"
type SessionPing struct
type SessionPong struct
  SessionPong.ServerTime int64 json:"serverTime"
type SessionResume struct
  SessionResume.ResumeToken string json:"resumeToken"
  SessionResume.Protocol ProtocolVersion json:"protocol"
  SessionResume.Client ClientMeta json:"client"
  SessionResume.LastRecvID string json:"lastRecvId,omitempty"
type SessionShutdown struct
  SessionShutdown.Reason ShutdownReason json:"reason"
  SessionShutdown.Message string json:"message"
  SessionShutdown.ReconnectAfterMs int64 json:"reconnectAfterMs"
type SessionTokenRefresh struct
type SessionWelcome struct
  SessionWelcome.SessionID string json:"sessionId"
  SessionWelcome.PeerID string json:"peerId"
  SessionWelcome.ResumeToken string json:"resumeToken"
  SessionWelcome.ResumeGraceMs int64 json:"resumeGraceMs"
  SessionWelcome.Resumed bool json:"resumed"
  SessionWelcome.ReplayTruncated bool json:"replayTruncated,omitempty"
  SessionWelcome.ServerTime int64 json:"serverTime"
  SessionWelcome.Protocol ProtocolVersion json:"protocol"
  SessionWelcome.Server ServerMeta json:"server"
  SessionWelcome.Identity IdentitySummary json:"identity"
  SessionWelcome.Features Features json:"features"
  SessionWelcome.Limits Limits json:"limits"
  SessionWelcome.ICE ICEConfig json:"ice"
  SessionWelcome.Heartbeat HeartbeatConfig json:"heartbeat"
  SessionWelcome.Deprecations []Deprecation json:"deprecations,omitempty"
type ShapeBody struct
  ShapeBody.Tool ShapeTool json:"tool"
  ShapeBody.Color string json:"color"
  ShapeBody.Width float64 json:"width"
  ShapeBody.Points []Point json:"points"
type ShapeTool string
type ShutdownReason string
type Spec struct
  Spec.Type MessageType
  Spec.Dir Direction
  Spec.Class Class
  Spec.Auth AuthLevel
  Spec.Target TargetRule
  Spec.MaxBytes int
  Spec.Shape DecodeLimits
  Spec.Bucket string
  Spec.Rate float64
  Spec.Burst int
  Spec.Retry bool
  Spec.Droppable bool
  Spec.Relay bool
  Spec.E2EE []string
  Spec.Responses []MessageType
  Spec.Result func() Payload
  Spec.Timeout time.Duration
  Spec.New func() Payload
type SpeechBody struct
  SpeechBody.Text string json:"text"
  SpeechBody.Final bool json:"final"
  SpeechBody.Lang string json:"lang,omitempty"
  SpeechBody.At int64 json:"at"
type StoredShape struct
  StoredShape.ScreenOwnerID string json:"screenOwnerId"
  StoredShape.AnnotationID string json:"annotationId"
  StoredShape.DrawerID string json:"drawerId"
  StoredShape.Shape Sealable json:"shape" tstype:"Sealable<ShapeBody>"
type StoredText struct
  StoredText.ScreenOwnerID string json:"screenOwnerId"
  StoredText.AnnotationID string json:"annotationId"
  StoredText.DrawerID string json:"drawerId"
  StoredText.Text Sealable json:"text" tstype:"Sealable<TextBody>"
type StrokeBody struct
  StrokeBody.Points []Point json:"points"
  StrokeBody.Tool StrokeTool json:"tool"
  StrokeBody.Color string json:"color,omitempty"
  StrokeBody.Width float64 json:"width,omitempty"
type StrokeTool string
type TargetRule uint8
type TextAlign string
type TextBody struct
  TextBody.Text string json:"text"
  TextBody.X float64 json:"x"
  TextBody.Y float64 json:"y"
  TextBody.Color string json:"color"
  TextBody.FontSize int json:"fontSize" tstype:"12 | 16 | 20 | 24 | 32"
  TextBody.Bold bool json:"bold"
  TextBody.Italic bool json:"italic"
  TextBody.Underline bool json:"underline"
  TextBody.Strikethrough bool json:"strikethrough"
  TextBody.BoxWidth float64 json:"boxWidth"
  TextBody.TextAlign TextAlign json:"textAlign"
  TextBody.BackgroundColor string json:"backgroundColor"
  TextBody.Rotation int json:"rotation" tstype:"-45 | -30 | -15 | 0 | 15 | 30 | 45"
type TextOpts struct
  TextOpts.Min int
  TextOpts.Max int
  TextOpts.Multiline bool
type TimeLimitEnded struct
  TimeLimitEnded.GraceMs int64 json:"graceMs"
  TimeLimitEnded.DisconnectAt int64 json:"disconnectAt"
type TimeLimitStarted TimeLimitState
type TimeLimitState struct
  TimeLimitState.DurationMs int64 json:"durationMs"
  TimeLimitState.EndsAt int64 json:"endsAt"
  TimeLimitState.RemainingMs int64 json:"remainingMs"
  TimeLimitState.Reached bool json:"reached"
type TransceiverRole string
type TranscribeRequest struct
  TranscribeRequest.Audio string json:"audio"
  TranscribeRequest.MimeType string json:"mimeType"
  TranscribeRequest.Language string json:"language,omitempty"
  TranscribeRequest.DurationMs int json:"durationMs"
type TranscribeResult struct
  TranscribeResult.Text string json:"text"
  TranscribeResult.Language string json:"language"
type TranslateRequest struct
  TranslateRequest.Text string json:"text"
  TranslateRequest.TargetLanguage string json:"targetLanguage"
type TranslateResult struct
  TranslateResult.Text string json:"text"
  TranslateResult.TargetLanguage string json:"targetLanguage"
type TranslationFeature struct
  TranslationFeature.Enabled bool json:"enabled"
  TranslationFeature.MaxChars int json:"maxChars"
  TranslationFeature.Languages []TranslationLang json:"languages"
type TranslationLang struct
  TranslationLang.Code string json:"code"
  TranslationLang.Name string json:"name"
type Transport uint8
type TypeLimitsFunc func(t MessageType) (maxBytes int, lim DecodeLimits, ok bool)
type ValidateOptions struct
  ValidateOptions.FileBytesMax int64
  ValidateOptions.AIExcerptLinesMax int
  ValidateOptions.TranslateCharsMax int
type Validator struct
type WbAction struct
  WbAction.Action WbActionKind json:"action"
  WbAction.Color string json:"color,omitempty"
  WbAction.Enabled *bool json:"enabled,omitempty"
  WbAction.Version uint64 json:"version,omitempty"
type WbActionKind string
type WbMeta struct
  WbMeta.Version uint64 json:"version"
  WbMeta.ObjectCount int json:"objectCount"
  WbMeta.BgColor string json:"bgColor,omitempty"
  WbMeta.Locked bool json:"locked"
  WbMeta.ParticipantNames bool json:"participantNames"
  WbMeta.Open bool json:"open"
type WbObjectRemove struct
  WbObjectRemove.ObjectID string json:"objectId"
type WbObjectRemoved struct
  WbObjectRemoved.ObjectID string json:"objectId"
  WbObjectRemoved.Version uint64 json:"version"
type WbObjectUpsert struct
  WbObjectUpsert.ObjectID string json:"objectId"
  WbObjectUpsert.Object Sealable json:"object" tstype:"Sealable<FabricObject>"
type WbObjectUpserted struct
  WbObjectUpserted.(embedded) WbObjectUpsert tstype:",extends"
  WbObjectUpserted.Version uint64 json:"version"
  WbObjectUpserted.AuthorID string json:"authorId"
  WbObjectUpserted.AuthorName string json:"authorName"
type WbPointer struct
  WbPointer.X float64 json:"x"
  WbPointer.Y float64 json:"y"
  WbPointer.Active bool json:"active"
type WbSnapshot struct
  WbSnapshot.SnapshotID string json:"snapshotId"
  WbSnapshot.Version uint64 json:"version"
  WbSnapshot.Part int json:"part"
  WbSnapshot.Parts int json:"parts"
  WbSnapshot.Meta *WbMeta json:"meta,omitempty"
  WbSnapshot.Objects []WbStoredObject json:"objects"
type WbSnapshotGet struct
type WbSnapshotGetResult struct
  WbSnapshotGetResult.SnapshotID string json:"snapshotId"
  WbSnapshotGetResult.Version uint64 json:"version"
  WbSnapshotGetResult.Parts int json:"parts"
type WbStoredObject struct
  WbStoredObject.ObjectID string json:"objectId"
  WbStoredObject.Object Sealable json:"object" tstype:"Sealable<FabricObject>"
  WbStoredObject.Version uint64 json:"version"
  WbStoredObject.AuthorID string json:"authorId"
  WbStoredObject.AuthorName string json:"authorName"
type WbVersionResult struct
  WbVersionResult.Version uint64 json:"version"
type WebRTCAnswer struct
  WebRTCAnswer.Gen uint32 json:"gen"
  WebRTCAnswer.SDP string json:"sdp"
  WebRTCAnswer.Transceivers map[string]TransceiverRole json:"transceivers,omitempty"
  WebRTCAnswer.FPAuth string json:"fpAuth,omitempty"
type WebRTCIce struct
  WebRTCIce.Gen uint32 json:"gen"
  WebRTCIce.Candidate string json:"candidate"
  WebRTCIce.SDPMid *string json:"sdpMid,omitempty"
  WebRTCIce.SDPMLineIndex *uint16 json:"sdpMLineIndex,omitempty"
  WebRTCIce.UsernameFragment string json:"usernameFragment,omitempty"
type WebRTCOffer struct
  WebRTCOffer.Gen uint32 json:"gen"
  WebRTCOffer.SDP string json:"sdp"
  WebRTCOffer.Transceivers map[string]TransceiverRole json:"transceivers"
  WebRTCOffer.ICERestart bool json:"iceRestart,omitempty"
  WebRTCOffer.FPAuth string json:"fpAuth,omitempty"
type WebRTCRestart struct
  WebRTCRestart.Gen uint32 json:"gen"
  WebRTCRestart.Reason RestartReason json:"reason"
type WhisperFeature struct
  WhisperFeature.Enabled bool json:"enabled"
  WhisperFeature.SegmentSeconds int json:"segmentSeconds"
const AICapabilityChat AICapability = "chat"
const AICapabilitySummarize AICapability = "summarize"
const AIExcerptLineMaxLen untyped int = 2000
const AIExcerptLinesMaxDefault untyped int = 20
const AIExcerptMaxBytes untyped int = 16384
const AIFinishContentFilter AIFinishReason = "content_filter"
const AIFinishLength AIFinishReason = "length"
const AIFinishStop AIFinishReason = "stop"
const AIModelMaxLen untyped int = 128
const AIPromptMaxLen untyped int = 8000
const AIProviderIDMaxLen untyped int = 64
const AITemperatureMax untyped int = 2
const AITokensMax untyped int = 8192
const APITokenMaxLen untyped int = 4096
const AnnotateBoxWidthMax untyped float = 4/5
const AnnotateBoxWidthMin untyped float = 3/20
const AnnotateEnvelopeOverhead untyped int = 1024
const AnnotateShapeEnvelopeMaxBytes untyped int = 164864
const AnnotateShapeMaxBytes untyped int = 163840
const AnnotateShapePointsMax untyped int = 2048
const AnnotateShapeTokensMax untyped int = 12000
const AnnotateShapesMax untyped int = 500
const AnnotateStrokePointsMax untyped int = 128
const AnnotateTextMaxLen untyped int = 1000
const AnnotateTextsMax untyped int = 200
const AnnotateWidthMax untyped float = 1/20
const AnnotateWidthMin untyped float = 1/1000
const AnnotationIDPattern untyped string = "^[A-Za-z0-9:_\\-]{1,100}$"
const AuthHost AuthLevel = 6
const AuthLobbyOrMember AuthLevel = 3
const AuthMember AuthLevel = 4
const AuthNone AuthLevel = 0
const AuthPre AuthLevel = 1
const AuthPresenter AuthLevel = 5
const AuthSession AuthLevel = 2
const AvatarDataURLMaxLen untyped int = 49152
const BCP47TagMaxLen untyped int = 35
const BCP47TagPattern untyped string = "^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$"
const Base64URL32Pattern untyped string = "^[A-Za-z0-9_\\-]{42}[AEIMQUYcgkosw048]$"
const BreakoutAssignmentsMax untyped int = 64
const BreakoutDurationMaxMinutes untyped int = 240
const BreakoutIDPattern untyped string = "^[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}~b([1-9]|1[0-9]|20)-[0-9a-f]{12}$"
const BreakoutMainRoomIndex untyped int = -1
const BreakoutMessageMaxLen untyped int = 300
const BreakoutMoveClosed BreakoutMoveReason = "closed"
const BreakoutMoveHost BreakoutMoveReason = "host"
const BreakoutMoveIdle BreakoutMoveReason = "idle"
const BreakoutMoveSelf BreakoutMoveReason = "self"
const BreakoutMoveTimeout BreakoutMoveReason = "timeout"
const BreakoutReasonClosed BreakoutStateReason = "closed"
const BreakoutReasonIdle BreakoutStateReason = "idle"
const BreakoutReasonOpened BreakoutStateReason = "opened"
const BreakoutReasonTimeout BreakoutStateReason = "timeout"
const BreakoutRoomNameMaxLen untyped int = 40
const BreakoutRoomsMax untyped int = 20
const BreakoutSuffixLen untyped int = 12
const BreakoutTicketMaxLen untyped int = 2048
const C2S Direction = 1
const CapabilitiesMax untyped int = 32
const CapabilityMaxLen untyped int = 32
const CaptionEngineWebSpeech CaptionEngine = "webspeech"
const CaptionEngineWhisper CaptionEngine = "whisper"
const CaptionRelayBodyMaxBytes untyped int = 8192
const ChatEmojiMaxLen untyped int = 16
const ChatKindAI ChatKind = "ai"
const ChatKindFileRef ChatKind = "file_ref"
const ChatKindGif ChatKind = "gif"
const ChatKindText ChatKind = "text"
const ChatRecipientsMax untyped int = 64
const ChatRelayBodyMaxBytes untyped int = 16384
const ChatShortcodesMaxLen untyped int = 64
const ChatTextMaxLen untyped int = 4000
const ClassEvent Class = 2
const ClassPush Class = 3
const ClassRequest Class = 1
const ClassResponse Class = 4
const ClientMetaFieldMaxLen untyped int = 32
const ClientUUIDMaxLen untyped int = 100
const ClientUUIDPattern untyped string = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
const CloseAbuse CloseCode = 4009
const CloseAuthFailed CloseCode = 4001
const CloseBanned CloseCode = 4005
const CloseGoingAway CloseCode = 1001
const CloseHandshakeTimeout CloseCode = 4002
const CloseHeartbeatTimeout CloseCode = 4013
const CloseIdleTimeout CloseCode = 4012
const CloseInternalError CloseCode = 1011
const CloseKicked CloseCode = 4004
const CloseMessageTooBig CloseCode = 1009
const CloseNormal CloseCode = 1000
const ClosePolicyViolation CloseCode = 1008
const CloseProtocolError CloseCode = 4000
const CloseRoomChanged CloseCode = 4014
const CloseRoomClosed CloseCode = 4006
const CloseServerShutdown CloseCode = 4010
const CloseSessionExpired CloseCode = 4011
const CloseSlowConsumer CloseCode = 4008
const CloseSuperseded CloseCode = 4007
const CloseUnsupportedVersion CloseCode = 4003
const CodeAIBYOKDisabled ErrorCode = "ai.byok_disabled"
const CodeAIBYOKInvalidKey ErrorCode = "ai.byok_invalid_key"
const CodeAIBYOKURLRejected ErrorCode = "ai.byok_url_rejected"
const CodeAIBudgetExceeded ErrorCode = "ai.budget_exceeded"
const CodeAICancelled ErrorCode = "ai.cancelled"
const CodeAICapabilityDisabled ErrorCode = "ai.capability_disabled"
const CodeAIContentRejected ErrorCode = "ai.content_rejected"
const CodeAIDisabled ErrorCode = "ai.disabled"
const CodeAIFieldNotAllowed ErrorCode = "ai.field_not_allowed"
const CodeAIModelNotAllowed ErrorCode = "ai.model_not_allowed"
const CodeAIProviderUnknown ErrorCode = "ai.provider_unknown"
const CodeAIQuotaExceeded ErrorCode = "ai.quota_exceeded"
const CodeAIRoleNotAllowed ErrorCode = "ai.role_not_allowed"
const CodeAIUpstreamBadResponse ErrorCode = "ai.upstream_bad_response"
const CodeAIUpstreamRateLimited ErrorCode = "ai.upstream_rate_limited"
const CodeAIUpstreamRedirect ErrorCode = "ai.upstream_redirect"
const CodeAIUpstreamRejected ErrorCode = "ai.upstream_rejected"
const CodeAIUpstreamResponseTooLarge ErrorCode = "ai.upstream_response_too_large"
const CodeAIUpstreamTimeout ErrorCode = "ai.upstream_timeout"
const CodeAIUpstreamUnauthorized ErrorCode = "ai.upstream_unauthorized"
const CodeAIUpstreamUnavailable ErrorCode = "ai.upstream_unavailable"
const CodeAPIBadRequest ErrorCode = "api.bad_request"
const CodeAPIEndpointDisabled ErrorCode = "api.endpoint_disabled"
const CodeAPINotFound ErrorCode = "api.not_found"
const CodeAPIPayloadTooLarge ErrorCode = "api.payload_too_large"
const CodeAPIUnsupportedMediaType ErrorCode = "api.unsupported_media_type"
const CodeAPIValidationFailed ErrorCode = "api.validation_failed"
const CodeAnnotateExists ErrorCode = "annotate.exists"
const CodeAnnotateForbidden ErrorCode = "annotate.forbidden"
const CodeAnnotateLimitReached ErrorCode = "annotate.limit_reached"
const CodeAnnotateNotFound ErrorCode = "annotate.not_found"
const CodeAnnotateNotSharing ErrorCode = "annotate.not_sharing"
const CodeAuthForbidden ErrorCode = "auth.forbidden"
const CodeAuthIPNotAllowed ErrorCode = "auth.ip_not_allowed"
const CodeAuthInvalidAPIKey ErrorCode = "auth.invalid_api_key"
const CodeAuthLoginBlocked ErrorCode = "auth.login_blocked"
const CodeAuthLoginFailed ErrorCode = "auth.login_failed"
const CodeAuthRoomNotAllowed ErrorCode = "auth.room_not_allowed"
const CodeAuthTicketInvalid ErrorCode = "auth.ticket_invalid"
const CodeAuthTokenExpired ErrorCode = "auth.token_expired"
const CodeAuthUnauthorized ErrorCode = "auth.unauthorized"
const CodeBreakoutAlreadyOpen ErrorCode = "breakout.already_open"
const CodeBreakoutHelpPending ErrorCode = "breakout.help_pending"
const CodeBreakoutMessageRequired ErrorCode = "breakout.message_required"
const CodeBreakoutNested ErrorCode = "breakout.nested"
const CodeBreakoutNoPresenter ErrorCode = "breakout.no_presenter"
const CodeBreakoutNotOpen ErrorCode = "breakout.not_open"
const CodeBreakoutPresenterPresent ErrorCode = "breakout.presenter_present"
const CodeBreakoutReturnNotAllowed ErrorCode = "breakout.return_not_allowed"
const CodeBreakoutRoomNotFound ErrorCode = "breakout.room_not_found"
const CodeBreakoutTicketInvalid ErrorCode = "breakout.ticket_invalid"
const CodeClientDisconnected ErrorCode = "client.disconnected"
const CodeClientTimeout ErrorCode = "client.timeout"
const CodeFeatureDisabled ErrorCode = "feature.disabled"
const CodeFileInvalidName ErrorCode = "file.invalid_name"
const CodeFileTooLarge ErrorCode = "file.too_large"
const CodeGIFDisabled ErrorCode = "gif.disabled"
const CodeGIFUpstreamError ErrorCode = "gif.upstream_error"
const CodeGeoNoPendingRequest ErrorCode = "geo.no_pending_request"
const CodeInternal ErrorCode = "internal"
const CodeMattermostCommandUnknown ErrorCode = "mattermost.command_unknown"
const CodeMattermostTokenInvalid ErrorCode = "mattermost.token_invalid"
const CodePeerNameLocked ErrorCode = "peer.name_locked"
const CodePeerNotFound ErrorCode = "peer.not_found"
const CodePeerSelfTarget ErrorCode = "peer.self_target"
const CodePlayerInvalidURL ErrorCode = "player.invalid_url"
const CodePollClosed ErrorCode = "poll.closed"
const CodePollInvalidOption ErrorCode = "poll.invalid_option"
const CodePollInvalidOptions ErrorCode = "poll.invalid_options"
const CodePollLimitReached ErrorCode = "poll.limit_reached"
const CodePollNotFound ErrorCode = "poll.not_found"
const CodePollQuestionRequired ErrorCode = "poll.question_required"
const CodeProtocolBadJSON ErrorCode = "protocol.bad_json"
const CodeProtocolDuplicateHandshake ErrorCode = "protocol.duplicate_handshake"
const CodeProtocolInvalidEnvelope ErrorCode = "protocol.invalid_envelope"
const CodeProtocolInvalidPayload ErrorCode = "protocol.invalid_payload"
const CodeProtocolNotReady ErrorCode = "protocol.not_ready"
const CodeProtocolTooLarge ErrorCode = "protocol.too_large"
const CodeProtocolUnknownType ErrorCode = "protocol.unknown_type"
const CodeProtocolVersionUnsupported ErrorCode = "protocol.version_unsupported"
const CodeRateLimited ErrorCode = "rate.limited"
const CodeRoomAlreadyJoined ErrorCode = "room.already_joined"
const CodeRoomBanned ErrorCode = "room.banned"
const CodeRoomFull ErrorCode = "room.full"
const CodeRoomInvalidID ErrorCode = "room.invalid_id"
const CodeRoomJoinLocked ErrorCode = "room.join_locked"
const CodeRoomLocked ErrorCode = "room.locked"
const CodeRoomMismatch ErrorCode = "room.mismatch"
const CodeRoomNameTaken ErrorCode = "room.name_taken"
const CodeRoomNotFound ErrorCode = "room.not_found"
const CodeRoomNotInLobby ErrorCode = "room.not_in_lobby"
const CodeRoomNotJoined ErrorCode = "room.not_joined"
const CodeRoomPasswordBlocked ErrorCode = "room.password_blocked"
const CodeRoomTimeLimitReached ErrorCode = "room.time_limit_reached"
const CodeServerBusy ErrorCode = "server.busy"
const CodeServerShuttingDown ErrorCode = "server.shutting_down"
const CodeServerUnavailable ErrorCode = "server.unavailable"
const CodeSessionResumeExpired ErrorCode = "session.resume_expired"
const CodeSessionResumeUnknown ErrorCode = "session.resume_unknown"
const CodeSessionSuperseded ErrorCode = "session.superseded"
const CodeSlackSignatureInvalid ErrorCode = "slack.signature_invalid"
const CodeTranscribeBadAudio ErrorCode = "transcribe.bad_audio"
const CodeTranscribeDisabled ErrorCode = "transcribe.disabled"
const CodeTranslateDisabled ErrorCode = "translate.disabled"
const CodeTranslateEmpty ErrorCode = "translate.empty"
const CodeTranslateUnsupportedLanguage ErrorCode = "translate.unsupported_language"
const CodeTurnDisabled ErrorCode = "turn.disabled"
const CodeWBLocked ErrorCode = "wb.locked"
const CodeWBNotFound ErrorCode = "wb.not_found"
const CodeWBObjectLimit ErrorCode = "wb.object_limit"
const CodeWBPointerDisabled ErrorCode = "wb.pointer_disabled"
const CodeWBTooLarge ErrorCode = "wb.too_large"
const CombiningRunMax untyped int = 30
const ConnOnline ConnState = "online"
const ConnReconnecting ConnState = "reconnecting"
const DCCancelReceiver DCFileCancelBy = "receiver"
const DCCancelSender DCFileCancelBy = "sender"
const DCChannelCollabID untyped int = 0
const DCChannelCollabLabel untyped string = "reliable-collab"
const DCChannelCollabProtocol untyped string = "aedes.collab.v1"
const DCChannelFileID untyped int = 1
const DCChannelFileLabel untyped string = "file-transfer"
const DCChannelFileProtocol untyped string = "aedes.file.v1"
const DCChunkMaxBytes untyped int = 65512
const DCChunkMinBytes untyped int = 16360
const DCFileBlobCompactBytes untyped int = 16777216
const DCFileBufferedLowThreshold untyped int = 1048576
const DCFileCancelReasonMaxLen untyped int = 64
const DCFileDefaultFrameBytes untyped int = 65536
const DCFileFlagLast untyped int = 1
const DCFileFrameHeaderBytes untyped int = 24
const DCFileFrameTypeData untyped int = 1
const DCFileFrameVersion untyped int = 1
const DCFileHighWaterBytes untyped int = 8388608
const DCFileIncomingPerPeerMax untyped int = 8
const DCFileLegacyFrameBytes untyped int = 16384
const DCFileOfferTimeoutSec untyped int = 120
const DCFileOutgoingPerPeerMax untyped int = 4
const DCFilePartialDiscardSec untyped int = 600
const DCFileProgressEveryBytes untyped int = 4194304
const DCFileStallTimeoutSec untyped int = 30
const DCFileTransferIDBytes untyped int = 16
const DCFragCountMax untyped int = 1024
const DCFragReassembledMaxBytes untyped int = 4194304
const DCFragTimeoutSec untyped int = 30
const DCFrameMaxBytes untyped int = 65536
const DCMicVolumeMax untyped int = 100
const DCReactionAdd DCReactionOp = "add"
const DCReactionRemove DCReactionOp = "remove"
const DCRejectBusy DCFileRejectReason = "busy"
const DCRejectDeclined DCFileRejectReason = "declined"
const DCRejectTooLarge DCFileRejectReason = "too_large"
const DCSHA256HexLen untyped int = 64
const DCTChatDelete DCType = "chat.delete"
const DCTChatEdit DCType = "chat.edit"
const DCTChatMsg DCType = "chat.msg"
const DCTChatReaction DCType = "chat.reaction"
const DCTEditorLock DCType = "editor.lock"
const DCTEditorOpen DCType = "editor.open"
const DCTFileAccept DCType = "file.accept"
const DCTFileAck DCType = "file.ack"
const DCTFileCancel DCType = "file.cancel"
const DCTFileDone DCType = "file.done"
const DCTFileOffer DCType = "file.offer"
const DCTFileProgress DCType = "file.progress"
const DCTFileReject DCType = "file.reject"
const DCTFrag DCType = "frag"
const DCTMicVolume DCType = "mic.volume"
const DCTSpeech DCType = "speech"
const DCTWbDelta DCType = "wb.delta"
const DCYjsDocIDMaxLen untyped int = 32
const DCYjsDocIDMinLen untyped int = 1
const DCYjsKindAwareness untyped int = 2
const DCYjsKindSync untyped int = 0
const DCYjsKindUpdate untyped int = 1
const DCYjsMarker untyped int = 161
const DCYjsUpdateMaxBytes untyped int = 4194304
const DefaultJSONTokensMax untyped int = 10000
const DefaultMessageMaxBytes untyped int = 65536
const DenyBanned DenyReason = "banned"
const DenyDetailMaxLen untyped int = 64
const DenyFull DenyReason = "full"
const DenyInvalidRoom DenyReason = "invalid_room"
const DenyJoinLocked DenyReason = "join_locked"
const DenyLocked DenyReason = "locked"
const DenyNotAllowed DenyReason = "not_allowed"
const DenyTimeLimitReached DenyReason = "time_limit_reached"
const DenyUnauthorized DenyReason = "unauthorized"
const DeprecationsMax untyped int = 64
const DeviceDesktop DeviceClass = "desktop"
const DeviceMobile DeviceClass = "mobile"
const DeviceTablet DeviceClass = "tablet"
const DisplayNameMaxLen untyped int = 64
const EmojiPresentationSelector rune = 65039
const EnvelopeMaxBytes untyped int = 1064960
const EnvelopeTokensMargin untyped int = 100
const FileBytesMaxDefault int64 = 2147483648
const FileMimeMaxLen untyped int = 127
const FileNameMaxLen untyped int = 255
const GeoAccuracyMaxMeters untyped int = 100000
const GeoDenied GeoDenyReason = "denied"
const GeoTimeout GeoDenyReason = "timeout"
const GeoUnavailable GeoDenyReason = "unavailable"
const HexColorPattern untyped string = "^#[0-9a-fA-F]{6}$"
const ICECandidateMaxLen untyped int = 1024
const ICEPolicyAll ICETransportPolicy = "all"
const ICEPolicyRelay ICETransportPolicy = "relay"
const ICEServerURLsMax untyped int = 16
const ICEServersMax untyped int = 16
const ICEURLMaxLen untyped int = 512
const ICEUsernameFragMaxLen untyped int = 256
const IdentityAnonymous IdentityKind = "anonymous"
const IdentityHostUser IdentityKind = "host_user"
const IdentityOIDC IdentityKind = "oidc"
const IdentityPeerJWT IdentityKind = "peer_jwt"
const JSONDepthMax untyped int = 32
const KickKindBan KickKind = "ban"
const KickKindDuplicate KickKind = "duplicate"
const KickKindEjectAll KickKind = "eject_all"
const KickKindKick KickKind = "kick"
const LeaveBanned LeaveReason = "banned"
const LeaveEjected LeaveReason = "ejected"
const LeaveKicked LeaveReason = "kicked"
const LeaveLeft LeaveReason = "left"
const LeaveMoved LeaveReason = "moved"
const LeaveRoomClosed LeaveReason = "room_closed"
const LeaveSuperseded LeaveReason = "superseded"
const LeaveTimeLimit LeaveReason = "time_limit"
const LeaveTimeout LeaveReason = "timeout"
const LobbyRejectedByPresenter LobbyRejectReason = "rejected"
const LobbyRejectedRoomClosed LobbyRejectReason = "room_closed"
const LobbyRejectedTimeout LobbyRejectReason = "timeout"
const MessageTypeMaxLen untyped int = 48
const MessageTypePattern untyped string = "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*){0,3}$"
const MidMaxLen untyped int = 32
const ModerationReasonMaxLen untyped int = 200
const ObjectIDPattern untyped string = "^[A-Za-z0-9:_.\\-]{1,200}$"
const OutboundEnvelopeMaxBytes untyped int = 1048576
const OutboundTokensMax untyped int = 524288
const PasswordMaxBytes untyped int = 128
const PeerClientBrowserMaxLen untyped int = 64
const PeerClientOSMaxLen untyped int = 64
const PollOptionMaxLen untyped int = 120
const PollOptionsMax untyped int = 10
const PollOptionsMin untyped int = 2
const PollQuestionMaxLen untyped int = 300
const PollRawOptionsMax untyped int = 20
const PollRetractVote untyped int = -1
const PollVoterNameMaxLen untyped int = 60
const PollsPerRoomMax untyped int = 20
const ProtocolMajor untyped int = 1
const ProtocolMinor untyped int = 0
const ProtocolVersionMax untyped int = 1000
const ReconnectAfterMaxMs untyped int = 5000
const ReconnectAfterMinMs untyped int = 1000
const RecordingTextMaxLen untyped int = 300
const RelayCopyExtraMaxBytes untyped int = 1024
const RestartFPMismatch RestartReason = "fp_mismatch"
const RestartICEFailed RestartReason = "ice_failed"
const RestartNoOffer RestartReason = "no_offer"
const RestartRebuild RestartReason = "rebuild"
const RestartResync RestartReason = "resync"
const RoleGuest Role = "guest"
const RoleHost Role = "host"
const RolePresenter Role = "presenter"
const RoomDurationMaxSec untyped int = 359999
const RoomIDForbiddenSequence untyped string = ".."
const RoomIDMaxLen untyped int = 64
const RoomIDPattern untyped string = "^[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}$"
const RoomLeaveBreakout RoomLeaveReason = "breakout"
const RoomLeaveNavigate RoomLeaveReason = "navigate"
const RoomLeaveUser RoomLeaveReason = "user"
const S2C Direction = 2
const SDPMaxBytes untyped int = 60000
const SealedAlgorithm untyped string = "A256GCM"
const SealedCTMaxChars untyped int = 1048576
const SealedIVBytes untyped int = 12
const SealedKIDLen untyped int = 8
const SealedTagBytes untyped int = 16
const ServerMetaFieldMaxLen untyped int = 64
const ShapeArrow ShapeTool = "arrow"
const ShapeCircle ShapeTool = "circle"
const ShapeDiamond ShapeTool = "diamond"
const ShapeHighlighter ShapeTool = "highlighter"
const ShapePencil ShapeTool = "pencil"
const ShapeRectangle ShapeTool = "rectangle"
const ShutdownMaintenance ShutdownReason = "maintenance"
const ShutdownMessageMaxLen untyped int = 500
const ShutdownRestart ShutdownReason = "restart"
const SpeechTextMaxLen untyped int = 1000
const StrokePen StrokeTool = "pen"
const StrokeVanishing StrokeTool = "vanishing"
const TargetNone TargetRule = 0
const TargetOptional TargetRule = 2
const TargetRequired TargetRule = 1
const TextAlignCenter TextAlign = "center"
const TextAlignLeft TextAlign = "left"
const TextAlignRight TextAlign = "right"
const TextMaxLen untyped int = 100000
const TransceiverCam TransceiverRole = "cam"
const TransceiverMic TransceiverRole = "mic"
const TransceiverScreen TransceiverRole = "screen"
const TransceiverScreenAudio TransceiverRole = "screen-audio"
const TransceiversMax untyped int = 16
const TranscribeAudioMaxChars untyped int = 1048576
const TranscribeDurationMaxMs untyped int = 30000
const TranscribeEnvelopeMaxBytes untyped int = 1049600
const TranscribeEnvelopeOverhead untyped int = 1024
const TranscribeMimeMaxLen untyped int = 128
const TransferIDPattern untyped string = "^[0-9a-f]{32}$"
const TranslateCharsMaxDefault untyped int = 1000
const TranslateLangCodePattern untyped string = "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$"
const TransportBoth Transport = 3
const TransportREST Transport = 2
const TransportWS Transport = 1
const URLMaxLen untyped int = 2048
const UUIDv7Pattern untyped string = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
const WbActionBgColor WbActionKind = "bgcolor"
const WbActionClear WbActionKind = "clear"
const WbActionClose WbActionKind = "close"
const WbActionLock WbActionKind = "lock"
const WbActionOpen WbActionKind = "open"
const WbActionParticipantNames WbActionKind = "participant_names"
const WbActionRedo WbActionKind = "redo"
const WbActionUndo WbActionKind = "undo"
const WbActionUnlock WbActionKind = "unlock"
const WbAuthorNameMaxLen untyped int = 40
const WbCoordinateMax untyped int = 100000
const WbNumberMax untyped float = 1000000000000000
const WbObjectDepthMax untyped int = 16
const WbObjectItemsMax untyped int = 10000
const WbObjectMaxBytes untyped int = 524288
const WbObjectTokensMax untyped int = 100000
const WbObjectsMax untyped int = 5000
const WbRoomMaxBytes untyped int = 16777216
const WbSnapshotPartMaxBytes untyped int = 1048576
const WbTextMaxLen untyped int = 10000
const WbUpsertDepthMax untyped int = 18
const WbUpsertEnvelopeMaxBytes untyped int = 655360
const WbUpsertTokensMax untyped int = 100100
const WebRTCIceEnvelopeMaxBytes untyped int = 2048
`
