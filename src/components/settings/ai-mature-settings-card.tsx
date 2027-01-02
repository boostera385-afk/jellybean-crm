// Settings: the admin switch and daily lead limit for the AI mature bot. The
// bot forwards Strong lookup matches to CS by itself and leaves the rest for
// the team. Results are compared on the Reports page.
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { toast } from "sonner";
import { AiMatureTestControls } from "@/components/ai-mature-test";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { supabase } from "@/integrations/supabase/client";
import { parseAiMatureStatus } from "@/lib/ai-mature-ui";
import { friendlyError } from "@/lib/error-messages";
import { formatPKT } from "@/lib/timezone";

const STATUS_KEY = ["ai-mature-bot-status"];

export function AiMatureSettingsCard() {
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: STATUS_KEY,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("ai_mature_bot_status" as never);
      if (error) throw error;
      return parseAiMatureStatus(data);
    },
  });
  const s = status.data;
  const [limit, setLimit] = useState("");
  useEffect(() => {
    if (s) setLimit(String(s.limit));
  }, [s?.limit]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: async (next: { enabled: boolean; limit: number }) => {
      const { error } = await supabase.rpc(
        "set_ai_mature_bot" as never,
        { p_enabled: next.enabled, p_limit: next.limit } as never,
      );
      if (error) throw error;
      return next;
    },
    onSuccess: (next) => {
      toast.success(next.enabled ? "AI mature is on" : "AI mature is paused");
      void qc.invalidateQueries({ queryKey: STATUS_KEY });
    },
    onError: (e) => toast.error(friendlyError(e)),
  });

  const parsedLimit = Number(limit);
  const limitValid = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 1000;
  const on = s?.enabled ?? false;
  const reached = s ? s.forwardedToday >= s.limit : false;

  return (
    <div className="crm-section-panel">
      <div className="crm-surface-card p-5 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold mb-1 flex items-center gap-1.5">
              <Sparkles className="h-4 w-4" /> AI mature
            </h3>
            <p className="text-xs text-muted-foreground">
              A bot maturing user. Every 2 minutes it forwards Yes leads whose automatic lookup
              found a <strong>Strong</strong> match with a picked number straight to CS, as{" "}
              {s?.botName ?? "the AI mature user"}. Weak and Possible matches stay in the queue for
              the team. It stops at the daily limit and starts again at midnight, Pakistan time.
              Compare the results under Reports, AI mature vs team.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Label htmlFor="ai-mature-on" className="text-xs">
              {on ? (reached ? "Limit reached today" : "On") : "Off"}
            </Label>
            <Switch
              id="ai-mature-on"
              checked={on}
              disabled={!s || !s.botFound || save.isPending || !limitValid}
              onCheckedChange={(checked) => save.mutate({ enabled: checked, limit: parsedLimit })}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="grid gap-1">
            <Label htmlFor="ai-mature-limit" className="text-xs">
              Leads per day
            </Label>
            <Input
              id="ai-mature-limit"
              type="number"
              min={1}
              max={1000}
              className="h-8 w-28"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!s || !limitValid || parsedLimit === s.limit || save.isPending}
            onClick={() => save.mutate({ enabled: on, limit: parsedLimit })}
          >
            Save limit
          </Button>
        </div>
        <div className="grid gap-1 text-[11.5px] text-muted-foreground">
          {status.error && <span>Could not load the AI mature status.</span>}
          {s && !s.botFound && (
            <span>The AI mature user (aimature@gmail.com) was not found, so it can't run.</span>
          )}
          {s && (
            <span>
              Today: sent {s.forwardedToday.toLocaleString()} of {s.limit.toLocaleString()} · left
              for the team {s.leftToday.toLocaleString()}
              {s.lastDecisionAt ? ` · last lead ${formatPKT(s.lastDecisionAt)}` : ""}
            </span>
          )}
          {s && on && reached && (
            <span className="font-medium text-amber-600 dark:text-amber-300">
              Stopped for today: the daily limit is reached. New leads go to the team.
            </span>
          )}
          {s && (
            <span>
              Since the start: sent {s.forwarded.toLocaleString()} · left for the team{" "}
              {s.leftForTeam.toLocaleString()}
            </span>
          )}
          {s && s.backlogForwarded + s.backlogWaiting > 0 && (
            <span>
              Old leads (not counted in the limit): {s.backlogForwarded.toLocaleString()} sent ·{" "}
              {s.backlogWaiting.toLocaleString()} waiting
            </span>
          )}
          {s?.startedAt && <span>Started {formatPKT(s.startedAt)}</span>}
        </div>
        <AiMatureTestControls />
      </div>
    </div>
  );
}
