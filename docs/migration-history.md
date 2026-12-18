# Migration history

**Repaired on 18 December 2026.** The live database's migration history
(`supabase_migrations.schema_migrations`) now matches the files in
`supabase/migrations`, and `supabase db push --remote` works again.

Before the repair, many migrations had been applied from the SQL Editor or with
a new timestamp, so the history did not match the repo. The app never reads
the history; only the Supabase CLI does. The sections below are the record of
what was found and how each file was handled.

## Keeping it in sync

- Change the schema only with a migration file and `supabase db push --remote`.
  Do not run schema changes from the SQL Editor or from tools that apply SQL
  with a new version number: each one recreates this mismatch.
- Check with `supabase migration list --remote` before and after a push.

## What was done on 18 December 2026

1. Backed up all 193 history rows to a JSON file outside the repo.
2. Every unmatched file and row was checked against the live database: the 22
   rows recorded under another version have the same SQL as their file
   (compared without comments and whitespace), and the 42 "applied by hand"
   files below were found live.
3. Repaired the history (changes the history table only, no schema or data):

   ```sh
   supabase migration repair --remote --status reverted 20260829094148 20260829094225 20260829094304 20261021090725 20261104094442 20261104104725 20261105064809 20261105070343 20261105074718 20261105092430 20261105125218 20261105125249 20261106062302 20261106101315 20261106101448 20261106120750 20261106140007 20261111102521 20261111104941 20261111112544 20261016072400 20261217130231
   supabase migration repair --remote --status applied 20260829110000 20260904100000 20260910120000 20260911120000 20260911130000 20260914120000 20260914130000 20261006120000 20261006120100 20261006130000 20261010120000 20261010130000 20261010140000 20261012120000 20261012130000 20261012140000 20261012180000 20261013120000 20261013130000 20261013140000 20261022090000 20261022110000 20261022120000 20261022130000 20261022140000 20261022150000 20261023090000 20261023120000 20261023150000 20261023180000 20261026090000 20261027120000 20261027140000 20261029120000 20261029130000 20261031120000 20261102120000 20261102120100 20261104130000 20261121100000 20261204120000 20261204121000 20260829120000 20260829120100 20260829120200 20261021104500 20261104092301 20261104104108 20261105090000 20261105120000 20261105140000 20261105160000 20261105180000 20261105180100 20261106090000 20261106120000 20261106121000 20261106140000 20261106160000 20261111120000 20261111140000 20261111160000 20261217140000
   ```

4. `supabase migration list --remote`: 234 matched, none missing.
5. `supabase db push --remote --include-all` applied the two remaining files:
   `20260907120000_save_google_sheets_config_rpc.sql` and
   `20261218110553_lead_enrichment_queue.sql`.

## Recorded under another version

Applied with the time of applying as the version. Same migration, same name.

| Version in the history | File in the repo                                               |
| ---------------------- | -------------------------------------------------------------- |
| `20260829094148`       | `20260829120000_reduce_recurring_database_io.sql`              |
| `20260829094225`       | `20260829120100_optimize_hot_rls_policies.sql`                 |
| `20260829094304`       | `20260829120200_batch_raw_lead_ai_updates.sql`                 |
| `20261021090725`       | `20261021104500_admin_only_lead_ai_status.sql`                 |
| `20261104094442`       | `20261104092301_cs_pipeline_ai_status_automation.sql`          |
| `20261104104725`       | `20261104104108_quo_call_webhook_key_store.sql`                |
| `20261105064809`       | `20261105090000_quo_calls_mark_lead_called.sql`                |
| `20261105070343`       | `20261105120000_cs_status_history_and_attribution.sql`         |
| `20261105074718`       | `20261105140000_quo_call_match_any_number.sql`                 |
| `20261105092430`       | `20261105160000_ai_status_respects_human_choice.sql`           |
| `20261105125218`       | `20261105180000_add_old_lead_status.sql`                       |
| `20261105125249`       | `20261105180100_move_stale_new_leads_to_old.sql`               |
| `20261106062302`       | `20261106090000_store_quo_messages.sql`                        |
| `20261106101315`       | `20261106120000_quo_message_backfill.sql`                      |
| `20261106101448`       | `20261106121000_quo_message_backfill_requeue_last.sql`         |
| `20261106120750`       | `20261106140000_ai_may_set_need_follow_up.sql`                 |
| `20261106140007`       | `20261106160000_crisp_access_for_seo.sql`                      |
| `20261111102521`       | `20261111120000_db_resource_optimization.sql`                  |
| `20261111104941`       | `20261111140000_raw_lead_cache_write_path.sql`                 |
| `20261111112544`       | `20261111160000_crisp_claim_greetings_fast_exit.sql`           |
| `20261217130231`       | `20261217140000_maturing_set_aside_and_number_suggestions.sql` |

`20261016072400` is a second row for `20261016072413_crisp_plugin_signing_secret.sql`,
with the same statements.

## In the history, added to the repo

Applied and recorded, but never committed. Added from the recorded statements:

- `20260909110551_processed_leads_export_security_invoker.sql`
- `20261023064126_quo_ai_claim_inbox_match.sql`

## Applied by hand, not in the history

Their tables, columns, indexes, functions, policies, cron jobs and enum values
were all found in the live database (or were later dropped by a later
migration, as intended).

- `20260829110000_add_created_at_to_crisp_webhook_events.sql`
- `20260904100000_report_leads_forwarded_by_user.sql`
- `20260910120000_shared_state_raw_leads_ai_write_access.sql`
- `20260911120000_assign_raw_leads_to_me_rpc.sql`
- `20260911130000_auto_route_duplicate_raw_leads.sql`
- `20260914120000_cs_read_write_all_qualified_leads.sql`
- `20260914130000_pending_reminders_and_routing.sql`
- `20261006120000_add_out_of_base_cs_status.sql`
- `20261006120100_service_area_base.sql`
- `20261006130000_base_enforcement_per_rule.sql`
- `20261010120000_add_browser_profile_priority.sql`
- `20261010130000_browser_profile_performance.sql`
- `20261010140000_optimize_browser_profile_performance.sql`
- `20261012120000_crisp_live_visitors.sql`
- `20261012130000_add_contact_method_to_qualified_leads.sql`
- `20261012140000_add_delivery_state_to_crisp_messages.sql`
- `20261012180000_add_called_at_to_qualified_leads.sql`
- `20261013120000_crisp_auto_greeting.sql`
- `20261013130000_crisp_auto_greet_delay.sql`
- `20261013140000_crisp_auto_greet_cron.sql`
- `20261022090000_cs_leads_status_counts_filtered.sql`
- `20261022110000_cs_leads_status_counts_filtered_important.sql`
- `20261022120000_group_report_counts.sql`
- `20261022130000_optimize_admin_dashboard_stats.sql`
- `20261022140000_optimize_browser_profile_performance_matching.sql`
- `20261022150000_quo_webhook_and_autoqueue.sql`
- `20261023090000_quo_ai_scope_and_rules.sql`
- `20261023120000_quo_ai_lead_inbox.sql`
- `20261023150000_quo_ai_inbox_keys.sql`
- `20261023180000_quo_ai_no_caps.sql`
- `20261026090000_cs_status_counts_team_totals.sql`
- `20261027120000_user_feature_access.sql`
- `20261027140000_feature_access_ai_reporting.sql`
- `20261029120000_raw_lead_cache_search_indexes.sql`
- `20261029130000_optimize_raw_lead_counts_and_cs_search.sql`
- `20261031120000_quo_reachout_counts.sql`
- `20261102120000_add_fb_admin_role.sql`
- `20261102120100_fb_admin_access.sql`
- `20261104130000_need_review_excludes_manual.sql`
- `20261121100000_cs_lead_quo_chat.sql`
- `20261204120000_raw_leads_ai_sweep_cron.sql`
- `20261204121000_raw_lead_profile_phone_index.sql`

## Never applied (until 18 December 2026)

- `20260907120000_save_google_sheets_config_rpc.sql`. As first written it let
  anyone with the public app key change the Google Sheets webhook address, which
  receives every new lead's name and number. It was rewritten on 15 December
  2026 to allow admins and sub admins only, before it was ever applied. Applied on 18 December 2026 with the repair
  above.
