// Made by `pnpm db:schema` from the migrations. Do not edit.
import type { ColumnType } from "kysely";

import type { JsonText, JsonValue } from "../json";

type BigInteger = ColumnType<bigint, bigint | number>;
type Time = ColumnType<Date>;
type Json = ColumnType<JsonValue, JsonText>;
/** The database fills it in when an insert leaves it out. */
type Filled<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;
type Computed<T> =
  T extends ColumnType<infer S, infer _I, infer _U>
    ? ColumnType<S, never>
    : ColumnType<T, never>;

export type FileStorageStatus =
  | "available"
  | "missing";

export type FileTextStatus =
  | "pending"
  | "ready"
  | "failed"
  | "skipped";

export type JobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "dead"
  | "cancelled";

export type RecentAction =
  | "opened"
  | "uploaded"
  | "created"
  | "renamed"
  | "moved"
  | "downloaded"
  | "trashed"
  | "restored"
  | "edited";

export type RestoreReconciliationStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed";

export type ShareAccess =
  | "view"
  | "upload"
  | "view_upload";

export type ShareSenderName =
  | "off"
  | "optional"
  | "required";

export type ShareTargetType =
  | "file"
  | "folder";

interface BackgroundJob {
  attemptCount: Filled<number>;
  cancelledAt: Time | null;
  cancelledByUserId: string | null;
  completedAt: Time | null;
  createdAt: Filled<Time>;
  dedupeKey: string | null;
  errorCode: string | null;
  id: Filled<string>;
  kind: string;
  lastError: string | null;
  leaseExpiresAt: Time | null;
  lockedAt: Time | null;
  lockedBy: string | null;
  maxAttempts: Filled<number>;
  payloadJson: Json;
  priority: Filled<number>;
  progressJson: Filled<Json>;
  queueName: Filled<string>;
  runAt: Filled<Time>;
  startedAt: Time | null;
  status: Filled<JobStatus>;
  timeoutAt: Time | null;
  updatedAt: Filled<Time>;
}

interface BackgroundJobEvent {
  createdAt: Filled<Time>;
  id: Filled<string>;
  jobId: string;
  message: string | null;
  metadataJson: Filled<Json>;
  type: string;
  workerId: string | null;
}

interface BackupDrive {
  backupsJson: Filled<Json>;
  checkedAt: Filled<Time>;
  createdAt: Filled<Time>;
  driveId: string | null;
  enabled: Filled<boolean>;
  freeBytes: BigInteger | null;
  lastError: string | null;
  lastFailedAt: Time | null;
  name: string;
  neededBytes: BigInteger | null;
  sameDisk: Filled<boolean>;
  status: string;
  totalBytes: BigInteger | null;
  usedBytes: BigInteger | null;
}

interface DeviceAuthCode {
  codeChallenge: string | null;
  codeHash: string;
  createdAt: Filled<Time>;
  deviceName: string | null;
  expiresAt: Time;
  id: Filled<string>;
  kind: string;
  redirectUri: string | null;
  sessionId: string | null;
  usedAt: Time | null;
  userId: string;
}

interface FavoriteFile {
  createdAt: Filled<Time>;
  fileId: string;
  id: Filled<string>;
  quickAccessPinnedAt: Time | null;
  userId: string;
}

interface FavoriteFolder {
  createdAt: Filled<Time>;
  folderId: string;
  id: Filled<string>;
  quickAccessPinnedAt: Time | null;
  userId: string;
}

interface File {
  clientModifiedAt: Time | null;
  contentChecksum: string | null;
  createdAt: Filled<Time>;
  deletedAt: Time | null;
  folderId: string | null;
  id: Filled<string>;
  keptChecksum: string | null;
  mimeType: string;
  modifiedAt: Computed<Time>;
  originalName: string;
  ownerUserId: string;
  searchName: Filled<string>;
  sizeBytes: BigInteger;
  storageCheckedAt: Time | null;
  storageDamagedAt: Time | null;
  storageKey: string;
  storageMissingAt: Time | null;
  storageRevision: Filled<number>;
  storageStatus: Filled<FileStorageStatus>;
  trashEntryId: string | null;
  updatedAt: Filled<Time>;
}

interface FileText {
  error: string | null;
  fileId: string;
  ocrDone: Filled<number>;
  ocrLanguages: string[] | null;
  ocrPages: number[] | null;
  ownerUserId: string;
  readAt: Filled<Time>;
  source: string | null;
  sourceChecksum: string | null;
  sourceSize: BigInteger | null;
  status: FileTextStatus;
  text: Filled<string>;
  truncated: Filled<boolean>;
  wantedAt: Time | null;
  words: string | null;
}

interface FileVersion {
  clientModifiedAt: Time | null;
  contentChecksum: string;
  createdAt: Filled<Time>;
  editSessionId: string | null;
  fileId: string;
  id: Filled<string>;
  keptUntilDeleted: Filled<boolean>;
  mimeType: string;
  ownerUserId: string;
  savedAt: Time;
  sizeBytes: BigInteger;
  storageKey: string;
  storageRevision: Filled<number>;
}

interface Folder {
  color: string | null;
  createdAt: Filled<Time>;
  deletedAt: Time | null;
  icon: string | null;
  id: Filled<string>;
  isFilesRoot: Filled<boolean>;
  isLockedRoot: Filled<boolean>;
  locked: Filled<boolean>;
  modifiedAt: Filled<Time>;
  name: string;
  ownerUserId: string;
  parentId: string | null;
  storageRevision: Filled<number>;
  trashEntryId: string | null;
  treeSizeBytes: Filled<BigInteger>;
}

interface Instance {
  authSecret: string | null;
  changesStartAt: Filled<BigInteger>;
  createdAt: Filled<Time>;
  filesFolderId: string | null;
  id: Filled<string>;
  lastUpdateCheckAt: Time | null;
  name: string;
  setupCompletedAt: Filled<Time>;
  storageProtocolVersion: Filled<number>;
  updateCheckError: string | null;
  updateReleases: Json | null;
  updatedAt: Filled<Time>;
}

interface MediaDerivative {
  audioCodec: string | null;
  createdAt: Filled<Time>;
  durationSeconds: number | null;
  error: string | null;
  fileId: string;
  generatedAt: Time | null;
  generationJobId: string | null;
  height: number | null;
  id: Filled<string>;
  kind: string;
  lastSharedAt: Time | null;
  lastViewedAt: Time | null;
  mimeType: string | null;
  profile: string;
  sizeBytes: BigInteger | null;
  status: string;
  storageKey: string | null;
  storageRevision: Filled<number>;
  updatedAt: Filled<Time>;
  videoCodec: string | null;
  width: number | null;
}

interface Passkey {
  counter: BigInteger;
  createdAt: Filled<Time>;
  credentialId: string;
  host: string;
  id: Filled<string>;
  lastUsedAt: Time | null;
  name: string;
  publicKey: string;
  transports: string[];
  userId: string;
}

interface PasswordTry {
  key: string;
  retryAt: Time | null;
  triedAt: Time;
  tries: number;
}

interface RecentFile {
  fileId: string;
  id: Filled<string>;
  lastAction: RecentAction | null;
  lastInteractedAt: Time;
  userId: string;
}

interface RecentFolder {
  folderId: string;
  id: Filled<string>;
  lastAction: RecentAction | null;
  lastInteractedAt: Time;
  userId: string;
}

interface RestoreReconciliationRun {
  backgroundJobId: string | null;
  completedAt: Time | null;
  createdAt: Filled<Time>;
  detailsJson: Json | null;
  id: Filled<string>;
  lastError: string | null;
  missingOriginalCount: Filled<number>;
  orphanedStorageCount: Filled<number>;
  startedAt: Time | null;
  status: Filled<RestoreReconciliationStatus>;
  triggeredByUserId: string | null;
  updatedAt: Filled<Time>;
}

interface Session {
  createdAt: Filled<Time>;
  deviceName: string | null;
  deviceSessionId: string | null;
  expiresAt: Time;
  id: Filled<string>;
  ipAddress: string | null;
  keyFolderId: string | null;
  keyNoEnd: Filled<boolean>;
  keyReadOnly: Filled<boolean>;
  keyUse: string | null;
  lastSeenAt: Time | null;
  lockedResetUntil: Time | null;
  lockedUntil: Time | null;
  revokedAt: Time | null;
  tokenHash: string;
  updatedAt: Filled<Time>;
  userAgent: string | null;
  userId: string;
  viaOidc: Filled<boolean>;
}

interface ShareLink {
  access: Filled<ShareAccess>;
  createdAt: Filled<Time>;
  createdByUserId: string;
  downloadDisabled: Filled<boolean>;
  expiresAt: Time;
  fileId: string | null;
  folderId: string | null;
  id: Filled<string>;
  label: string | null;
  lastReceivedAt: Time | null;
  passwordHash: string | null;
  receivedBytes: Filled<BigInteger>;
  receivedFiles: Filled<number>;
  revokedAt: Time | null;
  senderName: Filled<ShareSenderName>;
  targetType: ShareTargetType;
  tokenHash: string;
  tokenLookupKey: string;
  updatedAt: Filled<Time>;
  uploadLimitBytes: BigInteger | null;
  uploadNote: string | null;
  uploadTitle: string | null;
}

interface StorageChange {
  clientModifiedAt: Time | null;
  contentChecksum: string | null;
  createdAt: Filled<Time>;
  itemId: string;
  itemType: string;
  kind: string;
  mutationId: string | null;
  name: string;
  originDeviceId: string | null;
  ownerUserId: string;
  parentId: string | null;
  path: string;
  previousParentId: string | null;
  previousPath: string | null;
  reason: string | null;
  seq: Filled<BigInteger>;
  sizeBytes: BigInteger | null;
  storageRevision: number;
}

interface StorageMutation {
  attemptCount: Filled<number>;
  claimFailureCount: Filled<number>;
  completedAt: Time | null;
  createdAt: Filled<Time>;
  id: Filled<string>;
  idempotencyKey: string | null;
  intentJson: Json;
  kind: string;
  lastAttemptAt: Time | null;
  lastError: string | null;
  leaseExpiresAt: Time | null;
  leaseOwner: string | null;
  leaseToken: Filled<BigInteger>;
  metadataCommittedAt: Time | null;
  metadataOperationsApplied: Filled<number>;
  nextAttemptAt: Time | null;
  originDeviceId: string | null;
  ownerUserId: string;
  parentId: string | null;
  recoveryRequiredAt: Time | null;
  requestHash: string | null;
  reservedBytes: BigInteger | null;
  resultJson: Json | null;
  reviewJson: Json | null;
  reviewNoticeSeenAt: Time | null;
  reviewedAt: Time | null;
  status: string;
  updatedAt: Filled<Time>;
}

interface StorageMutationEntity {
  afterJson: Json | null;
  beforeJson: Json | null;
  createdAt: Filled<Time>;
  entityId: string;
  entityType: string;
  id: Filled<string>;
  mutationId: string;
  postRevision: number;
  preRevision: number;
}

interface StorageMutationOperation {
  mutationId: string;
  operation: Json;
  ordinal: number;
}

interface StorageMutationResource {
  acquiredAt: Filled<Time>;
  fenceToken: BigInteger;
  id: Filled<string>;
  mutationId: string;
  releasedAt: Time | null;
  resourceKey: string;
}

interface StorageMutationStep {
  action: string;
  appliedAt: Time | null;
  attemptCount: Filled<number>;
  createdAt: Filled<Time>;
  expectedChecksum: string | null;
  expectedFileStat: string | null;
  expectedNodeType: string | null;
  expectedSizeBytes: BigInteger | null;
  id: Filled<string>;
  lastError: string | null;
  mutationId: string;
  ordinal: number;
  sourceKey: string | null;
  status: Filled<string>;
  targetKey: string | null;
  treeManifestDigest: string | null;
  updatedAt: Filled<Time>;
}

interface StorageUsedKey {
  key: string;
}

interface SystemSettings {
  backupKeep: Filled<number>;
  backupRunTime: Filled<string>;
  backupWeekdays: Filled<number[]>;
  createdAt: Filled<Time>;
  fileVersionRetentionDays: Filled<number>;
  id: Filled<string>;
  maintenanceRunTime: Filled<string>;
  maxUploadBytes: Filled<BigInteger>;
  mediaPreviewCrf: Filled<number>;
  mediaPreviewEnabled: Filled<boolean>;
  mediaPreviewGenerateOnFirstView: Filled<boolean>;
  mediaPreviewGenerateOnShare: Filled<boolean>;
  mediaPreviewGenerateOnUpload: Filled<boolean>;
  mediaPreviewMaxHeight: Filled<number>;
  mediaPreviewRetentionDays: Filled<number>;
  mediaPreviewThresholdBytes: Filled<BigInteger>;
  mediaThumbnailsEnabled: Filled<boolean>;
  ocrLanguages: Filled<string[] | null>;
  ocrMode: string | null;
  requireTwoStep: Filled<boolean>;
  resumableMaxReservedBytesInstance: Filled<BigInteger>;
  resumableMaxReservedBytesPerUser: Filled<BigInteger>;
  sessionMaxAgeDays: Filled<number>;
  timeZone: Filled<string>;
  trashRetentionDays: Filled<number>;
  updateChannel: string | null;
  updateCheckEnabled: Filled<boolean>;
  updateCheckRepository: Filled<string>;
  updatedAt: Filled<Time>;
  uploadStagingRetentionHours: Filled<number>;
  uploadTimeoutMinutes: Filled<number>;
  workerHeartbeatMaxAgeSeconds: Filled<number>;
  zipArchiveRetentionDays: Filled<number>;
}

interface TrashEntry {
  createdAt: Filled<Time>;
  deletedAt: Time;
  id: Filled<string>;
  layoutVersion: string;
  locked: Filled<boolean>;
  ownerUserId: string;
  rootEntityId: string;
  rootKind: string;
  storageRootKey: string | null;
  treeManifestDigest: string | null;
  updatedAt: Filled<Time>;
}

interface UploadChunk {
  chunkIndex: number;
  completedAt: Filled<Time>;
  endByte: BigInteger;
  id: Filled<string>;
  sessionId: string;
  sizeBytes: BigInteger;
  startByte: BigInteger;
}

interface UploadSession {
  chunkSizeBytes: BigInteger | null;
  cleanupAttemptCount: Filled<number>;
  cleanupLastAttemptAt: Time | null;
  cleanupLastError: string | null;
  clientModifiedAt: Time | null;
  committedFileId: string | null;
  conflictStrategy: string;
  createdAt: Filled<Time>;
  expectedChecksum: string | null;
  expiresAt: Time;
  folderId: string | null;
  id: Filled<string>;
  idempotencyKey: string | null;
  mimeType: string;
  originalName: string;
  ownerUserId: string;
  protocolVersion: Filled<number>;
  receivedBytes: Filled<BigInteger>;
  requestHash: string | null;
  shareLinkId: string | null;
  stagingReleasedAt: Time | null;
  status: string;
  storageMutationId: string | null;
  terminalAt: Time | null;
  tmpPath: string;
  totalSizeBytes: BigInteger;
  updatedAt: Filled<Time>;
}

interface User {
  avatarUrl: string | null;
  committedStorageBytes: Filled<BigInteger | null>;
  createdAt: Filled<Time>;
  deleteStopJson: Json | null;
  deletingAt: Time | null;
  disabledAt: Time | null;
  displayName: string | null;
  email: string;
  id: Filled<string>;
  isAdmin: Filled<boolean>;
  isOwner: Filled<boolean>;
  lockedPinClearedAt: Time | null;
  lockedPinHash: string | null;
  oidcIssuer: string | null;
  oidcSubject: string | null;
  passwordChangeRequiredAt: Time | null;
  passwordHash: string | null;
  recoveryCodeHashes: Filled<string[]>;
  storageId: string;
  storageLimitBytes: BigInteger | null;
  temporaryPasswordIssuedAt: Time | null;
  temporaryPasswordIssuedByUserId: string | null;
  twoStepLastSlot: number | null;
  twoStepSecret: string | null;
  updatedAt: Filled<Time>;
}

interface UserPreference {
  clockFormat: Filled<string>;
  createdAt: Filled<Time>;
  defaultView: Filled<string>;
  id: Filled<string>;
  onboardingCompletedAt: Time | null;
  showFolderPreviews: Filled<boolean>;
  showLockedInSidebar: Filled<boolean>;
  showPinsInSidebar: Filled<boolean>;
  showUpdateNotifications: Filled<boolean>;
  startPage: Filled<string>;
  theme: Filled<string>;
  timeZone: Filled<string>;
  updatedAt: Filled<Time>;
  userId: string;
}

interface WorkerInstance {
  createdAt: Filled<Time>;
  currentJobId: string | null;
  hostname: string;
  id: string;
  lastHeartbeatAt: Filled<Time>;
  metadataJson: Filled<Json>;
  pid: number;
  startedAt: Filled<Time>;
  status: string;
  stoppedAt: Time | null;
  updatedAt: Filled<Time>;
  version: string | null;
}

interface ZipArchive {
  contentKey: string;
  createdAt: Filled<Time>;
  error: string | null;
  expiresAt: Time;
  fileCount: number | null;
  fileName: string | null;
  id: Filled<string>;
  idsJson: Json;
  sizeBytes: BigInteger | null;
  status: string;
  storageKey: string | null;
  storageRevision: Filled<number>;
  updatedAt: Filled<Time>;
  userId: string;
}

export interface DB {
  BackgroundJob: BackgroundJob;
  BackgroundJobEvent: BackgroundJobEvent;
  BackupDrive: BackupDrive;
  DeviceAuthCode: DeviceAuthCode;
  FavoriteFile: FavoriteFile;
  FavoriteFolder: FavoriteFolder;
  File: File;
  FileText: FileText;
  FileVersion: FileVersion;
  Folder: Folder;
  Instance: Instance;
  MediaDerivative: MediaDerivative;
  Passkey: Passkey;
  PasswordTry: PasswordTry;
  RecentFile: RecentFile;
  RecentFolder: RecentFolder;
  RestoreReconciliationRun: RestoreReconciliationRun;
  Session: Session;
  ShareLink: ShareLink;
  StorageChange: StorageChange;
  StorageMutation: StorageMutation;
  StorageMutationEntity: StorageMutationEntity;
  StorageMutationOperation: StorageMutationOperation;
  StorageMutationResource: StorageMutationResource;
  StorageMutationStep: StorageMutationStep;
  StorageUsedKey: StorageUsedKey;
  SystemSettings: SystemSettings;
  TrashEntry: TrashEntry;
  UploadChunk: UploadChunk;
  UploadSession: UploadSession;
  User: User;
  UserPreference: UserPreference;
  WorkerInstance: WorkerInstance;
  ZipArchive: ZipArchive;
}
