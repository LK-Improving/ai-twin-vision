import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  BizCode,
  type DeviceCommandItem,
  type DeviceCommandReceiptPayload,
  type DeviceCommandStatus,
  type DeviceCommandValue,
  type PageResult,
} from '@dt/shared-types';
import {
  DeviceCommandEntity,
  DeviceEntity,
  DevicePropertyEntity,
  DeviceTelemetryEntity,
} from './entities';
import { DeviceIngestService } from './ingest.service';
import { DriverWriteError } from './drivers/driver';
import { RealtimeGateway } from '../gateway/realtime.gateway';
import { BizException } from '../../common/exceptions/biz.exception';
import { normalizePage } from '../../common/utils/page.util';
import type { DeviceCommandQueryDto, SendDeviceCommandDto } from './dto/device.dto';

export interface CommandOperatorContext {
  userId: string;
  username: string;
  clientIp?: string | null;
}

/**
 * 受控设备写控制与审计回执服务（阶段 6.3）。
 *
 * 完整闭环：
 * 1. 校验租户归属与物模型安全上下限（iot_device_property.minValue / maxValue）；
 * 2. 落库审计记录（iot_device_command），包含操作人、IP、原值、目标值与原因；
 * 3. 通过 DeviceIngestService 路由到协议驱动（OPC-UA / Modbus FC06·16 / MQTT）执行写入；
 * 4. 写回执行结果（ACKED / REJECTED / FAILED / TIMEOUT）、协议回执码、回读值与耗时；
 * 5. 通过 Socket.IO 广播 device:command-receipt 回执，供监控与大屏实时感知。
 */
@Injectable()
export class DeviceCommandService {
  private readonly logger = new Logger(DeviceCommandService.name);
  /** 同设备同点位串行化队列，避免并发写指令回读交叉 */
  private readonly propertyQueues = new Map<string, Promise<unknown>>();

  constructor(
    @InjectRepository(DeviceEntity)
    private readonly deviceRepo: Repository<DeviceEntity>,
    @InjectRepository(DevicePropertyEntity)
    private readonly propertyRepo: Repository<DevicePropertyEntity>,
    @InjectRepository(DeviceTelemetryEntity)
    private readonly telemetryRepo: Repository<DeviceTelemetryEntity>,
    @InjectRepository(DeviceCommandEntity)
    private readonly commandRepo: Repository<DeviceCommandEntity>,
    private readonly ingestService: DeviceIngestService,
    private readonly realtime: RealtimeGateway,
  ) {}

  async sendCommand(
    tenantId: string,
    deviceId: string,
    dto: SendDeviceCommandDto,
    operator: CommandOperatorContext,
  ): Promise<DeviceCommandItem> {
    const propertyCode = dto.propertyCode.trim();
    const lockKey = `${deviceId}:${propertyCode}`;
    const prev = this.propertyQueues.get(lockKey) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.executeCommand(tenantId, deviceId, dto, operator));
    const tracked = run
      .catch(() => undefined)
      .finally(() => {
        if (this.propertyQueues.get(lockKey) === tracked) {
          this.propertyQueues.delete(lockKey);
        }
      });
    this.propertyQueues.set(lockKey, tracked);
    return run;
  }

  private async executeCommand(
    tenantId: string,
    deviceId: string,
    dto: SendDeviceCommandDto,
    operator: CommandOperatorContext,
  ): Promise<DeviceCommandItem> {
    const device = await this.deviceRepo.findOne({ where: { id: deviceId, tenantId } });
    if (!device) {
      throw new BizException(BizCode.DEVICE_NOT_FOUND);
    }

    const propertyCode = dto.propertyCode.trim();
    const targetValue = dto.value;
    const reason = dto.reason?.trim() || null;
    const clientIp = operator.clientIp ? operator.clientIp.slice(0, 45) : null;
    const previousValue = await this.readPreviousValue(device.id, propertyCode);
    const requestedAt = new Date();
    const startMs = Date.now();

    // 1) 物模型级类型与上下限校验（若 iot_device_property 登记了 min/max 或数值类型，严禁布尔绕过）
    const propertyDef = await this.propertyRepo.findOne({
      where: { deviceId: device.id, propertyCode },
    });
    if (propertyDef) {
      const minNum = propertyDef.minValue !== null ? Number(propertyDef.minValue) : null;
      const maxNum = propertyDef.maxValue !== null ? Number(propertyDef.maxValue) : null;
      const hasNumericBounds =
        (minNum !== null && Number.isFinite(minNum)) ||
        (maxNum !== null && Number.isFinite(maxNum));
      const propTypeUpper = (propertyDef.propertyType ?? '').trim().toUpperCase();
      const isNumericProperty =
        hasNumericBounds ||
        propTypeUpper === 'NUMBER' ||
        propTypeUpper === 'FLOAT' ||
        propTypeUpper === 'DOUBLE' ||
        propTypeUpper === 'INT' ||
        propTypeUpper === 'INTEGER';

      if (typeof targetValue === 'boolean' && isNumericProperty) {
        const msg = `属性 ${propertyCode} 在物模型中定义为数值受控点位，不允许写入布尔值`;
        await this.recordRejectedAndThrow(
          device,
          propertyCode,
          targetValue,
          previousValue,
          reason,
          operator,
          clientIp,
          requestedAt,
          'TYPE_MISMATCH',
          msg,
        );
      }

      if (typeof targetValue === 'number') {
        if (minNum !== null && Number.isFinite(minNum) && targetValue < minNum) {
          const msg = `属性 ${propertyCode} 目标值 ${targetValue} 低于物模型下限 ${minNum}`;
          await this.recordRejectedAndThrow(
            device,
            propertyCode,
            targetValue,
            previousValue,
            reason,
            operator,
            clientIp,
            requestedAt,
            'OUT_OF_RANGE',
            msg,
          );
        }
        if (maxNum !== null && Number.isFinite(maxNum) && targetValue > maxNum) {
          const msg = `属性 ${propertyCode} 目标值 ${targetValue} 超过物模型上限 ${maxNum}`;
          await this.recordRejectedAndThrow(
            device,
            propertyCode,
            targetValue,
            previousValue,
            reason,
            operator,
            clientIp,
            requestedAt,
            'OUT_OF_RANGE',
            msg,
          );
        }
      }
    }

    // 2) 创建 PENDING 审计记录
    const command = await this.commandRepo.save(
      this.commandRepo.create({
        tenantId,
        deviceId: device.id,
        deviceCode: device.deviceCode,
        protocol: device.protocol,
        propertyCode,
        targetValue,
        previousValue,
        actualValue: null,
        status: 'PENDING',
        receiptCode: null,
        receiptMessage: null,
        reason,
        operatorId: operator.userId,
        operatorName: operator.username,
        clientIp,
        latencyMs: null,
        requestedAt,
        completedAt: null,
      }),
    );

    // 3) 下发到协议驱动并等待回执（与写后审计落库严格分离，避免物理写入已生效却被误判为 FAILED）
    let receipt;
    try {
      receipt = await this.ingestService.writeProperty(
        device,
        propertyCode,
        targetValue,
        dto.timeoutMs,
      );
    } catch (error) {
      const latencyMs = Math.max(0, Date.now() - startMs);
      const completedAt = new Date();
      let status: DeviceCommandStatus = 'FAILED';
      let bizCode: BizCode = BizCode.DEVICE_COMMAND_FAILED;
      let receiptCode = 'WRITE_ERROR';
      const message = error instanceof Error ? error.message : String(error);

      if (error instanceof DriverWriteError) {
        receiptCode = error.receiptCode ?? error.kind;
        if (error.kind === 'NOT_ALLOWED') {
          status = 'REJECTED';
          bizCode = BizCode.DEVICE_WRITE_NOT_ALLOWED;
        } else if (error.kind === 'TIMEOUT') {
          status = 'TIMEOUT';
          bizCode = BizCode.DEVICE_COMMAND_TIMEOUT;
        } else {
          status = 'FAILED';
          bizCode = BizCode.DEVICE_COMMAND_FAILED;
        }
      }

      command.status = status;
      command.receiptCode = receiptCode.slice(0, 64);
      command.receiptMessage = message.slice(0, 500);
      command.latencyMs = latencyMs;
      command.completedAt = completedAt;
      await this.commandRepo.save(command).catch((saveErr) => {
        this.logger.warn(`指令失败状态落库异常（id=${command.id}）：${(saveErr as Error).message}`);
      });

      this.emitReceipt(command);
      throw new BizException(bizCode, message);
    }

    // 4) 物理写入已确认：保留真实回读值（未回读或回读失败时为 null，不用 targetValue 伪造）
    command.status = 'ACKED';
    command.actualValue = receipt.actualValue ?? null;
    command.receiptCode = receipt.receiptCode.slice(0, 64);
    command.receiptMessage = receipt.receiptMessage.slice(0, 500);
    command.latencyMs = Math.max(0, Date.now() - startMs);
    command.completedAt = new Date();

    try {
      await this.commandRepo.save(command);
    } catch (saveErr) {
      this.logger.error(
        `物理写入已成功但回执落库失败（id=${command.id}, device=${device.deviceCode}）：${(saveErr as Error).message}`,
      );
    }

    this.emitReceipt(command);
    return this.toItem(command);
  }

  async listCommands(
    tenantId: string,
    deviceId: string,
    query: DeviceCommandQueryDto,
  ): Promise<PageResult<DeviceCommandItem>> {
    const device = await this.deviceRepo.findOne({ where: { id: deviceId, tenantId } });
    if (!device) {
      throw new BizException(BizCode.DEVICE_NOT_FOUND);
    }

    const { page, limit, skip } = normalizePage(query);
    const qb = this.commandRepo
      .createQueryBuilder('cmd')
      .where('cmd.tenant_id = :tenantId', { tenantId })
      .andWhere('cmd.device_id = :deviceId', { deviceId });

    if (query.propertyCode?.trim()) {
      qb.andWhere('cmd.property_code = :propertyCode', { propertyCode: query.propertyCode.trim() });
    }
    if (query.status) {
      qb.andWhere('cmd.status = :status', { status: query.status });
    }

    const [rows, total] = await qb
      .orderBy('cmd.requested_at', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    return {
      total,
      page,
      limit,
      dataList: rows.map((row) => this.toItem(row)),
    };
  }

  private async recordRejectedAndThrow(
    device: DeviceEntity,
    propertyCode: string,
    targetValue: DeviceCommandValue,
    previousValue: DeviceCommandValue | null,
    reason: string | null,
    operator: CommandOperatorContext,
    clientIp: string | null,
    requestedAt: Date,
    receiptCode: string,
    message: string,
  ): Promise<never> {
    const completedAt = new Date();
    const saved = await this.commandRepo.save(
      this.commandRepo.create({
        tenantId: device.tenantId,
        deviceId: device.id,
        deviceCode: device.deviceCode,
        protocol: device.protocol,
        propertyCode,
        targetValue,
        previousValue,
        actualValue: null,
        status: 'REJECTED',
        receiptCode,
        receiptMessage: message.slice(0, 500),
        reason,
        operatorId: operator.userId,
        operatorName: operator.username,
        clientIp,
        latencyMs: 0,
        requestedAt,
        completedAt,
      }),
    );
    this.emitReceipt(saved);
    throw new BizException(BizCode.DEVICE_WRITE_NOT_ALLOWED, message);
  }

  private async readPreviousValue(
    deviceId: string,
    propertyCode: string,
  ): Promise<DeviceCommandValue | null> {
    try {
      const latest = await this.telemetryRepo
        .createQueryBuilder('t')
        .where('t.device_id = :deviceId', { deviceId })
        .andWhere('t.property_code = :propertyCode', { propertyCode })
        .orderBy('t.timestamp', 'DESC')
        .getOne();
      return latest ? latest.value : null;
    } catch {
      return null;
    }
  }

  private emitReceipt(entity: DeviceCommandEntity): void {
    try {
      const payload: DeviceCommandReceiptPayload = {
        commandId: entity.id,
        tenantId: entity.tenantId,
        deviceId: entity.deviceId,
        deviceCode: entity.deviceCode,
        protocol: entity.protocol,
        propertyCode: entity.propertyCode,
        targetValue: entity.targetValue,
        actualValue: entity.actualValue,
        status: entity.status,
        receiptCode: entity.receiptCode,
        receiptMessage: entity.receiptMessage,
        operatorId: entity.operatorId,
        operatorName: entity.operatorName,
        latencyMs: entity.latencyMs,
        completedAt: entity.completedAt ? entity.completedAt.toISOString() : null,
      };
      this.realtime.broadcastDeviceCommandReceipt(entity.tenantId, entity.deviceId, payload);
    } catch (err) {
      this.logger.warn(`控制回执广播异常（id=${entity.id}）：${(err as Error).message}`);
    }
  }

  private toItem(entity: DeviceCommandEntity): DeviceCommandItem {
    return {
      id: entity.id,
      deviceId: entity.deviceId,
      deviceCode: entity.deviceCode,
      protocol: entity.protocol,
      propertyCode: entity.propertyCode,
      targetValue: entity.targetValue,
      previousValue: entity.previousValue,
      actualValue: entity.actualValue,
      status: entity.status,
      receiptCode: entity.receiptCode,
      receiptMessage: entity.receiptMessage,
      reason: entity.reason,
      operatorId: entity.operatorId,
      operatorName: entity.operatorName,
      clientIp: entity.clientIp,
      latencyMs: entity.latencyMs,
      requestedAt: entity.requestedAt.toISOString(),
      completedAt: entity.completedAt ? entity.completedAt.toISOString() : null,
    };
  }
}
