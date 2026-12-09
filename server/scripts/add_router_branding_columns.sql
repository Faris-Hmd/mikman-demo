-- Persist per-router portal template brand and voucher card print label in Supabase
-- Run this in the Supabase SQL Editor for the `routers` table.

ALTER TABLE public.routers
  ADD COLUMN IF NOT EXISTS use_custom_hotspot_name boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hotspot_wifi_name text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS use_custom_print_label boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS card_print_label text NOT NULL DEFAULT '';
