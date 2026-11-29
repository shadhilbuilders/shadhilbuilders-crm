// Wires the daily auth-table sweep. PrismaService is @Global, so the import is
// only here to document the dependency, same shape as VisitRemindersModule.
import { Module } from '@nestjs/common';

import { PrismaModule } from '../prisma/prisma.module';

import { AuthSweepService } from './auth-sweep.service';

@Module({
  imports: [PrismaModule],
  providers: [AuthSweepService],
  exports: [AuthSweepService],
})
export class MaintenanceModule {}
