// The AI Mature user: leads created by it were transferred to CS automatically.
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { type AiMatureBotUser, parseAiMatureBotUser } from "@/lib/ai-mature-ui";

export function useAiMatureBot(): AiMatureBotUser | null {
  const { data } = useQuery({
    queryKey: ["ai-mature-bot-user"],
    staleTime: 60 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("ai_mature_bot_user" as never);
      if (error) throw error;
      return parseAiMatureBotUser(data);
    },
  });
  return data ?? null;
}
