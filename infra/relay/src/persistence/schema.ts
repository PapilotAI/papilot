import { sql } from "drizzle-orm";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayHostRequestObserved,
  RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  bigint,
  bigserial,
  char,
  foreignKey,
  timestamp,
  uuid,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const relayMobileDevices = pgTable(
  "relay_mobile_devices",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    label: text("label").notNull().default("iOS device"),
    platform: varchar("platform", { length: 16 }).notNull().$type<"ios" | "android">(),
    iosMajorVersion: integer("ios_major_version"),
    androidApiLevel: integer("android_api_level"),
    appVersion: varchar("app_version", { length: 64 }),
    bundleId: varchar("bundle_id", { length: 255 }),
    apsEnvironment: varchar("aps_environment", { length: 16 }).$type<"sandbox" | "production">(),
    pushToken: text("push_token"),
    pushToStartToken: text("push_to_start_token"),
    preferencesJson: jsonb("preferences_json").notNull().$type<RelayAgentAwarenessPreferences>(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_mobile_devices_push_token").on(table.pushToken),
    uniqueIndex("idx_relay_mobile_devices_push_to_start_token").on(table.pushToStartToken),
  ],
);

export const relayLiveActivities = pgTable(
  "relay_live_activities",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    activityPushToken: text("activity_push_token"),
    remoteStartQueuedAt: varchar("remote_start_queued_at", { length: 64 }),
    remoteStartedAt: varchar("remote_started_at", { length: 64 }),
    endedAt: varchar("ended_at", { length: 64 }),
    lastAggregateJson: jsonb("last_aggregate_json").$type<RelayAgentActivityAggregateState>(),
    lastLiveActivityDeliveryAt: varchar("last_live_activity_delivery_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_live_activities_activity_push_token").on(table.activityPushToken),
  ],
);

export const relayEnvironmentLinks = pgTable(
  "relay_environment_links",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentLabel: text("environment_label").notNull().default("T3 Environment"),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointHttpBaseUrl: text("endpoint_http_base_url").notNull(),
    endpointWsBaseUrl: text("endpoint_ws_base_url").notNull(),
    endpointProviderKind: varchar("endpoint_provider_kind", { length: 32 }).notNull(),
    notificationsEnabled: boolean("notifications_enabled").notNull().default(true),
    liveActivitiesEnabled: boolean("live_activities_enabled").notNull().default(true),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull().default(false),
    holdWebhooksWhileOffline: boolean("hold_webhooks_while_offline").notNull().default(false),
    createdByDeviceId: varchar("created_by_device_id", { length: 191 }),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    index("idx_relay_environment_links_environment").on(table.environmentId, table.revokedAt),
  ],
);

export const relayManagedEndpointAllocations = pgTable(
  "relay_managed_endpoint_allocations",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    hostname: text("hostname").notNull(),
    tunnelId: varchar("tunnel_id", { length: 191 }),
    tunnelName: text("tunnel_name").notNull(),
    dnsRecordId: varchar("dns_record_id", { length: 191 }),
    readyAt: varchar("ready_at", { length: 64 }),
    recoveryEnabledAt: varchar("recovery_enabled_at", { length: 64 }),
    recoveryEnvironmentPublicKey: text("recovery_environment_public_key"),
    tunnelReleasedAt: varchar("tunnel_released_at", { length: 64 }),
    origin: jsonb("origin").$type<RelayManagedEndpointOrigin>(),
    generation: integer("generation").notNull().default(0),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    uniqueIndex("idx_relay_managed_endpoint_allocations_hostname").on(table.hostname),
    uniqueIndex("idx_relay_managed_endpoint_allocations_tunnel_name").on(table.tunnelName),
  ],
);

// One row per upstream API whose rate limit is shared by every Worker
// isolate, so a 429 seen by one isolate pauses the rest.
export const relayUpstreamApiPauses = pgTable("relay_upstream_api_pauses", {
  api: varchar("api", { length: 64 }).primaryKey(),
  pausedUntilMs: bigint("paused_until_ms", { mode: "number" }).notNull(),
});

export const relayManagedTunnelLimits = pgTable("relay_managed_tunnel_limits", {
  userId: varchar("user_id", { length: 191 }).primaryKey(),
  maxTunnels: integer("max_tunnels").notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const relayEnvironmentCredentials = pgTable(
  "relay_environment_credentials",
  {
    credentialId: varchar("credential_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    credentialHash: varchar("credential_hash", { length: 191 }).notNull(),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_environment_credentials_hash").on(table.credentialHash),
    index("idx_relay_environment_credentials_environment_key").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

export const relayAgentActivityRows = pgTable(
  "relay_agent_activity_rows",
  {
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    threadId: varchar("thread_id", { length: 512 }).notNull(),
    stateJson: jsonb("state_json").notNull().$type<RelayAgentActivityState>(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.environmentId, table.environmentPublicKey, table.threadId] }),
  ],
);

export const relayDeliveryAttempts = pgTable(
  "relay_delivery_attempts",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    userId: varchar("user_id", { length: 255 }),
    environmentId: varchar("environment_id", { length: 191 }),
    threadId: varchar("thread_id", { length: 512 }),
    deviceId: varchar("device_id", { length: 255 }),
    kind: varchar("kind", { length: 64 }).notNull(),
    sourceJobId: varchar("source_job_id", { length: 64 }),
    tokenSuffix: varchar("token_suffix", { length: 16 }),
    apnsStatus: integer("apns_status"),
    apnsReason: text("apns_reason"),
    apnsId: varchar("apns_id", { length: 128 }),
    transportError: text("transport_error"),
  },
  (table) => [
    index("idx_relay_delivery_attempts_created").on(table.createdAt),
    uniqueIndex("idx_relay_delivery_attempts_source_job").on(table.sourceJobId),
  ],
);

export const relayDpopProofs = pgTable(
  "relay_dpop_proofs",
  {
    thumbprint: varchar("thumbprint", { length: 128 }).notNull(),
    jti: varchar("jti", { length: 255 }).notNull(),
    iat: integer("iat").notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    // No index on expires_at: pruning a few minutes of proofs is cheaper as a scan than
    // maintaining a second index on every request's insert.
    primaryKey({ columns: [table.thumbprint, table.jti] }),
  ],
);

// Clerk account deletions: pending until a pass succeeds after every relay token issued before
// the request has expired, then kept as the record of what was deleted and when. Re-run after a
// backup restore by clearing completed_at.
export const relayAccountDeletions = pgTable(
  "relay_account_deletions",
  {
    userId: varchar("user_id", { length: 255 }).primaryKey(),
    requestedAt: varchar("requested_at", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    completedAt: varchar("completed_at", { length: 64 }),
    // Where to send the deletion notice. Cleared once it is sent, or given up on.
    notifyEmail: varchar("notify_email", { length: 320 }),
    // When sending the notice last failed, so the next sweep tries untried notices first.
    notifyFailedAt: varchar("notify_failed_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_account_deletions_pending")
      .on(table.attempts, table.requestedAt)
      .where(sql`${table.completedAt} is null`),
  ],
);

// Machines asking to join an account without holding its credentials. Rows store a digest of the
// intended address, never the address. `linked` means the approval was claimed once; it is terminal.
// The cron deletes rows a week after they expire.
export const relayHostRequests = pgTable(
  "relay_host_requests",
  {
    requestId: varchar("request_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    hostKeyThumbprint: varchar("host_key_thumbprint", { length: 64 }).notNull(),
    addressDigest: varchar("address_digest", { length: 64 }).notNull(),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull(),
    reportedJson: jsonb("reported_json").notNull().$type<RelayHostRequestReported>(),
    observedJson: jsonb("observed_json").$type<RelayHostRequestObserved>(),
    status: varchar("status", { length: 16 }).notNull().$type<RelayHostRequestStatus>(),
    approverUserId: varchar("approver_user_id", { length: 255 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    lastSeenAt: varchar("last_seen_at", { length: 64 }).notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    decidedAt: varchar("decided_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_host_requests_address").on(table.addressDigest, table.createdAt),
    uniqueIndex("idx_relay_host_requests_active_key")
      .on(table.environmentId, table.hostKeyThumbprint)
      .where(sql`${table.status} in ('pending', 'approved')`),
    index("idx_relay_host_requests_expires").on(table.expiresAt),
  ],
);

// Opt-in portable user settings sync (preferences, shortcuts, quick notes, personal memory, custom skills).
// Never stores secrets, cookies, local paths, or paper content; deleted automatically on account deletion.
export const relayUserSettingsSync = pgTable("relay_user_settings_sync", {
  userId: varchar("user_id", { length: 191 }).primaryKey(),
  version: integer("version").notNull().default(1),
  payloadJson: jsonb("payload_json").notNull().$type<Record<string, unknown>>(),
  updatedByDevice: varchar("updated_by_device", { length: 128 }),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

// Opt-in incremental usage statistics sync (activity events deduplicated by (user_id, event_key) with monotonic seq cursor).
// Never stores secrets, file paths, or paper content; deleted automatically on account deletion or clear.
export const relayUserActivityEvents = pgTable(
  "relay_user_activity_events",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    eventKey: varchar("event_key", { length: 255 }).notNull(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    at: bigint("at", { mode: "number" }).notNull(),
    kind: varchar("kind", { length: 64 }).notNull(),
    projectId: varchar("project_id", { length: 191 }),
    projectName: varchar("project_name", { length: 255 }),
    taskId: varchar("task_id", { length: 191 }),
    agent: varchar("agent", { length: 64 }),
    model: varchar("model", { length: 191 }),
    undoneAt: bigint("undone_at", { mode: "number" }),
    dataJson: jsonb("data_json").notNull().$type<Record<string, unknown>>(),
    sourceDevice: varchar("source_device", { length: 128 }),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.eventKey] }),
    index("idx_relay_user_activity_events_seq").on(table.userId, table.seq),
  ],
);

const instant = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });
const sequence = (name: string) => bigint(name, { mode: "number" }).notNull();
const digest = (name: string) => char(name, { length: 64 }).notNull();

export const relayShares = pgTable(
  "relay_shares",
  {
    id: text("id").primaryKey(),
    ownerUserId: varchar("owner_user_id", { length: 191 }).notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    authorName: varchar("author_name", { length: 120 }),
    status: text("status", { enum: ["active", "revoked"] })
      .notNull()
      .default("active"),
    linkTokenHash: digest("link_token_hash").unique(),
    authorKeyHash: digest("author_key_hash"),
    nextSeq: sequence("next_seq").default(0),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
    expiresAt: instant("expires_at").notNull(),
    revokedAt: instant("revoked_at"),
    purgeAfter: instant("purge_after").notNull(),
  },
  (t) => [
    index("idx_relay_shares_owner").on(t.ownerUserId),
    index("idx_relay_shares_purge").on(t.purgeAfter),
  ],
);

const shareId = () =>
  text("share_id")
    .notNull()
    .references(() => relayShares.id, { onDelete: "cascade" });
type ShareRect = readonly [number, number, number, number];

/**
 * One version of a share's PDF, numbered from 1 in upload order. A row is added when its upload is
 * finalized and never changes, except that it loses its file.
 */
export const relayShareVersions = pgTable(
  "relay_share_versions",
  {
    shareId: shareId(),
    version: integer("version").notNull(),
    // Null once the file is no longer kept: a later version replaced it while it had no comment.
    objectKey: text("object_key").unique(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    sha256: digest("sha256"),
    pageCount: integer("page_count").notNull(),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.version] })],
);

export const relayShareParticipants = pgTable(
  "relay_share_participants",
  {
    id: text("id").primaryKey(),
    shareId: shareId(),
    // A guest's browser holds the token. Null once the participant is an account's.
    tokenHash: char("token_hash", { length: 64 }).unique(),
    accountUserId: varchar("account_user_id", { length: 191 }),
    // The account's verified address when it took the participant.
    accountEmail: varchar("account_email", { length: 320 }),
    displayName: varchar("display_name", { length: 80 }).notNull(),
    // Null until the participant first sends: the author has not seen them.
    seq: bigint("seq", { mode: "number" }),
    createdAt: instant("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("idx_share_participant_id").on(t.shareId, t.id),
    index("idx_share_participant_seq").on(t.shareId, t.seq),
    // One participant per account and share. The account leads, so account
    // deletion finds a reviewer's participants without reading every share's.
    uniqueIndex("idx_share_participant_account").on(t.accountUserId, t.shareId),
  ],
);

export const relayShareComments = pgTable(
  "relay_share_comments",
  {
    id: text("id").primaryKey(),
    shareId: shareId(),
    participantId: text("participant_id").notNull(),
    clientId: uuid("client_id").notNull(),
    // The version the mark was made on. Like the mark, it never changes.
    version: integer("version").notNull(),
    kind: text("kind", { enum: ["delete", "point"] }),
    page: integer("page").notNull(),
    rect: jsonb("rect").notNull().$type<ShareRect>(),
    rects: jsonb("rects").notNull().$type<readonly ShareRect[]>(),
    quote: varchar("quote", { length: 4000 }).notNull(),
    // The reviewer's text now.
    body: varchar("body", { length: 10000 }).notNull(),
    // What the author has, as of the reviewer's last send. `seq`, `sentBody` and `sentAt` are null
    // until the comment is first sent; `sentDeleted` says the author has its deletion.
    seq: bigint("seq", { mode: "number" }),
    sentBody: varchar("sent_body", { length: 10000 }),
    sentDeleted: boolean("sent_deleted").notNull().default(false),
    sentAt: instant("sent_at"),
    createdAt: instant("created_at").notNull().defaultNow(),
    updatedAt: instant("updated_at").notNull().defaultNow(),
    deletedAt: instant("deleted_at"),
  },
  (t) => [
    foreignKey({
      columns: [t.shareId, t.participantId],
      foreignColumns: [relayShareParticipants.shareId, relayShareParticipants.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.shareId, t.version],
      foreignColumns: [relayShareVersions.shareId, relayShareVersions.version],
    }).onDelete("cascade"),
    uniqueIndex("idx_share_comment_client").on(t.participantId, t.clientId),
    index("idx_share_comment_seq").on(t.shareId, t.seq),
    index("idx_share_comment_page").on(t.shareId, t.participantId, t.createdAt, t.id),
    index("idx_share_comment_version").on(t.shareId, t.version),
  ],
);

/** Where a comment made on another version sits in `version`, as the author's Papilot placed it. */
export const relaySharePlacements = pgTable(
  "relay_share_placements",
  {
    commentId: text("comment_id")
      .notNull()
      .references(() => relayShareComments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    page: integer("page").notNull(),
    rect: jsonb("rect").notNull().$type<ShareRect>(),
    rects: jsonb("rects").notNull().$type<readonly ShareRect[]>(),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.version] })],
);

/** A reviewer's sign-in. The token is stored as its hash, like every other share secret. */
export const relayShareSessions = pgTable(
  "relay_share_sessions",
  {
    tokenHash: digest("token_hash").primaryKey(),
    userId: varchar("user_id", { length: 191 }).notNull(),
    name: varchar("name", { length: 80 }).notNull(),
    email: varchar("email", { length: 320 }),
    createdAt: instant("created_at").notNull().defaultNow(),
    expiresAt: instant("expires_at").notNull(),
  },
  (t) => [index("idx_share_session_user").on(t.userId)],
);

export const relayShareGc = pgTable("relay_share_gc", {
  objectKey: text("object_key").primaryKey(),
  reason: text("reason").notNull(),
  enqueuedAt: instant("enqueued_at").notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
});
