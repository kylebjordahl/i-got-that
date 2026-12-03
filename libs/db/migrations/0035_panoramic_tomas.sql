ALTER TABLE `families` ADD `last_tick_at` integer;--> statement-breakpoint
-- Existing families have never been stamped; treat the deploy moment as their last tick so
-- /ops/health does not report every one of them stale until the first cron tick lands.
UPDATE `families` SET `last_tick_at` = CAST(unixepoch() AS integer) * 1000;
