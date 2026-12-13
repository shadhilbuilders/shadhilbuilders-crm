// Leads controller - list/create/update/transition surface.
//
// All routes JWT-protected via the global JwtAuthGuard; this controller
// does NOT add per-route guards. The service enforces:
//   - Role lane (TELECALLER/SALES_EXEC only own leads; MANAGER sees team;
//     ADMIN/OWNER sees everything).
//   - State-machine guard on PATCH /leads/:id/transition.
//   - Phone uniqueness on create.
//
// DTO validation happens HERE (controller), not via NestJS ValidationPipe -
// the api-types convention is shared Zod schemas that BOTH the NestJS
// controller and the Next.js BFF route handler parse with. Keeps the
// wire contract in one place.
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  BulkDeleteLeadsDtoSchema,
  CreateLeadDtoSchema,
  LeadFilterDtoSchema,
  LeadStateTransitionDtoSchema,
  ReassignLeadDtoSchema,
  SetLeadCoOwnerDtoSchema,
  UpdateLeadDtoSchema,
  type BulkDeleteLeadsResult,
  type CreateLeadDto,
  LeadActivitiesQuerySchema,
  type LeadActivitiesResponse,
  type LeadDetail,
  type LeadFilterDto,
  type LeadImportResult,
  type LeadStateTransitionDto,
  type ReassignLeadDto,
  type SetLeadCoOwnerDto,
  type UpdateLeadDto,
} from '@shadhil/api-types';
import { z } from 'zod';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { LeadsService, type LeadFacets, type LeadListResult, type LeadRow } from './leads.service';

/**
 * POST /api/leads/import body (2026-12-11). The CSV travels as text, so the
 * schema's job is to bound it: `projectId` picks the one project the rows are
 * filed into, and `csv` is capped well under the 25mb body limit so a wrong file
 * (a zip, a video) fails as a 400 with a readable message instead of a 413.
 */
const LeadImportBodySchema = z.object({
  projectId: z.string().min(1).max(64),
  csv: z.string().min(1).max(5_000_000),
});

/**
 * Parse a request body with a shared Zod schema; a ZodError becomes a 400
 * (not a 500 - the ValidationPipe doesn't handle raw Zod schemas).
 * Mirrors users.controller.ts:31-39.
 */
function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new BadRequestException(
      result.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
    );
  }
  return result.data;
}

/**
 * Parse a multi-valued query param. Accepts BOTH shapes the app produces:
 *   - repeated:        `?ownerId=a&ownerId=b`  -> ['a','b']
 *   - comma-joined:    `?ownerId=a,b`          -> ['a','b']
 *   - single:          `?ownerId=a`            -> 'a'  (backward compatible)
 * Empty segments are dropped, an all-empty value is `undefined`.
 */
function parseMultiValue(raw: unknown): string | string[] | undefined {
  const parts: string[] = [];
  if (typeof raw === 'string') {
    parts.push(...raw.split(','));
  } else if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value === 'string') parts.push(...value.split(','));
    }
  } else {
    return undefined;
  }
  const cleaned = parts.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) return undefined;
  return cleaned.length > 1 ? cleaned : cleaned[0];
}

/**
 * Parse query-string filters into the LeadFilterDto. `state` may repeat
 * (e.g. `?state=NEW&state=VISIT_REQUESTED`) - coerce to an array.
 *
 * Exported for the owner-filter tests: this is the ONE place the repeated /
 * comma-joined forms are turned into the DTO, so a test here pins the contract
 * the web toolbar writes into the URL.
 */
export function parseFilter(query: Record<string, unknown>): LeadFilterDto {
  const state = parseMultiValue(query['state']);
  const candidate = {
    state,
    // 2026-12-13: set-valued owner filter, same two shapes as `state`, plus the
    // UNASSIGNED sentinel. A single string stays valid for every existing
    // caller (dashboard queries, deep links).
    ownerId: parseMultiValue(query['ownerId']),
    teamId: typeof query['teamId'] === 'string' ? query['teamId'] : undefined,
    linkedUserId: typeof query['linkedUserId'] === 'string' ? query['linkedUserId'] : undefined,
    projectId: typeof query['projectId'] === 'string' ? query['projectId'] : undefined,
    search: typeof query['search'] === 'string' ? query['search'] : undefined,
    // T-DASH-NEWTODAY (2026-12-12): a caller-supplied createdAt window, so the
    // dashboard can ask for "since MY midnight" instead of the server's UTC one.
    createdFrom: typeof query['createdFrom'] === 'string' ? query['createdFrom'] : undefined,
    createdTo: typeof query['createdTo'] === 'string' ? query['createdTo'] : undefined,
    limit: typeof query['limit'] === 'string' ? Number.parseInt(query['limit'], 10) : undefined,
    offset: typeof query['offset'] === 'string' ? Number.parseInt(query['offset'], 10) : undefined,
    sortBy: typeof query['sortBy'] === 'string' ? query['sortBy'] : undefined,
    sortDir: typeof query['sortDir'] === 'string' ? query['sortDir'] : undefined,
  };
  const result = LeadFilterDtoSchema.safeParse(candidate);
  if (!result.success) {
    throw new BadRequestException(
      result.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`),
    );
  }
  return result.data;
}

@ApiTags('leads')
@ApiBearerAuth('jwt')
@Controller('leads')
export class LeadsController {
  // @Inject with an explicit token - tsx/esbuild does NOT emit
  // design:paramtypes (same reason users.controller.ts:48 uses it).
  constructor(@Inject(LeadsService) private readonly leads: LeadsService) {}

  @Get()
  @ApiOperation({
    summary:
      'List leads (Lead Inbox). Role-scoped: TELECALLER/SALES_EXEC see own; MANAGER sees team; ADMIN/OWNER sees all.',
  })
  async list(
    @Req() req: AuthedRequest,
    @Query() query: Record<string, unknown>,
  ): Promise<LeadListResult> {
    return this.leads.list(req.user!, parseFilter(query));
  }

  @Get('badge')
  @ApiOperation({
    summary:
      'Count NEW leads the actor can see in a project (sidebar badge). Role-scoped like the inbox; project-scoped via ?projectId=.',
  })
  async badge(
    @Req() req: AuthedRequest,
    @Query('projectId') projectId?: string,
  ): Promise<{ newLeads: number }> {
    // projectId is optional (a null/absent value means "all projects the
    // actor can see"). Validate format when present.
    if (projectId !== undefined && projectId.length > 0) {
      const idSchema = z.cuid2();
      if (!idSchema.safeParse(projectId).success) {
        throw new BadRequestException(`projectId "${projectId}" is not a valid id`);
      }
    }
    return this.leads.badgeCount(req.user!, projectId);
  }

  /**
   * GET /api/leads/facets - per-option counts for the inbox filters.
   *
   * Sits ABOVE `@Get(':id')` for the same load-bearing reason `badge` and
   * `export.csv` do: Nest matches in declaration order, so below it this path
   * would be read as a lead id.
   */
  @Get('facets')
  @ApiOperation({
    summary:
      'Counts behind each status and owner filter option, scoped by the same RLS conditions as the list. Facet semantics: each number drops only its own filter.',
  })
  async facets(
    @Req() req: AuthedRequest,
    @Query() query: Record<string, unknown>,
  ): Promise<LeadFacets> {
    return this.leads.facets(req.user!, parseFilter(query));
  }

  /**
   * GET /api/leads/export.csv - every lead the caller can see, with its phone.
   *
   * ROUTE ORDER IS LOAD-BEARING, and this one bit me: declared below `@Get(':id')`
   * it answered 400 "Lead id \"export.csv\" is not a valid id", because Nest matches
   * in declaration order and `:id` claims any single segment. `badge` sits above
   * `:id` for the same reason. It must stay above.
   */
  @Get('export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="leads.csv"')
  @ApiOperation({ summary: 'Export the visible leads as CSV (owner/admin/manager only).' })
  async exportCsv(
    @Req() req: AuthedRequest,
    @Query('projectId') projectId?: string,
  ): Promise<string> {
    return this.leads.exportLeadsCsv(req.user!, projectId ?? undefined);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'Get a single lead (Lead Detail page). Role-scoped by the same RLS policies as the inbox; a lead the actor cannot see 404s.',
  })
  async findOne(@Req() req: AuthedRequest, @Param('id') id: string): Promise<LeadDetail> {
    const idSchema = z.string().cuid2();
    if (!idSchema.safeParse(id).success) {
      throw new BadRequestException(`Lead id "${id}" is not a valid id`);
    }
    return this.leads.findOne(req.user!, id);
  }

  @Get(':id/activities')
  @ApiOperation({
    summary:
      'Get a lead timeline (oldest → newest). Each entry carries the acting user name for the UI.',
  })
  async getActivities(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
  ): Promise<LeadActivitiesResponse> {
    const idSchema = z.string().cuid2();
    if (!idSchema.safeParse(id).success) {
      throw new BadRequestException(`Lead id "${id}" is not a valid id`);
    }
    const parsed = LeadActivitiesQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(
        `Invalid timeline query: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    return this.leads.activities(req.user!, id, parsed.data);
  }

  @Post()
  @ApiOperation({ summary: 'Create a new lead (owner assigned by stub rule)' })
  async create(@Req() req: AuthedRequest, @Body() body: unknown): Promise<LeadRow> {
    const dto: CreateLeadDto = parseBody(CreateLeadDtoSchema, body);
    return this.leads.create(req.user!, dto);
  }

  /**
   * POST /api/leads/import - CSV import into one project (2026-12-11).
   *
   * JSON with the file as TEXT, not multipart: the browser already has the file
   * contents and this app has no upload middleware anywhere else, so adding one
   * for this route alone would be the largest part of the change. The 25mb body
   * limit in main.ts covers a full 1,000-row file with room to spare.
   *
   * Declared above the `:id/...` routes: those carry a second segment so they
   * cannot capture `import` today, but keeping literals above params is the rule
   * this file already documents on `badge`.
   */
  @Post('import')
  @ApiOperation({
    summary:
      'Import leads from a CSV file (header: name,phone[,email,source,notes]) into one project.',
  })
  async importCsv(@Req() req: AuthedRequest, @Body() body: unknown): Promise<LeadImportResult> {
    const dto = parseBody(LeadImportBodySchema, body);
    return this.leads.importLeads(req.user!, dto.projectId, dto.csv);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Partial update - name, email only. State transitions go through /transition.',
  })
  async update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<LeadRow> {
    const parsed = parseBody(UpdateLeadDtoSchema, body);
    const dto: UpdateLeadDto = { ...parsed, id };
    return this.leads.update(req.user!, id, dto);
  }

  @Post(':id/transition')
  @ApiOperation({
    summary:
      'Drive the Model C state machine (DECISION-CHANGELOG §3). Server enforces role + transition guards.',
  })
  async transition(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<LeadRow> {
    const parsed = parseBody(LeadStateTransitionDtoSchema, body);
    const dto: LeadStateTransitionDto = { ...parsed, leadId: id };
    return this.leads.transition(req.user!, dto);
  }

  @Post(':id/reassign')
  @ApiOperation({
    summary:
      'Manual reassign (Plan §18 D2/D3). Allowed for ADMIN (any team) and MANAGER (same team). Server enforces the role + team + state-lane checks inside one withRlsContext transaction.',
  })
  async reassign(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<LeadRow> {
    // The DTO already carries `leadId`; the param `id` is the
    // URL-authoritative lead id. The DTO's leadId is set from
    // the param (matches the transition endpoint's pattern) so
    // a malicious body can't reassign a different lead.
    const parsed = parseBody(ReassignLeadDtoSchema, body);
    if (parsed.leadId !== id) {
      // Belt + suspenders: the param is the source of truth. The
      // body could try to claim a different leadId; reject.
      throw new BadRequestException('leadId in body does not match URL id');
    }
    const dto: ReassignLeadDto = parsed;
    return this.leads.reassign(req.user!, dto);
  }

  @Patch(':id/co-owner')
  @ApiOperation({
    summary:
      'Set or clear a lead co-owner (Plan §18 D2/D3 follow-up). Allowed for ADMIN (any team) and MANAGER (same team); coOwnerId=null clears. Mirrors reassign permission + audit transaction.',
  })
  async setCoOwner(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<LeadRow> {
    const parsed = parseBody(SetLeadCoOwnerDtoSchema, body);
    if (parsed.leadId !== id) {
      throw new BadRequestException('leadId in body does not match URL id');
    }
    const dto: SetLeadCoOwnerDto = parsed;
    return this.leads.setCoOwner(req.user!, dto);
  }

  @Post('bulk-delete')
  @ApiOperation({
    summary:
      'Delete several leads at once. OWNER/ADMIN only. Returns what was deleted and what stayed, with the reason: a WON lead or one with booking history is deliberately undeletable and the operator needs to see which. POST, not DELETE, because some proxies strip a DELETE body and deleting nothing silently is worse.',
  })
  async bulkDelete(
    @Req() req: AuthedRequest,
    @Body() body: unknown,
  ): Promise<BulkDeleteLeadsResult> {
    const dto = parseBody(BulkDeleteLeadsDtoSchema, body);
    return this.leads.deleteMany(req.user!, dto.leadIds);
  }

  @Delete(':id')
  @ApiOperation({
    summary:
      'Hard delete (autoplan 2026-09-07 D13/D14). OWNER/ADMIN only - mirrors the lead_delete_admin RLS policy. 409 when the lead is WON or holds a LIVE booking (HOLD/TOKEN/APPROVED): revenue must not cascade away, while CANCELLED/REJECTED bookings do not block (their rows ride along into the audit snapshot). Guard + delete run as ONE statement inside the RLS transaction (no check-then-act race).',
  })
  async delete(@Req() req: AuthedRequest, @Param('id') id: string): Promise<{ id: string }> {
    // URL-authoritative param check (eng review: unvalidated param was a
    // LOW finding). Cuid format pins "this is a lead id" before the DB
    // round trip; a mismatch is a client bug, not a "not found".
    const idSchema = z.string().cuid2();
    if (!idSchema.safeParse(id).success) {
      throw new BadRequestException(`Lead id "${id}" is not a valid id`);
    }
    return this.leads.delete(req.user!, id);
  }
}
