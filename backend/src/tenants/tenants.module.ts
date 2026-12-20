import { Module } from '@nestjs/common';
import { RealtimeModule } from '../realtime/realtime.module';
import { SettingsModule } from '../settings/settings.module';
import { TenantsController } from './tenants.controller';
import { TenantsService } from './tenants.service';

@Module({
  imports: [RealtimeModule, SettingsModule],
  controllers: [TenantsController],
  providers: [TenantsService],
})
export class TenantsModule {}
