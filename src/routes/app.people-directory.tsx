import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Loader2, Search } from "lucide-react";
import { PageBody, PageHeader, RoleGate } from "@/components/page";
import { PersonSheet } from "@/components/people-directory/person-sheet";
import { RouteSkeleton } from "@/components/route-skeleton";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { useDirectorySearch, useDirectorySummary } from "@/hooks/use-people-directory";
import { friendlyError } from "@/lib/error-messages";
import {
  canShowAllPeople,
  canUseDirectory,
  directoryPages,
  directorySources,
  DIRECTORY_MAX_PAGES,
  DIRECTORY_PAGE_SIZE,
  DIRECTORY_ROLES,
  type DirectoryFilters,
  type DirectoryOptions,
  type DirectoryRow,
  type DirectorySort,
  type DirectorySource,
  parseDirectorySearch,
  phoneKind,
  SOURCE_LABELS,
} from "@/lib/people-directory-search";
import { formatPKT } from "@/lib/timezone";

export const Route = createFileRoute("/app/people-directory")({
  head: () => ({ meta: [{ title: "People Directory · JellyBean" }] }),
  pendingComponent: () => <RouteSkeleton />,
  pendingMs: 200,
  component: PeopleDirectoryPage,
});

function PeopleDirectoryPage() {
  const auth = useAuth();
  return (
    <div>
      <PageHeader
        title="People Directory"
        description="People from earlier lookups and our own leads. Search here before paying for a new one."
      />
      <PageBody>
        <RoleGate allow={DIRECTORY_ROLES} current={auth.primaryRole}>
          {canUseDirectory(auth.primaryRole) && (
            <DirectoryWorkspace
              canRemove={auth.primaryRole === "admin"}
              canShowAll={canShowAllPeople(auth.primaryRole)}
              sources={directorySources(auth.primaryRole)}
            />
          )}
        </RoleGate>
      </PageBody>
    </div>
  );
}

function Tile({ label, hint, value }: { label: string; hint: string; value: number | undefined }) {
  return (
    <div className="crm-surface-card p-4">
      <div className="crm-card-label">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">
        {value === undefined ? "–" : value.toLocaleString()}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}

function Pager({
  page,
  pages,
  busy,
  onPage,
}: {
  page: number;
  pages: number;
  busy: boolean;
  onPage: (page: number) => void;
}) {
  const step = (label: string, to: number, disabled: boolean) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={disabled || busy}
      onClick={() => onPage(to)}
    >
      {label}
    </Button>
  );
  function go(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const typed = Number(new FormData(event.currentTarget).get("page"));
    if (Number.isInteger(typed) && typed >= 1 && typed <= pages) onPage(typed);
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {step("First", 1, page <= 1)}
      {step("Previous", page - 1, page <= 1)}
      <form onSubmit={go} className="flex items-center gap-1.5">
        Page
        <Input
          key={page}
          name="page"
          type="number"
          min={1}
          max={pages}
          required
          defaultValue={page}
          aria-label={`Page number, 1 to ${pages}`}
          className="h-8 w-20 text-xs"
        />
        of {pages.toLocaleString()}
        <Button type="submit" variant="outline" size="sm" disabled={busy}>
          Go
        </Button>
      </form>
      {step("Next", page + 1, page >= pages)}
      {step("Last", pages, page >= pages)}
    </div>
  );
}

function DirectoryWorkspace({
  canRemove,
  canShowAll,
  sources,
}: {
  canRemove: boolean;
  canShowAll: boolean;
  sources: DirectorySource[];
}) {
  const summary = useDirectorySummary();
  const [text, setText] = useState("");
  const [options, setOptions] = useState<DirectoryOptions>({});
  const [sort, setSort] = useState<DirectorySort>("newest");
  const [problem, setProblem] = useState<string | null>(null);
  const [filters, setFilters] = useState<DirectoryFilters | null>(null);
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<DirectoryRow | null>(null);
  const results = useDirectorySearch(filters, page);

  const s = summary.data;
  const total = results.data?.total ?? 0;
  const pages = directoryPages(total, filters?.all);

  function run(next: DirectoryFilters) {
    setProblem(null);
    setPage(1);
    setFilters(next);
  }

  /** "Show all" follows the filters at once; a search waits for the button. */
  function change(next: DirectoryOptions) {
    const merged = { ...options, ...next };
    setOptions(merged);
    if (filters?.all) showAll(merged);
  }

  function showAll(o: DirectoryOptions) {
    run({
      all: true,
      sort,
      ...(o.state ? { state: o.state } : {}),
      ...(o.mobile ? { mobile: true } : {}),
      ...(o.source ? { source: o.source } : {}),
      ...(o.reached ? { reached: true } : {}),
    });
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseDirectorySearch(text, options);
    if (typeof parsed === "string") {
      setProblem(canShowAll ? `${parsed} Or press Show all to see everyone.` : parsed);
      return;
    }
    run({ ...parsed, sort });
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Tile label="People saved" hint="Everyone here has a phone number" value={s?.people} />
        <Tile label="CS reached" hint="CS reached someone on their number" value={s?.reached} />
        <Tile
          label="Confirmed mobile"
          hint="Paid lookups only. Leads don't say the phone type"
          value={s?.with_mobile}
        />
        <Tile label="Cities" hint="Different cities they live in" value={s?.cities} />
        <Tile label="New in 7 days" hint="Found or added as a lead this week" value={s?.found_7d} />
        <Tile
          label="Free lookups"
          hint="Leads answered without Apify credit"
          value={s?.answered_free}
        />
      </div>
      {s && (
        <p className="text-xs text-muted-foreground">
          Where they come from:{" "}
          {sources.map((x) => `${SOURCE_LABELS[x]} ${s.sources[x].toLocaleString()}`).join(" · ")}
        </p>
      )}
      {summary.error && (
        <p className="text-xs text-destructive">
          Could not load the totals: {friendlyError(summary.error)}
        </p>
      )}

      <form onSubmit={submit} className="crm-surface-card space-y-2 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Name, city or full phone number"
            aria-label="Name, city or full phone number"
            aria-describedby="directory-help"
            aria-invalid={!!problem}
            autoComplete="off"
            maxLength={200}
            className="min-w-[220px] flex-1"
          />
          <select
            value={options.state ?? ""}
            onChange={(e) => change({ state: e.target.value })}
            aria-label="State"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="">All states</option>
            {s?.states.map((code) => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={!!options.mobile}
              onCheckedChange={(v) => change({ mobile: v === true })}
            />
            Confirmed mobile
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={!!options.reached}
              onCheckedChange={(v) => change({ reached: v === true })}
            />
            CS reached
          </label>
          <select
            value={options.source ?? ""}
            onChange={(e) => change({ source: sources.find((x) => x === e.target.value) })}
            aria-label="Source"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="">All sources</option>
            {sources.map((x) => (
              <option key={x} value={x}>
                {SOURCE_LABELS[x]}
              </option>
            ))}
          </select>
          <select
            value={sort}
            onChange={(e) => {
              const next: DirectorySort = e.target.value === "name" ? "name" : "newest";
              setSort(next);
              if (filters) run({ ...filters, sort: next });
            }}
            aria-label="Sort by"
            className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="newest">Newest first</option>
            <option value="name">Name A–Z</option>
          </select>
          <Button type="submit" disabled={results.isFetching}>
            {results.isFetching ? (
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />
            ) : (
              <Search className="mr-1.5 h-4 w-4" aria-hidden />
            )}
            Search
          </Button>
          {canShowAll && (
            <Button
              type="button"
              variant="outline"
              disabled={results.isFetching}
              onClick={() => {
                setText("");
                showAll(options);
              }}
            >
              Show all
            </Button>
          )}
        </div>
        <p id="directory-help" className="text-xs text-muted-foreground">
          Examples: Ann Smith · Ann Smith, Dallas, TX · Dallas, TX · (512) 555-0100. Searches are
          recorded in Activity.
        </p>
        {problem && (
          <p role="alert" className="text-xs text-destructive">
            {problem}
          </p>
        )}
      </form>

      {results.error ? (
        <p role="alert" className="text-sm text-destructive">
          {friendlyError(results.error)}
        </p>
      ) : !filters ? null : !results.data ? (
        <div className="flex justify-center p-10" role="status" aria-label="Searching">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
        </div>
      ) : total === 0 ? (
        <div className="crm-surface-card p-10 text-center text-sm text-muted-foreground">
          {filters.all
            ? "No saved person matches these filters."
            : "No saved person matches. Check the spelling, or use Look up on the lead."}
        </div>
      ) : (
        <div className="crm-surface-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted/20 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left font-medium">Name</th>
                <th className="px-3 py-2 text-left font-medium">Age</th>
                <th className="px-3 py-2 text-left font-medium">Lives in</th>
                <th className="px-3 py-2 text-left font-medium">Numbers</th>
                <th className="px-3 py-2 text-left font-medium">Source</th>
                <th className="px-3 py-2 text-left font-medium">Found</th>
              </tr>
            </thead>
            <tbody className={results.isPlaceholderData ? "opacity-50" : undefined}>
              {results.data.people.map((p) => (
                <tr
                  key={`${p.name_key}|${p.place_key}|${p.person_key}`}
                  className="border-t border-border align-top"
                >
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      className="text-left font-medium text-primary hover:underline"
                      onClick={() => setOpen(p)}
                    >
                      {p.name}
                    </button>
                  </td>
                  <td className="px-3 py-2 tabular-nums">{p.age ?? "–"}</td>
                  <td className="px-3 py-2">{p.place ?? "–"}</td>
                  <td className="px-3 py-2">
                    {p.phones.slice(0, 2).map((ph) => (
                      <div key={ph.digits} className="whitespace-nowrap tabular-nums">
                        {ph.formatted}
                        <span className="ml-1.5 text-xs text-muted-foreground">
                          {phoneKind(ph.kind)}
                        </span>
                      </div>
                    ))}
                    {p.phones.length > 2 && (
                      <div className="text-xs text-muted-foreground">
                        +{p.phones.length - 2} more
                      </div>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs">
                    {SOURCE_LABELS[p.source]}
                    {p.reached && (
                      <span
                        className="ml-1.5 rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] font-medium text-success"
                        title="CS reached a customer on this person's number before"
                      >
                        CS reached
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-xs text-muted-foreground">
                    {formatPKT(p.found_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-xs text-muted-foreground">
            <span>
              {total.toLocaleString()} {total === 1 ? "person" : "people"}
              {!filters.all &&
                total > DIRECTORY_MAX_PAGES * DIRECTORY_PAGE_SIZE &&
                ` · showing the first ${DIRECTORY_MAX_PAGES * DIRECTORY_PAGE_SIZE}, add a city or state`}
            </span>
            {pages > 1 && (
              <Pager page={page} pages={pages} busy={results.isFetching} onPage={setPage} />
            )}
          </div>
        </div>
      )}

      <PersonSheet row={open} canRemove={canRemove} onClose={() => setOpen(null)} />
    </div>
  );
}
