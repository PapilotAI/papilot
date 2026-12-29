CREATE TABLE "relay_share_comments" (
	"id" text PRIMARY KEY,
	"share_id" text NOT NULL,
	"participant_id" text NOT NULL,
	"client_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"kind" text,
	"page" integer NOT NULL,
	"rect" jsonb NOT NULL,
	"rects" jsonb NOT NULL,
	"quote" varchar(4000) NOT NULL,
	"body" varchar(10000) NOT NULL,
	"seq" bigint,
	"sent_body" varchar(10000),
	"sent_deleted" boolean DEFAULT false NOT NULL,
	"sent_at" timestamp(3) with time zone,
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
	"token_hash" char(64) UNIQUE,
	"account_user_id" varchar(191),
	"account_email" varchar(320),
	"display_name" varchar(80) NOT NULL,
	"seq" bigint,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_share_placements" (
	"comment_id" text,
	"version" integer,
	"page" integer NOT NULL,
	"rect" jsonb NOT NULL,
	"rects" jsonb NOT NULL,
	CONSTRAINT "relay_share_placements_pkey" PRIMARY KEY("comment_id","version")
);
--> statement-breakpoint
CREATE TABLE "relay_share_sessions" (
	"token_hash" char(64) PRIMARY KEY,
	"user_id" varchar(191) NOT NULL,
	"name" varchar(80) NOT NULL,
	"email" varchar(320),
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_share_versions" (
	"share_id" text,
	"version" integer,
	"object_key" text NOT NULL UNIQUE,
	"byte_size" bigint NOT NULL,
	"sha256" char(64) NOT NULL,
	"page_count" integer NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relay_share_versions_pkey" PRIMARY KEY("share_id","version")
);
--> statement-breakpoint
CREATE TABLE "relay_shares" (
	"id" text PRIMARY KEY,
	"owner_user_id" varchar(191) NOT NULL,
	"title" varchar(200) NOT NULL,
	"author_name" varchar(120),
	"status" text DEFAULT 'active' NOT NULL,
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
CREATE INDEX "idx_share_comment_version" ON "relay_share_comments" ("share_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_participant_id" ON "relay_share_participants" ("share_id","id");--> statement-breakpoint
CREATE INDEX "idx_share_participant_seq" ON "relay_share_participants" ("share_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_participant_account" ON "relay_share_participants" ("account_user_id","share_id");--> statement-breakpoint
CREATE INDEX "idx_share_session_user" ON "relay_share_sessions" ("user_id");--> statement-breakpoint
CREATE INDEX "idx_relay_shares_owner" ON "relay_shares" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "idx_relay_shares_purge" ON "relay_shares" ("purge_after");--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_KLMofWRMhJtV_fkey" FOREIGN KEY ("share_id","participant_id") REFERENCES "relay_share_participants"("share_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_comments" ADD CONSTRAINT "relay_share_comments_s94bZDABzoVs_fkey" FOREIGN KEY ("share_id","version") REFERENCES "relay_share_versions"("share_id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_participants" ADD CONSTRAINT "relay_share_participants_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_placements" ADD CONSTRAINT "relay_share_placements_comment_id_relay_share_comments_id_fkey" FOREIGN KEY ("comment_id") REFERENCES "relay_share_comments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relay_share_versions" ADD CONSTRAINT "relay_share_versions_share_id_relay_shares_id_fkey" FOREIGN KEY ("share_id") REFERENCES "relay_shares"("id") ON DELETE CASCADE;