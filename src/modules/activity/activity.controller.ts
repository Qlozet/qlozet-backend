import { Controller, Get, Query } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserType } from '../auth/dto/base-login.dto';
import { ActivityService } from './activity.service';

/**
 * The admin activity log, read only. Who may read it is the console grid
 * (/admin/activity → admin-management.view, common/access/console-access.ts).
 * There is deliberately no route that edits or deletes an entry.
 */
@ApiTags('Admin activity')
@ApiBearerAuth('access-token')
@Controller('admin/activity')
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}

  @Roles(UserType.PLATFORM)
  @Get()
  @ApiOperation({
    summary: 'Admin activity log',
    description:
      'Every change staff made in the console, newest first. Filter by person, area, record and date.',
  })
  @ApiQuery({ name: 'actor', required: false, description: 'Staff user id' })
  @ApiQuery({
    name: 'area',
    required: false,
    description: 'Console area (vendors, products, settings …)',
  })
  @ApiQuery({
    name: 'target',
    required: false,
    description: 'A record id: everything done to it',
  })
  @ApiQuery({ name: 'from', required: false, description: 'ISO date' })
  @ApiQuery({ name: 'to', required: false, description: 'ISO date' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  list(
    @Query('actor') actor?: string,
    @Query('area') area?: string,
    @Query('target') target?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.activity.list({
      actor,
      area,
      target,
      from,
      to,
      page: Number(page) || 1,
      limit: Number(limit) || 30,
    });
  }

  @Roles(UserType.PLATFORM)
  @Get('people')
  @ApiOperation({
    summary: 'Staff who appear in the activity log (for the filter)',
  })
  people() {
    return this.activity.people();
  }
}
