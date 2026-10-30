CREATE TABLE `exchanges` (
	`id` text PRIMARY KEY NOT NULL,
	`mode` text NOT NULL,
	`provider` text NOT NULL,
	`provider_order_id` text NOT NULL,
	`provider_token` text,
	`from_coin` text NOT NULL,
	`from_network` text NOT NULL,
	`to_coin` text NOT NULL,
	`to_network` text NOT NULL,
	`deposit_address` text NOT NULL,
	`deposit_memo` text,
	`deposit_amount` text NOT NULL,
	`settle_amount` text NOT NULL,
	`settled_amount` text,
	`rate` text NOT NULL,
	`settle_address` text NOT NULL,
	`settle_memo` text,
	`refund_address` text,
	`expires_at` integer NOT NULL,
	`status` text DEFAULT 'AWAITING_DEPOSIT' NOT NULL,
	`provider_status` text NOT NULL,
	`deposit_tx_hash` text,
	`settle_tx_hash` text,
	`raw` text,
	`next_poll_at` integer,
	`deposited_at` integer,
	`settled_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `exchanges_provider_order_uq` ON `exchanges` (`provider`,`provider_order_id`);--> statement-breakpoint
CREATE INDEX `exchanges_poll_idx` ON `exchanges` (`next_poll_at`);--> statement-breakpoint
CREATE INDEX `exchanges_speed_idx` ON `exchanges` (`provider`,`settled_at`);