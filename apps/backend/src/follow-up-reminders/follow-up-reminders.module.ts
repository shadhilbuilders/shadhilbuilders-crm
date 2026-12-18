// Follow-up reminders module (owner, 2026-12-18).
//
// Wired in AppModule next to VisitRemindersModule: the @Cron fires every minute and
// the module needs PrismaService, RedisService (the cross-replica lock) and
// NotificationsService (in-app row + web push in one call).
import { Module } from '@nestjs/common';

import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';

import { FollowUpRemindersService } from './follow-up-reminders.service';

@Module({
  imports: [PrismaModule, RedisModule, NotificationsModule],
  providers: [FollowUpRemindersService],
})
export class FollowUpRemindersModule {}
