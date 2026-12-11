// ────────────────────────────────────────────────────────────────────────────
// Shadhil CRM - Inventory module DTOs (Zod)
// ────────────────────────────────────────────────────────────────────────────
// Villa/unit availability grid (DESIGN.md module 4, plan Week 7):
//   Villa #, BHK, Facing, Sqft, Price, Status with Project/Phase/BHK/Facing/
//   Status filters. Click unit → detail panel with hold + booking flow.
//
// Roles (DESIGN.md §4 permission matrix):
//   GET    /api/inventory/units    - every authenticated role (view grid)
//   GET    /api/inventory/units/:id - every authenticated role (detail)
//   POST   /api/inventory/units    - ADMIN/OWNER only (service guard)
//   PATCH  /api/inventory/units/:id - ADMIN/OWNER only (service guard)
//   GET    /api/inventory/phases   - every authenticated role (filter + detail)
// ────────────────────────────────────────────────────────────────────────────

import { z } from 'zod';
import { ConstructionStageSchema, ProjectOptionTypeSchema, UnitStatusSchema } from './enums';
import { MAX_RATE_PER_SQFT, MAX_SQFT } from './pricing';
import { PlotNumberSchema } from './plot-number';

/**
 * Row shape for GET /api/inventory/units. `price` is a string (Prisma
 * Decimal serialises to string over JSON). `phaseName`/`projectName`
 * are denormalized for the grid so the UI doesn't need a second lookup.
 */
export const UnitRowSchema = z.object({
  id: z.string(),
  phaseId: z.string(),
  phaseName: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  /** The DOOR number on the villa ("A-101"). Not the plot number. */
  unitNumber: z.string(),
  /**
   * The CMDA plot number this villa occupies on the approved layout, or null
   * when nobody has assigned one. THE plot map's join key - never derived from
   * `unitNumber`, which is a different identifier.
   */
  plotNumber: z.number().int().nullable(),
  bhk: z.number().int().min(1),
  facing: z.string().nullable(),
  /** Plot area (UI label "Plot sq.ft"). */
  sqft: z.number().int().positive().nullable(),
  /** Built-up area. Decimal serialises to string. */
  buildupSqft: z.string(),
  /**
   * Per-sq.ft rate, or NULL when this caller may not see villa money.
   *
   * Money is audience-gated server-side (2026-11-08): a site-only role
   * (ENGINEER) receives `null` here and in `price`, because the columns are not
   * selected at all. Null is deliberate over 0 - a zero reads as "free villa",
   * a missing key reads as "the API forgot", and both are worse than an honest
   * "not yours to see". Every consumer must handle null; the forms that WRITE
   * prices run for admin roles only, which never receive null.
   */
  pricePerSqft: z.string().nullable(),
  /** Derived unit total = buildupSqft x pricePerSqft. Null under the same rule. */
  price: z.string().nullable(),
  status: UnitStatusSchema,
  /**
   * When the unit's newest progress photo was taken, or null when it has none.
   * Null is "never photographed", never a zero date: the site home page's
   * four-state map treats "no photos" and "photographed long ago" differently.
   */
  lastPhotoAt: z.iso.datetime({ offset: true }).nullable(),
  /** How many progress photos the unit has on file. */
  photoCount: z.number().int().min(0),
  /**
   * Site update video (2026-11-23): the rest of the derived UnitUpdateSummary.
   * Absent means "this surface did not load it", never zero - so a consumer
   * cannot mistake an unloaded count for an empty feed. The units grid, the
   * detail read and the site list always send them. `photoCount` above stays
   * photos only; `updateCount` is every row, photo or video.
   */
  videoCount: z.number().int().min(0).optional(),
  updateCount: z.number().int().min(0).optional(),
  /** Newest row of ANY kind. */
  lastUpdateAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /**
   * Stage of the newest row WHERE stage IS NOT NULL, whatever its kind. A newer
   * clip with no stage moves neither this nor its date. This REPLACED the
   * `lastPhotoStage` alias (2026-11-23), which only ever looked at photos.
   */
  lastRecordedStage: ConstructionStageSchema.nullable().optional(),
  lastRecordedStageAt: z.iso.datetime({ offset: true }).nullable().optional(),
  /**
   * Staff-entered handover estimate shown to the buyer in the portal. Null means
   * "not set" (the portal then renders nothing). Optional on the wire so older
   * fixtures and clients keep parsing; the API always sends it.
   */
  expectedHandoverDate: z.iso.datetime({ offset: true }).nullable().optional(),
  /**
   * The single site ENGINEER this villa is assigned to, or null when
   * unassigned. Optional on the wire so older fixtures keep parsing; the API
   * always sends both. Name is null when the caller cannot read the user row.
   */
  assignedEngineerId: z.string().nullable().optional(),
  assignedEngineerName: z.string().nullable().optional(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type UnitRow = z.infer<typeof UnitRowSchema>;

export const UnitListResultSchema = z.object({
  total: z.number().int().min(0),
  rows: z.array(UnitRowSchema),
});
export type UnitListResult = z.infer<typeof UnitListResultSchema>;

/**
 * GET /api/inventory/units query filter. `status` may repeat
 * (e.g. `?status=AVAILABLE&status=HOLD`) - coerce to an array.
 * `bhk`/`facing` are single-value filters. `projectId` is a real
 * cuid2 (T-PROJID-CUID2, 2026-09-08).
 */
export const UnitFilterDtoSchema = z.object({
  // Project.id and Phase.id are real cuid2 at runtime + in the seed
  // (T-PROJID-CUID2). Validate strictly.
  projectId: z.cuid2().optional(),
  phaseId: z.cuid2().optional(),
  bhk: z.number().int().min(1).max(10).optional(),
  facing: z.string().trim().min(1).max(40).optional(),
  status: z.union([UnitStatusSchema, z.array(UnitStatusSchema)]).optional(),
  /**
   * T-INV-SEARCH (2026-09-25): free-text search over the villa NUMBER.
   * Matches the grid's "Search by villa" input. Server-side (the grid is
   * paginated), and >= 2 chars is enforced by the UI, per the repo contract
   * in leads/users (`useDebouncedValue` + a minimum length so a single
   * keystroke does not fire a request).
   */
  search: z.string().trim().min(1).max(120).optional(),
  /** Only villas assigned to this engineer user (MANAGER/ADMIN/OWNER view). */
  assignedEngineerId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});
export type UnitFilterDto = z.infer<typeof UnitFilterDtoSchema>;

/**
 * T-INV-SYNC (2026-09-15): manual unit-status overrides are limited to the
 * off-pipeline marks. Unit.status is DERIVED from the booking lifecycle - a
 * booking trigger recomputes it - so HOLD/TOKEN are produced by a booking, never
 * hand-set, and SOLD/AVAILABLE are the only states an admin legitimately sets by
 * hand. Anything that contradicts a live booking is rejected with a 409 by the
 * service. Declared before CreateUnitDtoSchema, which also uses it.
 */
export const UpdateUnitStatusSchema = z.enum(['AVAILABLE', 'SOLD']);
export type UpdateUnitStatus = z.infer<typeof UpdateUnitStatusSchema>;

/**
 * POST /api/inventory/units body. The unit total `price` is NOT accepted:
 * it is derived server-side from buildupSqft x pricePerSqft. `facing`/`sqft` optional.
 *
 * T-INV-SYNC: `status` accepts the MANUAL marks only (AVAILABLE|SOLD).
 * `Unit.status` is derived from the booking lifecycle - a trigger on `Booking`
 * recomputes it - so a new unit cannot be seeded straight into HOLD/TOKEN. That
 * combination is unreachable otherwise: the trigger only fires on Booking
 * writes, so a unit created as HOLD with no booking behind it would stay HOLD
 * forever and could never accept a booking (the bookable-unit guard rejects any
 * unit that is not AVAILABLE). Mirrors UpdateUnitStatusSchema; the web create
 * page never sends this field.
 */
export const CreateUnitDtoSchema = z.object({
  // Phase.id is a real cuid2 (T-PROJID-CUID2, 2026-09-08) - the same shape
  // the seed generates at runtime. The inventory filter's projectId is
  // already z.cuid2(); phaseId follows the same convention.
  phaseId: z.cuid2(),
  unitNumber: z.string().trim().min(1).max(40),
  // Optional: a project without a traced layout has no plots to number.
  plotNumber: PlotNumberSchema.nullable().optional(),
  bhk: z.number().int().min(1).max(10),
  facing: z.string().trim().min(1).max(40).optional(),
  sqft: z.number().int().positive().max(100_000).optional(),
  buildupSqft: z.number().positive().max(MAX_SQFT),
  pricePerSqft: z.number().positive().max(MAX_RATE_PER_SQFT),
  status: UpdateUnitStatusSchema.optional(),
});
export type CreateUnitDto = z.infer<typeof CreateUnitDtoSchema>;

/**
 * PATCH /api/inventory/units/:id body - partial. Omitted fields keep
 * their value. `status` accepts the off-pipeline marks only (see
 * UpdateUnitStatusSchema) and is validated against the unit's live bookings
 * server-side.
 */
export const UpdateUnitDtoSchema = z.object({
  unitNumber: z.string().trim().min(1).max(40).optional(),
  // `nullable` so a plot number can be CLEARED - the villa stops being read as
  // that plot on the layout. Omitting the field keeps the current number.
  plotNumber: PlotNumberSchema.nullable().optional(),
  bhk: z.number().int().min(1).max(10).optional(),
  facing: z.string().trim().min(1).max(40).nullable().optional(),
  sqft: z.number().int().positive().max(100_000).nullable().optional(),
  buildupSqft: z.number().positive().max(MAX_SQFT).optional(),
  pricePerSqft: z.number().positive().max(MAX_RATE_PER_SQFT).optional(),
  // ISO instant; `null` clears the estimate. Omitting keeps the current value.
  expectedHandoverDate: z.iso.datetime({ offset: true }).nullable().optional(),
  status: UpdateUnitStatusSchema.optional(),
});
export type UpdateUnitDto = z.infer<typeof UpdateUnitDtoSchema>;

/**
 * Row shape for GET /api/inventory/phases. `unitCount` lets the filter
 * show how many units each phase holds.
 */
export const PhaseRowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  unitCount: z.number().int().min(0),
});
export type PhaseRow = z.infer<typeof PhaseRowSchema>;

/**
 * POST /api/inventory/phases body. A phase belongs to a project and has
 * a display name. MANAGER/ADMIN/OWNER only (service guard).
 */
export const CreatePhaseDtoSchema = z.object({
  // Project.id is a plain string (cuid() default, but seed data uses
  // slug-like ids) - accept any non-empty string, NOT z.cuid2().
  projectId: z.string().min(1),
  name: z.string().trim().min(1, 'Phase name is required').max(80),
});
export type CreatePhaseDto = z.infer<typeof CreatePhaseDtoSchema>;

/**
 * PATCH /api/inventory/phases/:id body - partial. Only `name` is
 * editable (a phase's project is its identity anchor).
 */
export const UpdatePhaseDtoSchema = z.object({
  name: z.string().trim().min(1, 'Phase name is required').max(80).optional(),
});
export type UpdatePhaseDto = z.infer<typeof UpdatePhaseDtoSchema>;

/**
 * Row shape for GET /api/inventory/options. `value` is the free-form
 * stored string ('North', '1', ...).
 */
export const ProjectOptionRowSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  type: ProjectOptionTypeSchema,
  value: z.string(),
  /** Units in this project currently using this option value. */
  unitCount: z.number().int().min(0),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ProjectOptionRow = z.infer<typeof ProjectOptionRowSchema>;

/**
 * GET /api/inventory/options query filter. `projectId` filters to a
 * project; `type` optionally narrows to FACING or BHK.
 */
export const ProjectOptionFilterDtoSchema = z.object({
  projectId: z.string().min(1),
  type: ProjectOptionTypeSchema.optional(),
});
export type ProjectOptionFilterDto = z.infer<typeof ProjectOptionFilterDtoSchema>;

/**
 * POST /api/inventory/options body. Adds a value to a project's option
 * set. MANAGER/ADMIN/OWNER only (service guard).
 *
 * A BHK option stores the bare bedroom count ("3"), not "3 BHK": the unit
 * picker appends " BHK" itself and the unit form parses the value as a number,
 * so "3 BHK" produced a "3 BHK BHK" label and a value the unit form refused.
 * It also made GET /inventory/options fail for the whole list (the unit count
 * filters on `bhk: Number(value)`, and Prisma rejects a NaN Int), which is how
 * a single bad option emptied the picker. Rejected here, at the door.
 */
export const CreateProjectOptionDtoSchema = z
  .object({
    projectId: z.string().min(1),
    type: ProjectOptionTypeSchema,
    value: z.string().trim().min(1, 'Value is required').max(40),
  })
  .superRefine((option, ctx) => {
    if (option.type !== 'BHK') return;
    const bedrooms = Number(option.value);
    if (!Number.isInteger(bedrooms) || bedrooms < 1 || bedrooms > 10) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message:
          'A BHK option is the bedroom count on its own (1-10), e.g. "3". Do not type "BHK".',
      });
    }
  });
export type CreateProjectOptionDto = z.infer<typeof CreateProjectOptionDtoSchema>;

/**
 * PATCH /api/inventory/units/:id/assignee body. `engineerId: null` unassigns.
 * ADMIN/OWNER only (service guard).
 */
export const AssignUnitDtoSchema = z.object({
  engineerId: z.string().min(1).nullable(),
});
export type AssignUnitDto = z.infer<typeof AssignUnitDtoSchema>;

/**
 * PUT /api/inventory/units/assign body: replace-set semantics for one engineer
 * within one project. `unitIds` is the COMPLETE set of that project's villas the
 * engineer should hold afterwards (empty = unassign all). ADMIN/OWNER only.
 */
export const AssignUnitsDtoSchema = z.object({
  projectId: z.string().min(1),
  engineerId: z.string().min(1),
  unitIds: z.array(z.string().min(1)).max(500),
});
export type AssignUnitsDto = z.infer<typeof AssignUnitsDtoSchema>;

/**
 * Whose villas a site-updates read returned: the engineer's own (`ASSIGNED`),
 * the villas assigned to engineers on the manager's teams (`MANAGED`), or every
 * villa of the project (`ALL`, admin/owner).
 */
export const SiteUnitScopeSchema = z.enum(['ASSIGNED', 'MANAGED', 'ALL']);
export type SiteUnitScope = z.infer<typeof SiteUnitScopeSchema>;

/** GET /api/customer-progress/site-units response. */
export const SiteUnitsResultSchema = z.object({
  scope: SiteUnitScopeSchema,
  /** True only for the ENGINEER (the one role that captures photos). */
  canCapture: z.boolean(),
  total: z.number().int().min(0),
  rows: z.array(UnitRowSchema),
});
export type SiteUnitsResult = z.infer<typeof SiteUnitsResultSchema>;
