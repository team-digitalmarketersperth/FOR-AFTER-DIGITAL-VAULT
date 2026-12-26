import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module.js';
import { UsersModule } from '../users/users.module.js';
import { ContentExportController } from './content-export.controller.js';
import { ContentExportService } from './content-export.service.js';

@Module({
  imports: [UsersModule, MediaModule],
  controllers: [ContentExportController],
  providers: [ContentExportService],
})
export class ContentExportModule {}
