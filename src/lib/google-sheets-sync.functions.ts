import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

// Roles that can open the Google Sheets page. The webhook address set here
// receives every new lead's name and number, so nobody else may change it.
const SHEETS_ADMIN_ROLES = ["admin", "sub_admin"] as const;

export const saveGoogleSheetsConfigServerFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { webhookUrl: string; autoSync?: boolean }) => input)
  .handler(async ({ data, context }) => {
    try {
      const { data: role, error: roleError } = await supabaseAdmin
        .from("user_roles")
        .select("role")
        .eq("user_id", context.userId)
        .in("role", [...SHEETS_ADMIN_ROLES])
        .limit(1)
        .maybeSingle();
      if (roleError) return { success: false, error: roleError.message };
      if (!role) {
        return { success: false, error: "Only admins can change the Google Sheets sync settings" };
      }

      const url = (data.webhookUrl || "").trim();
      const autoSync = data.autoSync !== false;

      const { error } = await supabaseAdmin.from("shared_state").upsert({
        key: "google_sheets_sync_config",
        value: { webhookUrl: url, autoSync },
        updated_at: new Date().toISOString(),
      });

      if (error) {
        return { success: false, error: error.message };
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
