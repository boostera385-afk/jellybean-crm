// Server side of the People Directory page. Each database function checks the role
// itself (admin, sub_admin, maturing); the table is closed to the browser. POST keeps
// names and numbers out of web addresses, browser history and access logs.
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import {
  DIRECTORY_MAX_PAGES_ALL,
  directoryFiltersSchema,
  directoryKeySchema,
  directoryPageSchema,
  directoryPersonSchema,
  directorySummarySchema,
} from "@/lib/people-directory-search";

export const getDirectorySummary = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await context.supabase.rpc("people_directory_summary");
    if (error) throw new Error(error.message);
    return directorySummarySchema.parse(data);
  });

export const searchDirectory = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    z.object({
      filters: directoryFiltersSchema,
      page: z.number().int().min(1).max(DIRECTORY_MAX_PAGES_ALL),
    }),
  )
  .handler(async ({ data, context }) => {
    const response = await context.supabase.rpc("people_directory_search", {
      p_filters: data.filters,
      p_page: data.page,
    });
    if (response.error) throw new Error(response.error.message);
    return directoryPageSchema.parse(response.data);
  });

const keyArgs = (k: z.infer<typeof directoryKeySchema>) => ({
  p_name_key: k.name_key,
  p_place_key: k.place_key,
  p_person_key: k.person_key,
});

export const getDirectoryPerson = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(directoryKeySchema)
  .handler(async ({ data, context }) => {
    const response = await context.supabase.rpc("people_directory_person", keyArgs(data));
    if (response.error) throw new Error(response.error.message);
    return directoryPersonSchema.parse(response.data);
  });

export const removeDirectoryPerson = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(directoryKeySchema)
  .handler(async ({ data, context }) => {
    const response = await context.supabase.rpc("people_directory_remove", keyArgs(data));
    if (response.error) throw new Error(response.error.message);
    return { removed: response.data === true };
  });
