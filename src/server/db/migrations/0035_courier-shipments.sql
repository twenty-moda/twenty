CREATE TYPE "public"."courier_shipment_status" AS ENUM('creando', 'creada', 'sin_respuesta', 'descartada');--> statement-breakpoint
CREATE TABLE "courier_shipments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"courier" text NOT NULL,
	"status" "courier_shipment_status" DEFAULT 'creando' NOT NULL,
	"external_id" text,
	"guide_number" text,
	"guide_code" text,
	"registration_number" text,
	"pickup_key" text,
	"price_cents" integer,
	"payer" text NOT NULL,
	"payment_code" text,
	"payment_url" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pickup_key" text;--> statement-breakpoint
ALTER TABLE "courier_shipments" ADD CONSTRAINT "courier_shipments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier_shipments" ADD CONSTRAINT "courier_shipments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "courier_shipments_order_active_uq" ON "courier_shipments" USING btree ("order_id") WHERE "courier_shipments"."status" <> 'descartada';