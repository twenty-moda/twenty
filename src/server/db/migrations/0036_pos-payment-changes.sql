CREATE TABLE "pos_payment_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sale_id" uuid NOT NULL,
	"before" jsonb NOT NULL,
	"after" jsonb NOT NULL,
	"reason" text,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "sunat_void_code" text;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "sunat_void_message" text;--> statement-breakpoint
ALTER TABLE "pos_sales" ADD COLUMN "sunat_void_ref" text;--> statement-breakpoint
ALTER TABLE "pos_payment_changes" ADD CONSTRAINT "pos_payment_changes_sale_id_pos_sales_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."pos_sales"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pos_payment_changes" ADD CONSTRAINT "pos_payment_changes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pos_payment_changes_sale_idx" ON "pos_payment_changes" USING btree ("sale_id");
