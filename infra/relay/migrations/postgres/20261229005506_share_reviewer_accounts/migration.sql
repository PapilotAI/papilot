CREATE TABLE "relay_share_sessions" (
	"token_hash" char(64) PRIMARY KEY,
	"user_id" varchar(191) NOT NULL,
	"name" varchar(80) NOT NULL,
	"email" varchar(320),
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "relay_share_participants" ADD COLUMN "account_user_id" varchar(191);--> statement-breakpoint
ALTER TABLE "relay_share_participants" ADD COLUMN "account_email" varchar(320);--> statement-breakpoint
ALTER TABLE "relay_share_participants" ALTER COLUMN "token_hash" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_share_participant_account" ON "relay_share_participants" ("account_user_id","share_id");--> statement-breakpoint
CREATE INDEX "idx_share_session_user" ON "relay_share_sessions" ("user_id");