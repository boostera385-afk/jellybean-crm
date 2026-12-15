import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { ReplyReviewState } from "./cs-reply-review";

const ci = "10000000-0000-4000-8000-000000000001";
const cs = "10000000-0000-4000-8000-000000000002";
const other = "10000000-0000-4000-8000-000000000003";
const lead = "20000000-0000-4000-8000-000000000001";
const another = "20000000-0000-4000-8000-000000000002";
const run = "30000000-0000-4000-8000-000000000001";
const nextRun = "30000000-0000-4000-8000-000000000002";
const id = "40000000-0000-4000-8000-000000000001";
const nextId = "40000000-0000-4000-8000-000000000002";

it("tracks the exact approved version, rejects stale changes, and only links eligible Quo messages", async () => {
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
        service text, marketing_notes text, post_text text DEFAULT 'My original post',
        context text, reference text, main_area text, sub_area text, cs_notes jsonb,
        images text[], requirement_1 text, requirement_2 text,
        cs_status text DEFAULT 'new', updated_at timestamptz NOT NULL DEFAULT now());
      CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS
        $$BEGIN NEW.updated_at = clock_timestamp(); RETURN NEW; END$$;
      CREATE TRIGGER touch BEFORE UPDATE ON public.qualified_leads FOR EACH ROW EXECUTE FUNCTION touch();
      CREATE TABLE public.cs_compose_runs(id uuid PRIMARY KEY, actor_id uuid, lead_id uuid, outcome text, prompt_version text DEFAULT 'test-v1');
      GRANT USAGE ON SCHEMA public,auth TO authenticated,service_role;
      INSERT INTO auth.users VALUES ('${ci}'), ('${cs}'), ('${other}');
      INSERT INTO public.user_roles VALUES ('${ci}','cs_admin'), ('${cs}','cs'), ('${other}','cs');
      INSERT INTO qualified_leads(id, assigned_to, service) VALUES ('${lead}','${cs}','Window cleaning'), ('${another}',NULL,'Gutters');
      INSERT INTO public.cs_compose_runs VALUES ('${run}','${cs}','${lead}','success'), ('${nextRun}','${cs}','${lead}','success');
    `);
    await db.exec(
      readFileSync("supabase/migrations/20261106090000_store_quo_messages.sql", "utf8"),
    );
    await db.exec(readFileSync("supabase/migrations/20261215100000_cs_reply_reviews.sql", "utf8"));

    const as = (user: string) =>
      db.exec(`RESET ROLE; SET request.jwt.claim.sub = '${user}'; SET ROLE authenticated;`);
    async function state() {
      const result = await db.query<{ state: ReplyReviewState }>(
        "SELECT public.cs_reply_review_state($1) AS state",
        [lead],
      );
      return result.rows[0].state;
    }
    async function activate(runId: string, version: string, text: string, auto: boolean) {
      await db.exec("RESET ROLE; SET ROLE service_role;");
      const result = await db.query<{ saved: boolean }>(
        "SELECT public.cs_activate_reply_draft($1,$2,$3,$4,$5,$6) AS saved",
        [lead, runId, cs, version, text, auto],
      );
      return result.rows[0].saved;
    }
    async function approve(
      base: ReplyReviewState,
      requestId: string,
      text: string,
      reasons: string[],
    ) {
      await db.exec("RESET ROLE; SET ROLE service_role;");
      const result = await db.query<{ saved: boolean }>(
        "SELECT public.cs_approve_reply($1,$2,$3,$4,$5,$6,$7,4,2,2,$8,'','[]',false) AS saved",
        [lead, cs, base.runId, base.lastReviewId, base.updatedAt, requestId, text, reasons],
      );
      return result.rows[0].saved;
    }

    await as(other);
    await expect(state()).rejects.toThrow("Reply review access required");
    await as(cs);
    const before = await state();
    expect(before.runId).toBeNull();
    expect(await activate(run, before.updatedAt, "A picture of the window?", true)).toBe(true);
    await db.exec("RESET ROLE;");
    expect(
      (await db.query("SELECT input_snapshot FROM private.cs_reply_drafts")).rows,
    ).toMatchObject([
      { input_snapshot: { postText: "My original post", notes: [], imageCount: 0 } },
    ]);
    await as(cs);
    const draft = await state();
    expect(draft.original).toBe("A picture of the window?");
    expect(draft.approvedId).toBeNull();
    const final = "A picture of the two upstairs windows?";
    await expect(approve(draft, id, final, [])).rejects.toThrow("Complete the reply review");
    expect(await approve(draft, id, final, ["missed_detail"])).toBe(true);
    expect(await approve(draft, id, final, ["missed_detail"])).toBe(true);
    expect(await approve(draft, nextId, "A different answer", ["wrong_question"])).toBe(false);
    await as(cs);
    const approved = await state();
    expect(approved).toMatchObject({ approvedId: id, runId: run, text: final });
    expect(approved.history).toMatchObject([{ id, score: 8, outcome: "edited" }]);

    await db.exec("RESET ROLE;");
    await db.query(
      `INSERT INTO private.quo_messages (id,phone_number_id,direction,body,status,message_created_at,lead_ids)
       VALUES ('exact','inbox','outgoing',$1,'sent',clock_timestamp(),ARRAY[$2::uuid]),
              ('shared','inbox','outgoing',$1,'delivered',clock_timestamp(),ARRAY[$2::uuid,$3::uuid]),
              ('different','inbox','outgoing','A later message','delivered',clock_timestamp(),ARRAY[$2::uuid]);`,
      [final, lead, another],
    );
    await as(cs);
    const candidates = await db.query("SELECT id,exact FROM public.cs_reply_quo_candidates($1)", [
      id,
    ]);
    expect(candidates.rows).toEqual([
      { id: "exact", exact: true },
      { id: "different", exact: false },
    ]);
    expect(
      (await db.query("SELECT public.cs_link_reply_quo($1,'shared') AS linked", [id])).rows,
    ).toEqual([{ linked: false }]);
    expect(
      (await db.query("SELECT public.cs_link_reply_quo($1,'exact') AS linked", [id])).rows,
    ).toEqual([{ linked: true }]);
    expect((await state()).history[0]).toMatchObject({ quo_status: "sent", quo_text: final });
    await expect(db.query("SELECT public.cs_reply_review_summary(7)")).rejects.toThrow(
      "CS admin access required",
    );

    await db.exec(
      "RESET ROLE; UPDATE private.quo_messages SET status='delivered' WHERE id='exact';",
    );
    await as(ci);
    expect((await state()).history[0].quo_status).toBe("delivered");
    expect(
      (await db.query("SELECT public.cs_reply_review_summary(7) AS summary")).rows,
    ).toMatchObject([
      {
        summary: [
          {
            service: "Window cleaning",
            total: 1,
            average: 8,
            delivered_exact: 1,
            reasons: { missed_detail: 1 },
          },
        ],
      },
    ]);
    expect(await activate(nextRun, approved.updatedAt, "New draft", false)).toBe(true);
    expect(await approve(approved, nextId, final, ["missed_detail"])).toBe(false);
    await as(cs);
    const newer = await state();
    expect(newer).toMatchObject({ runId: nextRun, approvedId: null, text: "New draft" });
    expect(newer.history[0]).toMatchObject({
      id,
      original_text: draft.original,
      final_text: final,
    });
    await db.exec("RESET ROLE; SET ROLE service_role;");
    const manual = () =>
      db.query(
        "SELECT public.cs_approve_reply($1,$2,$3,$4,$5,$6,'Written by CS',NULL,NULL,NULL,'{}','','[]',true) AS saved",
        [lead, cs, newer.runId, newer.lastReviewId, newer.updatedAt, nextId],
      );
    expect((await manual()).rows).toEqual([{ saved: true }]);
    expect((await manual()).rows).toEqual([{ saved: true }]);
    await as(cs);
    expect(await state()).toMatchObject({ runId: null, approvedId: nextId, text: "Written by CS" });
  } finally {
    await db.close();
  }
}, 30_000);
