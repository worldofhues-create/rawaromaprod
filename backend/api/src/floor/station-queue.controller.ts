/**
 * E090, E283: the station queue's routes. Reading is the floor queue's permission; every change is
 * the supervisor's (production:floor_job:write, the one that assigns a mixer and resumes a stopped
 * line). The write audit interceptor records each change as a route call; the station log
 * (production.floor_station_event) records what it did to each job and why.
 */
import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { CurrentUser, Permissions, type AuthPrincipal } from '@core/backend-kernel';
import { StationQueueService } from './station-queue.service.js';
import { ShiftHandoverService } from './shift-handover.service.js';

type B = Record<string, unknown>;

@Controller()
export class StationQueueController {
  constructor(private readonly stations: StationQueueService, private readonly handovers: ShiftHandoverService) {}

  /** FA-15b: the end-of-shift handover: running, held, waiting, labels owed and open notes from the floor. */
  @Permissions('production:floor_queue:read')
  @Get('v1/floor/handover')
  handover() { return this.handovers.handover(); }

  /** FA-15c: the outgoing supervisor's note to the next shift: the supervisor's permission, as every change here. */
  @Permissions('production:floor_job:write')
  @Post('v1/floor/handover/notes')
  handoverNote(@Body() b: B, @CurrentUser() p: AuthPrincipal) { return this.handovers.addNote({ shift: b?.shift, text: b?.text }, p); }

  /** Production station by station: each station's status, reason and queue; held jobs per stage. */
  @Permissions('production:floor_queue:read')
  @Get('v1/floor/stations/board')
  board() { return this.stations.board(); }

  @Permissions('production:floor_queue:read')
  @Get('v1/floor/stations')
  list() { return this.stations.list(); }

  @Permissions('production:floor_job:write')
  @Post('v1/floor/stations')
  add(@Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.addStation({ code: b?.code, name: b?.name, stage: b?.stage, capabilities: b?.capabilities, minPeople: b?.minPeople }, p);
  }

  /** FA-14: the people a station needs (a whole number, or null for "minimum not set"); returns the day's staffing. */
  @Permissions('production:floor_job:write')
  @Put('v1/floor/stations/:id/min-people')
  minPeople(@Param('id', ParseUUIDPipe) id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.setMinPeople(id, { minPeople: b?.minPeople }, p);
  }

  /** A reason is required; its queued jobs move to an eligible station of the stage, or are held. */
  @Permissions('production:floor_job:write')
  @Post('v1/floor/stations/:id/unavailable')
  unavailable(@Param('id', ParseUUIDPipe) id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.setUnavailable(id, { reason: b?.reason }, p);
  }

  @Permissions('production:floor_job:write')
  @Post('v1/floor/stations/:id/available')
  available(@Param('id', ParseUUIDPipe) id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.setAvailable(id, { reason: b?.reason }, p);
  }

  /** The job's station, the system's suggestion, which stations can take it and why not, and its history. */
  @Permissions('production:floor_queue:read')
  @Get('v1/floor/jobs/:id/station')
  jobStation(@Param('id', ParseUUIDPipe) id: string) { return this.stations.jobStation(id); }

  /** A person overrides the system's station, with a reason, among the stations that can take the job. */
  @Permissions('production:floor_job:write')
  @Post('v1/floor/jobs/:id/station')
  override(@Param('id', ParseUUIDPipe) id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.overrideStation(id, { stationId: b?.stationId, reason: b?.reason }, p);
  }

  @Permissions('production:floor_job:write')
  @Put('v1/floor/jobs/:id/station-needs')
  needs(@Param('id', ParseUUIDPipe) id: string, @Body() b: B, @CurrentUser() p: AuthPrincipal) {
    return this.stations.setNeeds(id, { stage: b?.stage, capabilities: b?.capabilities }, p);
  }
}
