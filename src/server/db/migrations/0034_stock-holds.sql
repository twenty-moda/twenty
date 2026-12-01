CREATE TYPE "public"."stock_hold_action_kind" AS ENUM('vuelve', 'baja');--> statement-breakpoint
CREATE TYPE "public"."stock_hold_reason" AS ENUM('falla', 'otro');--> statement-breakpoint
ALTER TYPE "public"."stock_movement_type" ADD VALUE 'separada';--> statement-breakpoint
ALTER TYPE "public"."stock_movement_type" ADD VALUE 'vuelve_a_venta';--> statement-breakpoint
CREATE TABLE "stock_hold_actions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hold_id" uuid NOT NULL,
	"kind" "stock_hold_action_kind" NOT NULL,
	"quantity" integer NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_hold_actions_quantity_positive" CHECK ("stock_hold_actions"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "stock_holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"variant_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"reason" "stock_hold_reason" NOT NULL,
	"note" text,
	"quantity" integer NOT NULL,
	"returned_quantity" integer DEFAULT 0 NOT NULL,
	"written_off_quantity" integer DEFAULT 0 NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_holds_quantity_positive" CHECK ("stock_holds"."quantity" > 0),
	CONSTRAINT "stock_holds_resolved_range" CHECK ("stock_holds"."returned_quantity" >= 0 and "stock_holds"."written_off_quantity" >= 0 and "stock_holds"."returned_quantity" + "stock_holds"."written_off_quantity" <= "stock_holds"."quantity")
);
--> statement-breakpoint
ALTER TABLE "stock_hold_actions" ADD CONSTRAINT "stock_hold_actions_hold_id_stock_holds_id_fk" FOREIGN KEY ("hold_id") REFERENCES "public"."stock_holds"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_hold_actions" ADD CONSTRAINT "stock_hold_actions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_holds" ADD CONSTRAINT "stock_holds_variant_id_product_variants_id_fk" FOREIGN KEY ("variant_id") REFERENCES "public"."product_variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_holds" ADD CONSTRAINT "stock_holds_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_holds" ADD CONSTRAINT "stock_holds_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_hold_actions_hold_idx" ON "stock_hold_actions" USING btree ("hold_id");--> statement-breakpoint
CREATE INDEX "stock_holds_created_idx" ON "stock_holds" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "stock_holds_variant_idx" ON "stock_holds" USING btree ("variant_id");