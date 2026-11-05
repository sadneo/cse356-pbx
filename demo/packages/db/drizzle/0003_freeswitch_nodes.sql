CREATE TABLE "freeswitch_nodes" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"port" integer DEFAULT 5080 NOT NULL,
	"set_id" integer DEFAULT 1 NOT NULL,
	"weight" integer DEFAULT 50 NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "freeswitch_nodes_name_unique" UNIQUE("name")
);
