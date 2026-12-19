/** WorkerHeartbeatModule (SYS-6b) — stamps platform.worker_heartbeat every minute. Worker only. */
import { Module } from '@nestjs/common';
import { WorkerHeartbeatService } from './worker-heartbeat.service.js';

@Module({ providers: [WorkerHeartbeatService] })
export class WorkerHeartbeatModule {}
