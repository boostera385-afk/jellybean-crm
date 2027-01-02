// The bot vs team test: Start and Stop on the AI mature settings card, and the
// side by side results in Reports. Nothing stops the test but an admin.
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useAiMatureTest, useSetAiMatureTest } from "@/hooks/use-ai-mature-bot";
import { useAuth } from "@/hooks/use-auth";
import { AI_MATURE_TEST_GOAL, type AiMatureTest, rateText, TEST_ROWS } from "@/lib/ai-mature-ui";
import { formatPKT } from "@/lib/timezone";

const goalReached = (t: AiMatureTest) => Math.min(t.bot.leads, t.team.leads) >= AI_MATURE_TEST_GOAL;

export function AiMatureTestControls() {
  const auth = useAuth();
  const test = useAiMatureTest();
  const set = useSetAiMatureTest();
  const [confirming, setConfirming] = useState(false);
  const t = test.data;
  const running = !!t && !t.stoppedAt;
  const isAdmin = auth.primaryRole === "admin";

  return (
    <div className="border-t border-border pt-3 space-y-2">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h4 className="text-xs font-semibold">Test: bot vs team</h4>
          <p className="text-xs text-muted-foreground">
            New Yes leads go in turn to the bot and to the team, so both get the same kind of leads.
            The bot never touches the team&apos;s half. Leads the bot can&apos;t use go back to the
            team. Aim for {AI_MATURE_TEST_GOAL} leads each. It runs until an admin stops it.
          </p>
        </div>
        {isAdmin && (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            disabled={test.isLoading || !!test.error || set.isPending}
            onClick={() => (running ? setConfirming(true) : set.mutate(true))}
          >
            {running ? "Stop test" : t ? "Start a new test" : "Start test"}
          </Button>
        )}
      </div>
      <div className="grid gap-1 text-[11.5px] text-muted-foreground" role="status">
        {test.error && <span>Could not load the test.</span>}
        {t && (
          <>
            <span>
              {running ? "Running" : "Stopped"} · Bot {t.bot.leads.toLocaleString()} · Team{" "}
              {t.team.leads.toLocaleString()} (goal {AI_MATURE_TEST_GOAL} each) · started{" "}
              {formatPKT(t.startedAt)}
              {t.stoppedAt ? ` · stopped ${formatPKT(t.stoppedAt)}` : ""}
            </span>
            <span>
              Wrong people so far:{" "}
              {rateText(
                t.bot.wrongPeople + t.team.wrongPeople,
                t.bot.peopleFound + t.team.peopleFound,
              )}
            </span>
            {running && goalReached(t) && (
              <span className="font-medium text-foreground">
                Goal reached. Stop it when you have enough, or let it run for a firmer answer.
              </span>
            )}
          </>
        )}
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop the test?</AlertDialogTitle>
            <AlertDialogDescription>
              No more leads are added, and the bot takes every new Yes lead again. The results stay
              in Reports and CS results keep updating. You can&apos;t continue this test, only start
              a new one.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep running</AlertDialogCancel>
            <AlertDialogAction onClick={() => set.mutate(false)}>Stop test</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function AiMatureTestReport() {
  const test = useAiMatureTest();
  const t = test.data;
  if (test.error)
    return <div className="text-xs text-muted-foreground">Could not load the test.</div>;
  if (!t) return null;
  const columns = [
    { label: "Bot group", data: t.bot },
    { label: "Team group", data: t.team },
    { label: "29–31 Dec, before the paid plan", data: t.before },
  ];

  return (
    <div className="crm-surface-card overflow-x-auto">
      <div className="px-3 py-2">
        <h3 className="text-xs font-semibold">
          Test: bot vs team ({t.stoppedAt ? "stopped" : "running"})
        </h3>
        <p className="text-xs text-muted-foreground">
          Started {formatPKT(t.startedAt)}
          {t.stoppedAt ? `, stopped ${formatPKT(t.stoppedAt)}` : ""}. New Yes leads shared in turn.
          Leads the bot gave back to the team still count in the bot group.
          {!goalReached(t) &&
            ` Fewer than ${AI_MATURE_TEST_GOAL} leads each so far, so read it with care.`}{" "}
          CS results need about 2 days.
        </p>
      </div>
      <table className="w-full text-xs">
        <thead className="bg-muted/20 text-muted-foreground">
          <tr>
            <th className="px-3 py-2 text-left font-medium">Result</th>
            {columns.map((c) => (
              <th key={c.label} className="px-3 py-2 text-right font-medium">
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {TEST_ROWS.map((row) => (
            <tr key={row.label} className="border-t border-border">
              <td className="px-3 py-1.5">{row.label}</td>
              {columns.map((c) => (
                <td key={c.label} className="px-3 py-1.5 text-right tabular-nums">
                  {row.value(c.data)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
