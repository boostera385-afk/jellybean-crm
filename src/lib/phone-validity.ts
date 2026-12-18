// Moved to supabase/functions/_shared so the lead-enrichment Edge Functions
// apply the same rule as the app. Import from here in app code.
export { usPhoneProblem } from "../../supabase/functions/_shared/phone-validity";
