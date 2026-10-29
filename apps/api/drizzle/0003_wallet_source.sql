ALTER TABLE `platform_wallets` ADD `source` text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
UPDATE `platform_wallets` SET `source` = 'phrase' WHERE `phrase_hint` IS NOT NULL;