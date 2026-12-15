import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { ReplyExample } from "./cs-reply-examples";

const lead = "20000000-0000-4000-8000-000000000001";
const admin = "10000000-0000-4000-8000-000000000001";
const cs = "10000000-0000-4000-8000-000000000002";
const runs = [1, 2, 3].map((n) => `30000000-0000-4000-8000-00000000000${n}`);
const reviews = [1, 2, 3, 4].map((n) => `40000000-0000-4000-8000-00000000000${n}`);
const draft =
  "Hi Casey, this is Alex. I saw that you are looking for a dryer repair service. Could you kindly let me know what issue you are facing with the dryer and your availability, so I can check the schedule for a visit?";
const fixed = draft.replace("your availability", "share the brand name of the dryer");

it("lists edited approvals for CS admins, and gives the composer only approved, latest fixes", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA auth; CREATE SCHEMA private;
      CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$SELECT nullif(current_setting('request.jwt.claim.sub', true),'')::uuid$$;
      CREATE TABLE auth.users(id uuid PRIMARY KEY);
      CREATE TABLE public.user_roles(user_id uuid, role text);
      CREATE FUNCTION public.current_user_has_role_text(role_name text) RETURNS boolean LANGUAGE sql STABLE AS
        $$SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = role_name)$$;
      CREATE TABLE public.qualified_leads(id uuid PRIMARY KEY, assigned_to uuid, created_by uuid,
        customer_name text DEFAULT 'Casey Jones',
        service text, marketing_notes text, post_text text DEFAULT 'Dryer will not heat',
        context text, reference text, main_area text, sub_area text, cs_notes jsonb,
        images text[], requirement_1 text, requirement_2 text,
        cs_status text DEFAULT 'new', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE public.cs_compose_runs(id uuid PRIMARY KEY, actor_id uuid, lead_id uuid,
        outcome text, prompt_version text DEFAULT 'test-v1');
      GRANT USAGE ON SCHEMA public,auth TO authenticated,service_role;
      INSERT INTO auth.users VALUES ('${admin}'), ('${cs}');
      INSERT INTO public.user_roles VALUES ('${admin}','cs_admin'), ('${cs}','cs');
      INSERT INTO qualified_leads(id, assigned_to, service) VALUES ('${lead}','${cs}','Dryer Repair');
      INSERT INTO public.cs_compose_runs(id, actor_id, lead_id, outcome)
        SELECT unnest(ARRAY['${runs.join("','")}']::uuid[]), '${cs}', '${lead}', 'success';
    `);
    await db.exec(
      readFileSync("supabase/migrations/20261106090000_store_quo_messages.sql", "utf8"),
    );
    await db.exec(readFileSync("supabase/migrations/20261215100000_cs_reply_reviews.sql", "utf8"));
    await db.exec(readFileSync("supabase/migrations/20261216100000_cs_reply_examples.sql", "utf8"));
    // Run 1: edited, then edited again (only the second counts).
    // Run 2: approved as is (never a fix). Run 3: edited and delivered exactly.
    await db.exec(`
      INSERT INTO private.cs_reply_drafts(run_id, lead_id, original_text, service, input_snapshot)
        SELECT unnest(ARRAY['${runs.join("','")}']::uuid[]), '${lead}', '${draft}', 'Dryer Repair', '{}';
      INSERT INTO private.quo_messages(id, phone_number_id, direction, body, status, message_created_at, lead_ids)
        VALUES ('m1','PN1','outgoing','${fixed}','delivered', now(), ARRAY['${lead}']::uuid[]);
      INSERT INTO private.cs_reply_reviews(id, lead_id, run_id, reviewer_id, service, approved_at,
          final_text, outcome, accuracy, questions, wording, rubric_version, reasons, changes, quo_message_id)
        VALUES
        ('${reviews[0]}','${lead}','${runs[0]}','${cs}','Dryer Repair', now() - interval '3 hours',
          'Old fix', 'edited', 4, 2, 2, 1, '{wrong_question}', '[]', NULL),
        ('${reviews[1]}','${lead}','${runs[0]}','${cs}','Dryer Repair', now() - interval '2 hours',
          '${fixed}', 'edited', 4, 2, 2, 1, '{wrong_question}', '[]', NULL),
        ('${reviews[2]}','${lead}','${runs[1]}','${cs}','Dryer Repair', now() - interval '1 hour',
          '${draft}', 'as_is', 4, 4, 2, 1, '{}', '[]', NULL),
        ('${reviews[3]}','${lead}','${runs[2]}','${cs}','Dryer Repair', now(),
          '${fixed}', 'edited', 4, 2, 2, 1, '{wrong_question}', '[]', 'm1');
    `);

    const as = (user: string) =>
      db.exec(`RESET ROLE; SET request.jwt.claim.sub = '${user}'; SET ROLE authenticated;`);
    const queue = async (status: string) => {
      const result = await db.query<{ queue: ReplyExample[] }>(
        "SELECT public.cs_reply_example_queue($1, 50) AS queue",
        [status],
      );
      return result.rows[0].queue;
    };
    const decide = async (review: string, status: string) => {
      const result = await db.query<{ ok: boolean }>(
        "SELECT public.cs_decide_reply_example($1, $2) AS ok",
        [review, status],
      );
      return result.rows[0].ok;
    };

    await as(cs);
    await expect(queue("pending")).rejects.toThrow("CS admin access required");
    await expect(decide(reviews[3], "approved")).rejects.toThrow("CS admin access required");

    await as(admin);
    const pending = await queue("pending");
    expect(pending.map((row) => [row.review_id, row.delivery])).toEqual([
      [reviews[3], "exact"],
      [reviews[1], "not_linked"],
    ]);
    // Superseded and as-is approvals can't be approved.
    expect(await decide(reviews[0], "approved")).toBe(false);
    expect(await decide(reviews[2], "approved")).toBe(false);
    await expect(decide(reviews[3], "maybe")).rejects.toThrow("Choose pending");

    expect(await decide(reviews[3], "approved")).toBe(true);
    expect(await decide(reviews[1], "skipped")).toBe(true);
    expect((await queue("pending")).length).toBe(0);
    expect((await queue("approved")).map((row) => row.review_id)).toEqual([reviews[3]]);
    expect((await queue("skipped")).map((row) => row.review_id)).toEqual([reviews[1]]);

    // Authenticated users can't read the composer's list or the tables.
    await expect(db.query("SELECT public.cs_approved_reply_examples(10)")).rejects.toThrow();
    await expect(db.query("SELECT * FROM private.cs_reply_examples")).rejects.toThrow();

    await db.exec("RESET ROLE; SET ROLE service_role;");
    const forCompose = await db.query<{ rows: Record<string, unknown>[] }>(
      "SELECT public.cs_approved_reply_examples(10) AS rows",
    );
    expect(forCompose.rows[0].rows).toEqual([
      expect.objectContaining({
        review_id: reviews[3],
        draft,
        corrected: fixed,
        customer_name: "Casey Jones",
        delivery: "exact",
      }),
    ]);

    // Undo puts it back in the list and out of the composer.
    await as(admin);
    expect(await decide(reviews[3], "pending")).toBe(true);
    await db.exec("RESET ROLE; SET ROLE service_role;");
    const after = await db.query<{ rows: unknown[] }>(
      "SELECT public.cs_approved_reply_examples(10) AS rows",
    );
    expect(after.rows[0].rows).toEqual([]);
  } finally {
    await db.close();
  }
});
