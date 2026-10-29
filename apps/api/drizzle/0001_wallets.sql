CREATE TABLE `ledger_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mode` text NOT NULL,
	`coin` text NOT NULL,
	`network` text NOT NULL,
	`amount` text NOT NULL,
	`type` text NOT NULL,
	`payment_id` text,
	`withdrawal_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`payment_id`) REFERENCES `payments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`withdrawal_id`) REFERENCES `withdrawals`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ledger_user_idx` ON `ledger_entries` (`user_id`,`mode`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_payment_uq` ON `ledger_entries` (`payment_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_withdrawal_type_uq` ON `ledger_entries` (`withdrawal_id`,`type`);--> statement-breakpoint
CREATE TABLE `platform_wallets` (
	`id` text PRIMARY KEY NOT NULL,
	`coin` text NOT NULL,
	`network` text NOT NULL,
	`address` text NOT NULL,
	`memo` text,
	`is_default` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `platform_wallets_asset_uq` ON `platform_wallets` (`coin`,`network`);--> statement-breakpoint
CREATE TABLE `withdrawals` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`mode` text NOT NULL,
	`coin` text NOT NULL,
	`network` text NOT NULL,
	`amount` text NOT NULL,
	`to_coin` text NOT NULL,
	`to_network` text NOT NULL,
	`to_address` text NOT NULL,
	`to_memo` text,
	`status` text DEFAULT 'REQUESTED' NOT NULL,
	`tx_hash` text,
	`note` text,
	`processed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `withdrawals_user_idx` ON `withdrawals` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `withdrawals_status_idx` ON `withdrawals` (`status`,`created_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_apps` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_id` text NOT NULL,
	`name` text NOT NULL,
	`webhook_url` text,
	`webhook_secret_enc` text NOT NULL,
	`settle_coin` text,
	`settle_network` text,
	`settle_address` text,
	`settle_memo` text,
	`underpay_tol_bps` integer DEFAULT 50 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_apps`("id", "owner_id", "name", "webhook_url", "webhook_secret_enc", "settle_coin", "settle_network", "settle_address", "settle_memo", "underpay_tol_bps", "created_at", "updated_at") SELECT "id", "owner_id", "name", "webhook_url", "webhook_secret_enc", "settle_coin", "settle_network", "settle_address", "settle_memo", "underpay_tol_bps", "created_at", "updated_at" FROM `apps`;--> statement-breakpoint
DROP TABLE `apps`;--> statement-breakpoint
ALTER TABLE `__new_apps` RENAME TO `apps`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `apps_owner_idx` ON `apps` (`owner_id`);--> statement-breakpoint
ALTER TABLE `payments` ADD `custodial` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `settle_coin` text;--> statement-breakpoint
ALTER TABLE `users` ADD `settle_network` text;--> statement-breakpoint
ALTER TABLE `users` ADD `settle_address` text;--> statement-breakpoint
ALTER TABLE `users` ADD `settle_memo` text;