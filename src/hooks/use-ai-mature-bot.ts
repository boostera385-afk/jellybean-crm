// The AI Mature user: leads created by it were transferred to CS automatically.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { type AiMatureBotUser, parseAiMatureBotUser, parseAiMatureTest } from "@/lib/ai-mature-ui";
import { friendlyError } from "@/lib/error-messages";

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

const TEST_KEY = ["ai-mature-test"];

/** The running bot vs team test, or the last one. Admin and sub_admin only. */
export function useAiMatureTest() {
  return useQuery({
    queryKey: TEST_KEY,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("report_ai_mature_test" as never);
      if (error) throw error;
      return parseAiMatureTest(data);
    },
  });
}

export function useSetAiMatureTest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (run: boolean) => {
      const { error } = await supabase.rpc("ai_mature_test_set" as never, { p_run: run } as never);
      if (error) throw error;
      return run;
    },
    onSuccess: (run) => {
      toast.success(run ? "Test started" : "Test stopped. The results stay in Reports.");
      void qc.invalidateQueries({ queryKey: TEST_KEY });
    },
    onError: (e) => toast.error(friendlyError(e)),
  });
}
