// Wires the daily session sweep. PrismaService is @Global, so the import is
// only here to document the dependency, same shape as VisitRemindersModule.
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module';

import { SessionSweepService } from './session-sweep.service';

@Module({
  imports: [PrismaModule],
  providers: [SessionSweepService],
  exports: [SessionSweepService],
})
export class MaintenanceModule {}
