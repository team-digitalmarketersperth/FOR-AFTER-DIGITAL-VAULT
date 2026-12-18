import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { HealthService } from './health.service.js';
import { buildRevision } from './revision.js';

const REVISION = buildRevision();

@ApiTags('Health')
@Controller('health')
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('database')
  checkDatabase() {
    return this.healthService.checkDatabase();
  }

  /** Step 3 deploy provenance: which commit this process was built from (null outside a git-archive deploy). */
  @Get('ready')
  checkReady() {
    return this.healthService.checkReady();
  }

  @Get('version')
  version() {
    return { revision: REVISION };
  }

  @Get('redis')
  checkRedis() {
    return this.healthService.checkRedis();
  }
}
