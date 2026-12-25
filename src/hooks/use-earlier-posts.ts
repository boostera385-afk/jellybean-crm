import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { EarlierPosts } from "@/lib/earlier-posts";

/** Earlier posts by maybe the same customer, for the visible leads in one query. */
export function useEarlierPosts(ids: string[]) {
  const key = [...ids].sort();
  return useQuery({
    queryKey: ["raw-lead-earlier-posts", key],
    enabled: key.length > 0,
    staleTime: 60_000,
    // Only a hint: the page works without it.
    retry: false,
    queryFn: async (): Promise<Map<string, EarlierPosts>> => {
      const { data, error } = await supabase.rpc(
        "raw_lead_earlier_posts" as never,
        { p_ids: key } as never,
      );
      if (error) throw error;
      return new Map(((data ?? []) as unknown as EarlierPosts[]).map((row) => [row.raw_id, row]));
    },
  });
}
