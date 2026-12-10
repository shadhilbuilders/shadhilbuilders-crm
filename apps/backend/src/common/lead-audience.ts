// Who should hear about a change to this lead (2026-12-10).
//
// Owner's requirement, verbatim: "check whether we send properly notification
// push-web and in-app to lead owner/co-owner for new leads arrives or status
// changes or whatever happens to the lead and send those notification their
// manager as well".
//
// One definition, so leads, visits and bookings cannot disagree about the
// audience. The list itself comes from `lead_notification_audience()` (migration
// 20261210140000), a SECURITY DEFINER function owned by shadhil_rls: a
// telecaller cannot read other users' TeamMember rows under RLS, so resolving
// "the managers of the owner's teams" in application code silently returns
// nobody from inside a telecaller's transaction. That is the exact bug this file
// exists to prevent.
//
// The read MUST run inside an RLS context: the function scopes itself with
// app.user_org_id, and on a bare client that GUC is unset - the function then
// answers with zero rows, which looks exactly like "this lead has no audience".
// Callers pass the acting user's context, which is also the only tenant they are
// allowed to read.
//
// Never throws. An audience that cannot be resolved costs a notification, never
// the write that triggered it.
import { Prisma, withRlsContext, type PrismaClient, type RlsContext } from '@shadhil/database';

export async function resolveLeadAudience(
  client: PrismaClient,
  context: RlsContext,
  leadId: string,
): Promise<string[]> {
  try {
    return await withRlsContext(client, context, async (tx) => {
      const rows = await (tx as unknown as PrismaClient).$queryRaw<Array<{ user_id: string }>>(
        Prisma.sql`SELECT user_id FROM lead_notification_audience(${leadId})`,
      );
      return [...new Set(rows.map((row) => row.user_id))];
    });
  } catch {
    return [];
  }
}
