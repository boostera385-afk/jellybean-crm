import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { changedParts, replyChanges, type ReplyReviewState } from "./cs-reply-review";
import type { ReplyExample } from "./cs-reply-examples";

const admin = "10000000-0000-4000-8000-000000000001";
const cs = "10000000-0000-4000-8000-000000000002";
const lead = "20000000-0000-4000-8000-000000000001";
const runs = [1, 2, 3].map((n) => `30000000-0000-4000-8000-00000000000${n}`);
const ids = [1, 2, 3, 4].map((n) => `40000000-0000-4000-8000-00000000000${n}`);
const draft =
  "Hi Casey, this is Alex. I saw that you are looking for a dryer repair service. Could you kindly let me know what issue you are facing with the dryer and your availability, so I can check the schedule for a visit?";
const fixed = draft.replace("your availability", "share the brand name of the dryer");

const migrations = [
  "20261106090000_store_quo_messages.sql",
  "20261215100000_cs_reply_reviews.sql",
  "20261216100000_cs_reply_examples.sql",
  "20261216110000_cs_reply_auto_review.sql",
];

it("saves approvals without a manual score, records the changed parts, and teaches the AI automatically", async () => {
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
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS
        $$BEGIN NEW.updated_at = clock_timestamp(); RETURN NEW; END$$;
      CREATE TRIGGER touch BEFORE UPDATE ON public.qualified_leads FOR EACH ROW EXECUTE FUNCTION touch();
      CREATE TABLE public.cs_compose_runs(id uuid PRIMARY KEY, actor_id uuid, lead_id uuid,
        outcome text, prompt_version text DEFAULT 'test-v1');
      GRANT USAGE ON SCHEMA public,auth TO authenticated,service_role;
      INSERT INTO auth.users VALUES ('${admin}'), ('${cs}');
      INSERT INTO public.user_roles VALUES ('${admin}','cs_admin'), ('${cs}','cs');
      INSERT INTO qualified_leads(id, assigned_to, service) VALUES ('${lead}','${cs}','Dryer Repair');
      INSERT INTO public.cs_compose_runs(id, actor_id, lead_id, outcome)
        SELECT unnest(ARRAY['${runs.join("','")}']::uuid[]), '${cs}', '${lead}', 'success';
    `);
    for (const file of migrations)
      await db.exec(readFileSync(`supabase/migrations/${file}`, "utf8"));

    const as = (user: string) =>
      db.exec(`RESET ROLE; SET request.jwt.claim.sub = '${user}'; SET ROLE authenticated;`);
    const state = async () => {
      await as(cs);
      const result = await db.query<{ state: ReplyReviewState }>(
        "SELECT public.cs_reply_review_state($1) AS state",
        [lead],
      );
      return result.rows[0].state;
    };
    const activate = async (run: string, updatedAt: string) => {
      await db.exec("RESET ROLE; SET ROLE service_role;");
      const result = await db.query<{ ok: boolean }>(
        "SELECT public.cs_activate_reply_draft($1,$2,$3,$4,$5,false) AS ok",
        [lead, run, cs, updatedAt, draft],
      );
      expect(result.rows[0].ok).toBe(true);
    };
    const save = async (base: ReplyReviewState, id: string, text: string) => {
      const changes = text === draft ? [] : replyChanges(draft, text);
      await db.exec("RESET ROLE; SET ROLE service_role;");
      const result = await db.query<{ saved: boolean }>(
        "SELECT public.cs_save_reply($1,$2,$3,$4,$5,$6,$7,$8,$9,false) AS saved",
        [
          lead,
          cs,
          base.runId,
          base.lastReviewId,
          base.updatedAt,
          id,
          text,
          JSON.stringify(changes),
          changedParts(draft, changes),
        ],
      );
      return result.rows[0].saved;
    };

    // An approval made before this change keeps its hand-picked score.
    await activate(runs[0], (await state()).updatedAt);
    await db.exec("RESET ROLE; SET ROLE service_role;");
    const first = await state();
    await db.exec("RESET ROLE; SET ROLE service_role;");
    await db.query(
      "SELECT public.cs_approve_reply($1,$2,$3,$4,$5,$6,$7,4,2,2,'{wrong_question}','','[]',false)",
      [lead, cs, first.runId, first.lastReviewId, first.updatedAt, ids[0], draft],
    );

    // Run 2: CS edits the questions. No score or reason is needed.
    await activate(runs[1], (await state()).updatedAt);
    const second = await state();
    expect(await save(second, ids[1], fixed)).toBe(true);
    expect(await save(second, ids[1], fixed)).toBe(true);
    const afterEdit = await state();
    expect(afterEdit.history[0]).toMatchObject({
      id: ids[1],
      outcome: "edited",
      score: null,
      changed_parts: ["questions"],
    });
    await db.exec("RESET ROLE;");
    expect(
      (
        await db.query(
          "SELECT rubric_version, accuracy, reasons FROM private.cs_reply_reviews WHERE id = $1",
          [ids[1]],
        )
      ).rows,
    ).toEqual([{ rubric_version: 2, accuracy: null, reasons: [] }]);
    await expect(
      db.query("UPDATE private.cs_reply_reviews SET accuracy = 4 WHERE id = $1", [ids[1]]),
    ).rejects.toThrow("cs_reply_reviews_rubric_check");

    // Run 3: sent as is. A stale save is refused, and as-is keeps no parts.
    await activate(runs[2], afterEdit.updatedAt);
    expect(await save(afterEdit, ids[2], draft)).toBe(false);
    const third = await state();
    expect(await save(third, ids[2], draft)).toBe(true);
    expect((await state()).history[0]).toMatchObject({ outcome: "as_is", changed_parts: [] });

    // A reply CS writes in place of the draft is saved as its own reply.
    const latest = await state();
    await db.exec("RESET ROLE; SET ROLE service_role;");
    expect(
      (
        await db.query(
          "SELECT public.cs_save_reply($1,$2,$3,$4,$5,$6,'Written by CS','[]','{}',true) AS saved",
          [lead, cs, latest.runId, latest.lastReviewId, latest.updatedAt, ids[3]],
        )
      ).rows,
    ).toEqual([{ saved: true }]);

    await as(admin);
    const summary = await db.query<{ summary: Record<string, unknown>[] }>(
      "SELECT public.cs_reply_review_summary(7) AS summary",
    );
    expect(summary.rows[0].summary).toMatchObject([
      { total: 3, as_is: 2, edited: 1, parts: { questions: 1 }, reasons: { wrong_question: 1 } },
    ]);

    // The edit teaches the AI with no tap; skipping takes it out.
    const queue = async (status: string) =>
      (
        await db.query<{ queue: ReplyExample[] }>(
          "SELECT public.cs_reply_example_queue($1, 50) AS queue",
          [status],
        )
      ).rows[0].queue;
    const forCompose = async () => {
      await db.exec("RESET ROLE; SET ROLE service_role;");
      const result = await db.query<{ rows: { review_id: string }[] }>(
        "SELECT public.cs_approved_reply_examples(10) AS rows",
      );
      return result.rows[0].rows.map((row) => row.review_id);
    };
    expect((await queue("pending")).map((row) => row.review_id)).toEqual([ids[1]]);
    expect(await forCompose()).toEqual([ids[1]]);
    await as(admin);
    await db.query("SELECT public.cs_decide_reply_example($1,'skipped')", [ids[1]]);
    expect(await forCompose()).toEqual([]);
    await as(admin);
    await db.query("SELECT public.cs_decide_reply_example($1,'approved')", [ids[1]]);
    expect((await queue("pending")).map((row) => row.review_id)).toEqual([ids[1]]);
    expect(await forCompose()).toEqual([ids[1]]);
  } finally {
    await db.close();
  }
}, 30_000);
