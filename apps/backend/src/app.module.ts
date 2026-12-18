// NestJS 12 (locked per plan §1) - REST API for Shadhil Builders CRM.
// Phase 1 scaffold: 9 modules wired with RLS context, JWT auth, OpenAPI docs.
import { Module } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule'; // T-G4: cron scheduler
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { AuthModule } from './auth/auth.module';
import { BetterAuthMiddlewareModule } from './auth/better-auth.middleware';
import { PlaceholderGateModule } from './auth/placeholder-gate.middleware';
import { UsersModule } from './users/users.module';
// Staff invites (2026-11-20): single-use links a staff member completes
// themselves. ADDITIVE to UsersModule's temp-password create path.
import { InvitesModule } from './invites/invites.module';
import { LeadsModule } from './leads/leads.module';
import { TeamsModule } from './teams/teams.module';
import { OrganizationsModule } from './organizations/organizations.module';
import { ProjectsModule } from './projects/projects.module';
import { VisitsModule } from './visits/visits.module';
import { TelephonyModule } from './telephony/telephony.module';
import { ChatModule } from './chat/chat.module';
import { BookingsModule } from './bookings/bookings.module';
import { InventoryModule } from './inventory/inventory.module';
import { RemindersModule } from './reminders/reminders.module';
import { OverdueAlertsModule } from './overdue-alerts/overdue-alerts.module';
import { FollowUpRemindersModule } from './follow-up-reminders/follow-up-reminders.module';
import { VisitRemindersModule } from './visit-reminders/visit-reminders.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PushModule } from './push/push.module';
import { AuditModule } from './audit/audit.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { RealtimeModule } from './realtime/realtime.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { WhatsappUnknownContactsModule } from './whatsapp-unknown-contacts/whatsapp-unknown-contacts.module';
import { FeedbacksModule } from './feedbacks/feedbacks.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { PublicLeadsModule } from './public-leads/public-leads.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { CustomerProgressModule } from './customer-progress/customer-progress.module';
import { CustomerPortalModule } from './customer-portal/customer-portal.module';
import { MilestonesModule } from './milestones/milestones.module';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { AlertsModule } from './alerts/alerts.module';
import { StorageModule } from './storage/storage.module';

@Module({
  imports: [
    // Infrastructure
    PrismaModule,
    RedisModule,
    HealthModule,
    // MEDIA (2026-09-17): chat attachments - local disk storage now,
    // imagekit.io behind the same interface in prod.
    StorageModule,

    // T-G4: enable @Cron decorators (reminder processor uses one).
    // forRoot() with no args = default config; the cron loop is
    // driven by the schedule expressions on each @Cron handler.
    ScheduleModule.forRoot(),

    // Feature modules (9 per plan §2 + users)
    AuthModule,
    UsersModule,
    // Staff invites (2026-11-20). Imported right after UsersModule because it
    // reuses the same role-hierarchy helpers and credential writer - keeping
    // them adjacent documents that relationship.
    InvitesModule,
    // T-S: PlaceholderGateModule must come BEFORE BetterAuthMiddlewareModule
    // so its middleware fires first (Nest applies module middlewares in
    // the order modules appear in `imports`). The gate rejects sign-in
    // for placeholder emails before better-auth sees the request.
    PlaceholderGateModule,
    BetterAuthMiddlewareModule,
    LeadsModule,
    TeamsModule,
    OrganizationsModule,
    // T-ProjectSwitch: real project registry CRUD (GET feeds the sidebar
    // switcher; POST/PATCH admin-class; DELETE owner-only).
    ProjectsModule,
    VisitsModule,
    // FreJun telephony (slice 1): placement, the webhook event applier and the
    // recording archive. WebhooksModule imports this; never the reverse.
    TelephonyModule,
    ChatModule,
    BookingsModule,
    InventoryModule,
    RemindersModule,
    // T-OVERDUE-ALERTS (2026-09-18): nag owners / team managers / org owners
    // about NEW leads past the first-touch SLA, every 1 hour via a Redis-locked
    // cron (mirrors RemindersModule). Depends on Notifications/Push for both the
    // in-app inbox row and the browser push.
    OverdueAlertsModule,
    VisitRemindersModule,
    // Call-back reminders (2026-12-18): pages the lead owner and the team manager
    // when a promised follow-up comes due.
    FollowUpRemindersModule,
    MaintenanceModule,
    NotificationsModule,
    PushModule,
    AuditModule,
    WebhooksModule,
    DashboardModule,

    // Realtime (SSE - eng review A9: Last-Event-ID resume)
    RealtimeModule,
    WhatsappModule,
    // T-E2b follow-up queue: admin-class only (ADMIN/OWNER/MANAGER).
    // Imported after WhatsappModule so the same convert flow could
    // (in a future iteration) trigger an outbound reply; today it
    // just creates a Lead via LeadsService.
    WhatsappUnknownContactsModule,
    // Feedback (public landing-page submissions + admin triage). Imported
    // here so both @Controller('feedback') (admin) and @Controller('public')
    // (API-key-gated submit) register. It needs no other module imports -
    // FeedbacksService only uses the global PrismaService.
    FeedbacksModule,
    // Integrations: read-only ops telemetry feeds (webhook events + WA
    // delivery). ADMIN/OWNER only; needs no other module imports.
    IntegrationsModule,
    // Public leads (landing-page enquiries → real Leads). Depends on
    // LeadsModule (PublicLeadsService → LeadsService.create) and reuses the
    // ApiKeyGuard with PUBLIC_API_KEY (shared with the feedback endpoint).
    // Registers POST /api/public/leads.
    PublicLeadsModule,
    // Customer progress (issue #7 slice 1): site-photo upload + staff
    // preview timeline per unit. Needs no explicit imports - PrismaModule
    // and StorageModule are @Global().
    CustomerProgressModule,
    // Customer portal (issue #8 slice 2): the buyer's read-only photo
    // timeline + the PortalNotifier push. Registers /api/customer-portal/*.
    CustomerPortalModule,
    MilestonesModule,
    // T-E2b systematic-failure alert: Telegram channel send when
    // the outbound cron sees N consecutive all-failed ticks.
    // @Global() so WhatsappModule's OutboundCronService can inject
    // AlertsService without an explicit imports chain.
    AlertsModule,
  ],
  providers: [
    // Default-deny: every route needs a valid JWT unless @Public() is set.
    // Phase 1 keeps most routes @Public() - login flow lands in Week 3.
    //
    // useFactory + inject: workaround for nestjs/nest#2130 where
    // useClass for global guards occasionally leaves constructor-injected
    // deps (here: Reflector) undefined at request time. Explicit inject
    // forces the DI container to resolve Reflector before calling the
    // factory.
    {
      provide: APP_GUARD,
      useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector),
      inject: [Reflector],
    },
  ],
})
export class AppModule {}
