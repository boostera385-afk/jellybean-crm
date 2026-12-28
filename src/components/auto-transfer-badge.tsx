// "Auto · AI Mature": this lead was forwarded to CS by the bot, not by a person.
import { Sparkles } from "lucide-react";
import { useAiMatureBot } from "@/hooks/use-ai-mature-bot";
import { cn } from "@/lib/utils";

export function AutoTransferBadge({
  createdBy,
  className,
}: {
  createdBy: string | null | undefined;
  className?: string;
}) {
  const bot = useAiMatureBot();
  if (!bot || !createdBy || createdBy !== bot.userId) return null;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-primary/30 bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary",
        className,
      )}
      title={`Transferred to CS automatically by ${bot.name}`}
    >
      <Sparkles className="h-3 w-3" aria-hidden />
      Auto · AI Mature
    </span>
  );
}
