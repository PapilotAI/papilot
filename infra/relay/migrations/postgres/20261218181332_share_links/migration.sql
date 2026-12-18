CREATE TABLE "relay_share_comments" (
	"id" text PRIMARY KEY,
	"share_id" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"client_id" uuid NOT NULL,
	"kind" text,
	"page" integer NOT NULL,
	"rect" jsonb NOT NULL,
	"rects" jsonb NOT NULL,
	"quote" varchar(4000) NOT NULL,
	"body" varchar(10000) NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"seq" bigint NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp(3) with time zone
);
--> statement-breakpoint
CREATE TABLE "relay_share_gc" (
	"object_key" text PRIMARY KEY,
	"reason" text NOT NULL,
	"enqueued_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "relay_share_participants" (
	"id" text PRIMARY KEY,
	"share_id" text NOT NULL,
	"token_hash" char(64) NOT NULL UNIQUE,
	"display_name" varchar(80) NOT NULL,
	"seq" bigint NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_share_snapshots" (
	"id" text PRIMARY KEY,
	"share_id" text NOT NULL,
	"upload_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"object_key" text NOT NULL UNIQUE,
	"byte_size" bigint NOT NULL,
	"sha256" char(64) NOT NULL,
	"page_count" integer NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp(3) with time zone
);
--> statement-breakpoint
CREATE TABLE "relay_shares" (
	"id" text PRIMARY KEY,
	"owner_user_id" varchar(191) NOT NULL,
	"title" varchar(200) NOT NULL,
	"author_name" varchar(120),
	"status" text DEFAULT 'active' NOT NULL,
	"accepting_comments" boolean DEFAULT true NOT NULL,
	"link_token_hash" char(64) NOT NULL UNIQUE,
	"author_key_hash" char(64) NOT NULL,
	"next_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"revoked_at" timestamp(3) with time zone,
	"purge_after" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_comment_client" ON "relay_share_comments" ("participant_id","client_id");--> statement-breakpoint
CREATE INDEX "idx_share_comment_seq" ON "relay_share_comments" ("share_id","seq");--> statement-breakpoint
CREATE INDEX "idx_share_comment_page" ON "relay_share_comments" ("share_id","participant_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_participant_id" ON "relay_share_participants" ("share_id","id");--> statement-breakpoint
CREATE INDEX "idx_share_participant_seq" ON "relay_share_participants" ("share_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_snapshot_id" ON "relay_share_snapshots" ("share_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_snapshot_version" ON "relay_share_snapshots" ("share_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_snapshot_upload" ON "relay_share_snapshots" ("share_id","upload_id");--> statement-breakpoint
CREATE INDEX "idx_share_snapshot_pending" ON "relay_share_snapshots" ("created_at") WHERE "status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_relay_shares_owner" ON "relay_shares" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_relay_shares_purge" ON "relay_shares" ("purge_after");--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_mlGQoReQ6lMN_fkey" FOREIGN KEY ("share_id","snapshot_id") REFERENCES "relay_share_snapshots"("share_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_KLMofWRMhJtV_fkey" FOREIGN KEY ("share_id","participant_id") REFERENCES "relay_share_participants"("share_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_participants" ADD CONSTRAINT "relay_share_participants_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_snapshots" ADD CONSTRAINT "relay_share_snapshots_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;