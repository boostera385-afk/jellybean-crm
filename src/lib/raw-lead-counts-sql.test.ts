import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const NIL = "00000000-0000-0000-0000-000000000000";
const USER = "11111111-1111-1111-1111-111111111111";

// Minimal copy of the live raw_lead_cache count machinery (as it stood
// before 20261219130000), including the drifting column-list trigger and the
// set-aside BEFORE trigger that changes category behind its back.
const SETUP = `
  CREATE TABLE public.raw_lead_cache (
    id serial PRIMARY KEY,
    lead text,
    category text,
    assigned_to uuid,
    assigned_myself_at timestamptz
  );
  CREATE TABLE public.raw_lead_cache_counts (
    category_key text NOT NULL,
    assigned_to uuid NOT NULL DEFAULT '${NIL}'::uuid,
    total bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (category_key, assigned_to)
  );

  CREATE FUNCTION public.raw_lead_count_key(_category text, _assigned_myself_at timestamptz)
  RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
      WHEN _category IS NULL AND _assigned_myself_at IS NULL THEN 'new'
      WHEN _category IS NULL AND _assigned_myself_at IS NOT NULL THEN 'assigned_myself'
      WHEN _category IN ('forwarded', 'not_found', 'wrong', 'duplicate', 'set_aside') THEN _category
      ELSE NULL
    END
  $$;

  CREATE FUNCTION public.adjust_raw_lead_cache_count(_category_key text, _assigned_to uuid, _delta integer)
  RETURNS void LANGUAGE plpgsql AS $$
  BEGIN
    IF _category_key IS NULL OR _delta = 0 THEN RETURN; END IF;
    INSERT INTO public.raw_lead_cache_counts (category_key, assigned_to, total)
    VALUES (_category_key, COALESCE(_assigned_to, '${NIL}'::uuid), _delta)
    ON CONFLICT (category_key, assigned_to) DO UPDATE
      SET total = GREATEST(0, public.raw_lead_cache_counts.total + EXCLUDED.total);
    DELETE FROM public.raw_lead_cache_counts
    WHERE category_key = _category_key
      AND assigned_to = COALESCE(_assigned_to, '${NIL}'::uuid)
      AND total <= 0;
  END;
  $$;

  CREATE FUNCTION public.tg_raw_lead_cache_counts() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE _old_key text; _new_key text;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      _old_key := public.raw_lead_count_key(OLD.category, OLD.assigned_myself_at);
      PERFORM public.adjust_raw_lead_cache_count(_old_key,
        CASE WHEN _old_key = 'assigned_myself' THEN OLD.assigned_to ELSE NULL END, -1);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      _new_key := public.raw_lead_count_key(NEW.category, NEW.assigned_myself_at);
      PERFORM public.adjust_raw_lead_cache_count(_new_key,
        CASE WHEN _new_key = 'assigned_myself' THEN NEW.assigned_to ELSE NULL END, 1);
    END IF;
    RETURN COALESCE(NEW, OLD);
  END;
  $$;

  CREATE TRIGGER raw_lead_cache_maintain_counts
    AFTER INSERT OR DELETE OR UPDATE OF category, assigned_myself_at, assigned_to
    ON public.raw_lead_cache FOR EACH ROW EXECUTE FUNCTION public.tg_raw_lead_cache_counts();

  -- Stand-in for private.tg_raw_lead_cache_set_aside.
  CREATE FUNCTION public.tg_set_aside() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.lead = 'yes' AND NEW.category IS NULL AND NEW.assigned_to IS NULL THEN
      NEW.category := 'set_aside';
    END IF;
    RETURN NEW;
  END;
  $$;
  CREATE TRIGGER raw_lead_cache_set_aside
    BEFORE INSERT OR UPDATE OF lead ON public.raw_lead_cache
    FOR EACH ROW EXECUTE FUNCTION public.tg_set_aside();
`;

const MIGRATION = readFileSync(
  "supabase/migrations/20261219130000_fix_raw_lead_counts_drift.sql",
  "utf8",
);

async function counts(db: PGlite) {
  const res = await db.query<{ category_key: string; assigned_to: string; total: number }>(
    "SELECT category_key, assigned_to::text, total::int FROM public.raw_lead_cache_counts",
  );
  return Object.fromEntries(
    res.rows.map((r) => [
      r.assigned_to === NIL ? r.category_key : `${r.category_key}:${r.assigned_to}`,
      r.total,
    ]),
  );
}

async function liveCounts(db: PGlite) {
  const res = await db.query<{ k: string; n: number }>(`
    SELECT CASE WHEN k = 'assigned_myself' AND assigned_to IS NOT NULL
             THEN k || ':' || assigned_to ELSE k END AS k,
           count(*)::int AS n
    FROM (
      SELECT public.raw_lead_count_key(category, assigned_myself_at) AS k,
             CASE WHEN public.raw_lead_count_key(category, assigned_myself_at) = 'assigned_myself'
               THEN assigned_to END AS assigned_to
      FROM public.raw_lead_cache
    ) s
    WHERE k IS NOT NULL
    GROUP BY 1
  `);
  return Object.fromEntries(res.rows.map((r) => [r.k, r.n]));
}

describe("raw lead count triggers (20261219130000)", () => {
  it("reproduces the old drift, then repairs it and keeps counts exact", async () => {
    const db = new PGlite();
    try {
      await db.exec(SETUP);

      // Old behaviour: AI marks a lead "yes", set-aside fires, counter misses it.
      await db.exec(`
        INSERT INTO public.raw_lead_cache (lead) VALUES (NULL), (NULL);
        UPDATE public.raw_lead_cache SET lead = 'yes' WHERE id = 1;
        UPDATE public.raw_lead_cache SET category = 'not_found' WHERE id = 1;
      `);
      expect(await counts(db)).toEqual({ new: 2, not_found: 1 }); // real New is 1

      // A deleted user's lead: assigned_to cleared, assigned_myself_at kept.
      await db.exec(`
        INSERT INTO public.raw_lead_cache (assigned_myself_at) VALUES (now());
      `);

      await db.exec(MIGRATION);

      // Rebuilt from live rows, stranded lead released back to New.
      expect(await counts(db)).toEqual({ new: 2, not_found: 1 });
      expect(await counts(db)).toEqual(await liveCounts(db));

      // New behaviour: the same set-aside path is now counted.
      await db.exec(`
        INSERT INTO public.raw_lead_cache (lead) VALUES (NULL);
        UPDATE public.raw_lead_cache SET lead = 'yes' WHERE id = 4;
      `);
      expect(await counts(db)).toEqual({ new: 2, not_found: 1, set_aside: 1 });
      await db.exec(`UPDATE public.raw_lead_cache SET category = 'wrong' WHERE id = 4;`);
      expect(await counts(db)).toEqual({ new: 2, not_found: 1, wrong: 1 });

      // Self-assign, then the owner is deleted (FK SET NULL): lead returns to New.
      await db.exec(`
        UPDATE public.raw_lead_cache SET assigned_to = '${USER}', assigned_myself_at = now() WHERE id = 2;
      `);
      expect(await counts(db)).toEqual({
        new: 1,
        not_found: 1,
        wrong: 1,
        [`assigned_myself:${USER}`]: 1,
      });
      await db.exec(`UPDATE public.raw_lead_cache SET assigned_to = NULL WHERE id = 2;`);
      expect(await counts(db)).toEqual({ new: 2, not_found: 1, wrong: 1 });

      // Unrelated updates do not touch the counts; deletes do.
      await db.exec(`
        UPDATE public.raw_lead_cache SET lead = 'no' WHERE id = 2;
        DELETE FROM public.raw_lead_cache WHERE id = 4;
      `);
      expect(await counts(db)).toEqual({ new: 2, not_found: 1 });
      expect(await counts(db)).toEqual(await liveCounts(db));
    } finally {
      await db.close();
    }
  }, 30_000);
});
