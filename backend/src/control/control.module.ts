import { Module } from '@nestjs/common';
import { ControlController } from './control.controller';
import { RealtimeModule } from '../realtime/realtime.module';
import { SettingsModule } from '../settings/settings.module';

@Module({
  imports: [RealtimeModule, SettingsModule],
  controllers: [ControlController],
})
export class ControlModule {}
