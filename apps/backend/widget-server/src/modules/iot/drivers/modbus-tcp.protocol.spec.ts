import {
  buildReadRegistersRequest,
  buildWriteMultipleRegistersRequest,
  buildWriteSingleRegisterRequest,
  decodeReadRegistersResponse,
  decodeRegisterValue,
  decodeWriteRegisterResponse,
  encodeRegisterValue,
  extractModbusTcpFrames,
  normalizeModbusAddress,
  parseModbusDeviceConfig,
} from './modbus-tcp.protocol';

const DEFAULTS = {
  defaultHost: '127.0.0.1',
  defaultPort: 5020,
  defaultPollIntervalMs: 2000,
  defaultTimeoutMs: 3000,
};

describe('modbus-tcp.protocol', () => {
  describe('normalizeModbusAddress', () => {
    it('自动转换 Modicon 40001 / 30001 地址为 0-based 协议地址', () => {
      expect(normalizeModbusAddress(40001)).toEqual({ functionCode: 3, address: 0 });
      expect(normalizeModbusAddress('40005', '03')).toEqual({ functionCode: 3, address: 4 });
      expect(normalizeModbusAddress(30001)).toEqual({ functionCode: 4, address: 0 });
      expect(normalizeModbusAddress('30002', 4)).toEqual({ functionCode: 4, address: 1 });
    });

    it('支持 0-based 地址并默认使用 FC03', () => {
      expect(normalizeModbusAddress(0)).toEqual({ functionCode: 3, address: 0 });
      expect(normalizeModbusAddress(10, 4)).toEqual({ functionCode: 4, address: 10 });
    });

    it('严格拒绝写功能码（只读边界）', () => {
      expect(() => normalizeModbusAddress(0, 5)).toThrow(/仅支持只读功能码/);
      expect(() => normalizeModbusAddress(0, 6)).toThrow(/仅支持只读功能码/);
      expect(() => normalizeModbusAddress(0, 16)).toThrow(/仅支持只读功能码/);
    });

    it('拒绝功能码与 Modicon 地址区段冲突', () => {
      expect(() => normalizeModbusAddress(40001, 4)).toThrow(/冲突/);
      expect(() => normalizeModbusAddress(30001, 3)).toThrow(/冲突/);
    });
  });

  describe('parseModbusDeviceConfig', () => {
    it('解析单点平铺配置并兼容字符串数字', () => {
      const cfg = parseModbusDeviceConfig(
        {
          host: '127.0.0.1',
          port: '5020',
          slaveId: '2',
          functionCode: '03',
          register: '40001',
          propertyCode: 'temperature',
          dataType: 'uint16',
          scale: '0.1',
          offset: '-10',
          pollIntervalMs: '1000',
        },
        DEFAULTS,
      );

      expect(cfg).toEqual({
        host: '127.0.0.1',
        port: 5020,
        unitId: 2,
        pollIntervalMs: 1000,
        timeoutMs: 3000,
        points: [
          {
            propertyCode: 'temperature',
            functionCode: 3,
            address: 0,
            dataType: 'uint16',
            scale: 0.1,
            offset: -10,
          },
        ],
      });
    });

    it('解析多点位 points[] 配置', () => {
      const cfg = parseModbusDeviceConfig(
        {
          unitId: 1,
          points: [
            { propertyCode: 'temp', address: 0, functionCode: 3, scale: 0.1 },
            { propertyCode: 'power', address: 2, functionCode: 3, dataType: 'float32' },
            { propertyCode: 'voltage', address: 30001, scale: 0.1 },
          ],
        },
        DEFAULTS,
      );

      expect(cfg.points).toHaveLength(3);
      expect(cfg.points[1]).toMatchObject({
        propertyCode: 'power',
        dataType: 'float32',
        address: 2,
      });
      expect(cfg.points[2]).toMatchObject({ propertyCode: 'voltage', functionCode: 4, address: 0 });
    });

    it('缺少点位映射时抛错', () => {
      expect(() => parseModbusDeviceConfig({ host: '127.0.0.1', port: 5020 }, DEFAULTS)).toThrow(
        /缺少点位映射/,
      );
    });

    it('32 位类型在 65535 地址越界时抛错', () => {
      expect(() =>
        parseModbusDeviceConfig(
          {
            register: 65535,
            propertyCode: 'overflow',
            dataType: 'float32',
          },
          DEFAULTS,
        ),
      ).toThrow(/寄存器地址越界/);
    });
  });

  describe('MBAP 编解码与拆包粘包', () => {
    it('构建标准 12 字节读寄存器请求帧', () => {
      const req = buildReadRegistersRequest(0x0007, 1, 3, 0x0010, 2);
      expect(req.length).toBe(12);
      expect(req.readUInt16BE(0)).toBe(7); // txId
      expect(req.readUInt16BE(2)).toBe(0); // protocolId
      expect(req.readUInt16BE(4)).toBe(6); // length
      expect(req.readUInt8(6)).toBe(1); // unitId
      expect(req.readUInt8(7)).toBe(3); // FC03
      expect(req.readUInt16BE(8)).toBe(16); // startAddress
      expect(req.readUInt16BE(10)).toBe(2); // quantity
    });

    it('正确处理 TCP 粘包与拆包', () => {
      // 构造两帧 FC03 响应（每帧 11 字节：7B MBAP + 4B PDU [03, 02, hi, lo]）
      const frame1 = Buffer.from([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0x01, 0x03, 0x02, 0x02, 0x8a,
      ]);
      const frame2 = Buffer.from([
        0x00, 0x02, 0x00, 0x00, 0x00, 0x05, 0x01, 0x03, 0x02, 0x03, 0x20,
      ]);

      // 粘包 + 半包
      const combined = Buffer.concat([frame1, frame2.subarray(0, 6)]);
      const part1 = extractModbusTcpFrames(combined);
      expect(part1.frames).toHaveLength(1);
      expect(part1.frames[0].transactionId).toBe(1);
      expect(part1.remaining.length).toBe(6);

      // 补齐剩余字节
      const part2 = extractModbusTcpFrames(Buffer.concat([part1.remaining, frame2.subarray(6)]));
      expect(part2.frames).toHaveLength(1);
      expect(part2.frames[0].transactionId).toBe(2);
      expect(part2.remaining.length).toBe(0);

      const bytes1 = decodeReadRegistersResponse(part1.frames[0], 3, 1);
      expect(decodeRegisterValue(bytes1, 'uint16', 0.1)).toBe(65); // 0x028a = 650 -> 65.0
    });

    it('解码 Modbus 异常响应并输出可读中文错误', () => {
      const excFrame = Buffer.from([0x00, 0x03, 0x00, 0x00, 0x00, 0x03, 0x01, 0x83, 0x02]);
      const { frames } = extractModbusTcpFrames(excFrame);
      expect(() => decodeReadRegistersResponse(frames[0], 3, 1)).toThrow(/非法数据地址/);
    });

    it('校验响应从站 ID（unitId）不匹配时报错，兼容 0/255', () => {
      const frameUnit2 = Buffer.from([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0x02, 0x03, 0x02, 0x00, 0x0a,
      ]);
      const { frames: f2 } = extractModbusTcpFrames(frameUnit2);
      expect(() => decodeReadRegistersResponse(f2[0], 3, 1, 1)).toThrow(/从站 ID 不匹配/);

      const frameUnit255 = Buffer.from([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0xff, 0x03, 0x02, 0x00, 0x0a,
      ]);
      const { frames: f255 } = extractModbusTcpFrames(frameUnit255);
      expect(decodeReadRegistersResponse(f255[0], 3, 1, 1).readUInt16BE(0)).toBe(10);
    });
  });

  describe('decodeRegisterValue 数据类型解码', () => {
    it('支持 uint16 / int16 / uint32 / int32 / float32 与线性缩放', () => {
      const u16 = Buffer.alloc(2);
      u16.writeUInt16BE(235, 0);
      expect(decodeRegisterValue(u16, 'uint16', 0.1, 0)).toBe(23.5);

      const i16 = Buffer.alloc(2);
      i16.writeInt16BE(-125, 0);
      expect(decodeRegisterValue(i16, 'int16', 0.1, 0)).toBe(-12.5);

      const u32 = Buffer.alloc(4);
      u32.writeUInt32BE(100_000, 0);
      expect(decodeRegisterValue(u32, 'uint32', 0.01, 5)).toBe(1005);

      const i32 = Buffer.alloc(4);
      i32.writeInt32BE(-50_000, 0);
      expect(decodeRegisterValue(i32, 'int32', 1, 0)).toBe(-50_000);

      const f32 = Buffer.alloc(4);
      f32.writeFloatBE(128.5, 0);
      expect(decodeRegisterValue(f32, 'float32', 1, 0)).toBe(128.5);
    });
  });

  describe('受控写寄存器编解码（FC06 / FC16）', () => {
    it('按 scale/offset 反算编码并正确拼装与校验 FC06 / FC16 帧', () => {
      const u16 = encodeRegisterValue(72.5, 'uint16', 0.1, 0);
      expect(u16.readUInt16BE(0)).toBe(725);
      const req6 = buildWriteSingleRegisterRequest(12, 1, 4, u16);
      expect(req6.readUInt8(7)).toBe(6);
      expect(req6.readUInt16BE(8)).toBe(4);
      expect(req6.readUInt16BE(10)).toBe(725);
      const { frames: f6 } = extractModbusTcpFrames(req6);
      expect(() => decodeWriteRegisterResponse(f6[0], 6, 4, 725, 1)).not.toThrow();

      const f32 = encodeRegisterValue(128.5, 'float32', 1, 0);
      const req16 = buildWriteMultipleRegistersRequest(13, 1, 10, f32);
      expect(req16.readUInt8(7)).toBe(16);
      expect(req16.readUInt16BE(10)).toBe(2);
      expect(req16.readUInt8(12)).toBe(4);
      const resp16 = Buffer.from([
        0x00, 0x0d, 0x00, 0x00, 0x00, 0x06, 0x01, 0x10, 0x00, 0x0a, 0x00, 0x02,
      ]);
      const { frames: f16 } = extractModbusTcpFrames(resp16);
      expect(() => decodeWriteRegisterResponse(f16[0], 16, 10, 2, 1)).not.toThrow();

      expect(() => encodeRegisterValue(-1, 'uint16', 1, 0)).toThrow(/越界/);
      expect(() => encodeRegisterValue(1e39, 'float32', 1, 0)).toThrow(/溢出/);
    });
  });
});
