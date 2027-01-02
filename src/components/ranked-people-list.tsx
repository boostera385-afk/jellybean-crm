// Ranked people with Strong / Possible / Weak labels and clickable numbers.
// Shared by the paste helper and the automatic lookup panel in Lead Details.
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isUsablePhoneKind, type RankedPerson } from "@/lib/people-match";
import { usPhoneProblem } from "@/lib/phone-validity";
import { cn } from "@/lib/utils";

export type RankedPersonWithContact = RankedPerson & {
  emails?: string[];
  addresses?: string[];
  /** TruePeopleSearch profile page, when the lookup gave one. */
  url?: string;
};

export function RankedPeopleList({
  people,
  onTakePhone,
  noPhonesText,
  showContact = false,
  verdicts,
}: {
  people: RankedPersonWithContact[];
  onTakePhone: (formatted: string) => void;
  noPhonesText: string;
  /** Also list emails and addresses (the lookup has them; pasted text does not). */
  showContact?: boolean;
  /** CS verdicts per number: verified (reached before) or blocked (CS marked it bad). */
  verdicts?: ReadonlyMap<string, "verified" | "blocked">;
}) {
  return (
    <>
      {people.map((person, index) => (
        <div key={`${person.name}-${index}`} className="rounded border bg-muted/30 px-2 py-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "rounded-full px-1.5 py-0.5 text-[10.5px] font-medium",
                person.label === "Strong" && "bg-success/15 text-success",
                person.label === "Possible" && "bg-warning/15 text-amber-700 dark:text-amber-300",
                person.label === "Weak" && "bg-muted text-muted-foreground",
              )}
            >
              {person.label} match
            </span>
            <span className="font-medium">{person.name || "Numbers on the page"}</span>
            {person.age && <span className="text-muted-foreground">Age {person.age}</span>}
            {person.places[0] && <span className="text-muted-foreground">{person.places[0]}</span>}
            {person.url && (
              <a
                href={person.url}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-auto inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                title="Open this person's TruePeopleSearch profile to check the match"
              >
                Open profile <ExternalLink className="h-3 w-3" aria-hidden />
              </a>
            )}
          </div>
          {person.reasons.length > 0 && (
            <div className="text-[11px] text-muted-foreground">{person.reasons.join(" · ")}</div>
          )}
          {person.phones.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1.5">
              {person.phones.map((p) => {
                // Landlines and pagers are listed but not used: CS texts customers.
                const usable = isUsablePhoneKind(p.kind);
                const verdict = verdicts?.get(p.digits);
                return (
                  <Button
                    key={p.digits}
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(
                      "h-6 px-2 text-[11px]",
                      (!usable || verdict === "blocked") && "border-dashed text-muted-foreground",
                      verdict === "verified" && "border-success/50",
                    )}
                    onClick={() => onTakePhone(p.formatted)}
                    title={
                      usPhoneProblem(p.formatted) ??
                      (verdict === "blocked"
                        ? "CS marked this number wrong or undeliverable before. Put it in the phone box anyway"
                        : verdict === "verified"
                          ? "CS reached a customer on this number before. Put it in the phone box"
                          : usable
                            ? "Put this number in the phone box"
                            : "Landline: not used. Put it in the phone box anyway")
                    }
                  >
                    {p.formatted}
                    {p.kind ? ` · ${p.kind}` : ""}
                    {!usable && " (not used)"}
                    {verdict === "verified" && (
                      <span className="ml-1 rounded bg-success/15 px-1 text-[9.5px] font-medium text-success">
                        Verified
                      </span>
                    )}
                    {verdict === "blocked" && (
                      <span className="ml-1 rounded bg-destructive/10 px-1 text-[9.5px] font-medium text-destructive">
                        CS: bad number
                      </span>
                    )}
                  </Button>
                );
              })}
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground">{noPhonesText}</div>
          )}
          {showContact && (person.emails?.length || person.addresses?.length) ? (
            <div className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
              {person.addresses?.[0] && <div>Address: {person.addresses[0]}</div>}
              {person.emails?.length ? <div>Email: {person.emails.join(", ")}</div> : null}
            </div>
          ) : null}
        </div>
      ))}
    </>
  );
}
